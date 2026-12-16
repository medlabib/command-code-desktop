//! Verifies that an automatically created profile directory is placed in the
//! system temp directory and removed when the browser is closed.
//!
//! The temp directory is redirected into `<workspace>/target/test-tmp` so the
//! test never depends on `%TEMP%` being writable from a spawned test binary.

use cmdc_browser::{find_browser, Browser, BrowserConfig};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

fn unique_dir(tag: &str) -> PathBuf {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_nanos())
        .unwrap_or(0);
    let counter = COUNTER.fetch_add(1, Ordering::Relaxed);
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
        .join("target")
        .join("test-tmp")
        .join(format!("{tag}-{}-{nanos}-{counter}", std::process::id()))
}

#[test]
fn auto_created_profile_dir_is_removed_on_close() {
    let Some(executable) = find_browser() else {
        println!("browser not found; skipping");
        return;
    };

    let root = unique_dir("browser-auto-profile");
    let temp_root = root.join("temp");
    std::fs::create_dir_all(&temp_root).expect("create redirected temp dir");

    let previous_tmp = std::env::var_os("TMP");
    let previous_temp = std::env::var_os("TEMP");
    std::env::set_var("TMP", &temp_root);
    std::env::set_var("TEMP", &temp_root);

    let config = BrowserConfig {
        executable: Some(executable),
        headless: true,
        user_data_dir: None,
        timeout: Duration::from_secs(20),
        viewport: (800, 600),
    };
    let browser =
        Browser::launch(config).expect("launch with an automatically created profile dir");

    // Chrome also creates its own scratch files in the temp directory, so look
    // specifically for the directory created by the crate.
    let entries: Vec<PathBuf> = std::fs::read_dir(&temp_root)
        .expect("read redirected temp dir")
        .map(|entry| PathBuf::from(entry.expect("temp dir entry").file_name()))
        .filter(|name| name.to_string_lossy().starts_with("cmdc-browser-"))
        .collect();
    assert_eq!(
        entries.len(),
        1,
        "expected exactly one auto-created profile directory, found {entries:?}"
    );
    let profile = temp_root.join(&entries[0]);
    assert!(profile.is_dir());

    browser.close();
    assert!(
        !profile.exists(),
        "auto-created profile directory was not removed on close: {}",
        profile.display()
    );

    match previous_tmp {
        Some(value) => std::env::set_var("TMP", value),
        None => std::env::remove_var("TMP"),
    }
    match previous_temp {
        Some(value) => std::env::set_var("TEMP", value),
        None => std::env::remove_var("TEMP"),
    }
    let _ = std::fs::remove_dir_all(&root);
}
