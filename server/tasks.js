'use strict';
/* Cockpit Phase A — task/run contracts (pure validation, no persistence yet).
 *
 * Phase B will add the versioned store + scheduler on top of these shapes.
 * Everything here is deterministic and dependency-free so the contracts can
 * be pinned by tests before any UI or storage exists.
 *
 * Bounds (hostile-input discipline, same as the rest of the server):
 * goal/titles/prompts are length-capped, task lists capped, IDs are
 * charset-validated, dependencies must reference known tasks.
 */

const crypto = require('crypto');

const TASK_STATUSES = new Set(['draft', 'ready', 'queued', 'running', 'blocked', 'review', 'done', 'failed', 'cancelled']);
const RUN_STATUSES = new Set(['queued', 'starting', 'running', 'waiting-approval', 'verifying', 'done', 'failed', 'cancelled']);
const ENGINES = new Set(['api', 'cli']);
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

const LIMITS = {
  goalChars: 8000,
  criteria: 20, criteriaChars: 1000,
  titleChars: 200, promptChars: 8000,
  tasksPerPlan: 64,
};

function isValidId(v) { return typeof v === 'string' && ID_RE.test(v); }

function newId(prefix) {
  return prefix + '-' + Date.now().toString(36) + '-' + crypto.randomBytes(3).toString('hex');
}

/* Validate + normalize one task record. Throws with actionable messages;
 * unknown fields are dropped (records we persist later stay closed-schema). */
function validateTask(raw, { projectId } = {}) {
  if (!raw || typeof raw !== 'object') throw new Error('task must be an object');
  const goal = String(raw.goal || '').trim();
  if (!goal) throw new Error('task goal is required');
  if (goal.length > LIMITS.goalChars) throw new Error('task goal exceeds ' + LIMITS.goalChars + ' chars');
  const status = raw.status || 'draft';
  if (!TASK_STATUSES.has(status)) throw new Error('unknown task status: ' + status);
  const deps = raw.dependencies == null ? [] : raw.dependencies;
  if (!Array.isArray(deps)) throw new Error('task dependencies must be an array of task ids');
  for (const d of deps) if (!isValidId(d)) throw new Error('invalid dependency id: ' + String(d).slice(0, 60));
  if (new Set(deps).size !== deps.length) throw new Error('duplicate dependency ids');
  const criteria = raw.acceptanceCriteria == null ? [] : raw.acceptanceCriteria;
  if (!Array.isArray(criteria)) throw new Error('acceptanceCriteria must be an array');
  const now = Date.now();
  return {
    id: isValidId(raw.id) ? raw.id : newId('task'),
    projectId: isValidId(raw.projectId) ? raw.projectId : (isValidId(projectId) ? projectId : 'default'),
    title: String(raw.title || goal).trim().slice(0, LIMITS.titleChars),
    goal: goal.slice(0, LIMITS.goalChars),
    acceptanceCriteria: criteria.map((c) => String(c).slice(0, LIMITS.criteriaChars)).slice(0, LIMITS.criteria),
    status,
    dependencies: [...deps],
    parentTaskId: isValidId(raw.parentTaskId) ? raw.parentTaskId : null,
    assignedRunId: isValidId(raw.assignedRunId) ? raw.assignedRunId : null,
    priority: Number.isFinite(Number(raw.priority)) ? Number(raw.priority) : 0,
    createdAt: Number.isFinite(Number(raw.createdAt)) ? Number(raw.createdAt) : now,
    updatedAt: now,
    planRevision: Number.isFinite(Number(raw.planRevision)) ? Math.floor(Number(raw.planRevision)) : 1,
  };
}

function validateRunRecord(raw) {
  if (!raw || typeof raw !== 'object') throw new Error('run record must be an object');
  if (!isValidId(raw.taskId)) throw new Error('run record requires a valid taskId');
  const engine = raw.engine || 'api';
  if (!ENGINES.has(engine)) throw new Error('unknown engine: ' + engine);
  const status = raw.status || 'queued';
  if (!RUN_STATUSES.has(status)) throw new Error('unknown run status: ' + status);
  return {
    id: isValidId(raw.id) ? raw.id : newId('run'),
    taskId: raw.taskId,
    parentRunId: isValidId(raw.parentRunId) ? raw.parentRunId : null,
    sessionId: isValidId(raw.sessionId) ? raw.sessionId : null,
    cliSessionId: isValidId(raw.cliSessionId) ? raw.cliSessionId : null,
    engineRunId: isValidId(raw.engineRunId) ? raw.engineRunId : null,
    failureReason: raw.failureReason == null ? null : String(raw.failureReason).slice(0, 1000),
    engine,
    mode: String(raw.mode || 'agent').slice(0, 40),
    model: raw.model == null ? null : String(raw.model).slice(0, 200),
    permissionProfile: String(raw.permissionProfile || 'agent').slice(0, 60),
    status,
    workerIndex: Number.isFinite(Number(raw.workerIndex)) ? Math.floor(Number(raw.workerIndex)) : null,
    worktree: raw.worktree && typeof raw.worktree === 'object'
      ? { path: String(raw.worktree.path || '').slice(0, 500), branch: String(raw.worktree.branch || '').slice(0, 200) }
      : null,
    contextSnapshotId: isValidId(raw.contextSnapshotId) ? raw.contextSnapshotId : null,
    usage: raw.usage && typeof raw.usage === 'object' ? raw.usage : null,
    startedAt: Number.isFinite(Number(raw.startedAt)) ? Number(raw.startedAt) : null,
    finishedAt: Number.isFinite(Number(raw.finishedAt)) ? Number(raw.finishedAt) : null,
    // Phase C: per-worker / per-stage children for Swarm and Orchestrator
    // runs, correlated under the durable run. Bounded (32) and closed-schema.
    isolated: typeof raw.isolated === 'boolean' ? raw.isolated : null,
    permissionNote: raw.permissionNote == null ? null : String(raw.permissionNote).slice(0, 500),
    children: Array.isArray(raw.children) ? raw.children.slice(0, 32).map((c, i) => ({
      index: Number.isFinite(Number(c && c.index)) ? Math.max(0, Math.floor(Number(c.index))) : i,
      kind: c && c.kind === 'stage' ? 'stage' : 'worker',
      title: String(c && c.title || '').slice(0, 200),
      status: ['pending', 'running', 'done', 'failed', 'cancelled'].includes(c && c.status) ? c.status : 'pending',
      startedAt: Number.isFinite(Number(c && c.startedAt)) ? Number(c.startedAt) : null,
      finishedAt: Number.isFinite(Number(c && c.finishedAt)) ? Number(c.finishedAt) : null,
      changedFiles: Number.isFinite(Number(c && c.changedFiles)) ? Math.max(0, Math.floor(Number(c.changedFiles))) : 0,
      usageTokens: Number.isFinite(Number(c && c.usageTokens)) ? Math.max(0, Math.floor(Number(c.usageTokens))) : null,
      error: c && c.error ? String(c.error).slice(0, 300) : null,
      worktree: c && c.worktree && typeof c.worktree === 'object' ? { branch: String(c.worktree.branch || '').slice(0, 200) } : null,
    })) : [],
    review: raw.review && typeof raw.review === 'object' ? {
      workers: Array.isArray(raw.review.workers) ? raw.review.workers.slice(0, 32).map((w, i) => ({
        index: Number.isFinite(Number(w && w.index)) ? Math.max(0, Math.floor(Number(w.index))) : i,
        title: String(w && w.title || '').slice(0, 200),
        ok: !!(w && w.ok),
        changedFiles: Number.isFinite(Number(w && w.changedFiles)) ? Math.max(0, Math.floor(Number(w.changedFiles))) : 0,
      })) : [],
    } : null,
  };
}

/* Validate a whole plan (list of task-like records): per-task schema,
 * referential integrity (deps must exist), and acyclicity. Returns the
 * normalized tasks in input order. Throws actionable errors. */
function validatePlan(rawTasks, opts = {}) {
  if (!Array.isArray(rawTasks)) throw new Error('plan must be an array of tasks');
  if (rawTasks.length > LIMITS.tasksPerPlan) throw new Error('plan exceeds ' + LIMITS.tasksPerPlan + ' tasks');
  const tasks = rawTasks.map((t) => validateTask(t, opts));
  const ids = new Set();
  for (const t of tasks) {
    if (ids.has(t.id)) throw new Error('duplicate task id: ' + t.id);
    ids.add(t.id);
  }
  for (const t of tasks) {
    for (const d of t.dependencies) {
      if (d === t.id) throw new Error('task ' + t.id + ' depends on itself');
      if (!ids.has(d)) throw new Error('task ' + t.id + ' depends on unknown task ' + d);
    }
  }
  const cycle = findCycle(tasks);
  if (cycle) throw new Error('plan has a dependency cycle: ' + cycle.join(' -> '));
  return tasks;
}

/* DFS cycle detection over dependency edges. Returns the cycle path or null. */
function findCycle(tasks) {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const state = new Map(); // id -> 1 visiting | 2 done
  const stack = [];
  function visit(id) {
    state.set(id, 1);
    stack.push(id);
    for (const dep of byId.get(id).dependencies || []) {
      if (!byId.has(dep)) continue;
      const s = state.get(dep) || 0;
      if (s === 1) return [...stack.slice(stack.indexOf(dep)), dep];
      if (s === 0) { const c = visit(dep); if (c) return c; }
    }
    stack.pop();
    state.set(id, 2);
    return null;
  }
  for (const t of tasks) {
    if ((state.get(t.id) || 0) === 0) { const c = visit(t.id); if (c) return c; }
  }
  return null;
}

/* The set of tasks whose dependencies have ALL completed (status done).
 * Deterministic order: priority desc, then createdAt asc, then id — the
 * scheduler (Phase B) dispatches in this order under its concurrency cap. */
function readyTasks(tasks) {
  const byId = new Map((tasks || []).map((t) => [t.id, t]));
  return (tasks || [])
    .filter((t) => t.status !== 'done' && t.status !== 'cancelled' && t.status !== 'running')
    .filter((t) => (t.dependencies || []).every((d) => { const dep = byId.get(d); return dep && dep.status === 'done'; }))
    .sort((a, b) => (b.priority || 0) - (a.priority || 0) || (a.createdAt || 0) - (b.createdAt || 0) || String(a.id).localeCompare(String(b.id)));
}

/* Tasks that can never run because a dependency failed/was cancelled.
 * The scheduler surfaces these as blocked for explicit retry/override —
 * it never silently skips or runs them. */
function blockedTasks(tasks) {
  const byId = new Map((tasks || []).map((t) => [t.id, t]));
  return (tasks || []).filter((t) =>
    (t.dependencies || []).some((d) => { const dep = byId.get(d); return dep && (dep.status === 'failed' || dep.status === 'cancelled'); })
  );
}

/* Correlation envelope stamped on Cockpit events (Phase A contract).
 * Every event carries task/run/session correlation + source + bounded ts;
 * unknown fields are dropped so payloads stay bounded by construction. */
function correlate(evt, { taskId = null, runId = null, sessionId = null, parentRunId = null, workerId = null, source = 'scheduler' } = {}) {
  if (!evt || typeof evt !== 'object') throw new Error('event must be an object');
  const out = { ...evt };
  if (isValidId(taskId)) out.taskId = taskId;
  if (isValidId(runId)) out.runId = runId;
  if (isValidId(sessionId)) out.sessionId = sessionId;
  if (isValidId(parentRunId)) out.parentRunId = parentRunId;
  if (isValidId(workerId)) out.workerId = workerId;
  out.source = ['api', 'cli', 'scheduler', 'user'].includes(source) ? source : 'scheduler';
  if (!Number.isFinite(Number(out.ts))) out.ts = Date.now();
  out.eventId = isValidId(out.eventId) ? out.eventId : newId('evt');
  return out;
}

module.exports = {
  TASK_STATUSES, RUN_STATUSES, ENGINES, LIMITS,
  isValidId, newId, validateTask, validateRunRecord, validatePlan,
  findCycle, readyTasks, blockedTasks, correlate,
};
