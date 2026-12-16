//! End-to-end hook tests against the crate's own mock hook binary.

mod common;

use cmdc_ext::hooks;
use common::{scratch_dir, write_file, HomeGuard};
use serde_json::json;

#[cfg(windows)]
fn mock_hook(exe: &str, mode: &str) -> String {
    // PowerShell: quote the executable path and invoke it with `&`.
    format!("& \"{exe}\" hook {mode}")
}

#[cfg(not(windows))]
fn mock_hook(exe: &str, mode: &str) -> String {
    format!("\"{exe}\" hook {mode}")
}

/// A command that succeeds at the shell level but exits with status 3.
#[cfg(windows)]
fn failing_command() -> String {
    "Write-Output 'hook oops'; exit 3".to_string()
}

#[cfg(not(windows))]
fn failing_command() -> String {
    "echo 'hook oops'; exit 3".to_string()
}

#[test]
fn hooks_block_filter_and_collect_output() {
    let root = scratch_dir("hooks");
    let home = scratch_dir("hooks-home");
    let _home = HomeGuard::new(&home);
    let root_str = root.to_string_lossy().into_owned();
    let exe = env!("CARGO_BIN_EXE_mock_mcp_server");

    let workspace_hooks = json!({
        "hooks": {
            "PreToolUse": [
                {"matcher": "bash", "hooks": [{"type": "command", "command": mock_hook(exe, "block")}]},
                {"matcher": "grep", "hooks": [{"type": "command", "command": mock_hook(exe, "block2")}]},
                {"matcher": "plain", "hooks": [{"type": "command", "command": mock_hook(exe, "plain")}]},
                {"matcher": "[", "hooks": [{"type": "command", "command": mock_hook(exe, "block2")}]},
                {"matcher": "nevermatches", "hooks": [{"type": "command", "command": mock_hook(exe, "block")}]}
            ],
            "PostToolUse": [
                {"matcher": "bash", "command": mock_hook(exe, "plain")}
            ],
            "UserPromptSubmit": [
                {"command": mock_hook(exe, "plain")},
                {"command": failing_command()}
            ],
            "SessionStart": [
                {"command": mock_hook(exe, "context")}
            ]
        }
    });
    write_file(
        &root.join(".commandcode").join("hooks.json"),
        &workspace_hooks.to_string(),
    );

    // `.cmd-ui/hooks.json` is a second workspace source.
    write_file(
        &root.join(".cmd-ui").join("hooks.json"),
        &json!({"hooks": {"Stop": [{"command": mock_hook(exe, "block2")}]}}).to_string(),
    );

    // User-level hook file.
    write_file(
        &home.join(".commandcode").join("hooks.json"),
        &json!({"hooks": {"SessionStart": [{"command": mock_hook(exe, "plain")}]}}).to_string(),
    );

    // Plugin hook file.
    let plugin = home.join(".commandcode").join("plugins").join("hookplug");
    write_file(
        &plugin.join(".commandcode-plugin").join("plugin.json"),
        &json!({"name": "hookplug", "version": "1.0.0"}).to_string(),
    );
    write_file(
        &plugin.join("hooks").join("hooks.json"),
        &json!({"hooks": {"UserPromptSubmit": [{"command": mock_hook(exe, "context")}]}})
            .to_string(),
    );

    // ---- load -----------------------------------------------------------
    let config = hooks::load(&root_str);
    assert!(config
        .entries
        .iter()
        .any(|entry| entry.event == "Stop" && entry.origin == "workspace"));
    assert!(config
        .entries
        .iter()
        .any(|entry| entry.event == "SessionStart" && entry.origin == "user"));
    assert!(config.entries.iter().any(|entry| {
        entry.event == "UserPromptSubmit"
            && entry.origin == "plugin:hookplug"
            && entry.command.contains("context")
    }));
    // Direct-command form and nested form both produce entries.
    let pre_tool_entries: Vec<_> = config
        .entries
        .iter()
        .filter(|entry| entry.event == "PreToolUse")
        .collect();
    assert_eq!(pre_tool_entries.len(), 5);
    assert!(pre_tool_entries
        .iter()
        .all(|entry| entry.origin == "workspace"));
    // Other events loaded alongside (BTreeMap order is alphabetical, but all
    // events are present).
    for event in [
        "PreToolUse",
        "PostToolUse",
        "UserPromptSubmit",
        "SessionStart",
        "Stop",
    ] {
        assert!(
            config.entries.iter().any(|entry| entry.event == event),
            "missing event {event}"
        );
    }

    // ---- PreToolUse: matcher filtering ----------------------------------
    let blocked = hooks::run(
        &root_str,
        "PreToolUse",
        &json!({"tool_name": "bash", "tool_input": {"command": "rm -rf"}}),
    );
    assert!(blocked.blocked);
    assert_eq!(blocked.reason, "blocked by mock hook");
    assert!(blocked.output.is_empty());

    let exit_two = hooks::run(&root_str, "PreToolUse", &json!({"tool_name": "grep"}));
    assert!(exit_two.blocked);
    assert_eq!(exit_two.reason, "blocked by exit two");

    let allowed = hooks::run(&root_str, "PreToolUse", &json!({"tool_name": "safe"}));
    assert!(!allowed.blocked);
    assert!(allowed.output.is_empty());

    // Plain stdout on PreToolUse is not treated as context.
    let plain_pre = hooks::run(&root_str, "PreToolUse", &json!({"tool_name": "plain"}));
    assert!(!plain_pre.blocked);
    assert!(plain_pre.output.is_empty());

    // Invalid regex `[` falls back to substring matching.
    let invalid_regex = hooks::run(&root_str, "PreToolUse", &json!({"tool_name": "x[y"}));
    assert!(invalid_regex.blocked);
    assert_eq!(invalid_regex.reason, "blocked by exit two");

    // ---- PostToolUse: plain output is collected -------------------------
    let post = hooks::run(&root_str, "PostToolUse", &json!({"tool_name": "bash"}));
    assert!(!post.blocked);
    assert_eq!(post.output, "mock plain output");

    // ---- UserPromptSubmit: plain text, warning, then plugin context -----
    let prompt = hooks::run(&root_str, "UserPromptSubmit", &json!({"prompt": "hello"}));
    assert!(!prompt.blocked);
    for expected in ["mock plain output", "hook oops", "mock context", "status 3"] {
        assert!(
            prompt.output.contains(expected),
            "missing {expected:?} in {:?}",
            prompt.output
        );
    }
    let plain_at = prompt
        .output
        .find("mock plain output")
        .expect("plain output");
    let warning_at = prompt.output.find("status 3").expect("warning");
    let context_at = prompt.output.find("mock context").expect("context");
    assert!(
        plain_at < warning_at && warning_at < context_at,
        "output order: {:?}",
        prompt.output
    );

    // ---- SessionStart: workspace context, then user plain output --------
    let session = hooks::run(&root_str, "SessionStart", &json!({}));
    assert!(!session.blocked);
    assert_eq!(session.output, "mock context\nmock plain output");

    // ---- Stop: exit-2 block from `.cmd-ui/hooks.json` --------------------
    let stop = hooks::run(&root_str, "Stop", &json!({}));
    assert!(stop.blocked);
    assert_eq!(stop.reason, "blocked by exit two");

    // ---- Minimal config: bash matcher blocks bash but not grep -----------
    let basic_root = scratch_dir("hooks-basic");
    let basic_home = scratch_dir("hooks-basic-home");
    {
        // A clean home (no user/plugin hooks) so the prompt output is exactly
        // the workspace hook's plain stdout.
        let _basic_home = HomeGuard::new(&basic_home);
        write_file(
            &basic_root.join(".commandcode").join("hooks.json"),
            &json!({
                "hooks": {
                    "PreToolUse": [
                        {"matcher": "bash", "hooks": [{"type": "command", "command": mock_hook(exe, "block")}]}
                    ],
                    "PostToolUse": [
                        {"matcher": "bash", "command": mock_hook(exe, "plain")}
                    ],
                    "UserPromptSubmit": [
                        {"command": mock_hook(exe, "plain")}
                    ]
                }
            })
            .to_string(),
        );
        let basic = basic_root.to_string_lossy().into_owned();

        let bash = hooks::run(&basic, "PreToolUse", &json!({"tool_name": "bash"}));
        assert!(bash.blocked, "bash must match the matcher");
        assert_eq!(bash.reason, "blocked by mock hook");

        let grep = hooks::run(&basic, "PreToolUse", &json!({"tool_name": "grep"}));
        assert!(!grep.blocked, "grep must not match the bash matcher");
        assert!(grep.output.is_empty());

        let post = hooks::run(&basic, "PostToolUse", &json!({"tool_name": "bash"}));
        assert!(!post.blocked);
        assert_eq!(post.output, "mock plain output");

        let prompt = hooks::run(&basic, "UserPromptSubmit", &json!({"prompt": "hi"}));
        assert!(!prompt.blocked);
        assert_eq!(prompt.output, "mock plain output");
    }

    // ---- Unknown event: nothing runs ------------------------------------
    let none = hooks::run(&root_str, "NoSuchEvent", &json!({}));
    assert!(!none.blocked);
    assert!(none.output.is_empty());
    assert_eq!(none.reason, "");
}
