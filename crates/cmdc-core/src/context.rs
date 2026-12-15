//! Context builder: assembles exactly what goes to the model and reports it
//! (the Context Inspector). Pipeline order is deterministic and budgeted:
//! instructions → git state → open file/selection → memory → history summary.
//! Token accounting is approximate (chars/4) and labelled as an estimate.

use crate::jsutil::{cap_str, js_len, js_string, now_ms};
use crate::memory;
use crate::memory_index::{retrieve, RetrieveOpts};
use crate::sessions::Message;
use crate::workspace::{discover_instructions, is_sensitive_path, search_files};
use regex::Regex;
use serde_json::{json, Map, Value};

pub fn est_tokens(text: &str) -> usize {
    js_len(text).div_ceil(4)
}

pub struct BuiltContext {
    pub system: String,
    pub history: Vec<Message>,
    pub open_file: Option<Value>,
    pub selection: Option<String>,
    pub attachments: Vec<Value>,
    pub inspect: Value,
}

fn glob_match(pattern: &str, text: &str) -> bool {
    // simple '*' / '?' glob; no character classes needed for typical ignores
    let p: Vec<char> = pattern.chars().collect();
    let t: Vec<char> = text.chars().collect();
    fn rec(p: &[char], t: &[char]) -> bool {
        if p.is_empty() {
            return t.is_empty();
        }
        match p[0] {
            '*' => rec(&p[1..], t) || (!t.is_empty() && rec(p, &t[1..])),
            '?' => !t.is_empty() && rec(&p[1..], &t[1..]),
            c => !t.is_empty() && t[0] == c && rec(&p[1..], &t[1..]),
        }
    }
    rec(&p, &t)
}

fn is_gitignored(root: &str, rel: &str, _is_dir: bool) -> bool {
    let p = std::path::Path::new(root).join(".gitignore");
    let Some(raw) = crate::store::read_capped(&p, 256 * 1024) else {
        return false;
    };
    let rel_norm = rel.trim_start_matches('/');
    let base = rel_norm.rsplit('/').next().unwrap_or(rel_norm);
    for line in raw.lines() {
        let pat = line.trim();
        if pat.is_empty() || pat.starts_with('#') || pat.starts_with('!') {
            continue;
        }
        let pat = pat.trim_end_matches('/');
        if glob_match(pat, rel_norm)
            || glob_match(pat, base)
            || rel_norm.split('/').any(|seg| glob_match(pat, seg))
        {
            return true;
        }
    }
    false
}

fn is_excluded_from_context(root: &str, rel: &str, is_dir: bool) -> bool {
    is_sensitive_path(rel) || is_gitignored(root, rel, is_dir)
}

struct Section {
    kind: &'static str,
    title: String,
    text: String,
    tokens: usize,
    bytes: usize,
    items: Option<Vec<String>>,
}

/// Build the model context. `snapshot` may carry `filePath` (CamelCase,
/// matching the original JS snapshot shape) and `content` / `selection`.
pub fn build_context(
    root: &str,
    prompt: &str,
    snapshot: Option<&Value>,
    history: &[Message],
    git: Option<&Value>,
    budget_tokens: usize,
) -> BuiltContext {
    let mut sections: Vec<Section> = Vec::new();
    let push = |kind: &'static str,
                title: String,
                text: &str,
                items: Option<Vec<String>>,
                bytes: Option<usize>,
                sections: &mut Vec<Section>| {
        if text.trim().is_empty() {
            return;
        }
        sections.push(Section {
            kind,
            title,
            text: text.to_string(),
            tokens: est_tokens(text),
            bytes: bytes.unwrap_or(js_len(text)),
            items,
        });
    };

    let file_path = snapshot
        .and_then(|s| s.get("filePath"))
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let file_path_opt = if file_path.is_empty() {
        None
    } else {
        Some(file_path)
    };

    // 1. instructions
    let instructions = discover_instructions(root, file_path_opt);
    for ins in &instructions {
        push(
            "instruction",
            ins.rel.clone(),
            &ins.text,
            None,
            Some(ins.bytes as usize),
            &mut sections,
        );
    }

    // 2. git state
    if let Some(g) = git {
        if g.get("unavailable")
            .and_then(|v| v.as_bool())
            .unwrap_or(false)
        {
            let err = g
                .get("error")
                .and_then(|v| v.as_str())
                .unwrap_or("failed to run");
            push(
                "git",
                "Git state".into(),
                &format!("Git is unavailable in this environment ({}). Do not assume the workspace is or is not a repository, and do not assume there are no uncommitted changes.", err),
                None,
                None,
                &mut sections,
            );
        } else if g.get("repo").and_then(|v| v.as_bool()).unwrap_or(false) {
            let branch = g.get("branch").and_then(|v| v.as_str()).unwrap_or("");
            let files = g
                .get("files")
                .and_then(|v| v.as_array())
                .cloned()
                .unwrap_or_default();
            let mut text = format!("Branch: {}\nChanged files ({}):\n", branch, files.len());
            let lines: Vec<String> = files
                .iter()
                .take(30)
                .map(|f| {
                    format!(
                        "{} {}",
                        f.get("code").and_then(|c| c.as_str()).unwrap_or(""),
                        f.get("path").and_then(|c| c.as_str()).unwrap_or("")
                    )
                })
                .collect();
            text.push_str(&lines.join("\n"));
            push("git", "Git state".into(), &text, None, None, &mut sections);
        } else {
            push(
                "git",
                "Git state".into(),
                "Not a git repository.",
                None,
                None,
                &mut sections,
            );
        }
    }

    // 3. open file + selection (bounded, excluded files reported)
    let mut truncated_early: Vec<String> = Vec::new();
    let mut excluded: Vec<Value> = Vec::new();
    if let Some(s) = snapshot {
        let fp = s.get("filePath").and_then(|v| v.as_str()).unwrap_or("");
        if !fp.is_empty() && s.get("content").map(|c| !c.is_null()).unwrap_or(false) {
            if is_excluded_from_context(root, fp, false) {
                excluded.push(json!({
                    "path": fp,
                    "reason": if is_sensitive_path(fp) { "sensitive file (possible secret)" } else { "matched .gitignore" },
                }));
            } else {
                let open_text = js_string(s.get("content"));
                let len = js_len(&open_text);
                if len > 12000 {
                    let shown = format!(
                        "{}\n[…truncated {} chars — file is larger than the inclusion bound…]",
                        cap_str(&open_text, 12000),
                        len - 12000
                    );
                    push(
                        "open-file",
                        fp.to_string(),
                        &shown,
                        None,
                        None,
                        &mut sections,
                    );
                    truncated_early.push(format!("{} (open file)", fp));
                } else {
                    push(
                        "open-file",
                        fp.to_string(),
                        &open_text,
                        None,
                        None,
                        &mut sections,
                    );
                }
                if let Some(sel) = s.get("selection") {
                    if !sel.is_null() {
                        let sel_text = js_string(Some(sel));
                        let slen = js_len(&sel_text);
                        if slen > 4000 {
                            let shown = format!(
                                "{}\n[…truncated {} chars…]",
                                cap_str(&sel_text, 4000),
                                slen - 4000
                            );
                            push(
                                "selection",
                                format!("Selection in {}", fp),
                                &shown,
                                None,
                                None,
                                &mut sections,
                            );
                            truncated_early.push("selection (open file)".into());
                        } else {
                            push(
                                "selection",
                                format!("Selection in {}", fp),
                                &sel_text,
                                None,
                                None,
                                &mut sections,
                            );
                        }
                    }
                }
            }
        }
    }

    // 3b. explicit @-mentioned attachments (same bounds as open files)
    let mut attachment_sections: Vec<Value> = Vec::new();
    if let Some(s) = snapshot {
        if let Some(arr) = s.get("attachments").and_then(|a| a.as_array()) {
            for att in arr.iter().take(8) {
                let p = att.get("path").and_then(|v| v.as_str()).unwrap_or("");
                if p.is_empty() || att.get("content").map(|c| c.is_null()).unwrap_or(true) {
                    continue;
                }
                if is_excluded_from_context(root, p, false) {
                    excluded.push(json!({
                        "path": p,
                        "reason": if is_sensitive_path(p) { "sensitive file (possible secret)" } else { "matched .gitignore" },
                    }));
                    continue;
                }
                let text = js_string(att.get("content"));
                let len = js_len(&text);
                let shown = if len > 12000 {
                    truncated_early.push(format!("{} (attachment)", p));
                    format!(
                        "{}\n[…truncated {} chars — attachment is larger than the inclusion bound…]",
                        cap_str(&text, 12000),
                        len - 12000
                    )
                } else {
                    text
                };
                push(
                    "attachment",
                    p.to_string(),
                    &shown,
                    None,
                    None,
                    &mut sections,
                );
                attachment_sections.push(json!({ "path": p, "content": shown }));
            }
        }
    }
    // 4. memory (lexical, budgeted, approved records only)
    let docs = memory::memory_docs(root, false);
    let mem_query = format!("{} {}", prompt, file_path);
    let mem_res = retrieve(
        &docs,
        &mem_query,
        RetrieveOpts {
            limit: 8,
            budget_chars: 4000,
            min_score: 0.0,
            scope: None,
            use_index: false,
            now: now_ms(),
        },
    );
    let mem_items: Vec<Value> = mem_res
        .get("items")
        .and_then(|i| i.as_array())
        .cloned()
        .unwrap_or_default();
    let mut mem_inspect: Vec<Value> = Vec::new();
    if !mem_items.is_empty() {
        let mut lines = Vec::new();
        let mut ids = Vec::new();
        for m in &mem_items {
            let id = m
                .get("id")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let scope = m.get("scope").and_then(|v| v.as_str()).unwrap_or("");
            let tags = m
                .get("tags")
                .and_then(|v| v.as_array())
                .map(|a| {
                    a.iter()
                        .filter_map(|x| x.as_str())
                        .collect::<Vec<_>>()
                        .join(", ")
                })
                .unwrap_or_default();
            let text = m.get("text").and_then(|v| v.as_str()).unwrap_or("");
            let tag_part = if tags.is_empty() {
                String::new()
            } else {
                format!(" · {}", tags)
            };
            lines.push(format!("- [{}{}] {}", scope, tag_part, text));
            ids.push(id.clone());
            mem_inspect.push(json!({
                "id": id,
                "scope": scope,
                "score": m.get("score").cloned().unwrap_or(Value::Null),
                "preview": cap_str(text, 120),
            }));
        }
        push(
            "memory",
            format!("Memory ({} items)", mem_items.len()),
            &lines.join("\n"),
            Some(ids),
            None,
            &mut sections,
        );
    }

    // 5. history: fold summary marker, keep tail
    let summary_entry = history
        .iter()
        .find(|m| m.role == "system" && m.content.starts_with("Summary of earlier conversation:"));
    let hist: Vec<&Message> = history
        .iter()
        .filter(|m| m.role == "user" || m.role == "assistant")
        .collect();
    let mut dropped_history = 0usize;
    let mut history_for_model: Vec<Message> = Vec::new();
    if !hist.is_empty() {
        let keep = 16;
        let start = hist.len().saturating_sub(keep);
        dropped_history = hist.len() - (hist.len() - start).min(keep);
        let tail = &hist[start..];
        for m in tail {
            let len = js_len(&m.content);
            let content = if len > 6000 {
                format!(
                    "{}\n[…truncated {} chars…]",
                    cap_str(&m.content, 6000),
                    len - 6000
                )
            } else {
                m.content.clone()
            };
            let mut msg = (*m).clone();
            msg.content = content;
            history_for_model.push(msg);
        }
    }

    // budget enforcement: drop instruction bodies from the end first
    let mut total: usize = sections.iter().map(|s| s.tokens).sum::<usize>()
        + history_for_model
            .iter()
            .map(|h| est_tokens(&h.content))
            .sum::<usize>();
    let mut truncated: Vec<String> = truncated_early.clone();
    for s in sections.iter_mut().rev() {
        if total <= budget_tokens {
            break;
        }
        if s.kind == "instruction" {
            truncated.push(s.title.clone());
            total -= s.tokens;
            s.text = "[omitted: over context budget — open the file to include it]".into();
            s.tokens = est_tokens(&s.text);
        }
    }

    let mut system_parts = vec![
        "You are Command Code, an expert autonomous coding agent working inside a user workspace.".to_string(),
        format!("Workspace root: {}", root),
        String::new(),
        "Rules:".to_string(),
        "- Use tools to read/edit files. Prefer edit_file with exact strings over rewriting whole files.".to_string(),
        "- Edits are staged for review: propose them, the user applies or rejects.".to_string(),
        "- After edits are applied, run the relevant build/test command with bash to verify (when obvious).".to_string(),
        "- Be concise. Explain what you changed and why. Include file paths.".to_string(),
        "- Never invent file contents; read first.".to_string(),
        "- Prefer a short plan for multi-step work. When you produce an implementation plan or walkthrough for the user, save it with write_artifact (kind: implementation_plan or walkthrough).".to_string(),
        "- Delegate independent research to a subagent with invoke_subagent (agent \"research\" is read-only; named custom agents may also be used). Summarize what each subagent returned.".to_string(),
        "- Use fetch_url to read public web documentation when a task needs current external information.".to_string(),
    ];
    for s in &sections {
        match s.kind {
            "instruction" => {
                system_parts.push(String::new());
                system_parts.push(format!("## Instructions from {}\n{}", s.title, s.text));
            }
            "git" | "memory" => {
                system_parts.push(String::new());
                system_parts.push(format!("## {}\n{}", s.title, s.text));
            }
            _ => {}
        }
    }
    if let Some(se) = summary_entry {
        system_parts.push(String::new());
        system_parts.push(format!(
            "## Earlier conversation (rolling summary)\n{}",
            cap_str(&se.content, 8000)
        ));
    }
    let system = system_parts.join("\n");

    let open_file = sections
        .iter()
        .find(|s| s.kind == "open-file")
        .map(|s| json!({ "path": s.title, "content": s.text }));
    let selection = sections
        .iter()
        .find(|s| s.kind == "selection")
        .map(|s| s.text.clone());
    let attachments = attachment_sections;

    let estimated = est_tokens(&system)
        + history_for_model
            .iter()
            .map(|h| est_tokens(&h.content))
            .sum::<usize>()
        + sections
            .iter()
            .filter(|s| matches!(s.kind, "open-file" | "selection" | "attachment"))
            .map(|s| s.tokens)
            .sum::<usize>();

    let mut inspect_sections: Vec<Value> = sections
        .iter()
        .map(|s| {
            let mut o = Map::new();
            o.insert("kind".into(), json!(s.kind));
            o.insert("title".into(), json!(s.title));
            o.insert("tokens".into(), json!(s.tokens));
            o.insert("bytes".into(), json!(s.bytes));
            if let Some(items) = &s.items {
                o.insert("items".into(), json!(items));
            }
            Value::Object(o)
        })
        .collect();
    if let Some(se) = summary_entry {
        inspect_sections.push(json!({
            "kind": "history-summary",
            "title": "Rolling summary",
            "tokens": est_tokens(&se.content),
            "bytes": js_len(&se.content),
        }));
    }
    let inspect = json!({
        "budgetTokens": budget_tokens,
        "estimatedTokens": estimated,
        "sections": inspect_sections,
        "excluded": excluded,
        "truncated": truncated,
        "instructions": instructions.iter().map(|i| i.rel.clone()).collect::<Vec<_>>(),
        "memoryItems": mem_inspect,
        "historyMessages": history_for_model.len(),
        "historyDropped": dropped_history,
        "historySummaryIncluded": summary_entry.is_some(),
        "overBudget": total > budget_tokens,
    });

    BuiltContext {
        system,
        history: history_for_model,
        open_file,
        selection,
        attachments,
        inspect,
    }
}

/// Resolve `@path` mentions in a prompt into explicit file attachments.
/// Exact workspace paths win; otherwise the first matching file name is used.
/// Content is capped at 20k chars, at most 6 files. Sensitive files are still
/// resolved here and are excluded later by the context builder.
pub fn resolve_mentions(root: &str, prompt: &str) -> Vec<(String, String)> {
    let mut out: Vec<(String, String)> = Vec::new();
    let Ok(re) = Regex::new(r"(?:^|[\s(\[])\@([A-Za-z0-9_./\\-]+)") else {
        return out;
    };
    for cap in re.captures_iter(prompt).take(20) {
        if out.len() >= 6 {
            break;
        }
        let token = cap
            .get(1)
            .map(|m| m.as_str())
            .unwrap_or("")
            .trim_end_matches(['.', ',', ';', ':', ')', ']', '?', '!', '"', '\''])
            .trim_start_matches("./")
            .to_string();
        if token.is_empty()
            || token.len() > 200
            || token.contains("..")
            || token.starts_with('/')
            || token.starts_with('\\')
            || token.contains(':')
        {
            continue;
        }
        if out.iter().any(|(p, _)| p == &token) {
            continue;
        }
        let resolved = match crate::workspace::read_file(root, &token) {
            Ok(content) => Some((token.clone(), content)),
            Err(_) => search_files(root, &token, 1)
                .into_iter()
                .next()
                .and_then(|path| {
                    crate::workspace::read_file(root, &path)
                        .ok()
                        .map(|c| (path, c))
                }),
        };
        if let Some((path, content)) = resolved {
            out.push((path, cap_str(&content, 20_000)));
        }
    }
    out
}
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn context_includes_instructions_git_and_respects_sensitive_files() {
        let dir = crate::jsutil::test_dir("ccd-ctx");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("AGENTS.md"), "# rules\n- be brief\n").unwrap();
        let root = dir.display().to_string();
        let built = build_context(
            &root,
            "say hi",
            Some(&json!({ "filePath": ".env", "content": "SECRET=1" })),
            &[],
            Some(
                &json!({ "repo": true, "branch": "main", "files": [{ "code": "M", "path": "a.txt" }], "unavailable": false }),
            ),
            32_000,
        );
        assert!(built.system.contains("## Instructions from AGENTS.md"));
        assert!(built.system.contains("Branch: main"));
        let secs = built.inspect["sections"].as_array().unwrap();
        assert!(secs.iter().any(|s| s["kind"] == "instruction"));
        assert!(built.inspect["excluded"]
            .as_array()
            .unwrap()
            .iter()
            .any(|e| e["path"] == ".env"));
        assert!(!built.system.contains("SECRET=1"));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
