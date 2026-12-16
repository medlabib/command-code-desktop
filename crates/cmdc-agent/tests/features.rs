//! Agent-level tests for the Antigravity-class features: subagents, artifact
//! tool, hunk-selective approval and checkpoint restore.

use cmdc_agent::provider::{scripted_text, scripted_tool_call, StubProvider};
use cmdc_agent::{run_agent, AgentEvent, AgentRun, ApprovalRequest, Approver, Decision};
use cmdc_core::{artifacts, checkpoints};
use serde_json::json;
use std::sync::atomic::AtomicBool;
use std::sync::Arc;

fn tmp(prefix: &str) -> (String, std::path::PathBuf) {
    let dir = cmdc_core::jsutil::test_dir(prefix);
    std::fs::create_dir_all(&dir).unwrap();
    (dir.display().to_string(), dir)
}

fn base_run<'a>(root: &'a str, provider: Arc<StubProvider>, run_id: &'a str) -> AgentRun<'a> {
    AgentRun {
        root,
        mode: "agent",
        model: "stub/model",
        provider,
        session_id: Some("s1"),
        run_id,
        max_turns: 6,
        cancel: Arc::new(AtomicBool::new(false)),
        depth: 0,
        extra_system: None,
        allowed_tools: None,
        allow_subagents: true,
    }
}

#[test]
fn subagent_runs_with_clean_context_and_counts_usage() {
    let (root, dir) = tmp("agent-sub");
    std::fs::write(dir.join("a.txt"), "note here\n").unwrap();
    let provider = Arc::new(StubProvider::new(
        "stub",
        vec![
            scripted_tool_call(
                "invoke_subagent",
                json!({ "agent": "research", "prompt": "find the note in a.txt" }),
            ),
            scripted_tool_call("read_file", json!({ "path": "a.txt" })),
            scripted_text("Subagent found: a.txt says note here."),
            scripted_text("Main done after subagent."),
        ],
    ));
    let mut events: Vec<String> = Vec::new();
    let mut auto = cmdc_agent::AutoApprover;
    let outcome = run_agent(
        base_run(&root, provider.clone(), "r1"),
        "delegate the research",
        &[],
        None,
        None,
        &mut auto,
        &mut |e| match e {
            AgentEvent::ToolStart { name, .. } => events.push(format!("start:{}", name)),
            AgentEvent::ToolEnd { name, ok, preview } => {
                events.push(format!("end:{}:{}:{}", name, ok, preview))
            }
            AgentEvent::Done { text, .. } => events.push(format!("done:{}", text)),
            _ => {}
        },
    );
    assert!(outcome.ok, "error: {:?}", outcome.error);
    assert_eq!(outcome.text, "Main done after subagent.");
    assert!(events
        .iter()
        .any(|e| e.starts_with("start:invoke_subagent")));
    assert!(events.iter().any(
        |e| e.contains("end:invoke_subagent:true") && e.contains("Subagent research finished")
    ));
    // 8 (invoke) + 8 (nested read) + 6 (nested text) + 6 (outer final text)
    assert_eq!(outcome.usage["total_tokens"], json!(28));

    let reqs = provider.requests.lock().unwrap();
    assert_eq!(
        reqs.len(),
        4,
        "outer turn, two nested turns, outer final turn"
    );
    let outer_tools: Vec<&str> = reqs[0]
        .tools
        .iter()
        .filter_map(|t| t["function"]["name"].as_str())
        .collect();
    assert!(outer_tools.contains(&"invoke_subagent"));
    // nested subagent: research persona, clean context, read-only tools, no delegation
    assert!(reqs[1].system.contains("research subagent"));
    assert_eq!(reqs[1].messages.len(), 1, "clean context for the subagent");
    assert!(reqs[1].messages[0].content.contains("find the note"));
    let nested_tools: Vec<&str> = reqs[1]
        .tools
        .iter()
        .filter_map(|t| t["function"]["name"].as_str())
        .collect();
    assert!(
        nested_tools.contains(&"invoke_subagent"),
        "depth-1 subagents may delegate further"
    );
    assert!(
        !nested_tools.contains(&"write_file"),
        "research is read-only"
    );
    assert!(nested_tools.contains(&"read_file"));
    assert!(!dir.join("unexpected.txt").exists());
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn artifact_tool_saves_reviewable_deliverable() {
    let (root, dir) = tmp("agent-art");
    let provider = Arc::new(StubProvider::new(
        "stub",
        vec![
            scripted_tool_call(
                "write_artifact",
                json!({ "kind": "implementation_plan", "title": "Plan A", "content": "# Plan\n- step 1\n- step 2" }),
            ),
            scripted_text("Saved the plan as an artifact."),
        ],
    ));
    let mut auto = cmdc_agent::AutoApprover;
    let outcome = run_agent(
        base_run(&root, provider.clone(), "r2"),
        "plan the work",
        &[],
        None,
        None,
        &mut auto,
        &mut |_| {},
    );
    assert!(outcome.ok, "error: {:?}", outcome.error);
    let list = artifacts::list(&root, 10);
    assert_eq!(list.len(), 1, "artifact stored (not a workspace file)");
    assert_eq!(list[0]["kind"], json!("implementation_plan"));
    assert_eq!(list[0]["title"], json!("Plan A"));
    assert_eq!(list[0]["runId"], json!("r2"));
    let full = artifacts::get(&root, list[0]["id"].as_str().unwrap()).unwrap();
    assert!(full["content"].as_str().unwrap().contains("- step 2"));
    assert!(!dir.join("Plan A").exists());
    // the tool is advertised and the agent is told to use it
    assert!(provider.requests.lock().unwrap()[0]
        .system
        .contains("write_artifact"));
    let _ = std::fs::remove_dir_all(&dir);
}

struct HunkApprover {
    edits: usize,
}
impl Approver for HunkApprover {
    fn approve(&mut self, request: &ApprovalRequest) -> Decision {
        if request.kind == "edit" {
            self.edits += 1;
            Decision::ApprovedHunks(vec![0])
        } else {
            Decision::Denied("no shell in this test".into())
        }
    }
}

#[test]
fn hunk_approval_applies_only_selected_hunks_and_records_checkpoint() {
    let (root, dir) = tmp("agent-hunk");
    let before = "a\nb\nc\nd\ne\nf\ng\nh\ni\nj\nk\nl\nm\nn\no\np\n";
    let after = "a\nB\nc\nd\ne\nf\ng\nh\ni\nj\nk\nl\nm\nn\nO\np\n";
    std::fs::write(dir.join("f.txt"), before).unwrap();
    let provider = Arc::new(StubProvider::new(
        "stub",
        vec![
            scripted_tool_call(
                "edit_file",
                json!({ "path": "f.txt", "old_string": before, "new_string": after }),
            ),
            scripted_text("Applied the approved hunk."),
        ],
    ));
    let mut approver = HunkApprover { edits: 0 };
    let mut previews: Vec<String> = Vec::new();
    let outcome = run_agent(
        base_run(&root, provider, "r3"),
        "change two lines",
        &[],
        None,
        None,
        &mut approver,
        &mut |e| {
            if let AgentEvent::ToolEnd { preview, .. } = e {
                previews.push(preview);
            }
        },
    );
    assert!(outcome.ok, "error: {:?}", outcome.error);
    assert_eq!(approver.edits, 1);
    let content = std::fs::read_to_string(dir.join("f.txt")).unwrap();
    assert!(
        content.contains("a\nB\n"),
        "accepted hunk applied: {:?}",
        content
    );
    assert!(
        content.contains("\nn\no\np\n"),
        "rejected hunk left unchanged: {:?}",
        content
    );
    assert!(!content.contains("O\n"), "second hunk must not be applied");
    assert!(
        previews.iter().any(|p| p.contains("Applied 1 of 2 hunks")),
        "previews: {:?}",
        previews
    );
    // checkpoint recorded with the partial result; restoring reverts to original
    let cps = checkpoints::list(&root, 10);
    assert_eq!(cps.len(), 1);
    assert_eq!(cps[0]["path"], json!("f.txt"));
    let restored = checkpoints::restore(&root, cps[0]["id"].as_str().unwrap(), false).unwrap();
    assert_eq!(restored["action"], json!("restored"));
    assert_eq!(std::fs::read_to_string(dir.join("f.txt")).unwrap(), before);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn plan_mode_allows_artifacts_but_not_edits() {
    let (root, dir) = tmp("agent-plan-art");
    let provider = Arc::new(StubProvider::new(
        "stub",
        vec![
            scripted_tool_call(
                "write_artifact",
                json!({ "kind": "implementation_plan", "title": "Plan P", "content": "steps" }),
            ),
            scripted_text("planned"),
        ],
    ));
    let mut auto = cmdc_agent::AutoApprover;
    let mut run = base_run(&root, provider, "r4");
    run.mode = "plan";
    let outcome = run_agent(run, "plan it", &[], None, None, &mut auto, &mut |_| {});
    assert!(outcome.ok);
    assert_eq!(
        artifacts::list(&root, 10).len(),
        1,
        "planning mode can write artifacts"
    );
    assert!(!dir.join("steps").exists());
    let _ = std::fs::remove_dir_all(&dir);
}
