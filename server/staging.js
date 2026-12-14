'use strict';
/* Staged edit review: the agent proposes changes; nothing touches disk until
 * the user approves. Files are applied atomically (tmp + rename). Per-hunk
 * accept/reject operates on the proposed diff hunks.
 *
 * Stage record: {id, runId, path, tool, before, after, hunks[], status:
 *   'pending'|'applied'|'rejected'|'partial', createdAt, decidedAt, atomic}
 * Precondition: at apply time the on-disk content must still equal `before`
 * (or be absent for new files matching before===''), else apply fails with
 * a conflict error the user can resolve by re-proposing.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { safeResolve, relOf, diffLines, countChanges } = require('./helpers');

const stages = new Map(); // id -> stage
let seq = 0;

/* Persistence: pending stages are a user-facing review queue ("stage for
 * later") — they must survive restart, or the promise is silently broken.
 * One file per workspace root (<root>/.cmd-ui/stages.json), loaded via
 * attachRoot() at boot / workspace switch; every mutation persists.
 * Records carry their root so a stale stage can never apply into a
 * different workspace after a switch. No root attached (unit tests) =
 * pure in-memory, identical to the original behavior. */
let attachedRoot = null;
function stagesFile(root) { return path.join(root, '.cmd-ui', 'stages.json'); }
/* Coalesced writes (sessions round 123 pattern): mutations during a busy
 * run would otherwise rewrite both files per proposal. Immediate when
 * ≥250ms since the last write of that kind, else one trailing write.
 * attachRoot flushes the previous root first; flushStagingPersists()
 * drains on shutdown. Crash window ≤250ms, same accepted tradeoff. */
const persistState = {
  stages: { last: 0, timer: null },
  checkpoints: { last: 0, timer: null },
};
function scheduleWrite(kind, writeFn) {
  if (!attachedRoot) return;
  const st = persistState[kind];
  if (Date.now() - st.last >= 250) { writeFn(); st.last = Date.now(); return; }
  if (st.timer) return;
  st.timer = setTimeout(() => { st.timer = null; writeFn(); st.last = Date.now(); }, 260);
  if (st.timer.unref) st.timer.unref();
}
function flushStagingPersists() {
  for (const kind of ['stages', 'checkpoints']) {
    const st = persistState[kind];
    if (st.timer) { clearTimeout(st.timer); st.timer = null; }
  }
  writeStagesFile();
  writeCheckpointsFile();
}
function writeStagesFile() {
  if (!attachedRoot) return;
  try {
    const mine = [...stages.values()].filter((s) => !s.root || s.root === attachedRoot);
    const file = stagesFile(attachedRoot);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + '.tmp-' + process.pid;
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, stages: mine }), 'utf8');
    fs.renameSync(tmp, file);
  } catch (_) { /* persistence is best-effort; in-memory behavior unchanged */ }
}
function persistStages() { scheduleWrite('stages', writeStagesFile); }
function attachRoot(root) {
  if (!root) return;
  flushStagingPersists(); // previous root's pending writes land in ITS file first
  attachedRoot = root;
  stages.clear();
  try {
    const raw = require('./helpers').readTextCapped(stagesFile(root), 128 * 1024 * 1024);
    const j = raw ? JSON.parse(raw) : null;
    for (const st of (j && Array.isArray(j.stages) ? j.stages : [])) {
      if (st && st.id) { st.root = st.root || root; stages.set(st.id, st); }
    }
  } catch (_) { /* no file yet — fresh queue */ }
  pruneStages();
  loadCheckpoints(root);
}

function atomicWrite(abs, content) {
  const dir = path.dirname(abs);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = abs + '.tmp-' + process.pid + '-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6);
  fs.writeFileSync(tmp, content, 'utf8');
  fs.renameSync(tmp, abs);
}
function readCurrent(root, rel) {
  const abs = safeResolve(root, rel);
  return fs.existsSync(abs) ? fs.readFileSync(abs, 'utf8') : null;
}
/* Streaming content hash for apply preconditions: the on-disk file may have
 * grown past the staging cap since proposal (external writer) — never
 * whole-load it just to compare hashes. Absent file hashes as ''. */
function hashCurrentFile(root, rel) {
  const abs = safeResolve(root, rel);
  if (!fs.existsSync(abs)) return hash('');
  const h = crypto.createHash('sha256');
  const fd = fs.openSync(abs, 'r');
  try {
    const buf = Buffer.alloc(65536);
    let n;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) h.update(buf.subarray(0, n));
  } finally { fs.closeSync(fd); }
  return h.digest('hex').slice(0, 16);
}

function createStage(root, { runId, sessionId, path: rel, tool, before, after }) {
  // Hard bound (mirrors the editor/tools whole-file cap): stage records hold
  // before+after+hunks in memory and persist on every mutation; uncapped
  // inputs would balloon both, and the LCS diff is quadratic in lines.
  const STAGE_CAP = 2 * 1024 * 1024;
  if (String(before == null ? '' : before).length > STAGE_CAP || String(after == null ? '' : after).length > STAGE_CAP) {
    throw new Error('stage content exceeds the 2 MB staging cap: ' + rel);
  }
  const abs = safeResolve(root, rel);
  const id = 'stage-' + (++seq) + '-' + Date.now().toString(36) + '-' + crypto.randomBytes(2).toString('hex');
  const hunks = diffLines(before || '', after || '').hunks;
  const ch = countChanges(hunks);
  const st = {
    id, runId: runId || null, sessionId: sessionId || null, path: relOf(root, abs), tool: tool || 'edit',
    root,
    before: before == null ? '' : before, after: String(after == null ? '' : after),
    hunks, add: ch.add, del: ch.del,
    status: 'pending', createdAt: Date.now(), decidedAt: null,
    baseHash: hash(before == null ? '' : before),
  };
  stages.set(id, st);
  persistStages();
  return st;
}
function hash(s) { return crypto.createHash('sha256').update(String(s)).digest('hex').slice(0, 16); }
function getStage(id) { return stages.get(id) || null; }
function listStages(filter = {}) {
  return [...stages.values()]
    .filter((s) => !filter.status || s.status === filter.status)
    .filter((s) => !filter.runId || s.runId === filter.runId)
    .sort((a, b) => a.createdAt - b.createdAt);
}

/* Apply a whole stage atomically. Precondition: disk == before. */
function applyStage(root, id) {
  const st = stages.get(id);
  if (!st) throw new Error('stage not found: ' + id);
  if (st.root && st.root !== root) throw new Error('stage belongs to a different workspace');
  if (st.status !== 'pending') throw new Error('stage already ' + st.status);
  const abs = safeResolve(root, st.path);
  if (hashCurrentFile(root, st.path) !== st.baseHash) {
    throw new Error('conflict: ' + st.path + ' changed on disk since the proposal (re-propose the edit)');
  }
  atomicWrite(abs, st.after);
  st.status = 'applied';
  st.decidedAt = Date.now();
  persistStages();
  return st;
}
function rejectStage(id, root) {
  const st = stages.get(id);
  if (!st) throw new Error('stage not found: ' + id);
  if (root && st.root && st.root !== root) throw new Error('stage belongs to a different workspace');
  if (st.status !== 'pending') throw new Error('stage already ' + st.status);
  st.status = 'rejected';
  st.decidedAt = Date.now();
  persistStages();
  return st;
}

/*
 * Apply only selected hunks (by index). Reconstructs `after` from `before`
 * applying accepted hunks' +/- lines in order. Hunks are taken from the
 * stored diff (computed against before), so reconstruction is exact.
 */
function applyHunks(root, id, acceptedIndexes) {
  const st = stages.get(id);
  if (!st) throw new Error('stage not found: ' + id);
  if (st.root && st.root !== root) throw new Error('stage belongs to a different workspace');
  if (st.status !== 'pending') throw new Error('stage already ' + st.status);
  const abs = safeResolve(root, st.path);
  if (hashCurrentFile(root, st.path) !== st.baseHash) throw new Error('conflict: ' + st.path + ' changed on disk since the proposal');
  const accept = new Set(acceptedIndexes || []);
  const newText = reconstruct(st.before, st.hunks, accept);
  atomicWrite(abs, newText);
  st.status = accept.size === st.hunks.length ? 'applied' : 'partial';
  st.decidedAt = Date.now();
  st.appliedText = newText;
  persistStages();
  return st;
}

function reconstruct(before, hunks, accept) {
  const beforeLines = String(before).split('\n');
  // Build op list replay: walk before lines, applying accepted hunks.
  // Hunk lines carry oldLn/newLn from diffLines; context lines are common.
  const out = [];
  let cursor = 1; // 1-based line in before
  const sorted = hunks.map((h, i) => ({ h, i })).sort((a, b) => (a.h.oldStart - b.h.oldStart));
  for (const { h, i } of sorted) {
    // copy unchanged lines before this hunk
    while (cursor < h.oldStart) { out.push(beforeLines[cursor - 1]); cursor++; }
    const accepted = accept.has(i);
    for (const l of h.lines) {
      if (l.t === ' ') { out.push(l.text); if (l.oldLn != null) cursor = l.oldLn + 1; }
      else if (l.t === '-') { if (!accepted) out.push(l.text); if (l.oldLn != null) cursor = l.oldLn + 1; }
      else if (l.t === '+') { if (accepted) out.push(l.text); }
    }
  }
  while (cursor <= beforeLines.length) { out.push(beforeLines[cursor - 1]); cursor++; }
  return out.join('\n');
}

/* Checkpoints: snapshots of files touched by a run, for revert.
 * Persisted per-workspace like stages (round 104): session records keep
 * checkpointRefs, which dangled after restart while the in-memory map
 * emptied. Bounded on load: older than 7 days or beyond the newest 50
 * are dropped (their file snapshots are the bulkiest state we hold). */
const checkpoints = new Map(); // cpId -> {id, runId, root, createdAt, files:[{path,before, existed}]}
let cpSeq = 0;
function checkpointsFile(root) { return path.join(root, '.cmd-ui', 'checkpoints.json'); }
function writeCheckpointsFile() {
  if (!attachedRoot) return;
  try {
    const mine = [...checkpoints.values()].filter((c) => !c.root || c.root === attachedRoot);
    const file = checkpointsFile(attachedRoot);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + '.tmp-' + process.pid;
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, checkpoints: mine }), 'utf8');
    fs.renameSync(tmp, file);
  } catch (_) {}
}
function persistCheckpoints() { scheduleWrite('checkpoints', writeCheckpointsFile); }
function loadCheckpoints(root) {
  checkpoints.clear();
  try {
    const raw = require('./helpers').readTextCapped(checkpointsFile(root), 32 * 1024 * 1024);
    const j = raw ? JSON.parse(raw) : null;
    const cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000;
    const list = (j && Array.isArray(j.checkpoints) ? j.checkpoints : [])
      .filter((c) => c && c.id && c.createdAt >= cutoff)
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, 50);
    for (const cp of list) { cp.root = cp.root || root; checkpoints.set(cp.id, cp); }
  } catch (_) { /* no file yet */ }
}
function createCheckpoint(root, runId, files) {
  // Back-compat: createCheckpoint(runId, files) — legacy 2-arg form has the
  // files array in position 2 (runId slot); detect by that, then root is the
  // attached workspace (may be null in unattached unit contexts).
  if (Array.isArray(runId) && !Array.isArray(files)) { files = runId; runId = root; root = attachedRoot; }
  const id = 'cp-' + (++cpSeq) + '-' + Date.now().toString(36);
  const cp = { id, runId: runId || null, root: root || null, createdAt: Date.now(), files };
  checkpoints.set(id, cp);
  persistCheckpoints();
  return cp;
}
function getCheckpoint(id) { return checkpoints.get(id) || null; }
function listCheckpoints() { return [...checkpoints.values()].sort((a, b) => b.createdAt - a.createdAt); }
function restoreCheckpoint(root, id) {
  const cp = checkpoints.get(id);
  if (!cp) throw new Error('checkpoint not found: ' + id);
  if (cp.root && cp.root !== root) throw new Error('checkpoint belongs to a different workspace');
  const restored = [];
  for (const f of cp.files) {
    const abs = safeResolve(root, f.path);
    if (f.existed) { atomicWrite(abs, f.before); restored.push(f.path); }
    else { try { fs.unlinkSync(abs); restored.push(f.path); } catch (_) {} }
  }
  return { checkpoint: id, restored };
}
function pruneStages(maxAgeMs = 1000 * 60 * 60 * 24, keep = 200) {
  const cutoff = Date.now() - maxAgeMs;
  let arr = [...stages.entries()].sort((a, b) => a[1].createdAt - b[1].createdAt);
  for (const [id, st] of arr) {
    if (st.status !== 'pending' && st.createdAt < cutoff) stages.delete(id);
  }
  arr = [...stages.entries()];
  if (arr.length > keep) { arr.sort((a, b) => a[1].createdAt - b[1].createdAt); for (const [id] of arr.slice(0, arr.length - keep)) stages.delete(id); }
}

/* Data-wipe support (Phase 5): clear one root's stages + checkpoints from
 * memory AND disk. Memory first — otherwise the next persist would
 * resurrect the files (same hazard the telegram wipe guards against). */
function clearForRoot(root) {
  // Cancel pending coalesced writes first — a trailing timer firing after
  // the unlink would resurrect the files (the telegram-wipe hazard class).
  for (const kind of ['stages', 'checkpoints']) {
    const st = persistState[kind];
    if (st.timer) { clearTimeout(st.timer); st.timer = null; }
  }
  let stageCount = 0, cpCount = 0;
  for (const [id, st] of stages) { if (!st.root || st.root === root) { stages.delete(id); stageCount++; } }
  for (const [id, cp] of checkpoints) { if (!cp.root || cp.root === root) { checkpoints.delete(id); cpCount++; } }
  for (const f of [stagesFile(root), checkpointsFile(root)]) {
    try { fs.unlinkSync(f); } catch (_) {}
  }
  return { stages: stageCount, checkpoints: cpCount };
}

module.exports = {
  createStage, getStage, listStages, applyStage, rejectStage, applyHunks,
  createCheckpoint, getCheckpoint, listCheckpoints, restoreCheckpoint, pruneStages,
  attachRoot, persistStages, clearForRoot, flushStagingPersists,
  atomicWrite, reconstruct, _stages: stages, _checkpoints: checkpoints,
};
