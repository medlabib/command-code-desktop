//! Agent tools (OpenAI function-calling shape) + executors. Edits are staged
//! for review; bash/run_tests require approval in Agent mode; Plan mode is
//! read-only; YOLO auto-applies (explicitly higher risk).

use cmdc_browser::{Browser, BrowserConfig};
use cmdc_core::jsutil::cap_str;
use cmdc_core::{artifacts, checkpoints, memory, memory_index, staging, workspace};
use serde_json::{json, Value};
use std::sync::{Mutex, OnceLock};

pub const WRITE_TOOLS: [&str; 7] = [
    "edit_file",
    "write_file",
    "delete_file",
    "bash",
    "run_tests",
    "browser_click",
    "browser_type",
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
        tool("browser_open", "Open a URL in a headless Chrome/Edge browser and return the page text, title and console errors. Read-only web automation.", json!({ "url": { "type": "string", "description": "http(s) or data: URL to open" } }), &["url"]),
        tool("browser_snapshot", "Return the current browser page: URL, title, visible text (bounded), and buffered console errors.", json!({}), &[]),
        tool("browser_click", "Click an element in the browser by CSS selector (side-effecting; requires approval in Agent mode, blocked in Plan).", json!({ "selector": { "type": "string" } }), &["selector"]),
        tool("browser_type", "Type text into an input/textarea/contenteditable in the browser by CSS selector (side-effecting; requires approval, blocked in Plan).", json!({ "selector": { "type": "string" }, "text": { "type": "string" } }), &["selector", "text"]),
        tool("browser_screenshot", "Capture a PNG screenshot of the current browser page. Returns the saved file path.", json!({ "path": { "type": "string", "description": "Optional output path inside the workspace; defaults to .cmd-ui/screenshots/" } }), &[]),
        tool("browser_close", "Close the shared headless browser and free its profile.", json!({}), &[]),
        tool("use_skill", "Load the full instructions of an available skill by name (see the Skills catalog in the system prompt).", json!({ "name": { "type": "string" } }), &["name"]),        tool("read_file", "Read a text file from the workspace and return its contents with line numbers.", json!({ "path": { "type": "string", "description": "Relative path inside the workspace." } }), &["path"]),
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
        tool("memory_suggest", "Suggest a memory for the user to approve (does NOT save it as a record directly).", json!({ "text": { "type": "string" }, "tags": { "type": "array", "items": { "type": "string" } } }), &["text"]),        tool("invoke_subagent", "Delegate an independent task to a subagent with a clean context. Use agent=\"research\" for read-only codebase research, a custom agent name from the available subagents list, or omit agent for a general subagent. The subagent returns a concise report and its token usage counts toward the run.", json!({ "agent": { "type": "string" }, "prompt": { "type": "string", "description": "Task for the subagent." }, "description": { "type": "string" } }), &["prompt"]),
        tool("invoke_subagents", "Run up to 4 read-only subagents in parallel on independent research tasks (each gets a clean context). Returns one combined report; token usage merges into the run.", json!({ "tasks": { "type": "array", "items": { "type": "object", "properties": { "agent": { "type": "string" }, "prompt": { "type": "string" } }, "required": ["prompt"] } } }), &["tasks"]),
        tool("fetch_url", "Fetch a public web page over http/https and return its visible text (bounded).", json!({ "url": { "type": "string" }, "max_chars": { "type": "number" } }), &["url"]),
        tool("write_artifact", "Save a reviewable deliverable (implementation plan, walkthrough, note, review) for the user in the Artifacts view. Re-writing the same kind+title in one run updates it.", json!({ "kind": { "type": "string" }, "title": { "type": "string" }, "content": { "type": "string" } }), &["title", "content"]),
    ]
}

pub fn validate_tool_args(name: &str, args: &Value) -> Result<(), String> {
    let Some(o) = args.as_object() else {
        return Err(format!("{}: arguments must be an object", name));
    };
    if name == "invoke_subagents" {
        let tasks = o
            .get("tasks")
            .and_then(|t| t.as_array())
            .cloned()
            .unwrap_or_default();
        if tasks.is_empty() || tasks.len() > 4 {
            return Err("invoke_subagents requires 1 to 4 tasks".into());
        }
        for (i, t) in tasks.iter().enumerate() {
            let prompt = t
                .get("prompt")
                .and_then(|p| p.as_str())
                .unwrap_or("")
                .trim();
            if prompt.is_empty() {
                return Err(format!(
                    "invoke_subagents task {} requires a non-empty prompt",
                    i + 1
                ));
            }
        }
    }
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
        "invoke_subagent" => &["prompt"],
        "invoke_subagents" => &["tasks"],
        "browser_open" => &["url"],
        "browser_click" => &["selector"],
        "browser_type" => &["selector", "text"],
        "browser_snapshot" => &[],
        "browser_screenshot" => &[],
        "browser_close" => &[],
        "use_skill" => &["name"],
        "fetch_url" => &["url"],
        "write_artifact" => &["title", "content"],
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
    /// Approve only the listed hunk indices of a staged edit.
    ApprovedHunks(Vec<usize>),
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
        "invoke_subagent" => format!(
            "Subagent {}: {}",
            arg_str(args, "agent").unwrap_or("general"),
            cap_str(arg_str(args, "prompt").unwrap_or(""), 80)
        ),
        "invoke_subagents" => format!(
            "Subagents: {} parallel task(s)",
            args.get("tasks")
                .and_then(|t| t.as_array())
                .map(|a| a.len())
                .unwrap_or(0)
        ),
        "fetch_url" => format!("Fetch {}", cap_str(arg_str(args, "url").unwrap_or(""), 100)),
        "write_artifact" => format!(
            "Artifact: {}",
            cap_str(arg_str(args, "title").unwrap_or(""), 80)
        ),
        "browser_open" => format!(
            "Browser open {}",
            cap_str(arg_str(args, "url").unwrap_or(""), 80)
        ),
        "browser_snapshot" => "Browser snapshot".into(),
        "browser_click" => format!("Browser click {}", arg_str(args, "selector").unwrap_or("")),
        "browser_type" => format!(
            "Browser type into {}",
            arg_str(args, "selector").unwrap_or("")
        ),
        "browser_screenshot" => "Browser screenshot".into(),
        "browser_close" => "Browser close".into(),
        "use_skill" => format!("Skill: {}", arg_str(args, "name").unwrap_or("")),
        _ => name.to_string(),
    }
}

fn fetch_url_text(url: &str, max_chars: usize) -> Result<String, String> {
    use std::io::Read;
    let u = url.trim();
    if !(u.starts_with("http://") || u.starts_with("https://")) {
        return Err("url must start with http:// or https://".into());
    }
    let client = reqwest::blocking::Client::builder()
        .connect_timeout(std::time::Duration::from_secs(10))
        .timeout(std::time::Duration::from_secs(25))
        .user_agent("CommandCodeDesktop/0.1 (+local)")
        .build()
        .map_err(|e| format!("http client error: {}", e))?;
    let resp = client
        .get(u)
        .send()
        .map_err(|e| format!("network error: {}", e))?;
    let status = resp.status();
    let ctype = resp
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_lowercase();
    let mut body = String::new();
    resp.take(1_500_000)
        .read_to_string(&mut body)
        .map_err(|e| format!("read error: {}", e))?;
    if !status.is_success() {
        return Err(format!(
            "HTTP {}: {}",
            status.as_u16(),
            cap_str(body.trim(), 200)
        ));
    }
    let text = if ctype.contains("html") {
        html_to_text(&body)
    } else {
        body
    };
    let total = text.chars().count();
    let mut out: String = text.trim().chars().take(max_chars).collect();
    if total > max_chars {
        out.push_str("\n…[truncated]");
    }
    Ok(out)
}

fn html_to_text(html: &str) -> String {
    let lower = html.to_lowercase();
    let mut out = String::new();
    let mut i = 0usize;
    while i < html.len() {
        let rest = &html[i..];
        if rest.starts_with('<') {
            if let Some(end_rel) = rest.find('>') {
                let tag_end = i + end_rel;
                let tag = &lower[i..=tag_end];
                let name: String = tag
                    .trim_start_matches('<')
                    .trim_start_matches('/')
                    .chars()
                    .take_while(|c| c.is_ascii_alphanumeric())
                    .collect();
                if name == "script" || name == "style" {
                    let close = format!("</{}", name);
                    if let Some(close_rel) = lower[tag_end + 1..].find(&close) {
                        let after_open = tag_end + 1 + close_rel;
                        if let Some(gt) = lower[after_open..].find('>') {
                            i = after_open + gt + 1;
                            continue;
                        }
                    }
                    i = tag_end + 1;
                    continue;
                }
                if matches!(
                    name.as_str(),
                    "br" | "p"
                        | "div"
                        | "li"
                        | "tr"
                        | "h1"
                        | "h2"
                        | "h3"
                        | "h4"
                        | "h5"
                        | "h6"
                        | "section"
                        | "article"
                        | "title"
                        | "pre"
                        | "blockquote"
                ) {
                    out.push('\n');
                }
                i = tag_end + 1;
                continue;
            }
        }
        if rest.starts_with("&amp;") {
            out.push('&');
            i += 5;
            continue;
        }
        if rest.starts_with("&lt;") {
            out.push('<');
            i += 4;
            continue;
        }
        if rest.starts_with("&gt;") {
            out.push('>');
            i += 4;
            continue;
        }
        if rest.starts_with("&quot;") {
            out.push('"');
            i += 6;
            continue;
        }
        if rest.starts_with("&#39;") || rest.starts_with("&apos;") {
            out.push('\'');
            i += 5;
            continue;
        }
        if rest.starts_with("&nbsp;") {
            out.push(' ');
            i += 6;
            continue;
        }
        if let Some(ch) = rest.chars().next() {
            out.push(ch);
            i += ch.len_utf8();
        } else {
            break;
        }
    }
    let mut lines: Vec<String> = Vec::new();
    for line in out.split('\n') {
        let t = line.split_whitespace().collect::<Vec<_>>().join(" ");
        if !t.is_empty() {
            lines.push(t);
        }
    }
    lines.join("\n")
}

static BROWSER: OnceLock<Mutex<Option<Browser>>> = OnceLock::new();
fn browser_slot() -> &'static Mutex<Option<Browser>> {
    BROWSER.get_or_init(|| Mutex::new(None))
}
fn with_browser(f: impl FnOnce(&mut Browser) -> Result<String, String>) -> ToolOutcome {
    let result = {
        let mut guard = match browser_slot().lock() {
            Ok(g) => g,
            Err(_) => return out(false, "browser lock poisoned".to_string()),
        };
        if guard.is_none() {
            match Browser::launch(BrowserConfig::default()) {
                Ok(b) => *guard = Some(b),
                Err(e) => return out(false, format!("browser launch failed: {}", e)),
            }
        }
        let b = guard.as_mut().expect("browser present");
        f(b)
    };
    match result {
        Ok(text) => out(true, text),
        Err(e) => out(false, format!("browser error: {}", e)),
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
            let applied_content = |root: &str, path: &str, before: &str, after: &str| -> String {
                if before == after {
                    after.to_string()
                } else {
                    workspace::safe_resolve_real(root, path)
                        .ok()
                        .and_then(|abs| std::fs::read_to_string(abs).ok())
                        .unwrap_or_else(|| after.to_string())
                }
            };
            if mode == "yolo" {
                return match staging::apply_stage(root, &stage_id) {
                    Ok(_) => {
                        let actual = applied_content(root, &path, &before, &after);
                        checkpoints::record(
                            root,
                            Some(run_id),
                            session_id,
                            Some(&stage_id),
                            &path,
                            &before,
                            &actual,
                        );
                        ToolOutcome {
                            ok: true,
                            output: format!("Applied {} to {} (+{} -{}).", name, path, hunks, dels),
                            changed_files: vec![path],
                        }
                    }
                    Err(e) => out(false, format!("Error applying {}: {}", path, e)),
                };
            }
            let req = ApprovalRequest {
                kind: "edit".into(),
                summary: format!("{} {} (+{} -{})", name, path, hunks, dels),
                path: Some(path.clone()),
                before: Some(before.clone()),
                after: Some(after.clone()),
                command: None,
                stage_id: Some(stage_id.clone()),
            };
            let decision = approver.approve(&req);
            match decision {
                Decision::Approved => match staging::apply_stage(root, &stage_id) {
                    Ok(_) => {
                        checkpoints::record(
                            root,
                            Some(run_id),
                            session_id,
                            Some(&stage_id),
                            &path,
                            &before,
                            &after,
                        );
                        ToolOutcome {
                            ok: true,
                            output: format!("Applied {} to {} (approved).", name, path),
                            changed_files: vec![path],
                        }
                    }
                    Err(e) => out(false, format!("Error applying {}: {}", path, e)),
                },
                Decision::ApprovedHunks(indices) => {
                    match staging::apply_stage_hunks(root, &stage_id, &indices) {
                        Ok(stage_after) => {
                            let actual = applied_content(root, &path, &before, &after);
                            checkpoints::record(
                                root,
                                Some(run_id),
                                session_id,
                                Some(&stage_id),
                                &path,
                                &before,
                                &actual,
                            );
                            let accepted = stage_after
                                .get("acceptedHunks")
                                .and_then(|a| a.as_array())
                                .map(|a| a.len())
                                .unwrap_or(0);
                            let total = stage_after
                                .get("hunks")
                                .and_then(|h| h.as_array())
                                .map(|a| a.len())
                                .unwrap_or(0);
                            let status = stage_after
                                .get("status")
                                .and_then(|s| s.as_str())
                                .unwrap_or("partial");
                            let ok = status != "rejected";
                            ToolOutcome {
                                ok,
                                output: format!(
                                    "Applied {} of {} hunks to {} ({}).",
                                    accepted, total, path, status
                                ),
                                changed_files: if ok { vec![path] } else { vec![] },
                            }
                        }
                        Err(e) => out(false, format!("Error applying hunks to {}: {}", path, e)),
                    }
                }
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
        "invoke_subagents" => out(
            false,
            "Error: invoke_subagents is handled by the agent loop, not as a direct tool call."
                .into(),
        ),
        "invoke_subagent" => out(
            false,
            "Error: invoke_subagent is handled by the agent loop, not as a direct tool call."
                .into(),
        ),
        "fetch_url" => {
            let url = arg_str(args, "url").unwrap_or("");
            let max_chars = arg_num(args, "max_chars", 20_000.0).clamp(500.0, 60_000.0) as usize;
            match fetch_url_text(url, max_chars) {
                Ok(text) => out(true, text),
                Err(e) => out(false, format!("Error: {}", e)),
            }
        }
        "write_artifact" => {
            let kind = arg_str(args, "kind").unwrap_or("note");
            let title = arg_str(args, "title").unwrap_or("");
            let content = arg_str(args, "content").unwrap_or("");
            match artifacts::create(root, kind, title, content, Some(run_id), None, session_id, "agent") {
                Ok(rec) => out(
                    true,
                    format!(
                        "Saved artifact {} (kind {}): {}. The user can review it in the Artifacts view.",
                        rec["id"].as_str().unwrap_or(""),
                        rec["kind"].as_str().unwrap_or("note"),
                        rec["title"].as_str().unwrap_or("")
                    ),
                ),
                Err(e) => out(false, format!("Error: {}", e)),
            }
        }
        other if other.starts_with("mcp__") => {
            if mode == "plan" {
                out(
                    false,
                    format!("MCP tool {} is not available in Plan mode.", other),
                )
            } else {
                match cmdc_ext::mcp::call(root, other, args) {
                    Ok(text) => out(true, text),
                    Err(e) => out(false, format!("MCP error: {}", e)),
                }
            }
        }
        "use_skill" => {
            let skills = cmdc_ext::skills::discover(root);
            let name = arg_str(args, "name").unwrap_or("");
            match cmdc_ext::skills::find(&skills, name) {
                Some(s) => out(true, format!("# Skill: {}\n\n{}", s.name, s.body)),
                None => out(
                    false,
                    format!(
                        "Unknown skill: {}. Available: {}",
                        name,
                        skills
                            .iter()
                            .map(|s| s.name.as_str())
                            .collect::<Vec<_>>()
                            .join(", ")
                    ),
                ),
            }
        }
        "browser_open" => with_browser(|b| {
            let url = arg_str(args, "url").unwrap_or("");
            b.open(url)?;
            let snap = b.snapshot()?;
            Ok(format!(
                "Opened {}\nTitle: {}\n\n{}{}",
                snap.url,
                snap.title,
                cap_str(&snap.text, 12000),
                if snap.console.is_empty() {
                    String::new()
                } else {
                    format!("\n\nConsole:\n{}", snap.console.join("\n"))
                }
            ))
        }),
        "browser_snapshot" => with_browser(|b| {
            let s = b.snapshot()?;
            Ok(format!(
                "URL: {}\nTitle: {}\n\n{}{}",
                s.url,
                s.title,
                cap_str(&s.text, 16000),
                if s.console.is_empty() {
                    String::new()
                } else {
                    format!("\n\nConsole:\n{}", s.console.join("\n"))
                }
            ))
        }),
        "browser_click" => with_browser(|b| {
            b.click(arg_str(args, "selector").unwrap_or(""))
                .map(|_| "clicked".to_string())
        }),
        "browser_type" => with_browser(|b| {
            b.type_text(
                arg_str(args, "selector").unwrap_or(""),
                arg_str(args, "text").unwrap_or(""),
            )
            .map(|_| "typed".to_string())
        }),
        "browser_screenshot" => with_browser(|b| {
            let path = match arg_str(args, "path") {
                Some(p) if !p.trim().is_empty() => workspace::safe_resolve_real(root, p)?,
                _ => {
                    let dir = cmdc_core::store::cmd_ui_dir(root).join("screenshots");
                    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
                    dir.join(format!("shot-{}.png", cmdc_core::jsutil::rand_hex(4)))
                }
            };
            b.screenshot(&path)?;
            Ok(format!("Screenshot saved to {}", path.display()))
        }),
        "browser_close" => {
            if let Ok(mut g) = browser_slot().lock() {
                if let Some(b) = g.take() {
                    b.close();
                }
            }
            out(true, "browser closed".to_string())
        }
        _ => out(false, format!("Error: unknown tool: {}", name)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn html_to_text_strips_scripts_styles_and_tags() {
        let html = "<html><head><style>x{color:red}</style><script>bad()</script></head><body><h1>Title &amp; more</h1><p>Hello <b>world</b></p><ul><li>one</li><li>two</li></ul></body></html>";
        let text = html_to_text(html);
        assert!(!text.contains("bad()"));
        assert!(!text.contains("color:red"));
        assert!(!text.contains('<'));
        assert!(text.contains("Title & more"));
        assert!(text.contains("Hello world"));
        assert!(text.contains("one"));
        assert!(text.contains("two"));
    }

    #[test]
    fn fetch_rejects_non_http_urls() {
        assert!(fetch_url_text("file:///etc/passwd", 100).is_err());
        assert!(fetch_url_text("ftp://example.com/x", 100).is_err());
    }

    #[test]
    fn new_tools_are_advertised_and_validated() {
        let names: Vec<String> = tool_defs()
            .iter()
            .filter_map(|t| t["function"]["name"].as_str().map(|s| s.to_string()))
            .collect();
        for n in ["invoke_subagent", "fetch_url", "write_artifact"] {
            assert!(names.contains(&n.to_string()), "missing tool {}", n);
        }
        assert!(validate_tool_args("invoke_subagent", &json!({ "prompt": "x" })).is_ok());
        assert!(validate_tool_args("invoke_subagent", &json!({})).is_err());
        assert!(validate_tool_args("fetch_url", &json!({ "url": "https://example.com" })).is_ok());
        assert!(
            validate_tool_args("write_artifact", &json!({ "title": "t", "content": "c" })).is_ok()
        );
        assert!(summarize_tool("write_artifact", &json!({ "title": "Plan" })).contains("Plan"));
    }
}
