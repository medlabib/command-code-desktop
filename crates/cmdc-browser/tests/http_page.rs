//! Drives a small local HTTP server through CDP to make sure real network
//! navigations (not just `data:` URLs) load and their lifecycle events match.

use cmdc_browser::{find_browser, Browser, BrowserConfig};
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const PAGE: &str = r#"<!doctype html>
<html><head><meta charset="utf-8"><title>Local</title></head>
<body><h1 id="h">Local page</h1><script>console.error('http-boom')</script></body></html>"#;

fn unique_dir(tag: &str) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_nanos())
        .unwrap_or(0);
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
        .join("target")
        .join("test-tmp")
        .join(format!("{tag}-{}-{nanos}", std::process::id()))
}

fn serve(listener: TcpListener, stop: Arc<AtomicBool>) {
    if listener.set_nonblocking(true).is_err() {
        return;
    }
    while !stop.load(Ordering::Relaxed) {
        match listener.accept() {
            Ok((stream, _)) => handle(stream),
            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                thread::sleep(Duration::from_millis(5));
            }
            Err(_) => thread::sleep(Duration::from_millis(5)),
        }
    }
}

fn handle(mut stream: TcpStream) {
    let _ = stream.set_read_timeout(Some(Duration::from_millis(300)));
    let mut request = Vec::new();
    let mut buffer = [0u8; 1024];
    while !request.windows(4).any(|window| window == b"\r\n\r\n") {
        match stream.read(&mut buffer) {
            Ok(0) => break,
            Ok(read) => request.extend_from_slice(&buffer[..read]),
            Err(_) => break,
        }
        if request.len() > 16 * 1024 {
            break;
        }
    }
    let request_text = String::from_utf8_lossy(&request);
    let path = request_text
        .lines()
        .next()
        .and_then(|line| line.split_whitespace().nth(1))
        .unwrap_or("/");
    let (status, body, location) = match path {
        "/" | "/index.html" => ("200 OK", PAGE, None),
        "/redirect" => ("302 Found", "", Some("/index.html")),
        _ => ("404 Not Found", "not found", None),
    };
    let location_header = match location {
        Some(location) => format!("Location: {location}\r\n"),
        None => String::new(),
    };
    let response = format!(
        "HTTP/1.1 {status}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n{location_header}\r\n{body}",
        body.len()
    );
    let _ = stream.write_all(response.as_bytes());
    let _ = stream.flush();
}

#[test]
fn loads_a_local_http_page() {
    let Some(executable) = find_browser() else {
        println!("browser not found; skipping");
        return;
    };
    let listener = TcpListener::bind("127.0.0.1:0").expect("bind local test server");
    let port = listener.local_addr().expect("server address").port();
    let stop = Arc::new(AtomicBool::new(false));
    let server_stop = Arc::clone(&stop);
    let server = thread::spawn(move || serve(listener, server_stop));

    let root = unique_dir("browser-http");
    let config = BrowserConfig {
        executable: Some(executable),
        headless: true,
        user_data_dir: Some(root.join("profile")),
        timeout: Duration::from_secs(20),
        viewport: (800, 600),
    };
    let mut browser = Browser::launch(config).expect("launch headless browser");
    let url = format!("http://127.0.0.1:{port}/index.html");
    browser.open(&url).expect("open local HTTP page");
    let snapshot = browser.snapshot().expect("snapshot local HTTP page");
    assert_eq!(snapshot.url, url);
    assert_eq!(snapshot.title, "Local");
    assert!(
        snapshot.text.contains("Local page"),
        "unexpected text: {:?}",
        snapshot.text
    );
    assert!(
        snapshot
            .console
            .iter()
            .any(|line| line.contains("http-boom")),
        "console error from the HTTP page was not captured: {:?}",
        snapshot.console
    );

    // Fragment-only navigation is same-document: it emits no load event, yet
    // `open` still has to succeed.
    let fragment_url = format!("{url}#section");
    browser
        .open(&fragment_url)
        .expect("open same-document fragment URL");
    let fragment_snapshot = browser
        .snapshot()
        .expect("snapshot after fragment navigation");
    assert_eq!(fragment_snapshot.url, fragment_url);
    assert_eq!(fragment_snapshot.title, "Local");

    // A redirect is still the same navigation: its load event must match the
    // loader id reported by Page.navigate.
    let redirect_url = format!("http://127.0.0.1:{port}/redirect");
    browser.open(&redirect_url).expect("open redirecting URL");
    let redirected = browser.snapshot().expect("snapshot after redirect");
    assert_eq!(redirected.url, url);
    assert_eq!(redirected.title, "Local");

    browser.close();

    stop.store(true, Ordering::Relaxed);
    server.join().expect("join local test server");
    let _ = std::fs::remove_dir_all(&root);
}
