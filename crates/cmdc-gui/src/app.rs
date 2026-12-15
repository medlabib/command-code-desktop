//! Native egui/eframe application for Command Code Desktop.
//! Everything is Rust: no HTML, CSS, JS or WebView. The agent runs on a
//! background thread; approvals are brokered through channels; edits are
//! always staged in the core store before applying.

use cmdc_agent::provider::{
    list_cc_models, provider_for_model, provider_status as agent_provider_status,
};
use cmdc_agent::{
    run_agent, AgentEvent, AgentRun, ApprovalRequest, Approver, Decision, DEFAULT_MODEL,
};
use cmdc_core::jsutil::{base36, cap_str, now_ms};
use cmdc_core::sessions::{compact_history, Message, SessionStore};
use cmdc_core::store::{atomic_write, cmd_ui_dir, read_capped};
use cmdc_core::task_store::TaskStore;
use cmdc_core::working_memory::WorkingMemory;
use cmdc_core::{audit, memory, memory_index, scheduler, snapshots, staging, workflows, workspace};
use eframe::egui::{self, RichText};
use serde_json::{json, Value};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, Sender, TryRecvError};
use std::sync::Arc;

const ACCENT: egui::Color32 = egui::Color32::from_rgb(0x6c, 0xb6, 0xff);
const OK_COLOR: egui::Color32 = egui::Color32::from_rgb(0x7f, 0xd0, 0x88);
const WARN_COLOR: egui::Color32 = egui::Color32::from_rgb(0xe6, 0xc0, 0x6a);
const ERR_COLOR: egui::Color32 = egui::Color32::from_rgb(0xf0, 0x76, 0x76);
const DIM: egui::Color32 = egui::Color32::from_rgb(0x8c, 0x93, 0x9e);

#[derive(Clone, Copy, PartialEq, Eq)]
enum View {
    Cockpit,
    Explorer,
    Search,
    Git,
    Sessions,
    Memory,
    Settings,
}

impl View {
    const ALL: [View; 7] = [
        View::Cockpit,
        View::Explorer,
        View::Search,
        View::Git,
        View::Sessions,
        View::Memory,
        View::Settings,
    ];
    fn label(self) -> &'static str {
        match self {
            View::Cockpit => "Cockpit",
            View::Explorer => "Explorer",
            View::Search => "Search",
            View::Git => "Git",
            View::Sessions => "Sessions",
            View::Memory => "Memory",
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
    term_output: String,
    term_input: String,
    term_rx: Option<Receiver<String>>,
    models_rx: Option<Receiver<Result<Vec<Value>, String>>>,
    show_terminal: bool,
    models: Vec<String>,
    providers: Value,
    max_turns: u32,
    budget_input: String,
    new_task_goal: String,
    new_task_priority: String,
    status: String,
    error: String,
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

pub fn run_gui(root: String, model: Option<String>, mode: Option<String>) -> eframe::Result<()> {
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
        Box::new(move |cc| Ok(Box::new(App::new(cc, root, model, mode)))),
    )
}

impl App {
    fn new(
        cc: &eframe::CreationContext<'_>,
        root: String,
        model: Option<String>,
        mode: Option<String>,
    ) -> App {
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
        let providers = agent_provider_status();
        App {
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
            term_output: String::new(),
            term_input: String::new(),
            term_rx: None,
            models_rx: None,
            show_terminal: false,
            models: default_models(),
            providers,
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
        }
    }

    fn save_settings(&self) {
        let data = json!({ "model": self.model, "mode": self.mode });
        if let Ok(text) = serde_json::to_string_pretty(&data) {
            let _ = atomic_write(&settings_path(&self.root), &text);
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
        let _ = memory::migrate_scope("project", &self.root, false);
        self.tabs.clear();
        self.active_tab = 0;
        self.current_session = None;
        self.chat.clear();
        self.pending_approval = None;
        self.active_run = None;
        self.git_diff_text.clear();
        self.refresh_tree();
        self.refresh_git();
        self.refresh_stages();
        self.refresh_memory();
        self.refresh_sessions();
        self.refresh_audit();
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
        let text = self.input.trim().to_string();
        if text.is_empty() {
            return;
        }
        self.input.clear();
        self.error.clear();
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
            .append_message(&sid, "user", &text, Default::default());
        self.session_store.save(&self.root);
        self.chat.push(ChatItem {
            kind: ChatKind::User,
            text: text.clone(),
        });
        let snapshot = self
            .active_tab()
            .map(|t| json!({ "filePath": t.path, "content": t.content }));
        let git = Some(self.git.clone());
        let run_id = format!("run-{}", base36(now_ms() as u64));
        let mode = self.mode.clone();
        self.spawn_agent(text, mode, history, snapshot, git, run_id, Some(sid), None);
    }

    fn active_tab(&self) -> Option<&Tab> {
        self.tabs.get(self.active_tab)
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
                GuiMsg::Approval(req) => self.pending_approval = Some(req),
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
                ui.monospace(RichText::new(format!("@@ -{} +{} @@", h.old_start, h.new_start)).color(DIM));
                for l in &h.lines {
                    if shown >= 300 {
                        ui.monospace(RichText::new("… diff truncated in the preview (apply/reject still uses the full stage)").color(DIM));
                        return;
                    }
                    shown += 1;
                    let color = match l.t {
                        '+' => OK_COLOR,
                        '-' => ERR_COLOR,
                        _ => DIM,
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
                        .color(ACCENT),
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
                ui.label(RichText::new(self.active_status()).color(DIM));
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
                        self.mode = m.to_string();
                        self.save_settings();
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
                ui.separator();
                ui.label(RichText::new(format!("provider: {}", self.provider_name())).color(DIM));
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
                    if ui.button(RichText::new("Stop").color(ERR_COLOR)).clicked() {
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
                        .color(DIM)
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
                            .color(WARN_COLOR)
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
                        .color(DIM)
                        .size(11.0),
                    );
                } else {
                    ui.label(RichText::new("git: not a repository").color(DIM).size(11.0));
                }
                ui.separator();
                if let Some(active) = &self.active_run {
                    ui.label(
                        RichText::new(format!("run: {}", active.run_id))
                            .color(ACCENT)
                            .size(11.0),
                    );
                } else if self.pending_approval.is_some() {
                    ui.label(
                        RichText::new("approval waiting")
                            .color(WARN_COLOR)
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
                    .color(DIM)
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
                let color = if over && !confirmed { ERR_COLOR } else { DIM };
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
                        .color(DIM)
                        .size(11.0),
                    );
                }
                if !self.error.is_empty() {
                    ui.separator();
                    ui.label(
                        RichText::new(cap_str(&self.error, 140))
                            .color(ERR_COLOR)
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
                        }
                        ui.add_space(2.0);
                    }
                });
                ui.add_space(10.0);
                ui.separator();
                ui.add_space(6.0);
                ui.vertical_centered(|ui| {
                    ui.label(RichText::new("mode").size(10.0).color(DIM));
                    ui.label(
                        RichText::new(self.mode.to_uppercase())
                            .size(13.0)
                            .strong()
                            .color(if self.mode == "yolo" {
                                WARN_COLOR
                            } else {
                                ACCENT
                            }),
                    );
                    ui.add_space(8.0);
                    if self.pending_approval.is_some() {
                        ui.label(
                            RichText::new("approval\nneeded")
                                .size(11.0)
                                .color(WARN_COLOR),
                        );
                    }
                });
            });
    }

    fn sidebar(&mut self, ui: &mut egui::Ui) {
        if self.view == View::Cockpit {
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
        ui.label(RichText::new(&self.root).size(11.0).color(DIM));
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
                    ui.label(RichText::new("No files in this workspace.").color(DIM));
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
                            .color(WARN_COLOR)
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
                        ui.label(RichText::new("No content matches (bounded scan).").color(DIM));
                    }
                } else {
                    for f in self.search_files.clone() {
                        if ui.selectable_label(false, &f).clicked() {
                            self.open_file(&f);
                        }
                    }
                    if self.search_files.is_empty() {
                        ui.label(RichText::new("No file matches (bounded scan).").color(DIM));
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
                .color(WARN_COLOR),
            );
            ui.label(
                RichText::new(
                    "The workspace is not assumed clean or dirty while git is unavailable.",
                )
                .size(11.0)
                .color(DIM),
            );
            return;
        }
        if !self
            .git
            .get("repo")
            .and_then(|v| v.as_bool())
            .unwrap_or(false)
        {
            ui.label(RichText::new("Not a git repository.").color(DIM));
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
                    ui.label(RichText::new("Working tree clean.").color(OK_COLOR));
                }
                for f in files {
                    let code = f["code"].as_str().unwrap_or("").to_string();
                    let path = f["path"].as_str().unwrap_or("").to_string();
                    ui.horizontal(|ui| {
                        ui.label(
                            RichText::new(format!("{:>2}", code))
                                .monospace()
                                .color(WARN_COLOR),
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
                                    OK_COLOR
                                } else if line.starts_with('-') && !line.starts_with("---") {
                                    ERR_COLOR
                                } else if line.starts_with("@@") {
                                    ACCENT
                                } else {
                                    DIM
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
                    ui.label(RichText::new("Recent commits").size(11.0).color(DIM));
                    for c in commits {
                        ui.label(
                            RichText::new(format!(
                                "{}  {}",
                                c["hash"].as_str().unwrap_or(""),
                                cap_str(c["subject"].as_str().unwrap_or(""), 60)
                            ))
                            .size(11.0)
                            .color(DIM),
                        );
                    }
                }
            });
    }

    fn sessions_ui(&mut self, ui: &mut egui::Ui) {
        ui.horizontal(|ui| {
            ui.heading("Sessions");
            if ui.button("+ New").clicked() {
                self.new_chat();
            }
        });
        ui.separator();
        let now = now_ms();
        let mut action: Option<(String, String)> = None;
        egui::ScrollArea::vertical()
            .auto_shrink([false, false])
            .show(ui, |ui| {
                if self.sessions.is_empty() {
                    ui.label(
                        RichText::new("No sessions yet — send a message to create one.").color(DIM),
                    );
                }
                for s in self.sessions.clone() {
                    let id = s["id"].as_str().unwrap_or("").to_string();
                    let title = s["title"].as_str().unwrap_or("Untitled").to_string();
                    let mode = s["mode"].as_str().unwrap_or("").to_string();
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
                    ui.horizontal_wrapped(|ui| {
                        if ui
                            .selectable_label(
                                selected,
                                format!("{}  · {}  · {}", cap_str(&title, 46), mode, age),
                            )
                            .clicked()
                        {
                            action = Some(("load".into(), id.clone()));
                        }
                        if ui
                            .small_button("×")
                            .on_hover_text("Delete session")
                            .clicked()
                        {
                            action = Some(("delete".into(), id.clone()));
                        }
                    });
                }
            });
        if let Some((kind, id)) = action {
            match kind.as_str() {
                "load" => self.load_session(&id),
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
            .color(DIM),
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
            ui.label(RichText::new("Search results").size(11.0).color(DIM));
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
                    ui.label(RichText::new("No memory records yet.").color(DIM));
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
                                    .color(ACCENT),
                            );
                            ui.label(RichText::new(id.clone()).size(10.0).color(DIM));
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
                .color(DIM)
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
                        OK_COLOR
                    } else {
                        WARN_COLOR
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
                .color(DIM),
            );
        }
        ui.label(RichText::new("Keys are read from the environment or ~/.commandcode/auth.json and are never shown or stored by this app.").size(10.0).color(DIM));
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
                    .color(DIM)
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
        ui.label(RichText::new("Plan mode never edits or runs shell. Agent mode asks before edits and shell commands. YOLO applies edits and commands immediately.").size(10.0).color(DIM));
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
                    .color(if p.exists() { DIM } else { WARN_COLOR }),
            );
        }
        ui.separator();
        ui.label(
            RichText::new(format!("Workspace: {}", self.root))
                .size(11.0)
                .color(DIM),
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
            _ => self.editor_ui(ui),
        });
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
                    .color(WARN_COLOR)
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
                                if ui.button(RichText::new("Apply").color(OK_COLOR)).clicked() {
                                    to_apply = Some(id.clone());
                                }
                                if ui
                                    .button(RichText::new("Reject").color(ERR_COLOR))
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
                ui.label(RichText::new("No file open").size(20.0).color(DIM));
                ui.add_space(6.0);
                ui.label(RichText::new("Pick a file in Explorer or Search. Use the agent panel on the right to ask for changes.").color(DIM));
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
            ui.label(RichText::new(&self.tabs[idx].path).color(DIM).size(11.0));
            if ui
                .add_enabled(
                    dirty,
                    egui::Button::new(RichText::new("Save").color(OK_COLOR)),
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
                        .color(WARN_COLOR)
                        .size(11.0),
                );
            }
        });
        ui.separator();
        let content_before = self.tabs[idx].content.clone();
        let tab = &mut self.tabs[idx];
        egui::ScrollArea::both()
            .id_salt("editor-scroll")
            .auto_shrink([false, false])
            .show(ui, |ui| {
                ui.add(
                    egui::TextEdit::multiline(&mut tab.content)
                        .font(egui::TextStyle::Monospace)
                        .code_editor()
                        .desired_width(f32::INFINITY)
                        .desired_rows(30),
                );
            });
        // auto-dirty is derived; nothing else needed (content compared above)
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
            ui.label(RichText::new("Tasks, runs, usage budget, workflows, audit trail and context snapshots.").color(DIM).size(11.0));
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
                if ui.button(RichText::new("Run ready").color(OK_COLOR)).on_hover_text("Dispatch the next ready task (serial)").clicked() {
                    self.pump_queue();
                }
            });
            ui.add_space(4.0);
            let tasks = self.task_store.list_tasks();
            let mut action: Option<(String, String)> = None;
            if tasks.is_empty() {
                ui.label(RichText::new("No tasks yet. Add a goal above, then Run ready.").color(DIM));
            }
            for t in tasks {
                let id = t["id"].as_str().unwrap_or("").to_string();
                let title = t["title"].as_str().unwrap_or("").to_string();
                let status = t["status"].as_str().unwrap_or("draft").to_string();
                let deps: Vec<String> = t.get("dependencies").and_then(|d| d.as_array()).map(|a| a.iter().filter_map(|x| x.as_str().map(|s| s.to_string())).collect()).unwrap_or_default();
                let run = t["assignedRunId"].as_str().unwrap_or("");
                let color = match status.as_str() {
                    "done" => OK_COLOR,
                    "failed" | "blocked" => ERR_COLOR,
                    "running" => ACCENT,
                    "queued" | "ready" => WARN_COLOR,
                    _ => DIM,
                };
                ui.group(|ui| {
                    ui.horizontal_wrapped(|ui| {
                        ui.label(RichText::new(id.clone()).monospace().size(11.0).color(DIM));
                        ui.label(RichText::new(status.to_uppercase()).size(11.0).color(color).strong());
                        ui.label(RichText::new(cap_str(&title, 90)).strong());
                        if !deps.is_empty() {
                            ui.label(RichText::new(format!("deps: {}", deps.join(", "))).size(10.0).color(DIM));
                        }
                        if !run.is_empty() {
                            ui.label(RichText::new(format!("run: {}", run)).size(10.0).color(DIM));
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
                ui.label(RichText::new("No runs yet.").color(DIM));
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
                    "done" => OK_COLOR,
                    "failed" | "cancelled" => ERR_COLOR,
                    "running" | "starting" => ACCENT,
                    _ => DIM,
                };
                ui.horizontal_wrapped(|ui| {
                    ui.label(RichText::new(id).monospace().size(11.0).color(DIM));
                    ui.label(RichText::new(st).size(11.0).color(color).strong());
                    ui.label(RichText::new(format!("{} · {} · {}", tid, engine, mode)).size(11.0).color(DIM));
                    ui.label(RichText::new(format!("{} tokens", tokens)).size(11.0).color(DIM));
                    if !r["failureReason"].is_null() && !r["failureReason"].as_str().unwrap_or("").is_empty() {
                        ui.label(RichText::new(cap_str(r["failureReason"].as_str().unwrap_or(""), 80)).size(11.0).color(ERR_COLOR));
                    }
                });
            }
            ui.label(RichText::new(format!("total: {:.0} tokens (prompt {:.0}, completion {:.0}) across {} run(s)", total_tokens, total_prompt, total_completion, runs.len())).size(11.0).color(DIM));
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
                    ui.label(RichText::new("not confirmed").color(ERR_COLOR).size(11.0));
                    if ui.button("Confirm budget").clicked() {
                        self.task_store.confirm_budget();
                        self.status = "Budget confirmed.".into();
                        audit::append(&self.root, "budget.confirmed", "user", "Usage budget confirmed", None);
                        self.refresh_audit();
                        self.pump_queue();
                    }
                } else if th > 0 {
                    ui.label(RichText::new("confirmed").color(OK_COLOR).size(11.0));
                }
            });

            ui.add_space(10.0);
            ui.separator();

            /* ---- workflows palette ---- */
            ui.label(RichText::new("Workflows").strong().size(14.0));
            ui.label(RichText::new("Typed workflows (from the shared registry). Read-only inspection workflows run here; task workflows use the queue above.").size(10.0).color(DIM));
            for w in workflows::list_workflows() {
                let id = w["id"].as_str().unwrap_or("");
                let desc = w["description"].as_str().unwrap_or("");
                let runnable = w["runnable"].as_bool().unwrap_or(false);
                ui.horizontal_wrapped(|ui| {
                    ui.label(RichText::new(id).monospace().size(11.0).color(ACCENT));
                    ui.label(RichText::new(format!("{}  [{}]", desc, if runnable { "runnable" } else { "needs wiring" })).size(11.0).color(DIM));
                });
            }

            ui.add_space(10.0);
            ui.separator();

            /* ---- snapshots ---- */
            ui.label(RichText::new("Context snapshots").strong().size(14.0));
            let snaps = snapshots::list(&self.root, None, None, 12);
            if snaps.is_empty() {
                ui.label(RichText::new("No snapshots yet — one is recorded for each run.").color(DIM));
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
                        ui.monospace(RichText::new(text).size(11.0).color(DIM));
                    });
            }

            ui.add_space(10.0);
            ui.separator();

            /* ---- audit ---- */
            ui.horizontal(|ui| {
                ui.label(RichText::new("Audit trail").strong().size(14.0));
                if ui.small_button("⟳").clicked() {
                    self.refresh_audit();
                }
            });
            if self.audit_entries.is_empty() {
                ui.label(RichText::new("No audit entries yet.").color(DIM));
            }
            for e in self.audit_entries.iter().take(40) {
                ui.horizontal_wrapped(|ui| {
                    ui.label(RichText::new(fmt_time(e["ts"].as_i64().unwrap_or(0))).size(10.0).color(DIM));
                    ui.label(RichText::new(e["kind"].as_str().unwrap_or("")).monospace().size(11.0).color(ACCENT));
                    ui.label(RichText::new(format!("[{}]", e["actor"].as_str().unwrap_or(""))).size(10.0).color(DIM));
                    ui.label(RichText::new(cap_str(e["summary"].as_str().unwrap_or(""), 140)).size(11.0));
                });
            }
        });
    }

    /* ---------------- UI: agent panel ---------------- */

    fn agent_panel(&mut self, ui: &mut egui::Ui) {
        egui::Panel::right("agent-panel").resizable(true).default_size(400.0).min_size(320.0).show(ui, |ui| {
            ui.add_space(6.0);
            ui.horizontal(|ui| {
                ui.label(RichText::new("Agent").strong().size(15.0).color(ACCENT));
                let title = self
                    .current_session
                    .as_ref()
                    .and_then(|id| self.session_store.get(id))
                    .map(|s| s.title.clone())
                    .unwrap_or_else(|| "New chat".into());
                ui.label(RichText::new(format!("· {}", cap_str(&title, 40))).color(DIM).size(11.0));
                if self.running {
                    ui.spinner();
                }
            });
            ui.separator();
            let mut approve: Option<bool> = None;
            egui::ScrollArea::vertical().auto_shrink([false, false]).stick_to_bottom(true).id_salt("chat-scroll").show(ui, |ui| {
                if self.chat.is_empty() {
                    ui.label(RichText::new("Ask the agent to inspect, explain or change the workspace. Edits and shell commands are staged and need approval in Agent mode.").color(DIM));
                }
                for item in &self.chat {
                    match item.kind {
                        ChatKind::User => {
                            ui.label(RichText::new("You").size(11.0).color(ACCENT).strong());
                            ui.label(RichText::new(&item.text));
                        }
                        ChatKind::Assistant => {
                            ui.label(RichText::new("Command Code").size(11.0).color(OK_COLOR).strong());
                            ui.label(RichText::new(&item.text));
                        }
                        ChatKind::Streaming => {
                            ui.label(RichText::new("Command Code").size(11.0).color(OK_COLOR).strong());
                            ui.label(RichText::new(&item.text));
                        }
                        ChatKind::Tool => {
                            ui.label(RichText::new(&item.text).monospace().size(11.0).color(DIM));
                        }
                        ChatKind::Info => {
                            ui.label(RichText::new(&item.text).size(11.0).color(DIM).italics());
                        }
                        ChatKind::Error => {
                            ui.label(RichText::new(&item.text).size(11.0).color(ERR_COLOR));
                        }
                    }
                    ui.add_space(4.0);
                }
                // pending approval card
                if let Some(req) = self.pending_approval.clone() {
                    ui.separator();
                    ui.group(|ui| {
                        ui.label(RichText::new(format!("Approval needed — {}", req.summary)).color(WARN_COLOR).strong());
                        if req.kind == "edit" {
                            let before = req.before.clone().unwrap_or_default();
                            let after = req.after.clone().unwrap_or_default();
                            App::draw_diff(ui, &before, &after);
                        }
                        if let Some(cmd) = &req.command {
                            ui.monospace(RichText::new(cmd).color(WARN_COLOR).size(11.0));
                        }
                        ui.horizontal(|ui| {
                            if ui.button(RichText::new("Approve").color(OK_COLOR)).clicked() {
                                approve = Some(true);
                            }
                            if ui.button(RichText::new("Deny").color(ERR_COLOR)).clicked() {
                                approve = Some(false);
                            }
                        });
                    });
                }
            });
            if let Some(yes) = approve {
                if let Some(tx) = &self.decision_tx {
                    let _ = tx.send(if yes { Decision::Approved } else { Decision::Denied("denied by user".into()) });
                }
                if !yes {
                    self.chat.push(ChatItem { kind: ChatKind::Info, text: "You denied the request.".into() });
                }
                self.pending_approval = None;
                ui.ctx().request_repaint();
            }
            ui.separator();
            // input
            let pressed = ui.input_mut(|i| i.consume_key(egui::Modifiers::COMMAND, egui::Key::Enter));
            let resp = ui.add(
                egui::TextEdit::multiline(&mut self.input)
                    .hint_text("Describe what you want… (Ctrl+Enter to send)")
                    .desired_rows(4)
                    .desired_width(f32::INFINITY),
            );
            ui.horizontal(|ui| {
                let send_clicked = ui.add_enabled(!self.running, egui::Button::new(RichText::new("Send").color(ACCENT))).clicked();
                if self.running {
                    if ui.button(RichText::new("Stop").color(ERR_COLOR)).clicked() {
                        self.request_cancel();
                    }
                    ui.label(RichText::new(self.status.clone()).size(10.0).color(DIM));
                } else {
                    ui.label(RichText::new(format!("mode: {} · provider: {}", self.mode, self.provider_name())).size(10.0).color(DIM));
                }
                let send = send_clicked || (pressed && !self.running);
                if send {
                    self.send_chat();
                    resp.request_focus();
                }
            });
            if let Some(u) = &self.last_usage {
                ui.label(RichText::new(format!("last run usage: {} tokens", u.get("total_tokens").and_then(|v| v.as_f64()).unwrap_or(0.0))).size(10.0).color(DIM));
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
                        .color(DIM),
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
                                    .color(DIM)
                                    .size(11.0),
                            );
                        }
                        ui.monospace(RichText::new(&self.term_output).size(11.0));
                    });
                ui.horizontal(|ui| {
                    ui.label(RichText::new("PS>").monospace().color(ACCENT));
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
                        .color(DIM),
                );
                ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
                    let (th, conf) = self.task_store.get_budget();
                    if th > 0 && !conf {
                        ui.label(
                            RichText::new("budget needs confirmation")
                                .size(11.0)
                                .color(ERR_COLOR),
                        );
                    }
                    ui.label(
                        RichText::new(format!("v{}", env!("CARGO_PKG_VERSION")))
                            .size(11.0)
                            .color(DIM),
                    );
                    ui.label(
                        RichText::new(format!(
                            "{} files",
                            self.tree.get("nodes").and_then(|n| n.as_u64()).unwrap_or(0)
                        ))
                        .size(11.0)
                        .color(DIM),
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
        self.poll_agent(&ctx);
        self.poll_side_channels();
        // keyboard: Ctrl+S saves the active tab
        if self.view != View::Cockpit {
            let save = ui.input_mut(|i| i.consume_key(egui::Modifiers::COMMAND, egui::Key::S));
            if save && !self.tabs.is_empty() {
                let i = self.active_tab.min(self.tabs.len() - 1);
                self.save_tab(i);
            }
        }
        self.top_bar(ui);
        self.command_strip(ui);
        self.terminal_panel(ui);
        self.status_bar(ui);
        self.rail(ui);
        self.sidebar(ui);
        self.agent_panel(ui);
        self.central(ui);
        if self.running {
            ui.ctx()
                .request_repaint_after(std::time::Duration::from_millis(100));
        }
    }
}
