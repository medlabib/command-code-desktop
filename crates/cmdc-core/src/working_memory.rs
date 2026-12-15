//! Bounded fast per-run working memory (Cockpit Phase E): facts/decisions/
//! files/next-steps with explicit invalidation, minimized handoff packages,
//! lexical retrieval with explainable scores and measured latency.

use crate::jsutil::{cap_str, js_len, js_string, now_ms, rand_hex};
use crate::memory_index::terms;
use crate::secrets::{matches_secret, scrub_secrets};
use crate::store::{atomic_write, cmd_ui_dir, read_capped};
use serde_json::{json, Map, Value};
use std::time::Instant;

pub const MAX_RUNS: usize = 50;
pub const MAX_ENTRIES_PER_RUN: usize = 64;
pub const MAX_ENTRY_CHARS: usize = 2000;
pub const MAX_RUN_CHARS: usize = 32_000;
pub const HANDOFF_CHARS: usize = 4000;
pub const KINDS: [&str; 6] = ["fact", "decision", "file", "next", "handoff", "note"];
const SOURCES: [&str; 5] = ["agent", "tool", "user", "handoff", "scheduler"];
const READ_CAP: u64 = 4 * 1024 * 1024;
type TrimStep = Box<dyn Fn(&mut Value)>;

fn kind_weight(k: &str) -> f64 {
    match k {
        "fact" => 1.0,
        "decision" => 1.1,
        "file" => 0.9,
        "next" => 1.2,
        "handoff" => 1.0,
        "note" => 0.7,
        _ => 0.8,
    }
}

pub struct WorkingMemory {
    pub root: Option<String>,
    pub runs: Vec<Value>,
    pub latency_samples: u64,
    pub latency_last_ms: f64,
    pub latency_max_ms: f64,
    pub latency_total_ms: f64,
    pub last_error: Option<String>,
}

pub fn store_path(root: &str) -> std::path::PathBuf {
    cmd_ui_dir(root).join("working-memory.json")
}

impl Default for WorkingMemory {
    fn default() -> Self {
        WorkingMemory {
            root: None,
            runs: vec![],
            latency_samples: 0,
            latency_last_ms: 0.0,
            latency_max_ms: 0.0,
            latency_total_ms: 0.0,
            last_error: None,
        }
    }
}

impl WorkingMemory {
    pub fn load(root: &str) -> WorkingMemory {
        let mut wm = WorkingMemory {
            root: Some(root.to_string()),
            ..Default::default()
        };
        if let Some(raw) = read_capped(&store_path(root), READ_CAP) {
            match serde_json::from_str::<Value>(&raw) {
                Ok(v) => {
                    if let Some(runs) = v.get("runs").and_then(|r| r.as_array()) {
                        for run in runs {
                            if run.get("runId").and_then(|r| r.as_str()).is_some() {
                                let mut run = run.clone();
                                if let Some(entries) =
                                    run.get_mut("entries").and_then(|e| e.as_array_mut())
                                {
                                    for e in entries.iter_mut() {
                                        e["hydrated"] = json!(true);
                                    }
                                }
                                run["hydrated"] = json!(true);
                                wm.runs.push(run);
                            }
                        }
                    }
                }
                Err(e) => wm.last_error = Some(e.to_string()),
            }
        }
        wm
    }

    pub fn save(&self) {
        let Some(root) = &self.root else { return };
        let mut runs = self.runs.clone();
        runs.sort_by_key(|r| r.get("updatedAt").and_then(|v| v.as_i64()).unwrap_or(0));
        if runs.len() > MAX_RUNS {
            let drop = runs.len() - MAX_RUNS;
            runs.drain(0..drop);
        }
        let data = json!({ "version": 1, "savedAt": now_ms(), "runs": runs });
        if let Ok(text) = serde_json::to_string(&data) {
            let _ = atomic_write(&store_path(root), &text);
        }
    }

    fn run_index(&self, run_id: &str) -> Option<usize> {
        self.runs
            .iter()
            .position(|r| r.get("runId").and_then(|v| v.as_str()) == Some(run_id))
    }

    fn ensure_run(&mut self, run_id: &str, task_id: Option<&str>) -> usize {
        if let Some(i) = self.run_index(run_id) {
            if let Some(t) = task_id {
                if self.runs[i]
                    .get("taskId")
                    .map(|x| x.is_null())
                    .unwrap_or(true)
                {
                    self.runs[i]["taskId"] = json!(t);
                }
            }
            return i;
        }
        let now = now_ms();
        self.runs.push(json!({
            "runId": run_id,
            "taskId": task_id,
            "createdAt": now,
            "updatedAt": now,
            "evicted": 0,
            "entries": [],
        }));
        while self.runs.len() > MAX_RUNS {
            self.runs.remove(0);
        }
        self.runs.len() - 1
    }

    /// Append one entry. Secret-shaped text is refused; token shapes scrubbed.
    #[allow(clippy::too_many_arguments)]
    pub fn append(
        &mut self,
        run_id: &str,
        kind: &str,
        text: &str,
        source: &str,
        refs: Option<Vec<String>>,
        pinned: bool,
        task_id: Option<&str>,
    ) -> Result<(Value, usize), String> {
        let clean = text.trim().to_string();
        if clean.is_empty() {
            return Err("working memory entry requires text".into());
        }
        if js_len(&clean) > MAX_ENTRY_CHARS * 4 {
            return Err("working memory entry is too large".into());
        }
        if matches_secret(&clean) {
            return Err("refused: working memory entry looks like a secret/credential".into());
        }
        let kind = if KINDS.contains(&kind) {
            kind
        } else {
            return Err(format!("unknown working memory kind: {}", kind));
        };
        let source = if SOURCES.contains(&source) {
            source
        } else {
            "agent"
        };
        let entry = json!({
            "id": format!("wm-{}", rand_hex(5)),
            "kind": kind,
            "source": source,
            "text": scrub_secrets(&cap_str(&clean, MAX_ENTRY_CHARS)),
            "ts": now_ms(),
            "pinned": pinned,
            "refs": refs.map(|r| r.into_iter().take(16).map(|x| json!(scrub_secrets(&cap_str(&x, 200)))).collect::<Vec<_>>()),
        });
        let i = self.ensure_run(run_id, task_id);
        let mut evicted = 0usize;
        // add then evict oldest non-pinned until within bounds
        {
            let run = &mut self.runs[i];
            run["entries"]
                .as_array_mut()
                .expect("entries")
                .push(entry.clone());
            let char_count = |entries: &[Value]| -> usize {
                entries
                    .iter()
                    .map(|e| js_len(e.get("text").and_then(|t| t.as_str()).unwrap_or("")))
                    .sum()
            };
            loop {
                let entries = run["entries"].as_array_mut().expect("entries");
                if entries.len() < MAX_ENTRIES_PER_RUN && char_count(entries) <= MAX_RUN_CHARS {
                    break;
                }
                match entries
                    .iter()
                    .position(|e| !e.get("pinned").and_then(|p| p.as_bool()).unwrap_or(false))
                {
                    Some(pos) => {
                        entries.remove(pos);
                        evicted += 1;
                    }
                    None => break,
                }
            }
            let e = run["evicted"].as_i64().unwrap_or(0) + evicted as i64;
            run["evicted"] = json!(e);
            run["updatedAt"] = json!(now_ms());
        }
        self.save();
        Ok((entry, evicted))
    }

    /// Invalidate one entry (entry_id) or every live entry of the run.
    pub fn invalidate(&mut self, run_id: &str, reason: &str, entry_id: Option<&str>) -> usize {
        let Some(i) = self.run_index(run_id) else {
            return 0;
        };
        let now = now_ms();
        let mut n = 0usize;
        if let Some(entries) = self.runs[i]
            .get_mut("entries")
            .and_then(|e| e.as_array_mut())
        {
            for e in entries.iter_mut() {
                if e.get("invalidatedAt")
                    .map(|v| !v.is_null())
                    .unwrap_or(false)
                {
                    continue;
                }
                if let Some(eid) = entry_id {
                    if e.get("id").and_then(|v| v.as_str()) != Some(eid) {
                        continue;
                    }
                }
                e["invalidatedAt"] = json!(now);
                e["invalidatedReason"] = json!(cap_str(reason, 200));
                n += 1;
            }
        }
        if n > 0 || entry_id.is_none() {
            self.runs[i]["updatedAt"] = json!(now);
            self.save();
        }
        n
    }

    pub fn clear_run(&mut self, run_id: &str) -> bool {
        if let Some(i) = self.run_index(run_id) {
            self.runs.remove(i);
            self.save();
            true
        } else {
            false
        }
    }

    pub fn get(&self, run_id: &str) -> Option<Value> {
        self.run_index(run_id).map(|i| self.runs[i].clone())
    }

    pub fn list(&self) -> Vec<Value> {
        let mut out: Vec<Value> = self
            .runs
            .iter()
            .map(|r| {
                let entries = r
                    .get("entries")
                    .and_then(|e| e.as_array())
                    .cloned()
                    .unwrap_or_default();
                let live = entries
                    .iter()
                    .filter(|e| e.get("invalidatedAt").map(|v| v.is_null()).unwrap_or(true))
                    .count();
                json!({
                    "runId": r.get("runId"),
                    "taskId": r.get("taskId"),
                    "entries": entries.len(),
                    "live": live,
                    "invalidated": entries.len() - live,
                    "updatedAt": r.get("updatedAt"),
                })
            })
            .collect();
        out.sort_by(|a, b| {
            b.get("updatedAt")
                .and_then(|v| v.as_i64())
                .unwrap_or(0)
                .cmp(&a.get("updatedAt").and_then(|v| v.as_i64()).unwrap_or(0))
        });
        out
    }

    /// Minimized handoff package for another worker/stage (hard-bounded).
    pub fn handoff(&self, run_id: &str, goal: Option<&str>, task_id: Option<&str>) -> Value {
        let Some(i) = self.run_index(run_id) else {
            return json!({ "runId": run_id, "empty": true, "package": Value::Null });
        };
        let run = &self.runs[i];
        let entries = run
            .get("entries")
            .and_then(|e| e.as_array())
            .cloned()
            .unwrap_or_default();
        let live: Vec<&Value> = entries
            .iter()
            .filter(|e| e.get("invalidatedAt").map(|v| v.is_null()).unwrap_or(true))
            .collect();
        let by_kind = |k: &str| -> Vec<&Value> {
            live.iter()
                .filter(|e| e.get("kind").and_then(|x| x.as_str()) == Some(k))
                .cloned()
                .collect()
        };
        let facts_all = by_kind("fact");
        let decisions_all = by_kind("decision");
        let facts: Vec<String> = facts_all
            .iter()
            .rev()
            .take(8)
            .rev()
            .map(|e| {
                scrub_secrets(&cap_str(
                    e.get("text").and_then(|t| t.as_str()).unwrap_or(""),
                    400,
                ))
            })
            .collect();
        let decisions: Vec<String> = decisions_all
            .iter()
            .rev()
            .take(8)
            .rev()
            .map(|e| {
                scrub_secrets(&cap_str(
                    e.get("text").and_then(|t| t.as_str()).unwrap_or(""),
                    400,
                ))
            })
            .collect();
        let mut files: Vec<String> = Vec::new();
        for e in live
            .iter()
            .filter(|e| e.get("kind").and_then(|x| x.as_str()) == Some("file"))
        {
            if let Some(t) = e.get("text").and_then(|t| t.as_str()) {
                let f = scrub_secrets(&cap_str(t, 200));
                if !files.contains(&f) {
                    files.push(f);
                }
            }
            if let Some(refs) = e.get("refs").and_then(|r| r.as_array()) {
                for r in refs {
                    if let Some(s) = r.as_str() {
                        let f = scrub_secrets(&cap_str(s, 200));
                        if !files.contains(&f) {
                            files.push(f);
                        }
                    }
                }
            }
        }
        files.truncate(24);
        let mut next: Vec<String> = live
            .iter()
            .filter(|e| e.get("kind").and_then(|x| x.as_str()) == Some("next"))
            .map(|e| {
                scrub_secrets(&cap_str(
                    e.get("text").and_then(|t| t.as_str()).unwrap_or(""),
                    300,
                ))
            })
            .collect();
        next.truncate(8);
        let mut pkg = Map::new();
        pkg.insert("runId".into(), json!(run.get("runId")));
        pkg.insert(
            "taskId".into(),
            json!(task_id.map(|s| s.to_string()).or_else(|| run
                .get("taskId")
                .and_then(|t| t.as_str())
                .map(|s| s.to_string()))),
        );
        pkg.insert("createdAt".into(), json!(run.get("createdAt")));
        pkg.insert(
            "goal".into(),
            match goal {
                Some(g) => json!(scrub_secrets(&cap_str(g, 600))),
                None => Value::Null,
            },
        );
        pkg.insert("facts".into(), json!(facts));
        pkg.insert("decisions".into(), json!(decisions));
        pkg.insert("files".into(), json!(files));
        pkg.insert("next".into(), json!(next));
        pkg.insert("invalidated".into(), json!(entries.len() - live.len()));
        pkg.insert(
            "evicted".into(),
            json!(run.get("evicted").and_then(|v| v.as_i64()).unwrap_or(0)),
        );
        pkg.insert(
            "counts".into(),
            json!({ "entries": entries.len(), "live": live.len() }),
        );
        pkg.insert("truncated".into(), json!(false));
        let size = serde_json::to_string(&Value::Object(pkg.clone()))
            .map(|s| s.len())
            .unwrap_or(0);
        let mut pkg_v = Value::Object(pkg);
        let mut trim: Vec<TrimStep> = vec![
            Box::new(|p| {
                if let Some(a) = p.get_mut("facts").and_then(|x| x.as_array_mut()) {
                    a.truncate(4);
                }
            }),
            Box::new(|p| {
                if let Some(a) = p.get_mut("facts").and_then(|x| x.as_array_mut()) {
                    a.truncate(2);
                }
                if let Some(d) = p.get_mut("decisions").and_then(|x| x.as_array_mut()) {
                    d.truncate(3);
                }
            }),
            Box::new(|p| {
                if let Some(d) = p.get_mut("decisions").and_then(|x| x.as_array_mut()) {
                    d.truncate(2);
                }
                if let Some(f) = p.get_mut("files").and_then(|x| x.as_array_mut()) {
                    f.truncate(8);
                }
            }),
            Box::new(|p| {
                if let Some(a) = p.get_mut("facts").and_then(|x| x.as_array_mut()) {
                    a.clear();
                }
                if let Some(f) = p.get_mut("files").and_then(|x| x.as_array_mut()) {
                    f.truncate(4);
                }
            }),
        ];
        for t in trim.iter_mut() {
            let cur = serde_json::to_value(&pkg_v)
                .map(|v| v.to_string().len())
                .unwrap_or(0);
            if cur <= HANDOFF_CHARS {
                break;
            }
            t(&mut pkg_v);
        }
        let final_size = serde_json::to_string(&pkg_v).map(|s| s.len()).unwrap_or(0);
        pkg_v["truncated"] = json!(
            final_size > HANDOFF_CHARS
                || facts_all.len() > pkg_v["facts"].as_array().map(|a| a.len()).unwrap_or(0)
                || decisions_all.len()
                    > pkg_v["decisions"].as_array().map(|a| a.len()).unwrap_or(0)
        );
        let _ = size;
        json!({ "runId": run_id, "empty": false, "package": pkg_v, "bytes": final_size })
    }

    /// Lexical retrieval with explainable scores + measured latency.
    pub fn retrieve(
        &mut self,
        run_id: &str,
        query: &str,
        limit: usize,
        budget_chars: usize,
        include_invalid: bool,
    ) -> Value {
        let start = Instant::now();
        let q = terms(query);
        let mut items: Vec<Value> = Vec::new();
        if let Some(i) = self.run_index(run_id) {
            let entries = self.runs[i]
                .get("entries")
                .and_then(|e| e.as_array())
                .cloned()
                .unwrap_or_default();
            let now = now_ms();
            for e in entries {
                let invalid = e
                    .get("invalidatedAt")
                    .map(|v| !v.is_null())
                    .unwrap_or(false);
                if invalid && !include_invalid {
                    continue;
                }
                let text = e.get("text").and_then(|t| t.as_str()).unwrap_or("");
                let mut hay = text.to_string();
                if let Some(refs) = e.get("refs").and_then(|r| r.as_array()) {
                    for r in refs {
                        hay.push(' ');
                        hay.push_str(r.as_str().unwrap_or(""));
                    }
                }
                let e_terms = terms(&hay);
                let mut overlap = 0usize;
                for qt in &q {
                    if e_terms.iter().any(|x| x == qt) {
                        overlap += 1;
                    }
                }
                if !q.is_empty() && overlap == 0 {
                    continue;
                }
                let ts = e.get("ts").and_then(|v| v.as_i64()).unwrap_or(now);
                let hours = ((now - ts) as f64 / 3_600_000.0).max(0.0);
                let recency = 1.0 / (1.0 + hours);
                let kw = kind_weight(e.get("kind").and_then(|k| k.as_str()).unwrap_or("note"));
                let _score =
                    ((overlap as f64) * 2.0 + recency * 0.5 + kw * 10.0).round() / 10.0 * 1.0;
                let score = ((overlap as f64) * 2.0 + recency * 0.5 + kw).min(9999.0);
                let mut it = e.clone();
                it["score"] = json!((score * 10_000.0).round() / 10_000.0);
                it["reason"] = json!({
                    "overlap": overlap,
                    "recency": (recency * 10_000.0).round() / 10_000.0,
                    "kindWeight": kw,
                });
                let _ = score;
                items.push(it);
            }
            items.sort_by(|a, b| {
                let sa = a.get("score").and_then(|s| s.as_f64()).unwrap_or(0.0);
                let sb = b.get("score").and_then(|s| s.as_f64()).unwrap_or(0.0);
                let ta = a.get("ts").and_then(|s| s.as_i64()).unwrap_or(0);
                let tb = b.get("ts").and_then(|s| s.as_i64()).unwrap_or(0);
                sb.partial_cmp(&sa)
                    .unwrap_or(std::cmp::Ordering::Equal)
                    .then(tb.cmp(&ta))
            });
            let mut kept = Vec::new();
            let mut used = 0usize;
            for it in items {
                if kept.len() >= limit {
                    break;
                }
                let tl = js_len(it.get("text").and_then(|t| t.as_str()).unwrap_or(""));
                if used + tl > budget_chars && !kept.is_empty() {
                    break;
                }
                used += tl;
                kept.push(it);
            }
            items = kept;
        }
        let ms = start.elapsed().as_secs_f64() * 1000.0;
        let rounded = (ms * 1000.0).round() / 1000.0;
        self.latency_samples += 1;
        self.latency_last_ms = rounded;
        self.latency_total_ms += ms;
        if rounded > self.latency_max_ms {
            self.latency_max_ms = rounded;
        }
        json!({
            "runId": run_id,
            "query": query,
            "items": items,
            "latencyMs": rounded,
            "budgetChars": budget_chars,
            "limit": limit,
        })
    }

    pub fn stats(&self) -> Value {
        let avg = if self.latency_samples > 0 {
            (self.latency_total_ms / self.latency_samples as f64 * 1000.0).round() / 1000.0
        } else {
            0.0
        };
        json!({
            "runs": self.runs.len(),
            "latency": { "samples": self.latency_samples, "lastMs": self.latency_last_ms, "maxMs": self.latency_max_ms, "avgMs": avg },
            "limits": { "maxRuns": MAX_RUNS, "maxEntriesPerRun": MAX_ENTRIES_PER_RUN, "maxEntryChars": MAX_ENTRY_CHARS, "maxRunChars": MAX_RUN_CHARS, "handoffChars": HANDOFF_CHARS },
        })
    }
}

/// Remove the working-memory file for a workspace.
pub fn clear_for_root(root: &str) -> usize {
    let n = WorkingMemory::load(root).runs.len();
    let _ = std::fs::remove_file(store_path(root));
    n
}

#[allow(dead_code)]
fn _unused(s: &str) -> String {
    js_string(Some(&json!(s)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bounds_invalidations_and_handoff() {
        let root_dir = crate::jsutil::test_dir("ccd-wm");
        std::fs::create_dir_all(&root_dir).unwrap();
        let root = root_dir.display().to_string();
        let mut wm = WorkingMemory::load(&root);
        assert!(wm
            .append(
                "run1",
                "fact",
                "api_key = abc123",
                "agent",
                None,
                false,
                None
            )
            .is_err());
        let (e, _) = wm
            .append(
                "run1",
                "fact",
                "The build command is npm test",
                "agent",
                None,
                false,
                None,
            )
            .unwrap();
        wm.append(
            "run1",
            "decision",
            "Use the staged edit path",
            "agent",
            None,
            false,
            None,
        )
        .unwrap();
        wm.append(
            "run1",
            "file",
            "src/math.js",
            "tool",
            Some(vec!["src/math.js".into(), "test/math.test.js".into()]),
            false,
            None,
        )
        .unwrap();
        wm.append(
            "run1",
            "next",
            "Run the fixture tests",
            "agent",
            None,
            false,
            None,
        )
        .unwrap();
        let (stale, _) = wm
            .append(
                "run1",
                "fact",
                "stale fact to invalidate",
                "agent",
                None,
                false,
                None,
            )
            .unwrap();
        assert_eq!(
            wm.invalidate(
                "run1",
                "superseded by new build",
                Some(stale["id"].as_str().unwrap())
            ),
            1
        );
        assert_eq!(
            wm.invalidate("run1", "again", Some(stale["id"].as_str().unwrap())),
            0
        );
        let ret = wm.retrieve("run1", "build command", 8, 4000, false);
        assert!(ret["items"]
            .as_array()
            .unwrap()
            .iter()
            .any(|i| i["text"].as_str().unwrap_or("").contains("build command")));
        assert!(!ret["items"]
            .as_array()
            .unwrap()
            .iter()
            .any(|i| i["id"] == stale["id"]));
        let h = wm.handoff("run1", Some("Ship the feature"), Some("task-x"));
        assert_eq!(h["empty"], json!(false));
        assert!(serde_json::to_string(&h["package"]).unwrap().len() <= HANDOFF_CHARS + 200);
        assert!(!serde_json::to_string(&h["package"])
            .unwrap()
            .contains("stale fact to invalidate"));
        assert_eq!(wm.invalidate("run1", "all", None), 4);
        let cleared = clear_for_root(&root);
        assert_eq!(cleared, 1);
        let _ = e;
        let _ = std::fs::remove_dir_all(&root_dir);
    }

    #[test]
    fn retrieval_scores_are_explainable() {
        let mut wm = WorkingMemory::default();
        wm.runs.push(json!({ "runId": "r", "taskId": null, "createdAt": 1, "updatedAt": 1, "evicted": 0, "entries": [
            { "id": "a", "kind": "fact", "text": "The parser handles NDJSON frames from the CLI", "ts": 1, "pinned": false, "source": "agent" },
            { "id": "b", "kind": "next", "text": "Parse the CLI frames and record usage", "ts": 1, "pinned": false, "source": "agent" },
            { "id": "c", "kind": "note", "text": "unrelated note about colours", "ts": 1, "pinned": false, "source": "agent" }
        ]}));
        let res = wm.retrieve("r", "CLI frames", 8, 4000, false);
        let items = res["items"].as_array().unwrap();
        assert!(items.len() >= 2);
        assert!(items
            .iter()
            .all(|i| i["reason"]["overlap"].as_i64().unwrap() > 0));
        assert!(items
            .iter()
            .all(|i| i["reason"]["recency"].is_number() && i["reason"]["kindWeight"].is_number()));
        assert!(!items
            .iter()
            .any(|i| i["text"].as_str().unwrap().contains("colours")));
        assert!(items
            .iter()
            .any(|i| i["kind"] == "next" && i["reason"]["kindWeight"].as_f64().unwrap() > 1.0));
        assert!(wm.stats()["latency"]["samples"].as_u64().unwrap() >= 1);
    }
}
