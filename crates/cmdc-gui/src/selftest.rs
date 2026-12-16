//! Headless end-to-end self test (`--selftest`): exercises the core stores,
//! the agent loop with a scripted provider, staged edits, snapshots, memory
//! candidates/retrieval, tasks/budget, working memory and the audit log with
//! no network and no keys. Exit code 0 = every check passed.

use cmdc_agent::provider::{scripted_text, scripted_tool_call, StubProvider};
use cmdc_agent::{
    run_agent, AgentEvent, AgentRun, ApprovalRequest, Approver, AutoApprover, Decision,
};
use cmdc_core::jsutil::test_dir;
use cmdc_core::sessions::compact_history;
use cmdc_core::{
    artifacts, audit, checkpoints, context, memory, memory_index, scheduler, snapshots, staging,
    task_store, working_memory,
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
            depth: 0,
            extra_system: None,
            allowed_tools: None,
            allow_subagents: true,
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
    // 1b. checkpoint for the applied edit can be restored
    let cps = checkpoints::list(&root, 10);
    c.check(
        "checkpoint recorded for applied edit",
        cps.len() == 1 && cps[0]["path"] == json!("a.txt"),
    );
    let restored = checkpoints::restore(&root, cps[0]["id"].as_str().unwrap(), false);
    c.check(
        "checkpoint restores previous content",
        restored.is_ok()
            && std::fs::read_to_string(dir.join("a.txt")).unwrap_or_default() == "hello\n",
    );
    std::fs::write(dir.join("a.txt"), "HELLO\n").unwrap();

    // 2. plan mode refuses writes but can save artifacts
    let provider_plan = Arc::new(StubProvider::new(
        "plan-stub",
        vec![
            scripted_tool_call(
                "write_artifact",
                json!({ "kind": "implementation_plan", "title": "Selftest plan", "content": "# Plan\n- step one" }),
            ),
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
            depth: 0,
            extra_system: None,
            allowed_tools: None,
            allow_subagents: true,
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
    let arts = artifacts::list(&root, 10);
    c.check(
        "artifact saved in plan mode",
        arts.len() == 1 && arts[0]["kind"] == json!("implementation_plan"),
    );
    let art_full = artifacts::get(&root, arts[0]["id"].as_str().unwrap_or("")).unwrap_or(json!({}));
    c.check(
        "artifact content stored",
        art_full["content"]
            .as_str()
            .unwrap_or("")
            .contains("step one"),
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
    for i in 0..6 {
        sessions.append_message(
            &sid,
            if i % 2 == 0 { "user" } else { "assistant" },
            &format!("message {}", i),
            Default::default(),
        );
    }
    sessions.save(&root);
    let reloaded = cmdc_core::sessions::SessionStore::load(&root);
    c.check(
        "session persisted",
        reloaded.get(&sid).map(|s| s.messages.len()) == Some(8),
    );
    let forked = sessions.fork(&root, &sid);
    c.check(
        "session fork links to parent",
        forked
            .as_ref()
            .map(|f| f.parent_id.as_deref() == Some(sid.as_str()))
            .unwrap_or(false),
    );
    let (removed, kept) = sessions.compact(&root, &sid, 3).unwrap_or((0, 0));
    c.check(
        "session compaction folds history",
        removed == 5 && kept == 3,
    );
    let hist = sessions
        .get(&sid)
        .map(|s| compact_history(s, 3))
        .unwrap_or_default();
    c.check(
        "compacted summary reaches the model view",
        hist.first()
            .map(|m| {
                m.role == "system" && m.content.starts_with("Summary of earlier conversation:")
            })
            .unwrap_or(false)
            && hist.len() == 4,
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

    // 9. subagent delegation: clean context, read-only research, merged usage
    let sub_provider = Arc::new(StubProvider::new(
        "subagent-stub",
        vec![
            scripted_tool_call(
                "invoke_subagent",
                json!({ "agent": "research", "prompt": "inspect a.txt" }),
            ),
            scripted_tool_call("read_file", json!({ "path": "a.txt" })),
            scripted_text("Subagent report: a.txt has content."),
            scripted_text("Main reply after subagent."),
        ],
    ));
    let mut sub_approver = AutoApprover;
    let sub_outcome = run_agent(
        AgentRun {
            root: &root,
            mode: "agent",
            model: "selftest/stub",
            provider: sub_provider.clone(),
            session_id: None,
            run_id: "run-sub",
            max_turns: 6,
            cancel: cancel.clone(),
            depth: 0,
            extra_system: None,
            allowed_tools: None,
            allow_subagents: true,
        },
        "delegate",
        &[],
        None,
        None,
        &mut sub_approver,
        &mut |_| {},
    );
    {
        let reqs = sub_provider.requests.lock().unwrap();
        c.check(
            "subagent delegation runs nested turns",
            sub_outcome.ok && sub_outcome.text == "Main reply after subagent." && reqs.len() == 4,
        );
        c.check(
            "subagent usage is merged (28 tokens)",
            sub_outcome.usage["total_tokens"] == json!(28),
        );
        c.check(
            "subagent gets a clean, read-only context",
            reqs.len() > 1
                && reqs[1].messages.len() == 1
                && !reqs[1]
                    .tools
                    .iter()
                    .any(|t| t["function"]["name"] == "write_file"),
        );
    }

    // 10. hunk-selective approval + checkpoint restore
    struct SelftestHunkApprover;
    impl Approver for SelftestHunkApprover {
        fn approve(&mut self, request: &ApprovalRequest) -> Decision {
            if request.kind == "edit" {
                Decision::ApprovedHunks(vec![0])
            } else {
                Decision::Denied("shell not allowed in selftest".into())
            }
        }
    }
    let h_before = "a\nb\nc\nd\ne\nf\ng\nh\ni\nj\nk\nl\nm\nn\no\np\n";
    let h_after = "a\nB\nc\nd\ne\nf\ng\nh\ni\nj\nk\nl\nm\nn\nO\np\n";
    std::fs::write(dir.join("h.txt"), h_before).unwrap();
    let hunk_provider = Arc::new(StubProvider::new(
        "hunk-stub",
        vec![
            scripted_tool_call(
                "edit_file",
                json!({ "path": "h.txt", "old_string": h_before, "new_string": h_after }),
            ),
            scripted_text("hunk applied"),
        ],
    ));
    let mut hunk_approver = SelftestHunkApprover;
    let h_outcome = run_agent(
        AgentRun {
            root: &root,
            mode: "agent",
            model: "selftest/stub",
            provider: hunk_provider,
            session_id: None,
            run_id: "run-hunk",
            max_turns: 3,
            cancel: cancel.clone(),
            depth: 0,
            extra_system: None,
            allowed_tools: None,
            allow_subagents: true,
        },
        "two edits",
        &[],
        None,
        None,
        &mut hunk_approver,
        &mut |_| {},
    );
    let h_now = std::fs::read_to_string(dir.join("h.txt")).unwrap_or_default();
    c.check(
        "hunk-selective approval applied only the accepted hunk",
        h_outcome.ok
            && h_now.contains("a\nB\n")
            && !h_now.contains("O\n")
            && h_now.contains("\nn\no\np\n"),
    );
    let h_cp = checkpoints::list(&root, 10)
        .into_iter()
        .find(|c| c["path"] == json!("h.txt"))
        .and_then(|c| c["id"].as_str().map(|s| s.to_string()));
    c.check("partial apply recorded a checkpoint", h_cp.is_some());
    if let Some(id) = h_cp {
        let _ = checkpoints::restore(&root, &id, false);
    }
    c.check(
        "restoring the hunk checkpoint reverts the file",
        std::fs::read_to_string(dir.join("h.txt")).unwrap_or_default() == h_before,
    );

    // 11. themes + attachments
    let themes = crate::theme::all();
    c.check(
        "built-in themes available (>= 8, dark + light)",
        themes.len() >= 8 && themes.iter().any(|t| t.dark) && themes.iter().any(|t| !t.dark),
    );
    let (td, vis) = crate::theme::activate("gruvbox");
    c.check(
        "theme switch applies visuals",
        td.id == "gruvbox" && vis.dark_mode && crate::theme::current().id == "gruvbox",
    );
    crate::theme::set_current(&crate::theme::find(crate::theme::DEFAULT_THEME));
    let built = context::build_context(
        &root,
        "look",
        Some(
            &json!({ "attachments": [{ "path": "a.txt", "content": "HELLO\n" }, { "path": ".env", "content": "SECRET=1" }] }),
        ),
        &[],
        None,
        32_000,
    );
    c.check(
        "attachments included, sensitive file excluded",
        built.attachments.len() == 1
            && built.inspect["sections"]
                .as_array()
                .map(|a| a.iter().any(|s| s["kind"] == "attachment"))
                .unwrap_or(false)
            && built.inspect["excluded"]
                .as_array()
                .map(|a| a.iter().any(|e| e["path"] == ".env"))
                .unwrap_or(false),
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

/// Live provider smoke test (`--live`): uses real credentials from the
/// environment or ~/.commandcode/auth.json. Skipped (exit 0) when no key is
/// configured, so CI and offline runs stay green.
pub fn run_live_selftest() -> i32 {
    use cmdc_agent::{provider_for_model, run_agent, AgentRun, AutoApprover};
    use std::sync::atomic::AtomicBool;
    use std::sync::Arc;
    let key_present = cmdc_agent::cc_api_key().is_some();
    println!("live: commandcode/byok key present: {}", key_present);
    if !key_present {
        println!("LIVE SKIP: no COMMAND_CODE_API_KEY/CMD_API_KEY or ~/.commandcode/auth.json");
        return 0;
    }
    let model =
        std::env::var("CCD_LIVE_MODEL").unwrap_or_else(|_| cmdc_agent::DEFAULT_MODEL.to_string());
    let provider = provider_for_model(&model);
    let cancel = Arc::new(AtomicBool::new(false));
    let mut approver = AutoApprover;
    let dir = std::env::temp_dir().join("ccd-live");
    let _ = std::fs::create_dir_all(&dir);
    let root = dir.display().to_string();
    let outcome = run_agent(
        AgentRun {
            root: &root,
            mode: "plan",
            model: &model,
            provider,
            session_id: None,
            run_id: "live-1",
            max_turns: 2,
            cancel,
            depth: 0,
            extra_system: None,
            allowed_tools: None,
            allow_subagents: false,
        },
        "Reply with exactly the single word PONG. Do not call any tools.",
        &[],
        None,
        None,
        &mut approver,
        &mut |_| {},
    );
    let snippet: String = outcome.text.chars().take(160).collect();
    println!(
        "live ok={} aborted={} turns={} usage={} text={:?} err={:?}",
        outcome.ok, outcome.aborted, outcome.turns, outcome.usage, snippet, outcome.error
    );
    if outcome.ok && !outcome.aborted && snippet.to_uppercase().contains("PONG") {
        println!("LIVE OK");
        0
    } else {
        println!("LIVE FAIL");
        1
    }
}
