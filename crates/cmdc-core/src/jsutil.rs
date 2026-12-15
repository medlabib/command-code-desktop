//! Small numeric/string helpers that keep Rust output consistent with the
//! original JavaScript semantics where it is observable (integer rendering,
//! UTF-16 lengths, 4-decimal score rounding, generated ids).

use serde_json::{json, Value};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

static SEQ: AtomicU64 = AtomicU64::new(0);

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// JSON number from f64: integral values serialise as integers, matching JS
/// `JSON.stringify` output (10 rather than 10.0).
pub fn njson(f: f64) -> Value {
    if !f.is_finite() {
        return Value::Null;
    }
    if f.fract() == 0.0 && f.abs() < 9_007_199_254_740_992.0 {
        json!(f as i64)
    } else {
        json!(f)
    }
}

/// JS `Number(x)` for the subset of JSON shapes we accept.
pub fn js_num(v: Option<&Value>) -> f64 {
    match v {
        Some(Value::Number(n)) => n.as_f64().unwrap_or(f64::NAN),
        Some(Value::String(s)) => {
            let t = s.trim();
            if t.is_empty() {
                0.0
            } else {
                t.parse::<f64>().unwrap_or(f64::NAN)
            }
        }
        Some(Value::Bool(b)) => {
            if *b {
                1.0
            } else {
                0.0
            }
        }
        Some(Value::Null) | None => 0.0,
        _ => f64::NAN,
    }
}

/// JS `String(x)` for the JSON shapes we stringify.
pub fn js_string(v: Option<&Value>) -> String {
    match v {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Number(n)) => n.to_string(),
        Some(Value::Bool(b)) => b.to_string(),
        Some(Value::Null) | None => String::new(),
        Some(other) => other.to_string(),
    }
}

pub fn is_finite_number(v: Option<&Value>) -> bool {
    js_num(v).is_finite()
}

/// JS `Number(x)` with missing (undefined) → NaN (unlike `js_num(None)` = 0,
/// which mirrors `Number(null)`).
pub fn opt_num(v: Option<&Value>) -> f64 {
    match v {
        None => f64::NAN,
        Some(v) => js_num(Some(v)),
    }
}

/// JS `Number.isFinite(Number(x)) ? Number(x) : fallback`
pub fn num_or(v: Option<&Value>, fallback: fn() -> f64) -> f64 {
    let n = opt_num(v);
    if n.is_finite() {
        n
    } else {
        fallback()
    }
}

/// JS string length in UTF-16 code units.
pub fn js_len(s: &str) -> usize {
    s.encode_utf16().count()
}

/// Take at most `max` UTF-16 code units' worth of chars (ASCII-safe).
pub fn cap_str(s: &str, max: usize) -> String {
    let count = s.chars().count();
    if count <= max {
        s.to_string()
    } else {
        let mut out: String = s.chars().take(max).collect();
        out.push('…');
        out
    }
}

pub fn round4(x: f64) -> f64 {
    (x * 10_000.0).round() / 10_000.0
}

/// Base-36 of a non-negative integer (used for generated ids).
pub fn base36(mut n: u64) -> String {
    const D: &[u8] = b"0123456789abcdefghijklmnopqrstuvwxyz";
    if n == 0 {
        return "0".to_string();
    }
    let mut buf = Vec::new();
    while n > 0 {
        buf.push(D[(n % 36) as usize]);
        n /= 36;
    }
    buf.reverse();
    String::from_utf8(buf).unwrap_or_default()
}

/// Deterministic-ish hex token (time + counter + nanos), avoiding a rand dep.
pub fn rand_hex(bytes: usize) -> String {
    let seq = SEQ.fetch_add(1, Ordering::Relaxed);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.subsec_nanos() as u64)
        .unwrap_or(0);
    let mut state = nanos ^ (seq.wrapping_mul(0x9E37_79B9_7F4A_7C15)) ^ ((now_ms() as u64) << 13);
    let mut out = String::with_capacity(bytes * 2);
    for _ in 0..bytes {
        state ^= state << 13;
        state ^= state >> 7;
        state ^= state << 17;
        out.push_str(&format!("{:02x}", (state & 0xff) as u8));
    }
    out
}

/// Mirrors `tasks.js newId(prefix)`.
pub fn new_id(prefix: &str) -> String {
    format!("{}-{}-{}", prefix, base36(now_ms() as u64), rand_hex(3))
}

/// Identifier rule used by tasks/runs/sessions: `^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$`.
pub fn is_valid_id(v: &str) -> bool {
    if v.is_empty() || v.len() > 128 {
        return false;
    }
    let bytes = v.as_bytes();
    if !(bytes[0].is_ascii_alphanumeric()) {
        return false;
    }
    bytes
        .iter()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b':' | b'-'))
}

/// Test scratch directory under the workspace `target/` (spawned test
/// binaries may be denied writes outside the workspace in sandboxed shells).
pub fn test_dir(prefix: &str) -> std::path::PathBuf {
    let base = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../target/test-tmp");
    let _ = std::fs::create_dir_all(&base);
    base.join(format!("{}-{}", prefix, rand_hex(4)))
}
