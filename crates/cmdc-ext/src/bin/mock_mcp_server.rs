//! Test double used by the integration tests.
//!
//! Two modes:
//! - `mock_mcp_server hook <mode>`: behave like a hook command (reads stdin).
//! - no arguments: newline-delimited JSON-RPC 2.0 MCP server on stdin/stdout.

use std::io::{self, BufRead, Read, Write};
use std::process::ExitCode;

use serde_json::{json, Value};

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().collect();
    if args.get(1).map(String::as_str) == Some("hook") {
        return run_hook(args.get(2).map(String::as_str));
    }
    run_mcp_server();
    ExitCode::SUCCESS
}

fn run_hook(mode: Option<&str>) -> ExitCode {
    // Drain the hook payload so the writer never sees a broken pipe, then
    // answer immediately for every mode.
    let mut input = String::new();
    let _ = io::stdin().read_to_string(&mut input);

    match mode {
        Some("allow") => ExitCode::SUCCESS,
        Some("block") => {
            println!("{{\"decision\":\"block\",\"reason\":\"blocked by mock hook\"}}");
            ExitCode::SUCCESS
        }
        Some("block2") => {
            eprintln!("blocked by exit two");
            ExitCode::from(2)
        }
        Some("context") => {
            println!("{{\"hookSpecificOutput\":{{\"additionalContext\":\"mock context\"}}}}");
            ExitCode::SUCCESS
        }
        Some("plain") => {
            println!("mock plain output");
            ExitCode::SUCCESS
        }
        _ => ExitCode::SUCCESS,
    }
}

fn run_mcp_server() {
    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut out = stdout.lock();

    for line in stdin.lock().lines() {
        let Ok(line) = line else { break };
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }

        let Ok(message) = serde_json::from_str::<Value>(trimmed) else {
            // Malformed input: report a JSON-RPC parse error with a null id and
            // keep serving subsequent lines.
            let _ = writeln!(
                out,
                "{}",
                json!({
                    "jsonrpc": "2.0",
                    "id": null,
                    "error": {"code": -32700, "message": "parse error"}
                })
            );
            let _ = out.flush();
            continue;
        };

        let id = message.get("id").cloned();
        let method = message
            .get("method")
            .and_then(Value::as_str)
            .unwrap_or_default();

        // Notifications (no id) never get a response.
        let Some(id) = id else { continue };

        let response = match method {
            "initialize" => {
                let protocol_version = message
                    .pointer("/params/protocolVersion")
                    .and_then(Value::as_str)
                    .unwrap_or("2025-06-18");
                json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": {
                        "protocolVersion": protocol_version,
                        "capabilities": {"tools": {}},
                        "serverInfo": {"name": "mock", "version": "1.0"}
                    }
                })
            }
            "ping" => json!({"jsonrpc": "2.0", "id": id, "result": {}}),
            "tools/list" => json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": {
                    "tools": [{
                        "name": "echo",
                        "description": "Echo text",
                        "inputSchema": {
                            "type": "object",
                            "properties": {"text": {"type": "string"}},
                            "required": ["text"]
                        }
                    }]
                }
            }),
            "tools/call" => {
                let name = message
                    .pointer("/params/name")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                let text = message
                    .pointer("/params/arguments/text")
                    .and_then(Value::as_str);
                match name {
                    "echo" => json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": {
                            "content": [{
                                "type": "text",
                                "text": format!("echo: {}", text.unwrap_or_default())
                            }]
                        }
                    }),
                    "fail" => json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": {
                            "content": [{"type": "text", "text": "mock failure"}],
                            "isError": true
                        }
                    }),
                    other => json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": {
                            "content": [{
                                "type": "text",
                                "text": format!("unknown tool: {other}")
                            }],
                            "isError": true
                        }
                    }),
                }
            }
            _ => json!({
                "jsonrpc": "2.0",
                "id": id,
                "error": {"code": -32601, "message": "method not found"}
            }),
        };

        if writeln!(out, "{}", response).is_err() {
            break;
        }
        if out.flush().is_err() {
            break;
        }
    }
}
