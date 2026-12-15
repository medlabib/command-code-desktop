//! Bounded, redacted audit log (Cockpit Phase G): task/run/approval/workflow
//! and memory decisions as kind + actor + one-line summary + refs. Never
//! carries prompt bodies, tool output, file contents or secrets.

use crate::jsutil::{cap_str, js_string, now_ms, rand_hex};
use crate::secrets::scrub_secrets;
use crate::store::{atomic_write, cmd_ui_dir, read_capped};
use serde_json::{json, Map, Value};

pub const STORE_VERSION: u32 = 1;
pub const MAX_ENTRIES: usize = 500;
const READ_CAP: u64 = 8 * 1024 * 1024;

pub fn store_path(root: &str) -> std::path::PathBuf {
    cmd_ui_dir(root).join("audit.json")
}

pub fn load_entries(root: &str) -> Vec<Value> {
    let Some(raw) = read_capped(&store_path(root), READ_CAP) else {
        return vec![];
    };
    let v: Value = match serde_json::from_str(&raw) {
        Ok(v) => v,
        Err(_) => return vec![],
    };
    v.get("entries")
        .and_then(|e| e.as_array())
        .map(|a| {
            a.iter()
                .filter(|x| x.get("id").is_some())
                .cloned()
                .collect()
        })
        .unwrap_or_default()
}

fn save_entries(root: &str, entries: &mut Vec<Value>) {
    if entries.len() > MAX_ENTRIES {
        let drop = entries.len() - MAX_ENTRIES;
        entries.drain(0..drop);
    }
    let data = json!({ "version": STORE_VERSION, "savedAt": now_ms(), "entries": entries });
    if let Ok(text) = serde_json::to_string(&data) {
        let _ = atomic_write(&store_path(root), &text);
    }
}

pub fn append(root: &str, kind: &str, actor: &str, summary: &str, refs: Option<&Value>) -> Value {
    let entry = json!({
        "id": format!("aud-{}", rand_hex(5)),
        "ts": now_ms(),
        "kind": cap_str(kind, 60),
        "actor": cap_str(actor, 40),
        "summary": scrub_secrets(&cap_str(summary, 500)),
        "refs": match refs {
            Some(Value::Object(o)) => Value::Object(
                o.iter().take(12).map(|(k, v)| {
                    (cap_str(k, 30), json!(scrub_secrets(&cap_str(&js_string(Some(v)), 300))))
                }).collect::<Map<String, Value>>()
            ),
            _ => Value::Null,
        },
    });
    let mut entries = load_entries(root);
    entries.push(entry.clone());
    save_entries(root, &mut entries);
    entry
}

/// Newest-first list, filtered by kind/since, bounded.
pub fn list(root: &str, limit: usize, kind: Option<&str>, since: Option<i64>) -> Vec<Value> {
    let mut entries = load_entries(root);
    entries.retain(|e| {
        let k_ok = kind
            .map(|k| e.get("kind").and_then(|v| v.as_str()) == Some(k))
            .unwrap_or(true);
        let s_ok = since
            .map(|s| e.get("ts").and_then(|v| v.as_i64()).unwrap_or(0) >= s)
            .unwrap_or(true);
        k_ok && s_ok
    });
    entries.sort_by(|a, b| {
        b.get("ts")
            .and_then(|v| v.as_i64())
            .unwrap_or(0)
            .cmp(&a.get("ts").and_then(|v| v.as_i64()).unwrap_or(0))
    });
    entries.truncate(limit.clamp(1, MAX_ENTRIES));
    entries
}

pub fn clear_for_root(root: &str) -> usize {
    let n = load_entries(root).len();
    let _ = std::fs::remove_file(store_path(root));
    n
}

pub fn export_for_root(root: &str) -> Value {
    json!({ "version": STORE_VERSION, "entries": load_entries(root) })
}

pub fn recent_errors(root: &str, n: usize) -> Vec<Value> {
    list(root, 50, None, None)
        .into_iter()
        .filter(|e| {
            let k = e.get("kind").and_then(|v| v.as_str()).unwrap_or("");
            k.ends_with(".error") || k.ends_with(".failed")
        })
        .take(n)
        .collect()
}
