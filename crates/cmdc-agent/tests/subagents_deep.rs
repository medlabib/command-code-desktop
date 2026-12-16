//! Deep nesting and parallel subagent tests (no network).

use cmdc_agent::provider::{
    scripted_text, scripted_tool_call, ChatRequest, ChatResponse, Provider, StubProvider,
};
use cmdc_agent::{run_agent, AgentEvent, AgentRun, AutoApprover};
use serde_json::{json, Value};
use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

fn tmp(prefix: &str) -> (String, std::path::PathBuf) {
    let dir = cmdc_core::jsutil::test_dir(prefix);
    std::fs::create_dir_all(&dir).unwrap();
    (dir.display().to_string(), dir)
}

fn run<'a>(
    root: &'a str,
    provider: Arc<dyn Provider>,
    run_id: &'a str,
    depth: u32,
) -> AgentRun<'a> {
    AgentRun {
        root,
        mode: "agent",
        model: "stub/model",
        provider,
        session_id: Some("s1"),
        run_id,
        max_turns: 8,
        cancel: Arc::new(AtomicBool::new(false)),
        depth,
        extra_system: None,
        allowed_tools: None,
        allow_subagents: true,
    }
}

#[test]
fn nested_subagents_can_delegate_down_to_depth_limit() {
    let (root, dir) = tmp("agent-deep");
    std::fs::write(dir.join("a.txt"), "hello\n").unwrap();
    let provider = Arc::new(StubProvider::new(
        "stub",
        vec![
            scripted_tool_call(
                "invoke_subagent",
                json!({ "agent": "research", "prompt": "delegate deeper" }),
            ),
            scripted_tool_call(
                "invoke_subagent",
                json!({ "agent": "research", "prompt": "leaf task" }),
            ),
            scripted_tool_call("read_file", json!({ "path": "a.txt" })),
            scripted_text("leaf report"),
            scripted_text("nested done"),
            scripted_text("outer done"),
        ],
    ));
    let mut auto = AutoApprover;
    let mut ends: Vec<String> = Vec::new();
    let outcome = run_agent(
        run(&root, provider.clone(), "r-deep", 0),
        "delegate deep",
        &[],
        None,
        None,
        &mut auto,
        &mut |e| {
            if let AgentEvent::ToolEnd { name, ok, preview } = e {
                ends.push(format!("{}:{}:{}", name, ok, preview));
            }
        },
    );
    assert!(outcome.ok, "error: {:?}", outcome.error);
    assert_eq!(outcome.text, "outer done");
    // 3 tool calls (8 tokens each) + 3 text replies (6 tokens each)
    assert_eq!(outcome.usage["total_tokens"], json!(42));
    let reqs = provider.requests.lock().unwrap();
    assert_eq!(
        reqs.len(),
        6,
        "outer turn, depth-1 turn, depth-2 read+text, depth-1 final, outer final"
    );
    assert!(reqs[0]
        .tools
        .iter()
        .any(|t| t["function"]["name"] == "invoke_subagent"));
    // depth 1 (research) and depth 2 (research) both keep delegation tools (< MAX depth)
    assert!(reqs[1].system.contains("research subagent"));
    assert!(reqs[1]
        .tools
        .iter()
        .any(|t| t["function"]["name"] == "invoke_subagent"));
    assert!(reqs[2].system.contains("research subagent"));
    assert!(
        reqs[2]
            .tools
            .iter()
            .any(|t| t["function"]["name"] == "invoke_subagent"),
        "deep nested subagents must be able to delegate further"
    );
    assert!(ends.iter().any(|e| e.starts_with("invoke_subagent:true")));
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn depth_limit_refuses_further_delegation() {
    let (root, dir) = tmp("agent-depthlimit");
    let provider = Arc::new(StubProvider::new(
        "stub",
        vec![
            scripted_tool_call(
                "invoke_subagent",
                json!({ "agent": "research", "prompt": "too deep" }),
            ),
            scripted_text("stopped"),
        ],
    ));
    let mut auto = AutoApprover;
    let mut previews: Vec<String> = Vec::new();
    let outcome = run_agent(
        run(&root, provider.clone(), "r-limit", 10),
        "try to delegate at max depth",
        &[],
        None,
        None,
        &mut auto,
        &mut |e| {
            if let AgentEvent::ToolEnd { preview, .. } = e {
                previews.push(preview);
            }
        },
    );
    assert!(outcome.ok);
    assert_eq!(outcome.text, "stopped");
    assert!(
        previews
            .iter()
            .any(|p| p.contains("maximum subagent depth")),
        "depth 10 must refuse delegation: {:?}",
        previews
    );
    let _ = std::fs::remove_dir_all(&dir);
}

/// Provider for the parallel test: worker requests (identified by the
/// parallel system prompt) answer from the last user message; outer requests
/// pop a scripted queue. Deterministic regardless of thread scheduling.
struct FanProvider {
    outer: Mutex<VecDeque<ChatResponse>>,
}

impl Provider for FanProvider {
    fn name(&self) -> String {
        "fan".into()
    }
    fn stream_chat(
        &self,
        req: &ChatRequest,
        cancel: &Arc<AtomicBool>,
        on_delta: &mut dyn FnMut(&str),
    ) -> Result<ChatResponse, String> {
        if cancel.load(Ordering::Relaxed) {
            return Err("__aborted__".into());
        }
        let last = req
            .messages
            .iter()
            .rev()
            .find(|m| m.role == "user")
            .map(|m| m.content.clone())
            .unwrap_or_default();
        if req.system.contains("parallel batch") {
            let text = if last.contains("alpha") {
                "Alpha report: looked at src/alpha".to_string()
            } else if last.contains("beta") {
                "Beta report: looked at tests".to_string()
            } else {
                "Gamma report: looked at docs".to_string()
            };
            on_delta(&text);
            return Ok(ChatResponse {
                content: text,
                tool_calls: vec![],
                usage: Some(
                    json!({ "prompt_tokens": 4, "completion_tokens": 4, "total_tokens": 8 }),
                ),
                finish_reason: Some("stop".into()),
            });
        }
        let r = self
            .outer
            .lock()
            .unwrap()
            .pop_front()
            .unwrap_or(ChatResponse {
                content: "done".into(),
                ..Default::default()
            });
        if !r.content.is_empty() {
            on_delta(&r.content);
        }
        Ok(r)
    }
}

#[test]
fn parallel_subagents_run_read_only_and_merge_usage() {
    let (root, dir) = tmp("agent-parallel");
    let provider = Arc::new(FanProvider {
        outer: Mutex::new(VecDeque::from(vec![
            scripted_tool_call(
                "invoke_subagents",
                json!({ "tasks": [
                    { "prompt": "investigate alpha" },
                    { "agent": "research", "prompt": "investigate beta" },
                    { "prompt": "investigate gamma" }
                ] }),
            ),
            scripted_text("outer done"),
        ])),
    });
    let mut auto = AutoApprover;
    let mut events: Vec<String> = Vec::new();
    let outcome = run_agent(
        run(&root, provider.clone(), "r-par", 0),
        "run three investigations",
        &[],
        None,
        None,
        &mut auto,
        &mut |e| {
            if let AgentEvent::ToolEnd { name, ok, preview } = e {
                events.push(format!("{}:{}:{}", name, ok, preview));
            }
        },
    );
    assert!(outcome.ok, "error: {:?}", outcome.error);
    assert_eq!(outcome.text, "outer done");
    // 3 workers * 8 + outer tool call 8 + outer final 6
    assert_eq!(outcome.usage["total_tokens"], json!(38));
    let entry = events
        .iter()
        .find(|e| e.starts_with("invoke_subagents:"))
        .cloned()
        .unwrap_or_default();
    assert!(
        entry.contains(":true:") && entry.contains("parallel subagent(s) finished"),
        "got {:?}",
        events
    );
    let _ = dir;
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn parallel_subagent_validation_errors_are_reported() {
    let (root, dir) = tmp("agent-parerr");
    let provider = Arc::new(StubProvider::new(
        "stub",
        vec![
            scripted_tool_call("invoke_subagents", json!({ "tasks": [] })),
            scripted_tool_call(
                "invoke_subagents",
                json!({ "tasks": [
                {"prompt":"a"},{"prompt":"b"},{"prompt":"c"},{"prompt":"d"},{"prompt":"e"}
            ] }),
            ),
            scripted_text("ok"),
        ],
    ));
    let mut auto = AutoApprover;
    let mut previews: Vec<String> = Vec::new();
    let outcome = run_agent(
        run(&root, provider, "r-parerr", 0),
        "bad tasks",
        &[],
        None,
        None,
        &mut auto,
        &mut |e| {
            if let AgentEvent::ToolEnd { preview, .. } = e {
                previews.push(preview);
            }
        },
    );
    assert!(outcome.ok);
    assert!(
        previews.iter().any(|p| p.contains("1 to 4 tasks")),
        "got {:?}",
        previews
    );
    let _ = Value::Null;
    let _ = std::fs::remove_dir_all(&dir);
}
