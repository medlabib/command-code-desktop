//! Minimal HTTP/1.1 client for Chrome's local DevTools HTTP endpoints.
//!
//! Only `http://127.0.0.1:<port>/json/*` is needed, so a full HTTP stack would
//! be overkill. The implementation is intentionally small: one request per
//! connection (`Connection: close`), `Content-Length` and chunked bodies, and
//! hard deadlines on every read so a stuck browser cannot hang the caller.

use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::time::{Duration, Instant};

const MAX_HEADER_BYTES: usize = 64 * 1024;
const MAX_BODY_BYTES: usize = 16 * 1024 * 1024;

pub(crate) struct Response {
    pub(crate) status: u16,
    pub(crate) body: Vec<u8>,
}

/// Sends one request to the DevTools HTTP server on `127.0.0.1:<port>`.
pub(crate) fn request(
    port: u16,
    method: &str,
    path: &str,
    timeout: Duration,
) -> Result<Response, String> {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let mut stream = TcpStream::connect_timeout(&addr, timeout)
        .map_err(|e| format!("failed to connect to 127.0.0.1:{port}: {e}"))?;
    stream.set_nodelay(true).ok();
    stream.set_write_timeout(Some(timeout)).ok();

    let request = format!(
        "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAccept: application/json\r\nConnection: close\r\nContent-Length: 0\r\n\r\n"
    );
    stream
        .write_all(request.as_bytes())
        .map_err(|e| format!("failed to send DevTools HTTP request: {e}"))?;
    stream
        .flush()
        .map_err(|e| format!("failed to flush DevTools HTTP request: {e}"))?;

    read_response(&mut stream, timeout)
}

fn read_response(stream: &mut TcpStream, timeout: Duration) -> Result<Response, String> {
    let deadline = Instant::now() + timeout;
    let mut raw: Vec<u8> = Vec::new();

    let header_end = loop {
        if let Some(position) = find(&raw, b"\r\n\r\n") {
            break position;
        }
        if raw.len() > MAX_HEADER_BYTES {
            return Err("DevTools HTTP response headers are too large".to_string());
        }
        if !read_chunk(stream, &mut raw, deadline)? {
            return Err(
                "DevTools HTTP connection closed before the response headers were complete"
                    .to_string(),
            );
        }
    };

    let header_text = String::from_utf8_lossy(&raw[..header_end]);
    let mut lines = header_text.split("\r\n");
    let status_line = lines.next().unwrap_or_default();
    let status = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|part| part.parse::<u16>().ok())
        .ok_or_else(|| format!("malformed DevTools HTTP status line: {status_line:?}"))?;

    let mut content_length = None;
    let mut chunked = false;
    for line in lines {
        let Some((name, value)) = line.split_once(':') else {
            continue;
        };
        match name.trim().to_ascii_lowercase().as_str() {
            "content-length" => content_length = value.trim().parse::<usize>().ok(),
            "transfer-encoding" => chunked = value.to_ascii_lowercase().contains("chunked"),
            _ => {}
        }
    }
    let body_start = header_end + 4;

    if chunked {
        loop {
            if let Some(body) = decode_chunked(&raw[body_start..])? {
                if body.len() > MAX_BODY_BYTES {
                    return Err("DevTools HTTP response body is too large".to_string());
                }
                return Ok(Response { status, body });
            }
            if raw.len() > MAX_BODY_BYTES + MAX_HEADER_BYTES {
                return Err("DevTools HTTP response body is too large".to_string());
            }
            if !read_chunk(stream, &mut raw, deadline)? {
                return Err(
                    "DevTools HTTP connection closed before the chunked body was complete"
                        .to_string(),
                );
            }
        }
    }

    if let Some(length) = content_length {
        if length > MAX_BODY_BYTES {
            return Err("DevTools HTTP response body is too large".to_string());
        }
        while raw.len() - body_start < length {
            if !read_chunk(stream, &mut raw, deadline)? {
                return Err(
                    "DevTools HTTP connection closed before the response body was complete"
                        .to_string(),
                );
            }
        }
        return Ok(Response {
            status,
            body: raw[body_start..body_start + length].to_vec(),
        });
    }

    while raw.len() - body_start <= MAX_BODY_BYTES {
        if read_chunk(stream, &mut raw, deadline)? {
            continue;
        }
        return Ok(Response {
            status,
            body: raw[body_start..].to_vec(),
        });
    }
    Err("DevTools HTTP response body is too large".to_string())
}

/// Reads once into `out`, honoring `deadline` across zero-byte timeouts.
/// Returns `Ok(false)` on EOF.
fn read_chunk(
    stream: &mut TcpStream,
    out: &mut Vec<u8>,
    deadline: Instant,
) -> Result<bool, String> {
    let mut buf = [0u8; 4096];
    loop {
        let now = Instant::now();
        if now >= deadline {
            return Err("timed out reading the DevTools HTTP response".to_string());
        }
        let remaining = deadline.saturating_duration_since(now);
        stream
            .set_read_timeout(Some(remaining.min(Duration::from_millis(250))))
            .ok();
        match stream.read(&mut buf) {
            Ok(0) => return Ok(false),
            Ok(read) => {
                out.extend_from_slice(&buf[..read]);
                return Ok(true);
            }
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {}
            Err(e)
                if matches!(
                    e.kind(),
                    std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
                ) => {}
            Err(e) => return Err(format!("failed to read the DevTools HTTP response: {e}")),
        }
    }
}

/// Decodes a chunked body. Returns `Ok(None)` when more bytes are needed.
fn decode_chunked(data: &[u8]) -> Result<Option<Vec<u8>>, String> {
    let mut out = Vec::new();
    let mut rest = data;
    loop {
        let Some(line_len) = find(rest, b"\r\n") else {
            return Ok(None);
        };
        let line = std::str::from_utf8(&rest[..line_len])
            .map_err(|_| "chunked DevTools response has a non-UTF-8 size line".to_string())?;
        let size_text = line.split(';').next().unwrap_or("").trim();
        let size = usize::from_str_radix(size_text, 16).map_err(|_| {
            format!("chunked DevTools response has an invalid chunk size: {size_text:?}")
        })?;
        rest = &rest[line_len + 2..];
        if size == 0 {
            if rest.starts_with(b"\r\n") {
                return Ok(Some(out));
            }
            if find(rest, b"\r\n\r\n").is_some() {
                return Ok(Some(out));
            }
            return Ok(None);
        }
        let Some(chunk_end) = size.checked_add(2) else {
            return Err("chunked DevTools response has an overflowing chunk size".to_string());
        };
        if rest.len() < chunk_end {
            return Ok(None);
        }
        out.extend_from_slice(&rest[..size]);
        if &rest[size..chunk_end] != b"\r\n" {
            return Err("chunked DevTools response is malformed".to_string());
        }
        rest = &rest[chunk_end..];
    }
}

fn find(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() {
        return Some(0);
    }
    haystack
        .windows(needle.len())
        .position(|window| window == needle)
}
