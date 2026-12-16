//! Integration tests for skills, plugin discovery, commands and agent files.

mod common;

use cmdc_ext::{plugins, skills};
use common::{scratch_dir, write_file, HomeGuard};
use serde_json::json;
use std::path::Path;

#[test]
fn skills_and_plugins_discover_from_workspace_user_and_plugin() {
    let root = scratch_dir("skills");
    let home = scratch_dir("skills-home");
    let _home = HomeGuard::new(&home);
    let root_str = root.to_string_lossy().into_owned();

    // Workspace skills: `.commandcode` wins over `.agents` and over the user
    // directory when names collide.
    write_file(
        &root
            .join(".commandcode")
            .join("skills")
            .join("alpha")
            .join("SKILL.md"),
        "---\nname: alpha\ndescription: \"Alpha skill\"\n---\n\n# Alpha\nDo alpha things.\n",
    );
    write_file(
        &root
            .join(".commandcode")
            .join("skills")
            .join("from-home")
            .join("SKILL.md"),
        "---\nname: from-home\ndescription: Workspace override\n---\nworkspace body\n",
    );
    write_file(
        &root
            .join(".agents")
            .join("skills")
            .join("beta")
            .join("SKILL.md"),
        "Beta body without frontmatter\n",
    );
    // Oversized bodies are truncated at 64 KiB instead of read unboundedly.
    write_file(
        &root
            .join(".commandcode")
            .join("skills")
            .join("big")
            .join("SKILL.md"),
        &format!(
            "---\nname: big\ndescription: Big body\n---\n{}",
            "x".repeat(100_000)
        ),
    );

    // User skills.
    write_file(
        &home
            .join(".commandcode")
            .join("skills")
            .join("from-home")
            .join("SKILL.md"),
        "---\nname: from-home\ndescription: User skill\n---\nuser body\n",
    );
    write_file(
        &home
            .join(".commandcode")
            .join("skills")
            .join("useronly")
            .join("SKILL.md"),
        "---\nname: useronly\ndescription: User only\n---\nuser-only body\n",
    );

    // Workspace plugin with manifest, skills, agents and commands.
    let plugin = root.join(".commandcode").join("plugins").join("demo");
    write_file(
        &plugin.join(".commandcode-plugin").join("plugin.json"),
        &json!({"name": "demo-plugin", "description": "Demo plugin", "version": "1.2.3"})
            .to_string(),
    );
    write_file(
        &plugin.join("skills").join("plugskill").join("SKILL.md"),
        "---\nname: plugskill\ndescription: From plugin\n---\nplugin skill body\n",
    );
    // Same name as a workspace skill: the workspace copy must win.
    write_file(
        &plugin.join("skills").join("alpha").join("SKILL.md"),
        "---\nname: alpha\ndescription: Plugin alpha shadowed\n---\nshadow\n",
    );
    write_file(
        &plugin.join("agents").join("reviewer.md"),
        "Review carefully.\n",
    );
    write_file(
        &plugin.join("agents").join("tester").join("agent.md"),
        "Test carefully.\n",
    );
    write_file(
        &plugin.join("commands").join("hello.md"),
        "---\ndescription: Say hello\n---\nHello $ARGUMENTS and {{arguments}}!\n",
    );
    write_file(
        &plugin.join("commands").join("plain.md"),
        "No frontmatter: $ARGUMENTS\n",
    );

    // A plugin directory without a manifest falls back to its directory name.
    write_file(
        &root
            .join(".commandcode")
            .join("plugins")
            .join("bare")
            .join("README.md"),
        "no manifest here\n",
    );

    // User plugin and a user plugin whose manifest name collides with the
    // workspace plugin.
    let user_plugin = home.join(".commandcode").join("plugins").join("userplug");
    write_file(
        &user_plugin.join("plugin.json"),
        &json!({"name": "userplug", "description": "User plugin", "version": "0.1.0"}).to_string(),
    );
    write_file(
        &home
            .join(".commandcode")
            .join("plugins")
            .join("demo-copy")
            .join("plugin.json"),
        &json!({"name": "demo-plugin", "description": "User copy", "version": "9.9.9"}).to_string(),
    );

    // ---- plugins -------------------------------------------------------
    let discovered = plugins::discover(&root_str);
    let demo = discovered
        .iter()
        .find(|plugin| plugin.name == "demo-plugin")
        .expect("workspace plugin discovered");
    assert_eq!(demo.description, "Demo plugin");
    assert_eq!(demo.version, "1.2.3");
    assert_eq!(demo.origin, "workspace");
    assert_eq!(
        discovered
            .iter()
            .filter(|plugin| plugin.name == "demo-plugin")
            .count(),
        1,
        "workspace plugin must shadow the user plugin of the same name"
    );
    assert!(!discovered
        .iter()
        .any(|plugin| plugin.description == "User copy"));

    let bare = discovered
        .iter()
        .find(|plugin| plugin.name == "bare")
        .expect("manifest-less plugin falls back to directory name");
    assert_eq!(bare.description, "");
    assert_eq!(bare.version, "");
    assert_eq!(bare.origin, "workspace");

    let userplug = discovered
        .iter()
        .find(|plugin| plugin.name == "userplug")
        .expect("user plugin discovered");
    assert_eq!(userplug.origin, "user");
    assert_eq!(userplug.description, "User plugin");
    assert_eq!(userplug.version, "0.1.0");

    let plugin_roots = plugins::plugin_roots(&root_str);
    assert_eq!(
        plugin_roots
            .iter()
            .find(|(name, _)| name == "demo-plugin")
            .map(|(_, dir)| dir.clone()),
        Some(plugin.clone())
    );
    assert_eq!(
        plugin_roots
            .iter()
            .filter(|(name, _)| name == "demo-plugin")
            .count(),
        1
    );
    assert!(plugin_roots
        .iter()
        .any(|(name, dir)| name == "userplug" && dir == &user_plugin));

    // ---- commands + template expansion --------------------------------
    let commands = plugins::commands(&root_str);
    let hello = commands
        .iter()
        .find(|command| command.name == "hello")
        .expect("hello command");
    assert_eq!(hello.description, "Say hello");
    assert_eq!(hello.template, "Hello $ARGUMENTS and {{arguments}}!");
    assert_eq!(hello.origin, "plugin:demo-plugin");
    assert_eq!(
        plugins::expand(&hello.template, "  world  "),
        "Hello world and world!"
    );

    let plain = commands
        .iter()
        .find(|command| command.name == "plain")
        .expect("plain command");
    assert_eq!(plain.description, "");
    assert_eq!(plain.template, "No frontmatter: $ARGUMENTS");
    assert_eq!(plain.origin, "plugin:demo-plugin");
    assert_eq!(plugins::expand(&plain.template, "x"), "No frontmatter: x");

    // ---- plugin agent files -------------------------------------------
    let agents = plugins::plugin_agent_files(&root_str);
    let reviewer = plugin.join("agents").join("reviewer.md");
    let tester = plugin.join("agents").join("tester").join("agent.md");
    let reviewer_path = agents
        .iter()
        .find(|(origin, path)| {
            origin == "plugin:demo-plugin" && Path::new(path.as_str()) == reviewer
        })
        .map(|(_, path)| path);
    assert!(reviewer_path.is_some(), "agents: {agents:?}");
    let tester_path = agents
        .iter()
        .find(|(origin, path)| origin == "plugin:demo-plugin" && Path::new(path.as_str()) == tester)
        .map(|(_, path)| path);
    assert!(tester_path.is_some(), "agents: {agents:?}");
    assert!(Path::new(tester_path.expect("tester path")).is_absolute());
    assert!(agents
        .iter()
        .all(|(origin, path)| origin == "plugin:demo-plugin" && Path::new(path).is_absolute()));

    // ---- skills ---------------------------------------------------------
    let found = skills::discover(&root_str);
    let names: Vec<&str> = found.iter().map(|skill| skill.name.as_str()).collect();
    for expected in ["alpha", "beta", "big", "from-home", "plugskill", "useronly"] {
        assert!(
            names.contains(&expected),
            "missing skill {expected}: {names:?}"
        );
    }
    let mut unique = names.clone();
    unique.sort_unstable();
    unique.dedup();
    assert_eq!(
        unique.len(),
        names.len(),
        "skills must be deduplicated: {names:?}"
    );
    assert_eq!(
        found
            .iter()
            .filter(|skill| skill.name == "from-home")
            .count(),
        1
    );

    let alpha = skills::find(&found, "alpha").expect("alpha skill");
    assert_eq!(
        alpha.description, "Alpha skill",
        "workspace skill must win over the plugin copy"
    );
    assert_eq!(alpha.body, "# Alpha\nDo alpha things.");
    assert_eq!(alpha.origin, "workspace");
    assert!(alpha.path.ends_with("SKILL.md"));

    let from_home = skills::find(&found, "from-home").expect("from-home skill");
    assert_eq!(from_home.description, "Workspace override");
    assert_eq!(from_home.body, "workspace body");
    assert_eq!(from_home.origin, "workspace");

    let beta = skills::find(&found, "beta").expect("beta skill");
    assert_eq!(beta.name, "beta", "fallback name is the directory name");
    assert_eq!(beta.description, "");
    assert_eq!(beta.body, "Beta body without frontmatter");
    assert_eq!(beta.origin, "workspace");

    let useronly = skills::find(&found, "useronly").expect("useronly skill");
    assert_eq!(useronly.origin, "user");
    assert_eq!(useronly.description, "User only");

    let plugskill = skills::find(&found, "plugskill").expect("plugin skill");
    assert_eq!(plugskill.origin, "plugin:demo-plugin");
    assert_eq!(plugskill.description, "From plugin");

    let big = skills::find(&found, "big").expect("big skill");
    assert!(big.body.len() <= 64 * 1024, "skill body must be bounded");

    let catalog = skills::catalog(&found);
    assert!(catalog.contains("- alpha: Alpha skill"));
    assert!(catalog.contains("- useronly: User only"));
    assert_eq!(catalog.lines().count(), found.len());
    assert!(skills::find(&found, "missing").is_none());
}
