//! End-to-end smoke test that drives a real Chrome/Edge browser over CDP.
//!
//! Everything the test writes (profile, screenshot) lives under
//! `<workspace>/target/test-tmp` because spawned test binaries may not be
//! allowed to write to `%TEMP%` in the sandbox used for evaluation.

use cmdc_browser::{find_browser, Browser, BrowserConfig};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

fn test_tmp_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
        .join("target")
        .join("test-tmp")
}

fn unique_dir(tag: &str) -> PathBuf {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_nanos())
        .unwrap_or(0);
    let counter = COUNTER.fetch_add(1, Ordering::Relaxed);
    test_tmp_root().join(format!("{tag}-{}-{nanos}-{counter}", std::process::id()))
}

fn percent_encode(input: &str) -> String {
    let mut out = String::with_capacity(input.len() * 2);
    for byte in input.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(char::from(byte));
            }
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

#[test]
fn drives_a_real_browser_over_cdp() {
    let Some(executable) = find_browser() else {
        println!("browser not found; skipping");
        return;
    };
    println!("using browser: {}", executable.display());

    let root = unique_dir("browser-smoke");
    let profile_dir = root.join("profile");
    let screenshot_path = root.join("screenshots").join("nested").join("page.png");
    let config = BrowserConfig {
        executable: Some(executable),
        headless: true,
        user_data_dir: Some(profile_dir.clone()),
        timeout: Duration::from_secs(20),
        viewport: (1024, 768),
    };
    let mut browser = Browser::launch(config).expect("launch headless browser");

    // about:blank must be safe, including from the initial about:blank page.
    browser.open("about:blank").expect("open about:blank");
    let blank = browser.snapshot().expect("snapshot about:blank");
    assert_eq!(blank.url, "about:blank");
    assert_eq!(blank.title, "");

    let html = r#"<!doctype html>
<html><head><meta charset="utf-8"><title>T</title></head>
<body>
<h1 id="h">Hello</h1>
<input id="i" type="text">
<div id="ce" contenteditable="true"></div>
<button id="b" onclick="document.getElementById('h').textContent='Clicked'">Go</button>
<button id="err" onclick="throw new Error('uncaught-boom')">Err</button>
<script>
console.error('boom');
console.warn('careful');
window.__events = [];
var input = document.getElementById('i');
input.addEventListener('input', function () { window.__events.push('input'); });
input.addEventListener('change', function () { window.__events.push('change'); });
</script>
</body></html>"#;
    let data_url = format!("data:text/html;charset=utf-8,{}", percent_encode(html));

    browser.open(&data_url).expect("open data: page");
    let snapshot = browser.snapshot().expect("snapshot");
    assert_eq!(snapshot.title, "T");
    assert!(
        snapshot.url.starts_with("data:text/html"),
        "unexpected url: {}",
        snapshot.url
    );
    assert!(
        snapshot.text.contains("Hello"),
        "unexpected text: {:?}",
        snapshot.text
    );
    assert!(
        snapshot.console.iter().any(|line| line.contains("boom")),
        "console error was not captured: {:?}",
        snapshot.console
    );
    assert!(
        snapshot
            .console
            .iter()
            .any(|line| line.contains("console.warning") && line.contains("careful")),
        "console warning was not captured: {:?}",
        snapshot.console
    );
    assert_eq!(
        snapshot
            .console
            .iter()
            .filter(|line| line.contains("boom"))
            .count(),
        1,
        "console error should be reported once: {:?}",
        snapshot.console
    );

    browser
        .type_text("#i", "hello from cdp")
        .expect("type_text into input");
    assert_eq!(
        browser
            .eval("document.querySelector('#i').value")
            .expect("eval input value"),
        "hello from cdp"
    );
    assert_eq!(
        browser
            .eval("window.__events.join(',')")
            .expect("eval dispatched events"),
        "input,change"
    );

    browser
        .type_text("#ce", "editable text")
        .expect("type_text into contenteditable");
    assert_eq!(
        browser
            .eval("document.querySelector('#ce').textContent")
            .expect("eval contenteditable text"),
        "editable text"
    );

    browser.click("#b").expect("click");
    assert_eq!(
        browser
            .eval("document.querySelector('#h').textContent")
            .expect("eval heading"),
        "Clicked"
    );

    assert_eq!(
        browser.click("#missing").unwrap_err(),
        "element not found: #missing"
    );
    assert_eq!(
        browser.type_text("#missing", "x").unwrap_err(),
        "element not found: #missing"
    );
    assert!(browser
        .type_text("#h", "x")
        .unwrap_err()
        .contains("not an input, textarea, or contenteditable"));

    // eval result conventions.
    assert_eq!(browser.eval("'plain string'").unwrap(), "plain string");
    assert_eq!(browser.eval("null").unwrap(), "null");
    assert_eq!(browser.eval("undefined").unwrap(), "undefined");
    assert_eq!(
        browser.eval("({answer: 42, ok: true})").unwrap(),
        "{\"answer\":42,\"ok\":true}"
    );
    assert_eq!(
        browser.eval("Promise.resolve('awaited')").unwrap(),
        "awaited"
    );
    assert!(browser
        .eval("throw new Error('eval-broke')")
        .unwrap_err()
        .contains("eval-broke"));

    // The console buffer is drained by snapshot.
    let second = browser.snapshot().expect("second snapshot");
    assert!(
        second
            .console
            .iter()
            .all(|line| !line.contains("boom") && !line.contains("careful")),
        "console was not drained: {:?}",
        second.console
    );

    // An uncaught exception in an event handler is captured as well...
    browser.click("#err").expect("click error button");
    let with_exception = browser
        .snapshot()
        .expect("snapshot after uncaught exception");
    assert!(
        with_exception
            .console
            .iter()
            .any(|line| line.contains("uncaught-boom")),
        "uncaught exception was not captured: {:?}",
        with_exception.console
    );
    assert!(
        with_exception
            .console
            .iter()
            .any(|line| line.starts_with("exception:")),
        "uncaught exception should use the exception prefix: {:?}",
        with_exception.console
    );
    // ...and drained too.
    let drained = browser.snapshot().expect("snapshot after exception drain");
    assert!(
        drained
            .console
            .iter()
            .all(|line| !line.contains("uncaught-boom")),
        "console was not drained after the exception: {:?}",
        drained.console
    );

    browser
        .screenshot(&screenshot_path)
        .expect("screenshot into a new nested directory");
    let png = std::fs::read(&screenshot_path).expect("read screenshot");
    assert!(
        png.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]),
        "screenshot does not start with the PNG signature"
    );
    // The PNG IHDR chunk stores width and height as big-endian u32s.
    let width = u32::from_be_bytes([png[16], png[17], png[18], png[19]]);
    let height = u32::from_be_bytes([png[20], png[21], png[22], png[23]]);
    assert_eq!(
        (width, height),
        (1024, 768),
        "screenshot should use the configured viewport"
    );

    // `text` is capped at 20,000 characters.
    browser
        .eval("document.body.innerText = 'a'.repeat(25000); true")
        .expect("replace body text");
    let capped = browser.snapshot().expect("snapshot with long text");
    assert_eq!(capped.text.chars().count(), 20_000);
    assert!(capped.text.bytes().all(|byte| byte == b'a'));

    // Navigating back to about:blank from a real document also works.
    browser.open("about:blank").expect("open about:blank again");
    let blank = browser.snapshot().expect("snapshot about:blank again");
    assert_eq!(blank.url, "about:blank");
    assert!(blank.text.trim().is_empty(), "text: {:?}", blank.text);

    browser.close();
    // Caller-supplied profile directories are left in place.
    assert!(profile_dir.exists());
    let _ = std::fs::remove_dir_all(&root);
}
