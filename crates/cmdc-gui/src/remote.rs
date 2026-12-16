//! Local Remote Control HTTP API.
//!
//! A tiny, dependency-free HTTP/1.1 server bound to `127.0.0.1` (loopback
//! only). It lets a local script or the user's other tooling query status and
//! start **read-only Plan-mode** agent runs over HTTP. Writes/shell require
//! interactive approval, so remote runs use [`DenyApprover`] and Plan mode:
//! this is a local control surface, not a cloud remote-agent service.
//!
//! Auth: a random bearer token, written to `<root>/.cmd-ui/remote.json`.

use cmdc_agent::{provider_for_model, run_agent, AgentEvent, AgentRun, DenyApprover};
use cmdc_core::jsutil::{cap_str, rand_hex};
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;

pub struct RemoteHandle {
    pub port: u16,
    pub token: String,
    #[allow(dead_code)] // detached server thread; kept so the handle documents ownership
    pub join: thread::JoinHandle<()>,
}

struct Shared {
    token: String,
    root: String,
    model: String,
    runs: AtomicUsize,
    // DenyApprover is stateless; Mutex only to satisfy the approver &mut dyn bound.
    approver: Mutex<DenyApprover>,
}

/// Start the server. `port = 0` binds an ephemeral port (tests).
pub fn start(port: u16, root: String, model: String) -> std::io::Result<RemoteHandle> {
    let listener = TcpListener::bind(("127.0.0.1", port))?;
    let actual_port = listener.local_addr()?.port();
    let token = rand_hex(16);
    let shared = Arc::new(Shared {
        token: token.clone(),
        root: root.clone(),
        model,
        runs: AtomicUsize::new(0),
        approver: Mutex::new(DenyApprover),
    });
    // Persist connection info for local clients.
    let dir = cmdc_core::store::cmd_ui_dir(&root);
    let _ = std::fs::create_dir_all(&dir);
    let info = json!({
        "url": format!("http://127.0.0.1:{}", actual_port),
        "token": token,
        "pid": std::process::id(),
        "plan_only": true,
    });
    let _ = cmdc_core::store::atomic_write(
        &dir.join("remote.json"),
        &serde_json::to_string_pretty(&info).unwrap_or_default(),
    );
    let join = thread::spawn(move || {
        for stream in listener.incoming() {
            match stream {
                Ok(s) => {
                    let sh = shared.clone();
                    thread::spawn(move || {
                        let _ = handle_connection(s, sh);
                    });
                }
                Err(_) => break,
            }
        }
    });
    Ok(RemoteHandle {
        port: actual_port,
        token,
        join,
    })
}

#[allow(clippy::type_complexity)]
fn read_request(stream: &mut TcpStream) -> Option<(String, Vec<(String, String)>, Vec<u8>)> {
    stream
        .set_read_timeout(Some(std::time::Duration::from_secs(5)))
        .ok()?;
    let mut reader = BufReader::new(stream.try_clone().ok()?);
    let mut request_line = String::new();
    reader.read_line(&mut request_line).ok()?;
    if request_line.trim().is_empty() {
        return None;
    }
    let mut headers = Vec::new();
    let mut content_length = 0usize;
    loop {
        let mut line = String::new();
        let n = reader.read_line(&mut line).ok()?;
        if n == 0 || line == "\r\n" || line == "\n" {
            break;
        }
        if let Some((k, v)) = line.split_once(':') {
            let k = k.trim().to_string();
            let v = v.trim().to_string();
            if k.eq_ignore_ascii_case("content-length") {
                content_length = v.parse().unwrap_or(0);
            }
            headers.push((k, v));
        }
    }
    let mut body = vec![0u8; content_length];
    if content_length > 0 {
        reader.read_exact(&mut body).ok()?;
    }
    Some((request_line, headers, body))
}

fn write_response(stream: &mut TcpStream, status: u16, status_text: &str, body: &str) {
    let resp = format!(
        "HTTP/1.1 {} {}\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
        status,
        status_text,
        body.len(),
        body
    );
    let _ = stream.write_all(resp.as_bytes());
    let _ = stream.flush();
}

fn json_response(stream: &mut TcpStream, status: u16, status_text: &str, value: Value) {
    let body = serde_json::to_string(&value).unwrap_or_else(|_| "{}".into());
    write_response(stream, status, status_text, &body);
}

fn handle_connection(mut stream: TcpStream, sh: Arc<Shared>) -> Option<()> {
    let (request_line, headers, body) = read_request(&mut stream)?;
    let mut parts = request_line.split_whitespace();
    let method = parts.next().unwrap_or("");
    let raw_path = parts.next().unwrap_or("/");
    let path = raw_path.split('?').next().unwrap_or("/");
    let authorized = headers.iter().any(|(k, v)| {
        k.eq_ignore_ascii_case("authorization") && v == &format!("Bearer {}", sh.token)
    });

    if path == "/status" && method == "GET" {
        if !authorized {
            json_response(
                &mut stream,
                401,
                "Unauthorized",
                json!({"error": "missing or invalid bearer token"}),
            );
            return Some(());
        }
        json_response(
            &mut stream,
            200,
            "OK",
            json!({
                "app": "command-code-desktop",
                "version": env!("CARGO_PKG_VERSION"),
                "root": sh.root,
                "model": sh.model,
                "plan_only": true,
                "runs": sh.runs.load(Ordering::SeqCst),
            }),
        );
        return Some(());
    }

    if path == "/run" && method == "POST" {
        if !authorized {
            json_response(
                &mut stream,
                401,
                "Unauthorized",
                json!({"error": "missing or invalid bearer token"}),
            );
            return Some(());
        }
        let input: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
        let prompt = input
            .get("prompt")
            .and_then(|p| p.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        if prompt.is_empty() {
            json_response(
                &mut stream,
                400,
                "Bad Request",
                json!({"error": "prompt is required"}),
            );
            return Some(());
        }
        sh.runs.fetch_add(1, Ordering::SeqCst);
        let provider = provider_for_model(&sh.model);
        let cancel = Arc::new(AtomicBool::new(false));
        let root = sh.root.clone();
        let model = sh.model.clone();
        let mut approver = sh.approver.lock().ok()?;
        let outcome = run_agent(
            AgentRun {
                root: &root,
                mode: "plan",
                model: &model,
                provider,
                session_id: None,
                run_id: "remote-run",
                max_turns: 6,
                cancel,
                depth: 0,
                extra_system: Some(
                    "This run was started through the local Remote Control API. It is read-only Plan mode; do not attempt edits or shell commands.".into(),
                ),
                allowed_tools: None,
                allow_subagents: false,
            },
            &prompt,
            &[],
            None,
            None,
            &mut *approver,
            &mut |_e: AgentEvent| {},
        );
        json_response(
            &mut stream,
            if outcome.ok { 200 } else { 502 },
            if outcome.ok { "OK" } else { "Bad Gateway" },
            json!({
                "ok": outcome.ok,
                "aborted": outcome.aborted,
                "turns": outcome.turns,
                "usage": outcome.usage,
                "text": cap_str(&outcome.text, 12_000),
                "error": outcome.error,
            }),
        );
        return Some(());
    }

    if path == "/" || path == "/health" {
        json_response(
            &mut stream,
            200,
            "OK",
            json!({"app": "command-code-desktop", "remote": true}),
        );
        return Some(());
    }

    json_response(
        &mut stream,
        404,
        "Not Found",
        json!({"error": "unknown route; use GET /status or POST /run"}),
    );
    Some(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::path::PathBuf;

    fn tmp_root() -> String {
        let dir = cmdc_core::jsutil::test_dir("remote");
        std::fs::create_dir_all(&dir).unwrap();
        dir.display().to_string()
    }

    fn req(
        port: u16,
        token: Option<&str>,
        method: &str,
        path: &str,
        body: Option<&str>,
    ) -> (u16, String) {
        let mut s = TcpStream::connect(("127.0.0.1", port)).unwrap();
        let _ = s.set_read_timeout(Some(std::time::Duration::from_secs(10)));
        let mut r = format!(
            "{} {} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n",
            method, path
        );
        if let Some(t) = token {
            r.push_str(&format!("Authorization: Bearer {}\r\n", t));
        }
        if let Some(b) = body {
            r.push_str(&format!(
                "Content-Type: application/json\r\nContent-Length: {}\r\n",
                b.len()
            ));
        }
        r.push_str("\r\n");
        if let Some(b) = body {
            r.push_str(b);
        }
        s.write_all(r.as_bytes()).unwrap();
        let mut out = String::new();
        let _ = s.read_to_string(&mut out);
        let status = out
            .split_whitespace()
            .nth(1)
            .and_then(|c| c.parse().ok())
            .unwrap_or(0);
        (status, out)
    }

    #[test]
    fn auth_status_and_routing() {
        let root = tmp_root();
        let h = start(0, root.clone(), "stub/model".into()).expect("start");
        let port = h.port;
        // no token -> 401
        let (st, _) = req(port, None, "GET", "/status", None);
        assert_eq!(st, 401);
        // health is unauthenticated
        let (st, body) = req(port, None, "GET", "/health", None);
        assert_eq!(st, 200);
        assert!(body.contains("command-code-desktop"));
        // bad token -> 401
        let (st, _) = req(port, Some("wrong"), "GET", "/status", None);
        assert_eq!(st, 401);
        // good token -> status
        let (st, body) = req(port, Some(&h.token), "GET", "/status", None);
        assert_eq!(st, 200);
        assert!(body.contains("plan_only"));
        // unknown route -> 404
        let (st, _) = req(port, Some(&h.token), "GET", "/nope", None);
        assert_eq!(st, 404);
        // run without prompt -> 400 (auth ok)
        let (st, _) = req(port, Some(&h.token), "POST", "/run", Some("{}"));
        assert_eq!(st, 400);
        // run without auth -> 401 even with body
        let (st, _) = req(port, None, "POST", "/run", Some(r#"{"prompt":"hi"}"#));
        assert_eq!(st, 401);
        // token file written
        let info =
            std::fs::read_to_string(PathBuf::from(&root).join(".cmd-ui/remote.json")).unwrap();
        assert!(info.contains(&h.token));
        let _ = std::fs::remove_dir_all(&root);
    }
}
