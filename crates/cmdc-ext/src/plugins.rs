//! Plugin discovery and the files plugins contribute: skills, commands,
//! agents and hooks.
//!
//! A plugin is a directory under `<root>/.commandcode/plugins/*` or
//! `~/.commandcode/plugins/*`. Its manifest is
//! `.commandcode-plugin/plugin.json` (preferred) or `plugin.json`; when the
//! manifest or its `name` is missing, the directory name is used. Workspace
//! plugins win over user plugins with the same name.

use std::collections::HashSet;
use std::path::{Path, PathBuf};

use serde_json::Value;

use crate::frontmatter;
use crate::util;

/// A discovered plugin.
#[derive(Clone, Debug)]
pub struct Plugin {
    pub name: String,
    pub description: String,
    pub version: String,
    /// Plugin directory.
    pub path: String,
    /// `"workspace"` or `"user"`.
    pub origin: String,
}

/// A markdown command contributed by a plugin.
#[derive(Clone, Debug)]
pub struct PluginCommand {
    pub name: String,
    pub description: String,
    /// Command body with frontmatter removed.
    pub template: String,
    /// `"plugin:<name>"`.
    pub origin: String,
}

/// Discover plugins, deduplicated by plugin name (workspace wins).
pub fn discover(root: &str) -> Vec<Plugin> {
    let root = Path::new(root);
    let mut plugins: Vec<Plugin> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();

    scan_plugin_dir(
        &root.join(".commandcode").join("plugins"),
        "workspace",
        &mut plugins,
        &mut seen,
    );
    if let Some(home) = util::home_dir() {
        scan_plugin_dir(
            &home.join(".commandcode").join("plugins"),
            "user",
            &mut plugins,
            &mut seen,
        );
    }
    plugins
}

fn scan_plugin_dir(
    base: &Path,
    origin: &str,
    plugins: &mut Vec<Plugin>,
    seen: &mut HashSet<String>,
) {
    for dir in util::sorted_entries(base) {
        if !dir.is_dir() {
            continue;
        }
        let dir_name = dir
            .file_name()
            .map(|name| name.to_string_lossy().into_owned())
            .unwrap_or_default();
        let manifest = read_manifest(&dir);
        let name = manifest
            .as_ref()
            .and_then(|manifest| manifest.get("name"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|name| !name.is_empty())
            .map(str::to_string)
            .unwrap_or(dir_name);
        let description = manifest
            .as_ref()
            .and_then(|manifest| manifest.get("description"))
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();
        let version = manifest
            .as_ref()
            .and_then(|manifest| manifest.get("version"))
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();
        let plugin = Plugin {
            name,
            description,
            version,
            path: dir.to_string_lossy().into_owned(),
            origin: origin.to_string(),
        };
        if seen.insert(plugin.name.clone()) {
            plugins.push(plugin);
        }
    }
}

fn read_manifest(dir: &Path) -> Option<Value> {
    for path in [
        dir.join(".commandcode-plugin").join("plugin.json"),
        dir.join("plugin.json"),
    ] {
        let Ok(text) = std::fs::read_to_string(&path) else {
            continue;
        };
        if let Ok(value) =
            serde_json::from_str::<Value>(text.strip_prefix('\u{feff}').unwrap_or(&text))
        {
            return Some(value);
        }
    }
    None
}

/// `(plugin name, plugin directory)` pairs for the skills, hooks and agent
/// scanners. The order matches [`discover`].
pub fn plugin_roots(root: &str) -> Vec<(String, PathBuf)> {
    discover(root)
        .into_iter()
        .map(|plugin| (plugin.name, PathBuf::from(plugin.path)))
        .collect()
}

/// Commands from every plugin's `commands/*.md` files, in plugin discovery
/// order. The file stem is the command name, an optional frontmatter
/// `description` supplies its summary, and the remaining body is the
/// template.
pub fn commands(root: &str) -> Vec<PluginCommand> {
    let mut commands = Vec::new();
    for (plugin_name, plugin_dir) in plugin_roots(root) {
        let origin = format!("plugin:{plugin_name}");
        for path in util::sorted_entries(&plugin_dir.join("commands")) {
            if !path.is_file() {
                continue;
            }
            let is_markdown = path
                .extension()
                .map(|extension| extension.eq_ignore_ascii_case("md"))
                .unwrap_or(false);
            if !is_markdown {
                continue;
            }
            let Some(name) = path
                .file_stem()
                .map(|name| name.to_string_lossy().into_owned())
            else {
                continue;
            };
            let Ok(content) = std::fs::read_to_string(&path) else {
                continue;
            };
            let (pairs, body) = frontmatter::parse_document(&content);
            let description = pairs
                .as_ref()
                .and_then(|pairs| frontmatter::value(pairs, "description"))
                .unwrap_or_default()
                .to_string();
            commands.push(PluginCommand {
                name,
                description,
                template: body.trim().to_string(),
                origin: origin.clone(),
            });
        }
    }
    commands
}

/// Expand `$ARGUMENTS` and `{{arguments}}` placeholders with trimmed
/// arguments. Replacement is single-pass, so placeholder text inside the
/// arguments is not expanded again.
pub fn expand(template: &str, args: &str) -> String {
    let arguments = args.trim();
    let mut out = String::with_capacity(template.len() + arguments.len());
    let mut rest = template;
    loop {
        let dollar = rest.find("$ARGUMENTS");
        let braces = rest.find("{{arguments}}");
        let (position, token_len) = match (dollar, braces) {
            (None, None) => {
                out.push_str(rest);
                break;
            }
            (Some(position), None) => (position, "$ARGUMENTS".len()),
            (None, Some(position)) => (position, "{{arguments}}".len()),
            (Some(dollar_pos), Some(braces_pos)) if dollar_pos <= braces_pos => {
                (dollar_pos, "$ARGUMENTS".len())
            }
            (Some(_), Some(braces_pos)) => (braces_pos, "{{arguments}}".len()),
        };
        out.push_str(&rest[..position]);
        out.push_str(arguments);
        rest = &rest[position + token_len..];
    }
    out
}

/// Agent files contributed by plugins: `agents/<n>.md` and
/// `agents/<n>/agent.md`, as `(origin, absolute path)` with origin
/// `"plugin:<name>"`.
pub fn plugin_agent_files(root: &str) -> Vec<(String, String)> {
    let mut files = Vec::new();
    for (plugin_name, plugin_dir) in plugin_roots(root) {
        let origin = format!("plugin:{plugin_name}");
        for entry in util::sorted_entries(&plugin_dir.join("agents")) {
            if entry.is_file() {
                let is_markdown = entry
                    .extension()
                    .map(|extension| extension.eq_ignore_ascii_case("md"))
                    .unwrap_or(false);
                if is_markdown {
                    files.push((origin.clone(), util::absolute_path(&entry)));
                }
            } else if entry.is_dir() {
                let agent_file = entry.join("agent.md");
                if agent_file.is_file() {
                    files.push((origin.clone(), util::absolute_path(&agent_file)));
                }
            }
        }
    }
    files
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn expands_arguments_placeholders() {
        assert_eq!(
            expand("Hello $ARGUMENTS and {{arguments}}!", "  world  "),
            "Hello world and world!"
        );
        assert_eq!(expand("No placeholders", "ignored"), "No placeholders");
        assert_eq!(expand("$ARGUMENTS$ARGUMENTS", "x"), "xx");
        assert_eq!(expand("{{arguments}} {{arguments}}", ""), " ");
    }

    #[test]
    fn expansion_is_single_pass() {
        assert_eq!(
            expand("echo $ARGUMENTS", "and {{arguments}}"),
            "echo and {{arguments}}"
        );
        assert_eq!(
            expand("echo {{arguments}}", "and $ARGUMENTS"),
            "echo and $ARGUMENTS"
        );
    }
}
