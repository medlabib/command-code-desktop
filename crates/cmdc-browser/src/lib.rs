//! Drive a local Chrome or Edge browser over the Chrome DevTools Protocol.
//!
//! The crate is pure Rust: a WebSocket client speaks CDP and a tiny
//! hand-rolled HTTP/1.1 client talks to the local `/json/*` discovery
//! endpoints. No Node.js or Python is needed at runtime.
//!
//! ```no_run
//! use cmdc_browser::{Browser, BrowserConfig};
//!
//! # fn main() -> Result<(), String> {
//! let mut browser = Browser::launch(BrowserConfig::default())?;
//! browser.open("data:text/html,<title>Hi</title><h1>Hello</h1>")?;
//! let snapshot = browser.snapshot()?;
//! println!("{}: {}", snapshot.title, snapshot.text);
//! browser.close();
//! # Ok(())
//! # }
//! ```
//!
//! # Result conventions for [`Browser::eval`]
//!
//! `eval` awaits promises and asks the browser to return values by value. The
//! result is rendered as:
//!
//! * strings: the raw string, without quotes or escaping;
//! * `null`: `"null"`, `undefined`: `"undefined"`;
//! * numbers, booleans, arrays and objects: their JSON text (for example `42`,
//!   `true`, `{"a":1}`). This is standard JSON serialisation, so values such as
//!   DOM nodes, functions, `Date`s and `Map`s come back as `{}`; evaluate an
//!   expression that extracts what you need instead;
//! * `NaN`, `Infinity`, `-0` and `BigInt`: the browser's `unserializableValue`
//!   text (for example `NaN` or `123n`).
//!
//! Objects that the browser refuses to return by value (for example `Symbol`)
//! make the call fail with `Err("CDP Runtime.evaluate failed: ...")`.
//! A JavaScript exception, including a rejected awaited promise, is returned as
//! `Err("javascript exception: ...")`.
//!
//! # Console capture
//!
//! [`Browser::snapshot`] returns buffered `Runtime.consoleAPICalled` calls of
//! type `error`/`warning`, uncaught `Runtime.exceptionThrown` events and
//! `Log.entryAdded` entries of level `error`/`warning` since the previous
//! snapshot. Entries are formatted as `console.error: ...`,
//! `console.warning: ...`, `exception: ...` and `log.error: ...`.

#![forbid(unsafe_code)]

mod cdp;
mod http;

use base64::Engine as _;
use cdp::{format_remote_object, WsClient};
use serde_json::{json, Value};
use std::ffi::{OsStr, OsString};
use std::fs;
use std::io;
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

/// Maximum number of characters returned in [`PageSnapshot::text`].
const TEXT_LIMIT: usize = 20_000;

/// JavaScript that reads `document.body.innerText`. It returns at most 40,000
/// UTF-16 code units (a superset of `TEXT_LIMIT` characters) and never ends on
/// a split surrogate pair; the Rust side applies the exact character cap.
const SNAPSHOT_TEXT_JS: &str = "(function(){var b=document.body;var t=(b&&typeof b.innerText==='string')?b.innerText:'';if(t.length<=40000)return t;var s=t.slice(0,40000);var c=s.charCodeAt(s.length-1);if(c>=0xD800&&c<=0xDBFF)s=s.slice(0,-1);return s;})()";

/// Configuration for [`Browser::launch`].
#[derive(Clone, Debug)]
pub struct BrowserConfig {
    /// Browser executable to run. `None` auto-detects via [`find_browser`].
    pub executable: Option<PathBuf>,
    /// Run with `--headless=new` when `true` (the default).
    pub headless: bool,
    /// Profile directory. `None` creates a unique directory under the system
    /// temp directory and removes it in [`Browser::close`] / `Drop`.
    ///
    /// Directories supplied by the caller are never removed by this crate.
    /// Callers in sandboxes where the temp directory is not writable should
    /// set this to a writable directory.
    pub user_data_dir: Option<PathBuf>,
    /// Upper bound for browser startup, each CDP round trip and waiting for a
    /// page load.
    pub timeout: Duration,
    /// Layout viewport `(width, height)` in CSS pixels.
    pub viewport: (u32, u32),
}

impl Default for BrowserConfig {
    fn default() -> Self {
        Self {
            executable: None,
            headless: true,
            user_data_dir: None,
            timeout: Duration::from_secs(15),
            viewport: (1280, 800),
        }
    }
}

/// A point-in-time view of the page, returned by [`Browser::snapshot`].
#[derive(Clone, Debug, Default)]
pub struct PageSnapshot {
    /// Current `window.location.href`.
    pub url: String,
    /// Current `document.title`.
    pub title: String,
    /// `document.body.innerText`, capped at 20,000 characters.
    pub text: String,
    /// Console errors/warnings and exceptions collected since the previous
    /// snapshot call (see the crate-level docs for the format).
    pub console: Vec<String>,
}

/// A running headless (or headed) browser controlled over CDP.
///
/// Dropping a `Browser` kills the browser process and removes an
/// automatically created profile directory; [`Browser::close`] does the same
/// explicitly.
pub struct Browser {
    ws: WsClient,
    child: Option<Child>,
    /// Only set when this crate created the directory itself.
    profile_dir: Option<PathBuf>,
}

impl Browser {
    /// Starts a browser with remote debugging enabled on a free localhost port.
    ///
    /// The browser is launched without `--no-sandbox` first; if that attempt
    /// fails, it is retried once with `--no-sandbox` (needed on some systems,
    /// for example when running as root on Linux, or where a browser's sandbox
    /// cannot start in the current environment). `Page`, `Runtime` and `Log`
    /// are enabled before this returns, so `eval`/`snapshot` work immediately
    /// on the initial `about:blank` page.
    pub fn launch(config: BrowserConfig) -> Result<Browser, String> {
        let executable = match config.executable.clone() {
            Some(path) => path,
            None => find_browser().ok_or_else(|| {
                "no Chrome or Edge executable found; install one, set CCD_BROWSER_PATH, or set BrowserConfig.executable".to_string()
            })?,
        };
        if !executable.is_file() {
            return Err(format!(
                "browser executable not found: {}",
                executable.display()
            ));
        }

        let (profile_dir, auto_created) = match config.user_data_dir.clone() {
            Some(dir) => {
                fs::create_dir_all(&dir).map_err(|e| {
                    format!("failed to create user_data_dir {}: {e}", dir.display())
                })?;
                (dir, false)
            }
            None => {
                let dir = auto_profile_dir();
                fs::create_dir_all(&dir).map_err(|e| {
                    format!(
                        "failed to create the temporary browser profile {}: {e}; set BrowserConfig.user_data_dir to a writable directory",
                        dir.display()
                    )
                })?;
                (dir, true)
            }
        };

        let session = match launch_attempt(&config, &executable, &profile_dir, false) {
            Ok(session) => Ok(session),
            Err(first_error) => launch_attempt(&config, &executable, &profile_dir, true).map_err(
                |second_error| {
                    format!(
                        "failed to launch {}: {first_error}; retry with --no-sandbox also failed: {second_error}",
                        executable.display()
                    )
                },
            ),
        };

        match session {
            Ok((ws, child)) => Ok(Browser {
                ws,
                child: Some(child),
                profile_dir: auto_created.then_some(profile_dir),
            }),
            Err(error) => {
                if auto_created {
                    remove_profile_dir(&profile_dir);
                }
                Err(error)
            }
        }
    }

    /// Navigates to `url`, enables the `Page` domain and waits for the page's
    /// `load` event, bounded by [`BrowserConfig::timeout`]. Same-document
    /// navigations (for example changing only the URL fragment) are recognized
    /// through `Page.navigatedWithinDocument` and do not wait for a load event.
    ///
    /// `data:` URLs and `about:blank` work without a network. A navigation
    /// error reported by the browser (for example `net::ERR_NAME_NOT_RESOLVED`)
    /// or a load timeout is returned as `Err`.
    pub fn open(&mut self, url: &str) -> Result<(), String> {
        self.ws.call("Page.enable", Value::Null)?;
        // Discard load events from the previous document so they cannot
        // satisfy this navigation.
        self.ws.clear_load_events();
        let navigation = self.ws.call("Page.navigate", json!({ "url": url }))?;
        if let Some(error_text) = navigation.get("errorText").and_then(Value::as_str) {
            if !error_text.is_empty() {
                return Err(format!("navigation to {url} failed: {error_text}"));
            }
        }
        if navigation.get("isDownload").and_then(Value::as_bool) == Some(true) {
            return Err(format!(
                "navigation to {url} started a download instead of loading a page"
            ));
        }
        let frame_id = navigation.get("frameId").and_then(Value::as_str);
        let loader_id = navigation.get("loaderId").and_then(Value::as_str);
        let deadline = Instant::now() + self.ws.timeout();
        self.ws
            .wait_for_load(frame_id, loader_id, deadline)
            .map_err(|e| format!("{e} while opening {url}"))
    }

    /// Evaluates `js` in the page, awaiting promises and returning values by
    /// value. See the crate-level docs for how the result is rendered.
    ///
    /// A JavaScript exception (or a rejected awaited promise) is returned as
    /// `Err("javascript exception: ...")`. The call is bounded by
    /// [`BrowserConfig::timeout`], so a never-settling promise times out.
    pub fn eval(&mut self, js: &str) -> Result<String, String> {
        let response = self.ws.call(
            "Runtime.evaluate",
            json!({
                "expression": js,
                "returnByValue": true,
                "awaitPromise": true,
                "userGesture": true
            }),
        )?;
        if let Some(details) = response.get("exceptionDetails") {
            return Err(format!(
                "javascript exception: {}",
                format_exception_details(details)
            ));
        }
        Ok(format_remote_object(
            response.get("result").unwrap_or(&Value::Null),
        ))
    }

    /// Reads the current URL, title, visible body text and buffered console
    /// errors/warnings/exceptions. The console buffer is drained by this call.
    pub fn snapshot(&mut self) -> Result<PageSnapshot, String> {
        let url = self.eval("window.location.href")?;
        let title = self.eval("document.title")?;
        let text = self.eval(SNAPSHOT_TEXT_JS)?;
        let console = self.ws.take_console();
        Ok(PageSnapshot {
            url,
            title,
            text: text.chars().take(TEXT_LIMIT).collect(),
            console,
        })
    }

    /// Clicks the first element matching the CSS `selector`.
    ///
    /// The element is scrolled into view and clicked with `el.click()` (which
    /// runs inline handlers and dispatches a bubbling `click` event). Returns
    /// `Err("element not found: <selector>")` when nothing matches (including
    /// when the selector is not valid CSS).
    pub fn click(&mut self, selector: &str) -> Result<(), String> {
        let selector_json = serde_json::to_string(selector)
            .map_err(|e| format!("failed to encode the selector: {e}"))?;
        let js = format!(
            "(function(){{var el;try{{el=document.querySelector({selector_json});}}catch(e){{return null;}}if(!el)return null;try{{el.scrollIntoView({{block:'center',inline:'center'}});}}catch(e){{}}el.click();return true;}})()"
        );
        match self.eval(&js)?.as_str() {
            "true" => Ok(()),
            "null" => Err(format!("element not found: {selector}")),
            other => Err(format!(
                "unexpected result while clicking {selector}: {other}"
            )),
        }
    }

    /// Focuses the first element matching the CSS `selector` and sets its text.
    ///
    /// * `input` / `textarea`: sets `value` (using the native prototype setter
    ///   so React-style controlled inputs notice) and dispatches bubbling
    ///   `input` and `change` events.
    /// * contenteditable elements: replaces `textContent` and dispatches
    ///   bubbling `input` and `change` events.
    ///
    /// Returns `Err("element not found: <selector>")` when nothing matches.
    pub fn type_text(&mut self, selector: &str, text: &str) -> Result<(), String> {
        let selector_json = serde_json::to_string(selector)
            .map_err(|e| format!("failed to encode the selector: {e}"))?;
        let text_json =
            serde_json::to_string(text).map_err(|e| format!("failed to encode the text: {e}"))?;
        let js = format!(
            "(function(){{var sel={selector_json},text={text_json};var el;try{{el=document.querySelector(sel);}}catch(e){{return 'missing';}}if(!el)return 'missing';el.focus();var tag=(el.tagName||'').toUpperCase();if(tag==='INPUT'||tag==='TEXTAREA'){{var proto=tag==='TEXTAREA'?window.HTMLTextAreaElement.prototype:window.HTMLInputElement.prototype;var desc=Object.getOwnPropertyDescriptor(proto,'value');if(desc&&desc.set){{desc.set.call(el,text);}}else{{el.value=text;}}el.dispatchEvent(new Event('input',{{bubbles:true}}));el.dispatchEvent(new Event('change',{{bubbles:true}}));return 'ok';}}if(el.isContentEditable){{el.textContent=text;el.dispatchEvent(new Event('input',{{bubbles:true}}));el.dispatchEvent(new Event('change',{{bubbles:true}}));return 'ok';}}return 'not-editable';}})()"
        );
        match self.eval(&js)?.as_str() {
            "ok" => Ok(()),
            "missing" => Err(format!("element not found: {selector}")),
            "not-editable" => Err(format!(
                "element is not an input, textarea, or contenteditable: {selector}"
            )),
            other => Err(format!(
                "unexpected result while typing into {selector}: {other}"
            )),
        }
    }

    /// Sleeps for `ms` milliseconds. A convenience for pages that need time
    /// to react; nothing is polled or read while sleeping.
    pub fn wait_ms(&mut self, ms: u64) {
        thread::sleep(Duration::from_millis(ms));
    }

    /// Captures a PNG screenshot of the viewport and writes it to `path`.
    ///
    /// Missing parent directories are created.
    pub fn screenshot(&mut self, path: &Path) -> Result<(), String> {
        let response = self
            .ws
            .call("Page.captureScreenshot", json!({ "format": "png" }))?;
        let encoded = response
            .get("data")
            .and_then(Value::as_str)
            .ok_or_else(|| "the browser returned no screenshot data".to_string())?;
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(encoded)
            .map_err(|e| format!("failed to decode the screenshot: {e}"))?;
        if let Some(parent) = path.parent().filter(|p| !p.as_os_str().is_empty()) {
            fs::create_dir_all(parent).map_err(|e| {
                format!(
                    "failed to create screenshot directory {}: {e}",
                    parent.display()
                )
            })?;
        }
        fs::write(path, &bytes)
            .map_err(|e| format!("failed to write screenshot {}: {e}", path.display()))?;
        Ok(())
    }

    /// Kills the browser process and removes the automatically created profile
    /// directory (a caller-supplied `user_data_dir` is left in place).
    pub fn close(self) {
        drop(self);
    }
}

impl Drop for Browser {
    fn drop(&mut self) {
        if let Some(mut child) = self.child.take() {
            terminate_child(&mut child);
        }
        if let Some(dir) = self.profile_dir.take() {
            remove_profile_dir(&dir);
        }
    }
}

/// Finds a Chrome/Edge executable.
///
/// Resolution order:
/// 1. the `CCD_BROWSER_PATH` environment variable, if it points to an existing
///    file (a missing or empty value is ignored);
/// 2. standard install locations for Chrome, Edge and Chromium on Windows,
///    macOS and Linux;
/// 3. well-known executable names looked up on `PATH`.
pub fn find_browser() -> Option<PathBuf> {
    find_browser_with_override(std::env::var_os("CCD_BROWSER_PATH").as_deref())
}

fn find_browser_with_override(env_override: Option<&OsStr>) -> Option<PathBuf> {
    if let Some(raw) = env_override {
        if !raw.is_empty() {
            let path = PathBuf::from(raw);
            if path.is_file() {
                return Some(path);
            }
        }
    }

    for candidate in standard_browser_candidates() {
        if candidate.is_file() {
            return Some(candidate);
        }
    }

    let path_var = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path_var) {
        for name in PATH_BROWSER_NAMES {
            let candidate = dir.join(name);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

const PATH_BROWSER_NAMES: &[&str] = &[
    "google-chrome",
    "google-chrome-stable",
    "chrome",
    "chromium",
    "chromium-browser",
    "microsoft-edge",
    "microsoft-edge-stable",
    "msedge",
    "chrome.exe",
    "msedge.exe",
];

fn standard_browser_candidates() -> Vec<PathBuf> {
    let mut candidates: Vec<PathBuf> = Vec::new();

    #[cfg(target_os = "windows")]
    {
        candidates.extend(
            [
                r"C:\Program Files\Google\Chrome\Application\chrome.exe",
                r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
                r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
                r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
                r"C:\Program Files\Chromium\Application\chrome.exe",
                r"C:\Program Files (x86)\Chromium\Application\chrome.exe",
            ]
            .into_iter()
            .map(PathBuf::from),
        );
        if let Some(local_app_data) = std::env::var_os("LOCALAPPDATA") {
            let base = PathBuf::from(local_app_data);
            candidates.push(base.join(r"Google\Chrome\Application\chrome.exe"));
            candidates.push(base.join(r"Microsoft\Edge\Application\msedge.exe"));
            candidates.push(base.join(r"Chromium\Application\chrome.exe"));
        }
    }

    #[cfg(target_os = "macos")]
    {
        candidates.extend(
            [
                "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
                "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
                "/Applications/Chromium.app/Contents/MacOS/Chromium",
                "/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary",
            ]
            .into_iter()
            .map(PathBuf::from),
        );
        if let Some(home) = std::env::var_os("HOME") {
            let base = PathBuf::from(home).join("Applications");
            candidates.push(base.join("Google Chrome.app/Contents/MacOS/Google Chrome"));
            candidates.push(base.join("Microsoft Edge.app/Contents/MacOS/Microsoft Edge"));
            candidates.push(base.join("Chromium.app/Contents/MacOS/Chromium"));
        }
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    {
        candidates.extend(
            [
                "/usr/bin/google-chrome",
                "/usr/bin/google-chrome-stable",
                "/usr/bin/chromium",
                "/usr/bin/chromium-browser",
                "/usr/bin/microsoft-edge",
                "/usr/bin/microsoft-edge-stable",
                "/snap/bin/chromium",
                "/opt/google/chrome/chrome",
                "/opt/microsoft/msedge/msedge",
            ]
            .into_iter()
            .map(PathBuf::from),
        );
    }

    candidates
}

static PROFILE_COUNTER: AtomicU64 = AtomicU64::new(0);

fn auto_profile_dir() -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_nanos())
        .unwrap_or(0);
    let counter = PROFILE_COUNTER.fetch_add(1, Ordering::Relaxed);
    std::env::temp_dir().join(format!(
        "cmdc-browser-{}-{nanos}-{counter}",
        std::process::id()
    ))
}

fn pick_free_port() -> Result<u16, String> {
    let listener = TcpListener::bind(("127.0.0.1", 0))
        .map_err(|e| format!("failed to find a free local port for DevTools: {e}"))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("failed to read the local DevTools port: {e}"))?
        .port();
    drop(listener);
    Ok(port)
}

fn launch_attempt(
    config: &BrowserConfig,
    executable: &Path,
    profile_dir: &Path,
    no_sandbox: bool,
) -> Result<(WsClient, Child), String> {
    let port = pick_free_port()?;
    let mut command = build_command(executable, config, profile_dir, port, no_sandbox);
    let mut child = command
        .spawn()
        .map_err(|e| format!("failed to start {}: {e}", executable.display()))?;

    let result = (|| -> Result<WsClient, String> {
        wait_for_devtools(&mut child, port, config.timeout)?;
        let ws_url = find_page_ws_url(port, config.timeout)?;
        let mut ws = WsClient::connect(&ws_url, config.timeout)?;
        ws.call("Page.enable", Value::Null)?;
        ws.enable_lifecycle_events();
        ws.call("Runtime.enable", Value::Null)?;
        ws.call("Log.enable", Value::Null)?;
        let (width, height) = (config.viewport.0.max(1), config.viewport.1.max(1));
        // `--window-size` can include browser chrome on some platforms; pin
        // the layout viewport as well.
        let _ = ws.call(
            "Emulation.setDeviceMetricsOverride",
            json!({
                "width": width,
                "height": height,
                "deviceScaleFactor": 1,
                "mobile": false
            }),
        );
        let _ = ws.call("Page.bringToFront", Value::Null);
        Ok(ws)
    })();

    match result {
        Ok(ws) => Ok((ws, child)),
        Err(error) => {
            terminate_child(&mut child);
            Err(error)
        }
    }
}

fn build_command(
    executable: &Path,
    config: &BrowserConfig,
    profile_dir: &Path,
    port: u16,
    no_sandbox: bool,
) -> Command {
    let mut command = Command::new(executable);
    if config.headless {
        command.arg("--headless=new");
    }
    command.arg(format!("--remote-debugging-port={port}"));
    let mut user_data_dir = OsString::from("--user-data-dir=");
    user_data_dir.push(profile_dir.as_os_str());
    command.arg(user_data_dir);
    command.arg(format!(
        "--window-size={},{}",
        config.viewport.0.max(1),
        config.viewport.1.max(1)
    ));
    command.arg("--disable-gpu");
    command.arg("--no-first-run");
    command.arg("--no-default-browser-check");
    command.arg("--disable-extensions");
    command.arg("--disable-background-networking");
    if no_sandbox {
        command.arg("--no-sandbox");
    }
    command.arg("about:blank");
    command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    command
}

fn wait_for_devtools(child: &mut Child, port: u16, timeout: Duration) -> Result<(), String> {
    let deadline = Instant::now() + timeout;
    let mut last_error = "no response yet".to_string();
    loop {
        if let Ok(Some(status)) = child.try_wait() {
            return Err(format!(
                "browser exited before the DevTools endpoint became ready ({status})"
            ));
        }
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            break;
        }
        let request_timeout = remaining.min(Duration::from_millis(800));
        match http::request(port, "GET", "/json/version", request_timeout) {
            Ok(response) if response.status == 200 => {
                match serde_json::from_slice::<Value>(&response.body) {
                    Ok(version)
                        if version
                            .get("webSocketDebuggerUrl")
                            .and_then(Value::as_str)
                            .is_some() =>
                    {
                        return Ok(());
                    }
                    Ok(_) => {
                        last_error =
                            "DevTools /json/version has no webSocketDebuggerUrl".to_string();
                    }
                    Err(e) => last_error = format!("invalid JSON from /json/version: {e}"),
                }
            }
            Ok(response) => {
                last_error = format!("DevTools /json/version returned HTTP {}", response.status);
            }
            Err(e) => last_error = e,
        }
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            break;
        }
        thread::sleep(remaining.min(Duration::from_millis(100)));
    }
    Err(format!(
        "the DevTools endpoint on 127.0.0.1:{port} was not ready within {timeout:?}: {last_error}"
    ))
}

fn find_page_ws_url(port: u16, timeout: Duration) -> Result<String, String> {
    let mut notes: Vec<String> = Vec::new();

    // Current Chrome/Edge require PUT here (GET returns 405).
    match http::request(port, "PUT", "/json/new?url=about:blank", timeout) {
        Ok(response) if (200..300).contains(&response.status) => {
            match serde_json::from_slice::<Value>(&response.body) {
                Ok(target) => {
                    if let Some(ws_url) = target.get("webSocketDebuggerUrl").and_then(Value::as_str)
                    {
                        return Ok(ws_url.to_string());
                    }
                    notes.push("PUT /json/new returned no webSocketDebuggerUrl".to_string());
                }
                Err(e) => notes.push(format!("PUT /json/new returned invalid JSON: {e}")),
            }
        }
        Ok(response) => notes.push(format!("PUT /json/new returned HTTP {}", response.status)),
        Err(e) => notes.push(format!("PUT /json/new failed: {e}")),
    }

    // Fallback: reuse an existing page target.
    match http::request(port, "GET", "/json/list", timeout) {
        Ok(response) if response.status == 200 => {
            match serde_json::from_slice::<Vec<Value>>(&response.body) {
                Ok(targets) => {
                    let pages: Vec<&Value> = targets
                        .iter()
                        .filter(|target| {
                            target.get("type").and_then(Value::as_str) == Some("page")
                                && target
                                    .get("webSocketDebuggerUrl")
                                    .and_then(Value::as_str)
                                    .is_some()
                        })
                        .collect();
                    let chosen = pages
                        .iter()
                        .find(|target| {
                            target.get("url").and_then(Value::as_str) == Some("about:blank")
                        })
                        .or_else(|| pages.first());
                    if let Some(ws_url) = chosen
                        .and_then(|target| target.get("webSocketDebuggerUrl"))
                        .and_then(Value::as_str)
                    {
                        return Ok(ws_url.to_string());
                    }
                    notes.push("GET /json/list exposed no page target".to_string());
                }
                Err(e) => notes.push(format!("GET /json/list returned invalid JSON: {e}")),
            }
        }
        Ok(response) => notes.push(format!("GET /json/list returned HTTP {}", response.status)),
        Err(e) => notes.push(format!("GET /json/list failed: {e}")),
    }

    Err(format!(
        "no DevTools page target is available on 127.0.0.1:{port} ({})",
        notes.join("; ")
    ))
}

fn terminate_child(child: &mut Child) {
    let _ = child.kill();
    let _ = child.wait();
}

fn remove_profile_dir(dir: &Path) {
    for attempt in 0..20 {
        match fs::remove_dir_all(dir) {
            Ok(()) => return,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return,
            Err(_) if attempt + 1 < 20 => thread::sleep(Duration::from_millis(50)),
            Err(_) => return,
        }
    }
}

fn format_exception_details(details: &Value) -> String {
    if let Some(description) = details
        .pointer("/exception/description")
        .and_then(Value::as_str)
    {
        return description.to_string();
    }
    if let Some(text) = details.get("text").and_then(Value::as_str) {
        if let Some(value) = details.pointer("/exception/value") {
            return format!("{text}: {value}");
        }
        return text.to_string();
    }
    "unknown JavaScript exception".to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn browser_config_defaults_match_the_documented_values() {
        let config = BrowserConfig::default();
        assert_eq!(config.executable, None);
        assert!(config.headless);
        assert_eq!(config.user_data_dir, None);
        assert_eq!(config.timeout, Duration::from_secs(15));
        assert_eq!(config.viewport, (1280, 800));
    }

    #[test]
    fn snapshot_default_is_empty() {
        let snapshot = PageSnapshot::default();
        assert!(snapshot.url.is_empty());
        assert!(snapshot.title.is_empty());
        assert!(snapshot.text.is_empty());
        assert!(snapshot.console.is_empty());
    }

    #[test]
    fn existing_env_override_wins() {
        let current = std::env::current_exe().expect("current test executable");
        assert_eq!(
            find_browser_with_override(Some(current.as_os_str())),
            Some(current)
        );
    }

    #[test]
    fn missing_or_empty_env_override_falls_through() {
        let missing = OsStr::new("cmdc-browser-definitely-not-a-real-browser");
        assert_ne!(
            find_browser_with_override(Some(missing)),
            Some(PathBuf::from("cmdc-browser-definitely-not-a-real-browser"))
        );
        let empty = OsStr::new("");
        assert_ne!(
            find_browser_with_override(Some(empty)),
            Some(PathBuf::new())
        );
    }
}
