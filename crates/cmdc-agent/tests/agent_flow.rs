//! Headless agent-flow tests with a scripted provider (no network, no keys).

use cmdc_agent::provider::{scripted_text, scripted_tool_call, ChatResponse, StubProvider};
use cmdc_agent::{run_agent, AgentEvent, AgentRun, AutoApprover, DenyApprover, Provider};
use serde_json::json;
use std::sync::atomic::AtomicBool;
use std::sync::Arc;

fn tmp_ws() -> (String, std::path::PathBuf) {
    let dir = cmdc_core::jsutil::test_dir("agent-flow");
    std::fs::create_dir_all(&dir).unwrap();
    (dir.display().to_string(), dir)
}

#[test]
fn read_edit_approve_flow_updates_file_and_counts_usage() {
    let (root, dir) = tmp_ws();
    std::fs::write(dir.join("a.txt"), "hello\n").unwrap();
    let provider = Arc::new(StubProvider::new(
        "stub",
        vec![
            scripted_tool_call("read_file", json!({ "path": "a.txt" })),
            scripted_tool_call(
                "edit_file",
                json!({ "path": "a.txt", "old_string": "hello", "new_string": "HELLO" }),
            ),
            scripted_text("Edited a.txt"),
        ],
    ));
    let mut events: Vec<String> = Vec::new();
    let mut approver = AutoApprover;
    let outcome = run_agent(
        AgentRun {
            root: &root,
            mode: "agent",
            model: "stub/model",
            provider: provider.clone(),
            session_id: Some("s1"),
            run_id: "r1",
            max_turns: 5,
            cancel: Arc::new(AtomicBool::new(false)),
            depth: 0,
            extra_system: None,
            allowed_tools: None,
            allow_subagents: true,
        },
        "edit a.txt",
        &[],
        None,
        None,
        &mut approver,
        &mut |e| match e {
            AgentEvent::Delta(t) => events.push("delta:".to_string() + &t),
            AgentEvent::ToolStart { name, .. } => events.push(format!("tool-start:{}", name)),
            AgentEvent::ToolEnd { name, ok, .. } => {
                events.push(format!("tool-end:{}:{}", name, ok))
            }
            AgentEvent::EditApplied { path } => events.push(format!("edit-applied:{}", path)),
            AgentEvent::ContextBuilt(_) => events.push("context".into()),
            AgentEvent::Done { text, .. } => events.push(format!("done:{}", text)),
            _ => {}
        },
    );
    assert!(outcome.ok, "error: {:?}", outcome.error);
    assert_eq!(outcome.text, "Edited a.txt");
    assert_eq!(
        std::fs::read_to_string(dir.join("a.txt")).unwrap(),
        "HELLO\n"
    );
    assert!(outcome.changed_files.contains(&"a.txt".to_string()));
    assert_eq!(outcome.usage["total_tokens"], json!(22), "8 + 8 + 6 tokens");
    assert!(events.contains(&"context".to_string()));
    assert!(events.iter().any(|e| e == "tool-start:read_file"));
    assert!(events.iter().any(|e| e == "tool-start:edit_file"));
    assert!(events.iter().any(|e| e == "tool-end:edit_file:true"));
    assert!(events.iter().any(|e| e == "edit-applied:a.txt"));
    assert!(events.iter().any(|e| e == "done:Edited a.txt"));
    assert_eq!(
        provider.requests.lock().unwrap().len(),
        3,
        "three provider turns"
    );
    // System prompt carried instructions/git context and the workspace root.
    let first = &provider.requests.lock().unwrap()[0];
    assert!(first.system.contains("Workspace root:"));
    assert!(!first.tools.is_empty(), "tools advertised to the provider");
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn denial_keeps_file_unchanged_and_plan_mode_blocks_writes() {
    // denial
    let (root, dir) = tmp_ws();
    let provider = Arc::new(StubProvider::new(
        "stub",
        vec![
            scripted_tool_call(
                "write_file",
                json!({ "path": "new.txt", "content": "data" }),
            ),
            scripted_text("refused"),
        ],
    ));
    let mut deny = DenyApprover;
    let outcome = run_agent(
        AgentRun {
            root: &root,
            mode: "agent",
            model: "stub",
            provider: provider.clone(),
            session_id: None,
            run_id: "r2",
            max_turns: 3,
            cancel: Arc::new(AtomicBool::new(false)),
            depth: 0,
            extra_system: None,
            allowed_tools: None,
            allow_subagents: true,
        },
        "write a file",
        &[],
        None,
        None,
        &mut deny,
        &mut |_| {},
    );
    assert!(outcome.ok, "agent still finishes after a rejected edit");
    assert!(
        !dir.join("new.txt").exists(),
        "denied write must not create the file"
    );

    // plan mode: write refused without touching disk or asking approval
    let provider2 = Arc::new(StubProvider::new(
        "stub",
        vec![
            scripted_tool_call("write_file", json!({ "path": "plan.txt", "content": "x" })),
            scripted_text("done"),
        ],
    ));
    let mut auto = AutoApprover;
    let mut outputs: Vec<String> = Vec::new();
    let outcome2 = run_agent(
        AgentRun {
            root: &root,
            mode: "plan",
            model: "stub",
            provider: provider2.clone(),
            session_id: None,
            run_id: "r3",
            max_turns: 3,
            cancel: Arc::new(AtomicBool::new(false)),
            depth: 0,
            extra_system: None,
            allowed_tools: None,
            allow_subagents: true,
        },
        "plan something",
        &[],
        None,
        None,
        &mut auto,
        &mut |e| {
            if let AgentEvent::ToolEnd { preview, .. } = e {
                outputs.push(preview);
            }
        },
    );
    assert!(outcome2.ok);
    assert!(!dir.join("plan.txt").exists(), "Plan mode must never write");
    assert!(
        outputs
            .iter()
            .any(|o| o.contains("not available in Plan mode")),
        "got {:?}",
        outputs
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn pre_aborted_run_does_not_call_provider() {
    let (root, dir) = tmp_ws();
    let provider = Arc::new(StubProvider::new("stub", vec![scripted_text("never")]));
    let outcome = run_agent(
        AgentRun {
            root: &root,
            mode: "agent",
            model: "stub",
            provider: provider.clone(),
            session_id: None,
            run_id: "r4",
            max_turns: 2,
            cancel: Arc::new(AtomicBool::new(true)),
            depth: 0,
            extra_system: None,
            allowed_tools: None,
            allow_subagents: true,
        },
        "hi",
        &[],
        None,
        None,
        &mut DenyApprover,
        &mut |_| {},
    );
    assert!(outcome.aborted);
    assert!(!outcome.ok);
    assert_eq!(
        provider.requests.lock().unwrap().len(),
        0,
        "cancelled before first turn"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn stub_provider_returns_default_when_exhausted() {
    let p = StubProvider::new("stub", vec![]);
    let cancel = Arc::new(AtomicBool::new(false));
    let resp: ChatResponse = p
        .stream_chat(
            &cmdc_agent::ChatRequest {
                model: "m".into(),
                system: String::new(),
                messages: vec![],
                tools: vec![],
                max_tokens: 100,
                temperature: None,
                model_meta: None,
            },
            &cancel,
            &mut |_| {},
        )
        .unwrap();
    assert_eq!(resp.content, "done");
}
