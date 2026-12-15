//! Persistent memory v2 (Cockpit Phase F): typed, evidence-backed records,
//! reviewable candidates, supersession, links, feedback, reversible v1
//! migration (backup + rollback), export and wipe.

use crate::jsutil::{cap_str, js_string, now_ms, opt_num, rand_hex};
use crate::memory_index::MemoryDoc;
use crate::secrets::matches_secret;
use crate::store::{atomic_write, cmd_ui_dir, home_dir, read_capped};
use serde_json::{json, Map, Value};
use std::path::PathBuf;

pub const STORE_VERSION: u32 = 2;
pub const MAX_ITEMS: usize = 1000;
pub const MAX_CANDIDATES: usize = 200;
pub const MAX_TEXT: usize = 4000;
pub const TYPES: [&str; 5] = ["fact", "preference", "decision", "convention", "constraint"];
const READ_CAP: u64 = 8 * 1024 * 1024;

fn home_commandcode() -> PathBuf {
    home_dir().join(".commandcode")
}
pub fn v2_path(scope: &str, root: &str) -> PathBuf {
    if scope == "user" {
        home_commandcode().join("ui-memory-v2.json")
    } else {
        cmd_ui_dir(root).join("memory-v2.json")
    }
}
pub fn legacy_path(scope: &str, root: &str) -> PathBuf {
    if scope == "user" {
        home_commandcode().join("ui-memory.json")
    } else {
        cmd_ui_dir(root).join("memory.json")
    }
}
pub fn backup_path(scope: &str, root: &str) -> PathBuf {
    PathBuf::from(format!(
        "{}.v1-backup.json",
        legacy_path(scope, root).display()
    ))
}
pub fn migration_log_path(scope: &str, root: &str) -> PathBuf {
    let p = v2_path(scope, root).display().to_string();
    let trimmed = p.strip_suffix(".json").unwrap_or(&p);
    PathBuf::from(format!("{}.migration.json", trimmed))
}

pub fn empty_store() -> Value {
    json!({ "version": STORE_VERSION, "items": [], "candidates": [] })
}

pub fn load_scope(scope: &str, root: &str) -> Value {
    if let Some(raw) = read_capped(&v2_path(scope, root), READ_CAP) {
        if let Ok(v) = serde_json::from_str::<Value>(&raw) {
            if v.get("version").and_then(|x| x.as_u64()) == Some(STORE_VERSION as u64) {
                let items = v
                    .get("items")
                    .and_then(|x| x.as_array())
                    .cloned()
                    .unwrap_or_default();
                let candidates = v
                    .get("candidates")
                    .and_then(|x| x.as_array())
                    .cloned()
                    .unwrap_or_default();
                return json!({ "version": STORE_VERSION, "items": items, "candidates": candidates });
            }
        }
    }
    empty_store()
}

pub fn save_scope(scope: &str, root: &str, data: &mut Value) {
    if let Some(items) = data.get_mut("items").and_then(|i| i.as_array_mut()) {
        if items.len() > MAX_ITEMS {
            let drop = items.len() - MAX_ITEMS;
            items.drain(0..drop);
        }
    }
    if let Some(cands) = data.get_mut("candidates").and_then(|i| i.as_array_mut()) {
        if cands.len() > MAX_CANDIDATES {
            let drop = cands.len() - MAX_CANDIDATES;
            cands.drain(0..drop);
        }
    }
    if let Ok(text) = serde_json::to_string_pretty(data) {
        let _ = atomic_write(&v2_path(scope, root), &text);
    }
}

fn assert_clean(text: &str, what: &str) -> Result<String, String> {
    let clean = text.trim().to_string();
    if clean.is_empty() {
        return Err(format!("{} text required", what));
    }
    if matches_secret(&clean) {
        return Err("refused: this looks like a secret/credential".into());
    }
    Ok(clean)
}

fn clean_refs(arr: Option<&Value>) -> Result<Vec<Value>, String> {
    let Some(Value::Array(items)) = arr else {
        return Ok(vec![]);
    };
    let mut out = Vec::new();
    for item in items.iter().take(24) {
        match item {
            Value::String(s) => {
                let r = assert_clean(s, "evidence")?;
                out.push(json!({ "kind": "note", "ref": r, "ts": now_ms() }));
            }
            Value::Object(o) => {
                let kind = cap_str(&js_string(o.get("kind")), 40);
                let kind = if kind.is_empty() { "note".into() } else { kind };
                let ref_raw = js_string(o.get("ref"));
                let r = assert_clean(&ref_raw, "evidence")?;
                let ts = {
                    let n = opt_num(o.get("ts"));
                    if n.is_finite() {
                        n as i64
                    } else {
                        now_ms()
                    }
                };
                out.push(json!({ "kind": kind, "ref": r, "ts": ts }));
            }
            _ => {}
        }
    }
    Ok(out)
}

fn clean_tags(v: Option<&Value>) -> Vec<String> {
    match v.and_then(|x| x.as_array()) {
        Some(arr) => arr.iter().take(12).map(|t| js_string(Some(t))).collect(),
        None => vec![],
    }
}

fn str_list(v: Option<&Value>, max: usize) -> Vec<String> {
    match v.and_then(|x| x.as_array()) {
        Some(arr) => arr.iter().take(max).map(|t| js_string(Some(t))).collect(),
        None => vec![],
    }
}

pub fn read_legacy(scope: &str, root: &str) -> Option<Value> {
    let raw = read_capped(&legacy_path(scope, root), READ_CAP)?;
    let v: Value = serde_json::from_str(&raw).ok()?;
    if v.get("items").map(|i| i.is_array()).unwrap_or(false) {
        Some(v)
    } else {
        None
    }
}

pub fn migrate_scope(scope: &str, root: &str, force: bool) -> Value {
    if !force {
        if let Some(raw) = read_capped(&v2_path(scope, root), READ_CAP) {
            if let Ok(v) = serde_json::from_str::<Value>(&raw) {
                if v.get("version").and_then(|x| x.as_u64()) == Some(STORE_VERSION as u64) {
                    return json!({
                        "migrated": 0,
                        "skipped": true,
                        "backup": backup_path(scope, root).display().to_string(),
                    });
                }
            }
        }
    }
    let Some(legacy) = read_legacy(scope, root) else {
        return json!({ "migrated": 0, "skipped": true, "backup": null });
    };
    let legacy_file = legacy_path(scope, root);
    let backup = backup_path(scope, root);
    if legacy_file.exists() && !backup.exists() {
        let _ = std::fs::copy(&legacy_file, &backup);
    }
    let now = now_ms();
    let legacy_items = legacy
        .get("items")
        .and_then(|i| i.as_array())
        .cloned()
        .unwrap_or_default();
    let total = legacy_items.len();
    let mut items: Vec<Value> = Vec::new();
    for it in legacy_items {
        let Some(o) = it.as_object() else { continue };
        let Some(id) = o
            .get("id")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        let text = js_string(o.get("text"));
        if text.is_empty() || matches_secret(&text) {
            continue;
        }
        let created = {
            let n = opt_num(o.get("createdAt"));
            if n.is_finite() {
                n as i64
            } else {
                now
            }
        };
        let updated = {
            let n = opt_num(o.get("updatedAt"));
            if n.is_finite() {
                n as i64
            } else {
                now
            }
        };
        let scope_s = if o.get("scope").and_then(|s| s.as_str()) == Some("user") {
            "user"
        } else {
            "project"
        };
        let source_s = {
            let s = js_string(o.get("source"));
            if s.is_empty() {
                "manual".to_string()
            } else {
                s
            }
        };
        let prov_s = {
            let s = js_string(o.get("provenance"));
            if s.is_empty() {
                "user".to_string()
            } else {
                s
            }
        };
        items.push(json!({
            "id": id,
            "text": cap_str(&text, MAX_TEXT),
            "scope": scope_s,
            "type": "fact",
            "tags": clean_tags(o.get("tags")),
            "source": source_s,
            "provenance": prov_s,
            "confidence": 0.5,
            "evidence": [{ "kind": "migration", "ref": "v1 memory record", "ts": now }],
            "links": [],
            "feedback": { "up": 0, "down": 0 },
            "supersedes": [],
            "supersededBy": Value::Null,
            "createdAt": created,
            "updatedAt": updated,
            "revision": 1,
        }));
    }
    let migrated = items.len();
    let mut data = json!({ "version": STORE_VERSION, "items": items, "candidates": [] });
    save_scope(scope, root, &mut data);
    let log = json!({ "at": now, "from": 1, "to": STORE_VERSION, "migrated": migrated, "backup": backup.display().to_string() });
    if let Ok(text) = serde_json::to_string_pretty(&log) {
        let _ = atomic_write(&migration_log_path(scope, root), &text);
    }
    json!({ "migrated": migrated, "skipped": false, "backup": backup.display().to_string(), "total": total })
}

pub fn rollback_scope(scope: &str, root: &str) -> Value {
    let backup = backup_path(scope, root);
    if !backup.exists() {
        return json!({ "ok": false, "error": "no v1 backup to restore" });
    }
    let legacy = legacy_path(scope, root);
    if let Some(parent) = legacy.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let _ = std::fs::copy(&backup, &legacy);
    let _ = std::fs::remove_file(v2_path(scope, root));
    let _ = std::fs::remove_file(migration_log_path(scope, root));
    json!({ "ok": true, "restored": legacy.display().to_string() })
}

pub fn all_items(root: &str, include_superseded: bool) -> Vec<Value> {
    let mut out = Vec::new();
    for scope in ["project", "user"] {
        let data = load_scope(scope, root);
        for it in data
            .get("items")
            .and_then(|i| i.as_array())
            .cloned()
            .unwrap_or_default()
        {
            let superseded = it
                .get("supersededBy")
                .map(|s| !s.is_null())
                .unwrap_or(false);
            if include_superseded || !superseded {
                out.push(it);
            }
        }
    }
    out
}

/// Build retrieval documents from the v2 store.
pub fn memory_docs(root: &str, include_superseded: bool) -> Vec<MemoryDoc> {
    all_items(root, include_superseded)
        .iter()
        .filter_map(MemoryDoc::from_json)
        .collect()
}

fn find_item(id: &str, root: &str) -> Option<(String, Value)> {
    for scope in ["project", "user"] {
        let data = load_scope(scope, root);
        if let Some(items) = data.get("items").and_then(|i| i.as_array()) {
            if let Some(it) = items
                .iter()
                .find(|x| x.get("id").and_then(|v| v.as_str()) == Some(id))
            {
                return Some((scope.to_string(), it.clone()));
            }
        }
    }
    None
}

pub fn create_item(text: &str, scope: &str, root: &str, opts: &Value) -> Result<Value, String> {
    let clean = assert_clean(text, "memory")?;
    let o = opts.as_object();
    let get = |k: &str| o.and_then(|m| m.get(k));
    let item_type = match get("type").map(|v| js_string(Some(v))).as_deref() {
        Some(t) if TYPES.contains(&t) => t.to_string(),
        _ => "fact".into(),
    };
    let scope = if scope == "user" { "user" } else { "project" };
    let now = now_ms();
    let confidence = {
        let n = opt_num(get("confidence"));
        if n.is_finite() {
            n.clamp(0.0, 1.0)
        } else {
            0.5
        }
    };
    let source = match get("source") {
        Some(v) if !js_string(Some(v)).is_empty() => js_string(Some(v)),
        _ => "manual".into(),
    };
    let provenance = match get("provenance") {
        Some(v) if !js_string(Some(v)).is_empty() => js_string(Some(v)),
        _ => "user".into(),
    };
    let supersedes = str_list(get("supersedes"), 24);
    let item = json!({
        "id": format!("mem2-{}", rand_hex(4)),
        "text": cap_str(&clean, MAX_TEXT),
        "scope": scope,
        "type": item_type,
        "tags": clean_tags(get("tags")),
        "source": source,
        "provenance": provenance,
        "confidence": confidence,
        "evidence": clean_refs(get("evidence"))?,
        "links": str_list(get("links"), 24),
        "feedback": { "up": 0, "down": 0 },
        "supersedes": supersedes,
        "supersededBy": Value::Null,
        "createdAt": now,
        "updatedAt": now,
        "revision": 1,
    });
    let mut data = load_scope(scope, root);
    let items = data
        .get_mut("items")
        .and_then(|i| i.as_array_mut())
        .expect("items array");
    let new_id = item["id"].as_str().unwrap_or("").to_string();
    for old_id in item["supersedes"].as_array().cloned().unwrap_or_default() {
        let oid = old_id.as_str().unwrap_or("");
        if let Some(old) = items
            .iter_mut()
            .find(|x| x.get("id").and_then(|v| v.as_str()) == Some(oid))
        {
            let already = old
                .get("supersededBy")
                .map(|s| !s.is_null())
                .unwrap_or(false);
            if !already {
                old["supersededBy"] = json!(new_id);
                old["updatedAt"] = json!(now);
            }
        }
    }
    items.push(item.clone());
    save_scope(scope, root, &mut data);
    Ok(item)
}

pub fn update_item(id: &str, root: &str, patch: &Value) -> Result<Value, String> {
    let Some((scope, mut item)) = find_item(id, root) else {
        return Err(format!("memory item not found: {}", id));
    };
    let p = patch.as_object();
    let get = |k: &str| p.and_then(|m| m.get(k));
    if let Some(t) = get("text") {
        if !t.is_null() {
            let clean = assert_clean(&js_string(Some(t)), "memory")?;
            item["text"] = json!(cap_str(&clean, MAX_TEXT));
        }
    }
    if let Some(tags) = get("tags") {
        if tags.is_array() {
            item["tags"] = json!(clean_tags(Some(tags)));
        }
    }
    if let Some(t) = get("type") {
        let ts = js_string(Some(t));
        if TYPES.contains(&ts.as_str()) {
            item["type"] = json!(ts);
        }
    }
    if let Some(ev) = get("evidence") {
        if ev.is_array() {
            item["evidence"] = Value::Array(clean_refs(Some(ev))?);
        }
    }
    if let Some(conf) = get("confidence") {
        let n = opt_num(Some(conf));
        if n.is_finite() {
            item["confidence"] = json!(n.clamp(0.0, 1.0));
        }
    }
    let rev = item.get("revision").and_then(|r| r.as_i64()).unwrap_or(1) + 1;
    item["revision"] = json!(rev);
    item["updatedAt"] = json!(now_ms());
    let mut data = load_scope(&scope, root);
    if let Some(items) = data.get_mut("items").and_then(|i| i.as_array_mut()) {
        for x in items.iter_mut() {
            if x.get("id").and_then(|v| v.as_str()) == Some(id) {
                *x = item.clone();
            }
        }
    }
    save_scope(&scope, root, &mut data);
    Ok(item)
}

pub fn forget_item(id: &str, root: &str) -> bool {
    for scope in ["project", "user"] {
        let mut data = load_scope(scope, root);
        let mut removed = false;
        if let Some(items) = data.get_mut("items").and_then(|i| i.as_array_mut()) {
            let before = items.len();
            items.retain(|x| x.get("id").and_then(|v| v.as_str()) != Some(id));
            removed = items.len() != before;
            if removed {
                for it in items.iter_mut() {
                    if let Some(sup) = it.get_mut("supersedes") {
                        if let Some(arr) = sup.as_array_mut() {
                            arr.retain(|x| x.as_str() != Some(id));
                        }
                    }
                    if it.get("supersededBy").and_then(|s| s.as_str()) == Some(id) {
                        it["supersededBy"] = Value::Null;
                    }
                    if let Some(links) = it.get_mut("links") {
                        if let Some(arr) = links.as_array_mut() {
                            arr.retain(|x| x.as_str() != Some(id));
                        }
                    }
                }
            }
        }
        if removed {
            save_scope(scope, root, &mut data);
            return true;
        }
    }
    false
}

pub fn feedback(id: &str, direction: &str, root: &str) -> Result<Value, String> {
    let dir = match direction {
        "up" => "up",
        "down" => "down",
        _ => return Err("feedback direction must be up or down".into()),
    };
    let Some((scope, mut item)) = find_item(id, root) else {
        return Err(format!("memory item not found: {}", id));
    };
    let cur = item
        .get("feedback")
        .and_then(|f| f.get(dir))
        .and_then(|n| n.as_i64())
        .unwrap_or(0);
    item["feedback"][dir] = json!(cur + 1);
    item["updatedAt"] = json!(now_ms());
    let mut data = load_scope(&scope, root);
    if let Some(items) = data.get_mut("items").and_then(|i| i.as_array_mut()) {
        for x in items.iter_mut() {
            if x.get("id").and_then(|v| v.as_str()) == Some(id) {
                *x = item.clone();
            }
        }
    }
    save_scope(&scope, root, &mut data);
    Ok(item)
}

pub fn add_candidate(
    text: &str,
    scope: &str,
    root: &str,
    opts: &Value,
) -> Result<(Value, bool), String> {
    let clean = assert_clean(text, "candidate")?;
    let the_scope = if scope == "user" { "user" } else { "project" };
    let mut data = load_scope(the_scope, root);
    let cands = data
        .get("candidates")
        .and_then(|c| c.as_array())
        .cloned()
        .unwrap_or_default();
    if let Some(existing) = cands.iter().find(|c| {
        c.get("status").and_then(|s| s.as_str()) == Some("pending")
            && c.get("text").and_then(|t| t.as_str()) == Some(clean.as_str())
    }) {
        return Ok((existing.clone(), true));
    }
    let o = opts.as_object();
    let get = |k: &str| o.and_then(|m| m.get(k));
    let ctype = match get("type").map(|v| js_string(Some(v))).as_deref() {
        Some(t) if TYPES.contains(&t) => t.to_string(),
        _ => "fact".into(),
    };
    let src_s = {
        let s = js_string(get("source"));
        if s.is_empty() {
            "agent-suggestion".to_string()
        } else {
            s
        }
    };
    let prov_s = {
        let s = js_string(get("provenance"));
        if s.is_empty() {
            "agent".to_string()
        } else {
            s
        }
    };
    let cand = json!({
        "id": format!("mcand-{}", rand_hex(4)),
        "text": cap_str(&clean, MAX_TEXT),
        "scope": the_scope,
        "type": ctype,
        "tags": clean_tags(get("tags")),
        "source": src_s,
        "provenance": prov_s,
        "evidence": clean_refs(get("evidence"))?,
        "status": "pending",
        "createdAt": now_ms(),
        "decidedAt": Value::Null,
        "recordId": Value::Null,
        "reason": Value::Null,
    });
    if let Some(arr) = data.get_mut("candidates").and_then(|c| c.as_array_mut()) {
        arr.push(cand.clone());
    }
    save_scope(the_scope, root, &mut data);
    Ok((cand, false))
}

pub fn list_candidates(root: &str, status: Option<&str>) -> Vec<Value> {
    let mut out = Vec::new();
    for scope in ["project", "user"] {
        let data = load_scope(scope, root);
        for c in data
            .get("candidates")
            .and_then(|c| c.as_array())
            .cloned()
            .unwrap_or_default()
        {
            if let Some(st) = status {
                if c.get("status").and_then(|s| s.as_str()) != Some(st) {
                    continue;
                }
            }
            out.push(c);
        }
    }
    out.sort_by(|a, b| {
        b.get("createdAt")
            .and_then(|x| x.as_i64())
            .unwrap_or(0)
            .cmp(&a.get("createdAt").and_then(|x| x.as_i64()).unwrap_or(0))
    });
    out
}

pub fn decide_candidate(id: &str, action: &str, root: &str, opts: &Value) -> Result<Value, String> {
    for scope in ["project", "user"] {
        let data = load_scope(scope, root);
        let cands = data
            .get("candidates")
            .and_then(|c| c.as_array())
            .cloned()
            .unwrap_or_default();
        let Some(mut cand) = cands
            .iter()
            .find(|c| c.get("id").and_then(|v| v.as_str()) == Some(id))
            .cloned()
        else {
            continue;
        };
        let status = cand.get("status").and_then(|s| s.as_str()).unwrap_or("");
        if status != "pending" {
            return Ok(
                json!({ "ok": false, "error": format!("candidate already {}", status), "candidate": cand }),
            );
        }
        let o = opts.as_object();
        let get = |k: &str| o.and_then(|m| m.get(k));
        if action == "reject" {
            cand["status"] = json!("rejected");
            cand["decidedAt"] = json!(now_ms());
            cand["reason"] = {
                let r = match get("reason") {
                    Some(v) if !v.is_null() => js_string(Some(v)),
                    _ => "rejected".into(),
                };
                let r = if r.is_empty() { "rejected".into() } else { r };
                json!(cap_str(&r, 200))
            };
            let mut data = load_scope(scope, root);
            if let Some(arr) = data.get_mut("candidates").and_then(|c| c.as_array_mut()) {
                for x in arr.iter_mut() {
                    if x.get("id").and_then(|v| v.as_str()) == Some(id) {
                        *x = cand.clone();
                    }
                }
            }
            save_scope(scope, root, &mut data);
            return Ok(json!({ "ok": true, "candidate": cand, "record": Value::Null }));
        }
        if action != "admit" {
            return Ok(json!({ "ok": false, "error": format!("unknown action: {}", action) }));
        }
        let cand_scope = cand
            .get("scope")
            .and_then(|s| s.as_str())
            .unwrap_or("project")
            .to_string();
        let evidence = if cand
            .get("evidence")
            .and_then(|e| e.as_array())
            .map(|a| a.is_empty())
            .unwrap_or(true)
        {
            vec![json!({ "kind": "candidate", "ref": id, "ts": now_ms() })]
        } else {
            cand.get("evidence")
                .and_then(|e| e.as_array())
                .cloned()
                .unwrap_or_default()
        };
        let create_opts = json!({
            "type": get("type").cloned().unwrap_or_else(|| cand.get("type").cloned().unwrap_or(json!("fact"))),
            "tags": get("tags").cloned().unwrap_or_else(|| cand.get("tags").cloned().unwrap_or(json!([]))),
            "source": "candidate",
            "provenance": cand.get("provenance").cloned().unwrap_or(json!("agent")),
            "evidence": evidence,
            "supersedes": get("supersedes").cloned().unwrap_or(json!([])),
        });
        let record = create_item(
            &js_string(cand.get("text")),
            &cand_scope,
            root,
            &create_opts,
        )?;
        cand["status"] = json!("admitted");
        cand["decidedAt"] = json!(now_ms());
        cand["recordId"] = record.get("id").cloned().unwrap_or(Value::Null);
        let mut data = load_scope(scope, root);
        if let Some(arr) = data.get_mut("candidates").and_then(|c| c.as_array_mut()) {
            for x in arr.iter_mut() {
                if x.get("id").and_then(|v| v.as_str()) == Some(id) {
                    *x = cand.clone();
                }
            }
        }
        save_scope(scope, root, &mut data);
        return Ok(json!({ "ok": true, "candidate": cand, "record": record }));
    }
    Ok(json!({ "ok": false, "error": format!("candidate not found: {}", id) }))
}

pub fn export_all(root: &str) -> Value {
    json!({
        "version": STORE_VERSION,
        "project": load_scope("project", root),
        "user": load_scope("user", root),
    })
}

/// Wipe v2 stores. Project scope by default; the user store (outside the
/// workspace) only when `include_user` is true.
pub fn wipe(root: &str, include_user: bool) -> (usize, usize) {
    let mut records = 0;
    let mut candidates = 0;
    let scopes: &[&str] = if include_user {
        &["project", "user"]
    } else {
        &["project"]
    };
    for scope in scopes {
        let d = load_scope(scope, root);
        records += d
            .get("items")
            .and_then(|i| i.as_array())
            .map(|a| a.len())
            .unwrap_or(0);
        candidates += d
            .get("candidates")
            .and_then(|i| i.as_array())
            .map(|a| a.len())
            .unwrap_or(0);
        let _ = std::fs::remove_file(v2_path(scope, root));
    }
    (records, candidates)
}

/// Convenience: tags helper for callers building options.
pub fn opts(value: Value) -> Value {
    if value.is_object() {
        value
    } else {
        Value::Object(Map::new())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::cmd_ui_dir;

    fn tmp_root() -> String {
        let p = crate::jsutil::test_dir("ccd-mem");
        std::fs::create_dir_all(&p).unwrap();
        p.display().to_string()
    }

    #[test]
    fn migration_backup_rollback_and_candidate_lifecycle() {
        let root = tmp_root();
        let mem_dir = cmd_ui_dir(&root);
        std::fs::create_dir_all(&mem_dir).unwrap();
        std::fs::write(mem_dir.join("memory.json"), json!({
            "version": 1,
            "items": [
                { "id": "mem-old1", "text": "The build command is npm test", "scope": "project", "tags": ["build"], "createdAt": 1, "updatedAt": 2, "source": "manual", "provenance": "user" },
                { "id": "mem-old2", "text": "api_key = should_not_migrate", "scope": "project", "tags": [] }
            ]
        }).to_string()).unwrap();
        let first = migrate_scope("project", &root, false);
        assert_eq!(first["migrated"], json!(1));
        assert_eq!(first["skipped"], json!(false));
        assert!(
            backup_path("project", &root).exists(),
            "v1 backup written before v2"
        );
        let items = all_items(&root, false);
        assert_eq!(items.len(), 1);
        assert_eq!(items[0]["id"], json!("mem-old1"));
        assert_eq!(items[0]["type"], json!("fact"));
        assert_eq!(items[0]["evidence"][0]["kind"], json!("migration"));
        assert!(migration_log_path("project", &root).exists());
        let again = migrate_scope("project", &root, false);
        assert_eq!(again["skipped"], json!(true));
        let rb = rollback_scope("project", &root);
        assert_eq!(rb["ok"], json!(true));
        assert!(!v2_path("project", &root).exists());
        let legacy: Value =
            serde_json::from_str(&std::fs::read_to_string(mem_dir.join("memory.json")).unwrap())
                .unwrap();
        assert_eq!(legacy["items"].as_array().unwrap().len(), 2);

        // candidate lifecycle
        let (c1, dup1) = add_candidate(
            "Prefer the staged edit path",
            "project",
            &root,
            &json!({ "type": "decision", "evidence": [{ "kind": "run", "ref": "run-1" }] }),
        )
        .unwrap();
        assert!(!dup1);
        let (_c2, dup2) =
            add_candidate("Prefer the staged edit path", "project", &root, &json!({})).unwrap();
        assert!(dup2);
        assert!(add_candidate("password is hunter2", "project", &root, &json!({})).is_err());
        assert_eq!(
            all_items(&root, false).len(),
            0,
            "candidate is not a record until reviewed"
        );
        let rejected = decide_candidate(
            c1["id"].as_str().unwrap(),
            "reject",
            &root,
            &json!({ "reason": "not true" }),
        )
        .unwrap();
        assert_eq!(rejected["ok"], json!(true));
        assert_eq!(rejected["candidate"]["status"], json!("rejected"));
        let (c3, _) = add_candidate(
            "Use the staged edit path for edits",
            "project",
            &root,
            &json!({ "type": "decision" }),
        )
        .unwrap();
        let admitted = decide_candidate(
            c3["id"].as_str().unwrap(),
            "admit",
            &root,
            &json!({ "tags": ["workflow"] }),
        )
        .unwrap();
        assert_eq!(admitted["ok"], json!(true));
        assert_eq!(admitted["candidate"]["status"], json!("admitted"));
        assert!(admitted["record"]["id"]
            .as_str()
            .unwrap()
            .starts_with("mem2-"));
        assert_eq!(all_items(&root, false).len(), 1);
        let concept = v2_path("project", &root);
        let _ = std::fs::remove_file(concept);
        let _ = std::fs::remove_dir_all(&root);
    }
}
