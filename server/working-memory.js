'use strict';
/* Cockpit Phase E — bounded fast working memory for a run.
 *
 * A run's working set is NOT conversation history and NOT persistent memory:
 * it is the small, inspectable set of facts/decisions/files/next-steps that a
 * worker or stage needs to continue, with explicit invalidation. Everything
 * here is bounded, deterministic, and secret-filtered on write.
 *
 * Design rules:
 *  - Bounded: <=64 entries per run, <=2000 chars per entry, <=32000 chars per
 *    run, <=50 runs retained. Appends past the bound evict the oldest
 *    non-pinned entry, and the eviction is recorded in `evicted`.
 *  - Secret-filtered: credential-shaped text is REFUSED (reuse memory.SECRET_RE)
 *    and well-known token shapes are scrubbed — memory is model-facing input
 *    and must not become a credential store.
 *  - Invalidation is explicit and inspectable: an entry can be invalidated
 *    with a reason (still visible with its timestamp so the UI can show why),
 *    or a whole run can be invalidated. Invalidated entries never enter a
 *    handoff or a retrieval result.
 *  - Handoff packages are MINIMIZED: capped goal, top valid entries by kind,
 *    file refs, next-steps, counts — never the full working set. Size is
 *    bounded so a package can be safely placed in another run's prompt.
 *  - Retrieval is lexical with recency + kind weights and returns a `reason`
 *    per item (overlap count, recency bonus, kind weight) so a score is
 *    explainable rather than a bare number. Latency is measured per call and
 *    summarised (last/max/samples) for the "measured retrieval latency" gate.
 *  - Restart hydration: the store is persisted per workspace and reloaded on
 *    attach; hydrated runs keep their entries and their invalidations.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { readTextCapped, atomicWriteFile } = require('./helpers');
const { SECRET_RE } = require('./memory');

const STORE_VERSION = 1;
const MAX_RUNS = 50;
const MAX_ENTRIES_PER_RUN = 64;
const MAX_ENTRY_CHARS = 2000;
const MAX_RUN_CHARS = 32000;
const READ_CAP = 4 * 1024 * 1024;
const HANDOFF_CHARS = 4000;

const KINDS = new Set(['fact', 'decision', 'file', 'next', 'handoff', 'note']);
const KIND_WEIGHT = { fact: 1.0, decision: 1.1, file: 0.9, next: 1.2, handoff: 1.0, note: 0.7 };
const SOURCES = new Set(['agent', 'tool', 'user', 'handoff', 'scheduler']);

const SECRET_SHAPES = [
  /\bsk-[A-Za-z0-9_\-]{12,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{16,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{16,}\b/g,
  /\bAIza[0-9A-Za-z_\-]{20,}\b/g,
  /\bBearer\s+[A-Za-z0-9._\-]{12,}\b/gi,
  /\b\d{8,10}:[A-Za-z0-9_\-]{30,}\b/g,
  /\bxox[baprs]-[A-Za-z0-9\-]{10,}\b/g,
  /\b[A-Fa-f0-9]{40,}\b/g,
];

function scrub(s) {
  let out = String(s);
  for (const re of SECRET_SHAPES) out = out.replace(re, '[redacted]');
  return out;
}

function isSecretLike(s) { return SECRET_RE.test(String(s)); }

function now() { return Date.now(); }
function cap(s, max) { const v = String(s == null ? '' : s); return v.length > max ? v.slice(0, max) + '…' : v; }
function num(v, d = 0) { const n = Number(v); return Number.isFinite(n) ? n : d; }

/* ---- storage ---- */
let attachedRoot = null;
let runsMap = new Map(); // runId -> { runId, taskId, entries: [], createdAt, updatedAt }
let lastPersistAt = 0;
let persistTimer = null;
let persistTimerRoot = null;
let lastLoadError = null;
const latency = { samples: 0, lastMs: null, maxMs: null, totalMs: 0 };

function storePath(root) { return path.join(root, '.cmd-ui', 'working-memory.json'); }

function persist(root) {
  if (!root) return;
  try {
    const data = {
      version: STORE_VERSION,
      savedAt: now(),
      runs: [...runsMap.values()]
        .sort((a, b) => (a.updatedAt || 0) - (b.updatedAt || 0))
        .slice(-MAX_RUNS)
        .map((r) => ({
          runId: r.runId, taskId: r.taskId, createdAt: r.createdAt, updatedAt: r.updatedAt,
          evicted: r.evicted || 0,
          entries: (r.entries || []).slice(-MAX_ENTRIES_PER_RUN),
        })),
    };
    atomicWriteFile(storePath(root), JSON.stringify(data));
    lastPersistAt = now();
  } catch (_) { /* best effort, like the other stores */ }
}

function schedulePersist(root) {
  if (!root) return;
  if (now() - lastPersistAt >= 250) { persist(root); return; }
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
  runsMap = new Map();
  if (!root) return { runs: 0, hydrated: 0 };
  try {
    const raw = readTextCapped(storePath(root), READ_CAP);
    if (!raw) return { runs: 0, hydrated: 0 };
    const parsed = JSON.parse(raw);
    let hydrated = 0;
    for (const r of (parsed && Array.isArray(parsed.runs) ? parsed.runs : [])) {
      if (!r || !r.runId) continue;
      const entries = (Array.isArray(r.entries) ? r.entries : []).slice(-MAX_ENTRIES_PER_RUN).map((e) => ({ ...e, hydrated: true }));
      runsMap.set(r.runId, { runId: String(r.runId), taskId: r.taskId || null, createdAt: num(r.createdAt, now()), updatedAt: num(r.updatedAt, now()), evicted: num(r.evicted, 0), entries, hydrated: true });
      if (entries.length) hydrated++;
    }
    return { runs: runsMap.size, hydrated };
  } catch (e) {
    lastLoadError = String(e && e.message || e);
    return { runs: 0, hydrated: 0, error: lastLoadError };
  }
}

function attachRoot(root) {
  if (!root) return null;
  const prev = attachedRoot;
  if (prev && prev !== root) persist(prev);
  attachedRoot = root;
  return load(root);
}

function runState(runId, create = false, taskId = null) {
  if (!runId) throw new Error('working memory requires a runId');
  let r = runsMap.get(String(runId));
  if (!r && create) {
    r = { runId: String(runId), taskId: taskId || null, createdAt: now(), updatedAt: now(), evicted: 0, entries: [] };
    runsMap.set(r.runId, r);
    if (runsMap.size > MAX_RUNS) {
      const sorted = [...runsMap.values()].sort((a, b) => (a.updatedAt || 0) - (b.updatedAt || 0));
      for (const old of sorted.slice(0, runsMap.size - MAX_RUNS)) runsMap.delete(old.runId);
    }
  } else if (r && taskId && !r.taskId) r.taskId = taskId;
  return r || null;
}

/* Append one working-memory entry. Returns {entry, evicted}. Throws on
 * secret-shaped text — working memory is model-facing and must not become a
 * credential store. */
function append(runId, { kind = 'note', text, source = 'agent', refs = null, pinned = false, taskId = null } = {}) {
  const cleanText = String(text == null ? '' : text).trim();
  if (!cleanText) throw new Error('working memory entry requires text');
  if (cleanText.length > MAX_ENTRY_CHARS * 4) throw new Error('working memory entry is too large');
  if (isSecretLike(cleanText)) throw new Error('refused: working memory entry looks like a secret/credential');
  if (!KINDS.has(kind)) throw new Error('unknown working memory kind: ' + kind);
  const r = runState(runId, true, taskId);
  const entry = {
    id: 'wm-' + crypto.randomBytes(5).toString('hex'),
    kind,
    source: SOURCES.has(source) ? source : 'agent',
    text: scrub(cap(cleanText, MAX_ENTRY_CHARS)),
    ts: now(),
    pinned: !!pinned,
    refs: Array.isArray(refs) ? refs.slice(0, 16).map((x) => scrub(cap(x, 200))) : null,
  };
  // Bound by entry count and by total chars; evict the oldest non-pinned.
  let evicted = 0;
  const evictOne = () => {
    const idx = r.entries.findIndex((e) => !e.pinned);
    if (idx === -1) return false;
    r.entries.splice(idx, 1);
    evicted++;
    return true;
  };
  let total = r.entries.reduce((a, e) => a + e.text.length, 0) + entry.text.length;
  while (r.entries.length >= MAX_ENTRIES_PER_RUN && evictOne()) { total = r.entries.reduce((a, e) => a + e.text.length, 0) + entry.text.length; }
  while (total > MAX_RUN_CHARS && evictOne()) { total = r.entries.reduce((a, e) => a + e.text.length, 0) + entry.text.length; }
  r.entries.push(entry);
  r.evicted = (r.evicted || 0) + evicted;
  r.updatedAt = now();
  schedulePersist(attachedRoot);
  return { entry, evicted };
}

/* Explicit invalidation: an entry keeps its provenance but is marked
 * invalidated with a reason (so the UI can show why, and retrieval/handoff
 * skip it). Without an entryId, every live entry of the run is invalidated. */
function invalidate(runId, { reason = 'invalidated', entryId = null } = {}) {
  const r = runState(runId);
  if (!r) return { invalidated: 0, missing: true };
  let n = 0;
  for (const e of r.entries) {
    if (e.invalidatedAt) continue;
    if (entryId && e.id !== entryId) continue;
    e.invalidatedAt = now();
    e.invalidatedReason = cap(reason, 200);
    n++;
  }
  if (n || !entryId) { r.updatedAt = now(); schedulePersist(attachedRoot); }
  return { invalidated: n };
}

function clearRun(runId) {
  const existed = runsMap.delete(String(runId));
  if (existed) schedulePersist(attachedRoot);
  return { cleared: existed };
}

function get(runId) {
  const r = runState(runId);
  return r ? { runId: r.runId, taskId: r.taskId, createdAt: r.createdAt, updatedAt: r.updatedAt, evicted: r.evicted || 0, hydrated: !!r.hydrated, entries: r.entries.map((e) => ({ ...e })) } : null;
}

function liveEntries(r) { return (r.entries || []).filter((e) => !e.invalidatedAt); }

function list() {
  return [...runsMap.values()].map((r) => ({
    runId: r.runId, taskId: r.taskId, entries: r.entries.length, live: liveEntries(r).length,
    invalidated: r.entries.length - liveEntries(r).length, updatedAt: r.updatedAt,
  })).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
}

/* Minimized handoff package: what another worker/stage needs to continue, not
 * the working set. Bounded by HANDOFF_CHARS and by per-kind caps. */
function handoff(runId, { goal = null, taskId = null, nextSteps = null } = {}) {
  const r = runState(runId);
  if (!r) return { runId, empty: true, package: null };
  const live = liveEntries(r);
  const byKind = (k) => live.filter((e) => e.kind === k).slice(-8);
  const pkg = {
    runId: r.runId,
    taskId: taskId || r.taskId || null,
    createdAt: r.createdAt,
    goal: goal == null ? null : scrub(cap(goal, 600)),
    facts: byKind('fact').map((e) => scrub(cap(e.text, 400))),
    decisions: byKind('decision').map((e) => scrub(cap(e.text, 400))),
    files: [...new Set(live.filter((e) => e.kind === 'file').flatMap((e) => [e.text, ...(e.refs || [])]).map((x) => scrub(cap(x, 200))))].slice(0, 24),
    next: (nextSteps && nextSteps.length ? nextSteps : live.filter((e) => e.kind === 'next').map((e) => e.text)).slice(0, 8).map((e) => scrub(cap(e, 300))),
    invalidated: r.entries.length - live.length,
    evicted: r.evicted || 0,
    counts: { entries: r.entries.length, live: live.length },
  };
  // Hard size bound: trim list contents from the leaf end until it fits.
  const size = () => Buffer.byteLength(JSON.stringify(pkg));
  const trim = [() => { pkg.facts = pkg.facts.slice(0, 4); }, () => { pkg.facts = pkg.facts.slice(0, 2); pkg.decisions = pkg.decisions.slice(0, 3); }, () => { pkg.decisions = pkg.decisions.slice(0, 2); pkg.files = pkg.files.slice(0, 8); }, () => { pkg.facts = []; pkg.files = pkg.files.slice(0, 4); }];
  for (const t of trim) { if (size() <= HANDOFF_CHARS) break; t(); }
  pkg.truncated = size() > HANDOFF_CHARS || pkg.facts.length < byKind('fact').length || pkg.decisions.length < byKind('decision').length;
  return { runId: r.runId, empty: false, package: pkg, bytes: size() };
}

/* Lexical retrieval with explainable scoring: term overlap, recency, kind
 * weight. Returns {items:[{...entry, score, reason}], latencyMs}. */
function terms(s) {
  return [...new Set(String(s || '').toLowerCase().match(/[a-z0-9_]{2,}/g) || [])];
}

function retrieve(runId, query, { limit = 8, budgetChars = 4000, includeInvalid = false } = {}) {
  const t0 = process.hrtime.bigint();
  const r = runState(runId);
  const qTerms = terms(query);
  let items = [];
  if (r) {
    const pool = includeInvalid ? r.entries : liveEntries(r);
    const ageMs = Date.now();
    for (const e of pool) {
      const eTerms = terms(e.text + ' ' + (Array.isArray(e.refs) ? e.refs.join(' ') : ''));
      let overlap = 0;
      for (const q of qTerms) if (eTerms.includes(q)) overlap++;
      const hours = Math.max(0, (ageMs - (e.ts || ageMs)) / 3600000);
      const recency = 1 / (1 + hours);
      const kw = KIND_WEIGHT[e.kind] || 0.8;
      if (qTerms.length && overlap === 0) continue;
      const score = +(overlap * 2 + recency * 0.5 + kw).toFixed(4);
      items.push({ ...e, score, reason: { overlap, recency: +recency.toFixed(4), kindWeight: kw } });
    }
    items.sort((a, b) => b.score - a.score || (b.ts || 0) - (a.ts || 0));
    // Budget: keep whole entries until the budget is exhausted.
    const kept = [];
    let used = 0;
    for (const it of items) {
      if (kept.length >= limit) break;
      if (used + it.text.length > budgetChars && kept.length) break;
      kept.push(it);
      used += it.text.length;
    }
    items = kept;
  }
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  latency.samples++;
  latency.lastMs = +ms.toFixed(3);
  latency.totalMs += ms;
  latency.maxMs = Math.max(latency.maxMs == null ? 0 : latency.maxMs, +ms.toFixed(3));
  return { runId: String(runId || ''), query: String(query || ''), items, latencyMs: latency.lastMs, budgetChars, limit };
}

function stats() {
  return {
    runs: runsMap.size,
    latency: { samples: latency.samples, lastMs: latency.lastMs, maxMs: latency.maxMs, avgMs: latency.samples ? +(latency.totalMs / latency.samples).toFixed(3) : null },
    limits: { maxRuns: MAX_RUNS, maxEntriesPerRun: MAX_ENTRIES_PER_RUN, maxEntryChars: MAX_ENTRY_CHARS, maxRunChars: MAX_RUN_CHARS, handoffChars: HANDOFF_CHARS },
  };
}

function clearForRoot(root) {
  if (persistTimer) { clearTimeout(persistTimer); persistTimer = null; }
  persistTimerRoot = null;
  const n = runsMap.size;
  if (!root || root === attachedRoot) runsMap = new Map();
  if (root) { try { fs.unlinkSync(storePath(root)); } catch (_) {} }
  return { runs: n };
}

function exportForRoot() {
  return { version: STORE_VERSION, runs: [...runsMap.values()].map((r) => ({ runId: r.runId, taskId: r.taskId, createdAt: r.createdAt, updatedAt: r.updatedAt, entries: r.entries })) };
}

module.exports = {
  STORE_VERSION, MAX_RUNS, MAX_ENTRIES_PER_RUN, MAX_ENTRY_CHARS, MAX_RUN_CHARS, HANDOFF_CHARS, KINDS,
  append, invalidate, clearRun, get, list, handoff, retrieve, stats,
  storePath, attachRoot, load, persist, flushPersist, clearForRoot, exportForRoot,
  _state: () => ({ root: attachedRoot, runs: runsMap, lastLoadError }),
};
