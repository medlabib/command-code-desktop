//! Versioned UI sessions (v2) with bounded messages/timeline and
//! history compaction for the model view.

use crate::jsutil::{cap_str, js_len, now_ms};
use crate::store::{atomic_write, cmd_ui_dir, read_capped};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::path::Path;

pub const STORE_VERSION: u32 = 2;
pub const MAX_SESSIONS: usize = 60;
pub const MAX_MESSAGE_CHARS: usize = 200_000;
pub const MAX_TIMELINE: usize = 2000;
const READ_CAP: u64 = 32 * 1024 * 1024;

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
pub struct Message {
    pub role: String,
    pub content: String,
    #[serde(default)]
    pub ts: i64,
    #[serde(flatten, default)]
    pub extra: Map<String, Value>,
}

impl Message {
    pub fn new(role: &str, content: &str) -> Message {
        Message {
            role: role.to_string(),
            content: content.to_string(),
            ts: now_ms(),
            extra: Map::new(),
        }
    }
    pub fn to_value(&self) -> Value {
        let mut o = self.extra.clone();
        o.insert("role".into(), json!(self.role));
        o.insert("content".into(), json!(self.content));
        o.insert("ts".into(), json!(self.ts));
        Value::Object(o)
    }
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Session {
    pub id: String,
    #[serde(default = "default_version")]
    pub version: u32,
    #[serde(default)]
    pub title: String,
    #[serde(default = "default_mode")]
    pub mode: String,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub root: String,
    #[serde(default)]
    pub parent_id: Option<String>,
    #[serde(default)]
    pub worktree: Option<Value>,
    #[serde(default)]
    pub cli_session_id: Option<String>,
    #[serde(default)]
    pub created_at: i64,
    #[serde(default)]
    pub updated_at: i64,
    #[serde(default)]
    pub pinned: bool,
    #[serde(default)]
    pub messages: Vec<Message>,
    #[serde(default)]
    pub timeline: Vec<Value>,
    #[serde(default)]
    pub summary: Option<Value>,
    #[serde(default)]
    pub checkpoints: Vec<String>,
}

fn default_version() -> u32 {
    STORE_VERSION
}
fn default_mode() -> String {
    "agent".into()
}

#[derive(Debug, Default)]
pub struct SessionStore {
    pub sessions: Vec<Session>,
    pub last_error: Option<String>,
}

pub fn store_path(root: &str) -> std::path::PathBuf {
    cmd_ui_dir(root).join("sessions.json")
}

fn capped_title(t: &str) -> String {
    cap_str(t, 200)
}

fn capped_content(c: &str) -> String {
    let len = js_len(c);
    if len > MAX_MESSAGE_CHARS {
        format!(
            "{}\n[…truncated {} chars…]",
            cap_str(c, MAX_MESSAGE_CHARS),
            len - MAX_MESSAGE_CHARS
        )
    } else {
        c.to_string()
    }
}

impl SessionStore {
    pub fn load(root: &str) -> SessionStore {
        let mut store = SessionStore::default();
        let Some(raw) = read_capped(&store_path(root), READ_CAP) else {
            return store;
        };
        let parsed: Value = match serde_json::from_str(&raw) {
            Ok(v) => v,
            Err(e) => {
                store.last_error = Some(e.to_string());
                return store;
            }
        };
        let arr = if parsed.get("version").and_then(|v| v.as_u64()) == Some(2) {
            parsed
                .get("sessions")
                .and_then(|s| s.as_array())
                .cloned()
                .unwrap_or_default()
        } else if let Some(arr) = parsed.as_array() {
            arr.clone()
        } else {
            vec![]
        };
        for s in arr {
            if let Ok(mut session) = serde_json::from_value::<Session>(s) {
                if session.id.is_empty() {
                    continue;
                }
                session.version = STORE_VERSION;
                if session.root.is_empty() {
                    session.root = root.to_string();
                }
                if session.created_at == 0 {
                    session.created_at = now_ms();
                }
                if session.updated_at == 0 {
                    session.updated_at = session.created_at;
                }
                store.sessions.push(session);
            }
        }
        store
    }

    pub fn save(&self, root: &str) {
        let mut sorted: Vec<&Session> = self.sessions.iter().collect();
        sorted.sort_by_key(|s| s.updated_at);
        let keep: Vec<&Session> = sorted
            .iter()
            .rev()
            .take(MAX_SESSIONS)
            .rev()
            .copied()
            .collect();
        let data = json!({
            "version": STORE_VERSION,
            "savedAt": now_ms(),
            "sessions": keep,
        });
        if let Ok(text) = serde_json::to_string_pretty(&data) {
            let _ = atomic_write(&store_path(root), &text);
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub fn new_session(
        &mut self,
        root: &str,
        title: &str,
        mode: &str,
        model: Option<&str>,
        parent_id: Option<&str>,
        worktree: Option<Value>,
        cli_session_id: Option<&str>,
    ) -> &Session {
        let now = now_ms();
        let id = format!(
            "s{}-{}",
            crate::jsutil::base36(now as u64),
            crate::jsutil::rand_hex(2)
        );
        let s = Session {
            id,
            version: STORE_VERSION,
            title: capped_title(if title.is_empty() {
                "Untitled session"
            } else {
                title
            }),
            mode: mode.to_string(),
            model: model.map(|m| m.to_string()),
            root: root.to_string(),
            parent_id: parent_id.map(|p| p.to_string()),
            worktree,
            cli_session_id: cli_session_id.map(|c| c.to_string()),
            created_at: now,
            updated_at: now,
            pinned: false,
            messages: vec![],
            timeline: vec![],
            summary: None,
            checkpoints: vec![],
        };
        self.sessions.push(s);
        self.sessions.last_mut().expect("just pushed")
    }

    pub fn get(&self, id: &str) -> Option<&Session> {
        self.sessions.iter().find(|s| s.id == id)
    }
    pub fn get_mut(&mut self, id: &str) -> Option<&mut Session> {
        self.sessions.iter_mut().find(|s| s.id == id)
    }
    pub fn remove(&mut self, id: &str) -> bool {
        let before = self.sessions.len();
        self.sessions.retain(|s| s.id != id);
        self.sessions.len() != before
    }
    pub fn rename(&mut self, id: &str, title: &str) -> bool {
        if let Some(s) = self.get_mut(id) {
            s.title = capped_title(title);
            s.updated_at = now_ms();
            true
        } else {
            false
        }
    }
    pub fn set_pinned(&mut self, id: &str, pinned: bool) -> bool {
        if let Some(s) = self.get_mut(id) {
            s.pinned = pinned;
            s.updated_at = now_ms();
            true
        } else {
            false
        }
    }
    pub fn append_message(
        &mut self,
        id: &str,
        role: &str,
        content: &str,
        extra: Map<String, Value>,
    ) -> bool {
        if let Some(s) = self.get_mut(id) {
            let capped = capped_content(content);
            s.messages.push(Message {
                role: role.to_string(),
                content: capped,
                ts: now_ms(),
                extra,
            });
            s.updated_at = now_ms();
            true
        } else {
            false
        }
    }
    pub fn append_timeline(&mut self, id: &str, entries: Vec<Value>) -> bool {
        if let Some(s) = self.get_mut(id) {
            s.timeline.extend(entries);
            if s.timeline.len() > MAX_TIMELINE {
                let drop = s.timeline.len() - MAX_TIMELINE;
                s.timeline.drain(0..drop);
            }
            s.updated_at = now_ms();
            true
        } else {
            false
        }
    }
    /// Fork a session into a new conversation (keeps messages, links to parent).
    pub fn fork(&mut self, root: &str, id: &str) -> Option<Session> {
        let src = self.get(id)?.clone();
        let now = now_ms();
        let new_id = format!(
            "s{}-{}",
            crate::jsutil::base36(now as u64),
            crate::jsutil::rand_hex(2)
        );
        let s = Session {
            id: new_id,
            version: STORE_VERSION,
            title: capped_title(&format!("Fork of {}", src.title)),
            mode: src.mode.clone(),
            model: src.model.clone(),
            root: root.to_string(),
            parent_id: Some(src.id.clone()),
            worktree: src.worktree.clone(),
            cli_session_id: None,
            created_at: now,
            updated_at: now,
            pinned: false,
            messages: src.messages.clone(),
            timeline: src.timeline.clone(),
            summary: src.summary.clone(),
            checkpoints: src.checkpoints.clone(),
        };
        self.sessions.push(s);
        let idx = self.sessions.len() - 1;
        self.save(root);
        Some(self.sessions[idx].clone())
    }

    /// Compact a session in place: fold older user/assistant messages into a
    /// rolling summary and keep the last `keep_tail` messages. Returns
    /// (removed_count, kept_count).
    pub fn compact(&mut self, root: &str, id: &str, keep_tail: usize) -> Option<(usize, usize)> {
        let s = self.get_mut(id)?;
        let hist_idx: Vec<usize> = s
            .messages
            .iter()
            .enumerate()
            .filter(|(_, m)| m.role == "user" || m.role == "assistant")
            .map(|(i, _)| i)
            .collect();
        if hist_idx.len() <= keep_tail + 2 {
            return Some((0, hist_idx.len()));
        }
        let split = hist_idx.len() - keep_tail;
        let head_idx = hist_idx[..split].to_vec();
        let text: String = head_idx
            .iter()
            .map(|&i| {
                let m = &s.messages[i];
                format!(
                    "{}: {}",
                    if m.role == "user" {
                        "User"
                    } else {
                        "Assistant"
                    },
                    cap_str(&m.content, 300)
                )
            })
            .collect::<Vec<_>>()
            .join("\n");
        let text = cap_str(&text, 16000);
        s.summary = Some(json!({ "text": text, "coversCount": split, "ts": now_ms() }));
        let before = s.messages.len();
        for &i in head_idx.iter().rev() {
            s.messages.remove(i);
        }
        s.updated_at = now_ms();
        let removed = before - s.messages.len();
        let kept = hist_idx.len() - split;
        self.save(root);
        Some((removed, kept))
    }

    pub fn list_summaries(&self, root: &str) -> Vec<Value> {
        let mut list: Vec<&Session> = self
            .sessions
            .iter()
            .filter(|s| root.is_empty() || s.root == root)
            .collect();
        list.sort_by(|a, b| {
            b.pinned
                .cmp(&a.pinned)
                .then(b.updated_at.cmp(&a.updated_at))
        });
        list.into_iter()
            .map(|s| {
                json!({
                    "id": s.id,
                    "title": s.title,
                    "mode": s.mode,
                    "model": s.model,
                    "parentId": s.parent_id,
                    "worktree": s.worktree,
                    "cliSessionId": s.cli_session_id,
                    "updatedAt": s.updated_at,
                    "createdAt": s.created_at,
                    "pinned": s.pinned,
                    "version": s.version,
                    "msgCount": s.messages.len(),
                    "timelineCount": s.timeline.len(),
                    "hasSummary": s.summary.is_some(),
                })
            })
            .collect()
    }
}

/// View of session history for the model: keep the last `keep_tail` user /
/// assistant messages and fold older ones into a marker summary. Nothing is
/// silently dropped: a stale summary's uncovered middle is appended verbatim.
pub fn compact_history(session: &Session, keep_tail: usize) -> Vec<Message> {
    let msgs: Vec<&Message> = session
        .messages
        .iter()
        .filter(|m| m.role == "user" || m.role == "assistant")
        .collect();
    let summary_text: Option<String> = session
        .summary
        .as_ref()
        .and_then(|s| s.get("text"))
        .map(|t| crate::jsutil::js_string(Some(t)))
        .filter(|t| !t.is_empty());
    let prefix = |m: &Message| -> String {
        let who = if m.role == "user" {
            "User: "
        } else {
            "Assistant: "
        };
        format!("{}{}", who, cap_str(&m.content, 300))
    };
    let summary_msg = |text: &str| Message {
        role: "system".into(),
        content: format!("Summary of earlier conversation:\n{}", cap_str(text, 16000)),
        ts: now_ms(),
        extra: Map::new(),
    };
    if msgs.len() <= keep_tail + 2 {
        let mut out = Vec::new();
        if let Some(t) = &summary_text {
            out.push(summary_msg(t));
        }
        out.extend(msgs.into_iter().cloned());
        return out;
    }
    let split = msgs.len() - keep_tail;
    let head = &msgs[..split];
    let tail = &msgs[split..];
    let text = match &summary_text {
        Some(t) => {
            let mut x = t.clone();
            if !head.is_empty() {
                x.push_str("\n---\nSince that summary:\n");
                x.push_str(
                    &head
                        .iter()
                        .map(|m| prefix(m))
                        .collect::<Vec<_>>()
                        .join("\n"),
                );
            }
            x
        }
        None => head
            .iter()
            .map(|m| prefix(m))
            .collect::<Vec<_>>()
            .join("\n"),
    };
    let mut out = vec![summary_msg(&text)];
    out.extend(tail.iter().map(|m| (*m).clone()));
    out
}
pub fn sessions_path(root: &str) -> std::path::PathBuf {
    store_path(root)
}

#[allow(dead_code)]
fn _unused(_: &Path) {}
