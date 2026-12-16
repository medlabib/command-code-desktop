//! Minimal LSP server used by the `cmdc-lsp` tests.
//!
//! It speaks real LSP framing over stdio and implements just enough for the
//! client tests:
//!
//! * `initialize` → capabilities (`completionProvider`, `textDocumentSync: 1`)
//! * `textDocument/didOpen` / `didChange` → publish one diagnostic for the first
//!   `ERROR` occurrence in the text (or an empty list when there is none)
//! * `textDocument/completion` → `mock_item` plus an item derived from the
//!   identifier prefix before the cursor (`fo` → `fo_mock`)
//! * `shutdown` → `null` result; `exit` → the process quits
//! * unknown requests → JSON-RPC error `-32601`; notifications are ignored
//!
//! With `--server-requests` the mock additionally sends four server-to-client
//! requests (`workspace/configuration`, `client/registerCapability`,
//! `workspace/workspaceFolders` and an unknown method) and delays its
//! `initialize` response until the client answered all of them, then verifies
//! the answers and panics (failing the client's handshake) on a mismatch. The
//! tests use this mode to prove the client answers server requests end to end.
//!
//! Run it directly only for debugging; the tests spawn it automatically.

use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{self, BufRead, BufReader, Write};

/// What a response to one of the mock's self-initiated requests must look like.
#[derive(Clone, Copy)]
enum Check {
    Configuration(usize),
    RegisterCapability,
    WorkspaceFolders,
    Unknown,
}

struct State {
    documents: HashMap<String, String>,
    /// Whether the `--server-requests` handshake exercise is enabled.
    server_requests: bool,
    /// The exercise runs once, on the first `initialize`.
    exercised: bool,
    /// `initialize` id held back until all server-request answers arrived.
    deferred_initialize: Option<Value>,
    expected_root_uri: Option<String>,
    pending_checks: HashMap<u64, Check>,
    next_check_id: u64,
}

fn main() {
    let server_requests = std::env::args().any(|argument| argument == "--server-requests");
    let stdin = io::stdin();
    let mut reader = BufReader::new(stdin.lock());
    let stdout = io::stdout();
    let mut out = stdout.lock();
    let mut state = State {
        documents: HashMap::new(),
        server_requests,
        exercised: false,
        deferred_initialize: None,
        expected_root_uri: None,
        pending_checks: HashMap::new(),
        next_check_id: 9001,
    };

    while let Some(body) = read_message(&mut reader) {
        let Ok(message) = serde_json::from_slice::<Value>(&body) else {
            continue;
        };
        let method = message
            .get("method")
            .and_then(Value::as_str)
            .map(str::to_string);
        let id = message.get("id").cloned();
        let params = message.get("params").cloned().unwrap_or(Value::Null);

        match (method.as_deref(), id) {
            (Some("initialize"), Some(id)) => {
                if state.server_requests && !state.exercised {
                    state.exercised = true;
                    state.expected_root_uri = params["rootUri"].as_str().map(str::to_string);
                    let items = json!([{"section": "mock"}, {}]);
                    send_check(
                        &mut out,
                        &mut state,
                        "workspace/configuration",
                        json!({ "items": items }),
                        Check::Configuration(2),
                    );
                    send_check(
                        &mut out,
                        &mut state,
                        "client/registerCapability",
                        json!({ "registrations": [] }),
                        Check::RegisterCapability,
                    );
                    send_check(
                        &mut out,
                        &mut state,
                        "workspace/workspaceFolders",
                        Value::Null,
                        Check::WorkspaceFolders,
                    );
                    send_check(
                        &mut out,
                        &mut state,
                        "mock/unknownRequest",
                        json!({}),
                        Check::Unknown,
                    );
                    state.deferred_initialize = Some(id);
                } else {
                    respond_initialize(&mut out, &id);
                }
            }
            (Some("textDocument/didOpen"), None) => {
                let uri = params["textDocument"]["uri"].as_str();
                let text = params["textDocument"]["text"].as_str();
                if let (Some(uri), Some(text)) = (uri, text) {
                    state.documents.insert(uri.to_string(), text.to_string());
                    publish_diagnostics(&mut out, uri, text);
                }
            }
            (Some("textDocument/didChange"), None) => {
                let uri = params["textDocument"]["uri"].as_str();
                let text = params["contentChanges"][0]["text"].as_str();
                if let (Some(uri), Some(text)) = (uri, text) {
                    state.documents.insert(uri.to_string(), text.to_string());
                    publish_diagnostics(&mut out, uri, text);
                }
            }
            (Some("textDocument/completion"), Some(id)) => {
                let uri = params["textDocument"]["uri"].as_str().unwrap_or("");
                let line = usize_of(params["position"]["line"].as_u64());
                let character = usize_of(params["position"]["character"].as_u64());
                let text = state.documents.get(uri).map(String::as_str).unwrap_or("");
                let prefix = identifier_prefix(text, line, character);
                let result = json!({
                    "isIncomplete": false,
                    "items": completion_items(&prefix),
                });
                respond(&mut out, &id, result);
            }
            (Some("shutdown"), Some(id)) => respond(&mut out, &id, Value::Null),
            (Some("exit"), None) => break,
            (Some(other), Some(id)) => {
                let response = json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "error": { "code": -32601, "message": format!("method not found: {other}") },
                });
                write_message(&mut out, &response);
            }
            // Unknown notifications (including `initialized`) are ignored.
            (Some(_), None) => {}
            // A response to one of the check requests sent in `--server-requests`
            // mode; once all are answered the held-back `initialize` is answered.
            (None, Some(id)) => {
                let Some(response_id) = id.as_u64() else {
                    continue;
                };
                let Some(check) = state.pending_checks.remove(&response_id) else {
                    continue;
                };
                verify_check(check, &message, state.expected_root_uri.as_deref());
                if state.pending_checks.is_empty() {
                    if let Some(initialize_id) = state.deferred_initialize.take() {
                        respond_initialize(&mut out, &initialize_id);
                    }
                }
            }
            (None, None) => {}
        }
    }
}

/// Send a server-to-client request and remember what its answer must look like.
fn send_check<W: Write>(out: &mut W, state: &mut State, method: &str, params: Value, check: Check) {
    let id = state.next_check_id;
    state.next_check_id += 1;
    let request = json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params });
    write_message(out, &request);
    state.pending_checks.insert(id, check);
}

/// Verify one answer to the mock's own requests; a mismatch panics so the
/// client's `initialize` fails with the reason on stderr.
fn verify_check(check: Check, message: &Value, expected_root_uri: Option<&str>) {
    let result = &message["result"];
    match check {
        Check::Configuration(count) => {
            let ok = result
                .as_array()
                .is_some_and(|items| items.len() == count && items.iter().all(Value::is_null));
            assert!(
                ok,
                "workspace/configuration must be answered with {count} nulls, got {result}"
            );
        }
        Check::RegisterCapability | Check::Unknown => {
            assert!(
                result.is_null(),
                "this request must be answered with a null result, got {result}"
            );
        }
        Check::WorkspaceFolders => {
            let folders = result.as_array().unwrap_or_else(|| {
                panic!("workspace/workspaceFolders must return an array, got {result}")
            });
            assert_eq!(
                folders.len(),
                1,
                "expected exactly one workspace folder: {result}"
            );
            assert_eq!(
                folders[0]["uri"].as_str(),
                expected_root_uri,
                "folder uri must equal the initialize rootUri"
            );
            assert!(
                folders[0]["name"]
                    .as_str()
                    .is_some_and(|name| !name.is_empty()),
                "folder name must be a non-empty string: {result}"
            );
        }
    }
}

fn respond_initialize<W: Write>(out: &mut W, id: &Value) {
    let result = json!({
        "capabilities": {
            "completionProvider": {},
            "textDocumentSync": 1,
        },
        "serverInfo": { "name": "mock-lsp", "version": "0.1.0" },
    });
    respond(out, id, result);
}

fn usize_of(value: Option<u64>) -> usize {
    usize::try_from(value.unwrap_or(0)).unwrap_or(usize::MAX)
}

fn completion_items(prefix: &str) -> Vec<Value> {
    let mut items = vec![json!({
        "label": "mock_item",
        "detail": "mock detail",
        "kind": 3,
        "insertText": "mock_item",
    })];
    if !prefix.is_empty() {
        let label = format!("{prefix}_mock");
        items.push(json!({
            "label": label,
            "insertText": label,
            "kind": 6,
        }));
    }
    items
}

/// Extract the identifier prefix before a 0-based LSP position.
fn identifier_prefix(text: &str, line: usize, character: usize) -> String {
    let Some(line_text) = text.split('\n').nth(line) else {
        return String::new();
    };
    let line_text = line_text.strip_suffix('\r').unwrap_or(line_text);
    // Convert the UTF-16 column to a byte offset on this line.
    let mut units = 0usize;
    let mut byte_end = 0usize;
    for (index, ch) in line_text.char_indices() {
        let width = ch.len_utf16();
        if units + width > character {
            break;
        }
        units += width;
        byte_end = index + ch.len_utf8();
    }
    let before = &line_text[..byte_end];
    let mut prefix: Vec<char> = before
        .chars()
        .rev()
        .take_while(|ch| ch.is_ascii_alphanumeric() || *ch == '_')
        .collect();
    prefix.reverse();
    prefix.into_iter().collect()
}

/// One diagnostic covering the first `ERROR` in `text`, or an empty list.
fn diagnostics_for(text: &str) -> Vec<Value> {
    let Some(index) = text.find("ERROR") else {
        return Vec::new();
    };
    let line = text[..index].matches('\n').count();
    let line_start = text[..index].rfind('\n').map_or(0, |position| position + 1);
    let character: usize = text[line_start..index].chars().map(char::len_utf16).sum();
    let end_character = character + "ERROR".encode_utf16().count();
    vec![json!({
        "range": {
            "start": { "line": line, "character": character },
            "end": { "line": line, "character": end_character },
        },
        "severity": 1,
        "source": "mock",
        "message": "mock error",
    })]
}

fn respond<W: Write>(out: &mut W, id: &Value, result: Value) {
    let response = json!({ "jsonrpc": "2.0", "id": id, "result": result });
    write_message(out, &response);
}

fn publish_diagnostics<W: Write>(out: &mut W, uri: &str, text: &str) {
    let notification = json!({
        "jsonrpc": "2.0",
        "method": "textDocument/publishDiagnostics",
        "params": { "uri": uri, "diagnostics": diagnostics_for(text) },
    });
    write_message(out, &notification);
}

/// Read one framed message, or `None` at EOF / on an unparseable frame.
fn read_message<R: BufRead>(reader: &mut R) -> Option<Vec<u8>> {
    let mut content_length: Option<usize> = None;
    loop {
        let mut line = String::new();
        let read = reader.read_line(&mut line).ok()?;
        if read == 0 {
            return None;
        }
        let header = line.trim_end_matches(['\r', '\n']);
        if header.is_empty() {
            break;
        }
        if let Some((name, value)) = header.split_once(':') {
            if name.trim().eq_ignore_ascii_case("content-length") {
                content_length = value.trim().parse::<usize>().ok();
            }
        }
    }
    let length = content_length?;
    let mut body = vec![0u8; length];
    reader.read_exact(&mut body).ok()?;
    Some(body)
}

/// Write one framed message and flush it.
fn write_message<W: Write>(out: &mut W, message: &Value) {
    let Ok(body) = serde_json::to_vec(message) else {
        return;
    };
    let _ = write!(out, "Content-Length: {}\r\n\r\n", body.len());
    let _ = out.write_all(&body);
    let _ = out.flush();
}
