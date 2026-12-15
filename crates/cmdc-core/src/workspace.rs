//! Workspace operations: safe path resolution, bounded file read/write,
//! tree walking, file/content search, instruction discovery, shell selection
//! and git helpers. All paths are confined to the workspace root.

use crate::jsutil::{cap_str, js_len, rand_hex};
use crate::store::atomic_write;
use serde_json::{json, Value};
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::process::Command;

pub const MAX_FILE_BYTES: u64 = 2 * 1024 * 1024;
pub const MAX_TREE_NODES: usize = 4000;
pub const GREP_FILE_CAP: u64 = 512 * 1024;
pub const GREP_SCAN_FILES: usize = 2500;
pub const SEARCH_SCAN_FILES: usize = 2500;

pub const IGNORE_DIRS: [&str; 19] = [
    ".git",
    "node_modules",
    ".commandcode",
    "dist",
    "build",
    ".next",
    "out",
    "target",
    "__pycache__",
    ".venv",
    "venv",
    ".idea",
    ".vscode",
    ".npm-cache",
    ".cache",
    ".turbo",
    ".parcel-cache",
    "dist-app",
    ".cmd-ui",
];

pub const SECRET_BASENAMES: [&str; 16] = [
    ".env",
    ".env.local",
    ".env.production",
    "id_rsa",
    "id_ed25519",
    "id_ecdsa",
    "id_dsa",
    ".npmrc",
    ".pypirc",
    "credentials",
    "credentials.json",
    ".git-credentials",
    ".netrc",
    "auth.json",
    "secrets.json",
    "service-account.json",
];

/// Normalize `.`/`..` lexically (does not touch the filesystem).
pub fn normalize_lexical(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                if !out.pop() {
                    // keep leading .. for relative paths that escape everything
                    out.push("..");
                }
            }
            other => out.push(other.as_os_str()),
        }
    }
    if out.as_os_str().is_empty() {
        out.push(".");
    }
    out
}

fn canonical_root(root: &str) -> PathBuf {
    fs::canonicalize(root).unwrap_or_else(|_| normalize_lexical(Path::new(root)))
}

/// Lexically resolve a relative path inside the workspace. Absolute inputs
/// replace the base (like Node's `path.resolve`) and are still containment
/// checked. `..` escapes are rejected.
pub fn safe_resolve(root: &str, rel: &str) -> Result<PathBuf, String> {
    let root_abs = canonical_root(root);
    let joined = Path::new(root).join(if rel.is_empty() { "." } else { rel });
    let abs = normalize_lexical(&joined);
    // Compare against both the lexical root and the canonical root so the
    // check works before/after canonicalization (Windows \\?\ prefixes).
    let root_lex = normalize_lexical(Path::new(root));
    let contained = abs == root_lex
        || abs.starts_with(&root_lex)
        || abs == root_abs
        || abs.starts_with(&root_abs);
    if !contained {
        return Err("path escapes workspace".into());
    }
    Ok(abs)
}

/// Symlink-aware resolution for reads/writes: the nearest existing ancestor's
/// real path must also stay inside the canonical root.
pub fn safe_resolve_real(root: &str, rel: &str) -> Result<PathBuf, String> {
    let abs = safe_resolve(root, rel)?;
    let real_root = canonical_root(root);
    let mut probe = abs.clone();
    while !probe.exists() {
        match probe.parent() {
            Some(p) if p != probe => probe = p.to_path_buf(),
            _ => break,
        }
    }
    if let Ok(real) = fs::canonicalize(&probe) {
        if real != real_root && !real.starts_with(&real_root) {
            return Err("path escapes workspace (symlink)".into());
        }
    }
    Ok(abs)
}

/// Workspace-relative forward-slash path.
pub fn rel_of(root: &str, abs: &Path) -> String {
    let r = normalize_lexical(Path::new(root));
    let a = normalize_lexical(abs);
    match a.strip_prefix(&r) {
        Ok(p) => p.to_string_lossy().replace('\\', "/"),
        Err(_) => a.to_string_lossy().replace('\\', "/"),
    }
}

pub fn is_sensitive_path(rel: &str) -> bool {
    let parts: Vec<&str> = rel.split('/').filter(|p| !p.is_empty()).collect();
    let base = parts.last().copied().unwrap_or("");
    if SECRET_BASENAMES.contains(&base) {
        return true;
    }
    if (base == ".env" || base.starts_with(".env."))
        && base != ".env.example"
        && base != ".env.sample"
    {
        return true;
    }
    let lower = base.to_lowercase();
    for ext in [".pem", ".key", ".p12", ".pfx", ".crt", ".cer", ".der"] {
        if lower.ends_with(ext) {
            return true;
        }
    }
    parts
        .iter()
        .any(|p| matches!(*p, ".ssh" | ".aws" | ".gnupg" | ".kube"))
}

/// Shell invocation used for the `bash` tool, run tests and the terminal.
pub fn shell_for(cmd: &str) -> (String, Vec<String>) {
    if cfg!(windows) {
        (
            "powershell.exe".into(),
            vec![
                "-NoLogo".into(),
                "-NoProfile".into(),
                "-Command".into(),
                cmd.to_string(),
            ],
        )
    } else {
        ("bash".into(), vec!["-lc".into(), cmd.to_string()])
    }
}

pub fn read_file(root: &str, rel: &str) -> Result<String, String> {
    let abs = safe_resolve_real(root, rel)?;
    let md = fs::metadata(&abs).map_err(|e| format!("cannot read {}: {}", rel, e))?;
    if !md.is_file() {
        return Err(format!("not a file: {}", rel));
    }
    if md.len() > MAX_FILE_BYTES {
        return Err(format!(
            "file exceeds the 2 MB editor cap: {} ({} KB)",
            rel,
            md.len() / 1024
        ));
    }
    let bytes = fs::read(&abs).map_err(|e| format!("cannot read {}: {}", rel, e))?;
    if bytes.contains(&0) {
        return Err(format!("binary file: {}", rel));
    }
    String::from_utf8(bytes).map_err(|_| format!("file is not valid UTF-8 text: {}", rel))
}

pub fn write_file(root: &str, rel: &str, content: &str) -> Result<(), String> {
    if content.len() as u64 > MAX_FILE_BYTES {
        return Err(format!(
            "content exceeds the 2 MB manual-write cap: {}",
            rel
        ));
    }
    let abs = safe_resolve_real(root, rel)?;
    if let Some(parent) = abs.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("cannot create directory: {}", e))?;
    }
    atomic_write(&abs, content).map_err(|e| format!("cannot write {}: {}", rel, e))
}

pub fn delete_file(root: &str, rel: &str) -> Result<(), String> {
    let abs = safe_resolve_real(root, rel)?;
    fs::remove_file(&abs).map_err(|e| format!("cannot delete {}: {}", rel, e))
}

pub fn read_range(
    root: &str,
    rel: &str,
    start_line: usize,
    end_line: usize,
) -> Result<Value, String> {
    let content = read_file(root, rel)?;
    let lines: Vec<&str> = content.lines().collect();
    let total = lines.len();
    let start = start_line.max(1).min(total.max(1));
    let end = if end_line == 0 {
        total
    } else {
        end_line.min(total).max(start)
    };
    let slice: Vec<String> = if total == 0 {
        vec![]
    } else {
        lines[start - 1..end]
            .iter()
            .enumerate()
            .map(|(i, l)| format!("{:>5}  {}", start + i, l))
            .collect()
    };
    Ok(json!({
        "path": rel,
        "content": slice.join("\n"),
        "startLine": start,
        "endLine": end,
        "totalLines": total,
    }))
}

fn is_ignored_dir(name: &str) -> bool {
    IGNORE_DIRS.contains(&name)
}

fn sort_children(entries: &mut [DirEntry]) {
    entries.sort_by(|a, b| {
        b.is_dir
            .cmp(&a.is_dir)
            .then(a.name.to_lowercase().cmp(&b.name.to_lowercase()))
            .then(a.name.cmp(&b.name))
    });
}

struct DirEntry {
    name: String,
    is_dir: bool,
}

fn read_dir_sorted(dir: &Path) -> Vec<DirEntry> {
    let mut entries: Vec<DirEntry> = fs::read_dir(dir)
        .map(|rd| {
            rd.filter_map(|e| e.ok())
                .filter_map(|e| {
                    let name = e.file_name().to_string_lossy().to_string();
                    let ft = e.file_type().ok()?;
                    if ft.is_symlink() {
                        return None;
                    }
                    Some(DirEntry {
                        name,
                        is_dir: ft.is_dir(),
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    sort_children(&mut entries);
    entries
}

fn walk_node(
    root: &str,
    abs: &Path,
    rel: &str,
    depth: usize,
    nodes: &mut usize,
    truncated: &mut bool,
) -> Value {
    let sub = fs::read_dir(abs)
        .map(|rd| rd.filter_map(|e| e.ok()).collect::<Vec<_>>())
        .unwrap_or_default();
    let mut entries: Vec<DirEntry> = Vec::new();
    for e in sub {
        let name = e.file_name().to_string_lossy().to_string();
        let Ok(ft) = e.file_type() else { continue };
        if ft.is_symlink() {
            continue;
        }
        entries.push(DirEntry {
            name,
            is_dir: ft.is_dir(),
        });
    }
    sort_children(&mut entries);
    let mut children = Vec::new();
    for e in entries {
        if *nodes >= MAX_TREE_NODES {
            *truncated = true;
            break;
        }
        let child_rel = if rel.is_empty() {
            e.name.clone()
        } else {
            format!("{}/{}", rel, e.name)
        };
        if e.is_dir {
            if is_ignored_dir(&e.name) {
                continue;
            }
            *nodes += 1;
            let child_path = abs.join(&e.name);
            let node = if depth >= 8 {
                json!({ "name": e.name, "path": child_rel, "type": "dir", "children": [], "truncated": true })
            } else {
                walk_node(root, &child_path, &child_rel, depth + 1, nodes, truncated)
            };
            children.push(node);
        } else {
            *nodes += 1;
            children.push(json!({ "name": e.name, "path": child_rel, "type": "file" }));
        }
    }
    let _ = root;
    json!({ "name": Path::new(rel).file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default(), "path": rel, "type": "dir", "children": children })
}

/// Bounded workspace tree: `{ tree: [...], truncated, nodes }`.
pub fn walk_tree(root: &str, rel: &str) -> Value {
    let root_abs = normalize_lexical(Path::new(root));
    let start = if rel.is_empty() {
        root.to_string()
    } else {
        format!(
            "{}/{}",
            root.trim_end_matches(['/', '\\']),
            rel.trim_matches('/')
        )
    };
    let start_abs = normalize_lexical(Path::new(&start));
    if !(start_abs == root_abs || start_abs.starts_with(&root_abs)) {
        return json!({ "tree": [], "truncated": false, "nodes": 0 });
    }
    let mut nodes = 0usize;
    let mut truncated = false;
    let node = walk_node(root, Path::new(&start), rel, 0, &mut nodes, &mut truncated);
    json!({ "tree": node["children"], "truncated": truncated, "nodes": nodes })
}

fn walk_files(root: &str, rel: &str, out: &mut Vec<String>, scanned: &mut usize, max_scan: usize) {
    let base = if rel.is_empty() {
        PathBuf::from(root)
    } else {
        PathBuf::from(root).join(rel)
    };
    let entries = read_dir_sorted(&base);
    for e in entries {
        if *scanned >= max_scan {
            return;
        }
        let child_rel = if rel.is_empty() {
            e.name.clone()
        } else {
            format!("{}/{}", rel, e.name)
        };
        if e.is_dir {
            if is_ignored_dir(&e.name) {
                continue;
            }
            walk_files(root, &child_rel, out, scanned, max_scan);
        } else {
            *scanned += 1;
            out.push(child_rel);
        }
    }
}

/// Files whose relative path contains `query` (case-insensitive).
pub fn search_files(root: &str, query: &str, limit: usize) -> Vec<String> {
    let q = query.to_lowercase();
    let mut files = Vec::new();
    let mut scanned = 0usize;
    walk_files(root, "", &mut files, &mut scanned, SEARCH_SCAN_FILES);
    files
        .into_iter()
        .filter(|p| !is_sensitive_path(p) && p.to_lowercase().contains(&q))
        .take(limit)
        .collect()
}

/// Grep text files for a literal string (case-insensitive), bounded.
pub fn grep_files(root: &str, query: &str, sub: Option<&str>, limit: usize) -> Vec<Value> {
    let q = query.to_lowercase();
    let mut files = Vec::new();
    let mut scanned = 0usize;
    walk_files(
        root,
        sub.unwrap_or(""),
        &mut files,
        &mut scanned,
        GREP_SCAN_FILES,
    );
    let mut out = Vec::new();
    for rel in files {
        if out.len() >= limit {
            break;
        }
        if is_sensitive_path(&rel) {
            continue;
        }
        let abs = Path::new(root).join(&rel);
        let md = match fs::metadata(&abs) {
            Ok(m) => m,
            Err(_) => continue,
        };
        if md.len() > GREP_FILE_CAP {
            continue;
        }
        let bytes = match fs::read(&abs) {
            Ok(b) => b,
            Err(_) => continue,
        };
        if bytes.contains(&0) {
            continue;
        }
        let text = String::from_utf8_lossy(&bytes);
        for (i, line) in text.lines().enumerate() {
            if line.to_lowercase().contains(&q) {
                out.push(json!({
                    "path": rel,
                    "line": i + 1,
                    "text": cap_str(line.trim(), 300),
                }));
                if out.len() >= limit {
                    break;
                }
            }
        }
    }
    out
}

pub struct Instruction {
    pub rel: String,
    pub abs: PathBuf,
    pub bytes: u64,
    pub text: String,
}

/// Discover workspace instructions (AGENTS.md, CLAUDE.md, GEMINI.md,
/// .commandcode/instructions.md, .cursorrules), per-directory rules down to
/// the active file, and the user-level `~/.commandcode/AGENTS.md`.
pub fn discover_instructions(root: &str, active_file: Option<&str>) -> Vec<Instruction> {
    const FILES: [&str; 5] = [
        "AGENTS.md",
        "CLAUDE.md",
        "GEMINI.md",
        ".commandcode/instructions.md",
        ".cursorrules",
    ];
    let mut found: Vec<Instruction> = Vec::new();
    let mut add = |rel: String| {
        if found.iter().any(|f| f.rel == rel) {
            return;
        }
        let abs = Path::new(root).join(&rel);
        if let Ok(md) = fs::metadata(&abs) {
            if md.is_file() && md.len() <= 64 * 1024 {
                if let Ok(text) = fs::read_to_string(&abs) {
                    found.push(Instruction {
                        rel: rel.clone(),
                        abs,
                        bytes: md.len(),
                        text: cap_str(&text, 16384),
                    });
                }
            }
        }
    };
    for f in FILES {
        add(f.to_string());
    }
    if let Some(af) = active_file {
        let parts: Vec<&str> = af.split('/').collect();
        if parts.len() > 1 {
            let mut acc = String::new();
            for part in &parts[..parts.len() - 1] {
                if !acc.is_empty() {
                    acc.push('/');
                }
                acc.push_str(part);
                for f in ["AGENTS.md", "CLAUDE.md", "GEMINI.md"] {
                    add(format!("{}/{}", acc, f));
                }
            }
        }
    }
    // user-level instructions first (like the original unshift)
    let user = crate::store::home_dir()
        .join(".commandcode")
        .join("AGENTS.md");
    if let Ok(md) = fs::metadata(&user) {
        if md.is_file() && md.len() <= 64 * 1024 {
            if let Ok(text) = fs::read_to_string(&user) {
                found.insert(
                    0,
                    Instruction {
                        rel: "~/.commandcode/AGENTS.md".into(),
                        abs: user,
                        bytes: md.len(),
                        text: cap_str(&text, 16384),
                    },
                );
            }
        }
    }
    found
}

pub fn project_name(root: &str) -> String {
    Path::new(root)
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| root.to_string())
}

/* ---------------- git ---------------- */

fn git(root: &str, args: &[&str]) -> Result<String, String> {
    let out = Command::new("git")
        .args(args)
        .current_dir(root)
        .output()
        .map_err(|_| {
            "git is unavailable or failed to run in this environment (check PATH: git)".to_string()
        })?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return Err(if err.is_empty() {
            format!("git {} exited with {:?}", args.join(" "), out.status.code())
        } else {
            cap_str(&err, 400)
        });
    }
    Ok(String::from_utf8_lossy(&out.stdout).to_string())
}

/// Tri-state git status: unavailable git is disclosed, never read as clean.
pub fn git_status(root: &str) -> Value {
    let probe = match git(root, &["rev-parse", "--is-inside-work-tree"]) {
        Ok(s) => s,
        Err(e) => return json!({ "repo": false, "unavailable": true, "error": e }),
    };
    if probe.trim() != "true" {
        return json!({ "repo": false, "branch": Value::Null, "files": [], "unavailable": false });
    }
    let porcelain = match git(root, &["status", "--porcelain=v1", "-b"]) {
        Ok(s) => s,
        Err(e) => return json!({ "repo": true, "unavailable": true, "error": e }),
    };
    let mut branch = String::new();
    let mut files = Vec::new();
    for (i, line) in porcelain.lines().enumerate() {
        if i == 0 && line.starts_with("## ") {
            let rest = &line[3..];
            let name = rest.split("...").next().unwrap_or(rest);
            let name = name.trim_start_matches("No commits yet on ").trim();
            branch = name.to_string();
            continue;
        }
        if line.len() >= 4 {
            let code = line[..2].trim().to_string();
            let path = line[3..].trim().to_string();
            if !path.is_empty() {
                files.push(json!({ "code": code, "path": path }));
            }
        }
    }
    let mut commits = Vec::new();
    if let Ok(log) = git(root, &["log", "-5", "--oneline", "--no-decorate"]) {
        for line in log.lines() {
            if let Some((hash, subject)) = line.split_once(' ') {
                commits.push(json!({ "hash": hash, "subject": subject }));
            }
        }
    }
    json!({ "repo": true, "branch": branch, "files": files, "commits": commits, "unavailable": false })
}

pub fn git_diff(root: &str, rel: Option<&str>) -> Value {
    let mut args = vec!["diff", "--"];
    if let Some(r) = rel {
        args.push(r);
    }
    match git(root, &args) {
        Ok(diff) => json!({ "available": true, "diff": cap_str(&diff, 200_000), "path": rel }),
        Err(e) => json!({ "available": false, "error": e, "diff": "", "path": rel }),
    }
}

pub fn git_branches(root: &str) -> Result<Vec<String>, String> {
    let out = git(root, &["branch", "--format=%(refname:short)"])?;
    Ok(out
        .lines()
        .filter(|l| !l.trim().is_empty())
        .map(|l| l.trim().to_string())
        .collect())
}

pub fn git_commit(root: &str, message: &str) -> Result<String, String> {
    git(root, &["add", "-A"])?;
    let out = git(root, &["commit", "-m", message])?;
    Ok(out.trim().to_string())
}

pub fn git_worktree_add(root: &str, name: &str) -> Result<Value, String> {
    let safe: String = name
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .collect();
    if safe.is_empty() {
        return Err("worktree name is invalid".into());
    }
    let branch = format!("wt-{}", safe);
    let parent = std::env::temp_dir().join("ccd-worktrees");
    let path = parent.join(format!("{}-{}", safe, rand_hex(2)));
    fs::create_dir_all(&parent).map_err(|e| e.to_string())?;
    let ps = path.display().to_string();
    git(root, &["worktree", "add", "-b", &branch, &ps])?;
    Ok(json!({ "branch": branch, "path": ps }))
}

pub fn git_worktree_list(root: &str) -> Result<Vec<Value>, String> {
    let out = git(root, &["worktree", "list", "--porcelain"])?;
    let mut list = Vec::new();
    let mut cur = serde_json::Map::new();
    for line in out.lines() {
        if let Some(p) = line.strip_prefix("worktree ") {
            if !cur.is_empty() {
                list.push(Value::Object(cur.clone()));
                cur.clear();
            }
            cur.insert("path".into(), json!(p));
        } else if let Some(b) = line.strip_prefix("branch ") {
            cur.insert("branch".into(), json!(b.trim_start_matches("refs/heads/")));
        }
    }
    if !cur.is_empty() {
        list.push(Value::Object(cur));
    }
    Ok(list)
}

pub fn git_worktree_remove(root: &str, path: &str) -> Result<(), String> {
    git(root, &["worktree", "remove", "--force", path]).map(|_| ())
}

/* ---------------- tests command discovery ---------------- */

/// Discover a project test command (package.json test script, Makefile,
/// pytest, or go test) similar to the original run_tests tool.
pub fn discover_test_command(root: &str) -> (String, String) {
    let pkg = Path::new(root).join("package.json");
    if let Some(raw) = crate::store::read_capped(&pkg, 512 * 1024) {
        if let Ok(v) = serde_json::from_str::<Value>(&raw) {
            if let Some(scripts) = v.get("scripts").and_then(|s| s.as_object()) {
                if let Some(test) = scripts.get("test").and_then(|t| t.as_str()) {
                    if !test.trim().is_empty() {
                        return ("npm test".into(), "package.json script".into());
                    }
                }
            }
        }
    }
    if Path::new(root).join("Makefile").exists() {
        return ("make test".into(), "Makefile".into());
    }
    let has_py = ["pytest.ini", "pyproject.toml", "setup.cfg", "tests"]
        .iter()
        .any(|p| Path::new(root).join(p).exists());
    if has_py && Path::new(root).join("tests").exists() {
        return ("pytest -q".into(), "pytest".into());
    }
    if Path::new(root).join("go.mod").exists() {
        return ("go test ./...".into(), "go.mod".into());
    }
    ("".into(), "no test command discovered".into())
}

/// Run a command through the platform shell, bounded output and timeout.
pub fn run_shell(root: &str, cmd: &str, timeout_ms: u64) -> Value {
    let (sh, args) = shell_for(cmd);
    let mut child = match Command::new(&sh)
        .args(&args)
        .current_dir(root)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
    {
        Ok(c) => c,
        Err(e) => {
            return json!({ "code": -1, "stdout": "", "stderr": format!("Failed to launch shell: {}", e), "timedOut": false })
        }
    };
    // bounded wait: poll try_wait with deadline
    let deadline =
        std::time::Instant::now() + std::time::Duration::from_millis(timeout_ms.max(1000));
    let mut timed_out = false;
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) => {
                if std::time::Instant::now() >= deadline {
                    timed_out = true;
                    let _ = child.kill();
                    break;
                }
                std::thread::sleep(std::time::Duration::from_millis(50));
            }
            Err(_) => break,
        }
    }
    let out = child.wait_with_output().ok();
    let (mut stdout, mut stderr, code) = match out {
        Some(o) => (
            String::from_utf8_lossy(&o.stdout).to_string(),
            String::from_utf8_lossy(&o.stderr).to_string(),
            o.status.code().unwrap_or(-1),
        ),
        None => (String::new(), String::new(), -1),
    };
    stdout = tail_cap(&stdout, 512 * 1024);
    stderr = tail_cap(&stderr, 256 * 1024);
    json!({ "code": code, "stdout": stdout, "stderr": stderr, "timedOut": timed_out })
}

fn tail_cap(s: &str, max: usize) -> String {
    if s.len() <= max {
        s.to_string()
    } else {
        s[s.len() - max..].to_string()
    }
}

/// Quick default model id, kept in sync with the GUI settings default.
pub const DEFAULT_MODEL: &str = "deepseek/deepseek-v4-flash";

#[allow(dead_code)]
fn _unused(_: &str) -> usize {
    js_len("")
}
