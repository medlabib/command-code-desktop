//! Native egui/eframe application for Command Code Desktop.
//! Everything is Rust: no HTML, CSS, JS or WebView. The agent runs on a
//! background thread; approvals are brokered through channels; edits are
//! always staged in the core store before applying.

use crate::theme;
use cmdc_agent::provider::{
    list_cc_models, provider_for_model, provider_status as agent_provider_status,
};
use cmdc_agent::{
    run_agent, run_orchestration, AgentEvent, AgentRun, ApprovalRequest, Approver, Decision,
    OrchestrationConfig, OrchestrationKind, ProviderFactory, DEFAULT_MODEL,
};
use cmdc_core::jsutil::{base36, cap_str, now_ms};
use cmdc_core::review::{self, ReviewComment};
use cmdc_core::sessions::{compact_history, Message, SessionStore};
use cmdc_core::store::{atomic_write, cmd_ui_dir, read_capped};
use cmdc_core::task_store::TaskStore;
use cmdc_core::working_memory::WorkingMemory;
use cmdc_core::{
    artifacts, audit, checkpoints, context, memory, memory_index, scheduler, snapshots, staging,
    subagents, workflows, workspace,
};
use cmdc_lsp::{CompletionItem, Diagnostic, LspClient};
use eframe::egui::{self, RichText};
use serde_json::{json, Value};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, Sender, TryRecvError};
use std::sync::Arc;

#[derive(Clone, Copy, PartialEq, Eq)]
enum View {
    Cockpit,
    Explorer,
    Search,
    Git,
    Sessions,
    Memory,
    Artifacts,
    Settings,
}

impl View {
    const ALL: [View; 8] = [
        View::Cockpit,
        View::Explorer,
        View::Search,
        View::Git,
        View::Sessions,
        View::Memory,
        View::Artifacts,
        View::Settings,
    ];
    fn label(self) -> &'static str {
        match self {
            View::Cockpit => "Cockpit",
            View::Explorer => "Explorer",
            View::Search => "Search",
            View::Git => "Git",
            View::Sessions => "Agents",
            View::Memory => "Memory",
            View::Artifacts => "Artifacts",
            View::Settings => "Settings",
        }
    }
}

struct Tab {
    path: String,
    content: String,
    original: String,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum ChatKind {
    User,
    Assistant,
    Streaming,
    Tool,
    Error,
    Info,
}

struct ChatItem {
    kind: ChatKind,
    text: String,
}

enum GuiMsg {
    Approval(ApprovalRequest),
    Event(AgentEvent),
}

struct GuiApprover {
    tx: Sender<GuiMsg>,
    rx: Receiver<Decision>,
}

impl Approver for GuiApprover {
    fn approve(&mut self, request: &ApprovalRequest) -> Decision {
        if self.tx.send(GuiMsg::Approval(request.clone())).is_err() {
            return Decision::Denied("UI closed".into());
        }
        self.rx
            .recv_timeout(std::time::Duration::from_secs(900))
            .unwrap_or_else(|_| Decision::Denied("approval timed out".into()))
    }
}

struct ActiveRun {
    run_id: String,
    session_id: Option<String>,
    task_id: Option<String>,
    task_run: Option<(String, String)>,
}

enum ApprovalAction {
    ApproveAll,
    ApplySelected(Vec<usize>),
    Deny,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum PaletteMode {
    All,
    Commands,
    Files,
    Sessions,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum PalettePurpose {
    Open,
    Attach,
}

struct Palette {
    mode: PaletteMode,
    purpose: PalettePurpose,
    query: String,
    selected: usize,
    focus: bool,
}

#[derive(Clone)]
enum PaletteChoice {
    Command(String),
    File(String),
    Attach(String),
    Session(String),
    Theme(String),
}

enum SlashOutcome {
    Handled,
    Send(String),
}

fn collect_files(tree: &Value) -> Vec<String> {
    fn walk(nodes: &[Value], out: &mut Vec<String>) {
        for n in nodes {
            if n.get("type").and_then(|t| t.as_str()) == Some("dir") {
                if let Some(ch) = n.get("children").and_then(|c| c.as_array()) {
                    walk(ch, out);
                }
            } else if let Some(p) = n.get("path").and_then(|p| p.as_str()) {
                out.push(p.to_string());
            }
        }
    }
    let mut out = Vec::new();
    if let Some(nodes) = tree.get("tree").and_then(|t| t.as_array()) {
        walk(nodes, &mut out);
    }
    out
}

fn palette_commands() -> Vec<(String, String, String)> {
    let mut v: Vec<(String, String, String)> = Vec::new();
    for (id, label, shortcut) in [
        ("new_chat", "New chat", ""),
        ("new_task", "New task in Cockpit", ""),
        ("explorer", "View: Explorer", ""),
        ("search", "View: Search", ""),
        ("git", "View: Git", ""),
        ("agents", "View: Agents (session manager)", ""),
        ("memory", "View: Memory", ""),
        ("artifacts", "View: Artifacts", ""),
        ("cockpit", "View: Cockpit", ""),
        ("settings", "View: Settings", ""),
        ("mode_plan", "Mode: Plan (read-only)", ""),
        ("mode_agent", "Mode: Agent (approve edits/shell)", ""),
        ("mode_yolo", "Mode: YOLO (auto-approve)", ""),
        ("toggle_terminal", "Toggle terminal", ""),
        ("save", "Save active file", "Ctrl+S"),
        ("reload", "Reload active file", ""),
        ("fork_session", "Fork current conversation", ""),
        ("compact_session", "Compact current conversation", ""),
        ("run_ready", "Cockpit: run next ready task", ""),
        ("confirm_budget", "Cockpit: confirm usage budget", ""),
        ("restore_checkpoint", "Restore last checkpoint", ""),
        ("refresh", "Refresh tree, git, artifacts, checkpoints", ""),
        (
            "swarm_prompt",
            "Orchestrate: Swarm (parallel workers → coordinator) — /swarm <task>",
            "",
        ),
        (
            "boost_prompt",
            "Orchestrate: Boost (solve → challenge → improve) — /boost <task>",
            "",
        ),
        (
            "teamwork_prompt",
            "Orchestrate: Teamwork (milestones → audit) — /teamwork <task>",
            "",
        ),
        ("clear_comments", "Clear review comments", ""),
    ] {
        v.push((id.to_string(), label.to_string(), shortcut.to_string()));
    }
    v
}

/// Save an egui screenshot as a PNG (RGBA8).
pub fn save_screenshot(img: &egui::ColorImage, path: &std::path::Path) {
    let [w, h] = img.resolution();
    let mut rgba = Vec::with_capacity(w * h * 4);
    for px in img.pixels() {
        rgba.extend_from_slice(&[px.r(), px.g(), px.b(), px.a()]);
    }
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if let Some(buf) = image::RgbaImage::from_raw(w as u32, h as u32, rgba) {
        let _ = buf.save(path);
    }
}

/// Create a demo workspace with sample files and stores for `--screenshot --demo`.
pub fn seed_demo_workspace() -> String {
    let base =
        std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../target/screenshot-demo");
    let _ = std::fs::remove_dir_all(&base);
    let root = base.display().to_string();
    let _ = std::fs::create_dir_all(base.join("src"));
    let _ = std::fs::create_dir_all(base.join("tests"));
    let _ = std::fs::create_dir_all(base.join("docs"));
    let _ = std::fs::create_dir_all(base.join(".agents").join("agents"));
    let _ = std::fs::create_dir_all(base.join(".commandcode").join("skills").join("example"));
    let _ = std::fs::write(base.join("AGENTS.md"), "# Workspace rules\n- Keep functions small and testable.\n- Prefer std over extra dependencies.\n");
    let _ = std::fs::write(
        base.join("README.md"),
        "# Demo project\n\nA small Rust service used to demo Command Code Desktop.\n",
    );
    let _ = std::fs::write(base.join(".agents").join("agents").join("reviewer.md"), "---\nname: reviewer\ndescription: Reviews diffs for correctness and regressions\ntools: [read_file, grep, git_diff]\n---\n\nYou are a careful code reviewer. Report concrete findings with file paths.\n");
    let _ = std::fs::write(base.join(".commandcode").join("skills").join("example").join("SKILL.md"), "---\nname: release-checklist\ndescription: Steps to verify before a release\n---\n\nRun the tests, check the changelog, tag the release.\n");
    let main_rs = "use std::collections::HashMap;\n\n/// Retry a fallible operation with exponential backoff.\npub fn retry<T, E, F>(mut op: F) -> Result<T, E>\nwhere\n    F: FnMut() -> Result<T, E>,\n{\n    let mut attempt = 0u32;\n    loop {\n        match op() {\n            Ok(value) => return Ok(value),\n            Err(err) if attempt >= 3 => return Err(err),\n            Err(_) => {\n                attempt += 1;\n                std::thread::sleep(std::time::Duration::from_millis(10 * attempt as u64));\n            }\n        }\n    }\n}\n\npub fn main() {\n    let mut cache: HashMap<&str, u32> = HashMap::new();\n    cache.insert(\"hits\", 42);\n    println!(\"demo: {cache:?}\");\n}\n";
    let main_before = "use std::collections::HashMap;\n\npub fn main() {\n    let mut cache: HashMap<&str, u32> = HashMap::new();\n    cache.insert(\"hits\", 42);\n    println!(\"demo: {cache:?}\");\n}\n";
    let _ = std::fs::write(base.join("src").join("main.rs"), main_rs);
    let _ = std::fs::write(base.join("src").join("lib.rs"), "pub mod retry;\n");
    let _ = std::fs::write(base.join("tests").join("smoke.rs"), "#[test]\nfn retries_until_success() {\n    let mut n = 0;\n    assert_eq!(1 + 1, 2);\n    n += 1;\n    let _ = n;\n}\n");
    let _ = std::fs::write(
        base.join("docs").join("guide.md"),
        "# Guide\n\nHow the demo service is structured.\n",
    );
    let mut tasks = TaskStore::load(&root);
    let _ = tasks.create_plan(&json!([
        { "id": "t1", "goal": "Add a retry helper to src/main.rs", "priority": 3, "acceptanceCriteria": ["manual edit shows a diff stage"] },
        { "id": "t2", "goal": "Add a smoke test for retry", "priority": 2, "dependencies": ["t1"] },
        { "id": "t3", "goal": "Document the retry helper in README", "priority": 1 }
    ]));
    let _ = tasks.set_budget(50000.0);
    let _ = tasks.confirm_budget();
    if let Ok((run, true)) = scheduler::queue_task(
        &mut tasks,
        "t1",
        Some("demo-attempt"),
        "api",
        "agent",
        Some("deepseek/deepseek-v4-flash"),
        "agent",
    ) {
        let _ = tasks.set_task_status("t1", "running");
        let _ = tasks.set_run_status(run["id"].as_str().unwrap_or(""), "running", &json!({}));
    }
    tasks.save();
    let _ = memory::create_item(
        "Prefer small focused commits",
        "project",
        &root,
        &json!({ "type": "preference", "source": "manual" }),
    );
    let _ = memory::create_item(
        "The service targets Rust 2021 and std only",
        "project",
        &root,
        &json!({ "type": "constraint" }),
    );
    let _ = memory::add_candidate(
        "Add a workspace-level AGENTS.md rule about retries",
        "project",
        &root,
        &json!({ "type": "convention" }),
    );
    let _ = artifacts::create(&root, "implementation_plan", "Retry helper plan", "# Retry helper plan\n\n1. Add `retry` to `src/main.rs`.\n2. Add a smoke test.\n3. Document it in the README.\n\n## Notes\nThe helper retries up to 3 times with backoff.", Some("run-demo"), Some("t1"), Some("sess-demo"), "agent");
    let _ = artifacts::create(&root, "walkthrough", "Run summary: add the retry helper", "# What changed\n- Added `retry` in `src/main.rs`.\n- Added `tests/smoke.rs`.\n\n# Verification\n- `cargo test` (demo)\n", Some("run-demo2"), None, Some("sess-demo"), "auto-summary");
    let _ = checkpoints::record(
        &root,
        Some("run-demo"),
        Some("sess-demo"),
        Some("stage-demo"),
        "src/main.rs",
        main_before,
        main_rs,
    );
    audit::append(
        &root,
        "task.created",
        "user",
        "Task created: Add a retry helper to src/main.rs",
        None,
    );
    audit::append(
        &root,
        "run.started",
        "scheduler",
        "Task t1 started",
        Some(&json!({ "runId": "run-demo", "taskId": "t1" })),
    );
    let _ = staging::create_stage(
        &root,
        Some("run-demo"),
        Some("sess-demo"),
        "src/main.rs",
        "edit_file",
        main_before,
        main_rs,
    );
    let mut sess = SessionStore::load(&root);
    let sid = sess
        .new_session(
            &root,
            "Polish the retry helper",
            "agent",
            Some("deepseek/deepseek-v4-flash"),
            None,
            None,
            None,
        )
        .id
        .clone();
    sess.append_message(
        &sid,
        "user",
        "Make retry() in src/main.rs cleaner and handle a success on the last attempt.",
        Default::default(),
    );
    sess.append_message(&sid, "assistant", "I reviewed src/main.rs. The retry loop works, but the backoff calculation can be clearer. I proposed a staged edit and flagged the edge case in a review comment.", Default::default());
    sess.save(&root);
    let mut wm = WorkingMemory::load(&root);
    let _ = wm.append(
        "run-demo",
        "fact",
        "The demo project targets Rust 2021 with std only",
        "agent",
        None,
        false,
        Some("t1"),
    );
    wm.save();
    root
}
#[derive(Clone, Debug, Default)]
pub struct LaunchOptions {
    pub root: String,
    pub model: Option<String>,
    pub mode: Option<String>,
    pub theme: Option<String>,
    pub view: Option<String>,
    pub screenshot: Option<std::path::PathBuf>,
    pub demo: bool,
}

#[derive(Clone)]
struct CommentDraft {
    path: String,
    line: usize,
    text: String,
}

struct ScreenshotPlan {
    path: std::path::PathBuf,
    frames_left: u32,
    requested: bool,
}

pub struct App {
    root: String,
    model: String,
    mode: String,
    view: View,
    session_store: SessionStore,
    sessions: Vec<Value>,
    current_session: Option<String>,
    task_store: TaskStore,
    working_memory: WorkingMemory,
    tabs: Vec<Tab>,
    active_tab: usize,
    tree: Value,
    git: Value,
    git_diff_text: String,
    stages: Vec<Value>,
    audit_entries: Vec<Value>,
    search_query: String,
    search_content: bool,
    search_results: Vec<Value>,
    search_files: Vec<String>,
    memory_items: Vec<Value>,
    candidates: Vec<Value>,
    memory_query: String,
    memory_results: Vec<Value>,
    new_memory_text: String,
    new_memory_type: String,
    new_candidate_text: String,
    chat: Vec<ChatItem>,
    input: String,
    running: bool,
    cancel: Arc<AtomicBool>,
    agent_rx: Option<Receiver<GuiMsg>>,
    agent_thread: Option<std::thread::JoinHandle<()>>,
    pending_approval: Option<ApprovalRequest>,
    decision_tx: Option<Sender<Decision>>,
    active_run: Option<ActiveRun>,
    last_usage: Option<Value>,
    hunk_sel: Vec<bool>,
    attachments: Vec<String>,
    palette: Option<Palette>,
    artifacts_list: Vec<Value>,
    viewing_artifact: Option<String>,
    checkpoints_list: Vec<Value>,
    subagents: Vec<Value>,
    file_index: Vec<String>,
    term_output: String,
    term_input: String,
    term_rx: Option<Receiver<String>>,
    models_rx: Option<Receiver<Result<Vec<Value>, String>>>,
    show_terminal: bool,
    models: Vec<String>,
    providers: Value,
    theme_id: String,
    pending_theme: Option<String>,
    max_turns: u32,
    budget_input: String,
    new_task_goal: String,
    new_task_priority: String,
    status: String,
    error: String,
    review_comments: Vec<ReviewComment>,
    comment_draft: Option<CommentDraft>,
    screenshot: Option<ScreenshotPlan>,
    lsp: Option<LspClient>,
    lsp_path: Option<String>,
    lsp_diag: Vec<Diagnostic>,
    lsp_frame: u32,
    lsp_cursor: Option<(usize, u32, u32)>,
    completion_items: Vec<CompletionItem>,
    completion_popup: bool,
    completion_requested: bool,
}

fn default_models() -> Vec<String> {
    vec![
        DEFAULT_MODEL.to_string(),
        "claude-sonnet-4-5".to_string(),
        "claude-opus-4-1".to_string(),
        "gemini-2.5-pro".to_string(),
        "gemini-2.5-flash".to_string(),
    ]
}

fn settings_path(root: &str) -> std::path::PathBuf {
    cmd_ui_dir(root).join("gui-settings.json")
}

fn load_settings(root: &str) -> Value {
    read_capped(&settings_path(root), 256 * 1024)
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
        .unwrap_or_else(|| json!({}))
}

fn parse_root(raw: &str) -> String {
    let canon = std::fs::canonicalize(raw).unwrap_or_else(|_| std::path::PathBuf::from(raw));
    let s = canon.display().to_string();
    s.strip_prefix(r"\\?\").unwrap_or(&s).to_string()
}

fn load_icon() -> egui::IconData {
    const PNG: &[u8] = include_bytes!("../../../assets/icon.png");
    if let Ok(img) = image::load_from_memory(PNG) {
        let rgba = img.to_rgba8();
        let (w, h) = rgba.dimensions();
        if w > 0 && h > 0 {
            return egui::IconData {
                rgba: rgba.into_raw(),
                width: w,
                height: h,
            };
        }
    }
    egui::IconData {
        rgba: vec![108, 182, 255, 255],
        width: 1,
        height: 1,
    }
}

pub fn run_gui(opts: LaunchOptions) -> eframe::Result<()> {
    let options = eframe::NativeOptions {
        viewport: egui::ViewportBuilder::default()
            .with_inner_size([1440.0, 920.0])
            .with_min_inner_size([1000.0, 640.0])
            .with_icon(load_icon()),
        ..Default::default()
    };
    eframe::run_native(
        "Command Code Desktop",
        options,
        Box::new(move |cc| Ok(Box::new(App::new(cc, &opts)))),
    )
}

impl App {
    fn new(cc: &eframe::CreationContext<'_>, opts: &LaunchOptions) -> App {
        let root = opts.root.clone();
        let model = opts.model.clone();
        let mode = opts.mode.clone();
        cc.egui_ctx.set_visuals(egui::Visuals::dark());
        cc.egui_ctx.all_styles_mut(|style| {
            style.spacing.item_spacing = egui::vec2(8.0, 5.0);
            style.spacing.button_padding = egui::vec2(8.0, 4.0);
        });

        let root = parse_root(&root);
        let settings = load_settings(&root);
        let model = model
            .or_else(|| {
                settings
                    .get("model")
                    .and_then(|m| m.as_str())
                    .map(|s| s.to_string())
            })
            .unwrap_or_else(|| DEFAULT_MODEL.to_string());
        let mode = mode
            .or_else(|| {
                settings
                    .get("mode")
                    .and_then(|m| m.as_str())
                    .map(|s| s.to_string())
            })
            .unwrap_or_else(|| "agent".to_string());
        let mode = match mode.as_str() {
            "plan" | "yolo" => mode,
            _ => "agent".to_string(),
        };
        let theme_id = settings
            .get("theme")
            .and_then(|t| t.as_str())
            .unwrap_or(theme::DEFAULT_THEME)
            .to_string();
        let (theme_def, theme_visuals) = theme::activate(&theme_id);
        cc.egui_ctx.set_visuals(theme_visuals);
        let session_store = SessionStore::load(&root);
        let task_store = TaskStore::load(&root);
        let working_memory = WorkingMemory::load(&root);
        let tree = workspace::walk_tree(&root, "");
        let git = workspace::git_status(&root);
        let stages = staging::load_stages(&root);
        let audit_entries = audit::list(&root, 100, None, None);
        let sessions = session_store.list_summaries(&root);
        let (threshold, _confirmed) = task_store.get_budget();
        // Migrate legacy v1 memory automatically (backup kept, reversible).
        let _ = memory::migrate_scope("project", &root, false);
        let _ = memory::migrate_scope("user", &root, false);
        let memory_items = memory::all_items(&root, false);
        let candidates = memory::list_candidates(&root, Some("pending"));
        let artifacts_list = artifacts::list(&root, 50);
        let checkpoints_list = checkpoints::list(&root, 12);
        let subagents_list: Vec<Value> = subagents::discover(&root)
            .iter()
            .map(|d| d.to_json())
            .collect();
        let file_index = collect_files(&tree);
        let providers = agent_provider_status();
        let mut app = App {
            root,
            model,
            mode,
            view: View::Cockpit,
            session_store,
            sessions,
            current_session: None,
            task_store,
            working_memory,
            tabs: vec![],
            active_tab: 0,
            tree,
            git,
            git_diff_text: String::new(),
            stages,
            audit_entries,
            search_query: String::new(),
            search_content: false,
            search_results: vec![],
            search_files: vec![],
            memory_items,
            candidates,
            memory_query: String::new(),
            memory_results: vec![],
            new_memory_text: String::new(),
            new_memory_type: "fact".into(),
            new_candidate_text: String::new(),
            chat: vec![],
            input: String::new(),
            running: false,
            cancel: Arc::new(AtomicBool::new(false)),
            agent_rx: None,
            agent_thread: None,
            pending_approval: None,
            decision_tx: None,
            active_run: None,
            last_usage: None,
            hunk_sel: vec![],
            attachments: vec![],
            palette: None,
            artifacts_list,
            viewing_artifact: None,
            checkpoints_list,
            subagents: subagents_list,
            file_index,
            term_output: String::new(),
            term_input: String::new(),
            term_rx: None,
            models_rx: None,
            show_terminal: false,
            models: default_models(),
            providers,
            theme_id: theme_def.id.to_string(),
            pending_theme: None,
            max_turns: 25,
            budget_input: if threshold > 0 {
                threshold.to_string()
            } else {
                String::new()
            },
            new_task_goal: String::new(),
            new_task_priority: "0".into(),
            status: "Ready.".into(),
            error: String::new(),
            review_comments: vec![],
            comment_draft: None,
            screenshot: None,
            lsp: None,
            lsp_path: None,
            lsp_diag: vec![],
            lsp_frame: 0,
            lsp_cursor: None,
            completion_items: vec![],
            completion_popup: false,
            completion_requested: false,
        };
        app.post_launch(opts);
        app
    }

    fn post_launch(&mut self, opts: &LaunchOptions) {
        if let Some(v) = &opts.view {
            match v.to_lowercase().as_str() {
                "cockpit" => self.view = View::Cockpit,
                "explorer" => {
                    self.view = View::Explorer;
                    self.refresh_tree();
                }
                "search" => self.view = View::Search,
                "git" => {
                    self.view = View::Git;
                    self.refresh_git();
                }
                "agents" | "sessions" => {
                    self.view = View::Sessions;
                    self.refresh_sessions();
                }
                "memory" => {
                    self.view = View::Memory;
                    self.refresh_memory();
                }
                "artifacts" => {
                    self.view = View::Artifacts;
                    self.refresh_artifacts();
                }
                "settings" => self.view = View::Settings,
                "review" => self.view = View::Explorer,
                _ => {}
            }
        }
        if let Some(t) = &opts.theme {
            self.pending_theme = Some(t.clone());
        }
        if opts.screenshot.is_some() {
            if opts.demo {
                self.apply_demo(opts.view.as_deref() == Some("review"));
            }
            self.screenshot = Some(ScreenshotPlan {
                path: opts.screenshot.clone().unwrap_or_default(),
                frames_left: 30,
                requested: false,
            });
        }
    }

    fn apply_demo(&mut self, review: bool) {
        self.refresh_tree();
        self.refresh_git();
        self.refresh_memory();
        self.refresh_sessions();
        self.refresh_audit();
        self.refresh_artifacts();
        self.refresh_checkpoints();
        self.refresh_stages();
        self.refresh_subagents();
        self.current_session = self
            .sessions
            .first()
            .and_then(|s| s["id"].as_str().map(|x| x.to_string()));
        self.chat = vec![
            ChatItem { kind: ChatKind::User, text: "Make retry() in src/main.rs cleaner and handle a success on the last attempt.".into() },
            ChatItem { kind: ChatKind::Tool, text: "▶ read_file — Read src/main.rs".into() },
            ChatItem { kind: ChatKind::Tool, text: "✓ read_file — 24 lines".into() },
            ChatItem { kind: ChatKind::Assistant, text: "I reviewed src/main.rs. The retry loop works, but the backoff expression is hard to read and the error is dropped too early. I proposed a staged edit that extracts the backoff calculation and preserves the original error after the last attempt.".into() },
            ChatItem { kind: ChatKind::Tool, text: "▶ edit_file — Edit src/main.rs".into() },
            ChatItem { kind: ChatKind::Tool, text: "✓ edit_file — Applied 1 of 2 hunks (awaiting your approval for the rest)".into() },
            ChatItem { kind: ChatKind::Info, text: "Open review: 1 inline comment attached to this conversation".into() },
        ];
        self.input =
            "Now add a doc comment explaining the backoff cap and cover it with a test.".into();
        self.attachments = vec!["src/main.rs".into()];
        self.review_comments = vec![ReviewComment {
            path: "src/main.rs".into(),
            line: 12,
            text: "Keep the retry cap configurable (max_attempts: u32) instead of hardcoding 3."
                .into(),
        }];
        self.open_file("src/main.rs");
        if review {
            if let Some(stage) = self
                .stages
                .iter()
                .find(|s| s["status"].as_str() == Some("pending"))
                .cloned()
            {
                let stage_id = stage["id"].as_str().unwrap_or("").to_string();
                let path = stage["path"].as_str().unwrap_or("").to_string();
                self.hunk_sel = vec![true; stage["hunks"].as_array().map(|a| a.len()).unwrap_or(0)];
                self.pending_approval = Some(ApprovalRequest {
                    kind: "edit".into(),
                    summary: format!(
                        "edit_file {} (+{} -{})",
                        path,
                        stage["add"].as_i64().unwrap_or(0),
                        stage["del"].as_i64().unwrap_or(0)
                    ),
                    path: Some(path),
                    before: stage["before"].as_str().map(|s| s.to_string()),
                    after: stage["after"].as_str().map(|s| s.to_string()),
                    command: None,
                    stage_id: Some(stage_id),
                });
            }
            self.chat.push(ChatItem {
                kind: ChatKind::Info,
                text: "Approval needed: review the hunks and approve or deny.".into(),
            });
        }
        self.status = "Demo workspace loaded.".into();
    }

    fn lsp_lang_id(rel: &str) -> &'static str {
        match rel.rsplit('.').next().unwrap_or("").to_lowercase().as_str() {
            "rs" => "rust",
            "js" | "jsx" | "mjs" | "cjs" => "javascript",
            "ts" | "tsx" => "typescript",
            "py" => "python",
            "json" => "json",
            "toml" => "toml",
            "md" => "markdown",
            "html" | "htm" => "html",
            "css" => "css",
            "sh" | "bash" => "shellscript",
            "ps1" => "powershell",
            _ => "plaintext",
        }
    }
    fn lsp_open(&mut self, rel: &str, text: &str) {
        let Some((cmd, args)) = cmdc_lsp::default_server(std::path::Path::new(&self.root), rel)
        else {
            return;
        };
        if self.lsp.is_none() {
            match LspClient::start(&cmd, &args, std::path::Path::new(&self.root)) {
                Ok(c) => {
                    self.lsp = Some(c);
                    self.lsp_path = None;
                    self.status = format!("LSP started: {}", cmd);
                }
                Err(e) => {
                    self.status = format!("LSP unavailable: {}", cap_str(&e, 120));
                    return;
                }
            }
        }
        if let Some(c) = self.lsp.as_mut() {
            let _ = c.did_open(rel, Self::lsp_lang_id(rel), text);
            self.lsp_path = Some(rel.to_string());
            self.lsp_diag.clear();
        }
    }
    fn lsp_change(&mut self, rel: &str, text: &str) {
        if self.lsp_path.as_deref() != Some(rel) {
            return;
        }
        if let Some(c) = self.lsp.as_mut() {
            let _ = c.did_change(rel, text);
        }
    }
    fn lsp_poll(&mut self) {
        self.lsp_frame = self.lsp_frame.wrapping_add(1);
        if !self.lsp_frame.is_multiple_of(15) {
            return;
        }
        let (Some(c), Some(p)) = (self.lsp.as_mut(), self.lsp_path.clone()) else {
            return;
        };
        let d = c.diagnostics(&p);
        self.lsp_diag = d;
    }
    fn lsp_request_completion(&mut self) {
        let Some(c) = self.lsp.as_mut() else {
            return;
        };
        let Some(p) = self.lsp_path.clone() else {
            return;
        };
        let Some((_byte, line, character)) = self.lsp_cursor else {
            return;
        };
        match c.completion(&p, line, character) {
            Ok(items) => {
                self.completion_items = items;
                self.completion_popup = !self.completion_items.is_empty();
                if self.completion_popup {
                    self.status = format!("{} completion(s)", self.completion_items.len());
                }
            }
            Err(e) => self.status = format!("completion: {}", cap_str(&e, 120)),
        }
    }
    fn lsp_accept_completion(&mut self, idx: usize) {
        let Some(item) = self.completion_items.get(idx).cloned() else {
            return;
        };
        let Some((byte, _l, _c)) = self.lsp_cursor else {
            return;
        };
        let (path, new_content) = {
            let Some(tab) = self.tabs.get_mut(self.active_tab) else {
                return;
            };
            let text = &mut tab.content;
            let mut start = byte.min(text.len());
            while start > 0 {
                let prev = text[..start].chars().next_back().unwrap_or(' ');
                if prev.is_alphanumeric() || prev == '_' || prev == ':' || prev == '.' {
                    start -= prev.len_utf8();
                } else {
                    break;
                }
            }
            let end = byte.min(text.len());
            text.replace_range(start..end, &item.insert_text);
            (tab.path.clone(), tab.content.clone())
        };
        self.lsp_change(&path, &new_content);
        self.completion_popup = false;
        self.status = format!("inserted {}", item.label);
    }

    fn save_settings(&self) {
        let data = json!({ "model": self.model, "mode": self.mode, "theme": self.theme_id });
        if let Ok(text) = serde_json::to_string_pretty(&data) {
            let _ = atomic_write(&settings_path(&self.root), &text);
        }
    }

    fn apply_pending_theme(&mut self, ctx: &egui::Context) {
        if let Some(id) = self.pending_theme.take() {
            let (td, vis) = theme::activate(&id);
            ctx.set_visuals(vis);
            self.theme_id = td.id.to_string();
            self.save_settings();
            self.status = format!("Theme: {}", td.name);
        }
    }
    fn provider_name(&self) -> String {
        provider_for_model(&self.model).name()
    }

    fn usage_total(&self) -> f64 {
        self.task_store
            .list_runs()
            .iter()
            .filter_map(|r| {
                r.get("usage")
                    .and_then(|u| u.get("totalTokens").or_else(|| u.get("total_tokens")))
                    .and_then(|t| t.as_f64())
            })
            .sum()
    }

    fn active_status(&self) -> String {
        if self
            .git
            .get("unavailable")
            .and_then(|v| v.as_bool())
            .unwrap_or(false)
        {
            "git unavailable".to_string()
        } else if self
            .git
            .get("repo")
            .and_then(|v| v.as_bool())
            .unwrap_or(false)
        {
            format!(
                "branch {}",
                self.git
                    .get("branch")
                    .and_then(|b| b.as_str())
                    .unwrap_or("?")
            )
        } else {
            "no git repo".into()
        }
    }

    fn refresh_tree(&mut self) {
        self.tree = workspace::walk_tree(&self.root, "");
        self.file_index = collect_files(&self.tree);
    }
    fn refresh_artifacts(&mut self) {
        self.artifacts_list = artifacts::list(&self.root, 50);
    }
    fn refresh_checkpoints(&mut self) {
        self.checkpoints_list = checkpoints::list(&self.root, 12);
    }
    fn refresh_subagents(&mut self) {
        self.subagents = subagents::discover(&self.root)
            .iter()
            .map(|d| d.to_json())
            .collect();
    }
    fn attach_file(&mut self, path: &str) {
        if !self.attachments.iter().any(|p| p == path) {
            self.attachments.push(path.to_string());
            self.status = format!("Attached {}", path);
        }
    }
    fn open_palette(&mut self, mode: PaletteMode, purpose: PalettePurpose) {
        self.palette = Some(Palette {
            mode,
            purpose,
            query: String::new(),
            selected: 0,
            focus: true,
        });
    }
    fn palette_results(&self, p: &Palette) -> Vec<PaletteChoice> {
        let (mode, q) = if p.purpose == PalettePurpose::Attach {
            (PaletteMode::Files, p.query.trim())
        } else if p.mode == PaletteMode::All && p.query.starts_with('>') {
            (PaletteMode::Commands, p.query[1..].trim())
        } else {
            (p.mode, p.query.trim())
        };
        let ql = q.to_lowercase();
        let hit = |s: &str| ql.is_empty() || s.to_lowercase().contains(&ql);
        let mut out: Vec<PaletteChoice> = Vec::new();
        let want_cmds = matches!(mode, PaletteMode::All | PaletteMode::Commands);
        let want_files = matches!(mode, PaletteMode::All | PaletteMode::Files);
        let want_sessions = matches!(mode, PaletteMode::All | PaletteMode::Sessions);
        if want_cmds {
            let limit = if mode == PaletteMode::All { 6 } else { 20 };
            for (id, label, _) in palette_commands() {
                if hit(&label) {
                    out.push(PaletteChoice::Command(id));
                    if out.len() >= limit {
                        break;
                    }
                }
            }
            for t in theme::all() {
                if hit(&format!("theme {}", t.name)) {
                    out.push(PaletteChoice::Theme(t.id.to_string()));
                }
            }
        }
        if want_files {
            let before = out.len();
            let limit = if mode == PaletteMode::All { 6 } else { 16 };
            for f in &self.file_index {
                if hit(f) {
                    out.push(if p.purpose == PalettePurpose::Attach {
                        PaletteChoice::Attach(f.clone())
                    } else {
                        PaletteChoice::File(f.clone())
                    });
                    if out.len() - before >= limit {
                        break;
                    }
                }
            }
        }
        if want_sessions && p.purpose == PalettePurpose::Open {
            let before = out.len();
            let limit = if mode == PaletteMode::All { 6 } else { 12 };
            for s in &self.sessions {
                let title = s["title"].as_str().unwrap_or("");
                if hit(title) {
                    if let Some(id) = s["id"].as_str() {
                        out.push(PaletteChoice::Session(id.to_string()));
                        if out.len() - before >= limit {
                            break;
                        }
                    }
                }
            }
        }
        out
    }
    fn palette_choice_label(&self, ch: &PaletteChoice) -> (String, String) {
        match ch {
            PaletteChoice::Command(id) => {
                let cmds = palette_commands();
                if let Some((_, label, shortcut)) = cmds.iter().find(|(cid, _, _)| cid == id) {
                    (label.clone(), shortcut.clone())
                } else {
                    (id.clone(), String::new())
                }
            }
            PaletteChoice::File(p) => (p.clone(), String::new()),
            PaletteChoice::Attach(p) => (p.clone(), "attach".into()),
            PaletteChoice::Session(id) => {
                let title = self
                    .session_store
                    .get(id)
                    .map(|s| s.title.clone())
                    .unwrap_or_else(|| id.clone());
                (title, "session".into())
            }
            PaletteChoice::Theme(id) => {
                (format!("Theme: {}", theme::find(id).name), "theme".into())
            }
        }
    }
    fn execute_choice(&mut self, ch: PaletteChoice) {
        match ch {
            PaletteChoice::Command(id) => self.execute_command(&id),
            PaletteChoice::File(path) => self.open_file(&path),
            PaletteChoice::Attach(path) => self.attach_file(&path),
            PaletteChoice::Session(id) => self.load_session(&id),
            PaletteChoice::Theme(id) => self.pending_theme = Some(id),
        }
    }
    fn palette_ui(&mut self, ctx: &egui::Context) {
        let Some(mut p) = self.palette.take() else {
            return;
        };
        let results = self.palette_results(&p);
        let (down, up, enter, esc) = ctx.input_mut(|i| {
            (
                i.consume_key(egui::Modifiers::NONE, egui::Key::ArrowDown),
                i.consume_key(egui::Modifiers::NONE, egui::Key::ArrowUp),
                i.consume_key(egui::Modifiers::NONE, egui::Key::Enter),
                i.consume_key(egui::Modifiers::NONE, egui::Key::Escape),
            )
        });
        if esc {
            self.palette = None;
            return;
        }
        if down && !results.is_empty() {
            p.selected = (p.selected + 1) % results.len();
        }
        if up && !results.is_empty() {
            p.selected = (p.selected + results.len() - 1) % results.len();
        }
        if enter && !results.is_empty() {
            if let Some(ch) = results.get(p.selected).cloned() {
                self.palette = None;
                self.execute_choice(ch);
                return;
            }
        }
        let mut query_changed = false;
        let mut clicked: Option<PaletteChoice> = None;
        egui::Window::new("command-palette")
            .title_bar(false)
            .collapsible(false)
            .resizable(false)
            .anchor(egui::Align2::CENTER_TOP, [0.0, 64.0])
            .fixed_size([660.0, 420.0])
            .show(ctx, |ui| {
                ui.horizontal(|ui| {
                    let tag = if p.purpose == PalettePurpose::Attach {
                        "Attach file"
                    } else {
                        match p.mode {
                            PaletteMode::All => "Search",
                            PaletteMode::Commands => "Commands",
                            PaletteMode::Files => "Files",
                            PaletteMode::Sessions => "Sessions",
                        }
                    };
                    ui.label(RichText::new(format!("{} ›", tag)).color(theme::accent()).strong());
                    let resp = ui.add(
                        egui::TextEdit::singleline(&mut p.query)
                            .hint_text(if p.purpose == PalettePurpose::Attach {
                                "Filter files to attach…"
                            } else {
                                "Commands, files, sessions… (> for commands, Ctrl+P files, Ctrl+K search)"
                            })
                            .desired_width(f32::INFINITY),
                    );
                    if p.focus {
                        resp.request_focus();
                        p.focus = false;
                    }
                    if resp.changed() {
                        query_changed = true;
                    }
                });
                ui.separator();
                egui::ScrollArea::vertical()
                    .max_height(360.0)
                    .auto_shrink([false, false])
                    .show(ui, |ui| {
                        if results.is_empty() {
                            ui.label(
                                RichText::new("No matches. Try a different query or '>' for commands.")
                                    .color(theme::dim()),
                            );
                        }
                        for (i, ch) in results.iter().enumerate() {
                            let (label, detail) = self.palette_choice_label(ch);
                            let text = if detail.is_empty() {
                                label
                            } else {
                                format!("{}    {}", label, detail)
                            };
                            let selected = i == p.selected;
                            let color = if selected {
                                theme::accent()
                            } else {
                                theme::text()
                            };
                            if ui
                                .add(
                                    egui::Button::new(RichText::new(text).color(color))
                                        .selected(selected),
                                )
                                .clicked()
                            {
                                clicked = Some(ch.clone());
                            }
                        }
                    });
            });
        if let Some(ch) = clicked {
            self.palette = None;
            self.execute_choice(ch);
            return;
        }
        if query_changed {
            p.selected = 0;
        }
        self.palette = Some(p);
    }
    fn change_mode(&mut self, m: &str) {
        self.mode = m.to_string();
        self.save_settings();
        self.status = format!("Mode: {}", m);
    }
    fn reload_session_view(&mut self, id: &str) {
        if let Some(session) = self.session_store.get(id).cloned() {
            self.chat = session
                .messages
                .iter()
                .map(|m| ChatItem {
                    kind: if m.role == "user" {
                        ChatKind::User
                    } else {
                        ChatKind::Assistant
                    },
                    text: m.content.clone(),
                })
                .collect();
        }
    }
    fn restore_checkpoint(&mut self, id: &str) {
        match checkpoints::restore(&self.root, id, false) {
            Ok(res) => {
                let path = res["path"].as_str().unwrap_or("").to_string();
                if let Some(i) = self
                    .tabs
                    .iter()
                    .position(|t| t.path == path && t.content == t.original)
                {
                    self.reload_tab(i);
                }
                self.refresh_tree();
                self.refresh_git();
                self.refresh_checkpoints();
                audit::append(
                    &self.root,
                    "checkpoint.restored",
                    "user",
                    &format!("Restored {} from a checkpoint", path),
                    Some(&json!({ "checkpointId": id })),
                );
                self.refresh_audit();
                self.status = format!("{} {}", path, res["action"].as_str().unwrap_or("restored"));
            }
            Err(e) => self.error = e,
        }
    }
    fn execute_command(&mut self, id: &str) {
        match id {
            "new_chat" => self.new_chat(),
            "new_task" => {
                self.view = View::Cockpit;
                self.status = "Type a goal in the Tasks section and press Add task.".into();
            }
            "explorer" => {
                self.view = View::Explorer;
                self.refresh_tree();
            }
            "search" => self.view = View::Search,
            "git" => {
                self.view = View::Git;
                self.refresh_git();
            }
            "agents" => {
                self.view = View::Sessions;
                self.refresh_sessions();
            }
            "memory" => {
                self.view = View::Memory;
                self.refresh_memory();
            }
            "artifacts" => {
                self.view = View::Artifacts;
                self.refresh_artifacts();
            }
            "cockpit" => {
                self.view = View::Cockpit;
                self.refresh_audit();
                self.refresh_checkpoints();
            }
            "settings" => self.view = View::Settings,
            "mode_plan" => self.change_mode("plan"),
            "mode_agent" => self.change_mode("agent"),
            "mode_yolo" => self.change_mode("yolo"),
            "toggle_terminal" => self.show_terminal = !self.show_terminal,
            "save" => {
                if self.view != View::Cockpit
                    && self.view != View::Artifacts
                    && !self.tabs.is_empty()
                {
                    let i = self.active_tab.min(self.tabs.len() - 1);
                    self.save_tab(i);
                }
            }
            "reload" => {
                if self.view != View::Cockpit
                    && self.view != View::Artifacts
                    && !self.tabs.is_empty()
                {
                    let i = self.active_tab.min(self.tabs.len() - 1);
                    self.reload_tab(i);
                }
            }
            "fork_session" => {
                if let Some(sid) = self.current_session.clone() {
                    if let Some(f) = self.session_store.fork(&self.root, &sid) {
                        self.refresh_sessions();
                        self.status = format!("Forked conversation → {}", f.title);
                    }
                } else {
                    self.error = "No active conversation to fork.".into();
                }
            }
            "compact_session" => {
                if let Some(sid) = self.current_session.clone() {
                    if let Some((removed, kept)) = self.session_store.compact(&self.root, &sid, 4) {
                        self.reload_session_view(&sid);
                        self.chat.push(ChatItem {
                            kind: ChatKind::Info,
                            text: format!(
                                "Compacted {} message(s) into a rolling summary; kept {}.",
                                removed, kept
                            ),
                        });
                        self.refresh_sessions();
                        self.status = "Conversation compacted.".into();
                    }
                } else {
                    self.error = "No active conversation to compact.".into();
                }
            }
            "run_ready" => self.pump_queue(),
            "confirm_budget" => {
                self.task_store.confirm_budget();
                self.status = "Budget confirmed.".into();
                audit::append(
                    &self.root,
                    "budget.confirmed",
                    "user",
                    "Usage budget confirmed",
                    None,
                );
                self.refresh_audit();
                self.pump_queue();
            }
            "restore_checkpoint" => {
                if let Some(cp) = self.checkpoints_list.first() {
                    let id = cp["id"].as_str().unwrap_or("").to_string();
                    self.restore_checkpoint(&id);
                } else {
                    self.status = "No checkpoints to restore.".into();
                }
            }
            "swarm_prompt" => {
                self.input = "/swarm ".into();
                self.status = "Type the task after /swarm and press Ctrl+Enter.".into();
            }
            "boost_prompt" => {
                self.input = "/boost ".into();
                self.status = "Type the task after /boost and press Ctrl+Enter.".into();
            }
            "teamwork_prompt" => {
                self.input = "/teamwork ".into();
                self.status = "Type the task after /teamwork and press Ctrl+Enter.".into();
            }
            "clear_comments" => {
                self.review_comments.clear();
                self.comment_draft = None;
                self.status = "Review comments cleared.".into();
            }
            "refresh" => {
                self.refresh_tree();
                self.refresh_git();
                self.refresh_stages();
                self.refresh_artifacts();
                self.refresh_checkpoints();
                self.refresh_subagents();
                self.refresh_memory();
                self.refresh_sessions();
                self.refresh_audit();
                self.status = "Refreshed.".into();
            }
            _ => {}
        }
    }
    fn handle_slash(&mut self, text: &str) -> SlashOutcome {
        let mut parts = text.trim().splitn(2, char::is_whitespace);
        let cmd = parts.next().unwrap_or("").to_lowercase();
        let rest = parts.next().unwrap_or("").trim().to_string();
        match cmd.as_str() {
            "/plan" | "/agent" | "/yolo" => {
                let m = &cmd[1..];
                self.change_mode(m);
                if let Some(sid) = self.current_session.clone() {
                    if let Some(s) = self.session_store.get_mut(&sid) {
                        s.mode = m.to_string();
                    }
                    self.session_store.save(&self.root);
                }
                if rest.is_empty() {
                    SlashOutcome::Handled
                } else {
                    SlashOutcome::Send(rest)
                }
            }
            "/mode" => {
                if rest.is_empty() {
                    self.chat.push(ChatItem {
                        kind: ChatKind::Info,
                        text: format!("Mode: {} (use /mode plan|agent|yolo)", self.mode),
                    });
                } else if matches!(rest.as_str(), "plan" | "agent" | "yolo") {
                    self.change_mode(&rest);
                } else {
                    self.error = "Unknown mode. Use plan, agent, or yolo.".into();
                }
                SlashOutcome::Handled
            }
            "/theme" => {
                if rest.is_empty() {
                    let all = theme::all();
                    let cur = all.iter().position(|t| t.id == self.theme_id).unwrap_or(0);
                    let next = all[(cur + 1) % all.len()];
                    self.pending_theme = Some(next.id.to_string());
                    self.status = format!("Theme: {}", next.name);
                } else {
                    let q = rest.to_lowercase();
                    match theme::all()
                        .into_iter()
                        .find(|t| t.id == q || t.name.to_lowercase().contains(&q))
                    {
                        Some(t) => {
                            self.pending_theme = Some(t.id.to_string());
                            self.status = format!("Theme: {}", t.name);
                        }
                        None => {
                            self.error = format!(
                                "Unknown theme '{}' — available: {}",
                                rest,
                                theme::all()
                                    .iter()
                                    .map(|t| t.name)
                                    .collect::<Vec<_>>()
                                    .join(", ")
                            )
                        }
                    }
                }
                SlashOutcome::Handled
            }
            "/model" => {
                if rest.is_empty() {
                    self.chat.push(ChatItem {
                        kind: ChatKind::Info,
                        text: format!("Model: {}", self.model),
                    });
                } else {
                    self.model = rest.clone();
                    self.save_settings();
                    self.chat.push(ChatItem {
                        kind: ChatKind::Info,
                        text: format!("Model set to {}", rest),
                    });
                }
                SlashOutcome::Handled
            }
            "/clear" => {
                self.new_chat();
                SlashOutcome::Handled
            }
            "/compact" => {
                if let Some(sid) = self.current_session.clone() {
                    if let Some((removed, kept)) = self.session_store.compact(&self.root, &sid, 4) {
                        if removed > 0 {
                            self.reload_session_view(&sid);
                            self.chat.push(ChatItem {
                                kind: ChatKind::Info,
                                text: format!(
                                    "Compacted {} message(s) into a rolling summary; kept {}.",
                                    removed, kept
                                ),
                            });
                            self.refresh_sessions();
                            self.status = "Conversation compacted.".into();
                        } else {
                            self.chat.push(ChatItem {
                                kind: ChatKind::Info,
                                text: "Nothing to compact yet (history is already short).".into(),
                            });
                        }
                    }
                } else {
                    self.chat.push(ChatItem {
                        kind: ChatKind::Info,
                        text: "No conversation to compact.".into(),
                    });
                }
                SlashOutcome::Handled
            }
            "/artifacts" => {
                self.view = View::Artifacts;
                self.refresh_artifacts();
                SlashOutcome::Handled
            }
            "/agents" => {
                self.view = View::Sessions;
                self.refresh_sessions();
                SlashOutcome::Handled
            }
            "/cockpit" => {
                self.view = View::Cockpit;
                self.refresh_audit();
                self.refresh_checkpoints();
                SlashOutcome::Handled
            }
            "/help" => {
                self.chat.push(ChatItem {
                    kind: ChatKind::Info,
                    text: "Slash commands: /plan [prompt], /agent [prompt], /yolo [prompt], /mode [plan|agent|yolo], /theme [name], /model <id>, /compact, /clear, /artifacts, /agents, /cockpit, /help. Orchestrators: /swarm <task> (parallel read-only workers + coordinator), /boost <task> (solve → challenge → improve → implement), /teamwork <task> (milestones + audit). Use @path to attach files, + on diff lines to comment. Ctrl+K search palette, Ctrl+P files, Ctrl+Shift+P commands.".into(),
                });
                SlashOutcome::Handled
            }
            _ => {
                self.chat.push(ChatItem {
                    kind: ChatKind::Info,
                    text: format!("Unknown command {}. Try /help.", cmd),
                });
                SlashOutcome::Handled
            }
        }
    }
    fn refresh_git(&mut self) {
        self.git = workspace::git_status(&self.root);
    }
    fn refresh_stages(&mut self) {
        self.stages = staging::load_stages(&self.root);
    }
    fn refresh_memory(&mut self) {
        self.memory_items = memory::all_items(&self.root, false);
        self.candidates = memory::list_candidates(&self.root, Some("pending"));
    }
    fn refresh_sessions(&mut self) {
        self.sessions = self.session_store.list_summaries(&self.root);
    }
    fn refresh_audit(&mut self) {
        self.audit_entries = audit::list(&self.root, 100, None, None);
    }

    fn open_workspace(&mut self, root: &str) {
        if self.running {
            self.error = "Stop the current run before switching workspaces.".into();
            return;
        }
        self.root = parse_root(root);
        self.session_store = SessionStore::load(&self.root);
        self.task_store = TaskStore::load(&self.root);
        self.working_memory = WorkingMemory::load(&self.root);
        let settings = load_settings(&self.root);
        if let Some(m) = settings.get("model").and_then(|v| v.as_str()) {
            self.model = m.to_string();
        }
        if let Some(m) = settings.get("mode").and_then(|v| v.as_str()) {
            if matches!(m, "plan" | "agent" | "yolo") {
                self.mode = m.to_string();
            }
        }
        if let Some(t) = settings.get("theme").and_then(|v| v.as_str()) {
            self.pending_theme = Some(t.to_string());
        }
        let _ = memory::migrate_scope("project", &self.root, false);
        self.tabs.clear();
        self.active_tab = 0;
        self.current_session = None;
        self.chat.clear();
        self.pending_approval = None;
        self.active_run = None;
        self.git_diff_text.clear();
        self.viewing_artifact = None;
        self.palette = None;
        self.attachments.clear();
        self.hunk_sel.clear();
        self.refresh_tree();
        self.refresh_git();
        self.refresh_stages();
        self.refresh_memory();
        self.refresh_sessions();
        self.refresh_audit();
        self.refresh_artifacts();
        self.refresh_checkpoints();
        self.refresh_subagents();
        let (threshold, _) = self.task_store.get_budget();
        self.budget_input = if threshold > 0 {
            threshold.to_string()
        } else {
            String::new()
        };
        self.status = format!("Opened workspace {}", self.root);
        self.error.clear();
    }

    fn open_file(&mut self, rel: &str) {
        if let Some(i) = self.tabs.iter().position(|t| t.path == rel) {
            self.active_tab = i;
            return;
        }
        match workspace::read_file(&self.root, rel) {
            Ok(content) => {
                self.lsp_open(rel, &content);
                self.tabs.push(Tab {
                    path: rel.to_string(),
                    content: content.clone(),
                    original: content,
                });
                self.active_tab = self.tabs.len() - 1;
                self.status = format!("Opened {}", rel);
            }
            Err(e) => self.error = e,
        }
    }

    fn save_tab(&mut self, idx: usize) {
        if idx >= self.tabs.len() {
            return;
        }
        let path = self.tabs[idx].path.clone();
        let content = self.tabs[idx].content.clone();
        match workspace::write_file(&self.root, &path, &content) {
            Ok(()) => {
                self.tabs[idx].original = content;
                self.status = format!("Saved {}", path);
                self.lsp_change(&path, &self.tabs[idx].content.clone());
                self.refresh_git();
                self.refresh_tree();
            }
            Err(e) => self.error = e,
        }
    }

    fn reload_tab(&mut self, idx: usize) {
        if idx >= self.tabs.len() {
            return;
        }
        let path = self.tabs[idx].path.clone();
        match workspace::read_file(&self.root, &path) {
            Ok(content) => {
                self.tabs[idx].content = content.clone();
                self.tabs[idx].original = content;
                self.status = format!("Reloaded {}", path);
            }
            Err(e) => self.error = e,
        }
    }

    fn new_chat(&mut self) {
        if self.running {
            self.error = "Stop the current run first.".into();
            return;
        }
        self.current_session = None;
        self.chat.clear();
        self.input.clear();
        self.last_usage = None;
        self.status = "New chat — the session is created when you send the first message.".into();
    }

    fn load_session(&mut self, id: &str) {
        if self.running {
            self.error = "Stop the current run first.".into();
            return;
        }
        let Some(session) = self.session_store.get(id).cloned() else {
            return;
        };
        self.current_session = Some(id.to_string());
        self.chat = session
            .messages
            .iter()
            .map(|m| ChatItem {
                kind: if m.role == "user" {
                    ChatKind::User
                } else {
                    ChatKind::Assistant
                },
                text: m.content.clone(),
            })
            .collect();
        self.last_usage = session
            .messages
            .iter()
            .rev()
            .find_map(|m| m.extra.get("usage").cloned());
        self.status = format!("Loaded session: {}", session.title);
    }

    fn send_chat(&mut self) {
        if self.running {
            return;
        }
        let mut text = self.input.trim().to_string();
        if text.is_empty() {
            return;
        }
        self.input.clear();
        self.error.clear();
        // Orchestration commands run before the generic slash handler.
        let mut orchestration: Option<OrchestrationKind> = None;
        {
            let mut parts = text.splitn(2, char::is_whitespace);
            let first = parts.next().unwrap_or("");
            if let Some(kind) = OrchestrationKind::parse(first) {
                let rest = parts.next().unwrap_or("").trim().to_string();
                if rest.is_empty() {
                    self.chat.push(ChatItem {
                        kind: ChatKind::Info,
                        text: format!(
                            "Usage: {} <task> — e.g. {} \"add retry logic to the HTTP client\"",
                            first, first
                        ),
                    });
                    return;
                }
                orchestration = Some(kind);
                text = rest;
            }
        }
        if orchestration.is_none() && text.starts_with('/') {
            match self.handle_slash(&text) {
                SlashOutcome::Handled => return,
                SlashOutcome::Send(rest) => text = rest,
            }
        }
        // Review comments collected from diff lines attach to this message.
        let comments = std::mem::take(&mut self.review_comments);
        let comment_count = comments.len();
        let prompt_text = review::append_to_prompt(&text, &comments);
        // ensure a session exists
        let sid = match self
            .current_session
            .clone()
            .filter(|id| self.session_store.get(id).is_some())
        {
            Some(id) => id,
            None => {
                let title = cap_str(&text, 60);
                let mode = self.mode.clone();
                let model = self.model.clone();
                let s = self.session_store.new_session(
                    &self.root,
                    &title,
                    &mode,
                    Some(&model),
                    None,
                    None,
                    None,
                );
                let id = s.id.clone();
                self.session_store.save(&self.root);
                self.current_session = Some(id.clone());
                self.refresh_sessions();
                id
            }
        };
        let history: Vec<Message> = self
            .session_store
            .get(&sid)
            .map(|s| compact_history(s, 12))
            .unwrap_or_default();
        self.session_store
            .append_message(&sid, "user", &prompt_text, Default::default());
        self.session_store.save(&self.root);
        self.chat.push(ChatItem {
            kind: ChatKind::User,
            text: prompt_text.clone(),
        });
        if comment_count > 0 {
            self.chat.push(ChatItem {
                kind: ChatKind::Info,
                text: format!(
                    "{} review comment(s) attached to this message.",
                    comment_count
                ),
            });
        }
        // attachments: explicit chips + @path mentions
        let mut attachments: Vec<(String, String)> = Vec::new();
        for path in self.attachments.clone() {
            if let Ok(content) = workspace::read_file(&self.root, &path) {
                attachments.push((path, cap_str(&content, 20_000)));
            }
        }
        for (path, content) in context::resolve_mentions(&self.root, &text) {
            if !attachments.iter().any(|(p, _)| p == &path) {
                attachments.push((path, content));
            }
        }
        self.attachments.clear();
        let run_id = format!("run-{}", base36(now_ms() as u64));
        let mode = self.mode.clone();
        if let Some(kind) = orchestration {
            self.spawn_orchestration(kind, prompt_text, mode, run_id, Some(sid));
            return;
        }
        let mut snapshot_obj = serde_json::Map::new();
        if let Some(tab) = self.tabs.get(self.active_tab) {
            snapshot_obj.insert("filePath".into(), json!(tab.path));
            snapshot_obj.insert("content".into(), json!(tab.content));
        }
        if !attachments.is_empty() {
            snapshot_obj.insert(
                "attachments".into(),
                json!(attachments
                    .iter()
                    .map(|(p, c)| json!({ "path": p, "content": c }))
                    .collect::<Vec<_>>()),
            );
            self.chat.push(ChatItem {
                kind: ChatKind::Info,
                text: format!(
                    "Attached: {}",
                    attachments
                        .iter()
                        .map(|(p, _)| p.clone())
                        .collect::<Vec<_>>()
                        .join(", ")
                ),
            });
        }
        let snapshot = if snapshot_obj.is_empty() {
            None
        } else {
            Some(Value::Object(snapshot_obj))
        };
        let git = Some(self.git.clone());
        self.spawn_agent(
            prompt_text,
            mode,
            history,
            snapshot,
            git,
            run_id,
            Some(sid),
            None,
        );
    }
    fn spawn_orchestration(
        &mut self,
        kind: OrchestrationKind,
        task: String,
        mode: String,
        run_id: String,
        session_id: Option<String>,
    ) {
        if self.running {
            return;
        }
        let provider = provider_for_model(&self.model);
        let pname = provider.name();
        let configured = match pname.as_str() {
            "anthropic-native" => self.providers["anthropic"]["configured"]
                .as_bool()
                .unwrap_or(false),
            "google-native" => self.providers["google"]["configured"]
                .as_bool()
                .unwrap_or(false),
            _ => self.providers["commandcode"]["configured"]
                .as_bool()
                .unwrap_or(false),
        };
        if !configured {
            let hint = match pname.as_str() {
                "anthropic-native" => "set ANTHROPIC_API_KEY",
                "google-native" => "set GEMINI_API_KEY (or GOOGLE_API_KEY)",
                _ => "set COMMAND_CODE_API_KEY / CMD_API_KEY or run `cmdc login` (writes ~/.commandcode/auth.json)",
            };
            let msg = format!(
                "Provider '{}' is not configured: {}. Use Settings to check status.",
                pname, hint
            );
            self.error = msg.clone();
            self.chat.push(ChatItem {
                kind: ChatKind::Error,
                text: msg.clone(),
            });
            if let Some(sid) = session_id {
                self.session_store.append_message(
                    &sid,
                    "assistant",
                    &format!("[not sent] {}", msg),
                    Default::default(),
                );
                self.session_store.save(&self.root);
            }
            self.running = false;
            return;
        }
        let (tx, rx) = mpsc::channel::<GuiMsg>();
        let (dtx, drx) = mpsc::channel::<Decision>();
        let cancel = Arc::new(AtomicBool::new(false));
        let cancel_thread = cancel.clone();
        let root = self.root.clone();
        let model = self.model.clone();
        let mode_thread = mode.clone();
        let session_thread = session_id.clone();
        let run_thread = run_id.clone();
        let max_turns = self.max_turns;
        let tx_thread = tx.clone();
        let m = model.clone();
        let factory: ProviderFactory = Arc::new(move || provider_for_model(&m));
        let handle = std::thread::spawn(move || {
            let mut approver = GuiApprover {
                tx: tx_thread.clone(),
                rx: drx,
            };
            let mut emit = |ev: AgentEvent| {
                let _ = tx_thread.send(GuiMsg::Event(ev));
            };
            let _ = run_orchestration(
                kind,
                &root,
                &mode_thread,
                &model,
                factory,
                &task,
                session_thread.as_deref(),
                &run_thread,
                cancel_thread,
                max_turns,
                &mut approver,
                &mut emit,
                OrchestrationConfig::default(),
            );
        });
        self.running = true;
        self.cancel = cancel;
        self.agent_rx = Some(rx);
        self.agent_thread = Some(handle);
        self.decision_tx = Some(dtx);
        self.pending_approval = None;
        self.active_run = Some(ActiveRun {
            run_id,
            session_id,
            task_id: None,
            task_run: None,
        });
        self.status = format!("{} orchestration running…", kind.label());
    }
    #[allow(clippy::too_many_arguments)]
    fn spawn_agent(
        &mut self,
        prompt: String,
        mode: String,
        history: Vec<Message>,
        snapshot: Option<Value>,
        git: Option<Value>,
        run_id: String,
        session_id: Option<String>,
        task_run: Option<(String, String)>,
    ) {
        if self.running {
            return;
        }
        let provider = provider_for_model(&self.model);
        let pname = provider.name();
        let configured = match pname.as_str() {
            "anthropic-native" => self.providers["anthropic"]["configured"]
                .as_bool()
                .unwrap_or(false),
            "google-native" => self.providers["google"]["configured"]
                .as_bool()
                .unwrap_or(false),
            _ => self.providers["commandcode"]["configured"]
                .as_bool()
                .unwrap_or(false),
        };
        if !configured {
            let hint = match pname.as_str() {
                "anthropic-native" => "set ANTHROPIC_API_KEY",
                "google-native" => "set GEMINI_API_KEY (or GOOGLE_API_KEY)",
                _ => "set COMMAND_CODE_API_KEY / CMD_API_KEY or run `cmdc login` (writes ~/.commandcode/auth.json)",
            };
            let msg = format!(
                "Provider '{}' is not configured: {}. Use Settings to check status.",
                pname, hint
            );
            self.error = msg.clone();
            self.chat.push(ChatItem {
                kind: ChatKind::Error,
                text: msg.clone(),
            });
            if let Some((run_id, task_id)) = &task_run {
                self.task_store.set_run_status(
                    run_id,
                    "failed",
                    &json!({ "failureReason": msg.clone() }),
                );
                self.task_store.set_task_status(task_id, "failed");
            }
            if let Some(sid) = session_id {
                self.session_store.append_message(
                    &sid,
                    "assistant",
                    &format!("[not sent] {}", msg),
                    Default::default(),
                );
                self.session_store.save(&self.root);
            }
            self.running = false;
            return;
        }
        let (tx, rx) = mpsc::channel::<GuiMsg>();
        let (dtx, drx) = mpsc::channel::<Decision>();
        let cancel = Arc::new(AtomicBool::new(false));
        let cancel_thread = cancel.clone();
        let root = self.root.clone();
        let model = self.model.clone();
        let mode_thread = mode.clone();
        let session_thread = session_id.clone();
        let run_thread = run_id.clone();
        let max_turns = self.max_turns;
        let tx_thread = tx.clone();
        let handle = std::thread::spawn(move || {
            let mut approver = GuiApprover {
                tx: tx_thread.clone(),
                rx: drx,
            };
            let mut emit = |ev: AgentEvent| {
                let _ = tx_thread.send(GuiMsg::Event(ev));
            };
            let _ = run_agent(
                AgentRun {
                    root: &root,
                    mode: &mode_thread,
                    model: &model,
                    provider,
                    session_id: session_thread.as_deref(),
                    run_id: &run_thread,
                    max_turns,
                    cancel: cancel_thread,
                    depth: 0,
                    extra_system: None,
                    allowed_tools: None,
                    allow_subagents: true,
                },
                &prompt,
                &history,
                snapshot,
                git,
                &mut approver,
                &mut emit,
            );
        });
        self.running = true;
        self.cancel = cancel;
        self.agent_rx = Some(rx);
        self.agent_thread = Some(handle);
        self.decision_tx = Some(dtx);
        self.pending_approval = None;
        self.active_run = Some(ActiveRun {
            run_id,
            session_id,
            task_id: task_run.as_ref().map(|(_, t)| t.clone()),
            task_run,
        });
        self.status = format!("Agent running ({})…", mode);
    }

    fn request_cancel(&mut self) {
        self.cancel.store(true, Ordering::Relaxed);
        if let Some(tx) = &self.decision_tx {
            let _ = tx.send(Decision::Denied("cancelled by user".into()));
        }
        self.pending_approval = None;
        self.status = "Stopping the run…".into();
    }

    fn poll_agent(&mut self, ctx: &egui::Context) {
        let mut msgs: Vec<GuiMsg> = Vec::new();
        let mut disconnected = false;
        if let Some(rx) = &self.agent_rx {
            loop {
                match rx.try_recv() {
                    Ok(m) => msgs.push(m),
                    Err(TryRecvError::Empty) => break,
                    Err(TryRecvError::Disconnected) => {
                        disconnected = true;
                        break;
                    }
                }
            }
        }
        if !msgs.is_empty() {
            ctx.request_repaint();
        }
        for m in msgs {
            match m {
                GuiMsg::Approval(req) => {
                    self.refresh_stages();
                    let n = req
                        .stage_id
                        .as_ref()
                        .and_then(|sid| {
                            self.stages
                                .iter()
                                .find(|s| s["id"].as_str() == Some(sid.as_str()))
                        })
                        .and_then(|s| s["hunks"].as_array())
                        .map(|a| a.len())
                        .unwrap_or(0);
                    self.hunk_sel = vec![true; n];
                    self.pending_approval = Some(req);
                    ctx.request_repaint();
                }
                GuiMsg::Event(ev) => self.on_agent_event(ev),
            }
        }
        if disconnected && self.running {
            self.finish_run(None);
        }
    }

    fn on_agent_event(&mut self, ev: AgentEvent) {
        match ev {
            AgentEvent::Delta(text) => {
                if let Some(last) = self.chat.last_mut() {
                    if last.kind == ChatKind::Streaming {
                        last.text.push_str(&text);
                        return;
                    }
                }
                self.chat.push(ChatItem {
                    kind: ChatKind::Streaming,
                    text,
                });
            }
            AgentEvent::TurnStart(turn) => {
                self.status = format!("Agent working — turn {}", turn);
            }
            AgentEvent::ContextBuilt(inspect) => {
                if let Some(active) = &self.active_run {
                    let args = snapshots::RecordArgs {
                        run_id: active.run_id.clone(),
                        task_id: active.task_id.clone(),
                        session_id: active.session_id.clone(),
                        engine: "api".into(),
                        provider: Some(self.provider_name()),
                        model: Some(self.model.clone()),
                        inspect,
                        builder_version: 1,
                        method: "chars/4".into(),
                    };
                    let _ = snapshots::record(&self.root, args);
                }
            }
            AgentEvent::ToolStart { name, summary } => {
                self.chat.push(ChatItem {
                    kind: ChatKind::Tool,
                    text: format!("▶ {} — {}", name, summary),
                });
            }
            AgentEvent::ToolEnd { name, ok, preview } => {
                let first = preview.lines().next().unwrap_or("");
                self.chat.push(ChatItem {
                    kind: if ok { ChatKind::Tool } else { ChatKind::Error },
                    text: format!(
                        "{} {} — {}",
                        if ok { "✓" } else { "✗" },
                        name,
                        cap_str(first, 160)
                    ),
                });
                self.refresh_stages();
                self.refresh_git();
            }
            AgentEvent::EditApplied { path } => {
                self.chat.push(ChatItem {
                    kind: ChatKind::Info,
                    text: format!("Applied edit: {}", path),
                });
                if let Some(i) = self
                    .tabs
                    .iter()
                    .position(|t| t.path == path && t.content == t.original)
                {
                    self.reload_tab(i);
                }
                self.refresh_tree();
                self.refresh_git();
                self.refresh_stages();
                self.refresh_checkpoints();
            }
            AgentEvent::EditRejected { path } => {
                self.chat.push(ChatItem {
                    kind: ChatKind::Info,
                    text: format!("Rejected edit: {}", path),
                });
                self.refresh_stages();
            }
            AgentEvent::Done {
                text,
                turns,
                usage,
                changed_files,
                turn_limit_reached,
            } => {
                // replace streaming bubble with the final assistant text
                if let Some(last) = self.chat.last_mut() {
                    if last.kind == ChatKind::Streaming {
                        if text.is_empty() {
                            self.chat.pop();
                        } else {
                            last.kind = ChatKind::Assistant;
                            last.text = text.clone();
                        }
                    } else if !text.is_empty() {
                        self.chat.push(ChatItem {
                            kind: ChatKind::Assistant,
                            text: text.clone(),
                        });
                    }
                } else if !text.is_empty() {
                    self.chat.push(ChatItem {
                        kind: ChatKind::Assistant,
                        text: text.clone(),
                    });
                }
                let summary = if turn_limit_reached {
                    format!("Stopped at turn limit ({} turns).", turns)
                } else {
                    format!("Done in {} turn(s).", turns)
                };
                self.status = format!(
                    "{} Changed files: {}.",
                    summary,
                    if changed_files.is_empty() {
                        "none".into()
                    } else {
                        changed_files.join(", ")
                    }
                );
                self.last_usage = Some(usage.clone());
                if let Some(active) = &self.active_run {
                    let total = usage
                        .get("total_tokens")
                        .and_then(|v| v.as_f64())
                        .unwrap_or(0.0);
                    if let Some(sid) = &active.session_id {
                        let mut extra = serde_json::Map::new();
                        extra.insert("usage".into(), usage.clone());
                        if !changed_files.is_empty() {
                            extra.insert("changedFiles".into(), json!(changed_files));
                        }
                        self.session_store
                            .append_message(sid, "assistant", &text, extra);
                        self.session_store.append_timeline(sid, vec![json!({ "type": "assistant", "ts": now_ms(), "turns": turns, "usage": usage, "changedFiles": changed_files })]);
                        self.session_store.save(&self.root);
                    }
                    if let Some((run_id, task_id)) = &active.task_run.clone() {
                        self.task_store.set_run_status(run_id, "done", &json!({ "usage": { "totalTokens": total }, "sessionId": active.session_id }));
                        self.task_store.set_task_status(task_id, "done");
                        self.refresh_audit();
                    }
                }
                if !text.trim().is_empty() {
                    let title_src = self
                        .chat
                        .iter()
                        .rev()
                        .find(|c| c.kind == ChatKind::User)
                        .map(|c| c.text.clone())
                        .unwrap_or_else(|| "Run".into());
                    let title = format!(
                        "Run summary: {}",
                        cap_str(title_src.lines().next().unwrap_or("Run"), 80)
                    );
                    let (run_id, session_id, task_id) = match &self.active_run {
                        Some(a) => (
                            Some(a.run_id.clone()),
                            a.session_id.clone(),
                            a.task_id.clone(),
                        ),
                        None => (None, None, None),
                    };
                    let _ = artifacts::create(
                        &self.root,
                        "walkthrough",
                        &title,
                        &text,
                        run_id.as_deref(),
                        task_id.as_deref(),
                        session_id.as_deref(),
                        "auto-summary",
                    );
                }
                self.refresh_artifacts();
                self.refresh_sessions();
                self.finish_run(Some(true));
            }
            AgentEvent::Error { message } => {
                self.chat.push(ChatItem {
                    kind: ChatKind::Error,
                    text: format!("Error: {}", message),
                });
                self.error = message.clone();
                self.status = "Run failed.".into();
                if let Some(active) = &self.active_run {
                    if let Some((run_id, task_id)) = &active.task_run.clone() {
                        self.task_store.set_run_status(
                            run_id,
                            "failed",
                            &json!({ "failureReason": message.clone() }),
                        );
                        self.task_store.set_task_status(task_id, "failed");
                        audit::append(
                            &self.root,
                            "run.failed",
                            "agent",
                            &message,
                            Some(&json!({ "runId": run_id, "taskId": task_id })),
                        );
                        self.refresh_audit();
                    }
                }
                self.finish_run(None);
            }
            AgentEvent::Aborted => {
                self.chat.push(ChatItem {
                    kind: ChatKind::Info,
                    text: "Stopped by user.".into(),
                });
                self.status = "Stopped.".into();
                if let Some(active) = &self.active_run {
                    if let Some((run_id, task_id)) = &active.task_run.clone() {
                        self.task_store
                            .set_run_status(run_id, "cancelled", &json!({}));
                        self.task_store.set_task_status(task_id, "cancelled");
                        self.refresh_audit();
                    }
                }
                self.finish_run(None);
            }
        }
    }

    fn finish_run(&mut self, _ok: Option<bool>) {
        self.running = false;
        self.agent_rx = None;
        if let Some(h) = self.agent_thread.take() {
            let _ = h.join();
        }
        self.decision_tx = None;
        self.pending_approval = None;
        let was_task = self
            .active_run
            .as_ref()
            .map(|a| a.task_run.is_some())
            .unwrap_or(false);
        self.active_run = None;
        self.refresh_stages();
        self.refresh_git();
        self.refresh_checkpoints();
        let paused = if let Some(last) = self.chat.last() {
            last.kind == ChatKind::Error && last.text.contains("provider")
        } else {
            false
        };
        if was_task && !paused && self.mode != "plan" {
            self.pump_queue();
        }
    }

    fn pump_queue(&mut self) {
        if self.running {
            return;
        }
        scheduler::block_failed_dependents(&mut self.task_store);
        let (threshold, confirmed) = self.task_store.get_budget();
        if threshold > 0 && !confirmed && self.usage_total() >= threshold as f64 {
            self.status =
                "Paused: usage budget reached — confirm the budget in the Cockpit to continue."
                    .into();
            return;
        }
        let tasks = self.task_store.list_tasks();
        let next = scheduler::plan_next(&tasks, 0, 1);
        if next["action"].as_str() != Some("dispatch") {
            return;
        }
        let task = next["task"].clone();
        let tid = task["id"].as_str().unwrap_or("").to_string();
        let goal = task["goal"].as_str().unwrap_or("").to_string();
        let criteria: Vec<String> = task
            .get("acceptanceCriteria")
            .and_then(|c| c.as_array())
            .map(|a| {
                a.iter()
                    .filter_map(|x| x.as_str().map(|s| s.to_string()))
                    .collect()
            })
            .unwrap_or_default();
        let mut run = self
            .task_store
            .runs_for_task(&tid)
            .into_iter()
            .rev()
            .find(|r| r.get("status").and_then(|s| s.as_str()) == Some("queued"));
        if run.is_none() {
            match scheduler::queue_task(
                &mut self.task_store,
                &tid,
                None,
                "api",
                &self.mode,
                Some(&self.model),
                &self.mode,
            ) {
                Ok((r, _)) => run = Some(r),
                Err(e) => {
                    self.error = e;
                    return;
                }
            }
        }
        let run = run.expect("queued run");
        let run_id = run["id"].as_str().unwrap_or("").to_string();
        let run_mode = match run.get("mode").and_then(|m| m.as_str()).unwrap_or("agent") {
            "plan" => "plan".to_string(),
            "yolo" => "yolo".to_string(),
            _ => "agent".to_string(),
        };
        self.task_store
            .set_run_status(&run_id, "running", &json!({}));
        self.task_store.set_task_status(&tid, "running");
        let title = format!("Cockpit: {}", cap_str(&goal, 60));
        let sid = {
            let s = self.session_store.new_session(
                &self.root,
                &title,
                &run_mode,
                Some(&self.model),
                None,
                None,
                None,
            );
            s.id.clone()
        };
        let mut prompt = goal.clone();
        if !criteria.is_empty() {
            prompt.push_str("\n\nAcceptance criteria:\n");
            for c in &criteria {
                prompt.push_str("- ");
                prompt.push_str(c);
                prompt.push('\n');
            }
        }
        self.session_store
            .append_message(&sid, "user", &prompt, Default::default());
        self.session_store.save(&self.root);
        self.refresh_sessions();
        audit::append(
            &self.root,
            "run.started",
            "scheduler",
            &format!("Task {} started", cap_str(&goal, 120)),
            Some(&json!({ "runId": run_id, "taskId": tid })),
        );
        self.refresh_audit();
        let git = Some(self.git.clone());
        self.spawn_agent(
            prompt,
            run_mode,
            vec![],
            None,
            git,
            run_id,
            Some(sid),
            Some((run["id"].as_str().unwrap_or("").to_string(), tid)),
        );
    }

    fn queue_task_ui(&mut self, task_id: &str) {
        match scheduler::queue_task(
            &mut self.task_store,
            task_id,
            None,
            "api",
            &self.mode,
            Some(&self.model),
            &self.mode,
        ) {
            Ok((_run, created)) => {
                self.status = if created {
                    format!("Queued {}", task_id)
                } else {
                    format!("{} already has an active attempt", task_id)
                };
                audit::append(
                    &self.root,
                    "task.queued",
                    "user",
                    &format!("Task {} queued", task_id),
                    None,
                );
                self.refresh_audit();
            }
            Err(e) => self.error = e,
        }
    }

    fn poll_side_channels(&mut self) {
        let mut got = Vec::new();
        if let Some(rx) = &self.term_rx {
            while let Ok(line) = rx.try_recv() {
                got.push(line);
            }
        }
        for line in got {
            self.append_term(&line);
        }
        let mut models_result = None;
        if let Some(rx) = &self.models_rx {
            match rx.try_recv() {
                Ok(r) => models_result = Some(r),
                Err(TryRecvError::Disconnected) => {
                    self.models_rx = None;
                }
                Err(TryRecvError::Empty) => {}
            }
        }
        if let Some(r) = models_result {
            self.models_rx = None;
            match r {
                Ok(list) => {
                    let mut ids: Vec<String> = list
                        .iter()
                        .filter_map(|m| m["id"].as_str().map(|s| s.to_string()))
                        .collect();
                    if ids.is_empty() {
                        self.status =
                            "Provider returned no models; keeping the built-in list.".into();
                    } else {
                        if !ids.iter().any(|m| m == &self.model) {
                            ids.insert(0, self.model.clone());
                        }
                        self.models = ids;
                        self.status = format!("Loaded {} models.", self.models.len());
                    }
                }
                Err(e) => self.error = format!("Could not load models: {}", e),
            }
        }
    }

    fn append_term(&mut self, text: &str) {
        self.term_output.push_str(text);
        if self.term_output.len() > 400_000 {
            let cut = self.term_output.len() - 300_000;
            let cut = self.term_output.ceil_char_boundary(cut);
            self.term_output = self.term_output[cut..].to_string();
        }
    }

    fn run_terminal(&mut self) {
        let cmd = self.term_input.trim().to_string();
        if cmd.is_empty() {
            return;
        }
        self.term_input.clear();
        self.append_term(&format!("PS> {}\n", cmd));
        let (tx, rx) = mpsc::channel::<String>();
        self.term_rx = Some(rx);
        let root = self.root.clone();
        std::thread::spawn(move || {
            let r = workspace::run_shell(&root, &cmd, 120_000);
            let code = r["code"].as_i64().unwrap_or(-1);
            let stdout = r["stdout"].as_str().unwrap_or("");
            let stderr = r["stderr"].as_str().unwrap_or("");
            let mut out = String::new();
            if !stdout.is_empty() {
                out.push_str(stdout);
                if !out.ends_with('\n') {
                    out.push('\n');
                }
            }
            if !stderr.is_empty() {
                out.push_str(stderr);
                if !out.ends_with('\n') {
                    out.push('\n');
                }
            }
            out.push_str(&format!("[exit {}]\n", code));
            let _ = tx.send(out);
        });
    }

    fn draw_tree(ui: &mut egui::Ui, nodes: &[Value], app: &mut App) {
        for node in nodes {
            let name = node.get("name").and_then(|n| n.as_str()).unwrap_or("");
            let path = node.get("path").and_then(|p| p.as_str()).unwrap_or("");
            let is_dir = node.get("type").and_then(|t| t.as_str()) == Some("dir");
            if is_dir {
                let children = node
                    .get("children")
                    .and_then(|c| c.as_array())
                    .cloned()
                    .unwrap_or_default();
                egui::CollapsingHeader::new(name)
                    .id_salt(format!("tree-{}", path))
                    .default_open(false)
                    .show(ui, |ui| {
                        App::draw_tree(ui, &children, app);
                    });
            } else if ui.selectable_label(false, name).clicked() {
                app.open_file(path);
            }
        }
    }

    fn draw_diff(ui: &mut egui::Ui, before: &str, after: &str) {
        let hunks = staging::diff_lines(before, after);
        let mut shown = 0usize;
        egui::ScrollArea::horizontal().id_salt("diff-scroll").max_height(220.0).show(ui, |ui| {
            for h in &hunks {
                ui.monospace(RichText::new(format!("@@ -{} +{} @@", h.old_start, h.new_start)).color(theme::dim()));
                for l in &h.lines {
                    if shown >= 300 {
                        ui.monospace(RichText::new("… diff truncated in the preview (apply/reject still uses the full stage)").color(theme::dim()));
                        return;
                    }
                    shown += 1;
                    let color = match l.t {
                        '+' => theme::ok(),
                        '-' => theme::err(),
                        _ => theme::dim(),
                    };
                    ui.monospace(RichText::new(format!("{}{}", l.t, l.text)).color(color));
                }
            }
        });
    }

    /* ---------------- UI: top bars ---------------- */

    fn top_bar(&mut self, ui: &mut egui::Ui) {
        egui::Panel::top("topbar").show(ui, |ui| {
            ui.add_space(4.0);
            ui.horizontal(|ui| {
                ui.label(
                    RichText::new("Command Code")
                        .strong()
                        .size(16.0)
                        .color(theme::accent()),
                );
                ui.separator();
                let ws = workspace::project_name(&self.root);
                let mut picked: Option<String> = None;
                if ui
                    .button(format!("{}  (open folder…)", ws))
                    .on_hover_text(&self.root)
                    .clicked()
                {
                    if let Some(dir) = rfd::FileDialog::new()
                        .set_directory(&self.root)
                        .pick_folder()
                    {
                        picked = Some(dir.display().to_string());
                    }
                }
                if let Some(dir) = picked {
                    self.open_workspace(&dir);
                }
                ui.label(RichText::new(self.active_status()).color(theme::dim()));
                ui.separator();
                for m in ["plan", "agent", "yolo"] {
                    let label = match m {
                        "plan" => "Plan",
                        "agent" => "Agent",
                        _ => "YOLO",
                    };
                    if ui
                        .selectable_label(self.mode == m, label)
                        .on_hover_text(match m {
                            "plan" => "Read-only: no edits, no shell.",
                            "agent" => "Edits and shell need your approval.",
                            _ => "Auto-approve edits and shell (higher risk).",
                        })
                        .clicked()
                    {
                        self.change_mode(m);
                    }
                }
                ui.separator();
                let mut model = self.model.clone();
                egui::ComboBox::from_id_salt("model_combo")
                    .width(230.0)
                    .selected_text(model.clone())
                    .show_ui(ui, |ui| {
                        for m in self.models.clone() {
                            ui.selectable_value(&mut model, m.clone(), m);
                        }
                        ui.separator();
                        ui.label(RichText::new("or type a custom model id:").weak());
                        ui.text_edit_singleline(&mut model);
                    });
                if model != self.model {
                    self.model = model;
                    self.save_settings();
                }
                let mut theme_pick = self.theme_id.clone();
                egui::ComboBox::from_id_salt("theme_combo")
                    .width(150.0)
                    .selected_text(theme::find(&self.theme_id).name)
                    .show_ui(ui, |ui| {
                        for t in theme::all() {
                            ui.selectable_value(&mut theme_pick, t.id.to_string(), t.name);
                        }
                    });
                if theme_pick != self.theme_id {
                    self.pending_theme = Some(theme_pick);
                }
                ui.separator();
                ui.label(
                    RichText::new(format!("provider: {}", self.provider_name()))
                        .color(theme::dim()),
                );
                ui.separator();
                if ui.button("New chat").clicked() {
                    self.new_chat();
                }
                if ui
                    .selectable_label(self.show_terminal, "Terminal")
                    .clicked()
                {
                    self.show_terminal = !self.show_terminal;
                }
                if self.running {
                    ui.separator();
                    ui.spinner();
                    if ui
                        .button(RichText::new("Stop").color(theme::err()))
                        .clicked()
                    {
                        self.request_cancel();
                    }
                }
            });
            ui.add_space(4.0);
        });
    }

    fn command_strip(&mut self, ui: &mut egui::Ui) {
        egui::Panel::top("command-strip").show(ui, |ui| {
            ui.add_space(3.0);
            ui.horizontal_wrapped(|ui| {
                ui.label(
                    RichText::new(format!("ws: {}", self.root))
                        .color(theme::dim())
                        .size(11.0),
                );
                // git summary
                if self
                    .git
                    .get("unavailable")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false)
                {
                    ui.label(
                        RichText::new("git: unavailable")
                            .color(theme::warn())
                            .size(11.0),
                    );
                } else if self
                    .git
                    .get("repo")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false)
                {
                    let n = self
                        .git
                        .get("files")
                        .and_then(|f| f.as_array())
                        .map(|a| a.len())
                        .unwrap_or(0);
                    ui.label(
                        RichText::new(format!(
                            "git: {} ({} changed)",
                            self.git
                                .get("branch")
                                .and_then(|b| b.as_str())
                                .unwrap_or("?"),
                            n
                        ))
                        .color(theme::dim())
                        .size(11.0),
                    );
                } else {
                    ui.label(
                        RichText::new("git: not a repository")
                            .color(theme::dim())
                            .size(11.0),
                    );
                }
                ui.separator();
                if let Some(active) = &self.active_run {
                    ui.label(
                        RichText::new(format!("run: {}", active.run_id))
                            .color(theme::accent())
                            .size(11.0),
                    );
                } else if self.pending_approval.is_some() {
                    ui.label(
                        RichText::new("approval waiting")
                            .color(theme::warn())
                            .size(11.0),
                    );
                }
                // task counts
                let tasks = self.task_store.list_tasks();
                let mut ready = 0;
                let mut running_t = 0;
                let mut blocked = 0;
                let mut done = 0;
                let mut failed = 0;
                for t in &tasks {
                    match t.get("status").and_then(|s| s.as_str()) {
                        Some("ready") | Some("draft") | Some("queued") => ready += 1,
                        Some("running") => running_t += 1,
                        Some("blocked") => blocked += 1,
                        Some("done") => done += 1,
                        Some("failed") => failed += 1,
                        _ => {}
                    }
                }
                ui.label(
                    RichText::new(format!(
                        "tasks: {} ready · {} running · {} blocked · {} done · {} failed",
                        ready, running_t, blocked, done, failed
                    ))
                    .color(theme::dim())
                    .size(11.0),
                );
                ui.separator();
                let total = self.usage_total();
                let (threshold, confirmed) = self.task_store.get_budget();
                let usage_txt = format!(
                    "usage: {:.0} tokens / {}",
                    total,
                    if threshold > 0 {
                        threshold.to_string()
                    } else {
                        "no budget".into()
                    }
                );
                let over = threshold > 0 && total >= threshold as f64;
                let color = if over && !confirmed {
                    theme::err()
                } else {
                    theme::dim()
                };
                ui.label(RichText::new(usage_txt).color(color).size(11.0));
                if over
                    && !confirmed
                    && ui
                        .button(RichText::new("Confirm budget").size(11.0))
                        .clicked()
                {
                    self.task_store.confirm_budget();
                    audit::append(
                        &self.root,
                        "budget.confirmed",
                        "user",
                        "Usage budget confirmed",
                        None,
                    );
                    self.refresh_audit();
                }
                if let Some(u) = &self.last_usage {
                    ui.label(
                        RichText::new(format!(
                            "last run: {} tokens",
                            u.get("total_tokens")
                                .and_then(|v| v.as_f64())
                                .unwrap_or(0.0)
                        ))
                        .color(theme::dim())
                        .size(11.0),
                    );
                }
                if !self.error.is_empty() {
                    ui.separator();
                    ui.label(
                        RichText::new(cap_str(&self.error, 140))
                            .color(theme::err())
                            .size(11.0),
                    );
                    if ui.button(RichText::new("dismiss").size(11.0)).clicked() {
                        self.error.clear();
                    }
                }
            });
            ui.add_space(3.0);
        });
    }

    fn rail(&mut self, ui: &mut egui::Ui) {
        egui::Panel::left("rail")
            .resizable(false)
            .exact_size(104.0)
            .show(ui, |ui| {
                ui.add_space(8.0);
                ui.vertical_centered(|ui| {
                    for v in View::ALL {
                        let r = ui.add_sized(
                            [92.0, 28.0],
                            egui::Button::new(v.label()).selected(self.view == v),
                        );
                        if r.clicked() {
                            self.view = v;
                            if v == View::Memory {
                                self.refresh_memory();
                            }
                            if v == View::Explorer {
                                self.refresh_tree();
                            }
                            if v == View::Git {
                                self.refresh_git();
                            }
                            if v == View::Cockpit {
                                self.refresh_audit();
                            }
                            if v == View::Artifacts {
                                self.refresh_artifacts();
                                self.viewing_artifact = None;
                            }
                            if v == View::Sessions {
                                self.refresh_sessions();
                            }
                        }
                        ui.add_space(2.0);
                    }
                });
                ui.add_space(10.0);
                ui.separator();
                ui.add_space(6.0);
                ui.vertical_centered(|ui| {
                    ui.label(RichText::new("mode").size(10.0).color(theme::dim()));
                    ui.label(
                        RichText::new(self.mode.to_uppercase())
                            .size(13.0)
                            .strong()
                            .color(if self.mode == "yolo" {
                                theme::warn()
                            } else {
                                theme::accent()
                            }),
                    );
                    ui.add_space(8.0);
                    if self.pending_approval.is_some() {
                        ui.label(
                            RichText::new("approval\nneeded")
                                .size(11.0)
                                .color(theme::warn()),
                        );
                    }
                });
            });
    }

    fn sidebar(&mut self, ui: &mut egui::Ui) {
        if self.view == View::Cockpit || self.view == View::Artifacts {
            return;
        }
        egui::Panel::left("sidebar")
            .resizable(true)
            .default_size(280.0)
            .show(ui, |ui| {
                ui.add_space(6.0);
                match self.view {
                    View::Explorer => self.explorer_ui(ui),
                    View::Search => self.search_ui(ui),
                    View::Git => self.git_ui(ui),
                    View::Sessions => self.sessions_ui(ui),
                    View::Memory => self.memory_ui(ui),
                    View::Settings => self.settings_ui(ui),
                    View::Cockpit => {}
                    View::Artifacts => {}
                }
            });
    }

    fn explorer_ui(&mut self, ui: &mut egui::Ui) {
        ui.horizontal(|ui| {
            ui.heading("Explorer");
            if ui.button("⟳").on_hover_text("Refresh tree").clicked() {
                self.refresh_tree();
            }
        });
        ui.label(RichText::new(&self.root).size(11.0).color(theme::dim()));
        ui.separator();
        let tree = self
            .tree
            .get("tree")
            .and_then(|t| t.as_array())
            .cloned()
            .unwrap_or_default();
        egui::ScrollArea::vertical()
            .auto_shrink([false, false])
            .show(ui, |ui| {
                if tree.is_empty() {
                    ui.label(RichText::new("No files in this workspace.").color(theme::dim()));
                } else {
                    App::draw_tree(ui, &tree, self);
                }
                if self
                    .tree
                    .get("truncated")
                    .and_then(|t| t.as_bool())
                    .unwrap_or(false)
                {
                    ui.label(
                        RichText::new("Tree truncated (bounded to 4000 nodes).")
                            .color(theme::warn())
                            .size(11.0),
                    );
                }
            });
    }

    fn search_ui(&mut self, ui: &mut egui::Ui) {
        ui.heading("Search");
        ui.horizontal(|ui| {
            ui.selectable_value(&mut self.search_content, false, "Files");
            ui.selectable_value(&mut self.search_content, true, "Content");
        });
        let mut run = false;
        let resp = ui.add(
            egui::TextEdit::singleline(&mut self.search_query).hint_text(if self.search_content {
                "grep literal text…"
            } else {
                "file name contains…"
            }),
        );
        if resp.changed() {
            run = true;
        }
        if ui.button("Search").clicked() {
            run = true;
        }
        if run && !self.search_query.trim().is_empty() {
            if self.search_content {
                self.search_results =
                    workspace::grep_files(&self.root, self.search_query.trim(), None, 100);
                self.search_files.clear();
            } else {
                self.search_files =
                    workspace::search_files(&self.root, self.search_query.trim(), 100);
                self.search_results.clear();
            }
        }
        ui.separator();
        egui::ScrollArea::vertical()
            .auto_shrink([false, false])
            .show(ui, |ui| {
                if self.search_content {
                    for m in self.search_results.clone() {
                        let path = m["path"].as_str().unwrap_or("").to_string();
                        let line = m["line"].as_i64().unwrap_or(0);
                        let text = m["text"].as_str().unwrap_or("");
                        if ui
                            .selectable_label(
                                false,
                                format!("{}:{}  {}", path, line, cap_str(text, 80)),
                            )
                            .clicked()
                        {
                            self.open_file(&path);
                        }
                    }
                    if self.search_results.is_empty() {
                        ui.label(
                            RichText::new("No content matches (bounded scan).").color(theme::dim()),
                        );
                    }
                } else {
                    for f in self.search_files.clone() {
                        if ui.selectable_label(false, &f).clicked() {
                            self.open_file(&f);
                        }
                    }
                    if self.search_files.is_empty() {
                        ui.label(
                            RichText::new("No file matches (bounded scan).").color(theme::dim()),
                        );
                    }
                }
            });
    }

    fn git_ui(&mut self, ui: &mut egui::Ui) {
        ui.horizontal(|ui| {
            ui.heading("Git");
            if ui.button("⟳").clicked() {
                self.refresh_git();
            }
        });
        if self
            .git
            .get("unavailable")
            .and_then(|v| v.as_bool())
            .unwrap_or(false)
        {
            ui.label(
                RichText::new(
                    self.git
                        .get("error")
                        .and_then(|e| e.as_str())
                        .unwrap_or("git unavailable"),
                )
                .color(theme::warn()),
            );
            ui.label(
                RichText::new(
                    "The workspace is not assumed clean or dirty while git is unavailable.",
                )
                .size(11.0)
                .color(theme::dim()),
            );
            return;
        }
        if !self
            .git
            .get("repo")
            .and_then(|v| v.as_bool())
            .unwrap_or(false)
        {
            ui.label(RichText::new("Not a git repository.").color(theme::dim()));
            return;
        }
        ui.label(format!(
            "Branch: {}",
            self.git
                .get("branch")
                .and_then(|b| b.as_str())
                .unwrap_or("?")
        ));
        ui.separator();
        egui::ScrollArea::vertical()
            .auto_shrink([false, false])
            .show(ui, |ui| {
                let files = self
                    .git
                    .get("files")
                    .and_then(|f| f.as_array())
                    .cloned()
                    .unwrap_or_default();
                if files.is_empty() {
                    ui.label(RichText::new("Working tree clean.").color(theme::ok()));
                }
                for f in files {
                    let code = f["code"].as_str().unwrap_or("").to_string();
                    let path = f["path"].as_str().unwrap_or("").to_string();
                    ui.horizontal(|ui| {
                        ui.label(
                            RichText::new(format!("{:>2}", code))
                                .monospace()
                                .color(theme::warn()),
                        );
                        if ui.selectable_label(false, &path).clicked() {
                            self.open_file(&path);
                        }
                    });
                }
                ui.add_space(8.0);
                if ui.button("Show workspace diff").clicked() {
                    let d = workspace::git_diff(&self.root, None);
                    self.git_diff_text = d
                        .get("diff")
                        .and_then(|s| s.as_str())
                        .unwrap_or("")
                        .to_string();
                    if !d
                        .get("available")
                        .and_then(|a| a.as_bool())
                        .unwrap_or(false)
                    {
                        self.git_diff_text = format!(
                            "git diff unavailable: {}",
                            d.get("error")
                                .and_then(|e| e.as_str())
                                .unwrap_or("unknown error")
                        );
                    }
                }
                if !self.git_diff_text.is_empty() {
                    ui.separator();
                    egui::ScrollArea::horizontal()
                        .id_salt("git-diff-h")
                        .show(ui, |ui| {
                            for line in self.git_diff_text.lines().take(600) {
                                let color = if line.starts_with('+') && !line.starts_with("+++") {
                                    theme::ok()
                                } else if line.starts_with('-') && !line.starts_with("---") {
                                    theme::err()
                                } else if line.starts_with("@@") {
                                    theme::accent()
                                } else {
                                    theme::dim()
                                };
                                ui.monospace(RichText::new(line).color(color));
                            }
                        });
                }
                ui.separator();
                let commits = self
                    .git
                    .get("commits")
                    .and_then(|c| c.as_array())
                    .cloned()
                    .unwrap_or_default();
                if !commits.is_empty() {
                    ui.label(
                        RichText::new("Recent commits")
                            .size(11.0)
                            .color(theme::dim()),
                    );
                    for c in commits {
                        ui.label(
                            RichText::new(format!(
                                "{}  {}",
                                c["hash"].as_str().unwrap_or(""),
                                cap_str(c["subject"].as_str().unwrap_or(""), 60)
                            ))
                            .size(11.0)
                            .color(theme::dim()),
                        );
                    }
                }
            });
    }

    fn sessions_ui(&mut self, ui: &mut egui::Ui) {
        ui.horizontal(|ui| {
            ui.heading("Agents");
            if ui.button("+ New").clicked() {
                self.new_chat();
            }
            if ui.button("⟳").on_hover_text("Refresh").clicked() {
                self.refresh_sessions();
            }
        });
        ui.label(
            RichText::new("Conversations are agent sessions. Fork branches a conversation; the active run is marked. Ctrl+K searches conversations, files and commands.")
                .size(10.0)
                .color(theme::dim()),
        );
        ui.separator();
        let now = now_ms();
        let active_sid = self.active_run.as_ref().and_then(|a| a.session_id.clone());
        let mut action: Option<(String, String)> = None;
        egui::ScrollArea::vertical()
            .auto_shrink([false, false])
            .show(ui, |ui| {
                if self.sessions.is_empty() {
                    ui.label(
                        RichText::new("No sessions yet — send a message to create one.")
                            .color(theme::dim()),
                    );
                }
                for s in self.sessions.clone() {
                    let id = s["id"].as_str().unwrap_or("").to_string();
                    let title = s["title"].as_str().unwrap_or("Untitled").to_string();
                    let mode = s["mode"].as_str().unwrap_or("").to_string();
                    let model = s["model"].as_str().unwrap_or("").to_string();
                    let msgs = s["msgCount"].as_u64().unwrap_or(0);
                    let pinned = s["pinned"].as_bool().unwrap_or(false);
                    let has_summary = s["hasSummary"].as_bool().unwrap_or(false);
                    let parent = s["parentId"].as_str().unwrap_or("");
                    let updated = s["updatedAt"].as_i64().unwrap_or(0);
                    let age = {
                        let mins = ((now - updated) / 60_000).max(0);
                        if mins < 60 {
                            format!("{}m ago", mins)
                        } else if mins < 1440 {
                            format!("{}h ago", mins / 60)
                        } else {
                            format!("{}d ago", mins / 1440)
                        }
                    };
                    let selected = self.current_session.as_deref() == Some(id.as_str());
                    let running = active_sid.as_deref() == Some(id.as_str());
                    ui.group(|ui| {
                        ui.horizontal_wrapped(|ui| {
                            if running {
                                ui.label(
                                    RichText::new("● running")
                                        .size(11.0)
                                        .color(theme::ok())
                                        .strong(),
                                );
                            }
                            if pinned {
                                ui.label(RichText::new("★").color(theme::warn()));
                            }
                            ui.label(RichText::new(cap_str(&title, 60)).strong().color(
                                if selected {
                                    theme::accent()
                                } else {
                                    theme::text()
                                },
                            ));
                        });
                        ui.label(
                            RichText::new(format!(
                                "{} · {} · {} msg{} · {}{}{}",
                                mode,
                                if model.is_empty() {
                                    "default model"
                                } else {
                                    model.as_str()
                                },
                                msgs,
                                if msgs == 1 { "" } else { "s" },
                                age,
                                if has_summary { " · compacted" } else { "" },
                                if parent.is_empty() {
                                    String::new()
                                } else {
                                    format!(" · fork of {}", cap_str(parent, 14))
                                },
                            ))
                            .size(10.0)
                            .color(theme::dim()),
                        );
                        ui.horizontal(|ui| {
                            if ui.button("Open").clicked() {
                                action = Some(("load".into(), id.clone()));
                            }
                            if ui
                                .button("Fork")
                                .on_hover_text("Branch this conversation into a new session")
                                .clicked()
                            {
                                action = Some(("fork".into(), id.clone()));
                            }
                            if ui.button(if pinned { "Unpin" } else { "Pin" }).clicked() {
                                action = Some(("pin".into(), id.clone()));
                            }
                            if ui.button("Delete").clicked() {
                                action = Some(("delete".into(), id.clone()));
                            }
                        });
                    });
                }
            });
        if let Some((kind, id)) = action {
            match kind.as_str() {
                "load" => self.load_session(&id),
                "fork" => {
                    if let Some(f) = self.session_store.fork(&self.root, &id) {
                        self.refresh_sessions();
                        self.status = format!("Forked conversation → {}", f.title);
                        self.load_session(&f.id);
                    }
                }
                "pin" => {
                    let cur = self
                        .sessions
                        .iter()
                        .find(|s| s["id"].as_str() == Some(id.as_str()))
                        .and_then(|s| s["pinned"].as_bool())
                        .unwrap_or(false);
                    self.session_store.set_pinned(&id, !cur);
                    self.session_store.save(&self.root);
                    self.refresh_sessions();
                }
                "delete" => {
                    self.session_store.remove(&id);
                    self.session_store.save(&self.root);
                    if self.current_session.as_deref() == Some(id.as_str()) {
                        self.current_session = None;
                        self.chat.clear();
                    }
                    self.refresh_sessions();
                    self.status = "Session deleted.".into();
                }
                _ => {}
            }
        }
    }
    fn memory_ui(&mut self, ui: &mut egui::Ui) {
        ui.horizontal(|ui| {
            ui.heading("Memory");
            if ui.button("⟳").clicked() {
                self.refresh_memory();
            }
        });
        ui.label(
            RichText::new(
                "Approved records only. Candidates and raw previews are not sent to the model.",
            )
            .size(11.0)
            .color(theme::dim()),
        );
        ui.separator();
        // add memory
        ui.horizontal(|ui| {
            ui.add(
                egui::TextEdit::singleline(&mut self.new_memory_text)
                    .hint_text("Add a memory…")
                    .desired_width(170.0),
            );
            egui::ComboBox::from_id_salt("new-mem-type")
                .selected_text(self.new_memory_type.clone())
                .width(90.0)
                .show_ui(ui, |ui| {
                    for t in memory::TYPES {
                        ui.selectable_value(&mut self.new_memory_type, t.to_string(), t);
                    }
                });
            if ui.button("Add").clicked() {
                let text = self.new_memory_text.trim().to_string();
                if !text.is_empty() {
                    match memory::create_item(
                        &text,
                        "project",
                        &self.root,
                        &json!({ "type": self.new_memory_type, "source": "manual" }),
                    ) {
                        Ok(_) => {
                            self.new_memory_text.clear();
                            self.status = "Memory record added.".into();
                            self.refresh_memory();
                        }
                        Err(e) => self.error = e,
                    }
                }
            }
        });
        // search
        ui.horizontal(|ui| {
            ui.add(
                egui::TextEdit::singleline(&mut self.memory_query)
                    .hint_text("Search memory (lexical)…")
                    .desired_width(170.0),
            );
            if ui.button("Search").clicked() {
                let docs = memory::memory_docs(&self.root, false);
                let res = memory_index::retrieve(
                    &docs,
                    &self.memory_query,
                    memory_index::RetrieveOpts {
                        limit: 8,
                        budget_chars: 4000,
                        ..Default::default()
                    },
                );
                self.memory_results = res
                    .get("items")
                    .and_then(|i| i.as_array())
                    .cloned()
                    .unwrap_or_default();
            }
        });
        if !self.memory_results.is_empty() {
            ui.separator();
            ui.label(
                RichText::new("Search results")
                    .size(11.0)
                    .color(theme::dim()),
            );
            for m in self.memory_results.clone() {
                ui.label(
                    RichText::new(format!(
                        "· [{}] {}",
                        m["type"].as_str().unwrap_or(""),
                        cap_str(m["text"].as_str().unwrap_or(""), 90)
                    ))
                    .size(11.0),
                );
            }
        }
        ui.separator();
        let mut forget: Option<String> = None;
        let mut fb: Option<(String, &'static str)> = None;
        egui::ScrollArea::vertical()
            .auto_shrink([false, false])
            .max_height(360.0)
            .id_salt("mem-list")
            .show(ui, |ui| {
                if self.memory_items.is_empty() {
                    ui.label(RichText::new("No memory records yet.").color(theme::dim()));
                }
                for m in self.memory_items.clone() {
                    let id = m["id"].as_str().unwrap_or("").to_string();
                    let text = m["text"].as_str().unwrap_or("");
                    let mtype = m["type"].as_str().unwrap_or("fact");
                    let scope = m["scope"].as_str().unwrap_or("project");
                    let up = m["feedback"]["up"].as_i64().unwrap_or(0);
                    let down = m["feedback"]["down"].as_i64().unwrap_or(0);
                    ui.group(|ui| {
                        ui.horizontal_wrapped(|ui| {
                            ui.label(
                                RichText::new(format!("{} · {}", scope, mtype))
                                    .size(11.0)
                                    .color(theme::accent()),
                            );
                            ui.label(RichText::new(id.clone()).size(10.0).color(theme::dim()));
                        });
                        ui.label(text);
                        ui.horizontal(|ui| {
                            if ui.small_button(format!("👍 {}", up)).clicked() {
                                fb = Some((id.clone(), "up"));
                            }
                            if ui.small_button(format!("👎 {}", down)).clicked() {
                                fb = Some((id.clone(), "down"));
                            }
                            if ui.small_button("forget").clicked() {
                                forget = Some(id.clone());
                            }
                        });
                    });
                }
            });
        if let Some(id) = forget {
            if memory::forget_item(&id, &self.root) {
                self.status = "Memory record forgotten.".into();
                self.refresh_memory();
            }
        }
        if let Some((id, dir)) = fb {
            match memory::feedback(&id, dir, &self.root) {
                Ok(_) => self.refresh_memory(),
                Err(e) => self.error = e,
            }
        }
        ui.separator();
        ui.label(
            RichText::new(format!("Pending candidates ({})", self.candidates.len()))
                .color(theme::dim())
                .size(12.0),
        );
        ui.horizontal(|ui| {
            ui.add(
                egui::TextEdit::singleline(&mut self.new_candidate_text)
                    .hint_text("Suggest a candidate…")
                    .desired_width(170.0),
            );
            if ui.button("Suggest").clicked() {
                let text = self.new_candidate_text.trim().to_string();
                if !text.is_empty() {
                    match memory::add_candidate(&text, "project", &self.root, &json!({})) {
                        Ok((_, dup)) => {
                            self.new_candidate_text.clear();
                            self.status = if dup {
                                "Duplicate pending candidate.".into()
                            } else {
                                "Candidate recorded for review.".into()
                            };
                            self.refresh_memory();
                        }
                        Err(e) => self.error = e,
                    }
                }
            }
        });
        let mut decide: Option<(String, &'static str)> = None;
        for cand in self.candidates.clone() {
            let id = cand["id"].as_str().unwrap_or("").to_string();
            ui.group(|ui| {
                ui.label(cand["text"].as_str().unwrap_or(""));
                ui.horizontal(|ui| {
                    if ui.small_button("Admit").clicked() {
                        decide = Some((id.clone(), "admit"));
                    }
                    if ui.small_button("Reject").clicked() {
                        decide = Some((id.clone(), "reject"));
                    }
                });
            });
        }
        if let Some((id, action)) = decide {
            match memory::decide_candidate(&id, action, &self.root, &json!({})) {
                Ok(res) => {
                    if res["ok"].as_bool().unwrap_or(false) {
                        self.status = format!(
                            "Candidate {}.",
                            if action == "admit" {
                                "admitted"
                            } else {
                                "rejected"
                            }
                        );
                        audit::append(
                            &self.root,
                            "memory.candidate",
                            "user",
                            &format!("Memory candidate {}", action),
                            Some(&json!({ "candidateId": id })),
                        );
                        self.refresh_audit();
                    } else {
                        self.error = res["error"]
                            .as_str()
                            .unwrap_or("candidate decision failed")
                            .to_string();
                    }
                    self.refresh_memory();
                }
                Err(e) => self.error = e,
            }
        }
    }

    fn settings_ui(&mut self, ui: &mut egui::Ui) {
        ui.heading("Settings");
        ui.separator();
        ui.label(RichText::new("Provider status").strong());
        if ui.button("Re-check providers").clicked() {
            self.providers = agent_provider_status();
        }
        for key in ["commandcode", "anthropic", "google"] {
            let p = &self.providers[key];
            let label = p["label"].as_str().unwrap_or(key);
            let configured = p["configured"].as_bool().unwrap_or(false);
            ui.horizontal(|ui| {
                ui.label(
                    RichText::new(if configured { "●" } else { "○" }).color(if configured {
                        theme::ok()
                    } else {
                        theme::warn()
                    }),
                );
                ui.label(format!(
                    "{} — {}",
                    label,
                    if configured { "configured" } else { "no key" }
                ));
            });
            ui.label(
                RichText::new(format!(
                    "  destination: {}",
                    p["destination"].as_str().unwrap_or("")
                ))
                .size(10.0)
                .color(theme::dim()),
            );
        }
        ui.label(RichText::new("Keys are read from the environment or ~/.commandcode/auth.json and are never shown or stored by this app.").size(10.0).color(theme::dim()));
        ui.separator();
        ui.label(RichText::new("Model").strong());
        ui.add(egui::TextEdit::singleline(&mut self.model).desired_width(f32::INFINITY));
        if ui.button("Save model").clicked() {
            self.save_settings();
            self.status = "Model saved.".into();
        }
        if self.models_rx.is_some() {
            ui.label(
                RichText::new("Loading models from the provider…")
                    .color(theme::dim())
                    .size(11.0),
            );
        } else if ui.button("Load models from Command Code API").clicked() {
            let (tx, rx) = mpsc::channel();
            self.models_rx = Some(rx);
            std::thread::spawn(move || {
                let _ = tx.send(list_cc_models());
            });
        }
        ui.separator();
        ui.separator();
        ui.label(RichText::new("Theme").strong());
        for t in theme::all() {
            if ui.selectable_label(self.theme_id == t.id, t.name).clicked() {
                self.pending_theme = Some(t.id.to_string());
            }
        }
        ui.separator();
        ui.label(RichText::new("Agent").strong());
        ui.label(RichText::new("Agent").strong());
        let mut turns_text = self.max_turns.to_string();
        ui.horizontal(|ui| {
            ui.label("Max turns:");
            if ui
                .add(egui::TextEdit::singleline(&mut turns_text).desired_width(50.0))
                .changed()
            {
                if let Ok(n) = turns_text.parse::<u32>() {
                    self.max_turns = n.clamp(1, 100);
                }
            }
        });
        ui.label(RichText::new("Plan mode never edits or runs shell. Agent mode asks before edits and shell commands. YOLO applies edits and commands immediately.").size(10.0).color(theme::dim()));
        ui.separator();
        ui.label(RichText::new("Usage budget").strong());
        ui.horizontal(|ui| {
            ui.label("Tokens:");
            ui.add(
                egui::TextEdit::singleline(&mut self.budget_input)
                    .desired_width(100.0)
                    .hint_text("e.g. 200000"),
            );
            if ui.button("Set").clicked() {
                let n: f64 = self.budget_input.trim().parse().unwrap_or(0.0);
                let (th, conf) = self.task_store.set_budget(n);
                self.status = if th <= 0 {
                    "Budget cleared.".into()
                } else {
                    format!(
                        "Budget set to {} tokens (needs confirmation when reached: {}).",
                        th,
                        if conf { "confirmed" } else { "pending" }
                    )
                };
                audit::append(
                    &self.root,
                    "budget.set",
                    "user",
                    &format!("Usage budget set to {} tokens", th),
                    None,
                );
                self.refresh_audit();
            }
            let (th, conf) = self.task_store.get_budget();
            if th > 0 && !conf && ui.button("Confirm now").clicked() {
                self.task_store.confirm_budget();
            }
        });
        ui.separator();
        ui.label(RichText::new("Custom subagents").strong());
        ui.label(
            RichText::new("Discovered from .agents/agents/<name>.md in the workspace and ~/.gemini/config/agents/. The agent delegates with invoke_subagent.")
                .size(10.0)
                .color(theme::dim()),
        );
        if self.subagents.is_empty() {
            ui.label(
                RichText::new("None found. Add .agents/agents/<name>.md with YAML frontmatter (name, description, tools) and a Markdown prompt body.")
                    .size(10.0)
                    .color(theme::dim()),
            );
        }
        for s in self.subagents.clone() {
            ui.horizontal_wrapped(|ui| {
                ui.label(
                    RichText::new(s["name"].as_str().unwrap_or(""))
                        .monospace()
                        .color(theme::accent())
                        .size(11.0),
                );
                ui.label(
                    RichText::new(format!("[{}]", s["origin"].as_str().unwrap_or("")))
                        .size(10.0)
                        .color(theme::dim()),
                );
                ui.label(
                    RichText::new(cap_str(s["description"].as_str().unwrap_or(""), 70)).size(10.0),
                );
            });
        }
        if ui.button("Refresh subagents").clicked() {
            self.refresh_subagents();
        }
        ui.separator();
        ui.label(RichText::new("Data files (under the workspace)").strong());
        for name in [
            "sessions.json",
            "tasks.json",
            "memory-v2.json",
            "memory.json",
            "stages.json",
            "audit.json",
            "context-snapshots.json",
            "working-memory.json",
            "gui-settings.json",
        ] {
            let p = cmd_ui_dir(&self.root).join(name);
            ui.label(
                RichText::new(format!("{} {}", if p.exists() { "●" } else { "○" }, name))
                    .size(11.0)
                    .color(if p.exists() {
                        theme::dim()
                    } else {
                        theme::warn()
                    }),
            );
        }
        ui.separator();
        ui.label(
            RichText::new(format!("Workspace: {}", self.root))
                .size(11.0)
                .color(theme::dim()),
        );
        if ui.button("Switch workspace…").clicked() {
            if let Some(dir) = rfd::FileDialog::new()
                .set_directory(&self.root)
                .pick_folder()
            {
                self.open_workspace(&dir.display().to_string());
            }
        }
    }

    /* ---------------- UI: central area ---------------- */

    fn central(&mut self, ui: &mut egui::Ui) {
        egui::CentralPanel::default().show(ui, |ui| match self.view {
            View::Cockpit => self.cockpit_ui(ui),
            View::Artifacts => self.artifacts_ui(ui),
            _ => self.editor_ui(ui),
        });
    }

    fn artifacts_ui(&mut self, ui: &mut egui::Ui) {
        ui.horizontal(|ui| {
            ui.heading("Artifacts");
            if ui.button("⟳").on_hover_text("Refresh").clicked() {
                self.refresh_artifacts();
            }
            if self.viewing_artifact.is_some() && ui.button("← Back to list").clicked() {
                self.viewing_artifact = None;
            }
        });
        ui.label(
            RichText::new("Reviewable deliverables saved by the agent (implementation plans, walkthroughs, notes). A run-summary artifact is created when a run finishes; the agent can also create plans with write_artifact.")
                .size(10.0)
                .color(theme::dim()),
        );
        ui.separator();
        if let Some(id) = self.viewing_artifact.clone() {
            if let Some(a) = artifacts::get(&self.root, &id) {
                let title = a["title"].as_str().unwrap_or("").to_string();
                let kind = a["kind"].as_str().unwrap_or("note").to_string();
                let source = a["source"].as_str().unwrap_or("").to_string();
                let content = a["content"].as_str().unwrap_or("").to_string();
                let version = a["version"].as_i64().unwrap_or(1);
                ui.horizontal_wrapped(|ui| {
                    ui.label(RichText::new(cap_str(&title, 80)).strong().size(16.0));
                    ui.label(
                        RichText::new(kind.to_uppercase())
                            .size(11.0)
                            .color(theme::accent()),
                    );
                    ui.label(
                        RichText::new(format!(
                            "v{} · {} · {} chars",
                            version,
                            source,
                            content.chars().count()
                        ))
                        .size(10.0)
                        .color(theme::dim()),
                    );
                });
                ui.horizontal(|ui| {
                    if ui.button("Copy markdown").clicked() {
                        ui.ctx().copy_text(content.clone());
                        self.status = "Artifact copied to clipboard.".into();
                    }
                    if ui
                        .button(RichText::new("Delete").color(theme::err()))
                        .clicked()
                        && artifacts::delete(&self.root, &id)
                    {
                        self.refresh_artifacts();
                        self.viewing_artifact = None;
                        self.status = "Artifact deleted.".into();
                    }
                });
                ui.separator();
                egui::ScrollArea::vertical()
                    .auto_shrink([false, false])
                    .id_salt("artifact-view")
                    .show(ui, |ui| {
                        for line in content.lines() {
                            if let Some(h) = line.strip_prefix("# ") {
                                ui.label(RichText::new(h).strong().size(16.0).color(theme::text()));
                            } else if let Some(h) = line.strip_prefix("## ") {
                                ui.label(
                                    RichText::new(h).strong().size(14.0).color(theme::accent()),
                                );
                            } else {
                                ui.monospace(RichText::new(line).size(12.0));
                            }
                        }
                    });
            } else {
                ui.label(RichText::new("Artifact no longer exists.").color(theme::dim()));
                self.viewing_artifact = None;
            }
        } else {
            let mut open: Option<String> = None;
            egui::ScrollArea::vertical()
                .auto_shrink([false, false])
                .show(ui, |ui| {
                    if self.artifacts_list.is_empty() {
                        ui.label(
                            RichText::new("No artifacts yet. Run the agent — its final answer becomes a walkthrough artifact, and the agent can save plans with write_artifact.")
                                .color(theme::dim()),
                        );
                    }
                    for a in self.artifacts_list.clone() {
                        let id = a["id"].as_str().unwrap_or("").to_string();
                        let title = a["title"].as_str().unwrap_or("Untitled").to_string();
                        let kind = a["kind"].as_str().unwrap_or("note").to_string();
                        let source = a["source"].as_str().unwrap_or("").to_string();
                        let chars = a["chars"].as_u64().unwrap_or(0);
                        let run = a["runId"].as_str().unwrap_or("");
                        let ts = a["updatedAt"].as_i64().unwrap_or(0);
                        ui.group(|ui| {
                            ui.horizontal_wrapped(|ui| {
                                ui.label(RichText::new(kind.to_uppercase()).size(10.0).color(theme::accent()));
                                ui.label(RichText::new(cap_str(&title, 90)).strong());
                                ui.label(
                                    RichText::new(format!(
                                        "{} · {} chars · {}{}",
                                        source,
                                        chars,
                                        fmt_time(ts),
                                        if run.is_empty() {
                                            String::new()
                                        } else {
                                            format!(" · run {}", cap_str(run, 16))
                                        }
                                    ))
                                    .size(10.0)
                                    .color(theme::dim()),
                                );
                            });
                            if ui.button("Open").clicked() {
                                open = Some(id.clone());
                            }
                        });
                    }
                });
            if let Some(id) = open {
                self.viewing_artifact = Some(id);
            }
        }
    }
    fn editor_ui(&mut self, ui: &mut egui::Ui) {
        // pending stage review cards
        let pending: Vec<Value> = self
            .stages
            .iter()
            .filter(|s| s["status"].as_str() == Some("pending"))
            .cloned()
            .collect();
        if !pending.is_empty() {
            ui.label(
                RichText::new(format!("Staged edits awaiting review ({})", pending.len()))
                    .color(theme::warn())
                    .strong(),
            );
            let mut to_apply: Option<String> = None;
            let mut to_reject: Option<String> = None;
            egui::ScrollArea::vertical()
                .id_salt("stages-scroll")
                .max_height(260.0)
                .show(ui, |ui| {
                    for s in &pending {
                        let id = s["id"].as_str().unwrap_or("").to_string();
                        let path = s["path"].as_str().unwrap_or("").to_string();
                        let tool = s["tool"].as_str().unwrap_or("edit_file");
                        let add = s["add"].as_i64().unwrap_or(0);
                        let del = s["del"].as_i64().unwrap_or(0);
                        egui::CollapsingHeader::new(format!(
                            "{} {}  (+{} −{})",
                            tool, path, add, del
                        ))
                        .id_salt(format!("stage-{}", id))
                        .default_open(true)
                        .show(ui, |ui| {
                            ui.horizontal(|ui| {
                                if ui
                                    .button(RichText::new("Apply").color(theme::ok()))
                                    .clicked()
                                {
                                    to_apply = Some(id.clone());
                                }
                                if ui
                                    .button(RichText::new("Reject").color(theme::err()))
                                    .clicked()
                                {
                                    to_reject = Some(id.clone());
                                }
                            });
                            let before = s["before"].as_str().unwrap_or("");
                            let after = s["after"].as_str().unwrap_or("");
                            App::draw_diff(ui, before, after);
                        });
                    }
                });
            ui.separator();
            if let Some(id) = to_apply {
                match staging::apply_stage(&self.root, &id) {
                    Ok(s) => {
                        self.status = format!("Applied stage {}", s["path"].as_str().unwrap_or(""));
                        audit::append(
                            &self.root,
                            "edit.applied",
                            "user",
                            &format!(
                                "Applied staged edit to {}",
                                s["path"].as_str().unwrap_or("")
                            ),
                            None,
                        );
                        self.after_disk_change(s["path"].as_str().unwrap_or(""));
                    }
                    Err(e) => self.error = e,
                }
            }
            if let Some(id) = to_reject {
                if staging::reject_stage(&self.root, &id) {
                    self.status = "Staged edit rejected.".into();
                }
                self.refresh_stages();
            }
        }
        // tabs
        if self.tabs.is_empty() {
            ui.add_space(40.0);
            ui.vertical_centered(|ui| {
                ui.label(RichText::new("No file open").size(20.0).color(theme::dim()));
                ui.add_space(6.0);
                ui.label(RichText::new("Pick a file in Explorer or Search. Use the agent panel on the right to ask for changes.").color(theme::dim()));
            });
            return;
        }
        let mut select_tab: Option<usize> = None;
        let mut close_tab: Option<usize> = None;
        ui.horizontal_wrapped(|ui| {
            for (i, tab) in self.tabs.iter().enumerate() {
                let name = std::path::Path::new(&tab.path)
                    .file_name()
                    .map(|n| n.to_string_lossy().to_string())
                    .unwrap_or_else(|| tab.path.clone());
                let dirty = if tab.content != tab.original {
                    " ●"
                } else {
                    ""
                };
                if ui
                    .selectable_label(i == self.active_tab, format!("{}{}", name, dirty))
                    .on_hover_text(&tab.path)
                    .clicked()
                {
                    select_tab = Some(i);
                }
                if ui.small_button("×").clicked() {
                    close_tab = Some(i);
                }
            }
        });
        if let Some(i) = select_tab {
            self.active_tab = i;
        }
        if let Some(i) = close_tab {
            self.tabs.remove(i);
            if self.active_tab >= self.tabs.len() {
                self.active_tab = self.tabs.len().saturating_sub(1);
            }
            return;
        }
        if self.active_tab >= self.tabs.len() {
            self.active_tab = self.tabs.len() - 1;
        }
        let idx = self.active_tab;
        let dirty = self.tabs[idx].content != self.tabs[idx].original;
        ui.horizontal(|ui| {
            ui.label(
                RichText::new(&self.tabs[idx].path)
                    .color(theme::dim())
                    .size(11.0),
            );
            if ui
                .add_enabled(
                    dirty,
                    egui::Button::new(RichText::new("Save").color(theme::ok())),
                )
                .on_hover_text("Ctrl+S")
                .clicked()
            {
                self.save_tab(idx);
            }
            if ui.button("Reload").clicked() {
                self.reload_tab(idx);
            }
            if dirty {
                ui.label(
                    RichText::new("unsaved changes")
                        .color(theme::warn())
                        .size(11.0),
                );
            }
        });
        ui.separator();
        if !self.lsp_diag.is_empty() {
            ui.group(|ui| {
                ui.label(
                    RichText::new(format!("LSP diagnostics ({})", self.lsp_diag.len()))
                        .size(11.0)
                        .color(theme::warn()),
                );
                egui::ScrollArea::vertical()
                    .max_height(90.0)
                    .show(ui, |ui| {
                        for d in self.lsp_diag.iter().take(20) {
                            let color = match d.severity {
                                1 => theme::err(),
                                2 => theme::warn(),
                                _ => theme::dim(),
                            };
                            ui.label(
                                RichText::new(format!(
                                    "{}:{}  {}",
                                    d.line + 1,
                                    d.character + 1,
                                    d.message
                                ))
                                .size(10.5)
                                .color(color)
                                .monospace(),
                            );
                        }
                    });
            });
        }
        let content_before = self.tabs[idx].content.clone();
        let path_for_hl = self.tabs[idx].path.clone();
        let tab = &mut self.tabs[idx];
        let mut layouter =
            |ui: &egui::Ui, buf: &dyn egui::TextBuffer, wrap_width: f32| -> Arc<egui::Galley> {
                let job = theme::highlight_job(buf.as_str(), &path_for_hl, wrap_width, 13.0);
                ui.painter().layout_job(job)
            };
        let mut editor_cursor: Option<(usize, u32, u32)> = None;
        egui::ScrollArea::both()
            .id_salt("editor-scroll")
            .auto_shrink([false, false])
            .show(ui, |ui| {
                let out = egui::TextEdit::multiline(&mut tab.content)
                    .font(egui::TextStyle::Monospace)
                    .code_editor()
                    .desired_width(f32::INFINITY)
                    .desired_rows(30)
                    .layouter(&mut layouter)
                    .show(ui);
                if let Some(cr) = out.cursor_range {
                    let text = &tab.content;
                    let char_idx = cr.primary.index.0;
                    let byte = text
                        .char_indices()
                        .nth(char_idx)
                        .map(|(b, _)| b)
                        .unwrap_or(text.len());
                    let before = &text[..byte];
                    let line = before.chars().filter(|c| *c == '\n').count() as u32;
                    let line_start = before.rfind('\n').map(|i| i + 1).unwrap_or(0);
                    let character = before[line_start..]
                        .chars()
                        .map(|c| c.len_utf16() as u32)
                        .sum();
                    editor_cursor = Some((byte, line, character));
                }
            });
        if let Some(cur) = editor_cursor {
            self.lsp_cursor = Some(cur);
        }
        if self.completion_requested {
            self.completion_requested = false;
            self.lsp_request_completion();
        }
        if self.completion_popup {
            let mut close = false;
            let mut accept: Option<usize> = None;
            egui::Window::new("Completions (LSP)")
                .collapsible(false)
                .resizable(false)
                .fixed_size([440.0, 280.0])
                .show(ui.ctx(), |ui| {
                    egui::ScrollArea::vertical()
                        .max_height(230.0)
                        .show(ui, |ui| {
                            if self.completion_items.is_empty() {
                                ui.label(RichText::new("No completions.").color(theme::dim()));
                            }
                            for (i, item) in self.completion_items.iter().enumerate() {
                                let label = if item.detail.is_empty() {
                                    item.label.clone()
                                } else {
                                    format!("{}  —  {}", item.label, item.detail)
                                };
                                if ui.selectable_label(false, label).clicked() {
                                    accept = Some(i);
                                }
                            }
                        });
                    ui.horizontal(|ui| {
                        if ui.button("Close").clicked() {
                            close = true;
                        }
                        ui.label(
                            RichText::new("click an item to insert")
                                .size(10.0)
                                .color(theme::dim()),
                        );
                    });
                });
            if let Some(i) = accept {
                self.lsp_accept_completion(i);
            }
            if close {
                self.completion_popup = false;
            }
        }
        let _ = content_before;
    }

    fn after_disk_change(&mut self, path: &str) {
        if let Some(i) = self
            .tabs
            .iter()
            .position(|t| t.path == path && t.content == t.original)
        {
            self.reload_tab(i);
        }
        self.refresh_stages();
        self.refresh_tree();
        self.refresh_git();
    }

    fn cockpit_ui(&mut self, ui: &mut egui::Ui) {
        egui::ScrollArea::vertical().auto_shrink([false, false]).show(ui, |ui| {
            ui.heading("Cockpit");
            ui.label(RichText::new("Tasks, runs, usage budget, workflows, audit trail and context snapshots.").color(theme::dim()).size(11.0));
            ui.add_space(8.0);

            /* ---- tasks ---- */
            ui.label(RichText::new("Tasks").strong().size(14.0));
            ui.horizontal(|ui| {
                ui.add(egui::TextEdit::singleline(&mut self.new_task_goal).hint_text("New task goal…").desired_width(340.0));
                ui.label("priority");
                ui.add(egui::TextEdit::singleline(&mut self.new_task_priority).desired_width(40.0));
                if ui.button("Add task").clicked() {
                    let goal = self.new_task_goal.trim().to_string();
                    if !goal.is_empty() {
                        let prio: f64 = self.new_task_priority.trim().parse().unwrap_or(0.0);
                        let proj = cmdc_core::task_store::project_id_for(&self.root);
                        match self.task_store.create_task(&json!({ "goal": goal, "priority": prio, "projectId": proj })) {
                            Ok(t) => {
                                self.new_task_goal.clear();
                                self.status = format!("Task {} added (draft).", t["id"].as_str().unwrap_or(""));
                                audit::append(&self.root, "task.created", "user", &format!("Task created: {}", cap_str(t["goal"].as_str().unwrap_or(""), 120)), None);
                                self.refresh_audit();
                            }
                            Err(e) => self.error = e,
                        }
                    }
                }
                if ui.button(RichText::new("Run ready").color(theme::ok())).on_hover_text("Dispatch the next ready task (serial)").clicked() {
                    self.pump_queue();
                }
            });
            ui.add_space(4.0);
            let tasks = self.task_store.list_tasks();
            let mut action: Option<(String, String)> = None;
            if tasks.is_empty() {
                ui.label(RichText::new("No tasks yet. Add a goal above, then Run ready.").color(theme::dim()));
            }
            for t in tasks {
                let id = t["id"].as_str().unwrap_or("").to_string();
                let title = t["title"].as_str().unwrap_or("").to_string();
                let status = t["status"].as_str().unwrap_or("draft").to_string();
                let deps: Vec<String> = t.get("dependencies").and_then(|d| d.as_array()).map(|a| a.iter().filter_map(|x| x.as_str().map(|s| s.to_string())).collect()).unwrap_or_default();
                let run = t["assignedRunId"].as_str().unwrap_or("");
                let color = match status.as_str() {
                    "done" => theme::ok(),
                    "failed" | "blocked" => theme::err(),
                    "running" => theme::accent(),
                    "queued" | "ready" => theme::warn(),
                    _ => theme::dim(),
                };
                ui.group(|ui| {
                    ui.horizontal_wrapped(|ui| {
                        ui.label(RichText::new(id.clone()).monospace().size(11.0).color(theme::dim()));
                        ui.label(RichText::new(status.to_uppercase()).size(11.0).color(color).strong());
                        ui.label(RichText::new(cap_str(&title, 90)).strong());
                        if !deps.is_empty() {
                            ui.label(RichText::new(format!("deps: {}", deps.join(", "))).size(10.0).color(theme::dim()));
                        }
                        if !run.is_empty() {
                            ui.label(RichText::new(format!("run: {}", run)).size(10.0).color(theme::dim()));
                        }
                    });
                    ui.horizontal(|ui| {
                        let can_queue = matches!(status.as_str(), "draft" | "ready" | "blocked" | "failed" | "cancelled");
                        if ui.add_enabled(can_queue, egui::Button::new("Queue")).clicked() {
                            action = Some((id.clone(), "queue".into()));
                        }
                        if ui.add_enabled(status == "failed" || status == "blocked" || status == "cancelled", egui::Button::new("Retry")).clicked() {
                            action = Some((id.clone(), "retry".into()));
                        }
                        if ui.add_enabled(status == "queued" || status == "running" || status == "ready", egui::Button::new("Cancel")).clicked() {
                            action = Some((id.clone(), "cancel".into()));
                        }
                        if ui.add_enabled(status == "running", egui::Button::new("Cancel + dependents")).clicked() {
                            action = Some((id.clone(), "cancel_cascade".into()));
                        }
                        if ui.add_enabled(status != "running", egui::Button::new("Delete")).clicked() {
                            action = Some((id.clone(), "delete".into()));
                        }
                    });
                });
            }
            if let Some((id, act)) = action {
                match act.as_str() {
                    "queue" => {
                        self.queue_task_ui(&id);
                        self.pump_queue();
                    }
                    "retry" => match scheduler::retry_task(&mut self.task_store, &id, "api", &self.mode, Some(&self.model), &self.mode) {
                        Ok((_r, _)) => {
                            self.status = format!("Task {} retried (fresh attempt key).", id);
                            self.pump_queue();
                        }
                        Err(e) => self.error = e,
                    },
                    "cancel" | "cancel_cascade" => {
                        let res = scheduler::cancel_task(&mut self.task_store, &id, act == "cancel_cascade");
                        if self.running && self.active_run.as_ref().map(|a| a.task_id.as_deref() == Some(id.as_str())).unwrap_or(false) {
                            self.request_cancel();
                        }
                        self.status = format!("Cancelled: {:?}", res["cancelled"]);
                        audit::append(&self.root, "task.cancelled", "user", &format!("Task {} cancelled", id), None);
                        self.refresh_audit();
                    }
                    "delete" => {
                        let removed = self.task_store.remove_task(&id);
                        if removed {
                            self.status = format!("Task {} deleted.", id);
                        }
                    }
                    _ => {}
                }
            }

            ui.add_space(10.0);
            ui.separator();

            /* ---- runs & usage ---- */
            ui.label(RichText::new("Runs & usage").strong().size(14.0));
            let runs = self.task_store.list_runs();
            let mut total_tokens = 0.0;
            let mut total_prompt = 0.0;
            let mut total_completion = 0.0;
            if runs.is_empty() {
                ui.label(RichText::new("No runs yet.").color(theme::dim()));
            }
            for r in runs.iter().rev().take(12) {
                let id = r["id"].as_str().unwrap_or("");
                let tid = r["taskId"].as_str().unwrap_or("");
                let st = r["status"].as_str().unwrap_or("");
                let engine = r["engine"].as_str().unwrap_or("");
                let mode = r["mode"].as_str().unwrap_or("");
                let usage = r.get("usage").cloned().unwrap_or(Value::Null);
                let tokens = usage.get("totalTokens").or_else(|| usage.get("total_tokens")).and_then(|v| v.as_f64()).unwrap_or(0.0);
                total_tokens += tokens;
                total_prompt += usage.get("promptTokens").or_else(|| usage.get("prompt_tokens")).and_then(|v| v.as_f64()).unwrap_or(0.0);
                total_completion += usage.get("completionTokens").or_else(|| usage.get("completion_tokens")).and_then(|v| v.as_f64()).unwrap_or(0.0);
                let color = match st {
                    "done" => theme::ok(),
                    "failed" | "cancelled" => theme::err(),
                    "running" | "starting" => theme::accent(),
                    _ => theme::dim(),
                };
                ui.horizontal_wrapped(|ui| {
                    ui.label(RichText::new(id).monospace().size(11.0).color(theme::dim()));
                    ui.label(RichText::new(st).size(11.0).color(color).strong());
                    ui.label(RichText::new(format!("{} · {} · {}", tid, engine, mode)).size(11.0).color(theme::dim()));
                    ui.label(RichText::new(format!("{} tokens", tokens)).size(11.0).color(theme::dim()));
                    if !r["failureReason"].is_null() && !r["failureReason"].as_str().unwrap_or("").is_empty() {
                        ui.label(RichText::new(cap_str(r["failureReason"].as_str().unwrap_or(""), 80)).size(11.0).color(theme::err()));
                    }
                });
            }
            ui.label(RichText::new(format!("total: {:.0} tokens (prompt {:.0}, completion {:.0}) across {} run(s)", total_tokens, total_prompt, total_completion, runs.len())).size(11.0).color(theme::dim()));
            ui.horizontal(|ui| {
                ui.label("Budget threshold (tokens):");
                ui.add(egui::TextEdit::singleline(&mut self.budget_input).desired_width(110.0));
                if ui.button("Set budget").clicked() {
                    let n: f64 = self.budget_input.trim().parse().unwrap_or(0.0);
                    let (th, conf) = self.task_store.set_budget(n);
                    self.status = if th <= 0 { "Budget cleared.".into() } else { format!("Budget {} tokens {}", th, if conf { "confirmed" } else { "set (confirm when reached)" }) };
                    audit::append(&self.root, "budget.set", "user", &format!("Usage budget set to {} tokens", th), None);
                    self.refresh_audit();
                }
                let (th, conf) = self.task_store.get_budget();
                if th > 0 && !conf {
                    ui.label(RichText::new("not confirmed").color(theme::err()).size(11.0));
                    if ui.button("Confirm budget").clicked() {
                        self.task_store.confirm_budget();
                        self.status = "Budget confirmed.".into();
                        audit::append(&self.root, "budget.confirmed", "user", "Usage budget confirmed", None);
                        self.refresh_audit();
                        self.pump_queue();
                    }
                } else if th > 0 {
                    ui.label(RichText::new("confirmed").color(theme::ok()).size(11.0));
                }
            });

            ui.add_space(10.0);
            ui.separator();

            /* ---- workflows palette ---- */
            ui.label(RichText::new("Workflows").strong().size(14.0));
            ui.label(RichText::new("Typed workflows (from the shared registry). Read-only inspection workflows run here; task workflows use the queue above.").size(10.0).color(theme::dim()));
            for w in workflows::list_workflows() {
                let id = w["id"].as_str().unwrap_or("");
                let desc = w["description"].as_str().unwrap_or("");
                let runnable = w["runnable"].as_bool().unwrap_or(false);
                ui.horizontal_wrapped(|ui| {
                    ui.label(RichText::new(id).monospace().size(11.0).color(theme::accent()));
                    ui.label(RichText::new(format!("{}  [{}]", desc, if runnable { "runnable" } else { "needs wiring" })).size(11.0).color(theme::dim()));
                });
            }

            ui.add_space(10.0);
            ui.separator();

            /* ---- snapshots ---- */
            ui.label(RichText::new("Context snapshots").strong().size(14.0));
            let snaps = snapshots::list(&self.root, None, None, 12);
            if snaps.is_empty() {
                ui.label(RichText::new("No snapshots yet — one is recorded for each run.").color(theme::dim()));
            }
            for s in snaps {
                let id = s["id"].as_str().unwrap_or("");
                let run_id = s["runId"].as_str().unwrap_or("");
                let tokens = s["estimatedTokens"].as_f64().unwrap_or(0.0);
                let sections = s["sections"].as_array().map(|a| a.len()).unwrap_or(0);
                let ts = s["ts"].as_i64().unwrap_or(0);
                egui::CollapsingHeader::new(format!("{} · run {} · {:.0} tokens · {} sections · {}", id, cap_str(run_id, 18), tokens, sections, fmt_time(ts)))
                    .id_salt(format!("snap-{}", id))
                    .default_open(false)
                    .show(ui, |ui| {
                        let pretty = serde_json::to_string_pretty(&s).unwrap_or_default();
                        let mut text = String::new();
                        for line in pretty.lines().take(80) {
                            text.push_str(line);
                            text.push('\n');
                        }
                        ui.monospace(RichText::new(text).size(11.0).color(theme::dim()));
                    });
            }

            ui.add_space(10.0);
            ui.separator();

            /* ---- audit ---- */
            ui.add_space(10.0);
            ui.separator();
            ui.label(RichText::new("Checkpoints").strong().size(14.0));
            ui.label(
                RichText::new("Every applied agent edit records the file's previous content. Restore reverts it and is refused if the file changed since.")
                    .size(10.0)
                    .color(theme::dim()),
            );
            if self.checkpoints_list.is_empty() {
                ui.label(RichText::new("No checkpoints yet — they appear after the agent's edits are applied.").color(theme::dim()));
            }
            let mut restore_id: Option<String> = None;
            for cp in self.checkpoints_list.clone() {
                let id = cp["id"].as_str().unwrap_or("").to_string();
                let path = cp["path"].as_str().unwrap_or("").to_string();
                let run = cp["runId"].as_str().unwrap_or("");
                let ts = cp["ts"].as_i64().unwrap_or(0);
                let size = cp["size"].as_i64().unwrap_or(0);
                let restored = !cp["restoredAt"].is_null();
                ui.horizontal_wrapped(|ui| {
                    ui.label(RichText::new(fmt_time(ts)).size(10.0).color(theme::dim()));
                    ui.label(RichText::new(cap_str(&path, 60)).monospace().size(11.0));
                    ui.label(
                        RichText::new(format!(
                            "{} chars{}",
                            size,
                            if run.is_empty() { String::new() } else { format!(" · run {}", cap_str(run, 14)) }
                        ))
                        .size(10.0)
                        .color(theme::dim()),
                    );
                    if restored {
                        ui.label(RichText::new("restored").size(10.0).color(theme::ok()));
                    } else if ui.small_button("Restore").clicked() {
                        restore_id = Some(id.clone());
                    }
                });
            }
            if let Some(id) = restore_id {
                self.restore_checkpoint(&id);
            }
            ui.horizontal(|ui| {
                ui.label(RichText::new("Audit trail").strong().size(14.0));
                if ui.small_button("⟳").clicked() {
                    self.refresh_audit();
                }
            });
            if self.audit_entries.is_empty() {
                ui.label(RichText::new("No audit entries yet.").color(theme::dim()));
            }
            for e in self.audit_entries.iter().take(40) {
                ui.horizontal_wrapped(|ui| {
                    ui.label(RichText::new(fmt_time(e["ts"].as_i64().unwrap_or(0))).size(10.0).color(theme::dim()));
                    ui.label(RichText::new(e["kind"].as_str().unwrap_or("")).monospace().size(11.0).color(theme::accent()));
                    ui.label(RichText::new(format!("[{}]", e["actor"].as_str().unwrap_or(""))).size(10.0).color(theme::dim()));
                    ui.label(RichText::new(cap_str(e["summary"].as_str().unwrap_or(""), 140)).size(11.0));
                });
            }
        });
    }

    /* ---------------- UI: agent panel ---------------- */

    fn agent_panel(&mut self, ui: &mut egui::Ui) {
        egui::Panel::right("agent-panel")
            .resizable(true)
            .default_size(420.0)
            .min_size(330.0)
            .show(ui, |ui| {
                ui.add_space(6.0);
                ui.horizontal(|ui| {
                    ui.label(RichText::new("Agent").strong().size(15.0).color(theme::accent()));
                    let title = self
                        .current_session
                        .as_ref()
                        .and_then(|id| self.session_store.get(id))
                        .map(|s| s.title.clone())
                        .unwrap_or_else(|| "New chat".into());
                    ui.label(RichText::new(format!("· {}", cap_str(&title, 40))).color(theme::dim()).size(11.0));
                    if self.running {
                        ui.spinner();
                    }
                });
                ui.separator();
                let mut approval: Option<ApprovalAction> = None;
                egui::ScrollArea::vertical()
                    .auto_shrink([false, false])
                    .stick_to_bottom(true)
                    .id_salt("chat-scroll")
                .max_height((ui.available_height() - 215.0).max(140.0))
                    .show(ui, |ui| {
                if self.chat.is_empty() {
                    ui.add_space(26.0);
                    ui.vertical_centered(|ui| {
                        ui.label(RichText::new("Command Code").strong().size(22.0).color(theme::accent()));
                        ui.label(RichText::new("Ask anything about this workspace.").color(theme::dim()));
                        ui.label(RichText::new("Edits, tests, git, memory, browser & agents — type below.").size(11.0).color(theme::dim()));
                        ui.add_space(10.0);
                        ui.label(RichText::new("Suggestions").size(10.0).color(theme::dim()));
                        for (label, prompt) in [
                            ("Explain this codebase", "Explain the structure of this project and where the main entry points are."),
                            ("Review my changes", "Review my current uncommitted changes and summarize the risks."),
                            ("/help", "/help"),
                        ] {
                            if ui.button(label).on_hover_text(prompt).clicked() {
                                self.input = prompt.to_string();
                            }
                            ui.add_space(3.0);
                        }
                        ui.add_space(10.0);
                        ui.label(RichText::new("Type in the box at the bottom · Ctrl+Enter to send").size(11.0).color(theme::accent()));
                    });
                    ui.add_space(14.0);
                }
                        if self.chat.is_empty() {
                            ui.label(
                                RichText::new("Ask the agent to inspect, explain or change the workspace. Edits and shell commands are staged and need approval in Agent mode. Use @path to attach files and /help for slash commands.")
                                    .color(theme::dim()),
                            );
                        }
                        for item in &self.chat {
                            match item.kind {
                                ChatKind::User => {
                                    ui.label(RichText::new("You").size(11.0).color(theme::accent()).strong());
                                    ui.label(RichText::new(&item.text));
                                }
                                ChatKind::Assistant => {
                                    ui.label(RichText::new("Command Code").size(11.0).color(theme::ok()).strong());
                                    ui.label(RichText::new(&item.text));
                                }
                                ChatKind::Streaming => {
                                    ui.label(RichText::new("Command Code").size(11.0).color(theme::ok()).strong());
                                    ui.label(RichText::new(&item.text));
                                }
                                ChatKind::Tool => {
                                    ui.label(RichText::new(&item.text).monospace().size(11.0).color(theme::dim()));
                                }
                                ChatKind::Info => {
                                    ui.label(RichText::new(&item.text).size(11.0).color(theme::dim()).italics());
                                }
                                ChatKind::Error => {
                                    ui.label(RichText::new(&item.text).size(11.0).color(theme::err()));
                                }
                            }
                            ui.add_space(4.0);
                        }
                        // pending approval card (hunk-selective for edits)
                        if let Some(req) = self.pending_approval.clone() {
                            ui.separator();
                            ui.group(|ui| {
                                ui.label(
                                    RichText::new(format!("Approval needed — {}", req.summary))
                                        .color(theme::warn())
                                        .strong(),
                                );
                                let stage = req
                                    .stage_id
                                    .as_ref()
                                    .and_then(|sid| {
                                        self.stages
                                            .iter()
                                            .find(|s| s["id"].as_str() == Some(sid.as_str()))
                                    })
                                    .cloned();
                                let hunks: Vec<Value> = stage
                                    .as_ref()
                                    .and_then(|s| s["hunks"].as_array())
                                    .cloned()
                                    .unwrap_or_default();
                                let stage_path = stage
                                    .as_ref()
                                    .and_then(|s| s["path"].as_str())
                                    .unwrap_or("")
                                    .to_string();
                                let mut comment_click: Option<(String, usize)> = None;
                                if req.kind == "edit" && !hunks.is_empty() {
                                    if self.hunk_sel.len() != hunks.len() {
                                        self.hunk_sel = vec![true; hunks.len()];
                                    }
                                    ui.label(
                                        RichText::new(format!(
                                            "Review {} hunk(s). Uncheck hunks you want to reject, or approve everything.",
                                            hunks.len()
                                        ))
                                        .size(10.0)
                                        .color(theme::dim()),
                                    );
                                    egui::ScrollArea::vertical()
                                        .id_salt("hunk-review")
                                        .max_height(260.0)
                                        .auto_shrink([false, false])
                                        .show(ui, |ui| {
                                            for (hi, h) in hunks.iter().enumerate() {
                                                let lines = h["lines"].as_array().cloned().unwrap_or_default();
                                                let adds = lines.iter().filter(|l| l["t"] == "+").count();
                                                let dels = lines.iter().filter(|l| l["t"] == "-").count();
                                                ui.checkbox(
                                                    &mut self.hunk_sel[hi],
                                                    format!("Hunk {} (+{} -{})", hi + 1, adds, dels),
                                                );
                                                ui.indent(("hunk", hi), |ui| {
                                                    for l in lines.iter().take(80) {
                                                        let t = l["t"]
                                                            .as_str()
                                                            .unwrap_or(" ")
                                                            .chars()
                                                            .next()
                                                            .unwrap_or(' ');
                                                        let text = l["text"].as_str().unwrap_or("");
                                                        let ln = l["newLn"]
                                                            .as_u64()
                                                            .or_else(|| l["oldLn"].as_u64())
                                                            .unwrap_or(0) as usize;
                                                        ui.horizontal(|ui| {
                                                            ui.monospace(
                                                                RichText::new(format!("{}{}", t, text))
                                                                    .size(11.0)
                                                                    .color(theme::diff_color(t)),
                                                            );
                                                            let has = self.review_comments.iter().any(|c| {
                                                                c.path == stage_path && c.line == ln
                                                            });
                                                            if ui
                                                                .small_button(if has { "●" } else { "+" })
                                                                .on_hover_text(
                                                                    "Comment on this line (attached to the next message)",
                                                                )
                                                                .clicked()
                                                            {
                                                                comment_click = Some((stage_path.clone(), ln));
                                                            }
                                                        });
                                                    }
                                                });
                                                ui.add_space(4.0);
                                            }
                                        });
                                    if let Some((p, l)) = comment_click {
                                        self.comment_draft = Some(CommentDraft {
                                            path: p,
                                            line: l,
                                            text: String::new(),
                                        });
                                    }
                                    let mut add_comment = false;
                                    let mut cancel_comment = false;
                                    if let Some(draft) = self.comment_draft.as_mut() {
                                        ui.horizontal(|ui| {
                                            ui.label(
                                                RichText::new(format!(
                                                    "Comment on {} #L{}:",
                                                    draft.path, draft.line
                                                ))
                                                .size(10.0)
                                                .color(theme::accent()),
                                            );
                                            ui.add(
                                                egui::TextEdit::singleline(&mut draft.text)
                                                    .hint_text("Feedback for the agent…")
                                                    .desired_width(220.0),
                                            );
                                            if ui.button("Add").clicked() {
                                                add_comment = true;
                                            }
                                            if ui.button("Cancel").clicked() {
                                                cancel_comment = true;
                                            }
                                        });
                                    }
                                    if add_comment {
                                        if let Some(d) = self.comment_draft.take() {
                                            let text = d.text.trim().to_string();
                                            if !text.is_empty() {
                                                self.review_comments.push(ReviewComment {
                                                    path: d.path,
                                                    line: d.line,
                                                    text,
                                                });
                                            }
                                        }
                                    }
                                    if cancel_comment {
                                        self.comment_draft = None;
                                    }
                                    ui.horizontal(|ui| {
                                        let selected = self.hunk_sel.iter().filter(|b| **b).count();
                                        if ui.button(RichText::new("Approve all").color(theme::ok())).clicked() {
                                            approval = Some(ApprovalAction::ApproveAll);
                                        }
                                        if ui
                                            .add_enabled(
                                                selected > 0,
                                                egui::Button::new(format!(
                                                    "Apply selected ({}/{})",
                                                    selected,
                                                    hunks.len()
                                                )),
                                            )
                                            .clicked()
                                        {
                                            let idx: Vec<usize> = self
                                                .hunk_sel
                                                .iter()
                                                .enumerate()
                                                .filter(|(_, b)| **b)
                                                .map(|(i, _)| i)
                                                .collect();
                                            approval = Some(ApprovalAction::ApplySelected(idx));
                                        }
                                        if ui.button(RichText::new("Deny").color(theme::err())).clicked() {
                                            approval = Some(ApprovalAction::Deny);
                                        }
                                    });
                                } else {
                                    if req.kind == "edit" {
                                        let before = req.before.clone().unwrap_or_default();
                                        let after = req.after.clone().unwrap_or_default();
                                        App::draw_diff(ui, &before, &after);
                                    }
                                    if let Some(cmd) = &req.command {
                                        ui.monospace(RichText::new(cmd).color(theme::warn()).size(11.0));
                                    }
                                    ui.horizontal(|ui| {
                                        if ui.button(RichText::new("Approve").color(theme::ok())).clicked() {
                                            approval = Some(ApprovalAction::ApproveAll);
                                        }
                                        if ui.button(RichText::new("Deny").color(theme::err())).clicked() {
                                            approval = Some(ApprovalAction::Deny);
                                        }
                                    });
                                }
                            });
                        }
                    });
                if let Some(act) = approval {
                    if let Some(tx) = &self.decision_tx {
                        let decision = match &act {
                            ApprovalAction::ApproveAll => Decision::Approved,
                            ApprovalAction::ApplySelected(idx) => Decision::ApprovedHunks(idx.clone()),
                            ApprovalAction::Deny => Decision::Denied("denied by user".into()),
                        };
                        let _ = tx.send(decision);
                    }
                    if matches!(act, ApprovalAction::Deny) {
                        self.chat.push(ChatItem {
                            kind: ChatKind::Info,
                            text: "You denied the request.".into(),
                        });
                    }
                    self.pending_approval = None;
                    self.hunk_sel.clear();
                    ui.ctx().request_repaint();
                }
                ui.separator();
                // attachments row
                if !self.attachments.is_empty() {
                    ui.horizontal_wrapped(|ui| {
                        ui.label(RichText::new("Attached:").size(10.0).color(theme::dim()));
                        let mut remove: Option<String> = None;
                        for p in self.attachments.clone() {
                            if ui
                                .small_button(format!("{} ×", cap_str(&p, 28)))
                                .on_hover_text("Remove attachment")
                                .clicked()
                            {
                                remove = Some(p);
                            }
                        }
                        if let Some(p) = remove {
                            self.attachments.retain(|x| x != &p);
                        }
                    });
                }
                ui.horizontal(|ui| {
                    if ui
                        .button("Attach file…")
                        .on_hover_text("Attach workspace files to the next message")
                        .clicked()
                    {
                        self.open_palette(PaletteMode::Files, PalettePurpose::Attach);
                    }
                    ui.label(RichText::new("@path attaches files · /help lists commands").size(10.0).color(theme::dim()));
                });
                if !self.review_comments.is_empty() {
                    ui.horizontal_wrapped(|ui| {
                        ui.label(
                            RichText::new(format!("Review comments ({})", self.review_comments.len()))
                                .size(10.0)
                                .color(theme::warn()),
                        );
                        let mut remove: Option<usize> = None;
                        for (i, c) in self.review_comments.iter().enumerate() {
                            if ui
                                .small_button(format!(
                                    "{} #L{}: {} ×",
                                    cap_str(&c.path, 22),
                                    c.line,
                                    cap_str(&c.text, 28)
                                ))
                                .on_hover_text(format!("{} #L{}\n{}", c.path, c.line, c.text))
                                .clicked()
                            {
                                remove = Some(i);
                            }
                        }
                        if let Some(i) = remove {
                            self.review_comments.remove(i);
                        }
                    });
                }
                // input
                let pressed = ui.input_mut(|i| i.consume_key(egui::Modifiers::COMMAND, egui::Key::Enter));
                let resp = ui.add(
                    egui::TextEdit::multiline(&mut self.input)
                        .hint_text("Describe what you want… (@file attaches, /help commands, Ctrl+Enter sends)")
                        .desired_rows(4)
                        .desired_width(f32::INFINITY),
                );
                ui.horizontal(|ui| {
                    let send_clicked = ui
                        .add_enabled(
                            !self.running,
                            egui::Button::new(RichText::new("Send").color(theme::accent())),
                        )
                        .clicked();
                    if self.running {
                        if ui.button(RichText::new("Stop").color(theme::err())).clicked() {
                            self.request_cancel();
                        }
                        ui.label(RichText::new(self.status.clone()).size(10.0).color(theme::dim()));
                    } else {
                        ui.label(
                            RichText::new(format!("mode: {} · provider: {}", self.mode, self.provider_name()))
                                .size(10.0)
                                .color(theme::dim()),
                        );
                    }
                    let send = send_clicked || (pressed && !self.running);
                    if send {
                        self.send_chat();
                        resp.request_focus();
                    }
                });
                if let Some(u) = &self.last_usage {
                    ui.label(
                        RichText::new(format!(
                            "last run usage: {} tokens",
                            u.get("total_tokens").and_then(|v| v.as_f64()).unwrap_or(0.0)
                        ))
                        .size(10.0)
                        .color(theme::dim()),
                    );
                }
            });
    }
    /* ---------------- UI: terminal + status ---------------- */

    fn terminal_panel(&mut self, ui: &mut egui::Ui) {
        if !self.show_terminal {
            return;
        }
        egui::Panel::bottom("terminal")
            .resizable(true)
            .default_size(180.0)
            .show(ui, |ui| {
                ui.horizontal(|ui| {
                    ui.label(RichText::new("Terminal").strong());
                    ui.label(
                        RichText::new(
                            "(each command runs in the workspace shell; output is bounded)",
                        )
                        .size(10.0)
                        .color(theme::dim()),
                    );
                    if ui.small_button("Clear").clicked() {
                        self.term_output.clear();
                    }
                    if ui.small_button("Close").clicked() {
                        self.show_terminal = false;
                    }
                });
                egui::ScrollArea::vertical()
                    .auto_shrink([false, false])
                    .stick_to_bottom(true)
                    .id_salt("term-scroll")
                    .max_height(110.0)
                    .show(ui, |ui| {
                        if self.term_output.is_empty() {
                            ui.label(
                                RichText::new("Run a command below (PowerShell on Windows).")
                                    .color(theme::dim())
                                    .size(11.0),
                            );
                        }
                        ui.monospace(RichText::new(&self.term_output).size(11.0));
                    });
                ui.horizontal(|ui| {
                    ui.label(RichText::new("PS>").monospace().color(theme::accent()));
                    let resp = ui.add(
                        egui::TextEdit::singleline(&mut self.term_input)
                            .font(egui::TextStyle::Monospace)
                            .desired_width(f32::INFINITY)
                            .hint_text("command…"),
                    );
                    let enter = resp.lost_focus() && ui.input(|i| i.key_pressed(egui::Key::Enter));
                    if resp.lost_focus() && ui.input(|i| i.key_pressed(egui::Key::Enter)) {
                        resp.request_focus();
                    }
                    if ui.button("Run").clicked() || enter {
                        self.run_terminal();
                        resp.request_focus();
                    }
                });
            });
    }

    fn status_bar(&mut self, ui: &mut egui::Ui) {
        egui::Panel::bottom("status-bar").show(ui, |ui| {
            ui.add_space(2.0);
            ui.horizontal(|ui| {
                ui.label(
                    RichText::new(cap_str(&self.status, 160))
                        .size(11.0)
                        .color(theme::dim()),
                );
                ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
                    let (th, conf) = self.task_store.get_budget();
                    if th > 0 && !conf {
                        ui.label(
                            RichText::new("budget needs confirmation")
                                .size(11.0)
                                .color(theme::err()),
                        );
                    }
                    ui.label(
                        RichText::new(format!("v{}", env!("CARGO_PKG_VERSION")))
                            .size(11.0)
                            .color(theme::dim()),
                    );
                    ui.label(
                        RichText::new(format!(
                            "{} files",
                            self.tree.get("nodes").and_then(|n| n.as_u64()).unwrap_or(0)
                        ))
                        .size(11.0)
                        .color(theme::dim()),
                    );
                });
            });
            ui.add_space(2.0);
        });
    }
}

fn fmt_time(ms: i64) -> String {
    if ms <= 0 {
        return "-".into();
    }
    let secs = ms / 1000;
    let (days, rem) = (secs / 86_400, secs % 86_400);
    let (hours, rem) = (rem / 3600, rem % 3600);
    let (mins, s) = (rem / 60, rem % 60);
    if days > 0 {
        format!("{}d{}h", days, hours)
    } else if hours > 0 {
        format!("{}h{}m", hours, mins)
    } else if mins > 0 {
        format!("{}m{}s", mins, s)
    } else {
        format!("{}s", s)
    }
}

impl eframe::App for App {
    fn ui(&mut self, ui: &mut egui::Ui, _frame: &mut eframe::Frame) {
        let ctx = ui.ctx().clone();
        self.apply_pending_theme(&ctx);
        self.lsp_poll();
        self.poll_agent(&ctx);
        self.poll_side_channels();
        // global keyboard shortcuts
        let shift = egui::Modifiers {
            command: true,
            shift: true,
            alt: false,
            ctrl: false,
            mac_cmd: false,
        };
        let (cmd_shift_p, ctrl_shift_k, ctrl_p, ctrl_k, ctrl_t, save, ctrl_space) =
            ui.input_mut(|i| {
                (
                    i.consume_key(shift, egui::Key::P),
                    i.consume_key(shift, egui::Key::K),
                    i.consume_key(egui::Modifiers::COMMAND, egui::Key::P),
                    i.consume_key(egui::Modifiers::COMMAND, egui::Key::K),
                    i.consume_key(egui::Modifiers::COMMAND, egui::Key::T),
                    i.consume_key(egui::Modifiers::COMMAND, egui::Key::S),
                    i.consume_key(egui::Modifiers::COMMAND, egui::Key::Space),
                )
            });
        if self.palette.is_none() {
            if cmd_shift_p {
                self.open_palette(PaletteMode::Commands, PalettePurpose::Open);
            } else if ctrl_shift_k {
                self.open_palette(PaletteMode::Sessions, PalettePurpose::Open);
            } else if ctrl_p {
                self.open_palette(PaletteMode::Files, PalettePurpose::Open);
            } else if ctrl_k {
                self.open_palette(PaletteMode::All, PalettePurpose::Open);
            }
        }
        if ctrl_t {
            self.show_terminal = !self.show_terminal;
        }
        if ctrl_space
            && self.view != View::Cockpit
            && self.view != View::Artifacts
            && !self.tabs.is_empty()
            && self.lsp.is_some()
        {
            self.completion_requested = true;
        }
        if save
            && self.view != View::Cockpit
            && self.view != View::Artifacts
            && !self.tabs.is_empty()
        {
            let i = self.active_tab.min(self.tabs.len() - 1);
            self.save_tab(i);
        }
        self.top_bar(ui);
        self.command_strip(ui);
        self.terminal_panel(ui);
        self.status_bar(ui);
        self.rail(ui);
        self.sidebar(ui);
        self.agent_panel(ui);
        self.central(ui);
        self.palette_ui(&ctx);
        if let Some(plan) = &mut self.screenshot {
            if !plan.requested {
                if plan.frames_left > 0 {
                    plan.frames_left -= 1;
                    ctx.request_repaint();
                } else {
                    plan.requested = true;
                    plan.frames_left = 240;
                    let path = plan.path.clone();
                    ctx.request_screenshot(move |img| {
                        crate::app::save_screenshot(&img, &path);
                        std::process::exit(0);
                    });
                    ctx.request_repaint();
                }
            } else if plan.frames_left > 0 {
                plan.frames_left -= 1;
                ctx.request_repaint();
            } else {
                eprintln!("screenshot failed: no frame captured");
                std::process::exit(1);
            }
        }
        if self.running {
            ui.ctx()
                .request_repaint_after(std::time::Duration::from_millis(100));
        }
    }
}
