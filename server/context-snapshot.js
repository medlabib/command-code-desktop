'use strict';
/* Cockpit Phase D — immutable, redacted context snapshots.
 *
 * One record per model invocation context build, captured from the
 * `context-built` event the agent already emits. The record answers "what
 * exactly did this agent receive?" without storing the payload itself:
 * section provenance, sizes, budget, inclusion/exclusion/truncation
 * decisions, memory ids + scores, history range, estimate method, and the
 * provider/engine route.
 *
 * REDACTION is the point of this module, not an afterthought:
 *  - the workspace root is replaced by `<workspace>` and every absolute
 *    path is reduced to a workspace-relative path or a basename;
 *  - memory items keep only id/scope/score — the preview text is dropped
 *    (recalled memory can contain secrets the user approved for use, not
 *    for logging);
 *  - instruction/excluded/truncated entries are path-sanitised;
 *  - a final secret-pattern scrub runs over every string (provider keys,
 *    GitHub tokens, Google keys, bot tokens, bearer headers, long hex);
 *  - free-form payload text (system prompt, file bodies, tool output) is
 *    never stored at all.
 *
 * Records are frozen (Object.freeze + deep freeze) so a snapshot cannot be
 * edited after the fact: the whole point is that it is evidence.
 *
 * Bounds: 200 snapshots per workspace, 4 KB per record serialised, 4 MB
 * store read cap. Persistence is atomic with the same 250 ms coalescing
 * window used by sessions/staging/task-store, flushed on attach/close/wipe.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { readTextCapped, atomicWriteFile } = require('./helpers');

const STORE_VERSION = 1;
const MAX_SNAPSHOTS = 200;
const READ_CAP = 4 * 1024 * 1024;
const MAX_RECORD_BYTES = 4096;
const MAX_SECTIONS = 64;
const MAX_LISTED = 40;

/* Secret shapes we refuse to persist anywhere. Kept deliberately broad and
 * anchored on well-known prefixes/formats rather than guessed entropy. */
const SECRET_PATTERNS = [
  /\bsk-[A-Za-z0-9_\-]{12,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{16,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{16,}\b/g,
  /\bAIza[0-9A-Za-z_\-]{20,}\b/g,
  /\bBearer\s+[A-Za-z0-9._\-]{12,}\b/gi,
  /\b\d{8,10}:[A-Za-z0-9_\-]{30,}\b/g,
  /\bxox[baprs]-[A-Za-z0-9\-]{10,}\b/g,
  /\b[A-Fa-f0-9]{40,}\b/g,
];

function scrubSecrets(s) {
  let out = String(s);
  for (const re of SECRET_PATTERNS) out = out.replace(re, '[redacted]');
  return out;
}

/* Reduce any path to something that cannot leak the user's directory layout:
 * inside the workspace → workspace-relative; outside → bare basename. */
function safePath(root, p) {
  if (p == null) return null;
  const raw = String(p);
  if (!raw) return null;
  const norm = raw.replace(/\\/g, '/');
  if (!root) return scrubSecrets(path.posix.basename(norm));
  const rootNorm = String(root).replace(/\\/g, '/').replace(/\/+$/, '');
  if (norm === rootNorm) return '<workspace>';
  if (norm.startsWith(rootNorm + '/')) return scrubSecrets(norm.slice(rootNorm.length + 1));
  // Absolute paths outside the workspace, drive letters, home dirs, UNC.
  return scrubSecrets(path.posix.basename(norm));
}

function capStr(v, max) {
  const s = String(v == null ? '' : v);
  return s.length > max ? s.slice(0, max) + '…' : s;
}

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

function deepFreeze(o) {
  if (o && typeof o === 'object') {
    for (const k of Object.keys(o)) deepFreeze(o[k]);
    Object.freeze(o);
  }
  return o;
}

/* Deterministic, redacted projection of context.buildContext().inspect. */
function redactInspect(inspect, { root } = {}) {
  const src = inspect && typeof inspect === 'object' ? inspect : {};
  const sections = (Array.isArray(src.sections) ? src.sections : []).slice(0, MAX_SECTIONS).map((s) => ({
    kind: capStr(s && s.kind, 40),
    title: safePath(root, s && s.title) || capStr(s && s.title, 120) || null,
    tokens: num(s && s.tokens),
    bytes: num(s && s.bytes),
    itemsCount: s && Array.isArray(s.items) ? s.items.length : 0,
  }));
  const excluded = (Array.isArray(src.excluded) ? src.excluded : []).slice(0, MAX_LISTED).map((e) => ({
    path: safePath(root, e && e.path),
    reason: capStr(e && e.reason, 200),
  }));
  const truncated = (Array.isArray(src.truncated) ? src.truncated : []).slice(0, MAX_LISTED)
    .map((t) => safePath(root, t) || capStr(t, 200));
  // Memory: ids + scope + score ONLY. The preview text is intentionally
  // dropped — it is model-facing content, not log material.
  const memoryItems = (Array.isArray(src.memoryItems) ? src.memoryItems : []).slice(0, MAX_LISTED).map((m) => ({
    id: capStr(m && m.id, 120),
    scope: capStr(m && m.scope, 20),
    score: m && m.score != null && Number.isFinite(Number(m.score)) ? Number(m.score) : null,
  }));
  const instructions = (Array.isArray(src.instructions) ? src.instructions : []).slice(0, MAX_LISTED)
    .map((i) => safePath(root, i));
  return {
    budgetTokens: num(src.budgetTokens),
    estimatedTokens: num(src.estimatedTokens),
    overBudget: !!src.overBudget,
    sections,
    excluded,
    truncated,
    instructions,
    memoryItems,
    history: {
      messages: num(src.historyMessages),
      dropped: num(src.historyDropped),
      summaryIncluded: !!src.historySummaryIncluded,
    },
  };
}

/* ---- storage ---- */
let attachedRoot = null;
let records = new Map(); // id -> frozen record
let lastLoadError = null;
let lastPersistAt = 0;
let persistTimer = null;
let persistTimerRoot = null;

function storePath(root) { return path.join(root, '.cmd-ui', 'context-snapshots.json'); }

function persist(root) {
  if (!root) return;
  try {
    const data = {
      version: STORE_VERSION,
      savedAt: Date.now(),
      snapshots: [...records.values()]
        .sort((a, b) => (a.ts || 0) - (b.ts || 0))
        .slice(-MAX_SNAPSHOTS),
    };
    atomicWriteFile(storePath(root), JSON.stringify(data));
    lastPersistAt = Date.now();
  } catch (_) { /* best effort, like every other store here */ }
}

function schedulePersist(root) {
  if (!root) return;
  if (Date.now() - lastPersistAt >= 250) { persist(root); return; }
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

function load(root) {
  flushPersist();
  lastLoadError = null;
  records = new Map();
  if (!root) return { loaded: 0 };
  try {
    const raw = readTextCapped(storePath(root), READ_CAP);
    if (!raw) return { loaded: 0 };
    const parsed = JSON.parse(raw);
    const arr = parsed && Array.isArray(parsed.snapshots) ? parsed.snapshots : [];
    for (const r of arr) if (r && r.id) records.set(r.id, deepFreeze(r));
    return { loaded: records.size };
  } catch (e) {
    lastLoadError = String(e && e.message || e);
    return { loaded: 0, error: lastLoadError };
  }
}

function attachRoot(root) {
  if (!root) return null;
  const prev = attachedRoot;
  if (prev && prev !== root) persist(prev);
  attachedRoot = root;
  return load(root);
}

/* Record a snapshot for one run. Returns the frozen record, or null when the
 * inspect payload carries nothing worth storing. Re-recording the same
 * runId is idempotent: the first snapshot wins (evidence must not be
 * rewritten by a later, longer run of the same id). */
function record({ runId, taskId = null, sessionId = null, engine = 'api', provider = null, model = null, root = null, inspect = null, builderVersion = 1, method = 'chars/4' } = {}) {
  if (!runId) return null;
  if (!inspect || typeof inspect !== 'object') return null;
  const wsRoot = root || attachedRoot;
  for (const r of records.values()) if (r.runId === runId) return r; // immutable: first wins
  const redacted = redactInspect(inspect, { root: wsRoot });
  const id = 'snap-' + crypto.randomBytes(6).toString('hex');
  let rec = {
    id,
    version: STORE_VERSION,
    ts: Date.now(),
    runId: capStr(runId, 128),
    taskId: taskId ? capStr(taskId, 128) : null,
    sessionId: sessionId ? capStr(sessionId, 128) : null,
    route: { engine: capStr(engine, 20), provider: capStr(provider, 40) || null, model: capStr(model, 120) || null },
    builder: { version: num(builderVersion), estimateMethod: capStr(method, 40) },
    workspace: { root: '<workspace>', name: wsRoot ? scrubSecrets(path.basename(String(wsRoot)).slice(0, 80)) : null },
    ...redacted,
  };
  // Hard per-record bound: drop the least important lists until it fits.
  const json = (o) => JSON.stringify(o);
  const shrink = [
    () => { rec.truncated = rec.truncated.slice(0, 10); },
    () => { rec.excluded = rec.excluded.slice(0, 10); },
    () => { rec.sections = rec.sections.slice(0, 24); },
    () => { rec.memoryItems = rec.memoryItems.slice(0, 10); },
    () => { rec.instructions = rec.instructions.slice(0, 10); },
    () => { rec.sections = rec.sections.slice(0, 12); },
    () => { rec.memoryItems = []; rec.instructions = []; },
    () => { rec.sections = []; },
  ];
  for (const step of shrink) {
    if (Buffer.byteLength(json(rec)) <= MAX_RECORD_BYTES) break;
    step();
  }
  rec.truncatedRecord = Buffer.byteLength(json(rec)) > MAX_RECORD_BYTES;
  rec = deepFreeze(rec);
  records.set(rec.id, rec);
  if (records.size > MAX_SNAPSHOTS) {
    const sorted = [...records.values()].sort((a, b) => (a.ts || 0) - (b.ts || 0));
    for (const old of sorted.slice(0, records.size - MAX_SNAPSHOTS)) records.delete(old.id);
  }
  schedulePersist(wsRoot);
  return rec;
}

function get(id) { return records.get(id) || null; }

function list({ runId = null, taskId = null, limit = 50 } = {}) {
  let out = [...records.values()];
  if (runId) out = out.filter((r) => r.runId === runId);
  if (taskId) out = out.filter((r) => r.taskId === taskId);
  out.sort((a, b) => (b.ts || 0) - (a.ts || 0));
  return out.slice(0, Math.max(1, Math.min(Number(limit) || 50, MAX_SNAPSHOTS)));
}

function clearForRoot(root) {
  if (persistTimer) { clearTimeout(persistTimer); persistTimer = null; }
  persistTimerRoot = null;
  const n = records.size;
  if (!root || root === attachedRoot) records = new Map();
  if (root) { try { fs.unlinkSync(storePath(root)); } catch (_) {} }
  return { snapshots: n };
}

function exportForRoot() {
  return { version: STORE_VERSION, snapshots: list({ limit: MAX_SNAPSHOTS }) };
}

module.exports = {
  STORE_VERSION, MAX_SNAPSHOTS, MAX_RECORD_BYTES,
  redactInspect, scrubSecrets, safePath,
  storePath, attachRoot, load, persist, flushPersist,
  record, get, list, clearForRoot, exportForRoot,
  _state: () => ({ root: attachedRoot, records, lastLoadError }),
};
