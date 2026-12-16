//! The synchronous LSP client: child process, reader thread and request routing.

use crate::protocol::{
    map_completion, parse_publish_diagnostics, read_frame, server_request_result, write_frame,
};
use crate::uri::{file_uri, normalize_file_path, resolve_workspace_root, uri_key};
use crate::{CompletionItem, Diagnostic};
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::io::{BufRead, BufReader, BufWriter};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStderr, ChildStdin, ChildStdout, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Sender};
use std::sync::{Arc, Mutex, MutexGuard};
use std::thread::{self, JoinHandle};
use std::time::Duration;

/// Upper bound on `initialize`, as agreed by the API contract.
const INITIALIZE_TIMEOUT: Duration = Duration::from_secs(15);
/// `shutdown` gets a short budget; the child is killed afterwards regardless.
const SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(3);
/// Upper bound on a `textDocument/completion` request.
const COMPLETION_TIMEOUT: Duration = Duration::from_secs(10);
/// The completion list is capped so a broad query cannot flood the GUI.
const MAX_COMPLETION_ITEMS: usize = 200;
/// How many stderr lines are kept for error messages.
const STDERR_LINES_KEPT: usize = 40;
/// Longest stderr line kept, in bytes.
const STDERR_LINE_MAX_BYTES: usize = 500;
/// `CREATE_NO_WINDOW` from the Win32 process creation flags.
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// A JSON-RPC/LSP client connected to a language-server child process.
///
/// The client is synchronous: every method returns once the operation is done
/// or its timeout elapsed. A background reader thread owns the server's stdout,
/// routes responses to waiting callers, caches diagnostics and answers
/// server-to-client requests. `LspClient` is `Send` (so it can live in a GUI
/// worker thread) but its methods take `&mut self`; wrap it in a `Mutex` to
/// share it. Dropping the client kills the child process.
pub struct LspClient {
    shared: Arc<Shared>,
    child: Mutex<Option<Child>>,
    reader: Option<JoinHandle<()>>,
    stderr: Option<JoinHandle<()>>,
    next_id: u64,
    root: PathBuf,
    root_uri: String,
    versions: HashMap<String, i64>,
}

struct Shared {
    writer: Mutex<BufWriter<ChildStdin>>,
    pending: Mutex<HashMap<u64, Sender<Value>>>,
    diagnostics: Mutex<HashMap<String, Vec<Diagnostic>>>,
    alive: AtomicBool,
    root_uri: String,
    workspace_name: String,
    stderr_tail: Mutex<VecDeque<String>>,
}

impl Shared {
    fn send(&self, message: &Value) -> Result<(), String> {
        if !self.alive.load(Ordering::SeqCst) {
            return Err("LSP server is not running".to_string());
        }
        let result = {
            let mut writer = lock(&self.writer);
            write_frame(&mut *writer, message)
        };
        if let Err(error) = result {
            // A broken pipe is fatal for every request in flight; fail them
            // immediately instead of letting each one run into its timeout.
            self.alive.store(false, Ordering::SeqCst);
            self.fail_pending();
            return Err(error);
        }
        Ok(())
    }

    fn fail_pending(&self) {
        let waiters = {
            let mut pending = lock(&self.pending);
            std::mem::take(&mut *pending)
        };
        drop(waiters);
    }

    fn push_log(&self, line: String) {
        let mut tail = lock(&self.stderr_tail);
        if tail.len() == STDERR_LINES_KEPT {
            tail.pop_front();
        }
        tail.push_back(line);
    }

    fn stderr_suffix(&self) -> String {
        let tail = lock(&self.stderr_tail);
        if tail.is_empty() {
            return String::new();
        }
        let lines: Vec<&str> = tail
            .iter()
            .rev()
            .take(6)
            .rev()
            .map(String::as_str)
            .collect();
        format!(
            "\nserver stderr (last {} lines):\n{}",
            lines.len(),
            lines.join("\n")
        )
    }
}

impl LspClient {
    /// Spawn `command` with `args` in `root` and perform the LSP handshake.
    ///
    /// `initialize` must be answered within 15 seconds; if it fails the child is
    /// killed and the error is returned. The `initialized` notification is sent
    /// once the handshake succeeds.
    pub fn start(command: &str, args: &[String], root: &Path) -> Result<LspClient, String> {
        let root = resolve_workspace_root(root)?;
        let root_uri = file_uri(&root);
        let workspace_name = root
            .file_name()
            .and_then(|name| name.to_str())
            .filter(|name| !name.is_empty())
            .unwrap_or("workspace")
            .to_string();
        let mut child = spawn_server(command, args, &root)?;
        let (stdin, stdout, stderr) =
            match (child.stdin.take(), child.stdout.take(), child.stderr.take()) {
                (Some(stdin), Some(stdout), Some(stderr)) => (stdin, stdout, stderr),
                _ => {
                    kill_child(&mut child);
                    return Err("failed to capture the LSP server's stdio pipes".to_string());
                }
            };
        let shared = Arc::new(Shared {
            writer: Mutex::new(BufWriter::new(stdin)),
            pending: Mutex::new(HashMap::new()),
            diagnostics: Mutex::new(HashMap::new()),
            alive: AtomicBool::new(true),
            root_uri: root_uri.clone(),
            workspace_name,
            stderr_tail: Mutex::new(VecDeque::new()),
        });
        let reader = match spawn_reader(stdout, Arc::clone(&shared)) {
            Ok(handle) => handle,
            Err(error) => {
                kill_child(&mut child);
                return Err(error);
            }
        };
        let stderr_thread = spawn_stderr(stderr, Arc::clone(&shared));
        let mut client = LspClient {
            shared,
            child: Mutex::new(Some(child)),
            reader: Some(reader),
            stderr: stderr_thread,
            next_id: 1,
            root,
            root_uri,
            versions: HashMap::new(),
        };
        client.initialize()?;
        Ok(client)
    }

    /// Whether the server process is still running and its stdout is open.
    ///
    /// Returns `false` after [`LspClient::shutdown`], after the server exits, or
    /// once the reader thread has seen EOF. Safe to call at any time.
    pub fn is_alive(&self) -> bool {
        if !self.shared.alive.load(Ordering::SeqCst) {
            return false;
        }
        let mut child = lock(&self.child);
        match child.as_mut() {
            Some(child) => matches!(child.try_wait(), Ok(None)),
            None => false,
        }
    }

    /// Send `textDocument/didOpen` with version 1 and the full document text.
    ///
    /// `path` may be absolute or relative to the workspace root passed to
    /// [`LspClient::start`]. The same path (or any equivalent spelling) can be
    /// passed to the other methods.
    pub fn did_open(&mut self, path: &str, language_id: &str, text: &str) -> Result<(), String> {
        let uri = self.uri_for(path);
        self.notify(
            "textDocument/didOpen",
            json!({
                "textDocument": {
                    "uri": uri.clone(),
                    "languageId": language_id,
                    "version": 1,
                    "text": text,
                }
            }),
        )?;
        self.versions.insert(uri, 1);
        Ok(())
    }

    /// Send `textDocument/didChange` using full-text sync and a bumped version.
    pub fn did_change(&mut self, path: &str, text: &str) -> Result<(), String> {
        let uri = self.uri_for(path);
        let version = self.versions.get(&uri).copied().unwrap_or(0) + 1;
        self.notify(
            "textDocument/didChange",
            json!({
                "textDocument": { "uri": uri.clone(), "version": version },
                "contentChanges": [{ "text": text }],
            }),
        )?;
        self.versions.insert(uri, version);
        Ok(())
    }

    /// Return the most recent diagnostics published for `path`.
    ///
    /// This only reads the cache filled by the reader thread, so it never
    /// blocks. It returns an empty list when nothing has been published yet or
    /// when the server cleared the file's diagnostics.
    pub fn diagnostics(&mut self, path: &str) -> Vec<Diagnostic> {
        let key = uri_key(&self.uri_for(path));
        let cache = lock(&self.shared.diagnostics);
        cache.get(&key).cloned().unwrap_or_default()
    }

    /// Request completions at a 0-based LSP position (line and UTF-16 column).
    ///
    /// Waits at most 10 seconds for the server. The result is capped at 200
    /// items; `CompletionList` and array responses are both accepted.
    pub fn completion(
        &mut self,
        path: &str,
        line: u32,
        character: u32,
    ) -> Result<Vec<CompletionItem>, String> {
        let uri = self.uri_for(path);
        let result = self.request(
            "textDocument/completion",
            json!({
                "textDocument": { "uri": uri },
                "position": { "line": line, "character": character },
            }),
            COMPLETION_TIMEOUT,
        )?;
        Ok(map_completion(&result, MAX_COMPLETION_ITEMS))
    }

    /// Ask the server to shut down, send `exit`, then kill and reap the child.
    ///
    /// Safe to call multiple times and on an already-dead server. `Drop` does
    /// the same cleanup without the polite requests.
    pub fn shutdown(&mut self) {
        if self.shared.alive.load(Ordering::SeqCst) {
            // Best effort: ignore timeouts and protocol errors, the child is
            // killed below in every case.
            let _ = self.request("shutdown", Value::Null, SHUTDOWN_TIMEOUT);
            let _ = self.notify("exit", Value::Null);
        }
        self.terminate();
    }

    fn initialize(&mut self) -> Result<(), String> {
        let root_uri = self.root_uri.clone();
        let params = json!({
            "processId": std::process::id(),
            "rootUri": root_uri,
            "capabilities": {
                "textDocument": {
                    "synchronization": { "didSave": true, "willSave": false },
                    "completion": {
                        "completionItem": {
                            "snippetSupport": false,
                            "documentationFormat": ["plaintext"],
                        },
                        "contextSupport": true,
                    },
                    "publishDiagnostics": {},
                },
                "window": { "workDoneProgress": true },
            },
            "clientInfo": { "name": "Command Code Desktop", "version": "0.0.1" },
        });
        self.request("initialize", params, INITIALIZE_TIMEOUT)?;
        self.notify("initialized", json!({}))
    }

    /// Send a notification (no response expected).
    fn notify(&self, method: &str, params: Value) -> Result<(), String> {
        let message = json!({ "jsonrpc": "2.0", "method": method, "params": params });
        self.shared.send(&message)
    }

    /// Send a request and block until its response arrives or `timeout` elapses.
    fn request(&mut self, method: &str, params: Value, timeout: Duration) -> Result<Value, String> {
        if !self.shared.alive.load(Ordering::SeqCst) {
            return Err(format!(
                "LSP server is not running (request `{method}` failed){}",
                self.shared.stderr_suffix()
            ));
        }
        let id = self.next_id;
        self.next_id = self.next_id.wrapping_add(1);
        let (sender, receiver) = mpsc::channel();
        // Register the waiter before writing so a fast server's response cannot
        // arrive before the route exists.
        lock(&self.shared.pending).insert(id, sender);
        // The reader may have hit EOF between the first check and the insert;
        // re-check so this call fails fast instead of waiting for the timeout.
        if !self.shared.alive.load(Ordering::SeqCst) {
            lock(&self.shared.pending).remove(&id);
            return Err(format!(
                "LSP server stopped (request `{method}` failed){}",
                self.shared.stderr_suffix()
            ));
        }
        let message = json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params });
        if let Err(error) = self.shared.send(&message) {
            lock(&self.shared.pending).remove(&id);
            return Err(error);
        }
        match receiver.recv_timeout(timeout) {
            Ok(response) => {
                if let Some(error) = response.get("error") {
                    if !error.is_null() {
                        return Err(format!(
                            "LSP server rejected `{method}`: {}",
                            describe_error(error)
                        ));
                    }
                }
                Ok(response.get("result").cloned().unwrap_or(Value::Null))
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {
                lock(&self.shared.pending).remove(&id);
                Err(format!(
                    "timed out after {}s waiting for the LSP response to `{method}`{}",
                    timeout.as_secs(),
                    self.shared.stderr_suffix()
                ))
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => Err(format!(
                "LSP server closed the connection while waiting for `{method}`{}",
                self.shared.stderr_suffix()
            )),
        }
    }

    fn uri_for(&self, path: &str) -> String {
        file_uri(&normalize_file_path(&self.root, path))
    }

    /// Mark the client dead, kill and reap the child, and stop the threads.
    fn terminate(&mut self) {
        self.shared.alive.store(false, Ordering::SeqCst);
        let child = { lock(&self.child).take() };
        if let Some(mut child) = child {
            kill_child(&mut child);
        }
        // Killing the child closes its stdout/stderr, so both threads reach EOF
        // promptly and the joins do not block.
        if let Some(reader) = self.reader.take() {
            let _ = reader.join();
        }
        if let Some(stderr) = self.stderr.take() {
            let _ = stderr.join();
        }
        self.shared.fail_pending();
    }
}

impl Drop for LspClient {
    fn drop(&mut self) {
        self.terminate();
    }
}

fn spawn_server(command: &str, args: &[String], root: &Path) -> Result<Child, String> {
    let mut process = Command::new(command);
    process
        .args(args)
        .current_dir(root)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // The GUI has no console; do not flash a console window for the server.
        process.creation_flags(CREATE_NO_WINDOW);
    }
    process
        .spawn()
        .map_err(|e| format!("failed to start LSP server `{command}`: {e}"))
}

fn kill_child(child: &mut Child) {
    let _ = child.kill();
    let _ = child.wait();
}

/// Reader thread: frames messages, routes responses, caches diagnostics and
/// answers server requests until the server's stdout reaches EOF.
fn spawn_reader(stdout: ChildStdout, shared: Arc<Shared>) -> Result<JoinHandle<()>, String> {
    thread::Builder::new()
        .name("cmdc-lsp-reader".to_string())
        .spawn(move || {
            let mut reader = BufReader::new(stdout);
            let mut failure: Option<String> = None;
            loop {
                match read_frame(&mut reader) {
                    Ok(Some(message)) => handle_incoming(&shared, message),
                    Ok(None) => break,
                    Err(error) => {
                        failure = Some(error);
                        break;
                    }
                }
            }
            // EOF or a broken stream: the connection is unusable now. Wake every
            // waiting caller with a disconnect and mark the client dead.
            shared.alive.store(false, Ordering::SeqCst);
            shared.fail_pending();
            if let Some(error) = failure {
                shared.push_log(format!("LSP reader stopped: {error}"));
            }
        })
        .map_err(|e| format!("failed to spawn the LSP reader thread: {e}"))
}

/// Best-effort drain of the child's stderr. Without a reader a chatty server
/// (rust-analyzer logs a lot) could fill the pipe buffer and block.
fn spawn_stderr(stderr: ChildStderr, shared: Arc<Shared>) -> Option<JoinHandle<()>> {
    thread::Builder::new()
        .name("cmdc-lsp-stderr".to_string())
        .spawn(move || {
            let mut reader = BufReader::new(stderr);
            let mut line = Vec::new();
            loop {
                line.clear();
                match reader.read_until(b'\n', &mut line) {
                    Ok(0) | Err(_) => break,
                    Ok(_) => {
                        let text = String::from_utf8_lossy(&line);
                        let text = text.trim_end();
                        if text.is_empty() {
                            continue;
                        }
                        let kept = truncate_on_char_boundary(text, STDERR_LINE_MAX_BYTES);
                        shared.push_log(kept.to_string());
                    }
                }
            }
        })
        .ok()
}

fn truncate_on_char_boundary(text: &str, max_bytes: usize) -> &str {
    if text.len() <= max_bytes {
        return text;
    }
    let mut end = max_bytes;
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    &text[..end]
}

/// Handle one message received from the server.
fn handle_incoming(shared: &Shared, message: Value) {
    let method = message.get("method").and_then(Value::as_str);
    let id = message.get("id").cloned();
    match (method, id) {
        // Server-to-client request: always answer, otherwise the server hangs.
        (Some(method), Some(id)) => {
            let params = message.get("params").cloned().unwrap_or(Value::Null);
            let result =
                server_request_result(method, &params, &shared.root_uri, &shared.workspace_name);
            let response = json!({ "jsonrpc": "2.0", "id": id, "result": result });
            if let Err(error) = shared.send(&response) {
                shared.push_log(format!(
                    "failed to answer server request `{method}`: {error}"
                ));
            }
        }
        // Notification: the only one we act on is publishDiagnostics.
        (Some("textDocument/publishDiagnostics"), None) => {
            if let Some(params) = message.get("params") {
                if let Some((uri, diagnostics)) = parse_publish_diagnostics(params) {
                    let key = uri_key(&uri);
                    let mut cache = lock(&shared.diagnostics);
                    if diagnostics.is_empty() {
                        cache.remove(&key);
                    } else {
                        cache.insert(key, diagnostics);
                    }
                }
            }
        }
        (Some(_), None) => {}
        // Response to one of our requests: wake the waiting caller.
        (None, Some(id)) => {
            let Some(request_id) = id.as_u64() else {
                return;
            };
            let waiter = { lock(&shared.pending).remove(&request_id) };
            if let Some(waiter) = waiter {
                let _ = waiter.send(message);
            }
        }
        (None, None) => {}
    }
}

fn describe_error(error: &Value) -> String {
    match error {
        Value::Object(fields) => {
            let mut text = fields
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or("unknown error")
                .to_string();
            if let Some(code) = fields.get("code").and_then(Value::as_i64) {
                text.push_str(" (code ");
                text.push_str(&code.to_string());
                text.push(')');
            }
            text
        }
        other => other.to_string(),
    }
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}
