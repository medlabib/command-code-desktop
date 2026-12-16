//! Deterministic tests for the Swarm / Boost / Teamwork orchestrators.
//! A role-aware provider returns scripted text based on the prompt persona,
//! so parallel worker scheduling does not affect the assertions.

use cmdc_agent::provider::{ChatRequest, ChatResponse, Provider};
use cmdc_agent::{
    run_orchestration, AgentEvent, Approver, AutoApprover, OrchestrationConfig, OrchestrationKind,
    ProviderFactory,
};
use cmdc_core::artifacts;
use serde_json::{json, Value};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Arc;

struct RoleProvider;

impl Provider for RoleProvider {
    fn name(&self) -> String {
        "role".into()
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
        let text: String = if last.contains("You are the coordinator of a swarm.") {
            "Swarm coordinator done.".into()
        } else if last.contains("in a swarm investigation") {
            "Swarm worker findings.".into()
        } else if last.contains("You are the initial solver in a Boost") {
            "Initial plan: step 1".into()
        } else if last.contains("You are the challenger in a Boost") {
            "Critique: add tests".into()
        } else if last.contains("You are the improver in a Boost") {
            "Improved plan: step 1 + tests".into()
        } else if last.contains("You are the orchestrator of a Boost pipeline.") {
            "Boost coordinator done.".into()
        } else if last.contains("You are the team lead scoping a long-horizon project.") {
            "Plan:\n1. Build the core module\n2. Add and run tests".into()
        } else if last.contains("You are implementing milestone") {
            "Milestone implemented and verified.".into()
        } else if last.contains("You are the final success auditor") {
            "Audit: looks complete.".into()
        } else {
            format!("generic reply to: {}", &last[..last.len().min(40)])
        };
        on_delta(&text);
        Ok(ChatResponse {
            content: text,
            tool_calls: vec![],
            usage: Some(json!({ "prompt_tokens": 5, "completion_tokens": 3, "total_tokens": 8 })),
            finish_reason: Some("stop".into()),
        })
    }
}

fn factory() -> (ProviderFactory, Arc<AtomicUsize>) {
    let calls = Arc::new(AtomicUsize::new(0));
    let c2 = calls.clone();
    let f: ProviderFactory = Arc::new(move || {
        c2.fetch_add(1, Ordering::SeqCst);
        Arc::new(RoleProvider) as Arc<dyn Provider>
    });
    (f, calls)
}

fn tmp(prefix: &str) -> (String, std::path::PathBuf) {
    let dir = cmdc_core::jsutil::test_dir(prefix);
    std::fs::create_dir_all(&dir).unwrap();
    (dir.display().to_string(), dir)
}

fn run(
    kind: &str,
    root: &str,
    provider_factory: ProviderFactory,
    task: &str,
    cancel: Arc<AtomicBool>,
    config: OrchestrationConfig,
) -> (cmdc_agent::AgentOutcome, Vec<String>) {
    let mut events: Vec<String> = Vec::new();
    let mut auto = AutoApprover;
    let mut emit = |e: AgentEvent| match e {
        AgentEvent::ToolStart { name, .. } => events.push(format!("start:{}", name)),
        AgentEvent::ToolEnd { name, ok, .. } => events.push(format!("end:{}:{}", name, ok)),
        AgentEvent::Done { text, .. } => events.push(format!("done:{}", text)),
        AgentEvent::Aborted => events.push("aborted".into()),
        _ => {}
    };
    let outcome = run_orchestration(
        OrchestrationKind::parse(kind).unwrap(),
        root,
        "agent",
        "selftest/model",
        provider_factory,
        task,
        Some("sess"),
        "orch-run",
        cancel,
        if kind == "boost" || kind == "teamwork" {
            8
        } else {
            4
        },
        &mut auto as &mut dyn Approver,
        &mut emit,
        config,
    );
    (outcome, events)
}

#[test]
fn swarm_fans_out_workers_then_coordinates() {
    let (root, dir) = tmp("orch-swarm");
    let (f, calls) = factory();
    let (outcome, events) = run(
        "swarm",
        root.as_str(),
        f,
        "do the thing",
        Arc::new(AtomicBool::new(false)),
        OrchestrationConfig { worker_count: 3 },
    );
    assert!(outcome.ok, "error: {:?}", outcome.error);
    assert_eq!(outcome.text, "Swarm coordinator done.");
    assert_eq!(calls.load(Ordering::SeqCst), 4, "3 workers + 1 coordinator");
    assert_eq!(outcome.usage["total_tokens"], json!(32));
    assert!(events.iter().any(|e| e == "start:swarm"));
    assert!(events.iter().any(|e| e == "end:swarm:true"));
    assert!(events.iter().any(|e| e == "end:coordinator:true"));
    let arts = artifacts::list(&root, 10);
    assert_eq!(arts.len(), 3, "one artifact per worker report");
    assert!(arts.iter().all(|a| a["kind"] == json!("note")));
    assert!(arts.iter().any(|a| a["title"]
        .as_str()
        .unwrap_or("")
        .starts_with("Swarm worker 1")));
    let full = artifacts::get(&root, arts[0]["id"].as_str().unwrap()).unwrap();
    assert!(full["content"]
        .as_str()
        .unwrap()
        .contains("Swarm worker findings."));
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn boost_iterates_solve_challenge_improve_then_implements() {
    let (root, dir) = tmp("orch-boost");
    let (f, calls) = factory();
    let (outcome, events) = run(
        "boost",
        root.as_str(),
        f,
        "hard problem",
        Arc::new(AtomicBool::new(false)),
        OrchestrationConfig::default(),
    );
    assert!(outcome.ok, "error: {:?}", outcome.error);
    assert_eq!(outcome.text, "Boost coordinator done.");
    assert_eq!(
        calls.load(Ordering::SeqCst),
        4,
        "solver, challenger, improver, orchestrator"
    );
    assert_eq!(outcome.usage["total_tokens"], json!(32));
    for name in [
        "boost:solve",
        "boost:challenge",
        "boost:improve",
        "boost:orchestrator",
    ] {
        assert!(
            events.iter().any(|e| e == &format!("end:{}:true", name)),
            "missing {}",
            name
        );
    }
    let arts = artifacts::list(&root, 10);
    assert_eq!(arts.len(), 3);
    let kinds: Vec<String> = arts
        .iter()
        .filter_map(|a| a["kind"].as_str().map(|s| s.to_string()))
        .collect();
    assert!(kinds.contains(&"implementation_plan".to_string()));
    assert!(kinds.contains(&"note".to_string()));
    let improved = arts
        .iter()
        .find(|a| a["title"] == json!("Boost: improved plan"))
        .and_then(|a| artifacts::get(&root, a["id"].as_str().unwrap()))
        .unwrap();
    assert!(improved["content"]
        .as_str()
        .unwrap()
        .contains("Improved plan: step 1 + tests"));
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn teamwork_scopes_implements_milestones_then_audits() {
    let (root, dir) = tmp("orch-team");
    let (f, calls) = factory();
    let (outcome, events) = run(
        "teamwork",
        root.as_str(),
        f,
        "long project",
        Arc::new(AtomicBool::new(false)),
        OrchestrationConfig::default(),
    );
    assert!(outcome.ok, "error: {:?}", outcome.error);
    assert_eq!(
        calls.load(Ordering::SeqCst),
        4,
        "scope + 2 milestones + audit"
    );
    assert_eq!(outcome.usage["total_tokens"], json!(32));
    assert!(outcome.text.contains("Milestone implemented and verified."));
    assert!(outcome.text.contains("Final audit:"));
    assert!(outcome.text.contains("Audit: looks complete."));
    assert!(events.iter().any(|e| e == "end:teamwork:true"));
    assert!(events
        .iter()
        .any(|e| e.starts_with("end:teamwork:milestone:true")));
    assert!(events.iter().any(|e| e == "end:teamwork:audit:true"));
    let arts = artifacts::list(&root, 10);
    assert_eq!(arts.len(), 2, "plan + audit artifacts");
    assert!(arts
        .iter()
        .any(|a| a["kind"] == json!("implementation_plan")));
    assert!(arts.iter().any(|a| a["kind"] == json!("review")));
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn pre_aborted_orchestration_never_calls_the_provider() {
    let (root, dir) = tmp("orch-abort");
    let (f, calls) = factory();
    let (outcome, events) = run(
        "swarm",
        root.as_str(),
        f,
        "do the thing",
        Arc::new(AtomicBool::new(true)),
        OrchestrationConfig::default(),
    );
    assert!(outcome.aborted);
    assert!(!outcome.ok);
    assert_eq!(calls.load(Ordering::SeqCst), 0);
    assert!(events.iter().any(|e| e == "aborted"));
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn orchestration_kinds_parse_and_label() {
    assert_eq!(
        OrchestrationKind::parse("/swarm").map(|k| k.id()),
        Some("swarm")
    );
    assert_eq!(
        OrchestrationKind::parse("Boost").map(|k| k.label()),
        Some("Boost")
    );
    assert_eq!(
        OrchestrationKind::parse("/teamwork").map(|k| k.id()),
        Some("teamwork")
    );
    assert!(OrchestrationKind::parse("/nope").is_none());
    let _ = Value::Null;
}
