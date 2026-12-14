'use strict';
/* Cockpit Phase A contracts: usage ledger, task/DAG schema, capability
 * registry. Pure modules — no network, no spawn, no server boot. */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const usage = require('../server/usage');
const tasks = require('../server/tasks');
const caps = require('../server/capabilities');

/* ---------- usage ledger ---------- */

test('usage.normalizeUsage accepts every adapter shape, null on unreported', () => {
  assert.deepStrictEqual(
    usage.normalizeUsage({ prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }),
    { inputTokens: 10, outputTokens: 5, cachedInputTokens: 0, reasoningTokens: 0, totalTokens: 15 });
  const resp = usage.normalizeUsage({
    input_tokens: 100, output_tokens: 40, total_tokens: 140,
    input_tokens_details: { cached_tokens: 30 }, output_tokens_details: { reasoning_tokens: 12 },
  });
  assert.strictEqual(resp.cachedInputTokens, 30);
  assert.strictEqual(resp.reasoningTokens, 12);
  assert.strictEqual(usage.normalizeUsage(null), null);
  assert.strictEqual(usage.normalizeUsage({}), null, 'empty object = not reported, not zero');
  assert.strictEqual(usage.normalizeUsage({ prompt_tokens: 0, completion_tokens: 0 }), null);
});

test('usage.makeEntry stamps leaf provenance; mixed rejected as a leaf', () => {
  const e = usage.makeEntry({ prompt_tokens: 1, completion_tokens: 2 }, { provenance: 'provider', durationMs: 50, toolCalls: 3 });
  assert.strictEqual(e.provenance, 'provider');
  assert.strictEqual(e.totalTokens, 3, 'total derived when undeclared');
  assert.throws(() => usage.makeEntry({ prompt_tokens: 1 }, { provenance: 'mixed' }), /leaf provenance/);
  assert.throws(() => usage.makeEntry({ prompt_tokens: 1 }, {}), /leaf provenance/);
  const noPrice = usage.makeEntry({ prompt_tokens: 1 }, { provenance: 'cli' });
  assert.strictEqual(noPrice.cost, null, 'unknown pricing stays null — never invented');
  const priced = usage.makeEntry({ prompt_tokens: 1 }, { provenance: 'provider', cost: { amount: 0.01, currency: 'USD', source: 'price-sheet', asOf: 1 } });
  assert.strictEqual(priced.cost.amount, 0.01);
});

test('usage.sumLeaves derives parent totals from leaves only (double-count guard)', () => {
  const a = usage.makeEntry({ prompt_tokens: 10, completion_tokens: 5 }, { provenance: 'provider', durationMs: 100 });
  const b = usage.makeEntry({ input_tokens: 20, output_tokens: 5 }, { provenance: 'cli', durationMs: 200 });
  const aggregate = { ...usage.sumLeaves([a, b]), aggregate: true };
  const total = usage.sumLeaves([a, b, aggregate]);
  assert.strictEqual(total.inputTokens, 30);
  assert.strictEqual(total.totalTokens, 40, 'aggregate parent entry NOT re-summed');
  assert.strictEqual(total.durationMs, 300);
  assert.strictEqual(total.provenance, 'mixed');
  assert.strictEqual(total.leaves, 2);
  const single = usage.sumLeaves([a]);
  assert.strictEqual(single.provenance, 'provider');
  assert.strictEqual(usage.sumLeaves([]).provenance, null);
  assert.strictEqual(usage.sumLeaves([a]).cost, null, 'no invented cost');
});

test('usage.checkBudget: threshold pauses, absence never blocks', () => {
  const total = { totalTokens: 1500 };
  assert.strictEqual(usage.checkBudget(total, 1000).over, true);
  assert.strictEqual(usage.checkBudget(total, 2000).over, false);
  assert.strictEqual(usage.checkBudget(total, null).over, false);
  assert.strictEqual(usage.checkBudget(total, 0).over, false);
});

/* ---------- tasks / DAG ---------- */

const T = (id, extra = {}) => ({ id, goal: 'goal ' + id, ...extra });

test('tasks.validateTask normalizes, caps, and rejects junk', () => {
  const t = tasks.validateTask({ goal: '  do it  ', dependencies: ['a1'], acceptanceCriteria: ['tests pass'] });
  assert.strictEqual(t.goal, 'do it');
  assert.deepStrictEqual(t.dependencies, ['a1']);
  assert.ok(tasks.isValidId(t.id));
  assert.throws(() => tasks.validateTask({}), /goal is required/);
  assert.throws(() => tasks.validateTask({ goal: 'x', status: 'bogus' }), /unknown task status/);
  assert.throws(() => tasks.validateTask({ goal: 'x', dependencies: ['../evil'] }), /invalid dependency id/);
  assert.throws(() => tasks.validateTask({ goal: 'x', dependencies: ['a1', 'a1'] }), /duplicate/);
  const capped = tasks.validateTask({ goal: 'x'.repeat(8000) });
  assert.strictEqual(capped.goal.length, 8000);
  assert.throws(() => tasks.validateTask({ goal: 'x'.repeat(8001) }), /exceeds 8000/);
});

test('tasks.validateRunRecord keeps cliSessionId separate from sessionId', () => {
  const r = tasks.validateRunRecord({ taskId: 'task-1', engine: 'cli', sessionId: 'sess-app', cliSessionId: 'sess-cli', status: 'running' });
  assert.strictEqual(r.sessionId, 'sess-app');
  assert.strictEqual(r.cliSessionId, 'sess-cli');
  assert.throws(() => tasks.validateRunRecord({ engine: 'api' }), /taskId/);
  assert.throws(() => tasks.validateRunRecord({ taskId: 'task-1', engine: 'carrier-pigeon' }), /unknown engine/);
});

test('tasks.validatePlan: missing deps, self-deps, duplicates, cycles all fail actionably', () => {
  assert.throws(() => tasks.validatePlan([T('a1', { dependencies: ['nope'] })]), /unknown task nope/);
  assert.throws(() => tasks.validatePlan([T('a1', { dependencies: ['a1'] })]), /depends on itself/);
  assert.throws(() => tasks.validatePlan([T('a1'), T('a1')]), /duplicate task id/);
  const cyc = [T('a1', { dependencies: ['a2'] }), T('a2', { dependencies: ['a3'] }), T('a3', { dependencies: ['a1'] })];
  assert.throws(() => tasks.validatePlan(cyc), /cycle: a1 -> a2 -> a3 -> a1/);
  const ok = tasks.validatePlan([T('a1'), T('a2', { dependencies: ['a1'] })]);
  assert.strictEqual(ok.length, 2);
});

test('tasks.readyTasks/blockedTasks: dependency-aware, deterministic order', () => {
  const plan = tasks.validatePlan([
    T('a1', { priority: 1 }),
    T('a2', { dependencies: ['a1'], priority: 9 }),
    T('a3', { dependencies: ['a1'], priority: 5 }),
    T('a4', { dependencies: ['a2'] }),
  ]);
  assert.deepStrictEqual(tasks.readyTasks(plan).map((t) => t.id), ['a1'], 'only dep-free task ready initially');
  const step1 = plan.map((t) => (t.id === 'a1' ? { ...t, status: 'done' } : t));
  assert.deepStrictEqual(tasks.readyTasks(step1).map((t) => t.id), ['a2', 'a3'], 'priority desc breaks the tie');
  const failed = plan.map((t) => (t.id === 'a1' ? { ...t, status: 'failed' } : t));
  assert.deepStrictEqual(tasks.blockedTasks(failed).map((t) => t.id).sort(), ['a2', 'a3'], 'dependents of a failure are blocked, never silently skipped');
});

test('tasks.correlate stamps bounded correlation fields', () => {
  const e = tasks.correlate({ type: 'task-ready', junk: 1 }, { taskId: 'task-1', runId: 'run-9', source: 'cli' });
  assert.strictEqual(e.taskId, 'task-1');
  assert.strictEqual(e.source, 'cli');
  assert.ok(tasks.isValidId(e.eventId));
  assert.ok(Number.isFinite(e.ts));
  const bad = tasks.correlate({ type: 'x' }, { taskId: '../evil', source: 'bogus' });
  assert.strictEqual(bad.taskId, undefined, 'invalid ids dropped');
  assert.strictEqual(bad.source, 'scheduler', 'unknown source coerced to scheduler');
});

/* ---------- capabilities ---------- */

test('capabilities registry is honest: cli-yolo labelled, TTY actions unavailable', () => {
  const all = caps.listCapabilities();
  assert.ok(all.length >= 10);
  const cliRun = caps.capabilityFor('cli.run');
  assert.strictEqual(cliRun.tier, 'cli-yolo');
  assert.match(cliRun.note, /not per-edit approval parity/);
  assert.strictEqual(caps.capabilityFor('cli.tty-slash').engine, 'unavailable');
  assert.strictEqual(caps.capabilityFor('cli.goal-loop').engine, 'unavailable');
  assert.strictEqual(caps.capabilityFor('agent.plan').tier, 'read');
  assert.strictEqual(caps.capabilityFor('does-not-exist'), null);
  for (const e of all) {
    assert.ok(caps.TIERS.has(e.tier), e.id + ' tier valid');
    assert.ok(caps.ENGINES.has(e.engine), e.id + ' engine valid');
    if (e.tier === 'cli-yolo') assert.match(e.note, /--yolo|CLI/, e.id + ' discloses its CLI nature');
  }
});

test('capabilities.checkDrift warns on unverified CLI baselines', () => {
  assert.strictEqual(caps.checkDrift({ version: '0.44.0', outputFormats: ['json'] }).ok, true);
  const drift = caps.checkDrift({ version: '0.99.0', outputFormats: ['yaml'] });
  assert.strictEqual(drift.ok, false);
  assert.ok(drift.warnings.length >= 2);
  assert.strictEqual(caps.checkDrift(null).ok, false, 'no probe = cannot assess (fail-closed)');
  assert.throws(() => caps.validateEntry({ id: 'x', engine: 'warp', tier: 'read' }), /unknown engine/);
});

/* ---------- wiring pins ---------- */

test('cockpit modules are wired into check + docs (coverage script covers them)', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
  for (const f of ['server/usage.js', 'server/tasks.js', 'server/capabilities.js', 'server/task-store.js', 'server/scheduler.js'])
    assert.ok(pkg.scripts.check.includes('node --check ' + f), f + ' in check chain');
  assert.ok(pkg.scripts.test.includes('cockpit.test.js'), 'cockpit suite in test chain');
});

/* ---------- Phase B: durable store + serial scheduler ---------- */

const os = require('os');
const taskStore = require('../server/task-store');
const scheduler = require('../server/scheduler');

function tmpWorkspace() { return fs.mkdtempSync(path.join(os.tmpdir(), 'ccui-cockpit-')); }

test('task-store persists across reload and recovers orphaned queued/running state', () => {
  const root = tmpWorkspace();
  taskStore.attachRoot(root);
  const plan = taskStore.createPlan([
    { id: 'b1', goal: 'first', priority: 2 },
    { id: 'b2', goal: 'second', dependencies: ['b1'], priority: 1 },
    { id: 'b3', goal: 'independent queued task', priority: 0 },
  ]);
  assert.strictEqual(plan.length, 3);
  const queued = scheduler.queueTask('b1', { idempotencyKey: 'boot-attempt-1' });
  const queued2 = scheduler.queueTask('b3', { idempotencyKey: 'boot-attempt-2' });
  assert.strictEqual(queued.created, true);
  assert.strictEqual(queued2.created, true);
  taskStore.setTaskStatus('b1', 'running');
  taskStore.setRunStatus(queued.run.id, 'running');
  taskStore.flushPersist();
  assert.ok(fs.existsSync(path.join(root, '.cmd-ui', 'tasks.json')), 'tasks.json persisted');
  const reloaded = taskStore.load(root);
  assert.strictEqual(reloaded.loaded, 3);
  assert.deepStrictEqual(reloaded.recovered.recoveredTasks, ['b1', 'b3'], 'orphaned running and queued tasks recover to blocked');
  assert.deepStrictEqual(reloaded.recovered.recoveredRuns, [queued.run.id, queued2.run.id], 'orphaned live runs recover as interrupted');
  assert.strictEqual(taskStore.getTask('b1').status, 'blocked');
  assert.strictEqual(taskStore.getTask('b3').status, 'blocked');
  const recoveredRun = taskStore.getRun(queued.run.id);
  assert.strictEqual(recoveredRun.status, 'failed');
  assert.strictEqual(recoveredRun.interrupted, true);
  assert.strictEqual(recoveredRun.failureReason, 'interrupted');
  taskStore.clearForRoot(root);
});

test('scheduler queueing is idempotent and dependency-gated', () => {
  const root = tmpWorkspace();
  taskStore.attachRoot(root);
  taskStore.createPlan([
    { id: 'q1', goal: 'parent' },
    { id: 'q2', goal: 'child', dependencies: ['q1'] },
  ]);
  const first = scheduler.queueTask('q1', { idempotencyKey: 'same-attempt' });
  const second = scheduler.queueTask('q1', { idempotencyKey: 'same-attempt' });
  assert.strictEqual(first.created, true);
  assert.strictEqual(second.created, false);
  assert.strictEqual(second.run.id, first.run.id, 'same key returns the same attempt');
  taskStore.setTaskStatus('q1', 'failed');
  assert.throws(() => scheduler.queueTask('q2', { idempotencyKey: 'child-attempt' }), /blocked by a failed\/cancelled dependency/);
  assert.strictEqual(taskStore.getTask('q2').status, 'blocked');
  taskStore.clearForRoot(root);
});

test('scheduler cancel cascades only when requested; retry creates a fresh attempt', () => {
  const root = tmpWorkspace();
  taskStore.attachRoot(root);
  taskStore.createPlan([
    { id: 'c1', goal: 'root' },
    { id: 'c2', goal: 'child', dependencies: ['c1'] },
    { id: 'c3', goal: 'sibling' },
  ]);
  scheduler.queueTask('c1', { idempotencyKey: 'c1-run' });
  const one = scheduler.cancelTask('c1');
  assert.deepStrictEqual(one.cancelled, ['c1']);
  assert.notStrictEqual(taskStore.getTask('c2').status, 'cancelled', 'sibling/dependent untouched without cascade');
  const retried = scheduler.retryTask('c1', {});
  assert.strictEqual(retried.created, true);
  assert.notStrictEqual(retried.run.idempotencyKey, 'c1-run', 'retry uses a fresh attempt key');
  const cascaded = scheduler.cancelTask('c1', { cascade: true });
  assert.ok(cascaded.cancelled.includes('c1') && cascaded.cancelled.includes('c2'), 'cascade reaches dependents');
  assert.notStrictEqual(taskStore.getTask('c3').status, 'cancelled', 'unrelated sibling survives cascade');
  taskStore.clearForRoot(root);
});

test('task API persists plan, queues idempotently, exports tasks, and wipes only tasks scope', async () => {
  // Reuse the integration harness pattern locally: boot an ephemeral server.
  const root = tmpWorkspace();
  process.env.CC_UI_PORT = '0';
  delete require.cache[require.resolve('../server.js')];
  const { createServer } = require('../server.js');
  const created = createServer({ root, port: 0 });
  const server = created.server;
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + server.address().port;
  const api = async (method, p, body) => {
    const res = await fetch(base + p, { method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch (_) {}
    return { status: res.status, json, text };
  };
  try {
    const made = await api('POST', '/api/tasks', { tasks: [{ id: 'api1', goal: 'via API' }, { id: 'api2', goal: 'dependent', dependencies: ['api1'] }] });
    assert.strictEqual(made.status, 200);
    assert.strictEqual(made.json.tasks.length, 2);
    assert.deepStrictEqual(made.json.dryRun.ready, ['api1']);

    const q1 = await api('POST', '/api/tasks/api1/queue', { idempotencyKey: 'api-attempt' });
    const q2 = await api('POST', '/api/tasks/api1/queue', { idempotencyKey: 'api-attempt' });
    assert.strictEqual(q1.status, 200);
    assert.strictEqual(q2.json.created, false);
    assert.strictEqual(q2.json.run.id, q1.json.run.id);

    const listed = await api('GET', '/api/tasks');
    assert.strictEqual(listed.json.tasks.length, 2);

    const exported = await api('GET', '/api/data/export');
    assert.strictEqual(exported.status, 200);
    assert.strictEqual(exported.json.app, 'command-code-desktop');
    assert.strictEqual(exported.json.tasks.tasks.length, 2);
    assert.strictEqual(exported.json.tasks.runs.length, 1);

    const wipedWrong = await api('POST', '/api/data/wipe', { confirm: 'WIPE', scope: 'bogus' });
    assert.strictEqual(wipedWrong.status, 400);
    const wiped = await api('POST', '/api/data/wipe', { confirm: 'WIPE', scope: 'tasks' });
    assert.strictEqual(wiped.status, 200);
    assert.ok(wiped.json.wiped.some((x) => x.startsWith('tasks')));
    const after = await api('GET', '/api/tasks');
    assert.deepStrictEqual(after.json.tasks, []);
    assert.ok(!fs.existsSync(path.join(root, '.cmd-ui', 'tasks.json')), 'tasks.json removed by scoped wipe');

    const caps = await api('GET', '/api/capabilities');
    assert.ok(caps.json.capabilities.some((c) => c.id === 'cli.run' && c.tier === 'cli-yolo'));
  } finally {
    await created.close();
  }
});

function waitFor(predicate, timeoutMs = 2000) {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const poll = () => {
      if (predicate()) return resolve();
      if (Date.now() - started >= timeoutMs) return reject(new Error('timed out waiting for Cockpit state'));
      setTimeout(poll, 5);
    };
    poll();
  });
}

async function openTaskApi(root, options = {}) {
  const created = require('../server.js').createServer({ root, port: 0, ...options });
  await new Promise((resolve) => created.server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + created.server.address().port;
  const call = async (method, url, body) => {
    const response = await fetch(base + url, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await response.text();
    let json = null;
    try { json = JSON.parse(text); } catch (_) {}
    return { status: response.status, json, text };
  };
  return { created, call };
}

test('Cockpit decomposition is editable and saves only validated plans', async () => {
  const root = tmpWorkspace();
  const { created, call } = await openTaskApi(root, {
    planTasks: async ({ goal, kind }) => {
      assert.strictEqual(goal, 'Ship a safe feature');
      assert.strictEqual(kind, 'orchestrator');
      return [{ title: 'Inspect', prompt: 'Inspect code' }, { title: 'Implement', prompt: 'Implement safely' }];
    },
  });
  try {
    const proposed = await call('POST', '/api/tasks/decompose', { goal: 'Ship a safe feature', kind: 'orchestrator' });
    assert.strictEqual(proposed.status, 200);
    const [first, second] = proposed.json.draft;
    assert.deepStrictEqual(second.dependencies, [first.id], 'orchestrator stages are proposed in a dependency chain');

    const edited = await call('POST', '/api/tasks', { tasks: [
      { ...first, title: 'Edited inspect', goal: 'Inspect the relevant code paths' },
      { ...second, title: 'Edited implementation', goal: 'Implement only after inspection', dependencies: [first.id], acceptanceCriteria: ['Tests pass'] },
    ] });
    assert.strictEqual(edited.status, 200);
    assert.strictEqual(edited.json.tasks[0].title, 'Edited inspect');
    assert.deepStrictEqual(edited.json.tasks[1].dependencies, [first.id]);
    assert.deepStrictEqual(edited.json.tasks[1].acceptanceCriteria, ['Tests pass']);

    const invalid = await call('POST', '/api/tasks', { tasks: [
      { id: 'cycle-a', goal: 'A', dependencies: ['cycle-b'] },
      { id: 'cycle-b', goal: 'B', dependencies: ['cycle-a'] },
    ] });
    assert.strictEqual(invalid.status, 400);
    assert.match(invalid.json.error, /cycle/);
  } finally {
    await created.close();
    taskStore.clearForRoot(root);
  }
});

test('Cockpit dispatch is serial, advances on success, blocks dependents on failure, and cancels active runs', async () => {
  const root = tmpWorkspace();
  const attempts = [];
  const { created, call } = await openTaskApi(root, {
    runAgent: ({ emit, signal, prompt }) => new Promise((resolve) => {
      const attempt = { emit, signal, prompt, finish: (event) => { emit(event); resolve({ text: 'finished' }); } };
      attempts.push(attempt);
      signal.addEventListener('abort', () => {
        emit({ type: 'run-aborted' });
        resolve({ text: '' });
      }, { once: true });
    }),
  });
  try {
    const made = await call('POST', '/api/tasks', { tasks: [
      { id: 'dispatch-a', goal: 'First task', acceptanceCriteria: ['First task acceptance check'] },
      { id: 'dispatch-b', goal: 'Second task', dependencies: ['dispatch-a'] },
      { id: 'dispatch-c', goal: 'Must be blocked', dependencies: ['dispatch-b'] },
      { id: 'dispatch-d', goal: 'Cancel me' },
    ] });
    assert.strictEqual(made.status, 200);
    const queued = await call('POST', '/api/tasks/dispatch', { taskIds: ['dispatch-a', 'dispatch-b', 'dispatch-c'], engine: 'api', mode: 'agent' });
    assert.strictEqual(queued.status, 200);
    await waitFor(() => attempts.length === 1);
    assert.match(attempts[0].prompt, /First task acceptance check/, 'acceptance criteria are included in the agent task prompt');

    attempts[0].finish({ type: 'run-done', usage: { totalTokens: 7 } });
    await waitFor(() => attempts.length === 2);
    assert.strictEqual(attempts[1].prompt, 'Second task', 'dependent task dispatches only after its prerequisite completes');
    attempts[1].finish({ type: 'run-error', error: 'verification failed' });
    await waitFor(() => taskStore.getTask('dispatch-c')?.status === 'blocked');
    assert.strictEqual(taskStore.runsForTask('dispatch-b').at(-1).failureReason, 'verification failed');

    const cancelQueued = await call('POST', '/api/tasks/dispatch-d/queue', { engine: 'api', mode: 'agent' });
    assert.strictEqual(cancelQueued.status, 200);
    await waitFor(() => attempts.length === 3);
    const cancelled = await call('POST', '/api/tasks/dispatch-d/cancel', { cascade: false });
    assert.strictEqual(cancelled.status, 200);
    await waitFor(() => taskStore.getTask('dispatch-d')?.status === 'cancelled');
    assert.strictEqual(attempts[2].signal.aborted, true);
    assert.strictEqual(taskStore.runsForTask('dispatch-d').at(-1).status, 'cancelled');
  } finally {
    await created.close();
    taskStore.clearForRoot(root);
  }
});
