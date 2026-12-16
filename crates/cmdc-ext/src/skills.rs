//! Skill discovery from workspace, user, and plugin directories.
//!
//! A skill is a directory containing a `SKILL.md` file with optional YAML
//! frontmatter (`name`, `description`) and a markdown body. Discovery order
//! is workspace (`.commandcode/skills`, then `.agents/skills`), then the user
//! directory (`~/.commandcode/skills`), then each plugin's `skills/` directory.
//! The first skill with a given name wins, so workspace definitions override
//! user and plugin ones.

use std::collections::HashSet;
use std::path::Path;

use crate::frontmatter;
use crate::util;

/// Maximum number of bytes read from a `SKILL.md` file (frontmatter and body).
const MAX_SKILL_BYTES: u64 = 64 * 1024;

/// A discovered skill.
#[derive(Clone, Debug)]
pub struct Skill {
    pub name: String,
    pub description: String,
    pub body: String,
    /// Location of the `SKILL.md` file.
    pub path: String,
    /// `"workspace"`, `"user"`, or `"plugin:<name>"`.
    pub origin: String,
}

/// Discover skills, deduplicated by name with workspace entries taking
/// precedence over user and plugin entries.
pub fn discover(root: &str) -> Vec<Skill> {
    let root_path = Path::new(root);
    let mut skills: Vec<Skill> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();

    scan_skills_dir(
        &root_path.join(".commandcode").join("skills"),
        "workspace",
        &mut skills,
        &mut seen,
    );
    scan_skills_dir(
        &root_path.join(".agents").join("skills"),
        "workspace",
        &mut skills,
        &mut seen,
    );
    if let Some(home) = util::home_dir() {
        scan_skills_dir(
            &home.join(".commandcode").join("skills"),
            "user",
            &mut skills,
            &mut seen,
        );
    }
    for (plugin_name, plugin_dir) in crate::plugins::plugin_roots(root) {
        scan_skills_dir(
            &plugin_dir.join("skills"),
            &format!("plugin:{plugin_name}"),
            &mut skills,
            &mut seen,
        );
    }
    skills
}

fn scan_skills_dir(base: &Path, origin: &str, skills: &mut Vec<Skill>, seen: &mut HashSet<String>) {
    for entry in util::sorted_entries(base) {
        let dir_name = entry
            .file_name()
            .map(|name| name.to_string_lossy().into_owned())
            .unwrap_or_default();
        if !entry.is_dir() {
            continue;
        }
        let skill_path = entry.join("SKILL.md");
        if !skill_path.is_file() {
            continue;
        }
        let Some(content) = util::read_text_bounded(&skill_path, MAX_SKILL_BYTES) else {
            continue;
        };
        let skill = parse_skill(&content, &dir_name, &skill_path, origin);
        if seen.insert(skill.name.clone()) {
            skills.push(skill);
        }
    }
}

fn parse_skill(content: &str, dir_name: &str, path: &Path, origin: &str) -> Skill {
    let (pairs, body) = frontmatter::parse_document(content);
    let name = pairs
        .as_ref()
        .and_then(|pairs| frontmatter::value(pairs, "name"))
        .filter(|name| !name.trim().is_empty())
        .map(|name| name.trim().to_string())
        .unwrap_or_else(|| dir_name.to_string());
    let description = pairs
        .as_ref()
        .and_then(|pairs| frontmatter::value(pairs, "description"))
        .map(str::to_string)
        .unwrap_or_default();
    Skill {
        name,
        description,
        body: body.trim().to_string(),
        path: path.to_string_lossy().into_owned(),
        origin: origin.to_string(),
    }
}

/// Prompt-catalog form of the skills: one `- name: description` line each.
pub fn catalog(skills: &[Skill]) -> String {
    skills
        .iter()
        .map(|skill| format!("- {}: {}", skill.name, skill.description))
        .collect::<Vec<String>>()
        .join("\n")
}

/// Find a skill by exact name.
pub fn find<'a>(skills: &'a [Skill], name: &str) -> Option<&'a Skill> {
    skills.iter().find(|skill| skill.name == name)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_skill_with_and_without_frontmatter() {
        let path = Path::new("skills/demo/SKILL.md");
        let with = parse_skill(
            "---\nname: demo\ndescription: A demo skill\n---\n\n# Demo\nbody\n",
            "fallback",
            path,
            "workspace",
        );
        assert_eq!(with.name, "demo");
        assert_eq!(with.description, "A demo skill");
        assert_eq!(with.body, "# Demo\nbody");

        let without = parse_skill("Just a body\n", "folder-name", path, "user");
        assert_eq!(without.name, "folder-name");
        assert_eq!(without.description, "");
        assert_eq!(without.body, "Just a body");
    }

    #[test]
    fn catalog_and_find() {
        let skills = vec![
            Skill {
                name: "alpha".to_string(),
                description: "First".to_string(),
                body: String::new(),
                path: String::new(),
                origin: "workspace".to_string(),
            },
            Skill {
                name: "beta".to_string(),
                description: "Second".to_string(),
                body: String::new(),
                path: String::new(),
                origin: "user".to_string(),
            },
        ];
        assert_eq!(catalog(&skills), "- alpha: First\n- beta: Second");
        assert_eq!(
            find(&skills, "beta").map(|skill| skill.name.as_str()),
            Some("beta")
        );
        assert!(find(&skills, "gamma").is_none());
    }
}
