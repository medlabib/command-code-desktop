//! Checkpoints of applied agent edits: each applied stage records the file's
//! pre-edit content so the user can restore it later (undo). Restoring
//! refuses to overwrite a file that changed since the edit unless forced.

use crate::jsutil::{cap_str, now_ms, rand_hex};
use crate::store::{atomic_write, cmd_ui_dir, read_capped};
use crate::workspace::safe_resolve_real;
use serde_json::{json, Value};
use std::path::PathBuf;

pub const STORE_VERSION: u32 = 1;
pub const MAX_CHECKPOINTS: usize = 200;
const READ_CAP: u64 = 32 * 1024 * 1024;
const MAX_CONTENT: usize = 2 * 1024 * 1024;

pub fn store_path(root: &str) -> PathBuf {
    cmd_ui_dir(root).join("checkpoints.json")
}

fn load(root: &str) -> Vec<Value> {
    let Some(raw) = read_capped(&store_path(root), READ_CAP) else {
        return vec![];
    };
    let v: Value = match serde_json::from_str(&raw) {
        Ok(v) => v,
        Err(_) => return vec![],
    };
    v.get("checkpoints")
        .and_then(|c| c.as_array())
        .map(|a| {
            a.iter()
                .filter(|x| x.get("id").is_some())
                .cloned()
                .collect()
        })
        .unwrap_or_default()
}

fn save(root: &str, list: &mut Vec<Value>) {
    if list.len() > MAX_CHECKPOINTS {
        let drop = list.len() - MAX_CHECKPOINTS;
        list.drain(0..drop);
    }
    let data = json!({ "version": STORE_VERSION, "savedAt": now_ms(), "checkpoints": list });
    if let Ok(text) = serde_json::to_string(&data) {
        let _ = atomic_write(&store_path(root), &text);
    }
}

/// Record a checkpoint for an applied edit. Returns None when there is
/// nothing to restore (before == after) or content exceeds the 2 MB cap.
pub fn record(
    root: &str,
    run_id: Option<&str>,
    session_id: Option<&str>,
    stage_id: Option<&str>,
    path: &str,
    before: &str,
    after: &str,
) -> Option<Value> {
    if before == after || path.is_empty() {
        return None;
    }
    if before.len() > MAX_CONTENT || after.len() > MAX_CONTENT {
        return None;
    }
    // Validate the path stays inside the workspace.
    if safe_resolve_real(root, path).is_err() {
        return None;
    }
    let cp = json!({
        "id": format!("cp-{}", rand_hex(5)),
        "ts": now_ms(),
        "runId": run_id,
        "sessionId": session_id,
        "stageId": stage_id,
        "path": path,
        "before": before,
        "after": after,
        "size": before.len(),
        "newSize": after.len(),
        "restoredAt": Value::Null,
    });
    let mut list = load(root);
    list.push(cp.clone());
    save(root, &mut list);
    Some(cp)
}

/// Metadata-only listing, newest first.
pub fn list(root: &str, limit: usize) -> Vec<Value> {
    let mut list = load(root);
    list.sort_by(|a, b| {
        b.get("ts")
            .and_then(|v| v.as_i64())
            .unwrap_or(0)
            .cmp(&a.get("ts").and_then(|v| v.as_i64()).unwrap_or(0))
    });
    list.into_iter()
        .take(limit.clamp(1, MAX_CHECKPOINTS))
        .map(|c| {
            json!({
                "id": c.get("id"),
                "ts": c.get("ts"),
                "runId": c.get("runId"),
                "sessionId": c.get("sessionId"),
                "stageId": c.get("stageId"),
                "path": c.get("path"),
                "size": c.get("size"),
                "newSize": c.get("newSize"),
                "restoredAt": c.get("restoredAt"),
            })
        })
        .collect()
}

pub fn get(root: &str, id: &str) -> Option<Value> {
    load(root)
        .into_iter()
        .find(|c| c.get("id").and_then(|v| v.as_str()) == Some(id))
}

/// Restore the file to its pre-edit content. A newly created file is deleted;
/// a previously deleted file is recreated. Fails when the on-disk content no
/// longer matches the post-edit content unless `force` is set.
pub fn restore(root: &str, id: &str, force: bool) -> Result<Value, String> {
    let mut list = load(root);
    let Some(idx) = list
        .iter()
        .position(|c| c.get("id").and_then(|v| v.as_str()) == Some(id))
    else {
        return Err(format!("checkpoint not found: {}", id));
    };
    let cp = list[idx].clone();
    if cp.get("restoredAt").map(|v| !v.is_null()).unwrap_or(false) {
        return Err("checkpoint already restored".into());
    }
    let path = cp
        .get("path")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let before = cp
        .get("before")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let after = cp
        .get("after")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let abs = safe_resolve_real(root, &path)?;
    let current = if abs.exists() {
        std::fs::read_to_string(&abs).map_err(|e| format!("cannot read {}: {}", path, e))?
    } else {
        String::new()
    };
    if !force && current != after {
        return Err(format!(
            "file changed since the checkpoint: {} — pass force to overwrite",
            cap_str(&path, 80)
        ));
    }
    let action = if before.is_empty() && !after.is_empty() {
        if abs.exists() {
            std::fs::remove_file(&abs).map_err(|e| format!("cannot delete {}: {}", path, e))?;
        }
        "deleted"
    } else {
        if let Some(parent) = abs.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        atomic_write(&abs, &before).map_err(|e| format!("cannot write {}: {}", path, e))?;
        "restored"
    };
    list[idx]["restoredAt"] = json!(now_ms());
    save(root, &mut list);
    Ok(json!({ "ok": true, "action": action, "path": path, "checkpoint": cp.get("id") }))
}

pub fn clear_for_root(root: &str) -> usize {
    let n = load(root).len();
    let _ = std::fs::remove_file(store_path(root));
    n
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn record_restore_refuses_overwrite_after_drift() {
        let dir = crate::jsutil::test_dir("cp");
        std::fs::create_dir_all(&dir).unwrap();
        let root = dir.display().to_string();
        std::fs::write(dir.join("a.txt"), "new\n").unwrap();
        let cp = record(
            &root,
            Some("r1"),
            Some("s1"),
            Some("st1"),
            "a.txt",
            "old\n",
            "new\n",
        )
        .unwrap();
        let id = cp["id"].as_str().unwrap();
        assert_eq!(list(&root, 10).len(), 1);
        // drift: file changed after the checkpoint -> refuse
        std::fs::write(dir.join("a.txt"), "drifted\n").unwrap();
        assert!(restore(&root, id, false).is_err());
        std::fs::write(dir.join("a.txt"), "new\n").unwrap();
        let res = restore(&root, id, false).unwrap();
        assert_eq!(res["action"], json!("restored"));
        assert_eq!(std::fs::read_to_string(dir.join("a.txt")).unwrap(), "old\n");
        assert!(!get(&root, id).unwrap()["restoredAt"].is_null());
        assert!(
            restore(&root, id, false).is_err(),
            "restored checkpoints are not re-usable"
        );

        // created file -> restore deletes it
        std::fs::write(dir.join("b.txt"), "created\n").unwrap();
        let cp2 = record(&root, None, None, None, "b.txt", "", "created\n").unwrap();
        let res2 = restore(&root, cp2["id"].as_str().unwrap(), false).unwrap();
        assert_eq!(res2["action"], json!("deleted"));
        assert!(!dir.join("b.txt").exists());

        // deleted file -> restore recreates it
        let cp3 = record(&root, None, None, None, "c.txt", "gone\n", "").unwrap();
        let res3 = restore(&root, cp3["id"].as_str().unwrap(), false).unwrap();
        assert_eq!(res3["action"], json!("restored"));
        assert_eq!(
            std::fs::read_to_string(dir.join("c.txt")).unwrap(),
            "gone\n"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }
}
