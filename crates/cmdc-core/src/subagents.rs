//! Custom subagent definitions (Antigravity-style Markdown files with YAML
//! frontmatter), discovered from `.agents/agents/` in the workspace and
//! `~/.gemini/config/agents/` globally.

use crate::jsutil::cap_str;
use crate::store::{home_dir, read_capped};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};

#[derive(Debug, Clone)]
pub struct SubagentDef {
    pub name: String,
    pub description: String,
    pub tools: Vec<String>,
    pub model: Option<String>,
    pub body: String,
    pub origin: String,
    pub path: String,
}

impl SubagentDef {
    pub fn to_json(&self) -> Value {
        json!({
            "name": self.name,
            "description": self.description,
            "tools": self.tools,
            "model": self.model,
            "body": self.body,
            "origin": self.origin,
            "path": self.path,
        })
    }
}

fn unquote(s: &str) -> String {
    let s = s.trim();
    if s.len() >= 2 {
        let b = s.as_bytes();
        if (b[0] == b'"' && b[s.len() - 1] == b'"') || (b[0] == b'\'' && b[s.len() - 1] == b'\'') {
            return s[1..s.len() - 1].to_string();
        }
    }
    s.to_string()
}

/// Parse a subagent Markdown definition. Returns None only when the document
/// has no usable body at all.
pub fn parse_definition(
    raw: &str,
    fallback_name: &str,
    origin: &str,
    path: &str,
) -> Option<SubagentDef> {
    let raw = raw.trim_start_matches('\u{feff}');
    let mut lines: Vec<&str> = raw.lines().collect();
    let mut front: Vec<&str> = Vec::new();
    let mut body_start = 0usize;
    if lines.first().map(|l| l.trim() == "---").unwrap_or(false) {
        if let Some(end) = lines
            .iter()
            .enumerate()
            .skip(1)
            .find(|(_, l)| l.trim() == "---")
            .map(|(i, _)| i)
        {
            front = lines[1..end].to_vec();
            body_start = end + 1;
        } else {
            // unclosed frontmatter: treat everything as body
            body_start = 1;
        }
    }
    lines.drain(0..body_start);
    let body = lines.join("\n");
    if body.trim().is_empty() {
        return None;
    }
    let mut name: Option<String> = None;
    let mut description = String::new();
    let mut tools: Vec<String> = Vec::new();
    let mut model: Option<String> = None;
    let mut in_tools = false;
    for line in front {
        let t = line.trim_end();
        let trimmed = t.trim();
        if let Some(item) = trimmed
            .strip_prefix("- ")
            .or_else(|| trimmed.strip_prefix("* "))
        {
            if in_tools {
                let x = unquote(item.trim());
                if !x.is_empty() {
                    tools.push(cap_str(&x, 60));
                }
            }
            continue;
        }
        if let Some((k, v)) = trimmed.split_once(':') {
            let key = k.trim();
            let val = v.trim();
            in_tools = false;
            match key {
                "name" => name = Some(unquote(val)),
                "description" => description = unquote(val),
                "model" => {
                    let m = unquote(val);
                    model = if m.is_empty() || m == "inherit" {
                        None
                    } else {
                        Some(m)
                    };
                }
                "tools" => {
                    in_tools = true;
                    let inner = val.trim();
                    let list = if inner.starts_with('[') && inner.ends_with(']') {
                        &inner[1..inner.len() - 1]
                    } else {
                        inner
                    };
                    for part in list.split(',') {
                        let x = unquote(part.trim());
                        if !x.is_empty() {
                            tools.push(cap_str(&x, 60));
                        }
                    }
                }
                _ => {}
            }
        }
    }
    let name = name
        .filter(|n| !n.is_empty())
        .unwrap_or_else(|| fallback_name.to_string());
    if name.is_empty() {
        return None;
    }
    Some(SubagentDef {
        name: cap_str(&name, 60),
        description: cap_str(&description, 300),
        tools,
        model,
        body: cap_str(body.trim(), 8000),
        origin: origin.to_string(),
        path: path.to_string(),
    })
}

fn add_file(path: &Path, fallback: &str, origin: &str, out: &mut Vec<SubagentDef>) {
    let Some(raw) = read_capped(path, 64 * 1024) else {
        return;
    };
    let p = path.display().to_string();
    if let Some(def) = parse_definition(&raw, fallback, origin, &p) {
        if !out.iter().any(|d| d.name == def.name) {
            out.push(def);
        }
    }
}

fn scan_dir(dir: &Path, origin: &str, out: &mut Vec<SubagentDef>) {
    let Ok(rd) = std::fs::read_dir(dir) else {
        return;
    };
    let mut entries: Vec<PathBuf> = rd.filter_map(|e| e.ok().map(|e| e.path())).collect();
    entries.sort();
    for p in entries {
        if p.is_dir() {
            let agent_md = p.join("agent.md");
            if agent_md.is_file() {
                let fallback = p
                    .file_name()
                    .map(|n| n.to_string_lossy().to_string())
                    .unwrap_or_default();
                add_file(&agent_md, &fallback, origin, out);
            }
        } else if p.extension().and_then(|e| e.to_str()) == Some("md") {
            let fallback = p
                .file_stem()
                .map(|n| n.to_string_lossy().to_string())
                .unwrap_or_default();
            add_file(&p, &fallback, origin, out);
        }
    }
}

/// Discover custom subagents: workspace definitions first, then global ones.
pub fn discover(root: &str) -> Vec<SubagentDef> {
    let mut out = Vec::new();
    scan_dir(
        &Path::new(root).join(".agents").join("agents"),
        "workspace",
        &mut out,
    );
    scan_dir(
        &home_dir().join(".gemini").join("config").join("agents"),
        "global",
        &mut out,
    );
    out
}

pub fn find<'a>(defs: &'a [SubagentDef], name: &str) -> Option<&'a SubagentDef> {
    defs.iter().find(|d| d.name == name)
}

/// One-line summary used in system prompts and the UI.
pub fn describe_all(defs: &[SubagentDef]) -> String {
    defs.iter()
        .map(|d| {
            let desc = if d.description.is_empty() {
                "(no description)"
            } else {
                &d.description
            };
            format!(
                "- {}: {}{}",
                d.name,
                desc,
                if d.tools.is_empty() {
                    String::new()
                } else {
                    format!(" [tools: {}]", d.tools.join(", "))
                }
            )
        })
        .collect::<Vec<_>>()
        .join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_frontmatter_and_tools() {
        let raw = "---\nname: code-auditor\ndescription: Security audits and code review\ntools:\n  - read_file\n  - grep\nmodel: inherit\n---\n\n# System Prompt\nYou are an auditor.\n";
        let d = parse_definition(raw, "fallback", "workspace", "p").unwrap();
        assert_eq!(d.name, "code-auditor");
        assert_eq!(d.description, "Security audits and code review");
        assert_eq!(d.tools, vec!["read_file", "grep"]);
        assert!(d.model.is_none());
        assert!(d.body.contains("You are an auditor."));
        assert!(!d.body.contains("---"));

        let inline = "---\nname: inline\ntools: [read_file, \"grep\"]\n---\nbody";
        let d2 = parse_definition(inline, "x", "global", "p").unwrap();
        assert_eq!(d2.tools, vec!["read_file", "grep"]);
        assert!(parse_definition("---\nname: only-front\n---\n", "x", "w", "p").is_none());
        let d3 = parse_definition("# no frontmatter\nhello", "stem", "w", "p").unwrap();
        assert_eq!(d3.name, "stem");
        assert!(d3.body.contains("hello"));
    }

    #[test]
    fn discovers_workspace_agents() {
        let dir = crate::jsutil::test_dir("subagents");
        let agents = dir.join(".agents").join("agents");
        std::fs::create_dir_all(agents.join("reviewer")).unwrap();
        std::fs::write(agents.join("researcher.md"), "---\nname: researcher\ndescription: explores the codebase\ntools: [read_file, grep]\n---\nRead only research.").unwrap();
        std::fs::write(
            agents.join("reviewer").join("agent.md"),
            "---\ndescription: reviews changes\n---\nReview the diff.",
        )
        .unwrap();
        let defs = discover(&dir.display().to_string());
        let names: Vec<&str> = defs.iter().map(|d| d.name.as_str()).collect();
        assert!(names.contains(&"researcher"));
        assert!(
            names.contains(&"reviewer"),
            "directory agent.md uses directory name: {:?}",
            names
        );
        let r = find(&defs, "researcher").unwrap();
        assert_eq!(r.origin, "workspace");
        assert_eq!(r.tools, vec!["read_file", "grep"]);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
