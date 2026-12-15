'use strict';
/* Swarm & Orchestrator on top of the Provider-API agent loop.
 *
 * Swarm: split a goal into parallel sub-tasks (one planning model call returns
 * JSON task list), run them concurrently with a bounded pool, each in its own
 * worktree branch (fresh git worktree) so edits don't collide; results merged
 * via user review (branches listed in the panel). Falls back to shared root
 * when the workspace is not a git repo.
 *
 * Orchestrator: a Lead planner model breaks the goal into stages with
 * sequential dependencies; each stage runs as an agent turn, then a reviewer
 * pass summarizes. Stages run one-at-a-time (pipeline) in the main workspace
 * (or a dedicated worktree).
 */

const fs = require('fs');
const path = require('path');
const providers = require('./providers');
const { runAgent } = require('./agent');
const ws = require('./workspace');

/* Planner/summary calls go through the normalized adapter so Claude-only
 * (/messages) and Responses-preferred models work in swarm/orchestrator too. */
async function planStreamText({ model, modelMeta, system, messages, signal }) {
  const adapter = providers.adapterForModel(model, modelMeta);
  const res = await adapter.stream({ model, modelMeta, system, messages, signal, onDelta: () => {} });
  return res;
}

/* Per-worker cancellation registry: workerRunId -> AbortController.
 * The parent run's signal fans out to all workers; `/api/runs/cancel-worker
 * {runId: "<parent>:w<index>"}` aborts just that worker. */
const workerControllers = new Map();
function cancelWorker(workerRunId) {
  const c = workerControllers.get(workerRunId);
  if (!c) return false;
  try { c.abort(); } catch (_) {}
  return true;
}
function listWorkers() { return [...workerControllers.keys()]; }

/* Balanced-object extraction (string-aware): returns the first complete
 * {...} substring or null. */
function extractJsonObject(text) {
  const start = String(text || '').indexOf('{');
  if (start < 0) return null;
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (esc) { esc = false; continue; }
    if (c === '\\' && inStr) { esc = true; continue; }
    if (c === '"') { inStr = !inStr; continue; }
    if (inStr) continue;
    if (c === '{') depth++;
    else if (c === '}' && --depth === 0) return text.slice(start, i + 1);
  }
  return null;
}

async function planTasks({ model, modelMeta, goal, emit, signal, kind }) {
  const system = kind === 'orchestrator'
    ? 'You are an orchestrator. Break the goal into ordered stages. Reply with ONLY JSON: {"stages":[{"title":"...","prompt":"self-contained sub-task prompt for a coding agent"}]}. 2-5 stages, dependency order.'
    : 'You are a swarm planner. Break the goal into independent parallel sub-tasks. Reply with ONLY JSON: {"tasks":[{"title":"...","prompt":"self-contained sub-task prompt for a coding agent"}]}. 2-6 tasks, each independently completable.';
  const res = await planStreamText({
    model, modelMeta, system, signal,
    messages: [{ role: 'user', content: goal }],
  });
  const text = res.content || '';
  const jsonText = extractJsonObject(text);
  if (!jsonText) throw new Error('planner returned no JSON plan');
  const j = JSON.parse(jsonText);
  const items = j.tasks || j.stages || [];
  if (!Array.isArray(items) || !items.length) throw new Error('planner returned an empty plan');
  return items.slice(0, 8).map((t, i) => ({
    index: i,
    title: String((t && t.title) || ('Task ' + (i + 1))).slice(0, 200),
    prompt: String((t && (t.prompt || t.title)) || goal).slice(0, 8000),
  }));
}

/* Bounded-concurrency map. */
async function pool(items, size, worker) {
  const results = new Array(items.length);
  let next = 0;
  async function loop() {
    while (next < items.length) {
      const i = next++;
      try { results[i] = await worker(items[i], i); }
      catch (e) { results[i] = { error: String(e && e.message || e) }; }
    }
  }
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, loop));
  return results;
}

async function runSwarm({ runId, sessionId, root, model, modelMeta, goal, emit, signal, concurrency = 3, maxTurns = 20, onTimeline }) {
  const tl = (evt) => { try { if (onTimeline) onTimeline({ runId, ts: Date.now(), ...evt }); } catch (_) {} };
  emit({ type: 'swarm-plan-start', runId });
  const tasks = await planTasks({ model, modelMeta, goal, emit, signal, kind: 'swarm' });
  emit({ type: 'swarm-plan', runId, tasks });
  tl({ type: 'swarm-plan', tasks: tasks.map((t) => ({ index: t.index, title: t.title })) });

  const isGit = await ws.gitIsRepo(root);
  const workers = [];
  const prepared = [];
  for (let i = 0; i < tasks.length; i++) {
    let wtRoot = root, wt = null;
    if (isGit) {
      try {
        wt = await ws.gitWorktreeAdd(root, 'swarm-' + runId.slice(-4) + '-' + i);
        wtRoot = wt.path;
      } catch (e) {
        emit({ type: 'swarm-worktree-error', runId, index: i, error: String(e.message || e) });
      }
    }
    prepared.push({ ...tasks[i], root: wtRoot, worktree: wt });
  }
  // Disclosure (never invisible YOLO): workers auto-apply edits/shell with
  // no approval prompts. `isolated` is true only when EVERY worker got its
  // own worktree; otherwise workers share the workspace root directly.
  const isolated = prepared.length > 0 && prepared.every((p) => !!p.worktree);
  const permissionNote = isolated
    ? 'Swarm workers run unattended (YOLO) inside isolated git worktrees; review each branch before merging manually.'
    : 'Swarm workers run unattended (YOLO) in the SHARED workspace root (no worktree isolation) — edits apply directly and may race; review carefully.';
  emit({ type: 'swarm-start', runId, count: prepared.length, git: isGit, isolated, permissionNote });
  tl({ type: 'swarm-start', count: prepared.length, git: isGit, isolated, permissionNote });

  await pool(prepared, concurrency, async (task) => {
    emit({ type: 'swarm-task-start', runId, index: task.index, title: task.title, worktree: task.worktree });
    const workerRunId = runId + ':w' + task.index;
    const wc = new AbortController();
    workerControllers.set(workerRunId, wc);
    const onParentAbort = () => { try { wc.abort(); } catch (_) {} };
    if (signal) {
      if (signal.aborted) onParentAbort();
      else signal.addEventListener('abort', onParentAbort, { once: true });
    }
    const localEmit = (evt) => {
      if (['token', 'tool-start', 'tool-end', 'edit', 'edit-proposed', 'approval-request', 'turn-start', 'turn-end'].includes(evt.type)) {
        emit({ ...evt, swarmIndex: task.index, tool: evt.name || evt.tool });
      } else {
        emit({ ...evt, swarmIndex: task.index });
      }
    };
    try {
      const r = await runAgent({
        runId: workerRunId, sessionId, root: task.root, model, modelMeta, mode: 'yolo',
        prompt: task.prompt, history: [], emit: localEmit, signal: wc.signal, maxTurns,
        onTimeline: onTimeline ? (evt) => { try { onTimeline({ ...evt, swarmIndex: task.index }); } catch (_) {} } : undefined,
      });
      const cancelled = wc.signal.aborted;
      task.changedFiles = r.changedFiles || [];
      task._ok = !!r.ok && !cancelled;
      emit({ type: 'swarm-task-done', runId, index: task.index, title: task.title, ok: !!r.ok && !cancelled, cancelled, worktree: task.worktree, changedFiles: task.changedFiles, usage: r.usage || null, text: (r.text || '').slice(0, 1500) });
      tl({ type: 'swarm-task-done', index: task.index, title: task.title, ok: !!r.ok && !cancelled, cancelled, changedFiles: task.changedFiles, text: (r.text || '').slice(0, 1500) });
      return { index: task.index, ok: !!r.ok && !cancelled, cancelled, worktree: task.worktree, changedFiles: task.changedFiles, text: (r.text || '').slice(0, 1500) };
    } catch (e) {
      task._ok = false;
      emit({ type: 'swarm-task-done', runId, index: task.index, title: task.title, ok: false, cancelled: wc.signal.aborted, error: String(e && e.message || e), worktree: task.worktree });
      tl({ type: 'swarm-task-done', index: task.index, title: task.title, ok: false, cancelled: wc.signal.aborted, error: String(e && e.message || e) });
      return { index: task.index, ok: false, cancelled: wc.signal.aborted, worktree: task.worktree, error: String(e && e.message || e) };
    } finally {
      workerControllers.delete(workerRunId);
    }
  });

  // Reviewer pass over the shared goal
  try {
    const summary = await planStreamText({
      model, modelMeta, signal,
      system: 'You are a swarm lead. Summarize what the parallel workers did, flag conflicts, and list exact next steps (e.g. git merge commands for each worktree branch). Be concise.',
      messages: [{ role: 'user', content: goal }],
    });
    emit({ type: 'swarm-summary', runId, text: summary.content || '' });
    tl({ type: 'swarm-summary', text: (summary.content || '').slice(0, 4000) });
  } catch (_) {}

  // Structured merge-review payload: per-worker branch + changed-file counts
  // (best-effort; `unavailable` when git can't spawn in this environment).
  const review = await buildSwarmReview(prepared);
  emit({ type: 'swarm-review', runId, review });
  tl({ type: 'swarm-review', review });
  const anyWorkerOk = prepared.some((p) => p._ok);
  if (signal && signal.aborted) {
    emit({ type: 'run-aborted', runId });
    tl({ type: 'run-aborted' });
    return { ok: false, aborted: true, tasks: prepared.length, review };
  }
  if (!anyWorkerOk) {
    const failMsg = 'Swarm: no worker succeeded (' + prepared.length + ' attempted)';
    emit({ type: 'run-error', runId, error: failMsg, errorCode: 'swarm-failed', review });
    tl({ type: 'run-error', error: failMsg, code: 'swarm-failed' });
    return { ok: false, tasks: prepared.length, review };
  }
  emit({ type: 'run-done', runId, mode: 'swarm', worktrees: prepared.map((p) => p.worktree).filter(Boolean), review });
  tl({ type: 'run-done', mode: 'swarm' });
  return { ok: true, tasks: prepared.length, review };
}

/* Detect files touched by more than one worker (potential merge conflicts).
 * Pure: works from each worker's reported changedFiles, git or no git. */
function detectOverlaps(items) {
  const byFile = new Map();
  for (const it of items) {
    for (const f of it.changedFiles || []) {
      if (!byFile.has(f)) byFile.set(f, []);
      byFile.get(f).push(it.index);
    }
  }
  return [...byFile.entries()]
    .filter(([, idxs]) => idxs.length > 1)
    .map(([path, workers]) => ({ path, workers }));
}

/* Per-worktree review info: branch, path, files changed vs HEAD, merge cmd. */
async function buildSwarmReview(prepared) {
  const items = [];
  for (const p of prepared) {
    const item = {
      index: p.index, title: p.title,
      branch: p.worktree ? p.worktree.branch : null,
      worktreePath: p.worktree ? p.worktree.path : null,
      changedFiles: p.changedFiles || null,
      unavailable: false,
    };
    if (p.worktree) {
      try {
        const st = await ws.gitStatus(p.worktree.path);
        if (st.unavailable) item.unavailable = true;
        else if (st.repo && !item.changedFiles) item.changedFiles = (st.files || []).map((f) => f.path);
        item.mergeCommand = 'git merge ' + p.worktree.branch;
      } catch (_) { item.unavailable = true; }
    }
    items.push(item);
  }
  const conflicts = detectOverlaps(items);
  const conflictNote = conflicts.length
    ? '⚠ ' + conflicts.length + ' file(s) touched by multiple workers — expect merge conflicts: ' + conflicts.map((c) => c.path + ' (workers ' + c.workers.join(', ') + ')').join('; ') + '.'
    : '';
  const baseNote = items.some((i) => i.unavailable)
    ? 'git unavailable here — counts omitted; merge commands still apply on a normal shell.'
    : 'Review each branch, then merge deliberately: git merge <branch> per worker.';
  return { workers: items, conflicts, note: conflictNote ? conflictNote + ' ' + baseNote : baseNote };
}

async function runOrchestrator({ runId, sessionId, root, model, modelMeta, goal, emit, signal, maxTurns = 20, useWorktree = false, onTimeline }) {
  const tl = (evt) => { try { if (onTimeline) onTimeline({ runId, ts: Date.now(), ...evt }); } catch (_) {} };
  emit({ type: 'orch-plan-start', runId });
  const stages = await planTasks({ model, modelMeta, goal, emit, signal, kind: 'orchestrator' });

  // Resolve the working root BEFORE announcing the plan so the disclosure
  // can state where stage edits land. Stages run in Agent mode (every edit /
  // shell command needs approval) — unlike swarm workers, nothing here is
  // unattended; but when no worktree is used, approved edits apply to the
  // shared workspace root, and the user should know that up front.
  let workRoot = root, wt = null;
  if (useWorktree && (await ws.gitIsRepo(root))) {
    try { wt = await ws.gitWorktreeAdd(root, 'orch-' + runId.slice(-4)); workRoot = wt.path; }
    catch (e) { emit({ type: 'orch-worktree-error', runId, error: String(e.message || e) }); }
  }
  const permissionNote = wt
    ? 'Orchestrator stages run in Agent mode (approvals required) inside worktree ' + wt.path + '.'
    : 'Orchestrator stages run in Agent mode (approvals required) in the workspace root directly.';
  emit({ type: 'orch-plan', runId, stages, permissionNote, worktree: wt });
  tl({ type: 'orch-plan', stages: stages.map((s) => ({ index: s.index, title: s.title })), permissionNote });
  const history = [];
  const results = [];
  for (const stage of stages) {
    if (signal && signal.aborted) break;
    emit({ type: 'orch-stage-start', runId, index: stage.index, title: stage.title, worktree: wt });
    const localEmit = (evt) => emit({ ...evt, orchIndex: stage.index });
    const r = await runAgent({
      runId: runId + ':s' + stage.index, sessionId, root: workRoot, model, modelMeta, mode: 'agent',
      prompt: stage.prompt, history, emit: localEmit, signal, maxTurns,
      onTimeline: onTimeline ? (evt) => { try { onTimeline({ ...evt, orchIndex: stage.index }); } catch (_) {} } : undefined,
    });
    results.push({ index: stage.index, title: stage.title, ok: !!r.ok, text: (r.text || '').slice(0, 1200) });
    history.push({ role: 'user', content: stage.prompt }, { role: 'assistant', content: r.text || '(stage failed)' });
    emit({ type: 'orch-stage-done', runId, index: stage.index, title: stage.title, ok: !!r.ok, worktree: wt, usage: r.usage || null });
    tl({ type: 'orch-stage-done', index: stage.index, title: stage.title, ok: !!r.ok });
    if (signal && signal.aborted) break;
    // Dependent stages build on this stage's output: a failed stage stops
    // the pipeline instead of poisoning every later stage's premise.
    if (!r.ok) break;
  }
  try {
    const summary = await planStreamText({
      model, modelMeta, signal,
      system: 'You are the orchestrator reviewer. Given the goal and stage outcomes, summarize what was done, what remains, and risks. Suggest verification commands.',
      messages: [{ role: 'user', content: 'Goal: ' + goal + '\n\nStages:\n' + results.map((r) => '- ' + r.title + ': ' + (r.ok ? 'OK' : 'FAILED') + ' — ' + (r.text || '').slice(0, 300)).join('\n') }],
    });
    emit({ type: 'orch-summary', runId, text: summary.content || '' });
    tl({ type: 'orch-summary', text: (summary.content || '').slice(0, 4000) });
  } catch (_) {}
  const anyOk = results.some((r) => r.ok);
  if (signal && signal.aborted) {
    emit({ type: 'run-aborted', runId });
    tl({ type: 'run-aborted' });
    return { ok: false, aborted: true, stages: stages.length };
  }
  if (!anyOk) {
    const failMsg = 'Orchestrator: no stage succeeded (' + results.length + ' attempted)';
    emit({ type: 'run-error', runId, error: failMsg, errorCode: 'orch-failed', results });
    tl({ type: 'run-error', error: failMsg, code: 'orch-failed' });
    return { ok: false, stages: stages.length };
  }
  emit({ type: 'run-done', runId, mode: 'orchestrator', worktree: wt, results });
  tl({ type: 'run-done', mode: 'orchestrator' });
  return { ok: anyOk, stages: stages.length };
}

module.exports = { runSwarm, runOrchestrator, planTasks, cancelWorker, listWorkers, buildSwarmReview, detectOverlaps, extractJsonObject, _workerControllers: workerControllers };
