//! Staged edits: the agent proposes changes; nothing touches disk until the
//! user approves. Diff hunks are computed here; whole-stage or per-hunk
//! accept/reject is supported with a base-content precondition on apply.

use crate::jsutil::{cap_str, now_ms, rand_hex};
use crate::store::{atomic_write, cmd_ui_dir, read_capped};
use crate::workspace::{rel_of, safe_resolve_real};
use serde_json::{json, Map, Value};
use std::fs;
use std::path::Path;

pub const STAGE_CAP_BYTES: usize = 2 * 1024 * 1024;
const LCS_LIMIT: usize = 16_000_000;

/// 16-hex content hash (FNV-1a 64). Stability/staleness check only.
pub fn content_hash(s: &str) -> String {
    let mut h: u64 = 0xcbf29ce484222325;
    for b in s.as_bytes() {
        h ^= *b as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    format!("{:016x}", h)
}

#[derive(Debug, Clone)]
pub struct DiffLine {
    pub t: char, // ' ' | '-' | '+'
    pub text: String,
    pub old_ln: Option<usize>,
    pub new_ln: Option<usize>,
}

#[derive(Debug, Clone)]
pub struct Hunk {
    pub hunk_type: &'static str,
    pub old_start: usize,
    pub new_start: usize,
    pub lines: Vec<DiffLine>,
}

/// LCS line diff with 3 lines of context, mirrored from the original.
/// Very large inputs fall back to one whole-file replace hunk (bounded work).
pub fn diff_lines(old: &str, new: &str) -> Vec<Hunk> {
    let a: Vec<&str> = old.split('\n').collect();
    let b: Vec<&str> = new.split('\n').collect();
    let (n, m) = (a.len(), b.len());
    if n * m > LCS_LIMIT {
        let mut lines = Vec::new();
        for (i, l) in a.iter().enumerate() {
            lines.push(DiffLine {
                t: '-',
                text: l.to_string(),
                old_ln: Some(i + 1),
                new_ln: None,
            });
        }
        for (j, l) in b.iter().enumerate() {
            lines.push(DiffLine {
                t: '+',
                text: l.to_string(),
                old_ln: None,
                new_ln: Some(j + 1),
            });
        }
        return vec![Hunk {
            hunk_type: "replace",
            old_start: 1,
            new_start: 1,
            lines,
        }];
    }
    // LCS DP (u32 rows)
    let mut dp = vec![vec![0u32; m + 1]; n + 1];
    for i in (0..n).rev() {
        for j in (0..m).rev() {
            dp[i][j] = if a[i] == b[j] {
                dp[i + 1][j + 1] + 1
            } else {
                dp[i + 1][j].max(dp[i][j + 1])
            };
        }
    }
    let mut ops: Vec<DiffLine> = Vec::new();
    let (mut i, mut j) = (0usize, 0usize);
    while i < n && j < m {
        if a[i] == b[j] {
            ops.push(DiffLine {
                t: ' ',
                text: a[i].to_string(),
                old_ln: Some(i + 1),
                new_ln: Some(j + 1),
            });
            i += 1;
            j += 1;
        } else if dp[i + 1][j] >= dp[i][j + 1] {
            ops.push(DiffLine {
                t: '-',
                text: a[i].to_string(),
                old_ln: Some(i + 1),
                new_ln: None,
            });
            i += 1;
        } else {
            ops.push(DiffLine {
                t: '+',
                text: b[j].to_string(),
                old_ln: None,
                new_ln: Some(j + 1),
            });
            j += 1;
        }
    }
    while i < n {
        ops.push(DiffLine {
            t: '-',
            text: a[i].to_string(),
            old_ln: Some(i + 1),
            new_ln: None,
        });
        i += 1;
    }
    while j < m {
        ops.push(DiffLine {
            t: '+',
            text: b[j].to_string(),
            old_ln: None,
            new_ln: Some(j + 1),
        });
        j += 1;
    }
    // group into hunks with 3 lines of context
    const CTX: usize = 3;
    let mut hunks: Vec<Hunk> = Vec::new();
    let mut cur: Option<Hunk> = None;
    for (k, op) in ops.iter().enumerate() {
        if op.t == ' ' {
            let lo = k.saturating_sub(CTX);
            let hi = (k + CTX + 1).min(ops.len());
            let near_change = ops[lo..hi].iter().any(|o| o.t != ' ');
            if near_change {
                if let Some(c) = cur.as_mut() {
                    c.lines.push(op.clone());
                }
            } else if let Some(c) = cur.take() {
                hunks.push(c);
            }
            continue;
        }
        if cur.is_none() {
            let pre_start = k.saturating_sub(CTX);
            let pre: Vec<DiffLine> = ops[pre_start..k]
                .iter()
                .filter(|o| o.t == ' ')
                .cloned()
                .collect();
            let old_start = pre
                .first()
                .and_then(|o| o.old_ln)
                .or(op.old_ln)
                .unwrap_or(1);
            let new_start = pre
                .first()
                .and_then(|o| o.new_ln)
                .or(op.new_ln)
                .unwrap_or(1);
            cur = Some(Hunk {
                hunk_type: "replace",
                old_start,
                new_start,
                lines: pre,
            });
        }
        if let Some(c) = cur.as_mut() {
            c.lines.push(op.clone());
        }
    }
    if let Some(c) = cur.take() {
        hunks.push(c);
    }
    hunks
}

pub fn count_changes(hunks: &[Hunk]) -> (usize, usize) {
    let mut add = 0;
    let mut del = 0;
    for h in hunks {
        for l in &h.lines {
            if l.t == '+' {
                add += 1;
            } else if l.t == '-' {
                del += 1;
            }
        }
    }
    (add, del)
}

fn hunks_to_json(hunks: &[Hunk]) -> Vec<Value> {
    hunks
        .iter()
        .map(|h| {
            json!({
                "type": h.hunk_type,
                "oldStart": h.old_start,
                "newStart": h.new_start,
                "lines": h.lines.iter().map(|l| {
                    let mut o = Map::new();
                    o.insert("t".into(), json!(l.t.to_string()));
                    o.insert("text".into(), json!(l.text));
                    if let Some(ol) = l.old_ln { o.insert("oldLn".into(), json!(ol)); }
                    if let Some(nl) = l.new_ln { o.insert("newLn".into(), json!(nl)); }
                    Value::Object(o)
                }).collect::<Vec<_>>(),
            })
        })
        .collect()
}

pub fn stages_path(root: &str) -> std::path::PathBuf {
    cmd_ui_dir(root).join("stages.json")
}

pub fn load_stages(root: &str) -> Vec<Value> {
    let Some(raw) = read_capped(&stages_path(root), 128 * 1024 * 1024) else {
        return vec![];
    };
    let v: Value = match serde_json::from_str(&raw) {
        Ok(v) => v,
        Err(_) => return vec![],
    };
    v.get("stages")
        .and_then(|s| s.as_array())
        .cloned()
        .unwrap_or_default()
}

pub fn save_stages(root: &str, stages: &[Value]) {
    let data = json!({ "version": 1, "stages": stages });
    if let Ok(text) = serde_json::to_string(&data) {
        let _ = atomic_write(&stages_path(root), &text);
    }
}

/// Propose a staged edit. Returns the stage record; nothing is written to the
/// target file until `apply_stage`.
pub fn create_stage(
    root: &str,
    run_id: Option<&str>,
    session_id: Option<&str>,
    rel: &str,
    tool: &str,
    before: &str,
    after: &str,
) -> Result<Value, String> {
    if before.len() > STAGE_CAP_BYTES || after.len() > STAGE_CAP_BYTES {
        return Err(format!(
            "stage content exceeds the 2 MB staging cap: {}",
            rel
        ));
    }
    let abs = safe_resolve_real(root, rel)?;
    let rel = rel_of(root, &abs);
    if rel.is_empty() {
        return Err("stage path is empty".into());
    }
    let hunks = diff_lines(before, after);
    let (add, del) = count_changes(&hunks);
    let id = format!("stage-{}-{}", now_ms(), rand_hex(2));
    let stage = json!({
        "id": id,
        "runId": run_id,
        "sessionId": session_id,
        "path": rel,
        "tool": tool,
        "before": before,
        "after": after,
        "hunks": hunks_to_json(&hunks),
        "status": "pending",
        "baseHash": content_hash(before),
        "createdAt": now_ms(),
        "decidedAt": Value::Null,
        "add": add,
        "del": del,
    });
    let mut stages = load_stages(root);
    stages.push(stage.clone());
    if stages.len() > 200 {
        let drop = stages.len() - 200;
        stages.drain(0..drop);
    }
    save_stages(root, &stages);
    Ok(stage)
}

fn current_content(root: &str, rel: &str) -> Result<Option<String>, String> {
    let abs = safe_resolve_real(root, rel)?;
    if !abs.exists() {
        return Ok(None);
    }
    fs::read_to_string(&abs)
        .map(Some)
        .map_err(|e| format!("cannot read {}: {}", rel, e))
}

/// Rebuild the file content applying only the accepted hunks (indices).
pub fn apply_hunks(before: &str, after: &str, hunks: &[Hunk], accepted: &[usize]) -> String {
    if hunks.is_empty() {
        return before.to_string();
    }
    let old_lines: Vec<&str> = before.split('\n').collect();
    let mut out: Vec<String> = Vec::new();
    let mut next_old = 1usize;
    for (hi, h) in hunks.iter().enumerate() {
        let start = h.old_start.max(1);
        while next_old < start && next_old <= old_lines.len() {
            out.push(old_lines[next_old - 1].to_string());
            next_old += 1;
        }
        let accepted_h = accepted.contains(&hi);
        let old_hunk: Vec<&DiffLine> = h.lines.iter().filter(|l| l.t != '+').collect();
        let new_hunk: Vec<&DiffLine> = h.lines.iter().filter(|l| l.t != '-').collect();
        if accepted_h {
            for l in new_hunk {
                out.push(l.text.clone());
            }
        } else {
            for l in old_hunk {
                out.push(l.text.clone());
            }
        }
        let old_count = h.lines.iter().filter(|l| l.t != '+').count();
        next_old = start + old_count;
    }
    while next_old <= old_lines.len() {
        out.push(old_lines[next_old - 1].to_string());
        next_old += 1;
    }
    let joined = out.join("\n");
    if after.ends_with('\n') && !joined.ends_with('\n') {
        joined + "\n"
    } else if !after.ends_with('\n') && joined.ends_with('\n') {
        joined.trim_end_matches('\n').to_string()
    } else {
        joined
    }
}

fn parse_hunks(stage: &Value) -> Vec<Hunk> {
    let mut out = Vec::new();
    if let Some(arr) = stage.get("hunks").and_then(|h| h.as_array()) {
        for h in arr {
            let lines = h
                .get("lines")
                .and_then(|l| l.as_array())
                .map(|ls| {
                    ls.iter()
                        .map(|l| {
                            let t = l
                                .get("t")
                                .and_then(|t| t.as_str())
                                .and_then(|s| s.chars().next())
                                .unwrap_or(' ');
                            DiffLine {
                                t,
                                text: l
                                    .get("text")
                                    .and_then(|t| t.as_str())
                                    .unwrap_or("")
                                    .to_string(),
                                old_ln: l.get("oldLn").and_then(|n| n.as_u64()).map(|n| n as usize),
                                new_ln: l.get("newLn").and_then(|n| n.as_u64()).map(|n| n as usize),
                            }
                        })
                        .collect()
                })
                .unwrap_or_default();
            out.push(Hunk {
                hunk_type: "replace",
                old_start: h
                    .get("oldStart")
                    .and_then(|n| n.as_u64())
                    .map(|n| n as usize)
                    .unwrap_or(1),
                new_start: h
                    .get("newStart")
                    .and_then(|n| n.as_u64())
                    .map(|n| n as usize)
                    .unwrap_or(1),
                lines,
            });
        }
    }
    out
}

/// Apply a pending stage (all hunks). Fails when the file changed since the
/// stage was proposed (base content precondition).
pub fn apply_stage(root: &str, id: &str) -> Result<Value, String> {
    let mut stages = load_stages(root);
    let Some(idx) = stages
        .iter()
        .position(|s| s.get("id").and_then(|v| v.as_str()) == Some(id))
    else {
        return Err(format!("stage not found: {}", id));
    };
    let stage = stages[idx].clone();
    if stage.get("status").and_then(|s| s.as_str()) != Some("pending") {
        return Err("stage is not pending".into());
    }
    let rel = stage.get("path").and_then(|p| p.as_str()).unwrap_or("");
    let before = stage.get("before").and_then(|b| b.as_str()).unwrap_or("");
    let after = stage.get("after").and_then(|a| a.as_str()).unwrap_or("");
    let tool = stage.get("tool").and_then(|t| t.as_str()).unwrap_or("edit");
    let current = current_content(root, rel)?;
    if current.as_deref().unwrap_or("") != before {
        return Err(format!(
            "file changed since the stage was proposed: {} — re-propose the edit",
            rel
        ));
    }
    let abs = safe_resolve_real(root, rel)?;
    if tool == "delete_file" && after.is_empty() {
        if abs.exists() {
            fs::remove_file(&abs).map_err(|e| format!("cannot delete {}: {}", rel, e))?;
        }
    } else {
        if let Some(parent) = abs.parent() {
            fs::create_dir_all(parent).map_err(|e| format!("cannot create directory: {}", e))?;
        }
        atomic_write(&abs, after).map_err(|e| format!("cannot write {}: {}", rel, e))?;
    }
    stages[idx]["status"] = json!("applied");
    stages[idx]["decidedAt"] = json!(now_ms());
    save_stages(root, &stages);
    Ok(stages[idx].clone())
}

/// Apply selected hunks (accept list of hunk indices); the rest are rejected.
pub fn apply_stage_hunks(root: &str, id: &str, accepted: &[usize]) -> Result<Value, String> {
    let mut stages = load_stages(root);
    let Some(idx) = stages
        .iter()
        .position(|s| s.get("id").and_then(|v| v.as_str()) == Some(id))
    else {
        return Err(format!("stage not found: {}", id));
    };
    let stage = stages[idx].clone();
    if stage.get("status").and_then(|s| s.as_str()) != Some("pending") {
        return Err("stage is not pending".into());
    }
    let rel = stage.get("path").and_then(|p| p.as_str()).unwrap_or("");
    let before = stage.get("before").and_then(|b| b.as_str()).unwrap_or("");
    let after = stage.get("after").and_then(|a| a.as_str()).unwrap_or("");
    let current = current_content(root, rel)?;
    if current.as_deref().unwrap_or("") != before {
        return Err(format!(
            "file changed since the stage was proposed: {} — re-propose the edit",
            rel
        ));
    }
    let hunks = parse_hunks(&stage);
    let total = hunks.len();
    let accepted_set: Vec<usize> = accepted.iter().copied().filter(|i| *i < total).collect();
    let content = apply_hunks(before, after, &hunks, &accepted_set);
    let abs = safe_resolve_real(root, rel)?;
    if let Some(parent) = abs.parent() {
        let _ = fs::create_dir_all(parent);
    }
    atomic_write(&abs, &content).map_err(|e| format!("cannot write {}: {}", rel, e))?;
    let status = if accepted_set.is_empty() {
        "rejected"
    } else if accepted_set.len() == total {
        "applied"
    } else {
        "partial"
    };
    stages[idx]["status"] = json!(status);
    stages[idx]["decidedAt"] = json!(now_ms());
    stages[idx]["acceptedHunks"] = json!(accepted_set);
    save_stages(root, &stages);
    Ok(stages[idx].clone())
}

pub fn reject_stage(root: &str, id: &str) -> bool {
    let mut stages = load_stages(root);
    if let Some(s) = stages
        .iter_mut()
        .find(|s| s.get("id").and_then(|v| v.as_str()) == Some(id))
    {
        if s.get("status").and_then(|x| x.as_str()) == Some("pending") {
            s["status"] = json!("rejected");
            s["decidedAt"] = json!(now_ms());
            save_stages(root, &stages);
            return true;
        }
    }
    false
}

pub fn clear_stages_for_root(root: &str) {
    let _ = fs::remove_file(stages_path(root));
}

pub fn list_pending(root: &str) -> Vec<Value> {
    load_stages(root)
        .into_iter()
        .filter(|s| s.get("status").and_then(|x| x.as_str()) == Some("pending"))
        .collect()
}

#[allow(dead_code)]
fn _unused(p: &Path) -> String {
    cap_str(&p.display().to_string(), 40)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn diff_and_apply_roundtrip() {
        let timp = crate::jsutil::test_dir("ccd-stage");
        fs::create_dir_all(&timp).unwrap();
        let root = timp.display().to_string();
        fs::write(timp.join("a.txt"), "line1\nline2\nline3\n").unwrap();
        let stage = create_stage(
            &root,
            Some("r1"),
            None,
            "a.txt",
            "edit_file",
            "line1\nline2\nline3\n",
            "line1\nLINE2\nline3\n",
        )
        .unwrap();
        let id = stage["id"].as_str().unwrap();
        assert_eq!(stage["add"], json!(1));
        assert_eq!(stage["del"], json!(1));
        let applied = apply_stage(&root, id).unwrap();
        assert_eq!(applied["status"], json!("applied"));
        assert_eq!(
            fs::read_to_string(timp.join("a.txt")).unwrap(),
            "line1\nLINE2\nline3\n"
        );
        // stale stage rejected when file changed
        let s2 = create_stage(
            &root,
            None,
            None,
            "a.txt",
            "edit_file",
            "line1\nLINE2\nline3\n",
            "line1\nLINE3\nline3\n",
        )
        .unwrap();
        fs::write(timp.join("a.txt"), "changed\n").unwrap();
        assert!(apply_stage(&root, s2["id"].as_str().unwrap()).is_err());
        let _ = fs::remove_dir_all(&timp);
    }

    #[test]
    fn partial_hunks_apply_only_accepted() {
        let before = "a\nb\nc\nd\ne\nf\ng\nh\ni\nj\nk\nl\nm\nn\no\np\n";
        let after = "a\nB\nc\nd\ne\nf\ng\nh\ni\nj\nk\nl\nm\nn\nO\np\n";
        let hunks = diff_lines(before, after);
        assert_eq!(hunks.len(), 2, "two separated changes -> two hunks");
        let accepted = apply_hunks(before, after, &hunks, &[0]);
        assert!(accepted.contains("\nB\n"));
        assert!(accepted.contains("\no\n"), "second change rejected");
    }
}
