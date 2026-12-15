//! Immutable, redacted context snapshot store (Cockpit Phase D). One frozen
//! record per run (first wins), bounded to 4 KB each and 200 per workspace.

use crate::context_snapshot::redact_inspect;
use crate::jsutil::{cap_str, js_string, now_ms, rand_hex};
use crate::store::{atomic_write, cmd_ui_dir, read_capped};
use crate::workspace::project_name;
use serde_json::{json, Value};

pub const STORE_VERSION: u32 = 1;
pub const MAX_SNAPSHOTS: usize = 200;
pub const MAX_RECORD_BYTES: usize = 4096;
const READ_CAP: u64 = 4 * 1024 * 1024;
type TrimStep = Box<dyn Fn(&mut Value)>;

pub struct RecordArgs {
    pub run_id: String,
    pub task_id: Option<String>,
    pub session_id: Option<String>,
    pub engine: String,
    pub provider: Option<String>,
    pub model: Option<String>,
    pub inspect: Value,
    pub builder_version: u32,
    pub method: String,
}

pub fn store_path(root: &str) -> std::path::PathBuf {
    cmd_ui_dir(root).join("context-snapshots.json")
}

pub fn load(root: &str) -> Vec<Value> {
    let Some(raw) = read_capped(&store_path(root), READ_CAP) else {
        return vec![];
    };
    let v: Value = match serde_json::from_str(&raw) {
        Ok(v) => v,
        Err(_) => return vec![],
    };
    v.get("snapshots")
        .and_then(|s| s.as_array())
        .map(|a| {
            a.iter()
                .filter(|x| x.get("id").is_some())
                .cloned()
                .collect()
        })
        .unwrap_or_default()
}

fn save(root: &str, snaps: &mut Vec<Value>) {
    if snaps.len() > MAX_SNAPSHOTS {
        snaps.sort_by_key(|s| s.get("ts").and_then(|v| v.as_i64()).unwrap_or(0));
        let drop = snaps.len() - MAX_SNAPSHOTS;
        snaps.drain(0..drop);
    }
    let data = json!({ "version": STORE_VERSION, "savedAt": now_ms(), "snapshots": snaps });
    if let Ok(text) = serde_json::to_string(&data) {
        let _ = atomic_write(&store_path(root), &text);
    }
}

/// Record a snapshot for one run. Returns the existing record when the run
/// already has one (evidence is immutable: first wins).
pub fn record(root: &str, args: RecordArgs) -> Option<Value> {
    if args.run_id.is_empty() || !args.inspect.is_object() {
        return None;
    }
    let mut snaps = load(root);
    if let Some(existing) = snaps
        .iter()
        .find(|s| s.get("runId").and_then(|v| v.as_str()) == Some(args.run_id.as_str()))
    {
        return Some(existing.clone());
    }
    let redacted = redact_inspect(&args.inspect, Some(root));
    let mut rec = json!({
        "id": format!("snap-{}", rand_hex(6)),
        "version": STORE_VERSION,
        "ts": now_ms(),
        "runId": cap_str(&args.run_id, 128),
        "taskId": args.task_id.map(|t| json!(cap_str(&t, 128))).unwrap_or(Value::Null),
        "sessionId": args.session_id.map(|s| json!(cap_str(&s, 128))).unwrap_or(Value::Null),
        "route": {
            "engine": cap_str(&args.engine, 20),
            "provider": args.provider.map(|p| json!(cap_str(&p, 40))).unwrap_or(Value::Null),
            "model": args.model.map(|m| json!(cap_str(&m, 120))).unwrap_or(Value::Null),
        },
        "builder": { "version": args.builder_version, "estimateMethod": cap_str(&args.method, 40) },
        "workspace": { "root": "<workspace>", "name": cap_str(&project_name(root), 80) },
    });
    if let Some(o) = rec.as_object_mut() {
        for (k, v) in redacted.as_object().cloned().unwrap_or_default() {
            o.insert(k, v);
        }
    }
    let size = |r: &Value| serde_json::to_string(r).map(|s| s.len()).unwrap_or(0);
    let trim: Vec<TrimStep> = vec![
        Box::new(|r| {
            if let Some(a) = r.get_mut("truncated").and_then(|x| x.as_array_mut()) {
                a.truncate(10);
            }
        }),
        Box::new(|r| {
            if let Some(a) = r.get_mut("excluded").and_then(|x| x.as_array_mut()) {
                a.truncate(10);
            }
        }),
        Box::new(|r| {
            if let Some(a) = r.get_mut("sections").and_then(|x| x.as_array_mut()) {
                a.truncate(24);
            }
        }),
        Box::new(|r| {
            if let Some(a) = r.get_mut("memoryItems").and_then(|x| x.as_array_mut()) {
                a.truncate(10);
            }
        }),
        Box::new(|r| {
            if let Some(a) = r.get_mut("instructions").and_then(|x| x.as_array_mut()) {
                a.truncate(10);
            }
        }),
        Box::new(|r| {
            if let Some(a) = r.get_mut("sections").and_then(|x| x.as_array_mut()) {
                a.truncate(12);
            }
        }),
        Box::new(|r| {
            if let Some(a) = r.get_mut("memoryItems").and_then(|x| x.as_array_mut()) {
                a.clear();
            }
            if let Some(a) = r.get_mut("instructions").and_then(|x| x.as_array_mut()) {
                a.clear();
            }
        }),
        Box::new(|r| {
            if let Some(a) = r.get_mut("sections").and_then(|x| x.as_array_mut()) {
                a.clear();
            }
        }),
    ];
    for step in &trim {
        if size(&rec) <= MAX_RECORD_BYTES {
            break;
        }
        step(&mut rec);
    }
    rec["truncatedRecord"] = json!(size(&rec) > MAX_RECORD_BYTES);
    snaps.push(rec.clone());
    save(root, &mut snaps);
    Some(rec)
}

pub fn list(root: &str, run_id: Option<&str>, task_id: Option<&str>, limit: usize) -> Vec<Value> {
    let mut out = load(root);
    out.retain(|s| {
        let r_ok = run_id
            .map(|r| s.get("runId").and_then(|v| v.as_str()) == Some(r))
            .unwrap_or(true);
        let t_ok = task_id
            .map(|t| s.get("taskId").and_then(|v| v.as_str()) == Some(t))
            .unwrap_or(true);
        r_ok && t_ok
    });
    out.sort_by(|a, b| {
        b.get("ts")
            .and_then(|v| v.as_i64())
            .unwrap_or(0)
            .cmp(&a.get("ts").and_then(|v| v.as_i64()).unwrap_or(0))
    });
    out.truncate(limit.clamp(1, MAX_SNAPSHOTS));
    out
}

pub fn get(root: &str, id: &str) -> Option<Value> {
    load(root)
        .into_iter()
        .find(|s| s.get("id").and_then(|v| v.as_str()) == Some(id))
}

pub fn clear_for_root(root: &str) -> usize {
    let n = load(root).len();
    let _ = std::fs::remove_file(store_path(root));
    n
}

pub fn export_for_root(root: &str) -> Value {
    json!({ "version": STORE_VERSION, "snapshots": list(root, None, None, MAX_SNAPSHOTS) })
}

#[allow(dead_code)]
fn _unused(s: &str) -> String {
    js_string(Some(&json!(s)))
}
