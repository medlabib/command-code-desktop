'use strict';
/* Cockpit Phase B — serial-first scheduler core (state transitions only).
 *
 * This module decides WHAT may run next and tracks attempts; it does NOT
 * execute agents yet (dispatch wiring lands with the Cockpit UI phase).
 * Keeping execution out of the scheduler core is deliberate: the state
 * machine, dependency gates, idempotency, and recovery semantics get
 * pinned by tests before any writer is attached.
 *
 * Invariants:
 *  - Serial by default: `concurrency` is a hard ceiling, default 1.
 *    Raising it is an explicit caller decision, never a silent default.
 *  - A task dispatches only when every dependency is `done`.
 *  - Dependents of failed/cancelled tasks become `blocked` (visible,
 *    retryable) — never silently skipped or run.
 *  - One idempotency key per attempt: re-dispatching the same key returns
 *    the same run record instead of launching a duplicate.
 *  - Cancellation cascades parent → children when `cascade: true`;
 *    single-task cancellation never touches siblings.
 */

const store = require('./task-store');
const contracts = require('./tasks');

const DEFAULT_CONCURRENCY = 1;
const MAX_CONCURRENCY = 8;

function clampConcurrency(v) {
  const n = Math.floor(Number(v));
  if (!Number.isFinite(n) || n < 1) return DEFAULT_CONCURRENCY;
  return Math.min(n, MAX_CONCURRENCY);
}

/* Dry-run view of a plan: what is ready now, what is blocked and why, and
 * the serial dispatch order (dependency-respecting, priority-ordered).
 * Pure read — safe to call before any approval. */
function dryRun(tasks) {
  const list = Array.isArray(tasks) ? tasks : store.listTasks();
  const ready = contracts.readyTasks(list).map((t) => t.id);
  const blocked = contracts.blockedTasks(list).map((t) => ({ id: t.id, reason: 'dependency failed or cancelled' }));
  const byId = new Map(list.map((t) => [t.id, t]));
  // Topological order (deps before dependents), stable by the ready order.
  const order = [];
  const seen = new Set();
  const visit = (t) => {
    if (seen.has(t.id)) return;
    seen.add(t.id);
    for (const d of t.dependencies || []) { const dep = byId.get(d); if (dep) visit(dep); }
    order.push(t.id);
  };
  for (const t of list) visit(t);
  return { ready, blocked, order, total: list.length };
}

/* Plan one dispatch decision without mutating anything:
 *  - { action: 'dispatch', task }      — dependencies done, slot available
 *  - { action: 'wait', reason }        — concurrency ceiling reached
 *  - { action: 'blocked', task, reason } — a dependency failed/cancelled
 *  - { action: 'none' }                — nothing runnable right now */
function planNext({ tasks: taskList, activeRuns = 0, concurrency = DEFAULT_CONCURRENCY } = {}) {
  const list = Array.isArray(taskList) ? taskList : store.listTasks();
  const ready = contracts.readyTasks(list);
  if (!ready.length) return { action: 'none' };
  if (activeRuns >= clampConcurrency(concurrency)) {
    return { action: 'wait', reason: 'concurrency ceiling reached (' + clampConcurrency(concurrency) + ')', ready: ready.map((t) => t.id) };
  }
  return { action: 'dispatch', task: ready[0] };
}

/* Choose the highest-priority queued attempt whose dependencies have
 * completed. This is separate from planNext because unqueued draft tasks
 * must never start merely because they are dependency-ready. */
function nextQueuedRun({ tasks: taskList, runs: runList, activeRuns = 0, concurrency = DEFAULT_CONCURRENCY } = {}) {
  const list = Array.isArray(taskList) ? taskList : store.listTasks();
  const attempts = Array.isArray(runList) ? runList : store.listRuns();
  const limit = clampConcurrency(concurrency);
  if (activeRuns >= limit) return { action: 'wait', reason: 'concurrency ceiling reached (' + limit + ')' };

  const byId = new Map(list.map((t) => [t.id, t]));
  const readyIds = new Set(contracts.readyTasks(list).map((t) => t.id));
  const queued = attempts.filter((r) => r.status === 'queued' && readyIds.has(r.taskId));
  queued.sort((a, b) => {
    const ta = byId.get(a.taskId), tb = byId.get(b.taskId);
    return (tb.priority || 0) - (ta.priority || 0) || (ta.createdAt || 0) - (tb.createdAt || 0) || String(a.id).localeCompare(String(b.id));
  });
  if (!queued.length) return { action: 'none' };
  return { action: 'dispatch', task: byId.get(queued[0].taskId), run: queued[0] };
}

/* Mark queued dependents visibly blocked after a prerequisite failed or
 * was cancelled. Their queued attempt is failed, not left as a phantom job. */
function blockFailedDependents() {
  const all = store.listTasks();
  const blocked = contracts.blockedTasks(all);
  const changed = [];
  for (const task of blocked) {
    if (task.status === 'done' || task.status === 'blocked') continue;
    store.setTaskStatus(task.id, 'blocked');
    for (const run of store.runsForTask(task.id)) {
      if (run.status === 'queued') store.setRunStatus(run.id, 'failed', { failureReason: 'dependency failed or cancelled' });
    }
    changed.push(task.id);
  }
  return changed;
}

/* Queue a task for execution: draft/ready → queued, and create its run
 * record under an idempotency key. Re-queueing with the same key returns
 * the existing run (no duplicate attempt). Does not execute anything. */
function queueTask(taskId, { idempotencyKey = null, engine = 'api', mode = 'agent', model = null, permissionProfile = 'agent' } = {}) {
  const task = store.getTask(taskId);
  if (!task) throw new Error('task not found: ' + String(taskId).slice(0, 60));
  const key = idempotencyKey == null
    ? 'attempt:' + taskId + ':' + (task.planRevision || 1)
    : String(idempotencyKey).slice(0, 200);
  const existing = key ? store.listRuns().find((r) => r.idempotencyKey === key) : null;
  if (existing) return { run: existing, created: false };
  if (task.status === 'done') throw new Error('task already done: ' + taskId);
  if (task.status === 'running') throw new Error('task already running: ' + taskId);
  const blocked = contracts.blockedTasks([task, ...store.listTasks().filter((t) => t.id !== taskId)]);
  if (blocked.some((t) => t.id === taskId)) {
    store.setTaskStatus(taskId, 'blocked');
    throw new Error('task ' + taskId + ' is blocked by a failed/cancelled dependency');
  }
  const { run, created } = store.createRun(
    { taskId, engine, mode, model, permissionProfile, status: 'queued' },
    { idempotencyKey: key }
  );
  if (created) store.setTaskStatus(taskId, 'queued');
  return { run, created };
}

/* Cancel a task and (optionally) cascade to descendants. Single-task
 * cancellation never touches siblings. Active runs are marked cancelled;
 * the server forwards cancellation to the corresponding live API run. */
function cancelTask(taskId, { cascade = false } = {}) {
  const task = store.getTask(taskId);
  if (!task) return { cancelled: [], missing: true };
  const doomed = new Set([taskId]);
  if (cascade) {
    let grew = true;
    while (grew) {
      grew = false;
      for (const t of store.listTasks()) {
        if (!doomed.has(t.id) && (t.dependencies || []).some((d) => doomed.has(d))) { doomed.add(t.id); grew = true; }
      }
    }
  }
  const cancelled = [];
  for (const id of doomed) {
    const t = store.getTask(id);
    if (!t || t.status === 'done') continue;
    store.setTaskStatus(id, 'cancelled');
    for (const r of store.runsForTask(id)) {
      if (!['done', 'failed', 'cancelled'].includes(r.status)) store.setRunStatus(r.id, 'cancelled');
    }
    cancelled.push(id);
  }
  return { cancelled };
}

/* Retry a failed/blocked task: failed task → queued again under a NEW
 * attempt key (the old attempt record stays as history). Dependents stay
 * blocked until this task reaches done again. */
function retryTask(taskId, { engine = 'api', mode = 'agent', model = null, permissionProfile = 'agent' } = {}) {
  const task = store.getTask(taskId);
  if (!task) throw new Error('task not found: ' + String(taskId).slice(0, 60));
  if (!['failed', 'blocked', 'cancelled'].includes(task.status)) {
    throw new Error('only failed/blocked/cancelled tasks can be retried (current: ' + task.status + ')');
  }
  const key = 'attempt:' + taskId + ':' + Date.now().toString(36) + ':' + Math.floor(Math.random() * 1e6).toString(36);
  store.setTaskStatus(taskId, 'queued');
  const { run, created } = store.createRun(
    { taskId, engine, mode, model, permissionProfile, status: 'queued' },
    { idempotencyKey: key }
  );
  return { run, created };
}

module.exports = {
  DEFAULT_CONCURRENCY, MAX_CONCURRENCY, clampConcurrency,
  dryRun, planNext, nextQueuedRun, blockFailedDependents, queueTask, cancelTask, retryTask,
};
