//! Task / run / plan contracts (Cockpit Phases A–C), ported from the
//! original JavaScript validation with the same rules, bounds and messages.

use crate::jsutil::{is_valid_id, js_len, js_string, new_id, njson, now_ms, opt_num};
use serde_json::{json, Value};

pub const TASK_STATUSES: [&str; 9] = [
    "draft",
    "ready",
    "queued",
    "running",
    "blocked",
    "review",
    "done",
    "failed",
    "cancelled",
];
pub const RUN_STATUSES: [&str; 8] = [
    "queued",
    "starting",
    "running",
    "waiting-approval",
    "verifying",
    "done",
    "failed",
    "cancelled",
];
pub const ENGINES: [&str; 2] = ["api", "cli"];
pub const LIMIT_GOAL_CHARS: usize = 8000;
pub const LIMIT_CRITERIA: usize = 20;
pub const LIMIT_CRITERIA_CHARS: usize = 1000;
pub const LIMIT_TITLE_CHARS: usize = 200;
pub const LIMIT_TASKS_PER_PLAN: usize = 64;

fn is_truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n
            .as_f64()
            .map(|x| x != 0.0 && x.is_finite())
            .unwrap_or(false),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}

fn cap_utf16(s: &str, max: usize) -> String {
    // JS .slice counts UTF-16 code units; for the ASCII/typical content we
    // convert via chars where possible and fall back to byte-safe truncation.
    if js_len(s) <= max {
        return s.to_string();
    }
    let mut out = String::new();
    let mut used = 0usize;
    for ch in s.chars() {
        let w = ch.len_utf16();
        if used + w > max {
            break;
        }
        out.push(ch);
        used += w;
    }
    out
}

/// Validate + normalize one task record. Unknown fields are dropped.
pub fn validate_task(raw: &Value, project_id: Option<&str>) -> Result<Value, String> {
    let Some(obj) = raw.as_object() else {
        return Err("task must be an object".into());
    };
    let goal = js_string(obj.get("goal")).trim().to_string();
    if goal.is_empty() {
        return Err("task goal is required".into());
    }
    if js_len(&goal) > LIMIT_GOAL_CHARS {
        return Err(format!("task goal exceeds {} chars", LIMIT_GOAL_CHARS));
    }
    let status = match obj.get("status") {
        None | Some(Value::Null) => "draft".to_string(),
        Some(v) => js_string(Some(v)),
    };
    let status = if status.is_empty() {
        "draft".to_string()
    } else {
        status
    };
    if !TASK_STATUSES.contains(&status.as_str()) {
        return Err(format!("unknown task status: {}", status));
    }
    let deps_val = match obj.get("dependencies") {
        None | Some(Value::Null) => &Value::Array(vec![]),
        Some(v) => v,
    };
    let deps: Vec<String> = match deps_val.as_array() {
        Some(arr) => {
            let mut out = Vec::new();
            for d in arr {
                let s = js_string(Some(d));
                if !is_valid_id(&s) {
                    return Err(format!("invalid dependency id: {}", cap_utf16(&s, 60)));
                }
                out.push(s);
            }
            out
        }
        None => return Err("task dependencies must be an array of task ids".into()),
    };
    let mut seen = std::collections::HashSet::new();
    for d in &deps {
        if !seen.insert(d.clone()) {
            return Err("duplicate dependency ids".into());
        }
    }
    let criteria_val = match obj.get("acceptanceCriteria") {
        None | Some(Value::Null) => &Value::Array(vec![]),
        Some(v) => v,
    };
    let criteria: Vec<String> = match criteria_val.as_array() {
        Some(arr) => arr
            .iter()
            .take(LIMIT_CRITERIA)
            .map(|c| cap_utf16(&js_string(Some(c)), LIMIT_CRITERIA_CHARS))
            .collect(),
        None => return Err("acceptanceCriteria must be an array".into()),
    };
    let now = now_ms();
    let id = match obj.get("id").map(|v| js_string(Some(v))) {
        Some(s) if is_valid_id(&s) => s,
        _ => new_id("task"),
    };
    let project = match obj.get("projectId").map(|v| js_string(Some(v))) {
        Some(s) if is_valid_id(&s) => s,
        _ => match project_id {
            Some(p) if is_valid_id(p) => p.to_string(),
            _ => "default".to_string(),
        },
    };
    let title_src = match obj.get("title") {
        Some(v) if is_truthy(v) => js_string(Some(v)),
        _ => goal.clone(),
    };
    let title = cap_utf16(title_src.trim(), LIMIT_TITLE_CHARS);
    let parent = obj
        .get("parentTaskId")
        .map(|v| js_string(Some(v)))
        .filter(|s| is_valid_id(s));
    let assigned = obj
        .get("assignedRunId")
        .map(|v| js_string(Some(v)))
        .filter(|s| is_valid_id(s));
    let priority = {
        let n = opt_num(obj.get("priority"));
        if n.is_finite() {
            n
        } else {
            0.0
        }
    };
    let created_at = {
        let n = opt_num(obj.get("createdAt"));
        if n.is_finite() {
            n as i64
        } else {
            now
        }
    };
    let plan_revision = {
        let n = opt_num(obj.get("planRevision"));
        if n.is_finite() {
            n.floor() as i64
        } else {
            1
        }
    };
    Ok(json!({
        "id": id,
        "projectId": project,
        "title": title,
        "goal": cap_utf16(&goal, LIMIT_GOAL_CHARS),
        "acceptanceCriteria": criteria,
        "status": status,
        "dependencies": deps,
        "parentTaskId": parent,
        "assignedRunId": assigned,
        "priority": njson(priority),
        "createdAt": created_at,
        "updatedAt": now,
        "planRevision": plan_revision,
    }))
}

fn opt_str(v: Option<&Value>, max: usize) -> Value {
    match v {
        None | Some(Value::Null) => Value::Null,
        Some(v) => Value::String(cap_utf16(&js_string(Some(v)), max)),
    }
}

fn valid_id_or_null(v: Option<&Value>) -> Value {
    match v.map(|x| js_string(Some(x))) {
        Some(s) if is_valid_id(&s) => Value::String(s),
        _ => Value::Null,
    }
}

fn opt_i64_or_null(v: Option<&Value>) -> Value {
    let n = opt_num(v);
    if n.is_finite() {
        json!(n as i64)
    } else {
        Value::Null
    }
}

fn validate_children(v: Option<&Value>) -> Value {
    let Some(Value::Array(arr)) = v else {
        return json!([]);
    };
    let out: Vec<Value> = arr
        .iter()
        .take(32)
        .enumerate()
        .map(|(i, c)| {
            let co = c.as_object();
            let get = |k: &str| co.and_then(|m| m.get(k));
            let index = {
                let n = opt_num(get("index"));
                if n.is_finite() {
                    n.max(0.0).floor() as i64
                } else {
                    i as i64
                }
            };
            let kind = match get("kind").map(|x| js_string(Some(x))).as_deref() {
                Some("stage") => "stage",
                _ => "worker",
            };
            let title = cap_utf16(&js_string(get("title")), 200);
            let status_raw = js_string(get("status"));
            let status = if ["pending", "running", "done", "failed", "cancelled"]
                .contains(&status_raw.as_str())
            {
                status_raw
            } else {
                "pending".to_string()
            };
            let changed = {
                let n = opt_num(get("changedFiles"));
                if n.is_finite() {
                    n.max(0.0).floor() as i64
                } else {
                    0
                }
            };
            let usage_tokens = {
                let n = opt_num(get("usageTokens"));
                if n.is_finite() {
                    json!(n.max(0.0).floor() as i64)
                } else {
                    Value::Null
                }
            };
            let error = match get("error") {
                Some(v)
                    if !v.is_null()
                        && !js_string(Some(v)).is_empty()
                        && v.as_bool() != Some(false) =>
                {
                    Value::String(cap_utf16(&js_string(Some(v)), 300))
                }
                Some(Value::Bool(true)) => Value::String("true".into()),
                _ => Value::Null,
            };
            let worktree = match get("worktree") {
                Some(Value::Object(w)) => {
                    json!({ "branch": cap_utf16(&js_string(w.get("branch")), 200) })
                }
                _ => Value::Null,
            };
            json!({
                "index": index,
                "kind": kind,
                "title": title,
                "status": status,
                "startedAt": opt_i64_or_null(get("startedAt")),
                "finishedAt": opt_i64_or_null(get("finishedAt")),
                "changedFiles": changed,
                "usageTokens": usage_tokens,
                "error": error,
                "worktree": worktree,
            })
        })
        .collect();
    Value::Array(out)
}

fn validate_review(v: Option<&Value>) -> Value {
    let Some(Value::Object(rev)) = v else {
        return Value::Null;
    };
    let workers: Vec<Value> = match rev.get("workers") {
        Some(Value::Array(arr)) => arr
            .iter()
            .take(32)
            .enumerate()
            .map(|(i, w)| {
                let wo = w.as_object();
                let get = |k: &str| wo.and_then(|m| m.get(k));
                let index = {
                    let n = opt_num(get("index"));
                    if n.is_finite() {
                        n.max(0.0).floor() as i64
                    } else {
                        i as i64
                    }
                };
                let changed = {
                    let n = opt_num(get("changedFiles"));
                    if n.is_finite() {
                        n.max(0.0).floor() as i64
                    } else {
                        0
                    }
                };
                json!({
                    "index": index,
                    "title": cap_utf16(&js_string(get("title")), 200),
                    "ok": get("ok").and_then(|x| x.as_bool()).unwrap_or(false),
                    "changedFiles": changed,
                })
            })
            .collect(),
        _ => vec![],
    };
    json!({ "workers": workers })
}

/// Validate + normalize a durable run record.
pub fn validate_run_record(raw: &Value) -> Result<Value, String> {
    let Some(obj) = raw.as_object() else {
        return Err("run record must be an object".into());
    };
    let task_id = obj
        .get("taskId")
        .map(|v| js_string(Some(v)))
        .unwrap_or_default();
    if !is_valid_id(&task_id) {
        return Err("run record requires a valid taskId".into());
    }
    let engine = match obj.get("engine") {
        None | Some(Value::Null) => "api".to_string(),
        Some(v) => js_string(Some(v)),
    };
    let engine = if engine.is_empty() {
        "api".to_string()
    } else {
        engine
    };
    if !ENGINES.contains(&engine.as_str()) {
        return Err(format!("unknown engine: {}", engine));
    }
    let status = match obj.get("status") {
        None | Some(Value::Null) => "queued".to_string(),
        Some(v) => js_string(Some(v)),
    };
    let status = if status.is_empty() {
        "queued".to_string()
    } else {
        status
    };
    if !RUN_STATUSES.contains(&status.as_str()) {
        return Err(format!("unknown run status: {}", status));
    }
    let id = match obj.get("id").map(|v| js_string(Some(v))) {
        Some(s) if is_valid_id(&s) => s,
        _ => new_id("run"),
    };
    let mode = match obj.get("mode") {
        None | Some(Value::Null) => "agent".to_string(),
        Some(v) => js_string(Some(v)),
    };
    let mode = if mode.is_empty() {
        "agent".to_string()
    } else {
        mode
    };
    let permission = match obj.get("permissionProfile") {
        None | Some(Value::Null) => "agent".to_string(),
        Some(v) => js_string(Some(v)),
    };
    let permission = if permission.is_empty() {
        "agent".to_string()
    } else {
        permission
    };
    let worker_index = {
        let n = opt_num(obj.get("workerIndex"));
        if n.is_finite() {
            json!(n.floor() as i64)
        } else {
            Value::Null
        }
    };
    let worktree = match obj.get("worktree") {
        Some(Value::Object(w)) => json!({
            "path": cap_utf16(&js_string(w.get("path")), 500),
            "branch": cap_utf16(&js_string(w.get("branch")), 200),
        }),
        _ => Value::Null,
    };
    let usage = match obj.get("usage") {
        Some(Value::Object(u)) => Value::Object(u.clone()),
        _ => Value::Null,
    };
    let isolated = match obj.get("isolated") {
        Some(Value::Bool(b)) => Value::Bool(*b),
        _ => Value::Null,
    };
    let permission_note = match obj.get("permissionNote") {
        None | Some(Value::Null) => Value::Null,
        Some(v) => Value::String(cap_utf16(&js_string(Some(v)), 500)),
    };
    Ok(json!({
        "id": id,
        "taskId": task_id,
        "parentRunId": valid_id_or_null(obj.get("parentRunId")),
        "sessionId": valid_id_or_null(obj.get("sessionId")),
        "cliSessionId": valid_id_or_null(obj.get("cliSessionId")),
        "engineRunId": valid_id_or_null(obj.get("engineRunId")),
        "failureReason": opt_str(obj.get("failureReason"), 1000),
        "engine": engine,
        "mode": cap_utf16(&mode, 40),
        "model": opt_str(obj.get("model"), 200),
        "permissionProfile": cap_utf16(&permission, 60),
        "status": status,
        "workerIndex": worker_index,
        "worktree": worktree,
        "contextSnapshotId": valid_id_or_null(obj.get("contextSnapshotId")),
        "usage": usage,
        "startedAt": opt_i64_or_null(obj.get("startedAt")),
        "finishedAt": opt_i64_or_null(obj.get("finishedAt")),
        "isolated": isolated,
        "permissionNote": permission_note,
        "children": validate_children(obj.get("children")),
        "review": validate_review(obj.get("review")),
    }))
}

/// DFS cycle detection over dependency edges; returns the cycle path.
pub fn find_cycle(tasks: &[Value]) -> Option<Vec<String>> {
    let by_id: std::collections::HashMap<String, &Value> = tasks
        .iter()
        .filter_map(|t| {
            t.get("id")
                .and_then(|i| i.as_str())
                .map(|s| (s.to_string(), t))
        })
        .collect();
    let mut state: std::collections::HashMap<String, u8> = std::collections::HashMap::new();
    let mut stack: Vec<String> = Vec::new();
    fn visit(
        id: &str,
        by_id: &std::collections::HashMap<String, &Value>,
        state: &mut std::collections::HashMap<String, u8>,
        stack: &mut Vec<String>,
    ) -> Option<Vec<String>> {
        state.insert(id.to_string(), 1);
        stack.push(id.to_string());
        let deps: Vec<String> = by_id
            .get(id)
            .and_then(|t| t.get("dependencies"))
            .and_then(|d| d.as_array())
            .map(|a| {
                a.iter()
                    .filter_map(|x| x.as_str().map(|s| s.to_string()))
                    .collect()
            })
            .unwrap_or_default();
        for dep in deps {
            if !by_id.contains_key(&dep) {
                continue;
            }
            let s = *state.get(&dep).unwrap_or(&0);
            if s == 1 {
                let start = stack.iter().position(|x| x == &dep).unwrap_or(0);
                let mut cyc: Vec<String> = stack[start..].to_vec();
                cyc.push(dep);
                return Some(cyc);
            }
            if s == 0 {
                if let Some(c) = visit(&dep, by_id, state, stack) {
                    return Some(c);
                }
            }
        }
        stack.pop();
        state.insert(id.to_string(), 2);
        None
    }
    for t in tasks {
        if let Some(id) = t.get("id").and_then(|i| i.as_str()) {
            if *state.get(id).unwrap_or(&0) == 0 {
                if let Some(c) = visit(id, &by_id, &mut state, &mut stack) {
                    return Some(c);
                }
            }
        }
    }
    None
}

/// Validate a whole plan: per-task schema, duplicate ids, missing/self deps,
/// and acyclicity. Returns normalized tasks in input order.
pub fn validate_plan(raw_tasks: &Value, project_id: Option<&str>) -> Result<Vec<Value>, String> {
    let Some(arr) = raw_tasks.as_array() else {
        return Err("plan must be an array of tasks".into());
    };
    if arr.len() > LIMIT_TASKS_PER_PLAN {
        return Err(format!("plan exceeds {} tasks", LIMIT_TASKS_PER_PLAN));
    }
    let mut tasks: Vec<Value> = Vec::new();
    for t in arr {
        tasks.push(validate_task(t, project_id)?);
    }
    let mut ids: std::collections::HashSet<String> = std::collections::HashSet::new();
    for t in &tasks {
        let id = t
            .get("id")
            .and_then(|i| i.as_str())
            .unwrap_or("")
            .to_string();
        if !ids.insert(id.clone()) {
            return Err(format!("duplicate task id: {}", id));
        }
    }
    for t in &tasks {
        let id = t.get("id").and_then(|i| i.as_str()).unwrap_or("");
        if let Some(deps) = t.get("dependencies").and_then(|d| d.as_array()) {
            for d in deps {
                let ds = d.as_str().unwrap_or("");
                if ds == id {
                    return Err(format!("task {} depends on itself", id));
                }
                if !ids.contains(ds) {
                    return Err(format!("task {} depends on unknown task {}", id, ds));
                }
            }
        }
    }
    if let Some(cycle) = find_cycle(&tasks) {
        return Err(format!(
            "plan has a dependency cycle: {}",
            cycle.join(" -> ")
        ));
    }
    Ok(tasks)
}

/// Tasks whose dependencies have all completed, deterministic order
/// (priority desc, createdAt asc, id asc).
pub fn ready_tasks(tasks: &[Value]) -> Vec<String> {
    let by_id: std::collections::HashMap<&str, &Value> = tasks
        .iter()
        .filter_map(|t| t.get("id").and_then(|i| i.as_str()).map(|s| (s, t)))
        .collect();
    let mut out: Vec<&Value> = tasks
        .iter()
        .filter(|t| {
            let status = t.get("status").and_then(|s| s.as_str()).unwrap_or("");
            !matches!(status, "done" | "cancelled" | "running")
        })
        .filter(|t| {
            t.get("dependencies")
                .and_then(|d| d.as_array())
                .map(|deps| {
                    deps.iter().all(|d| {
                        d.as_str()
                            .and_then(|ds| by_id.get(ds))
                            .and_then(|dep| dep.get("status"))
                            .and_then(|s| s.as_str())
                            == Some("done")
                    })
                })
                .unwrap_or(true)
        })
        .collect();
    out.sort_by(|a, b| {
        let pa = a.get("priority").and_then(|p| p.as_f64()).unwrap_or(0.0);
        let pb = b.get("priority").and_then(|p| p.as_f64()).unwrap_or(0.0);
        let ca = a.get("createdAt").and_then(|p| p.as_i64()).unwrap_or(0);
        let cb = b.get("createdAt").and_then(|p| p.as_i64()).unwrap_or(0);
        let ia = a.get("id").and_then(|p| p.as_str()).unwrap_or("");
        let ib = b.get("id").and_then(|p| p.as_str()).unwrap_or("");
        pb.partial_cmp(&pa)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then(ca.cmp(&cb))
            .then(ia.cmp(ib))
    });
    out.into_iter()
        .filter_map(|t| t.get("id").and_then(|i| i.as_str()).map(|s| s.to_string()))
        .collect()
}

/// Tasks blocked because a dependency failed or was cancelled.
pub fn blocked_tasks(tasks: &[Value]) -> Vec<String> {
    let by_id: std::collections::HashMap<&str, &Value> = tasks
        .iter()
        .filter_map(|t| t.get("id").and_then(|i| i.as_str()).map(|s| (s, t)))
        .collect();
    tasks
        .iter()
        .filter(|t| {
            t.get("dependencies")
                .and_then(|d| d.as_array())
                .map(|deps| {
                    deps.iter().any(|d| {
                        d.as_str().and_then(|ds| by_id.get(ds)).map(|dep| {
                            matches!(
                                dep.get("status").and_then(|s| s.as_str()),
                                Some("failed") | Some("cancelled")
                            )
                        }) == Some(true)
                    })
                })
                .unwrap_or(false)
        })
        .filter_map(|t| t.get("id").and_then(|i| i.as_str()).map(|s| s.to_string()))
        .collect()
}

/// Stamp a correlation envelope on a cockpit event (drops unknown fields only
/// via callers keeping their payload; stamps bounded ids/source/ts/eventId).
pub fn correlate(
    evt: &Value,
    task_id: Option<&str>,
    run_id: Option<&str>,
    session_id: Option<&str>,
    parent_run_id: Option<&str>,
    worker_id: Option<&str>,
    source: Option<&str>,
) -> Result<Value, String> {
    let Some(obj) = evt.as_object() else {
        return Err("event must be an object".into());
    };
    let mut out = obj.clone();
    if let Some(t) = task_id {
        if is_valid_id(t) {
            out.insert("taskId".into(), json!(t));
        }
    }
    if let Some(r) = run_id {
        if is_valid_id(r) {
            out.insert("runId".into(), json!(r));
        }
    }
    if let Some(s) = session_id {
        if is_valid_id(s) {
            out.insert("sessionId".into(), json!(s));
        }
    }
    if let Some(p) = parent_run_id {
        if is_valid_id(p) {
            out.insert("parentRunId".into(), json!(p));
        }
    }
    if let Some(w) = worker_id {
        if is_valid_id(w) {
            out.insert("workerId".into(), json!(w));
        }
    }
    let src = match source {
        Some(s) if ["api", "cli", "scheduler", "user"].contains(&s) => s,
        _ => "scheduler",
    };
    out.insert("source".into(), json!(src));
    let ts = opt_num(out.get("ts"));
    if !ts.is_finite() {
        out.insert("ts".into(), json!(now_ms()));
    }
    let has_id = out
        .get("eventId")
        .and_then(|v| v.as_str())
        .map(is_valid_id)
        .unwrap_or(false);
    if !has_id {
        out.insert("eventId".into(), json!(new_id("evt")));
    }
    Ok(Value::Object(out))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn task_validation_caps_and_rejects() {
        let t = validate_task(&json!({ "id": "t1", "goal": "do a thing" }), None).unwrap();
        assert_eq!(t["id"], json!("t1"));
        assert_eq!(t["status"], json!("draft"));
        assert!(validate_task(&json!({ "goal": "" }), None).is_err());
        assert!(validate_task(&json!({ "goal": "g", "status": "weird" }), None).is_err());
    }

    #[test]
    fn plan_cycle_is_actionable() {
        let err = validate_plan(&json!([{ "id": "a", "goal": "g", "dependencies": ["b"] }, { "id": "b", "goal": "g", "dependencies": ["a"] }]), None).unwrap_err();
        assert!(err.contains("cycle"), "{}", err);
    }

    #[test]
    fn ready_and_blocked() {
        let tasks = json!([
            { "id": "a", "status": "ready", "dependencies": [], "priority": 0, "createdAt": 1 },
            { "id": "b", "status": "ready", "dependencies": ["a"], "priority": 0, "createdAt": 1 },
            { "id": "c", "status": "done", "dependencies": [], "priority": 0, "createdAt": 1 },
            { "id": "d", "status": "failed", "dependencies": [], "priority": 0, "createdAt": 1 }
        ]);
        let arr = tasks.as_array().unwrap();
        assert_eq!(
            ready_tasks(arr),
            vec!["a", "d"],
            "failed tasks are still ready by the original filter"
        );
        assert_eq!(blocked_tasks(arr), Vec::<String>::new());
    }
}
