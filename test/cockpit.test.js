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
  for (const f of ['server/usage.js', 'server/tasks.js', 'server/capabilities.js', 'server/task-store.js', 'server/scheduler.js', 'server/context-snapshot.js', 'server/working-memory.js', 'server/memory-v2.js', 'server/memory-index.js', 'server/audit.js', 'server/workflows.js'])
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
  // The queue route pumps the scheduler now, so stub the agent: a real dispatch
// would call a provider from a unit test.
    const created = createServer({ root, port: 0, runAgent: async ({ emit }) => { emit({ type: 'run-done', usage: null }); return { text: '' }; } });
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
    assert.ok(caps.json.drift && typeof caps.json.drift.ok === 'boolean', 'capability drift assessment surfaced');
    assert.ok(Array.isArray(caps.json.drift.warnings), 'drift warnings list');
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

/* ---------- Phase D: immutable redacted context snapshots + usage ledger ---------- */

const contextSnapshots = require('../server/context-snapshot');
const usageLedger = require('../server/usage');

const SAMPLE_INSPECT = (root) => ({
  budgetTokens: 32000,
  estimatedTokens: 1234,
  overBudget: false,
  sections: [
    { kind: 'instruction', title: root.replace(/\\/g, '/') + '/AGENTS.md', tokens: 40, bytes: 160 },
    { kind: 'git', title: 'Git state', tokens: 12, bytes: 48 },
    { kind: 'open-file', title: root.replace(/\\/g, '/') + '/src/secret-app.js', tokens: 300, bytes: 1200 },
    { kind: 'memory', title: 'Memory (2 items)', tokens: 60, bytes: 240, items: ['m-1', 'm-2'] },
  ],
  excluded: [{ path: root.replace(/\\/g, '/') + '/.env', reason: 'sensitive file (possible secret)' }],
  truncated: [root.replace(/\\/g, '/') + '/big.js (open file)'],
  instructions: [root.replace(/\\/g, '/') + '/AGENTS.md'],
  memoryItems: [
    { id: 'm-1', scope: 'project', score: 9, preview: 'sk-abcdefghijklmnopqrstuvwx leaked preview' },
    { id: 'm-2', scope: 'user', score: 4, preview: 'chat 123456789:AAHfakeTokenValueForTesting12345' },
  ],
  historyMessages: 8,
  historyDropped: 3,
  historySummaryIncluded: true,
});

test('context snapshot redacts absolute paths, memory previews, and secret-shaped strings', () => {
  const root = tmpWorkspace();
  contextSnapshots.attachRoot(root);
  const rec = contextSnapshots.record({
    runId: 'run-redact-1',
    taskId: 'task-redact-1',
    sessionId: 'sess-1',
    engine: 'api',
    model: 'deepseek/deepseek-v4-flash',
    root,
    inspect: SAMPLE_INSPECT(root),
  });
  assert.ok(rec, 'snapshot recorded');
  const json = JSON.stringify(rec);
  assert.ok(!json.includes(root.replace(/\\/g, '\\')), 'raw workspace root never persisted');
  assert.ok(!json.includes(root), 'raw workspace root never persisted (plain)');
  assert.deepStrictEqual(rec.workspace.root, '<workspace>');
  assert.ok(rec.sections.every((s) => !String(s.title).startsWith('/') && !String(s.title).includes(':\\\\')), 'section titles are workspace-relative');
  assert.ok(rec.excluded[0].path.startsWith('.'), 'excluded path relativised: ' + rec.excluded[0].path);
  assert.ok(!json.includes('sk-abcdefghijklmnopqrstuvwx'), 'provider key scrubbed');
  assert.ok(!json.includes('AAHfakeTokenValueForTesting12345') || json.includes('[redacted]'), 'bot token scrubbed');
  assert.ok(!json.includes('leaked preview'), 'memory preview text never stored');
  assert.deepStrictEqual(Object.keys(rec.memoryItems[0]).sort(), ['id', 'scope', 'score'], 'memory items keep id/scope/score only — never the preview text');
  assert.ok(!('preview' in rec.memoryItems[0]), 'no preview field on memory items');
  assert.strictEqual(rec.builder.estimateMethod, 'chars/4');
  assert.strictEqual(rec.history.summaryIncluded, true);
  assert.strictEqual(rec.route.engine, 'api');
  contextSnapshots.clearForRoot(root);
});

test('context snapshots are immutable evidence: frozen, first-wins per runId, size-bounded', () => {
  const root = tmpWorkspace();
  contextSnapshots.attachRoot(root);
  const first = contextSnapshots.record({ runId: 'run-frozen', root, inspect: SAMPLE_INSPECT(root) });
  assert.ok(Object.isFrozen(first), 'record frozen');
  assert.ok(Object.isFrozen(first.sections), 'nested lists frozen (deep freeze)');
  assert.throws(() => { 'use strict'; first.runId = 'tampered'; }, 'mutation rejected');
  const second = contextSnapshots.record({ runId: 'run-frozen', root, inspect: { budgetTokens: 1, estimatedTokens: 1, sections: [] } });
  assert.strictEqual(second.id, first.id, 're-recording the same runId returns the original snapshot');
  // Oversized inspect is shrunk until it fits the per-record bound.
  const huge = SAMPLE_INSPECT(root);
  huge.sections = Array.from({ length: 200 }, (_, i) => ({ kind: 'instruction', title: 'f' + i + '.md', tokens: 1, bytes: 4 }));
  huge.truncated = Array.from({ length: 200 }, (_, i) => 'file-' + i + '.js');
  const big = contextSnapshots.record({ runId: 'run-huge', root, inspect: huge });
  assert.ok(Buffer.byteLength(JSON.stringify(big)) <= contextSnapshots.MAX_RECORD_BYTES, 'record fits the 4 KB bound');
  assert.ok(big.sections.length < 200, 'oversized sections were dropped to fit');
  contextSnapshots.clearForRoot(root);
});

test('context snapshot store persists across reload and is scoped per workspace', () => {
  const root = tmpWorkspace();
  contextSnapshots.attachRoot(root);
  contextSnapshots.record({ runId: 'run-persist', root, inspect: SAMPLE_INSPECT(root) });
  contextSnapshots.flushPersist();
  assert.ok(fs.existsSync(path.join(root, '.cmd-ui', 'context-snapshots.json')), 'store file written');
  const reloaded = contextSnapshots.load(root);
  assert.strictEqual(reloaded.loaded, 1);
  assert.strictEqual(contextSnapshots.list({ runId: 'run-persist' }).length, 1);
  assert.strictEqual(contextSnapshots.list({ runId: 'nope' }).length, 0);
  contextSnapshots.clearForRoot(root);
});

test('usage API aggregates leaf invocations with provenance and budget pause', async () => {
  const root = tmpWorkspace();
  const { createServer } = require('../server.js');
  const created = createServer({ root, port: 0 });
  await new Promise((r) => created.server.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + created.server.address().port;
  const call = async (method, p, body) => {
    const res = await fetch(base + p, { method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, json: await res.json().catch(() => null) };
  };
  try {
    const store = created.api.taskStore;
    store.createTask({ id: 'usage-task', goal: 'usage aggregation' });
    const a = store.createRun({ taskId: 'usage-task', engine: 'api', status: 'queued' }, { idempotencyKey: 'u-a' });
    store.setRunStatus(a.run.id, 'done', { usage: { prompt_tokens: 100, completion_tokens: 40, total_tokens: 140 } });
    const b = store.createRun({ taskId: 'usage-task', engine: 'cli', status: 'queued' }, { idempotencyKey: 'u-b' });
    store.setRunStatus(b.run.id, 'done', { usage: { input_tokens: 20, output_tokens: 10 } });
    const c = store.createRun({ taskId: 'usage-task', engine: 'api', status: 'queued' }, { idempotencyKey: 'u-c' });
    store.setRunStatus(c.run.id, 'done'); // no usage reported — must not be counted as zero-cost leaf silently

    const res = await call('GET', '/api/usage?taskId=usage-task&budget=100');
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.json.total.totalTokens, 170, 'leaf totals summed: ' + JSON.stringify(res.json.total));
    assert.strictEqual(res.json.total.provenance, 'mixed', 'provider + cli leaves stay distinct');
    assert.strictEqual(res.json.total.leaves, 2, 'unreported run excluded from leaves');
    assert.strictEqual(res.json.unreportedRuns, 1);
    assert.strictEqual(res.json.budget.over, true, 'budget threshold pauses');
    assert.strictEqual(res.json.total.cost, null, 'no invented pricing');

    const ran = await call('GET', '/api/usage?runId=' + a.run.id);
    assert.strictEqual(ran.json.total.totalTokens, 140);
    assert.strictEqual(ran.json.total.provenance, 'provider');
  } finally {
    await created.close();
    created.api.taskStore.clearForRoot(root);
    created.api.contextSnapshots.clearForRoot(root);
  }
});

test('context snapshots appear in export and are wiped by the context scope', async () => {
  const root = tmpWorkspace();
  const { createServer } = require('../server.js');
  const created = createServer({ root, port: 0 });
  await new Promise((r) => created.server.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + created.server.address().port;
  const call = async (method, p, body) => {
    const res = await fetch(base + p, { method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
    const text = await res.text();
    let json = null; try { json = JSON.parse(text); } catch (_) {}
    return { status: res.status, json, text };
  };
  try {
    created.api.contextSnapshots.record({ runId: 'export-run', taskId: 'export-task', root, inspect: SAMPLE_INSPECT(root) });
    const list = await call('GET', '/api/context/snapshots?taskId=export-task');
    assert.strictEqual(list.status, 200);
    assert.strictEqual(list.json.snapshots.length, 1);
    const one = await call('GET', '/api/context/snapshots/' + list.json.snapshots[0].id);
    assert.strictEqual(one.status, 200);
    assert.ok(one.json.snapshot.sections.length > 0);

    const exported = await call('GET', '/api/data/export');
    assert.strictEqual(exported.status, 200);
    assert.strictEqual(exported.json.contextSnapshots.snapshots.length, 1);
    assert.ok(!exported.text.includes(root), 'export carries no absolute workspace path');

    const wiped = await call('POST', '/api/data/wipe', { confirm: 'WIPE', scope: 'context' });
    assert.strictEqual(wiped.status, 200);
    assert.ok(wiped.json.wiped.some((w) => w.startsWith('context-snapshots')));
    const after = await call('GET', '/api/context/snapshots');
    assert.deepStrictEqual(after.json.snapshots, []);
  } finally {
    await created.close();
  }
});

test('a real run emits context-built, which is captured as a redacted snapshot', async () => {
  const root = tmpWorkspace();
  fs.writeFileSync(path.join(root, 'AGENTS.md'), '# rules\n\n- be brief\n');
  const { createServer } = require('../server.js');
  const created = createServer({ root, port: 0 });
  await new Promise((r) => created.server.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + created.server.address().port;
  try {
    // Stub the agent so the run is deterministic and network-free: it emits
    // the same context-built frame a real run emits after context assembly.
    const stubInspect = {
      budgetTokens: 8000, estimatedTokens: 321, overBudget: false,
      sections: [{ kind: 'instruction', title: path.join(root, 'AGENTS.md'), tokens: 8, bytes: 24 }, { kind: 'git', title: 'Git state', tokens: 4, bytes: 16 }],
      excluded: [], truncated: [], instructions: [path.join(root, 'AGENTS.md')],
      memoryItems: [{ id: 'm-9', scope: 'project', score: 2, preview: 'sk-shouldneverbepersisted123456' }],
      historyMessages: 2, historyDropped: 0, historySummaryIncluded: false,
    };
    const stubRunAgent = async ({ runId, emit }) => {
      emit({ type: 'context-built', runId, inspect: stubInspect });
      emit({ type: 'run-done', runId, usage: null });
      return { text: 'ok' };
    };
    await created.api.startRun({ engine: 'api', mode: 'plan', prompt: 'say hi', model: 'deepseek/deepseek-v4-flash', maxTurns: 1, modelMeta: { id: 'stub-model', preferEndpoint: 'chat' } }, { runAgent: stubRunAgent });
    let snaps = [];
    for (let i = 0; i < 40; i++) {
      const res = await fetch(base + '/api/context/snapshots');
      snaps = (await res.json()).snapshots || [];
      if (snaps.length) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(snaps.length >= 1, 'a snapshot was captured for the run');
    const snap = snaps[0];
    assert.ok(snap.sections.length >= 1, 'section provenance recorded');
    assert.ok(snap.sections.some((s) => s.kind === 'instruction'), 'AGENTS.md instruction section captured');
    assert.ok(!JSON.stringify(snap).includes(root), 'no absolute workspace path in the snapshot');
    assert.ok(!JSON.stringify(snap).includes('be brief'), 'instruction BODY never stored (provenance only)');
  } finally {
    await created.close();
  }
});

/* ---------- Phase E: bounded fast working memory + handoffs ---------- */

const workingMemory = require('../server/working-memory');

test('working memory: bounds, secret refusal/scrub, and oldest-non-pinned eviction', () => {
  const root = tmpWorkspace();
  workingMemory.attachRoot(root);
  assert.throws(() => workingMemory.append('wm-run', { kind: 'fact', text: 'api_key = abcdef123456' }), /looks like a secret/);
  assert.throws(() => workingMemory.append('wm-run', { kind: 'fact', text: '   ' }), /requires text/);
  const scrubbed = workingMemory.append('wm-run', { kind: 'note', text: 'key material AIzaSyA1234567890abcdefghijklmnop present', pinned: true });
  assert.ok(!JSON.stringify(scrubbed.entry).includes('AIzaSyA1234567890abcdefghijklmnop'), 'token shape scrubbed on write');
  for (let i = 0; i < 80; i++) workingMemory.append('wm-run', { kind: 'fact', text: 'fact number ' + i + ' ' + 'x'.repeat(40) });
  const rec = workingMemory.get('wm-run');
  assert.strictEqual(rec.entries.length, workingMemory.MAX_ENTRIES_PER_RUN, 'entry count capped at ' + workingMemory.MAX_ENTRIES_PER_RUN);
  assert.ok(rec.evicted > 0, 'evictions recorded: ' + rec.evicted);
  assert.ok(rec.entries.some((e) => e.pinned), 'pinned entry survives eviction');
  assert.ok(rec.entries.every((e) => e.text.length <= workingMemory.MAX_ENTRY_CHARS), 'entry text bounded');
  workingMemory.clearForRoot(root);
});

test('working memory: explicit invalidation and minimized handoff package', () => {
  const root = tmpWorkspace();
  workingMemory.attachRoot(root);
  workingMemory.append('wm-run2', { kind: 'fact', text: 'The build command is npm test' });
  workingMemory.append('wm-run2', { kind: 'decision', text: 'Use the staged edit path, not direct writes' });
  workingMemory.append('wm-run2', { kind: 'file', text: 'src/math.js', refs: ['src/math.js', 'test/math.test.js'] });
  workingMemory.append('wm-run2', { kind: 'next', text: 'Run the fixture tests' });
  const staleA = workingMemory.append('wm-run2', { kind: 'fact', text: 'stale fact to invalidate' });
  const staleB = workingMemory.append('wm-run2', { kind: 'decision', text: 'stale decision to invalidate' });

  const inv = workingMemory.invalidate('wm-run2', { reason: 'superseded by new build', entryId: staleA.entry.id });
  assert.strictEqual(inv.invalidated, 1);
  assert.strictEqual(workingMemory.invalidate('wm-run2', { reason: 'no longer true', entryId: staleB.entry.id }).invalidated, 1);
  assert.strictEqual(workingMemory.invalidate('wm-run2', { reason: 'again', entryId: staleA.entry.id }).invalidated, 0, 'second invalidation is a no-op');

  const rec = workingMemory.get('wm-run2');
  const invalidEntry = rec.entries.find((e) => e.id === staleA.entry.id);
  assert.ok(invalidEntry.invalidatedAt > 0 && invalidEntry.invalidatedReason.includes('superseded'), 'invalidation keeps provenance and reason');
  assert.strictEqual(workingMemory.get('wm-run2').entries.length, 6, 'invalidated entries remain inspectable in the raw record');

  const got = workingMemory.retrieve('wm-run2', 'build command');
  assert.ok(got.items.some((i) => /build command/.test(i.text)), 'live entry retrieved');
  assert.ok(!got.items.some((i) => i.id === staleA.entry.id), 'invalidated entry excluded from retrieval');
  const gotAll = workingMemory.retrieve('wm-run2', 'stale', { includeInvalid: true });
  assert.ok(gotAll.items.some((i) => i.id === staleA.entry.id), 'includeInvalid includes it for inspection');

  const h = workingMemory.handoff('wm-run2', { goal: 'Ship the feature', taskId: 'task-x' });
  assert.strictEqual(h.empty, false);
  assert.ok(Buffer.byteLength(JSON.stringify(h.package)) <= workingMemory.HANDOFF_CHARS, 'handoff package bounded');
  assert.strictEqual(h.package.invalidated, 2, 'invalidated count reported');
  assert.ok(h.package.facts.some((t) => t.includes('build command')), 'fact carried');
  assert.ok(h.package.decisions.some((t) => t.includes('staged edit')), 'decision carried');
  assert.ok(h.package.next.some((t) => t.includes('fixture tests')), 'next step carried');
  assert.ok(h.package.files.includes('src/math.js'), 'file ref carried');
  assert.ok(!JSON.stringify(h.package).includes('stale fact to invalidate'), 'invalidated entries never enter a handoff');
  assert.ok(h.package.goal.includes('Ship the feature'));
  workingMemory.clearForRoot(root);
});

test('working memory: retrieval is lexical with explainable scores and measured latency', () => {
  const root = tmpWorkspace();
  workingMemory.attachRoot(root);
  workingMemory.append('wm-run3', { kind: 'fact', text: 'The parser handles NDJSON frames from the CLI' });
  workingMemory.append('wm-run3', { kind: 'next', text: 'Parse the CLI frames and record usage' });
  workingMemory.append('wm-run3', { kind: 'note', text: 'unrelated note about colours' });
  const res = workingMemory.retrieve('wm-run3', 'CLI frames');
  assert.ok(res.items.length >= 2, 'overlapping entries returned');
  assert.ok(res.items.every((i) => i.reason && i.reason.overlap > 0), 'each item has an overlap reason');
  assert.ok(res.items.every((i) => typeof i.reason.recency === 'number' && typeof i.reason.kindWeight === 'number'), 'recency + kind weight in reason');
  assert.ok(!res.items.some((i) => i.text.includes('colours')), 'non-matching entry excluded');
  assert.ok(res.items.some((i) => i.kind === 'next' && i.reason.kindWeight > 1), 'kind weight favours next-steps');
  assert.ok(typeof res.latencyMs === 'number' && res.latencyMs >= 0, 'latency measured per call');
  const s = workingMemory.stats();
  assert.ok(s.latency.samples >= 1 && s.latency.maxMs >= 0 && s.latency.avgMs >= 0, 'latency stats recorded');
  const bounded = workingMemory.retrieve('wm-run3', 'CLI frames', { limit: 1, budgetChars: 10 });
  assert.ok(bounded.items.length <= 1, 'limit respected');
  assert.ok(bounded.items.reduce((a, i) => a + i.text.length, 0) <= 120, 'budget respected for the first item');
  workingMemory.clearForRoot(root);
});

test('working memory: persists across reload with invalidations (restart hydration)', () => {
  const root = tmpWorkspace();
  workingMemory.attachRoot(root);
  const a = workingMemory.append('wm-run4', { kind: 'fact', text: 'hydrate me' });
  workingMemory.invalidate('wm-run4', { reason: 'stale after restart', entryId: a.entry.id });
  workingMemory.flushPersist();
  assert.ok(fs.existsSync(path.join(root, '.cmd-ui', 'working-memory.json')), 'store written');
  const reloaded = workingMemory.load(root);
  assert.strictEqual(reloaded.runs, 1);
  const rec = workingMemory.get('wm-run4');
  assert.strictEqual(rec.entries.length, 1);
  assert.strictEqual(rec.hydrated, true, 'run marked hydrated');
  assert.ok(rec.entries[0].invalidatedAt > 0, 'invalidation survived restart');
  assert.ok(rec.entries[0].hydrated, 'entries marked hydrated');
  workingMemory.clearForRoot(root);
});

test('working memory API: append, retrieve, handoff, invalidate, export, wipe', async () => {
  const root = tmpWorkspace();
  const { created, call } = await openTaskApi(root);
  try {
    const bad = await call('POST', '/api/working-memory', { runId: 'api-run', kind: 'fact', text: 'password=hunter2' });
    assert.strictEqual(bad.status, 400, 'secret-shaped entry refused at the API');
    const added = await call('POST', '/api/working-memory', { runId: 'api-run', kind: 'fact', text: 'the goal is to finish the parser' });
    assert.strictEqual(added.status, 200);
    assert.ok(added.json.entry.id.startsWith('wm-'));
    const listed = await call('GET', '/api/working-memory?runId=api-run');
    assert.strictEqual(listed.status, 200);
    assert.strictEqual(listed.json.run.entries.length, 1);
    const ret = await call('GET', '/api/working-memory/retrieve?runId=api-run&q=parser');
    assert.strictEqual(ret.status, 200);
    assert.strictEqual(ret.json.items.length, 1);
    assert.strictEqual(typeof ret.json.latencyMs, 'number');
    const h = await call('GET', '/api/working-memory/api-run/handoff?goal=finish%20parser');
    assert.strictEqual(h.status, 200);
    assert.ok(h.json.package.facts[0].includes('parser'));
    const inv = await call('POST', '/api/working-memory/api-run/invalidate', { reason: 'done' });
    assert.strictEqual(inv.status, 200);
    assert.strictEqual(inv.json.invalidated, 1);
    const exported = await call('GET', '/api/data/export');
    assert.strictEqual(exported.status, 200);
    assert.strictEqual(exported.json.workingMemory.runs.length, 1);
    const del = await call('DELETE', '/api/working-memory/api-run');
    assert.strictEqual(del.status, 200);
    assert.strictEqual(del.json.cleared, true);
    const wiped = await call('POST', '/api/data/wipe', { confirm: 'WIPE', scope: 'working-memory' });
    assert.strictEqual(wiped.status, 200);
    assert.ok(wiped.json.wiped.some((w) => w.startsWith('working-memory')));
  } finally {
    await created.close();
    workingMemory.clearForRoot(root);
  }
});

test('Cockpit dispatch seeds the run working memory with the task goal', async () => {
  const root = tmpWorkspace();
  const { created, call } = await openTaskApi(root, {
    runAgent: async ({ emit }) => { emit({ type: 'run-done', usage: null }); return { text: 'ok' }; },
  });
  try {
    await call('POST', '/api/tasks', { tasks: [{ id: 'seed-task', goal: 'Seed the working memory goal' }] });
    const queued = await call('POST', '/api/tasks/dispatch', { taskIds: ['seed-task'], engine: 'api', mode: 'plan' });
    assert.strictEqual(queued.status, 200);
    let runs = [];
    for (let i = 0; i < 40; i++) {
      const listed = await call('GET', '/api/working-memory');
      runs = listed.json.runs || [];
      if (runs.length) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(runs.length >= 1, 'working memory run created by dispatch');
    const rec = await call('GET', '/api/working-memory?runId=' + encodeURIComponent(runs[0].runId));
    assert.ok(rec.json.run.entries.some((e) => e.text.includes('Seed the working memory goal')), 'goal seeded as a fact');
  } finally {
    await created.close();
    workingMemory.clearForRoot(root);
  }
});

/* ---------- Phase F: persistent memory v2 + measured retrieval ---------- */

const memoryV2 = require('../server/memory-v2');
const memoryIndex = require('../server/memory-index');

test('memory v2: migrates v1 with backup, is idempotent, and rollback restores v1', () => {
  const root = tmpWorkspace();
  fs.mkdirSync(path.join(root, '.cmd-ui'), { recursive: true });
  fs.writeFileSync(path.join(root, '.cmd-ui', 'memory.json'), JSON.stringify({
    version: 1, items: [
      { id: 'mem-old1', text: 'The build command is npm test', scope: 'project', tags: ['build'], createdAt: 1, updatedAt: 2, source: 'manual', provenance: 'user' },
      { id: 'mem-old2', text: 'api_key = should_not_migrate', scope: 'project', tags: [] },
    ],
  }));
  const first = memoryV2.migrateScope('project', root);
  assert.strictEqual(first.migrated, 1, 'secret-shaped v1 record dropped during migration');
  assert.strictEqual(first.skipped, false);
  assert.ok(fs.existsSync(memoryV2.backupPath('project', root)), 'v1 backup written before v2');
  const v2 = memoryV2.allItems(root);
  assert.strictEqual(v2.length, 1);
  assert.strictEqual(v2[0].id, 'mem-old1');
  assert.strictEqual(v2[0].type, 'fact', 'v1 records become typed facts');
  assert.ok(v2[0].evidence.some((e) => e.kind === 'migration'), 'migration provenance recorded');
  assert.ok(fs.existsSync(memoryV2.migrationLogPath('project', root)), 'migration log written');
  const again = memoryV2.migrateScope('project', root);
  assert.strictEqual(again.skipped, true, 'migration is idempotent');
  const rb = memoryV2.rollbackScope('project', root);
  assert.strictEqual(rb.ok, true);
  assert.ok(!fs.existsSync(memoryV2.storePath('project', root)), 'v2 store removed on rollback');
  const legacy = JSON.parse(fs.readFileSync(path.join(root, '.cmd-ui', 'memory.json'), 'utf8'));
  assert.strictEqual(legacy.items.length, 2, 'v1 file restored intact from backup');
  assert.strictEqual(memoryV2.rollbackScope('project', tmpWorkspace()).ok, false, 'rollback without backup refuses');
});

test('memory v2: candidate lifecycle requires review; admit creates an evidence-backed record', () => {
  const root = tmpWorkspace();
  const c1 = memoryV2.addCandidate('Prefer the staged edit path', 'project', root, { type: 'decision', evidence: [{ kind: 'run', ref: 'run-1' }], provenance: 'agent' });
  assert.strictEqual(c1.duplicate, false);
  const dup = memoryV2.addCandidate('Prefer the staged edit path', 'project', root);
  assert.strictEqual(dup.duplicate, true, 'identical pending candidates dedupe');
  assert.throws(() => memoryV2.addCandidate('password is hunter2', 'project', root), /looks like a secret/);
  const pending = memoryV2.listCandidates(root, { status: 'pending' });
  assert.strictEqual(pending.length, 1);
  assert.strictEqual(memoryV2.allItems(root).length, 0, 'a candidate is NOT a record until reviewed');

  const rejected = memoryV2.decideCandidate(pending[0].id, 'reject', root, { reason: 'not true' });
  assert.strictEqual(rejected.ok, true);
  assert.strictEqual(rejected.candidate.status, 'rejected');
  assert.strictEqual(rejected.record, null);
  assert.strictEqual(memoryV2.allItems(root).length, 0);

  const c2 = memoryV2.addCandidate('Use the staged edit path for edits', 'project', root, { type: 'decision', evidence: [{ kind: 'run', ref: 'run-2' }] });
  const admitted = memoryV2.decideCandidate(c2.candidate.id, 'admit', root, { tags: ['workflow'] });
  assert.strictEqual(admitted.ok, true);
  assert.strictEqual(admitted.candidate.status, 'admitted');
  assert.ok(admitted.record.id.startsWith('mem2-'));
  assert.strictEqual(admitted.record.type, 'decision');
  assert.ok(admitted.record.evidence.some((e) => e.ref === 'run-2'), 'candidate evidence carried into the record');
  assert.strictEqual(admitted.record.source, 'candidate');
  assert.strictEqual(memoryV2.decideCandidate(c2.candidate.id, 'admit', root).ok, false, 'already-decided candidate refuses');
});

test('memory v2: supersession keeps history, excludes old records from retrieval, and feedback is recorded', () => {
  const root = tmpWorkspace();
  const old = memoryV2.createItem('Run the build with npm run build', 'project', root, { type: 'convention' });
  const neu = memoryV2.createItem('Run the build with npm test', 'project', root, { type: 'convention', supersedes: [old.id], confidence: 0.9 });
  assert.strictEqual(memoryV2.findItem(old.id, root).item.supersededBy, neu.id, 'old record marked superseded');
  assert.ok(neu.supersedes.includes(old.id), 'new record references what it replaces');
  assert.strictEqual(memoryV2.allItems(root).length, 1, 'default listing hides superseded records');
  assert.strictEqual(memoryV2.allItems(root, { includeSuperseded: true }).length, 2, 'history remains inspectable');
  const res = memoryIndex.retrieve(memoryV2.allItems(root), 'build command');
  assert.ok(res.items.length >= 1 && res.items.every((i) => i.id !== old.id), 'superseded record excluded from retrieval');

  const fb = memoryV2.feedback(neu.id, 'up', root);
  assert.strictEqual(fb.feedback.up, 1);
  const res2 = memoryIndex.retrieve(memoryV2.allItems(root), 'build command');
  assert.ok(res2.items[0].reason.feedbackBias > 1, 'feedback biases retrieval explainably');

  assert.strictEqual(memoryV2.forgetItem(neu.id, root), true);
  const cleared = memoryV2.allItems(root, { includeSuperseded: true });
  assert.deepStrictEqual(cleared.map((x) => x.id), [old.id], 'forgetting a record leaves the superseded one as an ordinary record');
  assert.strictEqual(memoryV2.findItem(old.id, root).item.supersededBy, null, 'dangling supersession cleaned');
});

test('memory v2 retrieval: BM25 reasons, scope/type signals, abstention, and measured benchmark', () => {
  const root = tmpWorkspace();
  const a = memoryV2.createItem('The CI runs on windows-latest and uploads artifacts', 'project', root, { type: 'fact', tags: ['ci'] });
  const b = memoryV2.createItem('Prefer small focused commits', 'project', root, { type: 'preference' });
  memoryV2.createItem('The parser handles NDJSON frames', 'project', root, { type: 'fact' });
  const items = memoryV2.allItems(root);

  const res = memoryIndex.retrieve(items, 'windows-latest artifacts');
  assert.ok(res.items.length >= 1, 'relevant item retrieved');
  const top = res.items[0];
  assert.strictEqual(top.id, a.id);
  assert.ok(top.reason.bm25 > 0, 'bm25 component present');
  assert.ok(top.reason.matchedTerms.includes('windows') && top.reason.matchedTerms.includes('latest'), 'matched terms explained (hyphenated query tokens split)');
  assert.ok(typeof top.reason.recency === 'number' && typeof top.reason.typeWeight === 'number');
  assert.strictEqual(res.path, 'scan');

  const scoped = memoryIndex.retrieve(items, 'small focused commits', { scope: 'project' });
  assert.strictEqual(scoped.items[0].id, b.id);
  assert.ok(scoped.items[0].reason.scopeWeight > 1, 'scope signal boosts in-scope records');

  const abstained = memoryIndex.retrieve(items, 'quantum chromodynamics lattice');
  assert.strictEqual(abstained.abstained, true, 'unrelated query abstains');
  assert.strictEqual(abstained.items.length, 0);
  assert.strictEqual(abstained.bestScore, 0, 'no lexical evidence means no score (abstention is not a score threshold)');

  const indexed = memoryIndex.retrieve(items, 'windows-latest artifacts', { useIndex: true });
  assert.strictEqual(indexed.path, 'index');
  assert.strictEqual(indexed.items[0].id, top.id, 'index path returns the same top result');

  const bench = memoryIndex.benchmark(items, ['windows-latest', 'parser frames', 'commits'], { iterations: 10 });
  assert.strictEqual(bench.ran, true);
  assert.ok(bench.scanMs >= 0 && bench.indexMs >= 0);
  assert.ok(['scan', 'index'].includes(bench.recommend));
  assert.ok(typeof bench.items === 'number' && bench.items === items.length);
});

test('memory v2 API: records, candidates, retrieve, benchmark, feedback, migrate, export, wipe', async () => {
  const root = tmpWorkspace();
  fs.mkdirSync(path.join(root, '.cmd-ui'), { recursive: true });
  fs.writeFileSync(path.join(root, '.cmd-ui', 'memory.json'), JSON.stringify({ version: 1, items: [{ id: 'api-old', text: 'seeded v1 record about fixtures', scope: 'project', tags: [], createdAt: 1, updatedAt: 1 }] }));
  const { created, call } = await openTaskApi(root);
  try {
    const listed = await call('GET', '/api/memory/v2?includeSuperseded=1');
    assert.strictEqual(listed.status, 200);
    assert.ok(listed.json.items.some((x) => x.id === 'api-old'), 'boot migration carried the v1 record');

    const added = await call('POST', '/api/memory/v2/items', { text: 'Use the fixture workspace for smoke checks', type: 'convention', tags: ['testing'] });
    assert.strictEqual(added.status, 200);
    assert.ok(added.json.item.id.startsWith('mem2-'));
    const refused = await call('POST', '/api/memory/v2/items', { text: 'token is abc123' });
    assert.strictEqual(refused.status, 400, 'secret-shaped record refused');

    const cand = await call('POST', '/api/memory/v2/candidates', { text: 'Always run npm run check before tests', evidence: [{ kind: 'run', ref: 'run-x' }] });
    assert.strictEqual(cand.status, 200);
    const cid = cand.json.candidate.id;
    const adm = await call('POST', '/api/memory/v2/candidates/' + cid + '/admit', { tags: ['ci'] });
    assert.strictEqual(adm.status, 200);
    assert.ok(adm.json.record.id.startsWith('mem2-'));

    const ret = await call('GET', '/api/memory/v2/retrieve?q=fixture%20workspace');
    assert.strictEqual(ret.status, 200);
    assert.ok(ret.json.items.length >= 1);
    assert.ok(ret.json.items[0].reason && typeof ret.json.items[0].reason.bm25 === 'number');
    const abs = await call('GET', '/api/memory/v2/retrieve?q=zzzz%20unrelated%20quasar');
    assert.strictEqual(abs.json.abstained, true);

    const bench = await call('GET', '/api/memory/v2/benchmark?q=fixture|windows|parser&iterations=5');
    assert.strictEqual(bench.status, 200);
    assert.strictEqual(bench.json.ran, true);

    const fb = await call('POST', '/api/memory/v2/items/' + added.json.item.id + '/feedback', { direction: 'up' });
    assert.strictEqual(fb.status, 200);
    assert.strictEqual(fb.json.item.feedback.up, 1);

    const migrateAgain = await call('POST', '/api/memory/v2/migrate', { scope: 'project' });
    assert.strictEqual(migrateAgain.status, 200);
    assert.strictEqual(migrateAgain.json.skipped, true);

    const exported = await call('GET', '/api/data/export');
    assert.strictEqual(exported.status, 200);
    assert.ok(exported.json.memoryV2 && exported.json.memoryV2.project.items.length >= 2, 'v2 records in export');

    const del = await call('DELETE', '/api/memory/v2/items/' + added.json.item.id);
    assert.strictEqual(del.status, 200);
    assert.strictEqual(del.json.ok, true);

    const wiped = await call('POST', '/api/data/wipe', { confirm: 'WIPE', scope: 'memory-v2' });
    assert.strictEqual(wiped.status, 200);
    assert.ok(wiped.json.wiped.some((w) => w.startsWith('memory-v2')));
    const after = await call('GET', '/api/memory/v2');
    assert.deepStrictEqual(after.json.items, []);
  } finally {
    await created.close();
  }
});

/* ---------- Phase G: typed workflows, audit, and the cockpit E2E walk ---------- */

const workflows = require('../server/workflows');
const audit = require('../server/audit');

test('workflow registry is typed, validated and honest about unavailable capabilities', () => {
  const list = workflows.listWorkflows();
  assert.ok(list.some((w) => w.id === 'context.inspect' && w.runnable), 'read-only API workflow runnable');
  assert.ok(list.some((w) => w.id === 'task.create' && w.mutates), 'task creation marked mutating');
  const wf = workflows.getWorkflow('task.create').def;
  assert.throws(() => workflows.validateInputs(wf, {}), /input "goal" is required/);
  assert.throws(() => workflows.validateInputs(wf, { goal: 'x'.repeat(9000) }), /exceeds/);
  const disp = workflows.getWorkflow('task.dispatch').def;
  assert.throws(() => workflows.validateInputs(disp, { taskIds: 'a' }), /must be an array/);
  assert.throws(() => workflows.validateInputs(disp, { taskIds: ['a'], mode: 'yolo' }), /must be one of/);
  const unavailable = workflows.describe({ id: 'x', label: 'x', capability: 'cli.goal-loop', description: '', inputs: {} });
  assert.strictEqual(unavailable.runnable, false, 'unavailable capability is listed but not runnable');
  assert.match(String(unavailable.reason), /unavailable/);
  assert.strictEqual(workflows.getWorkflow('does-not-exist'), null);
});

test('audit log appends redacted entries, persists, lists by kind, and clears', () => {
  const root = tmpWorkspace();
  audit.attachRoot(root);
  const e = audit.append({ kind: 'run.done', actor: 'agent', summary: 'finished with key sk-abcdefghijklmnopqrstuvwx', refs: { runId: 'r1', token: 'AIzaSyA1234567890abcdefghijklmnop' } });
  assert.ok(!JSON.stringify(e).includes('sk-abcdefghijklmnopqrstuvwx'), 'secret scrubbed in summary');
  assert.ok(!JSON.stringify(e).includes('AIzaSyA1234567890abcdefghijklmnop'), 'secret scrubbed in refs');
  audit.append({ kind: 'task.created', actor: 'user', summary: 'task created' });
  assert.strictEqual(audit.list({ limit: 10 }).length, 2);
  assert.strictEqual(audit.list({ kind: 'run.done' }).length, 1);
  audit.flushPersist();
  assert.ok(fs.existsSync(path.join(root, '.cmd-ui', 'audit.json')), 'audit file written');
  assert.strictEqual(audit.load(root).loaded, 2);
  assert.strictEqual(audit.clearForRoot(root).entries, 2);
  audit.clearForRoot(root);
});

test('workflow API runs typed workflows, rejects bad input, and audits invocations', async () => {
  const root = tmpWorkspace();
  fs.writeFileSync(path.join(root, 'AGENTS.md'), '# rules\n- be brief\n');
  const { created, call } = await openTaskApi(root);
  try {
    const list = await call('GET', '/api/workflows');
    assert.strictEqual(list.status, 200);
    assert.ok(list.json.workflows.some((w) => w.id === 'context.inspect' && w.runnable));
    const inspect = await call('POST', '/api/workflows', { id: 'context.inspect', inputs: { prompt: 'hello' } });
    assert.strictEqual(inspect.status, 200);
    assert.ok(inspect.json.result.inspect.sections.some((s) => s.kind === 'instruction'), 'context inspect ran');
    const badInput = await call('POST', '/api/workflows', { id: 'task.create', inputs: {} });
    assert.strictEqual(badInput.status, 400, 'missing required input rejected');
    const unknown = await call('POST', '/api/workflows', { id: 'nope', inputs: {} });
    assert.strictEqual(unknown.status, 400, 'unknown workflow rejected');
    const made = await call('POST', '/api/workflows', { id: 'task.create', inputs: { goal: 'Workflow-made task' } });
    assert.strictEqual(made.status, 200);
    assert.ok(made.json.result.task.id);
    const search = await call('POST', '/api/workflows', { id: 'memory.search', inputs: { q: 'nothing-matches-this' } });
    assert.strictEqual(search.status, 200);
    assert.strictEqual(search.json.result.abstained, true, 'memory search abstains honestly');
    const aud = await call('GET', '/api/audit?limit=50');
    assert.strictEqual(aud.status, 200);
    assert.ok(aud.json.entries.some((x) => x.kind === 'workflow.run'));
    assert.ok(aud.json.entries.some((x) => x.kind === 'task.created'));
  } finally {
    await created.close();
    audit.clearForRoot(root);
    require('../server/task-store').clearForRoot(root);
  }
});

test('cockpit E2E: task creation → dispatch → snapshot/usage/memory suggestion → restart → audit', async () => {
  const root = tmpWorkspace();
  fs.mkdirSync(path.join(root, '.cmd-ui'), { recursive: true });
  fs.writeFileSync(path.join(root, 'AGENTS.md'), '# rules\n');
  const runAgent = ({ emit }) => new Promise((resolve) => {
    emit({ type: 'context-built', inspect: { budgetTokens: 8000, estimatedTokens: 120, overBudget: false, sections: [{ kind: 'instruction', title: 'AGENTS.md', tokens: 10, bytes: 20 }], excluded: [], truncated: [], instructions: ['AGENTS.md'], memoryItems: [], historyMessages: 0, historyDropped: 0, historySummaryIncluded: false } });
    emit({ type: 'memory-suggestion', text: 'Prefer small focused commits', tags: ['style'] });
    emit({ type: 'run-done', usage: { totalTokens: 42 } });
    resolve({ text: 'done' });
  });
  const { created, call } = await openTaskApi(root, { runAgent });
  let taskId = null;
  try {
    const made = await call('POST', '/api/workflows', { id: 'task.create', inputs: { goal: 'E2E goal' } });
    assert.strictEqual(made.status, 200);
    taskId = made.json.result.task.id;
    const disp = await call('POST', '/api/workflows', { id: 'task.dispatch', inputs: { taskIds: [taskId], mode: 'plan' } });
    assert.strictEqual(disp.status, 200);
    let t = null;
    for (let i = 0; i < 80; i++) {
      t = await call('GET', '/api/tasks/' + taskId);
      if (t.json.task && t.json.task.status === 'done') break;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.strictEqual(t.json.task.status, 'done', 'task reached done');
    const runId = t.json.task.assignedRunId;
    assert.ok(runId, 'task assigned a durable run');
    const snaps = await call('GET', '/api/context/snapshots?taskId=' + taskId);
    assert.ok(snaps.json.snapshots.length >= 1, 'context snapshot captured for the run');
    const usage = await call('GET', '/api/usage?runId=' + runId);
    assert.strictEqual(usage.json.total.totalTokens, 42, 'usage aggregated from the leaf run');
    const handoff = await call('GET', '/api/working-memory/' + runId + '/handoff');
    assert.strictEqual(handoff.json.empty, false, 'handoff package available');
    assert.ok(handoff.json.package.facts.some((f) => f.includes('E2E goal')), 'working memory seeded with the task goal');
    const sug = await call('GET', '/api/memory/suggestions');
    assert.ok(sug.json.suggestions.length >= 1, 'agent memory suggestion captured');
    const approved = await call('POST', '/api/memory/suggestions/' + sug.json.suggestions[0].id + '/approve', { scope: 'project' });
    assert.strictEqual(approved.status, 200);
    assert.ok(approved.json.item && approved.json.item.id.startsWith('mem-'), 'approved suggestion became a real memory item');
    const aud = await call('GET', '/api/audit?limit=100');
    const kinds = aud.json.entries.map((x) => x.kind);
    assert.ok(kinds.includes('workflow.run'), 'workflow audited');
    assert.ok(kinds.includes('run.done'), 'run terminal audited');
  } finally {
    await created.close();
  }
  // Restart: a fresh server over the same workspace must rehydrate durable state.
  const reopened = await openTaskApi(root, { runAgent });
  try {
    const t2 = await reopened.call('GET', '/api/tasks/' + taskId);
    assert.strictEqual(t2.status, 200);
    assert.strictEqual(t2.json.task.status, 'done', 'task survives restart');
    const snaps2 = await reopened.call('GET', '/api/context/snapshots');
    assert.ok(snaps2.json.snapshots.length >= 1, 'context snapshot survives restart');
    const wm2 = await reopened.call('GET', '/api/working-memory');
    assert.ok(wm2.json.runs.length >= 1, 'working memory hydrated after restart');
    const aud2 = await reopened.call('GET', '/api/audit?limit=100');
    assert.ok(aud2.json.entries.length >= 1, 'audit trail survives restart');
  } finally {
    await reopened.created.close();
    audit.clearForRoot(root);
    require('../server/task-store').clearForRoot(root);
    workingMemory.clearForRoot(root);
    require('../server/context-snapshot').clearForRoot(root);
  }
});

/* ---------- Phase C: Swarm/Orchestrator ↔ task/run correlation ---------- */

test('swarm runs correlate workers with the durable run (statuses, files, isolation, review)', async () => {
  const root = tmpWorkspace();
  const runSwarm = async ({ emit }) => {
    emit({ type: 'swarm-plan', tasks: [{ index: 0, title: 'Write note1' }, { index: 1, title: 'Write note2' }] });
    emit({ type: 'swarm-start', count: 2, git: false, isolated: false, permissionNote: 'Swarm workers run unattended (YOLO) in the SHARED workspace root' });
    emit({ type: 'swarm-task-start', index: 0, title: 'Write note1', worktree: null });
    emit({ type: 'swarm-task-done', index: 0, title: 'Write note1', ok: true, changedFiles: ['note1.txt'], usage: { total_tokens: 40 } });
    emit({ type: 'swarm-task-start', index: 1, title: 'Write note2', worktree: null });
    emit({ type: 'swarm-task-done', index: 1, title: 'Write note2', ok: false, error: 'boom' });
    emit({ type: 'swarm-review', review: { workers: [{ index: 0, title: 'Write note1', ok: true, changedFiles: ['note1.txt'] }, { index: 1, title: 'Write note2', ok: false, changedFiles: [] }] } });
    emit({ type: 'run-done', mode: 'swarm', review: { workers: [{ index: 0, title: 'Write note1', ok: true, changedFiles: ['note1.txt'] }] } });
    return { tasks: 2 };
  };
  const { created, call } = await openTaskApi(root, { runSwarm });
  try {
    await call('POST', '/api/tasks', { tasks: [{ id: 'sw1', goal: 'Swarm goal' }] });
    const disp = await call('POST', '/api/tasks/dispatch', { taskIds: ['sw1'], engine: 'api', mode: 'swarm' });
    assert.strictEqual(disp.status, 200, 'swarm dispatch is accepted');
    let t = null;
    for (let i = 0; i < 80; i++) {
      t = await call('GET', '/api/tasks/sw1');
      if (t.json.task && t.json.task.status === 'done') break;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.strictEqual(t.json.task.status, 'done');
    const run = t.json.runs[t.json.runs.length - 1];
    assert.strictEqual(run.mode, 'swarm');
    assert.strictEqual(run.children.length, 2, 'one child per worker');
    assert.strictEqual(run.children[0].kind, 'worker');
    assert.strictEqual(run.children[0].status, 'done');
    assert.strictEqual(run.children[0].changedFiles, 1);
    assert.strictEqual(run.children[0].usageTokens, 40, 'per-worker usage tokens recorded');
    assert.strictEqual(run.children[1].status, 'failed');
    assert.strictEqual(run.children[1].error, 'boom');
    assert.strictEqual(run.isolated, false, 'shared-root isolation disclosed');
    assert.match(String(run.permissionNote), /SHARED/);
    assert.ok(run.review && run.review.workers.length >= 1, 'review snapshot stored for manual merge');
  } finally {
    await created.close();
    require('../server/task-store').clearForRoot(root);
  }
});

test('orchestrator runs correlate stages and cancellation finalizes children deterministically', async () => {
  const root = tmpWorkspace();
  const runOrchestrator = async ({ emit, signal }) => {
    emit({ type: 'orch-plan', stages: [{ index: 0, title: 'Stage A' }, { index: 1, title: 'Stage B' }], permissionNote: 'Sequential Agent-mode stages', worktree: null });
    emit({ type: 'orch-stage-start', index: 0, title: 'Stage A', worktree: null });
    emit({ type: 'orch-stage-done', index: 0, title: 'Stage A', ok: true, worktree: null });
    emit({ type: 'orch-stage-start', index: 1, title: 'Stage B', worktree: null });
    await new Promise((resolve) => {
      signal.addEventListener('abort', () => { emit({ type: 'run-aborted' }); resolve(); }, { once: true });
    });
    return { stages: 2 };
  };
  const { created, call } = await openTaskApi(root, { runOrchestrator });
  try {
    await call('POST', '/api/tasks', { tasks: [{ id: 'orch1', goal: 'Orchestrate' }] });
    const disp = await call('POST', '/api/tasks/dispatch', { taskIds: ['orch1'], engine: 'api', mode: 'orchestrator' });
    assert.strictEqual(disp.status, 200, 'orchestrator dispatch is accepted');
    let running = false;
    for (let i = 0; i < 80; i++) {
      const t = await call('GET', '/api/tasks/orch1');
      const r = t.json.runs && t.json.runs[t.json.runs.length - 1];
      if (r && Array.isArray(r.children) && r.children.length === 2 && r.children[1].status === 'running') { running = true; break; }
      await new Promise((res) => setTimeout(res, 50));
    }
    assert.ok(running, 'stage 2 reported running before cancel');
    const cancel = await call('POST', '/api/tasks/orch1/cancel', { cascade: false });
    assert.strictEqual(cancel.status, 200);
    let t = null;
    for (let i = 0; i < 80; i++) {
      t = await call('GET', '/api/tasks/orch1');
      if (t.json.task && t.json.task.status === 'cancelled') break;
      await new Promise((res) => setTimeout(res, 50));
    }
    assert.strictEqual(t.json.task.status, 'cancelled');
    const run = t.json.runs[t.json.runs.length - 1];
    assert.strictEqual(run.status, 'cancelled');
    assert.strictEqual(run.children[0].kind, 'stage');
    assert.strictEqual(run.children[0].status, 'done');
    assert.strictEqual(run.children[1].status, 'cancelled', 'in-flight stage finalized as cancelled');
  } finally {
    await created.close();
    require('../server/task-store').clearForRoot(root);
  }
});

/* ---------- Global command strip (outcome 1) ---------- */

test('cockpit status strip aggregate: workspace/git, active run, risk, usage, approvals, warnings', async () => {
  const root = tmpWorkspace();
  fs.writeFileSync(path.join(root, 'a.txt'), 'hi\n');
  let release = null;
  const runAgent = ({ emit, signal }) => new Promise((resolve) => {
    release = () => { emit({ type: 'run-done', usage: { totalTokens: 11 } }); resolve({ text: 'ok' }); };
    signal.addEventListener('abort', () => { emit({ type: 'run-aborted' }); resolve({ text: '' }); }, { once: true });
  });
  const runSwarm = ({ emit, signal }) => new Promise((resolve) => {
    emit({ type: 'swarm-plan', tasks: [{ index: 0, title: 'W1' }] });
    emit({ type: 'swarm-start', count: 1, git: false, isolated: false, permissionNote: 'Swarm workers run unattended (YOLO) in the SHARED workspace root' });
    signal.addEventListener('abort', () => { emit({ type: 'run-aborted' }); resolve({ tasks: 1 }); }, { once: true });
  });
  const { created, call } = await openTaskApi(root, { runAgent, runSwarm });
  try {
    const made = await call('POST', '/api/workflows', { id: 'task.create', inputs: { goal: 'Strip goal' } });
    const taskId = made.json.result.task.id;
    await call('POST', '/api/workflows', { id: 'task.dispatch', inputs: { taskIds: [taskId], mode: 'agent' } });
    let s = null;
    for (let i = 0; i < 80; i++) {
      s = await call('GET', '/api/cockpit/status');
      if (s.json && s.json.activeRuns && s.json.activeRuns.length) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.strictEqual(s.status, 200);
    assert.strictEqual(s.json.workspace.name, path.basename(root));
    assert.ok(s.json.workspace.git && typeof s.json.workspace.git.repo === 'boolean');
    assert.ok(s.json.activeRuns.length >= 1, 'active run shown in the strip');
    const run = s.json.activeRuns[0];
    assert.strictEqual(run.engine, 'api');
    assert.strictEqual(run.mode, 'agent');
    assert.strictEqual(run.risk, 'supervised');
    assert.strictEqual(typeof run.ageMs, 'number');
    assert.ok('model' in run);
    assert.ok(Array.isArray(s.json.warnings), 'warnings array present');
    assert.ok(s.json.capabilityDrift && typeof s.json.capabilityDrift.ok === 'boolean', 'capability drift state in status');
    assert.ok(s.json.tasks.running + s.json.tasks.queued >= 1, 'task counts included');
    // Finish the run and check usage/provenance appears in the strip.
    release();
    let done = null;
    for (let i = 0; i < 80; i++) {
      const t = await call('GET', '/api/tasks/' + taskId);
      if (t.json.task && t.json.task.status === 'done') { done = t; break; }
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(done, 'task completed');
    const s2 = await call('GET', '/api/cockpit/status');
    assert.strictEqual(s2.json.activeRuns.length, 0, 'no active runs after completion');
    assert.strictEqual(s2.json.usage.totalTokens, 11, 'leaf usage totals in the strip');
    assert.strictEqual(s2.json.usage.provenance, 'provider');
    // Parked approval counted.
    const agent = require('../server/agent');
    const parked = agent.requestApproval('strip-approval-run', { kind: 'edit', path: 'x.txt' }, () => {}, null, false, null);
    const s3 = await call('GET', '/api/cockpit/status');
    assert.strictEqual(s3.json.approvals.pending, 1, 'pending approval counted');
    const pending = agent.listPendingApprovals().find((x) => x.runId === 'strip-approval-run');
    agent.resolveApproval(pending.id, false);
    await parked.catch(() => {});
    // Unattended swarm run is labelled distinctly.
    const made2 = await call('POST', '/api/workflows', { id: 'task.create', inputs: { goal: 'Swarm strip' } });
    await call('POST', '/api/workflows', { id: 'task.dispatch', inputs: { taskIds: [made2.json.result.task.id], mode: 'swarm' } });
    let sw = null;
    for (let i = 0; i < 80; i++) {
      sw = await call('GET', '/api/cockpit/status');
      if (sw.json.activeRuns.length) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(sw.json.activeRuns.length >= 1);
    assert.strictEqual(sw.json.activeRuns[0].mode, 'swarm');
    assert.strictEqual(sw.json.activeRuns[0].risk, 'unattended', 'swarm is unattended, not disguised as supervised');
    assert.match(String(sw.json.activeRuns[0].permissionNote), /Unattended/);
    await call('POST', '/api/runs/cancel', { runId: sw.json.activeRuns[0].runId });
  } finally {
    await created.close();
    require('../server/task-store').clearForRoot(root);
    workingMemory.clearForRoot(root);
    audit.clearForRoot(root);
  }
});

test('budget threshold pauses dispatch for confirmation and resumes on confirm; controls are explicit', async () => {
  const root = tmpWorkspace();
  const runAgent = ({ emit }) => { emit({ type: 'run-done', usage: { totalTokens: 100 } }); return Promise.resolve({ text: 'ok' }); };
  const { created, call } = await openTaskApi(root, { runAgent });
  try {
    await call('POST', '/api/tasks', { tasks: [{ id: 'bud-1', goal: 'First' }] });
    await call('POST', '/api/tasks/dispatch', { taskIds: ['bud-1'], engine: 'api', mode: 'plan' });
    for (let i = 0; i < 80; i++) { const t = await call('GET', '/api/tasks/bud-1'); if (t.json.task && t.json.task.status === 'done') break; await new Promise((r) => setTimeout(r, 50)); }
    assert.strictEqual((await call('GET', '/api/tasks/bud-1')).json.task.status, 'done');
    const set = await call('POST', '/api/usage/budget', { thresholdTokens: 50 });
    assert.strictEqual(set.status, 200);
    assert.strictEqual(set.json.budget.thresholdTokens, 50);
    assert.strictEqual(set.json.budget.confirmed, false, 'a new threshold needs confirmation');
    await call('POST', '/api/tasks', { tasks: [{ id: 'bud-2', goal: 'Second' }] });
    const disp = await call('POST', '/api/tasks/dispatch', { taskIds: ['bud-2'], engine: 'api', mode: 'plan' });
    assert.strictEqual(disp.status, 200);
    await new Promise((r) => setTimeout(r, 300));
    assert.strictEqual((await call('GET', '/api/tasks/bud-2')).json.task.status, 'queued', 'dispatch pauses at the budget threshold');
    const s = await call('GET', '/api/cockpit/status');
    assert.ok(s.json.warnings.some((w) => w.kind === 'budget-paused'), 'paused warning surfaced in the strip');
    assert.strictEqual(s.json.budget.over, true);
    assert.strictEqual(s.json.controls.cancel, true);
    assert.strictEqual(s.json.controls.pause, false, 'control capabilities are stated, not implied');
    const usage = await call('GET', '/api/usage');
    assert.strictEqual(usage.json.budget.confirmed, false);
    assert.strictEqual(usage.json.budget.over, true);
    const conf = await call('POST', '/api/usage/budget/confirm', {});
    assert.strictEqual(conf.status, 200);
    for (let i = 0; i < 80; i++) { const t = await call('GET', '/api/tasks/bud-2'); if (t.json.task && t.json.task.status === 'done') break; await new Promise((r) => setTimeout(r, 50)); }
    assert.strictEqual((await call('GET', '/api/tasks/bud-2')).json.task.status, 'done', 'queue resumed after confirmation');
  } finally {
    await created.close();
    require('../server/task-store').clearForRoot(root);
    workingMemory.clearForRoot(root);
    audit.clearForRoot(root);
  }
});
