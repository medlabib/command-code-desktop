//! Multi-agent orchestrators inspired by Antigravity's Swarm / Boost /
//! Teamwork commands and the orchestrator-worker + verifier pattern:
//!
//! - **Swarm**: fan out read-only research workers across lenses in parallel,
//!   then a coordinator implements the task (and verifies).
//! - **Boost**: iterative reasoning pipeline (initial solve → challenge →
//!   improve), then a coordinator implements the reviewed plan.
//! - **Teamwork**: scope milestones read-only, implement each milestone
//!   sequentially with verification, then an independent success audit.
//!
//! Read-only phases run in Plan mode (no writes, no approvals); the
//! coordinating agent runs in the caller's mode with the caller's approver.
//! Worker output is saved as artifacts (plans, notes, audits) for review.
//! Failure modes from the MAST study (verification, coordination) and the
//! orchestrator-worker guidance (detailed task prompts, explicit synthesis)
//! are addressed by distinct worker lenses, a mandatory coordinator prompt
//! that includes every report, and a post-hoc audit phase.

use crate::agent::{run_agent, AgentEvent, AgentOutcome, AgentRun};
use crate::provider::Provider;
use crate::tools::{Approver, AutoApprover};
use cmdc_core::artifacts;
use cmdc_core::jsutil::{cap_str, njson};
use serde_json::{json, Value};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

pub type ProviderFactory = Arc<dyn Fn() -> Arc<dyn Provider> + Send + Sync>;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum OrchestrationKind {
    Swarm,
    Boost,
    Teamwork,
}

impl OrchestrationKind {
    pub fn parse(s: &str) -> Option<Self> {
        match s.trim().trim_start_matches('/').to_lowercase().as_str() {
            "swarm" => Some(Self::Swarm),
            "boost" => Some(Self::Boost),
            "teamwork" => Some(Self::Teamwork),
            _ => None,
        }
    }
    pub fn id(self) -> &'static str {
        match self {
            Self::Swarm => "swarm",
            Self::Boost => "boost",
            Self::Teamwork => "teamwork",
        }
    }
    pub fn label(self) -> &'static str {
        match self {
            Self::Swarm => "Swarm",
            Self::Boost => "Boost",
            Self::Teamwork => "Teamwork",
        }
    }
}

#[derive(Clone, Debug)]
pub struct OrchestrationConfig {
    pub worker_count: usize,
}

impl Default for OrchestrationConfig {
    fn default() -> Self {
        Self { worker_count: 3 }
    }
}

#[derive(Default)]
struct Usage([f64; 3]);

impl Usage {
    fn add(&mut self, u: &Value) {
        self.0[0] += u
            .get("prompt_tokens")
            .and_then(|v| v.as_f64())
            .unwrap_or(0.0);
        self.0[1] += u
            .get("completion_tokens")
            .and_then(|v| v.as_f64())
            .unwrap_or(0.0);
        self.0[2] += u
            .get("total_tokens")
            .and_then(|v| v.as_f64())
            .unwrap_or(0.0);
    }
    fn json(&self) -> Value {
        json!({
            "prompt_tokens": njson(self.0[0]),
            "completion_tokens": njson(self.0[1]),
            "total_tokens": njson(self.0[2]),
        })
    }
    fn tokens(&self) -> f64 {
        self.0[2]
    }
}

fn read_only() -> Vec<String> {
    [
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
    .collect()
}

fn aborted(usage: &Usage, turns: u32, changed: Vec<String>) -> AgentOutcome {
    AgentOutcome {
        ok: false,
        text: String::new(),
        usage: usage.json(),
        turns,
        changed_files: changed,
        aborted: true,
        error: Some("aborted".into()),
    }
}

/// A read-only (Plan mode) agent phase with its own fresh provider.
#[allow(clippy::too_many_arguments)]
fn read_only_phase(
    root: &str,
    model: &str,
    provider: Arc<dyn Provider>,
    prompt: &str,
    run_id: &str,
    cancel: &Arc<AtomicBool>,
    max_turns: u32,
    extra_system: Option<String>,
    emit: &mut dyn FnMut(AgentEvent),
) -> AgentOutcome {
    let mut noop = |_e: AgentEvent| {};
    let mut auto = AutoApprover;
    let _ = emit;
    run_agent(
        AgentRun {
            root,
            mode: "plan",
            model,
            provider,
            session_id: None,
            run_id,
            max_turns: max_turns.clamp(4, 12),
            cancel: cancel.clone(),
            depth: 0,
            extra_system,
            allowed_tools: Some(read_only()),
            allow_subagents: false,
        },
        prompt,
        &[],
        None,
        None,
        &mut auto,
        &mut noop,
    )
}

const SWARM_LENSES: [&str; 4] = [
    "architecture, constraints and integration points",
    "risks, edge cases and tests",
    "alternatives, simplifications and prior art",
    "implementation details and a file-level plan",
];

fn extract_milestones(plan: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for raw in plan.lines() {
        let line = raw.trim();
        if line.is_empty() {
            continue;
        }
        let rest: Option<&str> = if let Some(r) = line.strip_prefix("- ") {
            Some(r)
        } else if let Some(r) = line.strip_prefix("* ") {
            Some(r)
        } else {
            let digits: String = line.chars().take_while(|c| c.is_ascii_digit()).collect();
            if digits.is_empty() {
                None
            } else {
                let after = line[digits.len()..].trim_start();
                if let Some(r) = after.strip_prefix('.').or_else(|| after.strip_prefix(')')) {
                    Some(r.trim())
                } else {
                    None
                }
            }
        };
        let Some(mut r) = rest else { continue };
        r = r.trim();
        for prefix in ["Milestone ", "milestone ", "MILESTONE "] {
            if let Some(x) = r.strip_prefix(prefix) {
                r = x
                    .trim_start_matches(|c: char| {
                        c.is_ascii_digit() || c == ':' || c == '.' || c == ' '
                    })
                    .trim();
                break;
            }
        }
        if r.chars().filter(|c| c.is_alphabetic()).count() >= 3
            && out.len() < 4
            && !out.iter().any(|x| x == r)
        {
            out.push(cap_str(r, 160));
        }
    }
    out
}

/// Run one orchestration. Call from a background thread in the GUI; `emit`
/// receives events for the coordinating agent and phase markers.
#[allow(clippy::too_many_arguments)]
pub fn run_orchestration(
    kind: OrchestrationKind,
    root: &str,
    mode: &str,
    model: &str,
    provider_factory: ProviderFactory,
    task: &str,
    session_id: Option<&str>,
    run_id: &str,
    cancel: Arc<AtomicBool>,
    max_turns: u32,
    approver: &mut dyn Approver,
    emit: &mut dyn FnMut(AgentEvent),
    config: OrchestrationConfig,
) -> AgentOutcome {
    let task = task.trim();
    if task.is_empty() {
        emit(AgentEvent::Error {
            message: "Orchestration requires a task description.".into(),
        });
        return AgentOutcome {
            ok: false,
            text: String::new(),
            usage: Usage::default().json(),
            turns: 0,
            changed_files: vec![],
            aborted: false,
            error: Some("empty task".into()),
        };
    }
    if cancel.load(Ordering::Relaxed) {
        emit(AgentEvent::Aborted);
        return aborted(&Usage::default(), 0, vec![]);
    }
    match kind {
        OrchestrationKind::Swarm => run_swarm(
            root,
            mode,
            model,
            &provider_factory,
            task,
            session_id,
            run_id,
            &cancel,
            max_turns,
            approver,
            emit,
            &config,
        ),
        OrchestrationKind::Boost => run_boost(
            root,
            mode,
            model,
            &provider_factory,
            task,
            run_id,
            &cancel,
            max_turns,
            approver,
            emit,
        ),
        OrchestrationKind::Teamwork => run_teamwork(
            root,
            mode,
            model,
            &provider_factory,
            task,
            session_id,
            run_id,
            &cancel,
            max_turns,
            approver,
            emit,
        ),
    }
}

#[allow(clippy::too_many_arguments)]
fn run_swarm(
    root: &str,
    mode: &str,
    model: &str,
    provider_factory: &ProviderFactory,
    task: &str,
    session_id: Option<&str>,
    run_id: &str,
    cancel: &Arc<AtomicBool>,
    max_turns: u32,
    approver: &mut dyn Approver,
    emit: &mut dyn FnMut(AgentEvent),
    config: &OrchestrationConfig,
) -> AgentOutcome {
    let n = config.worker_count.clamp(1, 4);
    emit(AgentEvent::ToolStart {
        name: "swarm".into(),
        summary: format!(
            "Fan out {} read-only worker(s) in parallel, then coordinate implementation",
            n
        ),
    });
    let mut handles = Vec::new();
    for i in 0..n {
        let factory = provider_factory.clone();
        let root_owned = root.to_string();
        let model_owned = model.to_string();
        let cancel_c = cancel.clone();
        let task_owned = task.to_string();
        let rid = format!("{}-w{}", run_id, i + 1);
        let lens = SWARM_LENSES[i % SWARM_LENSES.len()];
        handles.push(std::thread::spawn(move || {
            let provider = factory();
            let prompt = format!(
                "You are worker {} of {} in a swarm investigation.\nLens: {}.\n\nTask: {}\n\nInvestigate the workspace read-only with your tools. Report concisely: key findings with file paths, risks, and a recommended approach. Do not edit files.",
                i + 1, n, lens, task_owned
            );
            let mut noop = |_e: AgentEvent| {};
            let mut auto = AutoApprover;
            let outcome = run_agent(
                AgentRun {
                    root: &root_owned,
                    mode: "plan",
                    model: &model_owned,
                    provider,
                    session_id: None,
                    run_id: &rid,
                    max_turns: max_turns.clamp(4, 10),
                    cancel: cancel_c,
                    depth: 0,
                    extra_system: None,
                    allowed_tools: Some(read_only()),
                    allow_subagents: false,
                },
                &prompt,
                &[],
                None,
                None,
                &mut auto,
                &mut noop,
            );
            (i, lens.to_string(), outcome)
        }));
    }
    let mut usage = Usage::default();
    let mut reports: Vec<String> = Vec::new();
    let mut workers_ok = true;
    let mut worker_turns = 0u32;
    for handle in handles {
        match handle.join() {
            Ok((i, lens, outcome)) => {
                usage.add(&outcome.usage);
                worker_turns += outcome.turns;
                if !outcome.ok || outcome.aborted {
                    workers_ok = false;
                }
                let report = if outcome.ok {
                    outcome.text.clone()
                } else {
                    format!(
                        "(worker failed: {})",
                        outcome.error.clone().unwrap_or_else(|| "aborted".into())
                    )
                };
                let _ = artifacts::create(
                    root,
                    "note",
                    &format!("Swarm worker {} — {}", i + 1, cap_str(&lens, 60)),
                    &format!("Task: {}\nLens: {}\n\n{}", task, lens, report),
                    Some(run_id),
                    None,
                    session_id,
                    "swarm",
                );
                reports.push(format!("### Worker {} ({})\n{}", i + 1, lens, report));
            }
            Err(_) => {
                workers_ok = false;
                reports.push("### Worker (thread panicked)".into());
            }
        }
    }
    emit(AgentEvent::ToolEnd {
        name: "swarm".into(),
        ok: workers_ok,
        preview: format!(
            "{} worker report(s), {} tokens",
            reports.len(),
            usage.tokens()
        ),
    });
    if cancel.load(Ordering::Relaxed) {
        emit(AgentEvent::Aborted);
        return aborted(&usage, worker_turns, vec![]);
    }
    emit(AgentEvent::ToolStart {
        name: "coordinator".into(),
        summary: "Implement the task using the worker findings and verify".into(),
    });
    let coord_prompt = format!(
        "You are the coordinator of a swarm. The user asked:\n\n{}\n\n{} read-only workers investigated in parallel and reported:\n\n{}\n\nNow carry out the task in the workspace using your tools (the current mode and approvals apply), verify with tests where sensible, and finish with a concise report that mentions which worker findings you used.",
        task,
        reports.len(),
        reports.join("\n\n")
    );
    let provider = provider_factory();
    let coord = run_agent(
        AgentRun {
            root,
            mode,
            model,
            provider,
            session_id,
            run_id,
            max_turns,
            cancel: cancel.clone(),
            depth: 0,
            extra_system: Some(
                "You are the swarm coordinator. Worker reports are included in the user message."
                    .into(),
            ),
            allowed_tools: None,
            allow_subagents: true,
        },
        &coord_prompt,
        &[],
        None,
        None,
        approver,
        &mut *emit,
    );
    usage.add(&coord.usage);
    emit(AgentEvent::ToolEnd {
        name: "coordinator".into(),
        ok: coord.ok,
        preview: cap_str(&coord.text, 300),
    });
    AgentOutcome {
        ok: workers_ok && coord.ok,
        text: coord.text,
        usage: usage.json(),
        turns: worker_turns + coord.turns,
        changed_files: coord.changed_files,
        aborted: coord.aborted,
        error: coord.error,
    }
}

#[allow(clippy::too_many_arguments)]
fn run_boost(
    root: &str,
    mode: &str,
    model: &str,
    provider_factory: &ProviderFactory,
    task: &str,
    run_id: &str,
    cancel: &Arc<AtomicBool>,
    max_turns: u32,
    approver: &mut dyn Approver,
    emit: &mut dyn FnMut(AgentEvent),
) -> AgentOutcome {
    emit(AgentEvent::ToolStart {
        name: "boost".into(),
        summary: "Iterative reasoning: solve → challenge → improve → implement/verify".into(),
    });
    let mut usage = Usage::default();
    let mut turns = 0u32;
    let phases: [(&str, &str, &str); 3] = [
        ("boost:solve", "implementation_plan", "Boost: initial plan"),
        ("boost:challenge", "note", "Boost: critique"),
        (
            "boost:improve",
            "implementation_plan",
            "Boost: improved plan",
        ),
    ];
    let solver_prompt = format!(
        "You are the initial solver in a Boost deep-reasoning pipeline.\n\nTask: {}\n\nProduce a concrete, step-by-step solution plan with the files involved, key decisions, and verification steps. Read the workspace as needed. Do not edit files.",
        task
    );
    let initial = read_only_phase(
        root,
        model,
        provider_factory(),
        &solver_prompt,
        &format!("{}-b1", run_id),
        cancel,
        max_turns,
        None,
        emit,
    );
    usage.add(&initial.usage);
    turns += initial.turns;
    if initial.aborted || cancel.load(Ordering::Relaxed) {
        emit(AgentEvent::Aborted);
        return aborted(&usage, turns, vec![]);
    }
    let _ = artifacts::create(
        root,
        phases[0].1,
        phases[0].2,
        &format!("Task: {}\n\n{}", task, initial.text),
        Some(run_id),
        None,
        None,
        "boost",
    );
    emit(AgentEvent::ToolEnd {
        name: phases[0].0.into(),
        ok: initial.ok,
        preview: cap_str(&initial.text, 200),
    });
    let challenge_prompt = format!(
        "You are the challenger in a Boost deep-reasoning pipeline.\n\nTask: {}\n\nInitial plan:\n{}\n\nIdentify flaws, missed constraints, risks, and concrete improvements. Be specific. Do not edit files.",
        task, initial.text
    );
    let critique = read_only_phase(
        root,
        model,
        provider_factory(),
        &challenge_prompt,
        &format!("{}-b2", run_id),
        cancel,
        max_turns,
        None,
        emit,
    );
    usage.add(&critique.usage);
    turns += critique.turns;
    if critique.aborted || cancel.load(Ordering::Relaxed) {
        emit(AgentEvent::Aborted);
        return aborted(&usage, turns, vec![]);
    }
    let _ = artifacts::create(
        root,
        phases[1].1,
        phases[1].2,
        &format!(
            "Task: {}\n\nInitial plan:\n{}\n\nCritique:\n{}",
            task, initial.text, critique.text
        ),
        Some(run_id),
        None,
        None,
        "boost",
    );
    emit(AgentEvent::ToolEnd {
        name: phases[1].0.into(),
        ok: critique.ok,
        preview: cap_str(&critique.text, 200),
    });
    let improve_prompt = format!(
        "You are the improver in a Boost deep-reasoning pipeline.\n\nTask: {}\n\nInitial plan:\n{}\n\nCritique:\n{}\n\nProduce an improved, final plan that addresses every point of the critique. Do not edit files.",
        task, initial.text, critique.text
    );
    let improved = read_only_phase(
        root,
        model,
        provider_factory(),
        &improve_prompt,
        &format!("{}-b3", run_id),
        cancel,
        max_turns,
        None,
        emit,
    );
    usage.add(&improved.usage);
    turns += improved.turns;
    if improved.aborted || cancel.load(Ordering::Relaxed) {
        emit(AgentEvent::Aborted);
        return aborted(&usage, turns, vec![]);
    }
    let _ = artifacts::create(
        root,
        phases[2].1,
        phases[2].2,
        &format!(
            "Task: {}\n\nImproved plan:\n{}\n\nCritique:\n{}",
            task, improved.text, critique.text
        ),
        Some(run_id),
        None,
        None,
        "boost",
    );
    emit(AgentEvent::ToolEnd {
        name: phases[2].0.into(),
        ok: improved.ok,
        preview: cap_str(&improved.text, 200),
    });
    emit(AgentEvent::ToolStart {
        name: "boost:orchestrator".into(),
        summary: "Implement the improved plan and verify".into(),
    });
    let coord_prompt = format!(
        "You are the orchestrator of a Boost pipeline. The user asked:\n\n{}\n\nFinal reviewed plan:\n{}\n\nCritique highlights:\n{}\n\nImplement the plan in the workspace now using your tools (the current mode and approvals apply), verify with tests where sensible, and finish with a concise report.",
        task, improved.text, critique.text
    );
    let coord = run_agent(
        AgentRun {
            root,
            mode,
            model,
            provider: provider_factory(),
            session_id: None,
            run_id,
            max_turns,
            cancel: cancel.clone(),
            depth: 0,
            extra_system: Some(
                "You are executing a reviewed Boost plan included in the user message.".into(),
            ),
            allowed_tools: None,
            allow_subagents: true,
        },
        &coord_prompt,
        &[],
        None,
        None,
        approver,
        &mut *emit,
    );
    usage.add(&coord.usage);
    emit(AgentEvent::ToolEnd {
        name: "boost:orchestrator".into(),
        ok: coord.ok,
        preview: cap_str(&coord.text, 300),
    });
    AgentOutcome {
        ok: initial.ok && critique.ok && improved.ok && coord.ok,
        text: coord.text,
        usage: usage.json(),
        turns: turns + coord.turns,
        changed_files: coord.changed_files,
        aborted: coord.aborted,
        error: coord.error,
    }
}

#[allow(clippy::too_many_arguments)]
fn run_teamwork(
    root: &str,
    mode: &str,
    model: &str,
    provider_factory: &ProviderFactory,
    task: &str,
    session_id: Option<&str>,
    run_id: &str,
    cancel: &Arc<AtomicBool>,
    max_turns: u32,
    approver: &mut dyn Approver,
    emit: &mut dyn FnMut(AgentEvent),
) -> AgentOutcome {
    emit(AgentEvent::ToolStart {
        name: "teamwork".into(),
        summary: "Scope milestones, implement each with verification, then audit".into(),
    });
    let mut usage = Usage::default();
    let mut turns = 0u32;
    let scope_prompt = format!(
        "You are the team lead scoping a long-horizon project.\n\nTask: {}\n\nRead the workspace as needed. Return an implementation plan as a concise numbered list of 2-4 milestones, each one sentence, followed by brief notes. Do not edit files.",
        task
    );
    let plan = read_only_phase(
        root,
        model,
        provider_factory(),
        &scope_prompt,
        &format!("{}-t0", run_id),
        cancel,
        max_turns,
        None,
        emit,
    );
    usage.add(&plan.usage);
    turns += plan.turns;
    if plan.aborted || cancel.load(Ordering::Relaxed) {
        emit(AgentEvent::Aborted);
        return aborted(&usage, turns, vec![]);
    }
    let _ = artifacts::create(
        root,
        "implementation_plan",
        &format!(
            "Teamwork: {}",
            cap_str(task.lines().next().unwrap_or("teamwork"), 60)
        ),
        &format!("Task: {}\n\n{}", task, plan.text),
        Some(run_id),
        None,
        session_id,
        "teamwork",
    );
    let mut milestones = if plan.ok {
        extract_milestones(&plan.text)
    } else {
        vec![]
    };
    if milestones.is_empty() {
        milestones.push(format!("Complete the task: {}", cap_str(task, 140)));
    }
    let n = milestones.len();
    emit(AgentEvent::ToolEnd {
        name: "teamwork".into(),
        ok: plan.ok,
        preview: format!("{} milestone(s) scoped", n),
    });
    let mut texts: Vec<String> = Vec::new();
    let mut changed: Vec<String> = Vec::new();
    let mut all_ok = plan.ok;
    let mut aborted_flag = false;
    let mut last_error: Option<String> = None;
    for (k, milestone) in milestones.iter().enumerate() {
        if cancel.load(Ordering::Relaxed) {
            aborted_flag = true;
            break;
        }
        emit(AgentEvent::ToolStart {
            name: "teamwork:milestone".into(),
            summary: format!("Milestone {}/{}: {}", k + 1, n, cap_str(milestone, 80)),
        });
        let prompt = format!(
            "You are implementing milestone {} of {} for a long-horizon project.\n\nOverall task: {}\n\nPlan:\n{}\n\nCurrent milestone: {}\n\nImplement this milestone in the workspace now (the current mode and approvals apply), verify it (build/tests where sensible), then report briefly what changed and how it was verified. Do not start later milestones.",
            k + 1, n, task, plan.text, milestone
        );
        let outcome = run_agent(
            AgentRun {
                root,
                mode,
                model,
                provider: provider_factory(),
                session_id,
                run_id,
                max_turns,
                cancel: cancel.clone(),
                depth: 0,
                extra_system: Some(
                    "You are part of a teamwork run; implement only the current milestone.".into(),
                ),
                allowed_tools: None,
                allow_subagents: true,
            },
            &prompt,
            &[],
            None,
            None,
            approver,
            &mut *emit,
        );
        usage.add(&outcome.usage);
        turns += outcome.turns;
        changed.extend(outcome.changed_files.clone());
        if !outcome.ok || outcome.aborted {
            all_ok = false;
            last_error = outcome.error.clone();
        }
        aborted_flag = aborted_flag || outcome.aborted;
        emit(AgentEvent::ToolEnd {
            name: "teamwork:milestone".into(),
            ok: outcome.ok,
            preview: cap_str(&outcome.text, 250),
        });
        texts.push(format!(
            "Milestone {}/{}: {}\n{}",
            k + 1,
            n,
            milestone,
            outcome.text
        ));
        if outcome.aborted {
            break;
        }
    }
    if aborted_flag || cancel.load(Ordering::Relaxed) {
        emit(AgentEvent::Aborted);
        return aborted(&usage, turns, changed);
    }
    // Final independent audit (read-only).
    emit(AgentEvent::ToolStart {
        name: "teamwork:audit".into(),
        summary: "Independent success audit of the result".into(),
    });
    let audit_prompt = format!(
        "You are the final success auditor for a long-horizon project.\n\nTask: {}\n\nPlan:\n{}\n\nImplementation reports:\n{}\n\nInspect the workspace read-only and report: whether the task is complete, gaps or risky changes, and anything still unverified. Be concise.",
        task,
        plan.text,
        texts.iter().map(|t| cap_str(t, 2500)).collect::<Vec<_>>().join("\n\n")
    );
    let audit = read_only_phase(
        root,
        model,
        provider_factory(),
        &audit_prompt,
        &format!("{}-t9", run_id),
        cancel,
        max_turns,
        None,
        emit,
    );
    usage.add(&audit.usage);
    turns += audit.turns;
    let _ = artifacts::create(
        root,
        "review",
        &format!(
            "Teamwork audit: {}",
            cap_str(task.lines().next().unwrap_or("teamwork"), 60)
        ),
        &format!("Task: {}\n\nAudit:\n{}", task, audit.text),
        Some(run_id),
        None,
        session_id,
        "teamwork",
    );
    emit(AgentEvent::ToolEnd {
        name: "teamwork:audit".into(),
        ok: audit.ok,
        preview: cap_str(&audit.text, 300),
    });
    let mut final_text = texts.join("\n\n");
    if audit.ok && !audit.text.trim().is_empty() {
        if !final_text.is_empty() {
            final_text.push_str("\n\n---\nFinal audit:\n");
        }
        final_text.push_str(&audit.text);
    }
    AgentOutcome {
        ok: all_ok,
        text: final_text,
        usage: usage.json(),
        turns,
        changed_files: changed,
        aborted: false,
        error: last_error,
    }
}
