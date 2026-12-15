'use strict';
/* Cockpit Phase B — durable, versioned task/run store.
 *
 * One file per workspace: <root>/.cmd-ui/tasks.json
 *   { version: 1, savedAt, tasks: [...], runs: [...] }
 *
 * Discipline mirrors sessions/staging:
 *  - reads are stat-capped (8 MB) via helpers.readTextCapped;
 *  - writes are atomic (tmp+rename via helpers.atomicWriteFile);
 *  - structural mutations persist synchronously; hot transitions use the
 *    same 250ms coalescing window (flush on load/attach/close/wipe);
 *  - attachRoot() flushes the previous root first, then loads the new one;
 *  - corrupt/oversized files degrade to an empty store through the existing
 *    catch path — but load() also records `lastLoadError` so the state is
 *    inspectable instead of silent;
 *  - orphaned `running` tasks/runs found at load time are recovered to
 *    `blocked` (tasks) / `failed` with reason `interrupted` (runs): a
 *    restart must never resurrect a phantom live run.
 *
 * Bounds: at most 512 tasks and 512 runs retained (newest by updatedAt);
 * goals/prompts/deps already capped by server/tasks.js validation.
 */

const fs = require('fs');
const path = require('path');
const { readTextCapped, atomicWriteFile } = require('./helpers');
const contracts = require('./tasks');

const STORE_VERSION = 1;
const READ_CAP = 8 * 1024 * 1024;
const MAX_TASKS = 512;
const MAX_RUNS = 512;

let attachedRoot = null;
let tasks = new Map();   // id -> task record (validated shape)
let runs = new Map();    // id -> run record (validated shape)
let byIdempotency = new Map(); // idempotencyKey -> runId
let lastLoadError = null;

/* Budget: when a threshold is set, dispatch PAUSES for confirmation once the
 * leaf usage total reaches it (usage.checkBudget decides `over`). Reload
 * keeps the threshold and the confirmation state. */
let budget = { thresholdTokens: 0, confirmed: true };

let lastPersistAt = 0;
let persistTimer = null;
let persistTimerRoot = null;

function storePath(root) { return path.join(root, '.cmd-ui', 'tasks.json'); }

function persist(root) {
  if (!root) return;
  try {
    const data = {
      version: STORE_VERSION,
      savedAt: Date.now(),
      tasks: [...tasks.values()].sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0)).slice(-MAX_TASKS),
      runs: [...runs.values()].sort((a, b) => (a.startedAt || a.finishedAt || 0) - (b.startedAt || b.finishedAt || 0)).slice(-MAX_RUNS),
      budget: { thresholdTokens: budget.thresholdTokens, confirmed: budget.confirmed },
    };
    atomicWriteFile(storePath(root), JSON.stringify(data, null, 2));
    lastPersistAt = Date.now();
  } catch (_) { /* persistence is best-effort; in-memory behavior unchanged */ }
}

function schedulePersist(root) {
  if (!root) return;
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

/* Recover orphaned live state after a restart: a task still marked running
 * (or a run still queued/starting/running/… with no live process behind it)
 * was interrupted. Tasks → blocked (retryable, visible); runs → failed
 * with `interrupted: true`. Returns the recovered ids for the caller/log. */
function recoverOrphans() {
  const recoveredTasks = [];
  const recoveredRuns = [];
  for (const t of tasks.values()) {
    if (t.status === 'running' || t.status === 'queued') { t.status = 'blocked'; t.updatedAt = Date.now(); recoveredTasks.push(t.id); }
  }
  for (const r of runs.values()) {
    if (['queued', 'starting', 'running', 'waiting-approval', 'verifying'].includes(r.status)) {
      r.status = 'failed';
      r.interrupted = true;
      r.failureReason = r.failureReason || 'interrupted';
      r.finishedAt = r.finishedAt || Date.now();
      recoveredRuns.push(r.id);
    }
  }
  return { recoveredTasks, recoveredRuns };
}

function load(root) {
  flushPersist(); // durability boundary: previous root's writes land first
  lastLoadError = null;
  tasks = new Map();
  runs = new Map();
  byIdempotency = new Map();
  budget = { thresholdTokens: 0, confirmed: true };
  if (!root) return { loaded: 0 };
  try {
    const raw = readTextCapped(storePath(root), READ_CAP);
    if (!raw) return { loaded: 0 };
    const parsed = JSON.parse(raw);
    const taskArr = Array.isArray(parsed && parsed.tasks) ? parsed.tasks : [];
    const runArr = Array.isArray(parsed && parsed.runs) ? parsed.runs : [];
    budget = {
      thresholdTokens: Math.max(0, Math.floor(Number(parsed && parsed.budget && parsed.budget.thresholdTokens) || 0)),
      confirmed: !(parsed && parsed.budget) || parsed.budget.confirmed !== false,
    };
    for (const t0 of taskArr) {
      try {
        const t = contracts.validateTask({ ...t0, id: t0 && t0.id, projectId: (t0 && t0.projectId) || projectIdFor(root) });
        if (t.id) tasks.set(t.id, t);
      } catch (_) { /* skip one corrupt record, keep the rest */ }
    }
    for (const r0 of runArr) {
      try {
        const r = contracts.validateRunRecord(r0);
        if (r.id) runs.set(r.id, r);
        if (r.idempotencyKey) byIdempotency.set(r.idempotencyKey, r.id);
      } catch (_) { /* skip one corrupt record, keep the rest */ }
    }
    // Referential sanity after individual validation: drop runs whose task
    // vanished, and tasks whose deps no longer exist become blocked-visible
    // (kept, with the dangling dep removed is WRONG — keep record, mark).
    for (const id of [...runs.keys()]) {
      if (!tasks.has(runs.get(id).taskId)) runs.delete(id);
    }
    const recovered = recoverOrphans();
    if (recovered.recoveredTasks.length || recovered.recoveredRuns.length) persist(root);
    return { loaded: tasks.size, recovered };
  } catch (e) {
    lastLoadError = String(e && e.message || e);
    return { loaded: 0, error: lastLoadError };
  }
}

function projectIdFor(root) {
  // Stable per-workspace project id: basename slug (validated charset).
  const base = path.basename(String(root || '')).replace(/[^A-Za-z0-9._:-]/g, '-').slice(0, 64);
  return base || 'default';
}

function attachRoot(root) {
  if (!root) return null;
  const prev = attachedRoot;
  if (prev && prev !== root) persist(prev);
  attachedRoot = root;
  return load(root);
}

function withRoot() { return attachedRoot; }

/* ---- tasks ---- */
function createTask(raw, opts = {}) {
  const t = contracts.validateTask(raw, { projectId: projectIdFor(attachedRoot || (opts && opts.root) || '') });
  // Referential validation against the live store is the caller's job for a
  // whole plan; a single create may reference tasks created later in the
  // same batch, so only shape/id checks happen here. validatePlan() is the
  // gate for plan-shaped input.
  tasks.set(t.id, t);
  persist(attachedRoot);
  return t;
}

function createPlan(rawTasks, opts = {}) {
  const plan = contracts.validatePlan(rawTasks, { projectId: projectIdFor(attachedRoot || '') });
  for (const t of plan) tasks.set(t.id, t);
  persist(attachedRoot);
  return plan;
}

function getTask(id) { return tasks.get(id) || null; }

function listTasks() {
  return [...tasks.values()].sort((a, b) =>
    (b.priority || 0) - (a.priority || 0) || (a.createdAt || 0) - (b.createdAt || 0) || String(a.id).localeCompare(String(b.id)));
}

function updateTask(id, patch) {
  const cur = tasks.get(id);
  if (!cur) return null;
  const merged = contracts.validateTask({ ...cur, ...patch, id: cur.id, createdAt: cur.createdAt });
  // Full-plan referential integrity re-check against the live store.
  const all = [...tasks.values()].map((t) => (t.id === id ? merged : t));
  contracts.validatePlan(all);
  merged.updatedAt = Date.now();
  tasks.set(id, merged);
  persist(attachedRoot);
  return merged;
}

function removeTask(id) {
  if (!tasks.has(id)) return false;
  tasks.delete(id);
  // Runs belonging to the removed task are removed with it (no orphans).
  for (const rid of [...runs.keys()]) if (runs.get(rid).taskId === id) runs.delete(rid);
  rebuildIdempotency();
  persist(attachedRoot);
  return true;
}

function rebuildIdempotency() {
  byIdempotency = new Map();
  for (const r of runs.values()) if (r.idempotencyKey) byIdempotency.set(r.idempotencyKey, r.id);
}

/* ---- runs ---- */
/* Idempotent run creation: the same idempotencyKey always returns the same
 * run record (attempt identity survives reconnect/retry storms). */
function createRun(raw, { idempotencyKey = null } = {}) {
  const key = idempotencyKey == null ? null : String(idempotencyKey).slice(0, 200);
  if (key && byIdempotency.has(key)) {
    const existing = runs.get(byIdempotency.get(key));
    if (existing) return { run: existing, created: false };
  }
  const task = tasks.get(raw && raw.taskId);
  if (!task) throw new Error('run references unknown task: ' + String(raw && raw.taskId).slice(0, 60));
  const r = contracts.validateRunRecord({ ...raw, idempotencyKey: key });
  r.idempotencyKey = key;
  r.startedAt = r.startedAt || Date.now();
  runs.set(r.id, r);
  if (key) byIdempotency.set(key, r.id);
  task.assignedRunId = r.id;
  task.updatedAt = Date.now();
  persist(attachedRoot);
  return { run: r, created: true };
}

function getRun(id) { return runs.get(id) || null; }
function listRuns() { return [...runs.values()]; }
function runsForTask(taskId) { return [...runs.values()].filter((r) => r.taskId === taskId); }

function setRunStatus(runId, status, extra = {}) {
  const r = runs.get(runId);
  if (!r) return null;
  if (!contracts.RUN_STATUSES.has(status)) throw new Error('unknown run status: ' + status);
  r.status = status;
  if (status === 'running' && !r.startedAt) r.startedAt = Date.now();
  if ((status === 'done' || status === 'failed' || status === 'cancelled') && !r.finishedAt) r.finishedAt = Date.now();
  if (extra.usage) r.usage = extra.usage;
  if (extra.sessionId_valid !== undefined) { /* reserved seam, intentionally unused */ }
  if (extra.cliSessionId && contracts.isValidId(extra.cliSessionId)) r.cliSessionId = extra.cliSessionId;
  if (extra.engineRunId && contracts.isValidId(extra.engineRunId)) r.engineRunId = extra.engineRunId;
  if (extra.failureReason != null) r.failureReason = String(extra.failureReason).slice(0, 1000);
  if (extra.sessionId && contracts.isValidId(extra.sessionId)) r.sessionId = extra.sessionId;
  // Phase C: per-worker/stage children, isolation disclosure, review queue snapshot.
  if (Array.isArray(extra.children)) r.children = contracts.validateRunRecord({ ...r, children: extra.children, id: r.id, taskId: r.taskId }).children;
  if (typeof extra.isolated === 'boolean') r.isolated = extra.isolated;
  if (typeof extra.permissionNote === 'string') r.permissionNote = extra.permissionNote.slice(0, 500);
  if (extra.review && typeof extra.review === 'object') r.review = contracts.validateRunRecord({ ...r, review: extra.review, id: r.id, taskId: r.taskId }).review;
  schedulePersist(attachedRoot);
  return r;
}

/* Phase C: update the non-status parts of a run (children/review/isolation). */
function updateRun(runId, patch = {}) {
  const r = runs.get(runId);
  if (!r) return null;
  const next = contracts.validateRunRecord({ ...r, ...patch, id: r.id, taskId: r.taskId });
  for (const k of ['children', 'review', 'isolated', 'permissionNote', 'worktree', 'workerIndex']) r[k] = next[k];
  if (patch.failureReason != null) r.failureReason = String(patch.failureReason).slice(0, 1000);
  schedulePersist(attachedRoot);
  return r;
}

function setTaskStatus(taskId, status) {
  const t = tasks.get(taskId);
  if (!t) return null;
  if (!contracts.TASK_STATUSES.has(status)) throw new Error('unknown task status: ' + status);
  t.status = status;
  t.updatedAt = Date.now();
  schedulePersist(attachedRoot);
  return t;
}

/* ---- usage budget (dispatch pauses for confirmation when reached) ---- */
function getBudget() { return { thresholdTokens: budget.thresholdTokens, confirmed: budget.confirmed }; }
function setBudget({ thresholdTokens } = {}) {
  const n = Math.floor(Number(thresholdTokens));
  budget.thresholdTokens = Number.isFinite(n) && n > 0 ? Math.min(n, 1e12) : 0;
  budget.confirmed = budget.thresholdTokens <= 0; // a new/specified threshold needs fresh confirmation
  schedulePersist(attachedRoot);
  return getBudget();
}
function confirmBudget() {
  budget.confirmed = true;
  schedulePersist(attachedRoot);
  return getBudget();
}
function resetBudgetConfirmation() {
  budget.confirmed = budget.thresholdTokens <= 0;
  schedulePersist(attachedRoot);
  return getBudget();
}

/* Data wipe (Phase 5 parity): cancel pending coalesced writes FIRST so a
 * trailing timer cannot resurrect the file, then clear memory + unlink. */
function clearForRoot(root) {
  if (persistTimer) { clearTimeout(persistTimer); persistTimer = null; }
  persistTimerRoot = null;
  const nTasks = tasks.size;
  const nRuns = runs.size;
  if (!root || root === attachedRoot) {
    tasks = new Map();
    runs = new Map();
    byIdempotency = new Map();
    budget = { thresholdTokens: 0, confirmed: true };
  }
  if (root) { try { fs.unlinkSync(storePath(root)); } catch (_) {} }
  return { tasks: nTasks, runs: nRuns };
}

function exportForRoot(root) {
  // Root-scoped export view (records carry projectId, not fs paths; the
  // caller is already root-scoped by attachRoot in the server).
  void root;
  return { version: STORE_VERSION, tasks: listTasks(), runs: listRuns(), budget: getBudget() };
}

module.exports = {
  STORE_VERSION, MAX_TASKS, MAX_RUNS, READ_CAP,
  storePath, projectIdFor, attachRoot, load, persist, flushPersist,
  createTask, createPlan, getTask, listTasks, updateTask, removeTask,
  createRun, getRun, listRuns, runsForTask, setRunStatus, updateRun, setTaskStatus,
  recoverOrphans, clearForRoot, exportForRoot,
  getBudget, setBudget, confirmBudget, resetBudgetConfirmation,
  _state: () => ({ root: attachedRoot, tasks, runs, lastLoadError }),
};
