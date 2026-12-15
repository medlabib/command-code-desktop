//! Serial-first scheduler core (Cockpit Phase B): dry-run ordering, next
//! dispatch decision, dependency-gated queueing with idempotent attempts,
//! optional cascade cancellation, fresh-key retry, blocked-dependent
//! propagation. Execution itself lives in the GUI/agent controller.

use crate::jsutil::{base36, now_ms, rand_hex};
use crate::task_store::TaskStore;
use crate::tasks::{blocked_tasks, ready_tasks};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};

pub fn clamp_concurrency(v: i64) -> i64 {
    if v < 1 {
        1
    } else {
        v.min(8)
    }
}

/// Dry-run view of a plan: ready now, blocked with reason, dependency-first
/// topological order.
pub fn dry_run(tasks: &[Value]) -> Value {
    let ready = ready_tasks(tasks);
    let blocked: Vec<Value> = blocked_tasks(tasks)
        .into_iter()
        .map(|id| json!({ "id": id, "reason": "dependency failed or cancelled" }))
        .collect();
    let by_id: HashMap<&str, &Value> = tasks
        .iter()
        .filter_map(|t| t.get("id").and_then(|i| i.as_str()).map(|s| (s, t)))
        .collect();
    let mut order: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    fn visit(
        id: &str,
        by_id: &HashMap<&str, &Value>,
        seen: &mut HashSet<String>,
        order: &mut Vec<String>,
    ) {
        if !seen.insert(id.to_string()) {
            return;
        }
        if let Some(t) = by_id.get(id) {
            if let Some(deps) = t.get("dependencies").and_then(|d| d.as_array()) {
                for d in deps {
                    if let Some(ds) = d.as_str() {
                        if by_id.contains_key(ds) {
                            visit(ds, by_id, seen, order);
                        }
                    }
                }
            }
        }
        order.push(id.to_string());
    }
    for t in tasks {
        if let Some(id) = t.get("id").and_then(|i| i.as_str()) {
            visit(id, &by_id, &mut seen, &mut order);
        }
    }
    json!({
        "ready": ready,
        "blocked": blocked,
        "order": order,
        "total": tasks.len(),
    })
}

/// One dispatch decision without mutating anything.
pub fn plan_next(tasks: &[Value], active_runs: usize, concurrency: i64) -> Value {
    let ready = ready_tasks(tasks);
    if ready.is_empty() {
        return json!({ "action": "none" });
    }
    let cap = clamp_concurrency(concurrency) as usize;
    if active_runs >= cap {
        return json!({ "action": "wait", "reason": format!("concurrency ceiling reached ({})", cap), "ready": ready });
    }
    let task = tasks
        .iter()
        .find(|t| t.get("id").and_then(|i| i.as_str()) == Some(ready[0].as_str()))
        .cloned()
        .unwrap_or(Value::Null);
    json!({ "action": "dispatch", "task": task })
}

/// Move queued/ready tasks whose dependency failed or was cancelled to
/// `blocked` (visible, retryable — never silently skipped or run).
pub fn block_failed_dependents(store: &mut TaskStore) -> Vec<String> {
    let blocked: HashSet<String> = blocked_tasks(&store.tasks).into_iter().collect();
    let mut changed = Vec::new();
    let now = now_ms();
    for t in store.tasks.iter_mut() {
        let id = t
            .get("id")
            .and_then(|i| i.as_str())
            .unwrap_or("")
            .to_string();
        let status = t.get("status").and_then(|s| s.as_str()).unwrap_or("");
        if blocked.contains(&id)
            && !matches!(
                status,
                "done" | "cancelled" | "failed" | "running" | "blocked"
            )
        {
            t["status"] = json!("blocked");
            t["updatedAt"] = json!(now);
            changed.push(id);
        }
    }
    if !changed.is_empty() {
        store.save();
    }
    changed
}

/// Queue a task for execution (creates a durable run under an idempotency
/// key); does not execute anything.
pub fn queue_task(
    store: &mut TaskStore,
    task_id: &str,
    idempotency_key: Option<&str>,
    engine: &str,
    mode: &str,
    model: Option<&str>,
    permission_profile: &str,
) -> Result<(Value, bool), String> {
    let Some(task) = store.get_task(task_id) else {
        return Err(format!("task not found: {}", task_id));
    };
    let revision = task
        .get("planRevision")
        .and_then(|v| v.as_i64())
        .unwrap_or(1);
    let key = match idempotency_key {
        Some(k) if !k.is_empty() => k.to_string(),
        _ => format!("attempt:{}:{}", task_id, revision),
    };
    if let Some(existing) = store
        .list_runs()
        .into_iter()
        .find(|r| r.get("idempotencyKey").and_then(|v| v.as_str()) == Some(key.as_str()))
    {
        return Ok((existing, false));
    }
    let status = task.get("status").and_then(|s| s.as_str()).unwrap_or("");
    if status == "done" {
        return Err(format!("task already done: {}", task_id));
    }
    if status == "running" {
        return Err(format!("task already running: {}", task_id));
    }
    if blocked_tasks(&store.list_tasks())
        .iter()
        .any(|x| x == task_id)
    {
        store.set_task_status(task_id, "blocked");
        return Err(format!(
            "task {} is blocked by a failed/cancelled dependency",
            task_id
        ));
    }
    let mut raw = json!({
        "taskId": task_id,
        "engine": engine,
        "mode": mode,
        "permissionProfile": permission_profile,
        "status": "queued",
    });
    if let Some(m) = model {
        raw["model"] = json!(m);
    }
    let (run, created) = store.create_run(&raw, Some(&key))?;
    if created {
        store.set_task_status(task_id, "queued");
    }
    Ok((run, created))
}

/// Cancel a task and optionally all tasks that depend on it (transitively).
pub fn cancel_task(store: &mut TaskStore, task_id: &str, cascade: bool) -> Value {
    if store.get_task(task_id).is_none() {
        return json!({ "cancelled": [], "missing": true });
    }
    let mut doomed: HashSet<String> = HashSet::new();
    doomed.insert(task_id.to_string());
    if cascade {
        let mut grew = true;
        while grew {
            grew = false;
            for t in store.list_tasks() {
                let id = t
                    .get("id")
                    .and_then(|i| i.as_str())
                    .unwrap_or("")
                    .to_string();
                if doomed.contains(&id) {
                    continue;
                }
                let depends = t
                    .get("dependencies")
                    .and_then(|d| d.as_array())
                    .map(|deps| {
                        deps.iter()
                            .any(|d| d.as_str().map(|s| doomed.contains(s)).unwrap_or(false))
                    })
                    .unwrap_or(false);
                if depends {
                    doomed.insert(id);
                    grew = true;
                }
            }
        }
    }
    let mut cancelled = Vec::new();
    // preserve task-list order for determinism
    let ids: Vec<String> = store
        .list_tasks()
        .iter()
        .filter_map(|t| t.get("id").and_then(|i| i.as_str()).map(|s| s.to_string()))
        .collect();
    for t in store.tasks.iter_mut() {
        if !doomed.contains(t.get("id").and_then(|i| i.as_str()).unwrap_or("")) {
            continue;
        }
        if t.get("status").and_then(|s| s.as_str()) == Some("done") {
            continue;
        }
        t["status"] = json!("cancelled");
        t["updatedAt"] = json!(now_ms());
    }
    for id in ids {
        if !doomed.contains(&id) {
            continue;
        }
        for r in store.runs_for_task(&id) {
            let st = r.get("status").and_then(|s| s.as_str()).unwrap_or("");
            if !matches!(st, "done" | "failed" | "cancelled") {
                if let Some(rid) = r.get("id").and_then(|i| i.as_str()) {
                    store.set_run_status(rid, "cancelled", &json!({}));
                }
            }
        }
        cancelled.push(id);
    }
    store.save();
    json!({ "cancelled": cancelled })
}

/// Retry a failed/blocked/cancelled task under a fresh attempt key.
pub fn retry_task(
    store: &mut TaskStore,
    task_id: &str,
    engine: &str,
    mode: &str,
    model: Option<&str>,
    permission_profile: &str,
) -> Result<(Value, bool), String> {
    let Some(task) = store.get_task(task_id) else {
        return Err(format!("task not found: {}", task_id));
    };
    let status = task.get("status").and_then(|s| s.as_str()).unwrap_or("");
    if !matches!(status, "failed" | "blocked" | "cancelled") {
        return Err(format!(
            "only failed/blocked/cancelled tasks can be retried (current: {})",
            status
        ));
    }
    let key = format!(
        "attempt:{}:{}:{}",
        task_id,
        base36(now_ms() as u64),
        rand_hex(2)
    );
    let mut raw = json!({
        "taskId": task_id,
        "engine": engine,
        "mode": mode,
        "permissionProfile": permission_profile,
        "status": "queued",
    });
    if let Some(m) = model {
        raw["model"] = json!(m);
    }
    store.set_task_status(task_id, "queued");
    let (run, created) = store.create_run(&raw, Some(&key))?;
    Ok((run, created))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::task_store::TaskStore;

    fn tmp() -> (String, std::path::PathBuf) {
        let dir = crate::jsutil::test_dir("ccd-sched");
        std::fs::create_dir_all(&dir).unwrap();
        (dir.display().to_string(), dir)
    }

    #[test]
    fn queue_idempotent_and_dependency_gated() {
        let (root, dir) = tmp();
        let mut s = TaskStore::load(&root);
        s.create_plan(&json!([
            { "id": "q1", "goal": "parent" },
            { "id": "q2", "goal": "child", "dependencies": ["q1"] }
        ]))
        .unwrap();
        let (first, created) = queue_task(
            &mut s,
            "q1",
            Some("same-attempt"),
            "api",
            "agent",
            None,
            "agent",
        )
        .unwrap();
        assert!(created);
        let (second, created2) = queue_task(
            &mut s,
            "q1",
            Some("same-attempt"),
            "api",
            "agent",
            None,
            "agent",
        )
        .unwrap();
        assert!(!created2);
        assert_eq!(first["id"], second["id"]);
        s.set_task_status("q1", "failed");
        let err = queue_task(
            &mut s,
            "q2",
            Some("child-attempt"),
            "api",
            "agent",
            None,
            "agent",
        )
        .unwrap_err();
        assert!(
            err.contains("blocked by a failed/cancelled dependency"),
            "{}",
            err
        );
        assert_eq!(s.get_task("q2").unwrap()["status"], json!("blocked"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn cancel_cascades_only_when_asked_and_retry_gets_new_key() {
        let (root, dir) = tmp();
        let mut s = TaskStore::load(&root);
        s.create_plan(&json!([
            { "id": "c1", "goal": "root" },
            { "id": "c2", "goal": "child", "dependencies": ["c1"] },
            { "id": "c3", "goal": "sibling" }
        ]))
        .unwrap();
        queue_task(&mut s, "c1", Some("c1-run"), "api", "agent", None, "agent").unwrap();
        let one = cancel_task(&mut s, "c1", false);
        assert_eq!(one["cancelled"], json!(["c1"]));
        assert_ne!(s.get_task("c2").unwrap()["status"], json!("cancelled"));
        let (retried, created) = retry_task(&mut s, "c1", "api", "agent", None, "agent").unwrap();
        assert!(created);
        assert_ne!(retried["idempotencyKey"], json!("c1-run"));
        let cascaded = cancel_task(&mut s, "c1", true);
        let list = cascaded["cancelled"].as_array().unwrap();
        assert!(list.contains(&json!("c1")) && list.contains(&json!("c2")));
        assert_ne!(s.get_task("c3").unwrap()["status"], json!("cancelled"));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
