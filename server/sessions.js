'use strict';
/* UI sessions — versioned storage (v2) with migration.
 *
 * v2 session: {id, title, mode, model, root, parentId, worktree, cliSessionId,
 *              createdAt, updatedAt, pinned, version:2,
 *              messages:[{role,content,ts,...}], timeline:[...], summary, checkpoints:[]}
 * v1 files (no `version` field, messages only) migrate transparently on load:
 * messages preserved, timeline=[] , summary=null.
 *
 * Timeline entries are append-only run records (context-built, tool-start/end,
 * edit-proposed/applied, approval-*, run-done...). Bounded: last 2000 entries.
 */

const fs = require('fs');
const path = require('path');
const ws = require('./workspace');

const sessions = new Map();
let seq = 0;
const STORE_VERSION = 2;

function storePath(root) { return path.join(root, '.cmd-ui', 'sessions.json'); }
function migrate(s) {
  if (!s || typeof s !== 'object') return null;
  if (s.version === STORE_VERSION) {
    if (!Array.isArray(s.messages)) s.messages = [];
    if (!Array.isArray(s.timeline)) s.timeline = [];
    return s;
  }
  // v1 → v2
  return {
    ...s,
    version: STORE_VERSION,
    messages: Array.isArray(s.messages) ? s.messages : [],
    timeline: Array.isArray(s.timeline) ? s.timeline : [],
    summary: s.summary || null,
    checkpoints: Array.isArray(s.checkpoints) ? s.checkpoints : [],
  };
}
function load(root) {
  flushPersist(); // reloading is a durability boundary: drain pending writes first
  try {
    const raw = require('./helpers').readTextCapped(storePath(root), 32 * 1024 * 1024);
    if (!raw) { sessions.clear(); return; }
    const parsed = JSON.parse(raw);
    const arr = parsed && parsed.version === STORE_VERSION && Array.isArray(parsed.sessions)
      ? parsed.sessions
      : (Array.isArray(parsed) ? parsed : []);
    sessions.clear();
    for (const s0 of arr) { const s = migrate(s0); if (s && s.id) sessions.set(s.id, s); }
  } catch (_) {}
}
function persist(root) {
  try {
    const dir = path.join(root, '.cmd-ui');
    fs.mkdirSync(dir, { recursive: true });
    const data = { version: STORE_VERSION, savedAt: Date.now(), sessions: [...sessions.values()].slice(-60) };
    const tmp = storePath(root) + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tmp, storePath(root));
    lastPersistAt = Date.now();
  } catch (_) {}
}
/* Coalesced persist for hot paths (append / appendTimeline fire per event;
 * a whole-store rewrite per call is quadratic IO on long sessions).
 * Writes immediately when >=250ms since the last one, else trails by timer.
 * Structural ops (create/remove/rename/fork) still persist synchronously.
 * flushPersist() drains on shutdown — crash window <=250ms of chat state. */
let lastPersistAt = 0;
let persistTimer = null;
let persistTimerRoot = null;
function schedulePersist(root) {
  const now = Date.now();
  if (now - lastPersistAt >= 250) { persist(root); return; }
  persistTimerRoot = root;
  if (persistTimer) return;
  persistTimer = setTimeout(() => {
    persistTimer = null;
    if (persistTimerRoot) { const r = persistTimerRoot; persistTimerRoot = null; persist(r); }
  }, 260);
  if (persistTimer.unref) persistTimer.unref();
}
function flushPersist() {
  if (persistTimer) { clearTimeout(persistTimer); persistTimer = null; }
  if (persistTimerRoot) { const r = persistTimerRoot; persistTimerRoot = null; persist(r); }
}

function cappedTitle(t) { const s = String(t || ''); return s.length > 200 ? s.slice(0, 200) : s; }
function cappedContent(c) {
  const s = String(c == null ? '' : c);
  return s.length > 200000 ? s.slice(0, 200000) + '\n[…truncated ' + (s.length - 200000) + ' chars…]' : s;
}

function newSession(root, opts = {}) {
  const id = 's' + Date.now().toString(36) + '-' + (++seq);
  const s = {
    id,
    version: STORE_VERSION,
    title: cappedTitle(opts.title || 'Untitled session'),
    mode: opts.mode || 'agent',
    model: opts.model || null,
    root,
    parentId: opts.parentId || null,
    worktree: opts.worktree || null,
    cliSessionId: opts.cliSessionId || null,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    messages: opts.messages ? JSON.parse(JSON.stringify(opts.messages)) : [],
    timeline: opts.timeline ? JSON.parse(JSON.stringify(opts.timeline)) : [],
    summary: opts.summary || null,
    checkpoints: opts.checkpoints ? JSON.parse(JSON.stringify(opts.checkpoints)) : [],
    pinned: !!opts.pinned,
  };
  sessions.set(id, s);
  persist(root);
  return s;
}

function get(id) { return sessions.get(id) || null; }
function summaryOf(s) {
  return {
    id: s.id, title: s.title, mode: s.mode, model: s.model, parentId: s.parentId,
    worktree: s.worktree, cliSessionId: s.cliSessionId, updatedAt: s.updatedAt,
    createdAt: s.createdAt, pinned: !!s.pinned, version: s.version || 1,
    msgCount: (s.messages || []).length, timelineCount: (s.timeline || []).length,
    hasSummary: !!s.summary,
  };
}
function list(root) {
  return [...sessions.values()]
    .filter((s) => !root || s.root === root)
    .sort((a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0) || b.updatedAt - a.updatedAt)
    .map(summaryOf);
}
function append(id, msg) {
  const s = sessions.get(id);
  if (!s) return null;
  // Per-message bound (symmetric with the 200K prompt cap): assistant final
  // text is model output and previously persisted unbounded; truncation is
  // marked, never silent. Count stays unbounded by design — compaction
  // bounds the model view, messages remain the faithful restore source.
  if (msg && typeof msg.content === 'string') msg = { ...msg, content: cappedContent(msg.content) };
  s.messages.push(msg);
  s.updatedAt = Date.now();
  schedulePersist(s.root);
  return s;
}
function appendTimeline(id, entries) {
  const s = sessions.get(id);
  if (!s) return null;
  if (!Array.isArray(s.timeline)) s.timeline = [];
  for (const e of entries || []) s.timeline.push(e);
  if (s.timeline.length > 2000) s.timeline = s.timeline.slice(-2000);
  s.updatedAt = Date.now();
  schedulePersist(s.root);
  return s;
}
function setSummary(id, summary) {
  const s = sessions.get(id);
  if (!s) return null;
  s.summary = summary;
  s.updatedAt = Date.now();
  schedulePersist(s.root);
  return s;
}
function addCheckpointRef(id, checkpointId) {
  const s = sessions.get(id);
  if (!s) return null;
  if (!Array.isArray(s.checkpoints)) s.checkpoints = [];
  s.checkpoints.push(checkpointId);
  schedulePersist(s.root);
  return s;
}
function rename(id, title) {
  const s = sessions.get(id);
  if (!s) return null;
  s.title = cappedTitle(title || s.title);
  s.updatedAt = Date.now();
  persist(s.root);
  return s;
}
function setPinned(id, pinned) {
  const s = sessions.get(id);
  if (!s) return null;
  s.pinned = !!pinned;
  persist(s.root);
  return s;
}
function remove(id) {
  const s = sessions.get(id);
  if (!s) return false;
  sessions.delete(id);
  persist(s.root);
  return true;
}
async function fork(id, opts = {}) {
  const src = sessions.get(id);
  if (!src) throw new Error('session not found');
  let worktree = null;
  if (opts.worktree) {
    const probe = await ws.gitProbe(src.root);
    if (probe === null) throw new Error('worktree fork needs git, but git is unavailable or failed to run here (check PATH: git)');
    if (!probe) throw new Error('worktree fork needs a git repository (this workspace is not one)');
    worktree = await ws.gitWorktreeAdd(src.root, opts.worktreeName || ('fork-' + Date.now().toString(36)));
  }
  const s = newSession(worktree ? worktree.path : src.root, {
    title: (opts.title || src.title + ' (fork)'),
    mode: opts.mode || src.mode,
    model: opts.model || src.model,
    parentId: src.id,
    worktree,
    cliSessionId: src.cliSessionId,
    messages: src.messages,
    timeline: src.timeline,
    summary: src.summary,
    checkpoints: src.checkpoints,
    pinned: src.pinned,
  });
  return s;
}

/* Rolling summary for history compaction: keep system + last N, summarize older.
 * Invariant: NOTHING is silently dropped. If a stored summary covers only
 * part of the head (it went stale — head grew since it was written), the
 * uncovered middle is appended verbatim (truncated per-message) after the
 * summary text instead of falling into a gap between summary and tail. */
function compactHistory(session, keepTail = 12) {
  const msgs = (session.messages || []).filter((m) => m.role === 'user' || m.role === 'assistant');
  if (msgs.length <= keepTail + 2) return msgs;
  const head = msgs.slice(0, msgs.length - keepTail);
  const tail = msgs.slice(-keepTail);
  let summaryText;
  if (session.summary && session.summary.text) {
    const covered = typeof session.summary.coversCount === 'number' ? session.summary.coversCount : head.length;
    const middle = head.slice(Math.max(0, covered));
    summaryText = session.summary.text;
    if (middle.length) {
      summaryText += '\n---\nSince that summary:\n' + middle.map((m) => (m.role === 'user' ? 'User: ' : 'Assistant: ') + String(m.content || '').slice(0, 300)).join('\n');
    }
  } else {
    summaryText = head.map((m) => (m.role === 'user' ? 'User: ' : 'Assistant: ') + String(m.content || '').slice(0, 300)).join('\n');
  }
  return [
    { role: 'system', content: 'Summary of earlier conversation:\n' + summaryText },
    ...tail.map((m) => ({ role: m.role, content: String(m.content || '').slice(0, 6000) })),
  ];
}

module.exports = {
  newSession, get, list, append, appendTimeline, setSummary, addCheckpointRef,
  rename, setPinned, remove, fork, load, persist, flushPersist, migrate, compactHistory, STORE_VERSION,
  storePath, _sessions: sessions,
};
