//! Reviewable artifacts: structured deliverables (implementation plans,
//! walkthroughs, notes) written by the agent or user and reviewed outside
//! the chat stream. Stored in `.cmd-ui/artifacts.json`, secrets scrubbed.

use crate::jsutil::{cap_str, now_ms, rand_hex};
use crate::secrets::scrub_secrets;
use crate::store::{atomic_write, cmd_ui_dir, read_capped};
use serde_json::{json, Value};
use std::path::PathBuf;

pub const STORE_VERSION: u32 = 1;
pub const MAX_ARTIFACTS: usize = 200;
pub const MAX_CONTENT_CHARS: usize = 120_000;
pub const KINDS: [&str; 4] = ["implementation_plan", "walkthrough", "note", "review"];
const READ_CAP: u64 = 32 * 1024 * 1024;

pub fn store_path(root: &str) -> PathBuf {
    cmd_ui_dir(root).join("artifacts.json")
}

fn load(root: &str) -> Vec<Value> {
    let Some(raw) = read_capped(&store_path(root), READ_CAP) else {
        return vec![];
    };
    let v: Value = match serde_json::from_str(&raw) {
        Ok(v) => v,
        Err(_) => return vec![],
    };
    v.get("artifacts")
        .and_then(|a| a.as_array())
        .map(|a| {
            a.iter()
                .filter(|x| x.get("id").is_some())
                .cloned()
                .collect()
        })
        .unwrap_or_default()
}

fn save(root: &str, list: &mut Vec<Value>) {
    if list.len() > MAX_ARTIFACTS {
        let drop = list.len() - MAX_ARTIFACTS;
        list.drain(0..drop);
    }
    let data = json!({ "version": STORE_VERSION, "savedAt": now_ms(), "artifacts": list });
    if let Ok(text) = serde_json::to_string(&data) {
        let _ = atomic_write(&store_path(root), &text);
    }
}

fn same_opt(a: Option<&str>, b: Option<&str>) -> bool {
    a.unwrap_or("") == b.unwrap_or("")
}

/// Create (or update, when the same run re-writes the same kind+title) an
/// artifact. Content is secret-scrubbed and bounded.
#[allow(clippy::too_many_arguments)]
pub fn create(
    root: &str,
    kind: &str,
    title: &str,
    content: &str,
    run_id: Option<&str>,
    task_id: Option<&str>,
    session_id: Option<&str>,
    source: &str,
) -> Result<Value, String> {
    let title = cap_str(title.trim(), 200);
    if title.is_empty() {
        return Err("artifact title is required".into());
    }
    if content.trim().is_empty() {
        return Err("artifact content is required".into());
    }
    let kind = if KINDS.contains(&kind) { kind } else { "note" };
    let content = scrub_secrets(&cap_str(content, MAX_CONTENT_CHARS));
    let source = cap_str(source.trim(), 30);
    let now = now_ms();
    let mut list = load(root);
    if let Some(existing) = list.iter_mut().find(|a| {
        a.get("kind").and_then(|v| v.as_str()) == Some(kind)
            && a.get("title").and_then(|v| v.as_str()) == Some(title.as_str())
            && same_opt(a.get("runId").and_then(|v| v.as_str()), run_id)
    }) {
        existing["content"] = json!(content);
        existing["updatedAt"] = json!(now);
        existing["version"] = json!(
            existing
                .get("version")
                .and_then(|v| v.as_i64())
                .unwrap_or(1)
                + 1
        );
        existing["source"] = json!(source);
        let out = existing.clone();
        save(root, &mut list);
        return Ok(out);
    }
    let rec = json!({
        "id": format!("art-{}", rand_hex(5)),
        "kind": kind,
        "title": title,
        "content": content,
        "runId": run_id,
        "taskId": task_id,
        "sessionId": session_id,
        "source": source,
        "createdAt": now,
        "updatedAt": now,
        "version": 1,
        "chars": content_chars(&content),
    });
    list.push(rec.clone());
    save(root, &mut list);
    Ok(rec)
}

fn content_chars(s: &str) -> usize {
    s.chars().count()
}

/// Metadata listing (no content), newest first.
pub fn list(root: &str, limit: usize) -> Vec<Value> {
    let mut list = load(root);
    list.sort_by(|a, b| {
        b.get("updatedAt")
            .and_then(|v| v.as_i64())
            .unwrap_or(0)
            .cmp(&a.get("updatedAt").and_then(|v| v.as_i64()).unwrap_or(0))
    });
    list.into_iter()
        .take(limit.clamp(1, MAX_ARTIFACTS))
        .map(|a| {
            json!({
                "id": a.get("id"),
                "kind": a.get("kind"),
                "title": a.get("title"),
                "runId": a.get("runId"),
                "taskId": a.get("taskId"),
                "sessionId": a.get("sessionId"),
                "source": a.get("source"),
                "createdAt": a.get("createdAt"),
                "updatedAt": a.get("updatedAt"),
                "version": a.get("version"),
                "chars": a.get("chars"),
            })
        })
        .collect()
}

pub fn get(root: &str, id: &str) -> Option<Value> {
    load(root)
        .into_iter()
        .find(|a| a.get("id").and_then(|v| v.as_str()) == Some(id))
}

pub fn delete(root: &str, id: &str) -> bool {
    let mut list = load(root);
    let before = list.len();
    list.retain(|a| a.get("id").and_then(|v| v.as_str()) != Some(id));
    if list.len() == before {
        return false;
    }
    save(root, &mut list);
    true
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
    fn create_update_list_delete_and_scrub() {
        let dir = crate::jsutil::test_dir("art");
        std::fs::create_dir_all(&dir).unwrap();
        let root = dir.display().to_string();
        assert!(create(&root, "note", "", "x", None, None, None, "agent").is_err());
        assert!(create(&root, "note", "t", "  ", None, None, None, "agent").is_err());
        let a = create(
            &root,
            "implementation_plan",
            "Plan",
            "step 1\nstep 2",
            Some("r1"),
            Some("t1"),
            None,
            "agent",
        )
        .unwrap();
        let id = a["id"].as_str().unwrap();
        assert_eq!(a["kind"], json!("implementation_plan"));
        // same run+kind+title updates instead of duplicating
        let a2 = create(
            &root,
            "implementation_plan",
            "Plan",
            "step 1\nstep 2\nstep 3",
            Some("r1"),
            Some("t1"),
            None,
            "agent",
        )
        .unwrap();
        assert_eq!(a2["id"], json!(id));
        assert_eq!(a2["version"], json!(2));
        assert_eq!(list(&root, 10).len(), 1);
        // secrets are scrubbed from stored content
        let secret = "token sk-abcdefghijklmnopqrstuvwxyz012345";
        let b = create(&root, "note", "Creds", secret, None, None, None, "agent").unwrap();
        let full = get(&root, b["id"].as_str().unwrap()).unwrap();
        assert!(!full["content"]
            .as_str()
            .unwrap()
            .contains("sk-abcdefghijklmnopqrstuvwxyz"));
        assert!(full["content"].as_str().unwrap().contains("[redacted]"));
        // unknown kind normalizes to note
        let c = create(&root, "weird", "W", "body", None, None, None, "agent").unwrap();
        assert_eq!(c["kind"], json!("note"));
        assert!(get(&root, id)
            .map(|x| x["content"].as_str().unwrap().contains("step 3"))
            .unwrap_or(false));
        assert!(delete(&root, id));
        assert!(get(&root, id).is_none());
        assert!(!delete(&root, id));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
