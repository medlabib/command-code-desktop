//! Agent loop: context assembly → provider streaming → tool validation and
//! execution (staged edits, approvals, shell) → usage accounting → terminal.

use crate::provider::{ChatMessage, ChatRequest, Provider};
use crate::tools::{
    execute_tool, summarize_tool, tool_defs, Approver, AutoApprover, ToolOutcome, WRITE_TOOLS,
};
use cmdc_core::context::build_context;
use cmdc_core::jsutil::cap_str;
use cmdc_core::sessions::Message;
use cmdc_core::subagents;
use serde_json::{json, Value};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

const MAX_SUBAGENT_DEPTH: u32 = 10;
const MAX_SUBAGENT_CALLS_PER_RUN: u32 = 6;
const MAX_PARALLEL_SUBAGENTS: usize = 4;

#[derive(Debug, Clone)]
pub enum AgentEvent {
    Delta(String),
    TurnStart(u32),
    ContextBuilt(Value),
    ToolStart {
        name: String,
        summary: String,
    },
    ToolEnd {
        name: String,
        ok: bool,
        preview: String,
    },
    EditApplied {
        path: String,
    },
    EditRejected {
        path: String,
    },
    Done {
        text: String,
        turns: u32,
        usage: Value,
        changed_files: Vec<String>,
        turn_limit_reached: bool,
    },
    Error {
        message: String,
    },
    Aborted,
}

#[derive(Debug, Clone)]
pub struct AgentOutcome {
    pub ok: bool,
    pub text: String,
    pub usage: Value,
    pub turns: u32,
    pub changed_files: Vec<String>,
    pub aborted: bool,
    pub error: Option<String>,
}

pub struct AgentRun<'a> {
    pub root: &'a str,
    pub mode: &'a str,
    pub model: &'a str,
    pub provider: Arc<dyn Provider>,
    pub session_id: Option<&'a str>,
    pub run_id: &'a str,
    pub max_turns: u32,
    pub cancel: Arc<AtomicBool>,
    /// Nesting depth for subagent runs (top-level = 0).
    pub depth: u32,
    /// Extra system instructions prepended for a custom subagent persona.
    pub extra_system: Option<String>,
    /// Tool allow-list for a subagent; None means all tools.
    pub allowed_tools: Option<Vec<String>>,
    /// Whether this run may invoke subagents (top-level only).
    pub allow_subagents: bool,
}

fn num(v: Option<&Value>) -> f64 {
    v.and_then(|x| x.as_f64()).unwrap_or(0.0)
}

fn usage_json(prompt: f64, completion: f64, total: f64) -> Value {
    use cmdc_core::jsutil::njson;
    json!({ "prompt_tokens": njson(prompt), "completion_tokens": njson(completion), "total_tokens": njson(total) })
}

struct SubagentResult {
    outcome: ToolOutcome,
    usage: Option<Value>,
}

/// Execute the `invoke_subagent` tool: run a nested agent with a clean
/// context and its own persona/tool allow-list, bubbling approvals through
/// the parent's approver. Changes made by the subagent are returned and
/// counted toward the parent run.
fn run_subagent_tool(
    provider: Arc<dyn Provider>,
    run: &AgentRun<'_>,
    args: &Value,
    turns: u32,
    approver: &mut dyn Approver,
) -> SubagentResult {
    let fail = |msg: String| SubagentResult {
        outcome: ToolOutcome {
            ok: false,
            output: msg,
            changed_files: vec![],
        },
        usage: None,
    };
    let sub_prompt = args
        .get("prompt")
        .and_then(|p| p.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    if sub_prompt.is_empty() {
        return fail("Error: invoke_subagent requires a non-empty prompt".into());
    }
    if run.depth >= MAX_SUBAGENT_DEPTH {
        return fail(format!(
            "Error: maximum subagent depth ({}) reached",
            MAX_SUBAGENT_DEPTH
        ));
    }
    let requested = args
        .get("agent")
        .and_then(|a| a.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    let defs = subagents::discover(run.root);
    let read_only: Vec<String> = [
        "read_file",
        "read_range",
        "list_files",
        "search_files",
        "grep",
        "git_status",
        "git_diff",
        "memory_search",
        "fetch_url",
        "diagnostics",
    ]
    .iter()
    .map(|s| s.to_string())
    .collect();
    let mut read_only = read_only;
    read_only.push("invoke_subagent".to_string());
    read_only.push("invoke_subagents".to_string());
    let (sub_mode, extra_system, allowed_tools, model): (
        &str,
        String,
        Option<Vec<String>>,
        String,
    ) = if requested.is_empty() || requested == "research" {
        (
                "plan",
                "You are a research subagent. Investigate the workspace read-only with the available tools and report concise, concrete findings with file paths and line numbers. Do not propose edits.".to_string(),
                Some(read_only),
                run.model.to_string(),
            )
    } else if let Some(def) = subagents::find(&defs, &requested) {
        let mapped: Vec<String> = def
            .tools
            .iter()
            .map(|t| match t.as_str() {
                "run_command" => "bash".to_string(),
                "apply_patch" => "edit_file".to_string(),
                other => other.trim_start_matches("functions.").to_string(),
            })
            .filter(|t| !t.is_empty() && t != "invoke_subagent")
            .collect();
        let allowed = if mapped.is_empty() {
            None
        } else {
            Some(mapped)
        };
        let def_model = def
            .model
            .clone()
            .filter(|m| m != "inherit")
            .unwrap_or_else(|| run.model.to_string());
        (run.mode, def.body.clone(), allowed, def_model)
    } else {
        (
                run.mode,
                format!(
                    "You are a general subagent named \"{}\". Complete the assigned task and report back concisely with concrete results.",
                    requested
                ),
                None,
                run.model.to_string(),
            )
    };
    let label = if requested.is_empty() {
        "general".to_string()
    } else {
        requested
    };
    let sub_run_id = format!("{}-sub{}", run.run_id, turns);
    let mut noop = |_e: AgentEvent| {};
    let outcome = run_agent(
        AgentRun {
            root: run.root,
            mode: sub_mode,
            model: &model,
            provider,
            session_id: run.session_id,
            run_id: &sub_run_id,
            max_turns: run.max_turns.clamp(2, 12),
            cancel: run.cancel.clone(),
            depth: run.depth + 1,
            extra_system: Some(extra_system),
            allowed_tools,
            allow_subagents: run.depth + 1 < MAX_SUBAGENT_DEPTH,
        },
        &sub_prompt,
        &[],
        None,
        None,
        approver,
        &mut noop,
    );
    let usage = Some(outcome.usage.clone());
    let changed_files = outcome.changed_files.clone();
    if outcome.aborted {
        return SubagentResult {
            outcome: ToolOutcome {
                ok: false,
                output: format!("Subagent {} was aborted.", label),
                changed_files,
            },
            usage,
        };
    }
    if !outcome.ok {
        return SubagentResult {
            outcome: ToolOutcome {
                ok: false,
                output: format!(
                    "Subagent {} failed: {}",
                    label,
                    outcome.error.clone().unwrap_or_default()
                ),
                changed_files,
            },
            usage,
        };
    }
    let tokens = usage
        .as_ref()
        .and_then(|u| u.get("total_tokens"))
        .and_then(|v| v.as_f64())
        .unwrap_or(0.0);
    SubagentResult {
        outcome: ToolOutcome {
            ok: true,
            output: format!(
                "Subagent {} finished in {} turn(s), {} tokens.\n\n{}",
                label,
                outcome.turns,
                tokens,
                cap_str(&outcome.text, 12_000)
            ),
            changed_files,
        },
        usage,
    }
}

/// Run several read-only subagents in parallel (threads). Each gets a clean
/// context; they never receive write tools and cannot delegate further. The
/// combined report and merged usage are returned to the parent tool loop.
fn run_parallel_subagents(run: &AgentRun<'_>, args: &Value, turns: u32) -> SubagentResult {
    let fail = |msg: String| SubagentResult {
        outcome: ToolOutcome {
            ok: false,
            output: msg,
            changed_files: vec![],
        },
        usage: None,
    };
    if run.depth >= MAX_SUBAGENT_DEPTH {
        return fail(format!(
            "Error: maximum subagent depth ({}) reached",
            MAX_SUBAGENT_DEPTH
        ));
    }
    let tasks = args
        .get("tasks")
        .and_then(|t| t.as_array())
        .cloned()
        .unwrap_or_default();
    if tasks.is_empty() || tasks.len() > MAX_PARALLEL_SUBAGENTS {
        return fail(format!(
            "Error: invoke_subagents requires 1 to {} tasks",
            MAX_PARALLEL_SUBAGENTS
        ));
    }
    let defs = subagents::discover(run.root);
    let read_only: Vec<String> = [
        "read_file",
        "read_range",
        "list_files",
        "search_files",
        "grep",
        "git_status",
        "git_diff",
        "memory_search",
        "fetch_url",
        "diagnostics",
    ]
    .iter()
    .map(|s| s.to_string())
    .collect();
    let mut handles = Vec::new();
    for (i, task) in tasks.iter().enumerate() {
        let sub_prompt = task
            .get("prompt")
            .and_then(|p| p.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        if sub_prompt.is_empty() {
            return fail(format!(
                "Error: invoke_subagents task {} requires a non-empty prompt",
                i + 1
            ));
        }
        let requested = task
            .get("agent")
            .and_then(|a| a.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        let label = if requested.is_empty() {
            "research".to_string()
        } else {
            requested.clone()
        };
        let (extra_system, model): (String, String) = if requested.is_empty()
            || requested == "research"
        {
            (
                "You are a research subagent running read-only in a parallel batch. Investigate the workspace with the available tools and report concise, concrete findings with file paths and line numbers. Do not propose edits.".to_string(),
                run.model.to_string(),
            )
        } else if let Some(def) = subagents::find(&defs, &requested) {
            let model = def
                .model
                .clone()
                .filter(|m| m != "inherit")
                .unwrap_or_else(|| run.model.to_string());
            (
                format!(
                    "{}\n\nYou are running as a read-only research subagent in a parallel batch; you cannot edit files.",
                    def.body
                ),
                model,
            )
        } else {
            (
                format!(
                    "You are a read-only research subagent named \"{}\" running in a parallel batch. Report concise, concrete findings. Do not propose edits.",
                    requested
                ),
                run.model.to_string(),
            )
        };
        let provider = run.provider.clone();
        let root_owned = run.root.to_string();
        let model_owned = model;
        let cancel = run.cancel.clone();
        let run_id = run.run_id.to_string();
        let depth = run.depth + 1;
        let max_turns = run.max_turns.clamp(2, 8);
        let allowed = read_only.clone();
        handles.push(std::thread::spawn(move || {
            let worker_run_id = format!("{}-p{}", run_id, turns + i as u32);
            let mut noop = |_e: AgentEvent| {};
            let mut auto = AutoApprover;
            let outcome = run_agent(
                AgentRun {
                    root: &root_owned,
                    mode: "plan",
                    model: &model_owned,
                    provider,
                    session_id: None,
                    run_id: &worker_run_id,
                    max_turns,
                    cancel,
                    depth,
                    extra_system: Some(extra_system),
                    allowed_tools: Some(allowed),
                    allow_subagents: false,
                },
                &sub_prompt,
                &[],
                None,
                None,
                &mut auto,
                &mut noop,
            );
            (i, label, outcome)
        }));
    }
    let mut prompt_tokens = 0.0;
    let mut completion_tokens = 0.0;
    let mut total_tokens = 0.0;
    let mut all_ok = true;
    let mut parts: Vec<String> = Vec::new();
    let mut changed: Vec<String> = Vec::new();
    for handle in handles {
        match handle.join() {
            Ok((i, label, outcome)) => {
                let u = &outcome.usage;
                prompt_tokens += num(u.get("prompt_tokens"));
                completion_tokens += num(u.get("completion_tokens"));
                total_tokens += num(u.get("total_tokens"));
                changed.extend(outcome.changed_files.clone());
                if !outcome.ok || outcome.aborted {
                    all_ok = false;
                    parts.push(format!(
                        "### Worker {} ({})\nfailed: {}",
                        i + 1,
                        label,
                        outcome.error.clone().unwrap_or_else(|| "aborted".into())
                    ));
                } else {
                    parts.push(format!(
                        "### Worker {} ({})\n{} turn(s), {} tokens\n{}",
                        i + 1,
                        label,
                        outcome.turns,
                        outcome
                            .usage
                            .get("total_tokens")
                            .and_then(|v| v.as_f64())
                            .unwrap_or(0.0),
                        cap_str(&outcome.text, 6000)
                    ));
                }
            }
            Err(_) => {
                all_ok = false;
                parts.push("### Worker (thread panicked)".to_string());
            }
        }
    }
    SubagentResult {
        outcome: ToolOutcome {
            ok: all_ok,
            output: format!(
                "{} parallel subagent(s) finished.\n\n{}",
                parts.len(),
                parts.join("\n\n")
            ),
            changed_files: changed,
        },
        usage: Some(usage_json(prompt_tokens, completion_tokens, total_tokens)),
    }
}
fn run_stop_hook(root: &str, session_id: Option<&str>, text: &str) {
    let _ = cmdc_ext::hooks::run(
        root,
        "Stop",
        &json!({
            "hook_event_name": "Stop",
            "last_assistant_message": cap_str(text, 4000),
            "session_id": session_id,
            "cwd": root,
        }),
    );
}
/// Run one agent turn-loop. Emits events through `emit`; returns the outcome.
pub fn run_agent(
    run: AgentRun<'_>,
    prompt: &str,
    history: &[Message],
    snapshot: Option<Value>,
    git: Option<Value>,
    approver: &mut dyn Approver,
    emit: &mut dyn FnMut(AgentEvent),
) -> AgentOutcome {
    let mut built = build_context(
        run.root,
        prompt,
        snapshot.as_ref(),
        history,
        git.as_ref(),
        32_000,
    );
    emit(AgentEvent::ContextBuilt(built.inspect.clone()));
    if let Some(extra) = &run.extra_system {
        built.system = format!("{}\n\n{}", extra, built.system);
    }
    if run.allow_subagents {
        let defs = subagents::discover(run.root);
        let mut delegation = String::from(
            "\n\n## Delegation\nUse invoke_subagent for independent work: pass a self-contained prompt. agent=\"research\" runs a read-only codebase investigation; custom subagents listed below may also be used; omit agent for a general subagent. Subagents start with a clean context and return a report; summarize it for the user.",
        );
        if defs.is_empty() {
            delegation.push_str("\nNo custom subagents are defined in .agents/agents/.");
        } else {
            delegation.push_str("\nCustom subagents:\n");
            delegation.push_str(&subagents::describe_all(&defs));
        }
        delegation.push_str("\\nUse invoke_subagents with tasks:[{agent?, prompt}] to run up to 4 read-only research subagents in parallel.");
        built.system.push_str(&delegation);
        let skills = cmdc_ext::skills::discover(run.root);
        if !skills.is_empty() {
            let catalog = cmdc_ext::skills::catalog(&skills);
            built.system.push_str(&format!(
                "\n\n## Skills\n{}\nUse the use_skill tool with a skill name to load its full instructions when relevant.",
                catalog
            ));
        }
    }

    let session_hook = cmdc_ext::hooks::run(
        run.root,
        "SessionStart",
        &json!({ "session_id": run.session_id, "cwd": run.root }),
    );
    if session_hook.blocked {
        emit(AgentEvent::Error {
            message: format!("Blocked by hook: {}", session_hook.reason),
        });
        return AgentOutcome {
            ok: false,
            text: String::new(),
            usage: usage_json(0.0, 0.0, 0.0),
            turns: 0,
            changed_files: vec![],
            aborted: false,
            error: Some(format!("hook blocked: {}", session_hook.reason)),
        };
    }
    if !session_hook.output.is_empty() {
        built.system.push_str(&format!(
            "\n\n[session hook]\n{}",
            cap_str(&session_hook.output, 2000)
        ));
    }
    let prompt_hook = cmdc_ext::hooks::run(
        run.root,
        "UserPromptSubmit",
        &json!({ "prompt": prompt, "session_id": run.session_id, "cwd": run.root }),
    );
    if prompt_hook.blocked {
        let reason = if prompt_hook.reason.trim().is_empty() {
            "blocked by UserPromptSubmit hook".to_string()
        } else {
            prompt_hook.reason
        };
        emit(AgentEvent::Error {
            message: format!("Blocked by hook: {}", reason),
        });
        return AgentOutcome {
            ok: false,
            text: String::new(),
            usage: usage_json(0.0, 0.0, 0.0),
            turns: 0,
            changed_files: vec![],
            aborted: false,
            error: Some(format!("hook blocked: {}", reason)),
        };
    }
    if !prompt_hook.output.is_empty() {
        built.system.push_str(&format!(
            "\n\n[prompt hook context]\n{}",
            cap_str(&prompt_hook.output, 2000)
        ));
    }
    let mut messages: Vec<ChatMessage> = built
        .history
        .iter()
        .filter(|m| m.role == "user" || m.role == "assistant")
        .map(|m| ChatMessage {
            role: m.role.clone(),
            content: m.content.clone(),
            ..Default::default()
        })
        .collect();
    let mut user_content = prompt.to_string();
    if let Some(of) = &built.open_file {
        user_content.push_str(&format!(
            "\n\n--- {} ---\n{}",
            of.get("path")
                .and_then(|p| p.as_str())
                .unwrap_or("open file"),
            of.get("content").and_then(|c| c.as_str()).unwrap_or("")
        ));
    }
    if let Some(sel) = &built.selection {
        user_content.push_str(&format!("\n\n--- selection ---\n{}", sel));
    }
    for att in &built.attachments {
        if let (Some(p), Some(c)) = (
            att.get("path").and_then(|v| v.as_str()),
            att.get("content").and_then(|v| v.as_str()),
        ) {
            user_content.push_str(&format!("\n\n--- {} ---\n{}", p, c));
        }
    }
    messages.push(ChatMessage::user(&user_content));

    let mut tools = tool_defs();
    tools.extend(cmdc_ext::mcp::tool_definitions(run.root));
    if let Some(allowed) = &run.allowed_tools {
        tools.retain(|t| {
            t["function"]["name"]
                .as_str()
                .map(|n| allowed.iter().any(|a| a == n))
                .unwrap_or(false)
        });
    }
    if !run.allow_subagents || run.depth >= MAX_SUBAGENT_DEPTH {
        tools.retain(|t| {
            !matches!(
                t["function"]["name"].as_str(),
                Some("invoke_subagent") | Some("invoke_subagents")
            )
        });
    }
    let max_turns = run.max_turns.max(1);
    let mut turns = 0u32;
    let mut prompt_tokens = 0.0;
    let mut completion_tokens = 0.0;
    let mut total_tokens = 0.0;
    let mut changed: Vec<String> = Vec::new();
    let mut sub_calls = 0u32;
    let mut last_text = String::new();

    let finish_err = |turns: u32,
                      changed: Vec<String>,
                      prompt: f64,
                      completion: f64,
                      total: f64,
                      error: String,
                      aborted: bool,
                      emit: &mut dyn FnMut(AgentEvent)|
     -> AgentOutcome {
        if aborted {
            emit(AgentEvent::Aborted);
        } else {
            emit(AgentEvent::Error {
                message: error.clone(),
            });
        }
        AgentOutcome {
            ok: false,
            text: String::new(),
            usage: usage_json(prompt, completion, total),
            turns,
            changed_files: changed,
            aborted,
            error: Some(error),
        }
    };

    while turns < max_turns {
        if run.cancel.load(Ordering::Relaxed) {
            return finish_err(
                turns,
                changed,
                prompt_tokens,
                completion_tokens,
                total_tokens,
                "aborted".into(),
                true,
                emit,
            );
        }
        turns += 1;
        emit(AgentEvent::TurnStart(turns));
        let req = ChatRequest {
            model: run.model.to_string(),
            system: built.system.clone(),
            messages: messages.clone(),
            tools: tools.clone(),
            max_tokens: 8192,
            temperature: None,
            model_meta: None,
        };
        let res = run.provider.stream_chat(&req, &run.cancel, &mut |d| {
            emit(AgentEvent::Delta(d.to_string()))
        });
        let resp = match res {
            Ok(r) => r,
            Err(e) => {
                if e == "__aborted__" || run.cancel.load(Ordering::Relaxed) {
                    return finish_err(
                        turns,
                        changed,
                        prompt_tokens,
                        completion_tokens,
                        total_tokens,
                        "aborted".into(),
                        true,
                        emit,
                    );
                }
                return finish_err(
                    turns,
                    changed,
                    prompt_tokens,
                    completion_tokens,
                    total_tokens,
                    e,
                    false,
                    emit,
                );
            }
        };
        if let Some(u) = &resp.usage {
            let p = num(u.get("prompt_tokens").or_else(|| u.get("input_tokens")));
            let c = num(u
                .get("completion_tokens")
                .or_else(|| u.get("output_tokens")));
            let t = num(u.get("total_tokens").or_else(|| u.get("totalTokens")));
            prompt_tokens += p;
            completion_tokens += c;
            total_tokens += if t > 0.0 { t } else { p + c };
        }
        if !resp.content.is_empty() {
            last_text = resp.content.clone();
        }
        if resp.tool_calls.is_empty() {
            let text = if resp.content.is_empty() {
                last_text.clone()
            } else {
                resp.content.clone()
            };
            run_stop_hook(run.root, run.session_id, &text);
            emit(AgentEvent::Done {
                text: text.clone(),
                turns,
                usage: usage_json(prompt_tokens, completion_tokens, total_tokens),
                changed_files: changed.clone(),
                turn_limit_reached: false,
            });
            return AgentOutcome {
                ok: true,
                text,
                usage: usage_json(prompt_tokens, completion_tokens, total_tokens),
                turns,
                changed_files: changed,
                aborted: false,
                error: None,
            };
        }
        messages.push(ChatMessage {
            role: "assistant".into(),
            content: resp.content.clone(),
            tool_calls: Some(resp.tool_calls.clone()),
            tool_call_id: None,
            name: None,
        });
        for tc in &resp.tool_calls {
            if run.cancel.load(Ordering::Relaxed) {
                return finish_err(
                    turns,
                    changed,
                    prompt_tokens,
                    completion_tokens,
                    total_tokens,
                    "aborted".into(),
                    true,
                    emit,
                );
            }
            let f = tc.get("function").cloned().unwrap_or(Value::Null);
            let name = f
                .get("name")
                .and_then(|n| n.as_str())
                .unwrap_or("")
                .to_string();
            let id = tc
                .get("id")
                .and_then(|i| i.as_str())
                .unwrap_or("")
                .to_string();
            let args_raw = f.get("arguments").and_then(|a| a.as_str()).unwrap_or("{}");
            let args: Value = serde_json::from_str(args_raw).unwrap_or_else(|_| json!({}));
            let summary = summarize_tool(&name, &args);
            emit(AgentEvent::ToolStart {
                name: name.clone(),
                summary,
            });
            if name == "invoke_subagent" || name == "invoke_subagents" {
                let result = if sub_calls >= MAX_SUBAGENT_CALLS_PER_RUN {
                    SubagentResult {
                        outcome: ToolOutcome {
                            ok: false,
                            output: format!(
                                "Error: subagent budget exhausted for this run (max {} delegation calls).",
                                MAX_SUBAGENT_CALLS_PER_RUN
                            ),
                            changed_files: vec![],
                        },
                        usage: None,
                    }
                } else {
                    sub_calls += 1;
                    if name == "invoke_subagent" {
                        run_subagent_tool(run.provider.clone(), &run, &args, turns, approver)
                    } else {
                        run_parallel_subagents(&run, &args, turns)
                    }
                };
                if let Some(u) = result.usage.as_ref() {
                    prompt_tokens += num(u.get("prompt_tokens"));
                    completion_tokens += num(u.get("completion_tokens"));
                    total_tokens += num(u.get("total_tokens"));
                }
                emit(AgentEvent::ToolEnd {
                    name: name.clone(),
                    ok: result.outcome.ok,
                    preview: cap_str(&result.outcome.output, 400),
                });
                for p in &result.outcome.changed_files {
                    changed.push(p.clone());
                }
                messages.push(ChatMessage {
                    role: "tool".into(),
                    content: result.outcome.output,
                    tool_calls: None,
                    tool_call_id: if id.is_empty() { None } else { Some(id) },
                    name: if name.is_empty() { None } else { Some(name) },
                });
                continue;
            }
            let pre_input = json!({
                "hook_event_name": "PreToolUse",
                "tool_name": name,
                "tool_input": args,
                "session_id": run.session_id,
                "cwd": run.root,
            });
            let pre = cmdc_ext::hooks::run(run.root, "PreToolUse", &pre_input);
            if pre.blocked {
                let reason = if pre.reason.trim().is_empty() {
                    "blocked by PreToolUse hook".to_string()
                } else {
                    pre.reason
                };
                emit(AgentEvent::ToolEnd {
                    name: name.clone(),
                    ok: false,
                    preview: cap_str(&format!("Blocked by hook: {}", reason), 400),
                });
                messages.push(ChatMessage {
                    role: "tool".into(),
                    content: format!("Blocked by PreToolUse hook: {}", reason),
                    tool_calls: None,
                    tool_call_id: if id.is_empty() { None } else { Some(id) },
                    name: if name.is_empty() { None } else { Some(name) },
                });
                continue;
            }
            let mut outcome = execute_tool(
                run.root,
                run.mode,
                run.run_id,
                run.session_id,
                &name,
                &args,
                approver,
            );
            let post_input = json!({
                "hook_event_name": "PostToolUse",
                "tool_name": name,
                "tool_input": args,
                "tool_response": cap_str(&outcome.output, 4000),
                "session_id": run.session_id,
                "cwd": run.root,
            });
            let post = cmdc_ext::hooks::run(run.root, "PostToolUse", &post_input);
            if !post.output.is_empty() {
                outcome.output.push_str("\n[hook] ");
                outcome.output.push_str(&cap_str(&post.output, 1000));
            }
            let is_write = WRITE_TOOLS.contains(&name.as_str());
            if is_write {
                let path = args
                    .get("path")
                    .and_then(|p| p.as_str())
                    .unwrap_or("")
                    .to_string();
                if !outcome.changed_files.is_empty() {
                    changed.push(path.clone());
                    emit(AgentEvent::EditApplied { path });
                } else if outcome.output.to_lowercase().contains("rejected") {
                    emit(AgentEvent::EditRejected { path });
                }
            }
            emit(AgentEvent::ToolEnd {
                name: name.clone(),
                ok: outcome.ok,
                preview: cap_str(&outcome.output, 400),
            });
            messages.push(ChatMessage {
                role: "tool".into(),
                content: outcome.output,
                tool_calls: None,
                tool_call_id: if id.is_empty() { None } else { Some(id) },
                name: if name.is_empty() { None } else { Some(name) },
            });
        }
    }
    run_stop_hook(run.root, run.session_id, &last_text);
    emit(AgentEvent::Done {
        text: last_text.clone(),
        turns,
        usage: usage_json(prompt_tokens, completion_tokens, total_tokens),
        changed_files: changed.clone(),
        turn_limit_reached: true,
    });
    AgentOutcome {
        ok: true,
        text: last_text,
        usage: usage_json(prompt_tokens, completion_tokens, total_tokens),
        turns,
        changed_files: changed,
        aborted: false,
        error: None,
    }
}
