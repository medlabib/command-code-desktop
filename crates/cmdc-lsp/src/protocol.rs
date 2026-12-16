//! LSP wire framing and pure message-mapping helpers.
//!
//! Everything in this module is independent of processes and threads so it can
//! be unit-tested directly; [`crate::client`] wires it to a child process.

use crate::{CompletionItem, Diagnostic};
use serde_json::{json, Value};
use std::io::{BufRead, Write};

/// Largest LSP body this client is willing to buffer (32 MiB).
const MAX_MESSAGE_BYTES: usize = 32 * 1024 * 1024;
/// Largest single header line accepted before giving up on the stream.
const MAX_HEADER_LINE_BYTES: usize = 16 * 1024;

/// Serialize one JSON-RPC message with `Content-Length` framing.
pub(crate) fn encode_frame(message: &Value) -> Result<Vec<u8>, String> {
    let body =
        serde_json::to_vec(message).map_err(|e| format!("failed to encode LSP message: {e}"))?;
    let mut frame = Vec::with_capacity(body.len() + 32);
    frame.extend_from_slice(format!("Content-Length: {}\r\n\r\n", body.len()).as_bytes());
    frame.extend_from_slice(&body);
    Ok(frame)
}

/// Write one framed JSON-RPC message and flush it to the server.
pub(crate) fn write_frame<W: Write>(writer: &mut W, message: &Value) -> Result<(), String> {
    let frame = encode_frame(message)?;
    writer
        .write_all(&frame)
        .map_err(|e| format!("failed to write to LSP server: {e}"))?;
    writer
        .flush()
        .map_err(|e| format!("failed to flush LSP server stdin: {e}"))
}

/// Read one framed JSON-RPC message. `Ok(None)` means the stream reached EOF at
/// a message boundary; malformed input is reported as an error.
pub(crate) fn read_frame<R: BufRead>(reader: &mut R) -> Result<Option<Value>, String> {
    let mut content_length: Option<usize> = None;
    let mut line = Vec::new();
    loop {
        line.clear();
        let read = reader
            .read_until(b'\n', &mut line)
            .map_err(|e| format!("failed to read LSP header: {e}"))?;
        if read == 0 {
            return Ok(None);
        }
        if line.len() > MAX_HEADER_LINE_BYTES {
            return Err("LSP header line is too long".to_string());
        }
        let text = String::from_utf8_lossy(&line);
        let header = text.trim_end_matches(['\r', '\n']);
        if header.is_empty() {
            break;
        }
        if let Some((name, value)) = header.split_once(':') {
            if name.trim().eq_ignore_ascii_case("content-length") {
                let length = value
                    .trim()
                    .parse::<usize>()
                    .map_err(|_| format!("invalid Content-Length header: {value}"))?;
                content_length = Some(length);
            }
        }
    }
    let Some(length) = content_length else {
        return Err("LSP message is missing a Content-Length header".to_string());
    };
    if length > MAX_MESSAGE_BYTES {
        return Err(format!(
            "LSP message of {length} bytes exceeds the {MAX_MESSAGE_BYTES}-byte limit"
        ));
    }
    let mut body = vec![0u8; length];
    reader
        .read_exact(&mut body)
        .map_err(|e| format!("failed to read LSP message body: {e}"))?;
    serde_json::from_slice(&body)
        .map(Some)
        .map_err(|e| format!("invalid JSON in LSP message: {e}"))
}

/// Result this client returns for a server-to-client request.
///
/// `workspace/configuration` gets one `null` per requested item, so servers that
/// ask for settings (rust-analyzer does once the client advertises workspace
/// configuration) fall back to their defaults instead of blocking.
/// `workspace/workspaceFolders` reports the workspace root; every other request
/// (for example `client/registerCapability`, `window/workDoneProgress/create`
/// and `workspace/applyEdit`) is acknowledged with `null`.
pub(crate) fn server_request_result(
    method: &str,
    params: &Value,
    root_uri: &str,
    workspace_name: &str,
) -> Value {
    match method {
        "workspace/configuration" => {
            let count = params
                .get("items")
                .and_then(Value::as_array)
                .map_or(0, Vec::len);
            Value::Array(vec![Value::Null; count])
        }
        "workspace/workspaceFolders" => json!([{ "uri": root_uri, "name": workspace_name }]),
        _ => Value::Null,
    }
}

/// Parse `textDocument/publishDiagnostics` params into the URI and its
/// diagnostics. Missing severity defaults to `1`, missing source to `""`, and a
/// missing message to `""`; entries without a `range` start fall back to 0:0.
pub(crate) fn parse_publish_diagnostics(params: &Value) -> Option<(String, Vec<Diagnostic>)> {
    let uri = params.get("uri")?.as_str()?.to_string();
    let entries = params.get("diagnostics")?.as_array()?;
    let mut diagnostics = Vec::with_capacity(entries.len());
    for entry in entries {
        let Some(fields) = entry.as_object() else {
            continue;
        };
        let start = fields.get("range").and_then(|range| range.get("start"));
        let line = start
            .and_then(|point| point.get("line"))
            .and_then(Value::as_u64)
            .map_or(0, clamp_u32);
        let character = start
            .and_then(|point| point.get("character"))
            .and_then(Value::as_u64)
            .map_or(0, clamp_u32);
        let severity = fields
            .get("severity")
            .and_then(Value::as_u64)
            .map_or(1, clamp_u32);
        let message = fields
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let source = fields
            .get("source")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        diagnostics.push(Diagnostic {
            line,
            character,
            severity,
            message,
            source,
        });
    }
    Some((uri, diagnostics))
}

/// Map a `textDocument/completion` result to at most `limit` items.
///
/// Accepts both a `CompletionList` object (`{ "items": [...] }`) and a bare
/// array. `insert_text` is taken from `insertText`, then `textEdit.newText`,
/// then the item label. Entries that are not objects or have no string label
/// are skipped.
pub(crate) fn map_completion(result: &Value, limit: usize) -> Vec<CompletionItem> {
    let entries: &[Value] = match result {
        Value::Array(items) => items,
        Value::Object(fields) => match fields.get("items") {
            Some(Value::Array(items)) => items,
            _ => return Vec::new(),
        },
        _ => return Vec::new(),
    };
    let mut mapped = Vec::new();
    for entry in entries {
        if mapped.len() >= limit {
            break;
        }
        let Some(fields) = entry.as_object() else {
            continue;
        };
        let Some(label) = fields.get("label").and_then(Value::as_str) else {
            continue;
        };
        let detail = fields
            .get("detail")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let insert_text = fields
            .get("insertText")
            .and_then(Value::as_str)
            .or_else(|| {
                fields
                    .get("textEdit")
                    .and_then(|edit| edit.get("newText"))
                    .and_then(Value::as_str)
            })
            .unwrap_or(label)
            .to_string();
        let kind = fields
            .get("kind")
            .and_then(Value::as_u64)
            .map_or(0, clamp_u32);
        mapped.push(CompletionItem {
            label: label.to_string(),
            detail,
            insert_text,
            kind,
        });
    }
    mapped
}

fn clamp_u32(number: u64) -> u32 {
    u32::try_from(number).unwrap_or(u32::MAX)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    #[test]
    fn frame_round_trips() {
        let message = json!({"jsonrpc": "2.0", "id": 7, "method": "initialize", "params": {"rootUri": "file:///C:/work"}});
        let frame = encode_frame(&message).expect("encode");
        let header = b"Content-Length: ";
        assert!(frame.starts_with(header));
        let mut reader = Cursor::new(frame);
        let decoded = read_frame(&mut reader).expect("read").expect("message");
        assert_eq!(decoded, message);
        assert!(read_frame(&mut reader).expect("eof").is_none());
    }

    #[test]
    fn frame_reader_accepts_extra_headers_and_lower_case_name() {
        let body = r#"{"jsonrpc":"2.0","id":1,"result":null}"#;
        let raw = format!(
            "content-length: {}\r\nContent-Type: application/vscode-jsonrpc; charset=utf-8\r\n\r\n{body}",
            body.len()
        );
        let mut reader = Cursor::new(raw.into_bytes());
        let message = read_frame(&mut reader).expect("read").expect("message");
        assert_eq!(message["id"], 1);
    }

    #[test]
    fn frame_reader_rejects_garbage() {
        let mut reader = Cursor::new(b"Content-Type: text/plain\r\n\r\n{}".to_vec());
        let error = read_frame(&mut reader).expect_err("missing length");
        assert!(error.contains("Content-Length"), "{error}");

        let mut reader = Cursor::new(b"Content-Length: abc\r\n\r\n{}".to_vec());
        assert!(read_frame(&mut reader).is_err());

        let mut reader = Cursor::new(b"Content-Length: 10\r\n\r\n{}".to_vec());
        assert!(read_frame(&mut reader).is_err());

        let mut reader = Cursor::new(b"Content-Length: 999999999999\r\n\r\n".to_vec());
        assert!(read_frame(&mut reader).is_err());
    }

    #[test]
    fn publish_diagnostics_parses_and_defaults() {
        let params = json!({
            "uri": "file:///C:/work/main.rs",
            "diagnostics": [
                {
                    "range": {"start": {"line": 3, "character": 12}, "end": {"line": 3, "character": 20}},
                    "severity": 2,
                    "source": "rustc",
                    "message": "mismatched types"
                },
                {
                    "range": {"start": {"line": 9, "character": 1}},
                    "message": "missing severity and source"
                }
            ]
        });
        let (uri, diagnostics) = parse_publish_diagnostics(&params).expect("parsed");
        assert_eq!(uri, "file:///C:/work/main.rs");
        assert_eq!(diagnostics.len(), 2);
        assert_eq!(diagnostics[0].line, 3);
        assert_eq!(diagnostics[0].character, 12);
        assert_eq!(diagnostics[0].severity, 2);
        assert_eq!(diagnostics[0].source, "rustc");
        assert_eq!(diagnostics[0].message, "mismatched types");
        assert_eq!(diagnostics[1].line, 9);
        assert_eq!(diagnostics[1].character, 1);
        assert_eq!(
            diagnostics[1].severity, 1,
            "missing severity defaults to error"
        );
        assert_eq!(diagnostics[1].source, "");
    }

    #[test]
    fn publish_diagnostics_empty_list_is_parsed_as_cleared() {
        let params = json!({"uri": "file:///C:/work/main.rs", "diagnostics": []});
        let (_, diagnostics) = parse_publish_diagnostics(&params).expect("parsed");
        assert!(diagnostics.is_empty());
        assert!(parse_publish_diagnostics(&json!({"diagnostics": []})).is_none());
    }

    #[test]
    fn completion_maps_list_and_array_results() {
        let list = json!({
            "isIncomplete": false,
            "items": [
                {"label": "plain", "kind": 3, "detail": "fn()"},
                {"label": "with_insert", "insertText": "inserted", "textEdit": {"newText": "edited"}},
                {"label": "with_text_edit", "textEdit": {"newText": "edited"}},
                {"label": "kind_missing"},
                {"label": "kind_big", "kind": 4294967296u64},
                "not an object",
                {"detail": "no label"}
            ]
        });
        let items = map_completion(&list, 200);
        assert_eq!(items.len(), 5);
        assert_eq!(items[0].label, "plain");
        assert_eq!(items[0].insert_text, "plain", "label is the last fallback");
        assert_eq!(items[0].detail, "fn()");
        assert_eq!(items[0].kind, 3);
        assert_eq!(
            items[1].insert_text, "inserted",
            "insertText wins over textEdit"
        );
        assert_eq!(
            items[2].insert_text, "edited",
            "textEdit.newText is the second choice"
        );
        assert_eq!(items[3].insert_text, "kind_missing");
        assert_eq!(items[3].kind, 0);
        assert_eq!(items[4].kind, u32::MAX, "oversized kind is clamped");

        let array = json!([{"label": "from_array", "insertText": "x"}]);
        let items = map_completion(&array, 200);
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].label, "from_array");
    }

    #[test]
    fn completion_maps_null_and_tolerates_garbage() {
        assert!(map_completion(&Value::Null, 200).is_empty());
        assert!(map_completion(&json!({"items": "nope"}), 200).is_empty());
        assert!(map_completion(&json!({"isIncomplete": true}), 200).is_empty());
    }

    #[test]
    fn completion_respects_the_limit() {
        let items = json!((0..250)
            .map(|index| json!({"label": format!("item{index}")}))
            .collect::<Vec<_>>());
        let mapped = map_completion(&items, 200);
        assert_eq!(mapped.len(), 200);
        assert_eq!(mapped[0].label, "item0");
        assert_eq!(mapped[199].label, "item199");
    }

    #[test]
    fn configuration_requests_get_one_null_per_item() {
        let params = json!({"items": [{"section": "rust-analyzer"}, {"section": "rust-analyzer.cargo"}, {"section": "x"}]});
        let result = server_request_result(
            "workspace/configuration",
            &params,
            "file:///C:/work",
            "work",
        );
        assert_eq!(result, json!([null, null, null]));

        let empty = server_request_result(
            "workspace/configuration",
            &json!({}),
            "file:///C:/work",
            "work",
        );
        assert_eq!(empty, json!([]));
    }

    #[test]
    fn workspace_folders_and_unknown_requests() {
        let folders = server_request_result(
            "workspace/workspaceFolders",
            &Value::Null,
            "file:///C:/work",
            "work",
        );
        assert_eq!(folders, json!([{"uri": "file:///C:/work", "name": "work"}]));

        for method in [
            "client/registerCapability",
            "window/workDoneProgress/create",
            "workspace/applyEdit",
            "unknown/method",
        ] {
            let result = server_request_result(
                method,
                &json!({"anything": true}),
                "file:///C:/work",
                "work",
            );
            assert!(
                result.is_null(),
                "{method} should be acknowledged with null"
            );
        }
    }
}
