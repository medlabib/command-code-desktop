//! Lifecycle hooks: configuration loading and command execution.
//!
//! Hook files live at `<root>/.commandcode/hooks.json`,
//! `<root>/.cmd-ui/hooks.json`, `~/.commandcode/hooks.json`, and each plugin's
//! `hooks/hooks.json`, in that order. See [`load`] for the accepted JSON shape
//! and [`run`] for how entries are matched and interpreted.
//!
//! Commands run through the workspace shell (PowerShell on Windows, `sh`
//! elsewhere) with the workspace root as their working directory, the hook
//! input JSON on stdin, and `CCD_EVENT`, `CCD_TOOL` and `CCD_WORKSPACE` added
//! to the environment. A hook that does not finish within 30 seconds is
//! killed and reported as a non-blocking warning.

use std::io::{Read, Write};
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::thread;
use std::time::{Duration, Instant};

use regex::Regex;
use serde_json::Value;

use crate::util;

/// How long any single hook command may run.
const HOOK_TIMEOUT: Duration = Duration::from_secs(30);
/// How long to wait for stdout/stderr after the command has exited or been
/// killed. Prevents a detached grandchild holding the pipes open from
/// stalling the hook caller.
const DRAIN_TIMEOUT: Duration = Duration::from_secs(1);

/// One configured hook command.
#[derive(Clone, Debug)]
pub struct HookEntry {
    /// One of [`events`] (unknown event names are preserved as written).
    pub event: String,
    /// Regex or substring applied to `tool_name` for tool events only.
    pub matcher: String,
    pub command: String,
    /// `"workspace"`, `"user"`, or `"plugin:<name>"`.
    pub origin: String,
}

/// All hook entries discovered for a workspace, in execution order.
#[derive(Clone, Debug, Default)]
pub struct HookConfig {
    pub entries: Vec<HookEntry>,
}

/// Result of running the hooks for one event.
#[derive(Clone, Debug, Default)]
pub struct HookOutcome {
    /// A hook blocked the event; remaining hooks were not run.
    pub blocked: bool,
    /// Block reason (stdout of an exit-2 hook or the JSON `reason`).
    pub reason: String,
    /// Combined non-blocking output: added context, plain prompt/context
    /// output, and warnings for failed or timed-out hooks.
    pub output: String,
}

/// Hook event names recognized by the extension layer.
pub fn events() -> &'static [&'static str] {
    &[
        "SessionStart",
        "UserPromptSubmit",
        "PreToolUse",
        "PostToolUse",
        "Stop",
    ]
}

/// Load hook entries from workspace, user, and plugin hook files.
///
/// The accepted format is either the nested shape
/// `{"hooks": {"PreToolUse": [{"matcher": "regex", "hooks": [{"type": "command", "command": "..."}]}]}}`
/// or an entry with a direct `"command"` string instead of the nested
/// `"hooks"` array. When a group has both, the nested array wins. Entries are
/// appended in source order (`.commandcode/hooks.json`, `.cmd-ui/hooks.json`,
/// the user file, then plugins) and are never deduplicated.
pub fn load(root: &str) -> HookConfig {
    let root_path = Path::new(root);
    let mut entries = Vec::new();

    parse_hooks_file(
        &root_path.join(".commandcode").join("hooks.json"),
        "workspace",
        &mut entries,
    );
    parse_hooks_file(
        &root_path.join(".cmd-ui").join("hooks.json"),
        "workspace",
        &mut entries,
    );
    if let Some(home) = util::home_dir() {
        parse_hooks_file(
            &home.join(".commandcode").join("hooks.json"),
            "user",
            &mut entries,
        );
    }
    for (plugin_name, plugin_dir) in crate::plugins::plugin_roots(root) {
        parse_hooks_file(
            &plugin_dir.join("hooks").join("hooks.json"),
            &format!("plugin:{plugin_name}"),
            &mut entries,
        );
    }

    HookConfig { entries }
}

fn parse_hooks_file(path: &Path, origin: &str, entries: &mut Vec<HookEntry>) {
    let Ok(text) = std::fs::read_to_string(path) else {
        return;
    };
    let Ok(document) =
        serde_json::from_str::<Value>(text.strip_prefix('\u{feff}').unwrap_or(&text))
    else {
        return;
    };
    let Some(events) = document.get("hooks").and_then(Value::as_object) else {
        return;
    };
    for (event, groups) in events {
        let Some(groups) = groups.as_array() else {
            continue;
        };
        for group in groups {
            let matcher = group
                .get("matcher")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string();
            let nested = group.get("hooks").and_then(Value::as_array);
            let mut push = |command: &str| {
                if command.trim().is_empty() {
                    return;
                }
                entries.push(HookEntry {
                    event: event.clone(),
                    matcher: matcher.clone(),
                    command: command.to_string(),
                    origin: origin.to_string(),
                });
            };
            match nested {
                Some(hooks) => {
                    for hook in hooks {
                        if let Some(command) = hook.get("command").and_then(Value::as_str) {
                            push(command);
                        }
                    }
                }
                None => {
                    if let Some(command) = group.get("command").and_then(Value::as_str) {
                        push(command);
                    }
                }
            }
        }
    }
}

/// Run the hooks configured for `event`.
///
/// Entries run in configuration order. For `PreToolUse` and `PostToolUse` an
/// entry with a non-empty matcher is skipped unless the matcher matches
/// `input["tool_name"]` (the matcher is a regex; if it is not a valid regex it
/// is used as a substring). Other events ignore matchers. The first blocking
/// hook stops the loop.
///
/// Exit code 2 blocks with the trimmed stdout (or stderr when stdout is empty)
/// as the reason. An exit-0 JSON object with `"decision":"block"` or
/// `"continue":false` blocks; `hookSpecificOutput.additionalContext` is added
/// to `output`. Plain exit-0 text is added to `output` only for
/// `UserPromptSubmit`, `SessionStart` and `PostToolUse`. Other non-zero exits,
/// timeouts, and failures to start the shell are non-blocking warnings.
pub fn run(root: &str, event: &str, input: &Value) -> HookOutcome {
    let config = load(root);
    let tool_name = input.get("tool_name").and_then(Value::as_str).unwrap_or("");
    let matcher_applies = event == "PreToolUse" || event == "PostToolUse";
    let plain_text_events = matches!(event, "UserPromptSubmit" | "SessionStart" | "PostToolUse");
    let mut outcome = HookOutcome::default();

    for entry in config.entries.iter().filter(|entry| entry.event == event) {
        if matcher_applies
            && !entry.matcher.is_empty()
            && !matcher_matches(&entry.matcher, tool_name)
        {
            continue;
        }

        let execution = execute(root, event, &entry.command, input, HOOK_TIMEOUT);
        if execution.timed_out {
            push_output(
                &mut outcome,
                &format!(
                    "warning: hook timed out after {}s and was killed: {}",
                    HOOK_TIMEOUT.as_secs(),
                    entry.command
                ),
            );
            continue;
        }
        if let Some(error) = &execution.error {
            push_output(
                &mut outcome,
                &format!("warning: hook could not run: {error}"),
            );
            continue;
        }

        let stdout = execution.stdout.trim();
        let stderr = execution.stderr.trim();
        match execution.exit_code {
            Some(2) => {
                let reason = if stdout.is_empty() { stderr } else { stdout };
                outcome.blocked = true;
                outcome.reason = reason.to_string();
                break;
            }
            Some(0) => {
                if let Some(object) = parse_json_object(stdout) {
                    let decision = object
                        .get("decision")
                        .and_then(Value::as_str)
                        .unwrap_or_default();
                    let stop = object.get("continue").and_then(Value::as_bool) == Some(false);
                    if decision == "block" || stop {
                        let reason = object
                            .get("reason")
                            .and_then(Value::as_str)
                            .or_else(|| object.get("stopReason").and_then(Value::as_str))
                            .unwrap_or("blocked by hook");
                        outcome.blocked = true;
                        outcome.reason = reason.to_string();
                        break;
                    }
                    if let Some(context) = object
                        .pointer("/hookSpecificOutput/additionalContext")
                        .and_then(Value::as_str)
                    {
                        push_output(&mut outcome, context);
                    }
                } else if !stdout.is_empty() && plain_text_events {
                    push_output(&mut outcome, stdout);
                }
            }
            Some(code) => {
                let detail = if stderr.is_empty() { stdout } else { stderr };
                let warning = if detail.is_empty() {
                    format!("warning: hook exited with status {code}: {}", entry.command)
                } else {
                    format!("warning: hook exited with status {code}: {detail}")
                };
                push_output(&mut outcome, &warning);
            }
            None => {
                push_output(
                    &mut outcome,
                    &format!("warning: hook terminated unexpectedly: {}", entry.command),
                );
            }
        }
    }

    outcome
}

fn push_output(outcome: &mut HookOutcome, text: &str) {
    let text = text.trim();
    if text.is_empty() {
        return;
    }
    if !outcome.output.is_empty() {
        outcome.output.push('\n');
    }
    outcome.output.push_str(text);
}

fn parse_json_object(text: &str) -> Option<Value> {
    if !text.starts_with('{') {
        return None;
    }
    match serde_json::from_str::<Value>(text) {
        Ok(value) if value.is_object() => Some(value),
        _ => None,
    }
}

fn matcher_matches(matcher: &str, tool_name: &str) -> bool {
    match Regex::new(matcher) {
        Ok(regex) => regex.is_match(tool_name),
        Err(_) => tool_name.contains(matcher),
    }
}

fn shell_command(command: &str) -> Command {
    #[cfg(windows)]
    {
        // Windows PowerShell 5.1 reports 1 instead of the native exit code for
        // `powershell -Command <native command>` unless the script exits
        // explicitly. Append an exit-code passthrough so a hook that exits 2
        // is observed as exit 2 (and therefore blocks). A command that calls
        // `exit` itself ends the script before this epilogue runs; scripts
        // that never start a native process leave `$LASTEXITCODE` unset and
        // keep PowerShell's normal exit behavior.
        let script = format!("{command}\nif ($null -ne $LASTEXITCODE) {{ exit $LASTEXITCODE }}\n");
        let mut shell = Command::new("powershell.exe");
        shell
            .arg("-NoLogo")
            .arg("-NoProfile")
            .arg("-Command")
            .arg(script);
        shell
    }
    #[cfg(not(windows))]
    {
        let mut shell = Command::new("sh");
        shell.arg("-c").arg(command);
        shell
    }
}

struct Execution {
    exit_code: Option<i32>,
    stdout: String,
    stderr: String,
    timed_out: bool,
    error: Option<String>,
}

enum StreamKind {
    Stdout,
    Stderr,
}

fn spawn_drain<R: Read + Send + 'static>(
    mut reader: R,
    kind: StreamKind,
    sender: mpsc::Sender<(StreamKind, Vec<u8>)>,
) {
    let _ = thread::Builder::new()
        .name("cmdc-hook-drain".to_string())
        .spawn(move || {
            let mut buffer = Vec::new();
            let _ = reader.read_to_end(&mut buffer);
            let _ = sender.send((kind, buffer));
        });
}

/// Run one hook command with an explicit timeout. The process is polled with
/// `try_wait`; stdin writing and stdout/stderr draining each happen on helper
/// threads so a misbehaving hook cannot block the caller.
fn execute(root: &str, event: &str, command: &str, input: &Value, timeout: Duration) -> Execution {
    let tool_name = input.get("tool_name").and_then(Value::as_str).unwrap_or("");
    let mut shell = shell_command(command);
    shell
        .current_dir(root)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .env("CCD_EVENT", event)
        .env("CCD_TOOL", tool_name)
        .env("CCD_WORKSPACE", root);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        shell.creation_flags(CREATE_NO_WINDOW);
    }

    let mut child = match shell.spawn() {
        Ok(child) => child,
        Err(error) => {
            return Execution {
                exit_code: None,
                stdout: String::new(),
                stderr: String::new(),
                timed_out: false,
                error: Some(format!("failed to start hook command '{command}': {error}")),
            };
        }
    };

    // stdin is written on its own thread: a command that ignores stdin must
    // not block us when the payload exceeds the pipe buffer.
    if let Some(mut stdin) = child.stdin.take() {
        let mut payload = serde_json::to_string(input).unwrap_or_else(|_| "null".to_string());
        payload.push('\n');
        let _ = thread::Builder::new()
            .name("cmdc-hook-stdin".to_string())
            .spawn(move || {
                let _ = stdin.write_all(payload.as_bytes());
                let _ = stdin.flush();
            });
    }

    let (sender, receiver) = mpsc::channel();
    let has_stdout = match child.stdout.take() {
        Some(reader) => {
            spawn_drain(reader, StreamKind::Stdout, sender.clone());
            true
        }
        None => false,
    };
    let has_stderr = match child.stderr.take() {
        Some(reader) => {
            spawn_drain(reader, StreamKind::Stderr, sender.clone());
            true
        }
        None => false,
    };
    drop(sender);

    let deadline = Instant::now() + timeout;
    let mut exit_code = None;
    let mut timed_out = false;
    let mut error = None;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                exit_code = status.code();
                break;
            }
            Ok(None) => {
                if Instant::now() >= deadline {
                    timed_out = true;
                    let _ = child.kill();
                    let _ = child.wait();
                    break;
                }
                thread::sleep(Duration::from_millis(10));
            }
            Err(wait_error) => {
                error = Some(format!("waiting for hook command failed: {wait_error}"));
                let _ = child.kill();
                let _ = child.wait();
                break;
            }
        }
    }

    let mut stdout = Vec::new();
    let mut stderr = Vec::new();
    let mut got_stdout = !has_stdout;
    let mut got_stderr = !has_stderr;
    let drain_deadline = Instant::now() + DRAIN_TIMEOUT;
    while !(got_stdout && got_stderr) {
        let remaining = drain_deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            break;
        }
        match receiver.recv_timeout(remaining) {
            Ok((StreamKind::Stdout, bytes)) => {
                stdout = bytes;
                got_stdout = true;
            }
            Ok((StreamKind::Stderr, bytes)) => {
                stderr = bytes;
                got_stderr = true;
            }
            Err(_) => break,
        }
    }

    Execution {
        exit_code,
        stdout: String::from_utf8_lossy(&stdout).into_owned(),
        stderr: String::from_utf8_lossy(&stderr).into_owned(),
        timed_out,
        error,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn matcher_uses_regex_and_falls_back_to_substring() {
        assert!(matcher_matches("bash", "bash"));
        assert!(matcher_matches("^ba", "bash"));
        assert!(!matcher_matches("^bash$", "bash2"));
        assert!(matcher_matches("[", "x[y"));
        assert!(!matcher_matches("[", "xy"));
    }

    #[test]
    fn passes_event_tool_workspace_and_stdin() {
        #[cfg(windows)]
        let command = "Write-Output ('tool=' + $env:CCD_TOOL + ' event=' + $env:CCD_EVENT); [Console]::In.ReadToEnd()";
        #[cfg(not(windows))]
        let command = "printf 'tool=%s event=%s\\n' \"$CCD_TOOL\" \"$CCD_EVENT\"; cat";
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("..")
            .join("target")
            .join("test-tmp")
            .join(format!("cmdc-ext-hook-env-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&root);
        let execution = execute(
            &root.to_string_lossy(),
            "PreToolUse",
            command,
            &json!({"tool_name": "bash", "extra": true}),
            Duration::from_secs(15),
        );
        assert_eq!(
            execution.exit_code,
            Some(0),
            "stderr: {} error: {:?}",
            execution.stderr,
            execution.error
        );
        assert!(
            execution.stdout.contains("tool=bash event=PreToolUse"),
            "stdout: {:?}",
            execution.stdout
        );
        assert!(
            execution.stdout.contains("\"tool_name\":\"bash\""),
            "stdin JSON not forwarded: {:?}",
            execution.stdout
        );
    }

    #[test]
    fn times_out_hanging_hook_commands() {
        #[cfg(windows)]
        let command = "Start-Sleep -Seconds 5";
        #[cfg(not(windows))]
        let command = "sleep 5";
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("..")
            .join("target")
            .join("test-tmp")
            .join(format!("cmdc-ext-hook-timeout-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&root);
        let started = Instant::now();
        let execution = execute(
            &root.to_string_lossy(),
            "UserPromptSubmit",
            command,
            &json!({}),
            Duration::from_millis(300),
        );
        assert!(
            execution.timed_out,
            "expected timeout, got exit {:?} error {:?}",
            execution.exit_code, execution.error
        );
        assert!(
            started.elapsed() < Duration::from_secs(6),
            "timeout handling took too long"
        );
    }
}
