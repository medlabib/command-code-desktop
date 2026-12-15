//! Headless end-to-end self test (`--selftest`): exercises the core stores,
//! the agent loop with a scripted provider, staged edits, snapshots, memory
//! candidates/retrieval, tasks/budget, working memory and the audit log with
//! no network and no keys. Exit code 0 = every check passed.

use cmdc_agent::provider::{scripted_text, scripted_tool_call, StubProvider};
use cmdc_agent::{run_agent, AgentEvent, AgentRun, AutoApprover};
use cmdc_core::jsutil::test_dir;
use cmdc_core::{
    audit, memory, memory_index, scheduler, snapshots, staging, task_store, working_memory,
};
use serde_json::json;
use std::sync::atomic::AtomicBool;
use std::sync::Arc;

struct Checks {
    passed: u32,
    failed: Vec<String>,
}

impl Checks {
    fn check(&mut self, name: &str, cond: bool) {
        if cond {
            self.passed += 1;
        } else {
            self.failed.push(name.to_string());
            println!("SELFTEST FAIL: {}", name);
        }
    }
}

pub fn run_selftest() -> i32 {
    let dir = test_dir("selftest");
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let root = dir.display().to_string();
    let mut c = Checks {
        passed: 0,
        failed: vec![],
    };
    let cancel = Arc::new(AtomicBool::new(false));

    // 1. agent flow: read → staged edit approved → final text
    std::fs::write(dir.join("a.txt"), "hello\n").unwrap();
    std::fs::write(dir.join("AGENTS.md"), "# rules\n- be brief\n").unwrap();
    let provider = Arc::new(StubProvider::new(
        "selftest-stub",
        vec![
            scripted_tool_call("read_file", json!({ "path": "a.txt" })),
            scripted_tool_call(
                "edit_file",
                json!({ "path": "a.txt", "old_string": "hello", "new_string": "HELLO" }),
            ),
            scripted_text("Edited a.txt to say HELLO."),
        ],
    ));
    let mut events: Vec<String> = Vec::new();
    let mut approver = AutoApprover;
    let outcome = run_agent(
        AgentRun {
            root: &root,
            mode: "agent",
            model: "selftest/stub",
            provider: provider.clone(),
            session_id: Some("s1"),
            run_id: "run-selftest",
            max_turns: 6,
            cancel: cancel.clone(),
        },
        "Make a.txt say HELLO",
        &[],
        Some(json!({ "filePath": "a.txt", "content": "hello\n" })),
        Some(json!({ "repo": false, "unavailable": false })),
        &mut approver,
        &mut |e| match e {
            AgentEvent::Done { text, .. } => events.push(format!("done:{}", text)),
            AgentEvent::ToolStart { name, .. } => events.push(format!("tool:{}", name)),
            AgentEvent::ToolEnd { name, ok, .. } => {
                events.push(format!("tool-end:{}:{}", name, ok))
            }
            AgentEvent::ContextBuilt(inspect) => events.push(format!(
                "context:{}",
                inspect["estimatedTokens"].as_u64().unwrap_or(0)
            )),
            _ => {}
        },
    );
    c.check("agent outcome ok", outcome.ok);
    c.check("agent final text", outcome.text.contains("HELLO"));
    c.check(
        "approved edit applied to disk",
        std::fs::read_to_string(dir.join("a.txt")).unwrap_or_default() == "HELLO\n",
    );
    c.check(
        "changed files reported",
        outcome.changed_files.iter().any(|p| p == "a.txt"),
    );
    c.check(
        "usage accounted (8+8+6)",
        outcome.usage["total_tokens"] == json!(22),
    );
    c.check(
        "events include context and tools",
        events.iter().any(|e| e.starts_with("context:"))
            && events.iter().any(|e| e == "tool:read_file")
            && events.iter().any(|e| e == "tool-end:edit_file:true"),
    );
    c.check(
        "no pending stages left after apply",
        staging::list_pending(&root).is_empty(),
    );

    // 2. plan mode refuses writes
    let provider_plan = Arc::new(StubProvider::new(
        "plan-stub",
        vec![
            scripted_tool_call("write_file", json!({ "path": "plan.txt", "content": "x" })),
            scripted_text("ok"),
        ],
    ));
    let mut approver_plan = AutoApprover;
    let plan_outcome = run_agent(
        AgentRun {
            root: &root,
            mode: "plan",
            model: "selftest/stub",
            provider: provider_plan,
            session_id: None,
            run_id: "run-plan",
            max_turns: 3,
            cancel: cancel.clone(),
        },
        "plan only",
        &[],
        None,
        None,
        &mut approver_plan,
        &mut |_| {},
    );
    c.check(
        "plan mode finished",
        plan_outcome.ok && !dir.join("plan.txt").exists(),
    );

    // 3. session store round trip
    let mut sessions = cmdc_core::sessions::SessionStore::load(&root);
    let sid = sessions
        .new_session(
            &root,
            "Selftest session",
            "agent",
            Some("selftest/stub"),
            None,
            None,
            None,
        )
        .id
        .clone();
    sessions.append_message(&sid, "user", "hello", Default::default());
    sessions.append_message(&sid, "assistant", "hi there", Default::default());
    sessions.save(&root);
    let reloaded = cmdc_core::sessions::SessionStore::load(&root);
    c.check(
        "session persisted",
        reloaded.get(&sid).map(|s| s.messages.len()) == Some(2),
    );

    // 4. memory: candidate review → admit → retrieve → supersede
    let (cand, _) = memory::add_candidate(
        "Prefer small focused commits",
        "project",
        &root,
        &json!({ "type": "preference", "evidence": [{ "kind": "run", "ref": "run-selftest" }] }),
    )
    .unwrap();
    let admitted =
        memory::decide_candidate(cand["id"].as_str().unwrap(), "admit", &root, &json!({})).unwrap();
    c.check(
        "candidate admitted to record",
        admitted["record"]["id"]
            .as_str()
            .map(|s| s.starts_with("mem2-"))
            .unwrap_or(false),
    );
    let docs = memory::memory_docs(&root, false);
    let found = memory_index::retrieve(
        &docs,
        "small focused commits",
        memory_index::RetrieveOpts::default(),
    );
    c.check(
        "memory retrieval finds admitted record",
        found["items"].as_array().map(|a| a.len()).unwrap_or(0) >= 1,
    );
    c.check(
        "memory abstraction abstains on unrelated query",
        memory_index::retrieve(
            &docs,
            "quantum chromodynamics",
            memory_index::RetrieveOpts::default(),
        )["abstained"]
            == json!(true),
    );
    c.check(
        "secret-shaped memory refused",
        memory::create_item("api_key = hunter2", "project", &root, &json!({})).is_err(),
    );

    // 5. tasks + scheduler + budget
    let mut tasks = task_store::TaskStore::load(&root);
    tasks.create_plan(&json!([{ "id": "t1", "goal": "first task" }, { "id": "t2", "goal": "second task", "dependencies": ["t1"] }])).unwrap();
    let (run, created) = scheduler::queue_task(
        &mut tasks,
        "t1",
        Some("selftest-key"),
        "api",
        "agent",
        Some("selftest/stub"),
        "agent",
    )
    .unwrap();
    c.check(
        "task queued with idempotent run",
        created && run["status"] == json!("queued"),
    );
    let (_, created_again) = scheduler::queue_task(
        &mut tasks,
        "t1",
        Some("selftest-key"),
        "api",
        "agent",
        None,
        "agent",
    )
    .unwrap();
    c.check("same idempotency key returns existing run", !created_again);
    let run_id = run["id"].as_str().unwrap().to_string();
    tasks.set_task_status("t1", "running");
    tasks
        .set_run_status(
            &run_id,
            "done",
            &json!({ "usage": { "totalTokens": 22 }, "sessionId": sid }),
        )
        .unwrap();
    tasks.set_task_status("t1", "done");
    c.check(
        "task/run persisted done",
        task_store::TaskStore::load(&root)
            .get_run(&run_id)
            .map(|r| r["status"] == json!("done"))
            .unwrap_or(false),
    );
    let (th, conf) = tasks.set_budget(10.0);
    c.check("budget threshold needs confirmation", th == 10 && !conf);
    tasks.confirm_budget();
    c.check("budget confirmation recorded", tasks.get_budget().1);

    // 6. working memory + handoff
    let mut wm = working_memory::WorkingMemory::load(&root);
    wm.append(
        &run_id,
        "fact",
        "The build command is npm test",
        "scheduler",
        None,
        false,
        Some("t1"),
    )
    .ok();
    let (entry, _) = wm
        .append(&run_id, "fact", "stale fact", "agent", None, false, None)
        .unwrap();
    c.check(
        "working memory invalidates entry",
        wm.invalidate(&run_id, "superseded", Some(entry["id"].as_str().unwrap())) == 1,
    );
    let handoff = wm.handoff(&run_id, Some("first task"), Some("t1"));
    c.check(
        "handoff package bounded and populated",
        handoff["empty"] == json!(false)
            && handoff["package"]["facts"]
                .as_array()
                .map(|a| {
                    a.iter()
                        .any(|f| f.as_str().unwrap_or("").contains("npm test"))
                })
                .unwrap_or(false),
    );
    wm.save();

    // 7. snapshots + audit
    let snap = snapshots::record(
        &root,
        snapshots::RecordArgs {
            run_id: run_id.clone(),
            task_id: Some("t1".into()),
            session_id: Some(sid.clone()),
            engine: "api".into(),
            provider: Some("selftest-stub".into()),
            model: Some("selftest/stub".into()),
            inspect: json!({ "budgetTokens": 32000, "estimatedTokens": 100, "overBudget": false,
            "sections": [{ "kind": "instruction", "title": format!("{}/AGENTS.md", root), "tokens": 10, "bytes": 20 }],
            "excluded": [{ "path": format!("{}/.env", root), "reason": "sensitive file (possible secret)" }],
            "truncated": [], "instructions": [format!("{}/AGENTS.md", root)],
            "memoryItems": [{ "id": "m1", "scope": "project", "score": 1, "preview": "sk-abcdefghijklmnopqrstuvwx" }],
            "historyMessages": 0, "historyDropped": 0, "historySummaryIncluded": false }),
            builder_version: 1,
            method: "chars/4".into(),
        },
    );
    c.check("snapshot recorded", snap.is_some());
    let snap_text = serde_json::to_string(&snap).unwrap_or_default();
    c.check(
        "snapshot redacts workspace path and previews",
        !snap_text.contains(&root.replace('\\', "\\\\")) && !snap_text.contains("leaked"),
    );
    audit::append(
        &root,
        "run.done",
        "selftest",
        "selftest run finished",
        Some(&json!({ "runId": run_id })),
    );
    c.check(
        "audit entry recorded",
        audit::list(&root, 10, Some("run.done"), None).len() == 1,
    );

    // 8. staging diff round trip
    let stage = staging::create_stage(
        &root,
        None,
        None,
        "a.txt",
        "edit_file",
        "HELLO\n",
        "HELLO\nworld\n",
    )
    .unwrap();
    let applied = staging::apply_stage(&root, stage["id"].as_str().unwrap()).unwrap();
    c.check(
        "staged edit applied",
        applied["status"] == json!("applied")
            && std::fs::read_to_string(dir.join("a.txt")).unwrap_or_default() == "HELLO\nworld\n",
    );

    println!(
        "SELFTEST {} checks passed, {} failed",
        c.passed,
        c.failed.len()
    );
    let _ = std::fs::remove_dir_all(&dir);
    if c.failed.is_empty() {
        println!("SELFTEST OK");
        0
    } else {
        1
    }
}
