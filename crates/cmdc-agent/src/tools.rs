//! Agent tools (OpenAI function-calling shape) + executors. Edits are staged
//! for review; bash/run_tests require approval in Agent mode; Plan mode is
//! read-only; YOLO auto-applies (explicitly higher risk).

use cmdc_core::jsutil::cap_str;
use cmdc_core::{memory, memory_index, staging, workspace};
use serde_json::{json, Value};

pub const WRITE_TOOLS: [&str; 5] = [
    "edit_file",
    "write_file",
    "delete_file",
    "bash",
    "run_tests",
];

fn tool(name: &str, description: &str, properties: Value, required: &[&str]) -> Value {
    json!({
        "type": "function",
        "function": {
            "name": name,
            "description": description,
            "parameters": {
                "type": "object",
                "properties": properties,
                "required": required,
                "additionalProperties": true
            }
        }
    })
}

pub fn tool_defs() -> Vec<Value> {
    vec![
        tool("read_file", "Read a text file from the workspace and return its contents with line numbers.", json!({ "path": { "type": "string", "description": "Relative path inside the workspace." } }), &["path"]),
        tool("read_range", "Read a line range of a file (1-based, inclusive).", json!({ "path": { "type": "string" }, "start_line": { "type": "number" }, "end_line": { "type": "number" } }), &["path"]),
        tool("list_files", "List files in a workspace directory (recursive when recursive=true).", json!({ "path": { "type": "string" }, "recursive": { "type": "boolean" } }), &[]),
        tool("search_files", "Search the workspace for files whose path contains a query.", json!({ "query": { "type": "string" } }), &["query"]),
        tool("grep", "Search file contents for a literal string. Returns matching lines.", json!({ "query": { "type": "string" }, "path": { "type": "string" } }), &["query"]),
        tool("edit_file", "Propose replacing an exact string in a file (must match exactly once unless replace_all). Staged for review.", json!({ "path": { "type": "string" }, "old_string": { "type": "string" }, "new_string": { "type": "string" }, "replace_all": { "type": "boolean" } }), &["path", "old_string", "new_string"]),
        tool("write_file", "Propose creating or overwriting a whole file (staged for review).", json!({ "path": { "type": "string" }, "content": { "type": "string" } }), &["path", "content"]),
        tool("delete_file", "Propose deleting a file (staged for review).", json!({ "path": { "type": "string" } }), &["path"]),
        tool("bash", "Run a shell command in the workspace (PowerShell on Windows, bash elsewhere). Use for builds, tests, git, etc. Output is truncated.", json!({ "command": { "type": "string" }, "timeout_ms": { "type": "number" } }), &["command"]),
        tool("run_tests", "Discover and run the project test command (package.json test script, Makefile, pytest, go test). Requires approval like bash.", json!({ "timeout_ms": { "type": "number" } }), &[]),
        tool("diagnostics", "Read-only workspace diagnostics: package scripts, JSON validity of project config files, pending staged edits. No shell.", json!({}), &[]),
        tool("git_status", "Show git branch, changed files (porcelain) and recent commits.", json!({}), &[]),
        tool("git_diff", "Show the git diff for a path (default: whole workspace).", json!({ "path": { "type": "string" } }), &[]),
        tool("memory_search", "Search approved project/user memory for relevant facts.", json!({ "query": { "type": "string" } }), &["query"]),
        tool("memory_suggest", "Suggest a memory for the user to approve (does NOT save it as a record directly).", json!({ "text": { "type": "string" }, "tags": { "type": "array", "items": { "type": "string" } } }), &["text"]),
    ]
}

pub fn validate_tool_args(name: &str, args: &Value) -> Result<(), String> {
    let Some(o) = args.as_object() else {
        return Err(format!("{}: arguments must be an object", name));
    };
    let need: &[&str] = match name {
        "read_file" => &["path"],
        "read_range" => &["path"],
        "search_files" => &["query"],
        "grep" => &["query"],
        "edit_file" => &["path", "old_string", "new_string"],
        "write_file" => &["path", "content"],
        "delete_file" => &["path"],
        "bash" => &["command"],
        "memory_search" => &["query"],
        "memory_suggest" => &["text"],
        _ => &[],
    };
    for n in need {
        match o.get(*n) {
            Some(v) if !v.is_null() => {}
            _ => return Err(format!("{} requires argument '{}'", name, n)),
        }
    }
    if name == "write_file" {
        if let Some(c) = o.get("content") {
            if !c.is_string() {
                return Err("write_file requires 'content' to be a string".into());
            }
        }
    }
    Ok(())
}

#[derive(Debug, Clone)]
pub enum Decision {
    Approved,
    Denied(String),
}

#[derive(Debug, Clone)]
pub struct ApprovalRequest {
    pub kind: String, // edit | shell
    pub summary: String,
    pub path: Option<String>,
    pub before: Option<String>,
    pub after: Option<String>,
    pub command: Option<String>,
    pub stage_id: Option<String>,
}

pub trait Approver: Send {
    fn approve(&mut self, request: &ApprovalRequest) -> Decision;
}

/// Auto-approver for YOLO/selftest.
pub struct AutoApprover;
impl Approver for AutoApprover {
    fn approve(&mut self, _request: &ApprovalRequest) -> Decision {
        Decision::Approved
    }
}

/// Deny-all approver for tests (exercises rejection paths).
pub struct DenyApprover;
impl Approver for DenyApprover {
    fn approve(&mut self, _request: &ApprovalRequest) -> Decision {
        Decision::Denied("denied by test".into())
    }
}

#[derive(Debug, Clone)]
pub struct ToolOutcome {
    pub ok: bool,
    pub output: String,
    pub changed_files: Vec<String>,
}

fn out(ok: bool, output: String) -> ToolOutcome {
    ToolOutcome {
        ok,
        output,
        changed_files: vec![],
    }
}

fn truncate(s: &str, max: usize) -> String {
    if s.len() > max {
        format!("{}\n…[truncated {} chars]", cap_str(s, max), s.len() - max)
    } else {
        s.to_string()
    }
}

fn arg_str<'a>(args: &'a Value, name: &str) -> Option<&'a str> {
    args.get(name).and_then(|v| v.as_str())
}

fn arg_num(args: &Value, name: &str, fallback: f64) -> f64 {
    args.get(name).and_then(|v| v.as_f64()).unwrap_or(fallback)
}

/// Summarize a tool call for the UI (mirrors the original summarize()).
pub fn summarize_tool(name: &str, args: &Value) -> String {
    let p = arg_str(args, "path").unwrap_or("");
    match name {
        "read_file" => format!("Read {}", p),
        "read_range" => format!(
            "Read {}:{}-{}",
            p,
            arg_num(args, "start_line", 1.0),
            arg_str(args, "end_line").unwrap_or("")
        ),
        "list_files" => format!("List {}", if p.is_empty() { "." } else { p }),
        "search_files" => format!("Find files: {}", arg_str(args, "query").unwrap_or("")),
        "grep" => format!("Grep \"{}\"", arg_str(args, "query").unwrap_or("")),
        "edit_file" => format!("Edit {}", p),
        "write_file" => format!("Write {}", p),
        "delete_file" => format!("Delete {}", p),
        "bash" => format!(
            "Run: {}",
            cap_str(arg_str(args, "command").unwrap_or(""), 120)
        ),
        "run_tests" => "Run tests".into(),
        "diagnostics" => "Diagnostics".into(),
        "git_status" => "Git status".into(),
        "git_diff" => format!("Git diff {}", p),
        "memory_search" => format!("Memory: {}", arg_str(args, "query").unwrap_or("")),
        "memory_suggest" => "Memory suggestion".into(),
        _ => name.to_string(),
    }
}

/// Execute one tool call. `mode` is plan | agent | yolo. `approver` is needed
/// for write/shell tools in Agent mode.
pub fn execute_tool(
    root: &str,
    mode: &str,
    run_id: &str,
    session_id: Option<&str>,
    name: &str,
    args: &Value,
    approver: &mut dyn Approver,
) -> ToolOutcome {
    if let Err(e) = validate_tool_args(name, args) {
        return out(false, format!("Error: {}", e));
    }
    let is_write = WRITE_TOOLS.contains(&name);
    if mode == "plan" && is_write {
        return out(
            false,
            format!("Error: {} is not available in Plan mode (read-only).", name),
        );
    }
    match name {
        "read_file" => match workspace::read_file(root, arg_str(args, "path").unwrap_or("")) {
            Ok(text) => {
                let numbered: Vec<String> = text
                    .lines()
                    .take(4000)
                    .enumerate()
                    .map(|(i, l)| format!("{:>5}  {}", i + 1, l))
                    .collect();
                out(true, truncate(&numbered.join("\n"), 60_000))
            }
            Err(e) => out(false, format!("Error: {}", e)),
        },
        "read_range" => match workspace::read_range(
            root,
            arg_str(args, "path").unwrap_or(""),
            arg_num(args, "start_line", 1.0) as usize,
            arg_num(args, "end_line", 0.0) as usize,
        ) {
            Ok(v) => out(
                true,
                v.get("content")
                    .and_then(|c| c.as_str())
                    .unwrap_or("")
                    .to_string(),
            ),
            Err(e) => out(false, format!("Error: {}", e)),
        },
        "list_files" => {
            let sub = arg_str(args, "path").unwrap_or("");
            let recursive = args
                .get("recursive")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let wt = workspace::walk_tree(root, sub);
            let mut lines: Vec<String> = Vec::new();
            fn walk(nodes: &[Value], prefix: &str, lines: &mut Vec<String>, limit: usize) {
                for n in nodes {
                    if lines.len() >= limit {
                        return;
                    }
                    let name = n.get("name").and_then(|x| x.as_str()).unwrap_or("");
                    let is_dir = n.get("type").and_then(|x| x.as_str()) == Some("dir");
                    lines.push(format!(
                        "{} {}{}",
                        if is_dir { "[dir]" } else { "[file]" },
                        prefix,
                        name
                    ));
                    if is_dir {
                        if let Some(children) = n.get("children").and_then(|c| c.as_array()) {
                            walk(children, &format!("{}{}/", prefix, name), lines, limit);
                        }
                    }
                }
            }
            if recursive {
                if let Some(arr) = wt.get("tree").and_then(|t| t.as_array()) {
                    walk(arr, "", &mut lines, 400);
                }
            } else if let Some(arr) = wt.get("tree").and_then(|t| t.as_array()) {
                for n in arr.iter().take(400) {
                    let name = n.get("name").and_then(|x| x.as_str()).unwrap_or("");
                    let is_dir = n.get("type").and_then(|x| x.as_str()) == Some("dir");
                    lines.push(format!(
                        "{} {}",
                        if is_dir { "[dir]" } else { "[file]" },
                        name
                    ));
                }
            }
            if lines.is_empty() {
                out(true, "(empty directory)".into())
            } else {
                out(true, truncate(&lines.join("\n"), 30_000))
            }
        }
        "search_files" => {
            let q = arg_str(args, "query").unwrap_or("");
            let files = workspace::search_files(root, q, 50);
            if files.is_empty() {
                out(true, "No matching files.".into())
            } else {
                out(true, files.join("\n"))
            }
        }
        "grep" => {
            let q = arg_str(args, "query").unwrap_or("");
            let sub = arg_str(args, "path").filter(|s| !s.is_empty());
            let matches = workspace::grep_files(root, q, sub, 100);
            if matches.is_empty() {
                out(true, "No matches.".into())
            } else {
                let lines: Vec<String> = matches
                    .iter()
                    .map(|m| {
                        format!(
                            "{}:{}: {}",
                            m["path"].as_str().unwrap_or(""),
                            m["line"].as_i64().unwrap_or(0),
                            m["text"].as_str().unwrap_or("")
                        )
                    })
                    .collect();
                out(true, truncate(&lines.join("\n"), 30_000))
            }
        }
        "edit_file" | "write_file" | "delete_file" => {
            let path = arg_str(args, "path").unwrap_or("").to_string();
            if path.is_empty() {
                return out(false, "Error: path is required".into());
            }
            let before = match workspace::safe_resolve_real(root, &path) {
                Ok(abs) => std::fs::read_to_string(&abs).unwrap_or_default(),
                Err(e) => return out(false, format!("Error: {}", e)),
            };
            let after = match name {
                "write_file" => arg_str(args, "content").unwrap_or("").to_string(),
                "delete_file" => String::new(),
                _ => {
                    let old = arg_str(args, "old_string").unwrap_or("");
                    let new = arg_str(args, "new_string").unwrap_or("");
                    if old.is_empty() {
                        return out(false, "Error: old_string must not be empty".into());
                    }
                    let count = before.matches(old).count();
                    let replace_all = args
                        .get("replace_all")
                        .and_then(|v| v.as_bool())
                        .unwrap_or(false);
                    if count == 0 {
                        return out(
                            false,
                            format!(
                                "Error: old_string not found in {}. Read the file first.",
                                path
                            ),
                        );
                    }
                    if count > 1 && !replace_all {
                        return out(false, format!("Error: old_string matches {} times in {} (use replace_all or a larger unique string).", count, path));
                    }
                    if replace_all {
                        before.replace(old, new)
                    } else {
                        before.replacen(old, new, 1)
                    }
                }
            };
            let stage = match staging::create_stage(
                root,
                Some(run_id),
                session_id,
                &path,
                name,
                &before,
                &after,
            ) {
                Ok(s) => s,
                Err(e) => return out(false, format!("Error: {}", e)),
            };
            let stage_id = stage["id"].as_str().unwrap_or("").to_string();
            let hunks = stage["add"].as_i64().unwrap_or(0);
            let dels = stage["del"].as_i64().unwrap_or(0);
            if mode == "yolo" {
                return match staging::apply_stage(root, &stage_id) {
                    Ok(_) => ToolOutcome {
                        ok: true,
                        output: format!("Applied {} to {} (+{} -{}).", name, path, hunks, dels),
                        changed_files: vec![path],
                    },
                    Err(e) => out(false, format!("Error applying {}: {}", path, e)),
                };
            }
            let req = ApprovalRequest {
                kind: "edit".into(),
                summary: format!("{} {} (+{} -{})", name, path, hunks, dels),
                path: Some(path.clone()),
                before: Some(before),
                after: Some(after),
                command: None,
                stage_id: Some(stage_id.clone()),
            };
            let decision = approver.approve(&req);
            match decision {
                Decision::Approved => match staging::apply_stage(root, &stage_id) {
                    Ok(_) => ToolOutcome {
                        ok: true,
                        output: format!("Applied {} to {} (approved).", name, path),
                        changed_files: vec![path],
                    },
                    Err(e) => out(false, format!("Error applying {}: {}", path, e)),
                },
                Decision::Denied(reason) => {
                    staging::reject_stage(root, &stage_id);
                    out(
                        false,
                        format!(
                            "User rejected the proposed {} on {}. ({})",
                            name, path, reason
                        ),
                    )
                }
            }
        }
        "bash" => {
            let command = arg_str(args, "command").unwrap_or("").to_string();
            if mode != "yolo" {
                let req = ApprovalRequest {
                    kind: "shell".into(),
                    summary: format!("Run: {}", cap_str(&command, 120)),
                    path: None,
                    before: None,
                    after: None,
                    command: Some(command.clone()),
                    stage_id: None,
                };
                let decision = approver.approve(&req);
                if let Decision::Denied(reason) = decision {
                    return out(
                        false,
                        format!("User rejected running the command. ({})", reason),
                    );
                }
            }
            let timeout = arg_num(args, "timeout_ms", 120_000.0).max(1000.0) as u64;
            let r = workspace::run_shell(root, &command, timeout);
            let code = r["code"].as_i64().unwrap_or(-1);
            let stdout = r["stdout"].as_str().unwrap_or("");
            let stderr = r["stderr"].as_str().unwrap_or("");
            let mut msg = format!("exit {}", code);
            if r["timedOut"].as_bool().unwrap_or(false) {
                msg.push_str(" (timed out)");
            }
            if !stdout.is_empty() {
                msg.push('\n');
                msg.push_str(stdout);
            }
            if !stderr.is_empty() {
                msg.push_str("\n[stderr]\n");
                msg.push_str(stderr);
            }
            out(code == 0, truncate(&msg, 30_000))
        }
        "run_tests" => {
            let (cmd, source) = workspace::discover_test_command(root);
            if cmd.is_empty() {
                return out(false, format!("No test command discovered ({}).", source));
            }
            if mode != "yolo" {
                let req = ApprovalRequest {
                    kind: "shell".into(),
                    summary: format!("Run tests: {}", cmd),
                    path: None,
                    before: None,
                    after: None,
                    command: Some(cmd.clone()),
                    stage_id: None,
                };
                let decision = approver.approve(&req);
                if let Decision::Denied(reason) = decision {
                    return out(false, format!("User rejected running tests. ({})", reason));
                }
            }
            let timeout = arg_num(args, "timeout_ms", 300_000.0).max(1000.0) as u64;
            let r = workspace::run_shell(root, &cmd, timeout);
            let code = r["code"].as_i64().unwrap_or(-1);
            let stdout = r["stdout"].as_str().unwrap_or("");
            let stderr = r["stderr"].as_str().unwrap_or("");
            let msg = format!(
                "command: {} ({})\nexit {}\n{}{}",
                cmd,
                source,
                code,
                stdout,
                if stderr.is_empty() {
                    String::new()
                } else {
                    format!("\n[stderr]\n{}", stderr)
                }
            );
            out(code == 0, truncate(&msg, 30_000))
        }
        "diagnostics" => {
            let mut lines: Vec<String> = Vec::new();
            let pkg = std::path::Path::new(root).join("package.json");
            if let Some(raw) = cmdc_core::store::read_capped(&pkg, 512 * 1024) {
                match serde_json::from_str::<Value>(&raw) {
                    Ok(v) => {
                        let scripts = v
                            .get("scripts")
                            .and_then(|s| s.as_object())
                            .cloned()
                            .unwrap_or_default();
                        lines.push(format!(
                            "package.json: valid JSON, {} scripts",
                            scripts.len()
                        ));
                        for (k, val) in scripts {
                            lines.push(format!("  script {}: {}", k, val.as_str().unwrap_or("")));
                        }
                    }
                    Err(e) => lines.push(format!("package.json: INVALID JSON ({})", e)),
                }
            } else {
                lines.push("package.json: not present".into());
            }
            let ts = std::path::Path::new(root).join("tsconfig.json");
            if let Some(raw) = cmdc_core::store::read_capped(&ts, 256 * 1024) {
                match serde_json::from_str::<Value>(&raw) {
                    Ok(_) => lines.push("tsconfig.json: valid JSON".into()),
                    Err(e) => lines.push(format!("tsconfig.json: INVALID JSON ({})", e)),
                }
            }
            let pending = staging::list_pending(root).len();
            lines.push(format!("pending staged edits: {}", pending));
            out(true, lines.join("\n"))
        }
        "git_status" => {
            let s = workspace::git_status(root);
            out(true, serde_json::to_string_pretty(&s).unwrap_or_default())
        }
        "git_diff" => {
            let path = arg_str(args, "path").filter(|s| !s.is_empty());
            let d = workspace::git_diff(root, path);
            if d["available"].as_bool().unwrap_or(false) {
                out(true, truncate(d["diff"].as_str().unwrap_or(""), 30_000))
            } else {
                out(
                    false,
                    format!(
                        "Error: {}",
                        d["error"].as_str().unwrap_or("git diff unavailable")
                    ),
                )
            }
        }
        "memory_search" => {
            let q = arg_str(args, "query").unwrap_or("");
            let docs = memory::memory_docs(root, false);
            let res = memory_index::retrieve(
                &docs,
                q,
                memory_index::RetrieveOpts {
                    limit: 5,
                    budget_chars: 4000,
                    ..Default::default()
                },
            );
            let items = res["items"].as_array().cloned().unwrap_or_default();
            if items.is_empty() {
                out(true, "No relevant memory.".into())
            } else {
                let lines: Vec<String> = items
                    .iter()
                    .map(|m| {
                        format!(
                            "[{} · {}] {}",
                            m["scope"].as_str().unwrap_or(""),
                            m["type"].as_str().unwrap_or(""),
                            m["text"].as_str().unwrap_or("")
                        )
                    })
                    .collect();
                out(true, lines.join("\n"))
            }
        }
        "memory_suggest" => {
            let text = arg_str(args, "text").unwrap_or("");
            let tags = args.get("tags").cloned().unwrap_or(json!([]));
            match memory::add_candidate(
                text,
                "project",
                root,
                &json!({ "type": "fact", "tags": tags, "source": "agent-suggestion", "provenance": "agent" }),
            ) {
                Ok((cand, dup)) => {
                    let id = cand["id"].as_str().unwrap_or("");
                    out(
                        true,
                        format!(
                            "Memory suggestion recorded ({}), awaiting user approval: {}",
                            if dup { "deduped" } else { "new" },
                            id
                        ),
                    )
                }
                Err(e) => out(false, format!("Error: {}", e)),
            }
        }
        _ => out(false, format!("Error: unknown tool: {}", name)),
    }
}
