//! Agent loop: context assembly → provider streaming → tool validation and
//! execution (staged edits, approvals, shell) → usage accounting → terminal.

use crate::provider::{ChatMessage, ChatRequest, Provider};
use crate::tools::{execute_tool, summarize_tool, tool_defs, Approver, WRITE_TOOLS};
use cmdc_core::context::build_context;
use cmdc_core::jsutil::cap_str;
use cmdc_core::sessions::Message;
use serde_json::{json, Value};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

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
}

fn num(v: Option<&Value>) -> f64 {
    v.and_then(|x| x.as_f64()).unwrap_or(0.0)
}

fn usage_json(prompt: f64, completion: f64, total: f64) -> Value {
    use cmdc_core::jsutil::njson;
    json!({ "prompt_tokens": njson(prompt), "completion_tokens": njson(completion), "total_tokens": njson(total) })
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
    let built = build_context(
        run.root,
        prompt,
        snapshot.as_ref(),
        history,
        git.as_ref(),
        32_000,
    );
    emit(AgentEvent::ContextBuilt(built.inspect.clone()));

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
    messages.push(ChatMessage::user(&user_content));

    let tools = tool_defs();
    let max_turns = run.max_turns.max(1);
    let mut turns = 0u32;
    let mut prompt_tokens = 0.0;
    let mut completion_tokens = 0.0;
    let mut total_tokens = 0.0;
    let mut changed: Vec<String> = Vec::new();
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
            let outcome = execute_tool(
                run.root,
                run.mode,
                run.run_id,
                run.session_id,
                &name,
                &args,
                approver,
            );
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
