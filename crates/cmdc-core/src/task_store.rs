//! Durable task/run store (Cockpit Phases B–C): atomic `tasks.json`, orphan
//! recovery on load, idempotent run creation, child/review updates and the
//! usage budget threshold with pause confirmation.

use crate::jsutil::{cap_str, is_valid_id, js_num, js_string, now_ms, opt_num};
use crate::store::{atomic_write, cmd_ui_dir, read_capped};
use crate::tasks::{
    validate_plan, validate_run_record, validate_task, RUN_STATUSES, TASK_STATUSES,
};
use serde_json::{json, Map, Value};
use std::path::Path;

pub const STORE_VERSION: u32 = 1;
pub const MAX_TASKS: usize = 512;
pub const MAX_RUNS: usize = 512;
const READ_CAP: u64 = 8 * 1024 * 1024;

pub struct TaskStore {
    pub root: Option<String>,
    pub tasks: Vec<Value>,
    pub runs: Vec<Value>,
    pub budget_threshold: i64,
    pub budget_confirmed: bool,
    pub last_error: Option<String>,
}

impl Default for TaskStore {
    fn default() -> Self {
        TaskStore {
            root: None,
            tasks: vec![],
            runs: vec![],
            budget_threshold: 0,
            budget_confirmed: true,
            last_error: None,
        }
    }
}

pub fn store_path(root: &str) -> std::path::PathBuf {
    cmd_ui_dir(root).join("tasks.json")
}

/// Stable per-workspace project id: basename slug (validated charset).
pub fn project_id_for(root: &str) -> String {
    let base: String = Path::new(root)
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_default()
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | ':' | '-') {
                c
            } else {
                '-'
            }
        })
        .take(64)
        .collect();
    if base.is_empty() {
        "default".into()
    } else {
        base
    }
}

fn merged(a: &Value, b: &Value) -> Value {
    let mut out = a.as_object().cloned().unwrap_or_default();
    if let Some(bo) = b.as_object() {
        for (k, v) in bo {
            out.insert(k.clone(), v.clone());
        }
    }
    Value::Object(out)
}

impl TaskStore {
    pub fn load(root: &str) -> TaskStore {
        let mut s = TaskStore {
            root: Some(root.to_string()),
            ..Default::default()
        };
        let Some(raw) = read_capped(&store_path(root), READ_CAP) else {
            return s;
        };
        let parsed: Value = match serde_json::from_str(&raw) {
            Ok(v) => v,
            Err(e) => {
                s.last_error = Some(e.to_string());
                return s;
            }
        };
        for t0 in parsed
            .get("tasks")
            .and_then(|t| t.as_array())
            .cloned()
            .unwrap_or_default()
        {
            let stored_updated = t0.get("updatedAt").cloned();
            if let Ok(mut t) = validate_task(&t0, Some(&project_id_for(root))) {
                if let Some(u) = stored_updated {
                    if u.is_number() {
                        t["updatedAt"] = u;
                    }
                }
                s.tasks.push(t);
            }
        }
        for r0 in parsed
            .get("runs")
            .and_then(|r| r.as_array())
            .cloned()
            .unwrap_or_default()
        {
            if let Ok(r) = validate_run_record(&r0) {
                s.runs.push(r);
            }
        }
        if let Some(b) = parsed.get("budget") {
            s.budget_threshold = b
                .get("thresholdTokens")
                .and_then(|v| v.as_i64())
                .unwrap_or(0)
                .max(0);
            s.budget_confirmed = b.get("confirmed").and_then(|v| v.as_bool()).unwrap_or(true);
        }
        // Referential sanity: drop runs whose task vanished.
        let ids: Vec<String> = s
            .tasks
            .iter()
            .filter_map(|t| t.get("id").and_then(|i| i.as_str()).map(|x| x.to_string()))
            .collect();
        s.runs.retain(|r| {
            r.get("taskId")
                .and_then(|x| x.as_str())
                .map(|id| ids.iter().any(|x| x == id))
                .unwrap_or(false)
        });
        // Orphan recovery: interrupted work never resurrects as live.
        let mut changed = false;
        let now = now_ms();
        for t in s.tasks.iter_mut() {
            let st = t.get("status").and_then(|x| x.as_str()).unwrap_or("");
            if st == "running" || st == "queued" {
                t["status"] = json!("blocked");
                t["updatedAt"] = json!(now);
                changed = true;
            }
        }
        for r in s.runs.iter_mut() {
            let st = r.get("status").and_then(|x| x.as_str()).unwrap_or("");
            if matches!(
                st,
                "queued" | "starting" | "running" | "waiting-approval" | "verifying"
            ) {
                r["status"] = json!("failed");
                r["interrupted"] = json!(true);
                if r.get("failureReason").map(|v| v.is_null()).unwrap_or(true)
                    || r.get("failureReason").and_then(|v| v.as_str()) == Some("")
                {
                    r["failureReason"] = json!("interrupted");
                }
                if r.get("finishedAt").map(|v| v.is_null()).unwrap_or(true) {
                    r["finishedAt"] = json!(now);
                }
                changed = true;
            }
        }
        if changed {
            s.save();
        }
        s
    }

    pub fn save(&self) {
        let Some(root) = &self.root else { return };
        let mut tasks = self.tasks.clone();
        if tasks.len() > MAX_TASKS {
            let drop = tasks.len() - MAX_TASKS;
            tasks.drain(0..drop);
        }
        let mut runs = self.runs.clone();
        if runs.len() > MAX_RUNS {
            let drop = runs.len() - MAX_RUNS;
            runs.drain(0..drop);
        }
        let data = json!({
            "version": STORE_VERSION,
            "savedAt": now_ms(),
            "tasks": tasks,
            "runs": runs,
            "budget": { "thresholdTokens": self.budget_threshold, "confirmed": self.budget_confirmed },
        });
        if let Ok(text) = serde_json::to_string_pretty(&data) {
            let _ = atomic_write(&store_path(root), &text);
        }
    }

    pub fn create_task(&mut self, raw: &Value) -> Result<Value, String> {
        let root = self.root.clone().unwrap_or_default();
        let t = validate_task(raw, Some(&project_id_for(&root)))?;
        self.tasks.push(t.clone());
        self.save();
        Ok(t)
    }

    pub fn create_plan(&mut self, raw_tasks: &Value) -> Result<Vec<Value>, String> {
        let root = self.root.clone().unwrap_or_default();
        let plan = validate_plan(raw_tasks, Some(&project_id_for(&root)))?;
        self.tasks.extend(plan.iter().cloned());
        self.save();
        Ok(plan)
    }

    pub fn get_task(&self, id: &str) -> Option<Value> {
        self.tasks
            .iter()
            .find(|t| t.get("id").and_then(|v| v.as_str()) == Some(id))
            .cloned()
    }

    pub fn list_tasks(&self) -> Vec<Value> {
        let mut out = self.tasks.clone();
        out.sort_by(|a, b| {
            let pa = a.get("priority").and_then(|v| v.as_f64()).unwrap_or(0.0);
            let pb = b.get("priority").and_then(|v| v.as_f64()).unwrap_or(0.0);
            let ca = a.get("createdAt").and_then(|v| v.as_i64()).unwrap_or(0);
            let cb = b.get("createdAt").and_then(|v| v.as_i64()).unwrap_or(0);
            let ia = a.get("id").and_then(|v| v.as_str()).unwrap_or("");
            let ib = b.get("id").and_then(|v| v.as_str()).unwrap_or("");
            pb.partial_cmp(&pa)
                .unwrap_or(std::cmp::Ordering::Equal)
                .then(ca.cmp(&cb))
                .then(ia.cmp(ib))
        });
        out
    }

    pub fn update_task(&mut self, id: &str, patch: &Value) -> Result<Value, String> {
        let Some(cur) = self.get_task(id) else {
            return Err(format!("task not found: {}", id));
        };
        let raw = merged(&cur, patch);
        let mut updated = validate_task(&raw, None)?;
        updated["id"] = json!(id);
        updated["createdAt"] = cur.get("createdAt").cloned().unwrap_or(json!(now_ms()));
        updated["updatedAt"] = json!(now_ms());
        // full-plan referential integrity against the live store
        let all: Vec<Value> = self
            .tasks
            .iter()
            .map(|t| {
                if t.get("id").and_then(|v| v.as_str()) == Some(id) {
                    updated.clone()
                } else {
                    t.clone()
                }
            })
            .collect();
        validate_plan(&Value::Array(all), None)?;
        if let Some(slot) = self
            .tasks
            .iter_mut()
            .find(|t| t.get("id").and_then(|v| v.as_str()) == Some(id))
        {
            *slot = updated.clone();
        }
        self.save();
        Ok(updated)
    }

    pub fn remove_task(&mut self, id: &str) -> bool {
        let before = self.tasks.len();
        self.tasks
            .retain(|t| t.get("id").and_then(|v| v.as_str()) != Some(id));
        if self.tasks.len() == before {
            return false;
        }
        self.runs
            .retain(|r| r.get("taskId").and_then(|v| v.as_str()) != Some(id));
        self.save();
        true
    }

    /* ---- runs ---- */
    pub fn create_run(
        &mut self,
        raw: &Value,
        idempotency_key: Option<&str>,
    ) -> Result<(Value, bool), String> {
        let key = idempotency_key.map(|k| cap_str(k, 200));
        if let Some(k) = &key {
            if let Some(existing) = self
                .runs
                .iter()
                .find(|r| r.get("idempotencyKey").and_then(|v| v.as_str()) == Some(k.as_str()))
            {
                return Ok((existing.clone(), false));
            }
        }
        let task_id = raw.get("taskId").and_then(|v| v.as_str()).unwrap_or("");
        if self.get_task(task_id).is_none() {
            return Err(format!(
                "run references unknown task: {}",
                cap_str(task_id, 60)
            ));
        }
        let mut r = validate_run_record(raw)?;
        if let Some(k) = &key {
            r["idempotencyKey"] = json!(k);
        }
        if r.get("startedAt").map(|v| v.is_null()).unwrap_or(true) {
            r["startedAt"] = json!(now_ms());
        }
        let run_id = r["id"].as_str().unwrap_or("").to_string();
        self.runs.push(r.clone());
        if let Some(t) = self
            .tasks
            .iter_mut()
            .find(|t| t.get("id").and_then(|v| v.as_str()) == Some(task_id))
        {
            t["assignedRunId"] = json!(run_id);
            t["updatedAt"] = json!(now_ms());
        }
        self.save();
        Ok((r, true))
    }

    pub fn get_run(&self, id: &str) -> Option<Value> {
        self.runs
            .iter()
            .find(|r| r.get("id").and_then(|v| v.as_str()) == Some(id))
            .cloned()
    }
    pub fn list_runs(&self) -> Vec<Value> {
        self.runs.clone()
    }
    pub fn runs_for_task(&self, task_id: &str) -> Vec<Value> {
        self.runs
            .iter()
            .filter(|r| r.get("taskId").and_then(|v| v.as_str()) == Some(task_id))
            .cloned()
            .collect()
    }

    /// Update a run's status and attached fields (usage, session, children,
    /// isolation, review, failure reason). Terminal states stamp finishedAt.
    pub fn set_run_status(&mut self, run_id: &str, status: &str, extra: &Value) -> Option<Value> {
        if !RUN_STATUSES.contains(&status) {
            return None;
        }
        let idx = self
            .runs
            .iter()
            .position(|r| r.get("id").and_then(|v| v.as_str()) == Some(run_id))?;
        let now = now_ms();
        {
            let r = &mut self.runs[idx];
            r["status"] = json!(status);
            if status == "running" && r.get("startedAt").map(|v| v.is_null()).unwrap_or(true) {
                r["startedAt"] = json!(now);
            }
            if matches!(status, "done" | "failed" | "cancelled")
                && r.get("finishedAt").map(|v| v.is_null()).unwrap_or(true)
            {
                r["finishedAt"] = json!(now);
            }
            if let Some(extra_o) = extra.as_object() {
                if let Some(u) = extra_o.get("usage") {
                    if u.is_object() {
                        r["usage"] = u.clone();
                    }
                }
                for (k, field) in [
                    ("sessionId", "sessionId"),
                    ("cliSessionId", "cliSessionId"),
                    ("engineRunId", "engineRunId"),
                ] {
                    if let Some(v) = extra_o.get(k).and_then(|x| x.as_str()) {
                        if is_valid_id(v) {
                            r[field] = json!(v);
                        }
                    }
                }
                if let Some(fr) = extra_o.get("failureReason") {
                    if !fr.is_null() {
                        r["failureReason"] = json!(cap_str(&js_string(Some(fr)), 1000));
                    }
                }
                if let Some(children) = extra_o.get("children") {
                    if children.is_array() {
                        if let Ok(v) =
                            validate_run_record(&merged(r, &json!({ "children": children })))
                        {
                            r["children"] = v["children"].clone();
                        }
                    }
                }
                if let Some(iso) = extra_o.get("isolated").and_then(|v| v.as_bool()) {
                    r["isolated"] = json!(iso);
                }
                if let Some(pn) = extra_o.get("permissionNote").and_then(|v| v.as_str()) {
                    r["permissionNote"] = json!(cap_str(pn, 500));
                }
                if let Some(rev) = extra_o.get("review") {
                    if rev.is_object() {
                        if let Ok(v) = validate_run_record(&merged(r, &json!({ "review": rev }))) {
                            r["review"] = v["review"].clone();
                        }
                    }
                }
            }
        }
        self.save();
        Some(self.runs[idx].clone())
    }

    /// Partial update of non-status run fields; normalized via the schema.
    pub fn update_run(&mut self, run_id: &str, patch: &Value) -> Option<Value> {
        let idx = self
            .runs
            .iter()
            .position(|r| r.get("id").and_then(|v| v.as_str()) == Some(run_id))?;
        let r = self.runs[idx].clone();
        let raw = merged(&r, patch);
        let Ok(next) = validate_run_record(&raw) else {
            return None;
        };
        {
            let r = &mut self.runs[idx];
            for k in [
                "children",
                "review",
                "isolated",
                "permissionNote",
                "worktree",
                "workerIndex",
            ] {
                if let Some(v) = next.get(k) {
                    r[k] = v.clone();
                }
            }
            if let Some(fr) = patch.get("failureReason") {
                if !fr.is_null() {
                    r["failureReason"] = json!(cap_str(&js_string(Some(fr)), 1000));
                }
            }
        }
        self.save();
        Some(self.runs[idx].clone())
    }

    pub fn set_task_status(&mut self, task_id: &str, status: &str) -> Option<Value> {
        if !TASK_STATUSES.contains(&status) {
            return None;
        }
        let t = self
            .tasks
            .iter_mut()
            .find(|t| t.get("id").and_then(|v| v.as_str()) == Some(task_id))?;
        t["status"] = json!(status);
        t["updatedAt"] = json!(now_ms());
        let out = t.clone();
        self.save();
        Some(out)
    }

    /* ---- usage budget ---- */
    pub fn get_budget(&self) -> (i64, bool) {
        (self.budget_threshold, self.budget_confirmed)
    }
    pub fn set_budget(&mut self, threshold_tokens: f64) -> (i64, bool) {
        let n = threshold_tokens;
        let threshold = if n.is_finite() && n > 0.0 {
            (n.min(1e12)) as i64
        } else {
            0
        };
        self.budget_threshold = threshold;
        self.budget_confirmed = threshold <= 0;
        self.save();
        (self.budget_threshold, self.budget_confirmed)
    }
    pub fn confirm_budget(&mut self) -> (i64, bool) {
        self.budget_confirmed = true;
        self.save();
        (self.budget_threshold, self.budget_confirmed)
    }

    pub fn export_for_root(&self) -> Value {
        json!({ "version": STORE_VERSION, "tasks": self.list_tasks(), "runs": self.list_runs(), "budget": { "thresholdTokens": self.budget_threshold, "confirmed": self.budget_confirmed } })
    }

    /// Wipe tasks/runs/budget file. Returns (tasks, runs).
    pub fn clear_for_root(root: &str) -> (usize, usize) {
        let s = TaskStore::load(root);
        let n = (s.tasks.len(), s.runs.len());
        let _ = std::fs::remove_file(store_path(root));
        n
    }
}

#[allow(dead_code)]
fn _unused() -> f64 {
    js_num(None) + opt_num(None).max(0.0)
}

#[allow(dead_code)]
fn _unused_map() -> Map<String, Value> {
    Map::new()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn persist_reload_and_orphan_recovery() {
        let dir = crate::jsutil::test_dir("ccd-ts");
        std::fs::create_dir_all(&dir).unwrap();
        let root = dir.display().to_string();
        let mut s = TaskStore::load(&root);
        s.create_plan(&json!([{ "id": "a", "goal": "first", "priority": 1 }, { "id": "b", "goal": "second", "dependencies": ["a"] }])).unwrap();
        let (run, created) = s
            .create_run(
                &json!({ "taskId": "a", "engine": "api", "mode": "agent", "status": "queued" }),
                Some("k1"),
            )
            .unwrap();
        assert!(created);
        let (same, created2) = s
            .create_run(
                &json!({ "taskId": "a", "engine": "api", "mode": "agent", "status": "queued" }),
                Some("k1"),
            )
            .unwrap();
        assert!(!created2);
        assert_eq!(run["id"], same["id"]);
        s.set_task_status("a", "running");
        s.set_run_status(run["id"].as_str().unwrap(), "running", &json!({}));
        s.set_run_status(
            run["id"].as_str().unwrap(),
            "done",
            &json!({ "usage": { "totalTokens": 5 } }),
        );
        let reloaded = TaskStore::load(&root);
        assert_eq!(reloaded.list_tasks().len(), 2);
        let r = reloaded.get_run(run["id"].as_str().unwrap()).unwrap();
        assert_eq!(r["status"], json!("done"));
        assert_eq!(reloaded.get_budget(), (0, true));
        let (th, conf) = {
            let mut x = reloaded;
            x.set_budget(50.0)
        };
        assert_eq!((th, conf), (50, false));
        let _ = TaskStore::clear_for_root(&root);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn budget_and_children_update() {
        let dir = crate::jsutil::test_dir("ccd-ts");
        std::fs::create_dir_all(&dir).unwrap();
        let root = dir.display().to_string();
        let mut s = TaskStore::load(&root);
        s.create_task(&json!({ "id": "t1", "goal": "g" })).unwrap();
        let (run, _) = s
            .create_run(
                &json!({ "taskId": "t1", "engine": "api", "status": "queued" }),
                Some("kk"),
            )
            .unwrap();
        let rid = run["id"].as_str().unwrap();
        let updated = s.update_run(rid, &json!({ "children": [{ "index": 0, "kind": "worker", "title": "W", "status": "done", "changedFiles": 2, "usageTokens": 40 }], "isolated": false })).unwrap();
        assert_eq!(updated["children"][0]["usageTokens"], json!(40));
        assert_eq!(updated["isolated"], json!(false));
        s.set_budget(100.0);
        assert_eq!(s.get_budget(), (100, false));
        assert_eq!(s.confirm_budget(), (100, true));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
