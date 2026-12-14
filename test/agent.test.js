'use strict';
const test = require('node:test');
const assert = require('node:assert');
const agent = require('../server/agent');

const noop = () => {};

test('MODE_POLICY labels risk levels', () => {
  assert.strictEqual(agent.MODE_POLICY.plan.readOnly, true);
  assert.strictEqual(agent.MODE_POLICY.yolo.autoApprove, true);
  assert.strictEqual(agent.MODE_POLICY.yolo.risk, 'high');
  assert.strictEqual(agent.MODE_POLICY.agent.autoApprove, false);
});

test('approval hooks can be registered and removed', () => {
  const off = agent.onApprovalRequest(async () => true);
  assert.strictEqual(typeof off, 'function');
  off();
});

test('broker: accept resolves true and appears in pending list until decided', async () => {
  const events = [];
  const p = agent.requestApproval('run-t1', { kind: 'edit', path: 'a.txt' }, (e) => events.push(e), null, false, null);
  const pending = agent.listPendingApprovals();
  assert.strictEqual(pending.length, 1);
  const id = pending[0].id;
  assert.ok(events.some((e) => e.type === 'approval-request' && e.id === id));
  assert.strictEqual(agent.resolveApproval(id, true), true);
  assert.strictEqual(await p, true);
  assert.strictEqual(agent.listPendingApprovals().length, 0);
});

test('broker: reject resolves false', async () => {
  const p = agent.requestApproval('run-t2', { kind: 'bash', command: 'echo hi' }, noop, null, false, null);
  const id = agent.listPendingApprovals()[0].id;
  assert.strictEqual(agent.resolveApproval(id, false), true);
  assert.strictEqual(await p, false);
});

test('broker: "stage" decision passes through verbatim', async () => {
  const p = agent.requestApproval('run-t3', { kind: 'edit', path: 'b.txt', stageId: 'stage-1' }, noop, null, false, null);
  const id = agent.listPendingApprovals()[0].id;
  agent.resolveApproval(id, 'stage');
  assert.strictEqual(await p, 'stage');
});

test('broker: duplicate resolution is ignored (second resolve returns false, first decision stands)', async () => {
  const p = agent.requestApproval('run-t4', { kind: 'edit', path: 'c.txt' }, noop, null, false, null);
  const id = agent.listPendingApprovals()[0].id;
  assert.strictEqual(agent.resolveApproval(id, true), true);
  assert.strictEqual(agent.resolveApproval(id, false), false);
  assert.strictEqual(await p, true);
});

test('broker: unknown id resolves false (no throw)', () => {
  assert.strictEqual(agent.resolveApproval('appr-does-not-exist', true), false);
});

test('broker: abort signal resolves false (reject) without hanging', async () => {
  const ctl = new AbortController();
  const p = agent.requestApproval('run-t5', { kind: 'edit', path: 'd.txt' }, noop, ctl.signal, false, null);
  ctl.abort();
  assert.strictEqual(await p, false);
  assert.strictEqual(agent.listPendingApprovals().length, 0);
});

test('broker: already-aborted signal resolves false immediately', async () => {
  const ctl = new AbortController();
  ctl.abort();
  const p = agent.requestApproval('run-t6', { kind: 'edit', path: 'e.txt' }, noop, ctl.signal, false, null);
  assert.strictEqual(await p, false);
});

test('broker: autoApprove short-circuits to true with no pending entry', async () => {
  const decision = await agent.requestApproval('run-t7', { kind: 'edit', path: 'f.txt' }, noop, null, true, null);
  assert.strictEqual(decision, true);
  assert.strictEqual(agent.listPendingApprovals().length, 0);
});

test('broker: external hook can decide; desktop later resolve is a no-op', async () => {
  const off = agent.onApprovalRequest(async () => false);
  try {
    const p = agent.requestApproval('run-t8', { kind: 'bash', command: 'rm x' }, noop, null, false, null);
    assert.strictEqual(await p, false);
    assert.strictEqual(agent.listPendingApprovals().length, 0);
  } finally { off(); }
});

test('broker: timeline receives requested + decided records', async () => {
  const tl = [];
  const p = agent.requestApproval('run-t9', { kind: 'edit', path: 'g.txt', stageId: 'stage-9' }, noop, null, false, (e) => tl.push(e));
  const id = agent.listPendingApprovals()[0].id;
  agent.resolveApproval(id, 'stage');
  await p;
  assert.ok(tl.some((e) => e.type === 'approval-requested' && e.stageId === 'stage-9'));
  assert.ok(tl.some((e) => e.type === 'approval-decided' && e.decision === 'staged'));
});

test('risk scoring is opt-in: no CC_RISK_SCORING → payload carries no risk, decision still human', async () => {
  const prev = process.env.CC_RISK_SCORING;
  delete process.env.CC_RISK_SCORING;
  try {
    const events = [];
    const p = agent.requestApproval('run-tr1', { kind: 'bash', command: 'echo hi' }, (e) => events.push(e), null, false, null);
    const id = agent.listPendingApprovals()[0].id;
    const req = events.find((e) => e.type === 'approval-request');
    assert.ok(req);
    assert.strictEqual(req.risk, undefined, 'no risk annotation when scoring disabled');
    agent.resolveApproval(id, false);
    assert.strictEqual(await p, false);
  } finally { if (prev != null) process.env.CC_RISK_SCORING = prev; }
});

test('risk scoring never auto-decides: even with env on, pending waits for resolve', async () => {
  const prev = process.env.CC_RISK_SCORING;
  process.env.CC_RISK_SCORING = '1';
  try {
    const events = [];
    const p = agent.requestApproval('run-tr2', { kind: 'edit', path: 'h.txt' }, (e) => events.push(e), null, false, null);
    // registration is immediate (scoring is background) — pending exists synchronously
    const pending = agent.listPendingApprovals();
    assert.strictEqual(pending.length, 1, 'approval registered immediately; scoring never blocks or decides');
    assert.ok(events.some((e) => e.type === 'approval-request'), 'request emitted immediately');
    agent.resolveApproval(pending[0].id, true);
    assert.strictEqual(await p, true);
  } finally { if (prev == null) delete process.env.CC_RISK_SCORING; else process.env.CC_RISK_SCORING = prev; }
});

test('verifyRun: checks changed files (existence, JSON validity), reports test command', () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ccui-verify-'));
  fs.writeFileSync(path.join(root, 'ok.json'), '{"a":1}');
  fs.writeFileSync(path.join(root, 'bad.json'), '{broken');
  fs.writeFileSync(path.join(root, 'plain.txt'), 'hello');
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ scripts: { test: 'node --test' } }));
  const v = agent.verifyRun(root, ['ok.json', 'bad.json', 'plain.txt', 'gone.txt']);
  assert.strictEqual(v.checks.length, 4);
  assert.strictEqual(v.allOk, false);
  const byPath = Object.fromEntries(v.checks.map((c) => [c.path, c]));
  assert.strictEqual(byPath['ok.json'].ok, true);
  assert.strictEqual(byPath['bad.json'].ok, false);
  assert.match(byPath['bad.json'].problem, /invalid JSON/);
  assert.strictEqual(byPath['gone.txt'].ok, false);
  assert.strictEqual(byPath['plain.txt'].ok, true);
  assert.strictEqual(v.testCommand, 'npm test');
});

test('verifyRun: no changes yields allOk with note about missing test command', () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ccui-verify2-'));
  const v = agent.verifyRun(root, []);
  assert.strictEqual(v.allOk, true);
  assert.deepStrictEqual(v.checks, []);
  assert.strictEqual(v.testCommand, null);
  assert.match(v.note, /No test command/);
});

test('broker timeout: undecided approval expires as timeout (never applies), emits approval-resolved, timeline labels it', async () => {
  const prev = process.env.CC_APPROVAL_TIMEOUT_MS;
  process.env.CC_APPROVAL_TIMEOUT_MS = '60';
  try {
    const events = [];
    const tl = [];
    const p = agent.requestApproval('run-to1', { kind: 'edit', path: 'z.txt', stageId: 's1' }, (e) => events.push(e), null, false, (e) => tl.push(e));
    const decision = await p; // resolves via timeout (60ms), no resolveApproval call
    assert.strictEqual(decision, 'timeout');
    assert.strictEqual(agent.listPendingApprovals().length, 0, 'pending drained after timeout');
    const resolved = events.find((e) => e.type === 'approval-resolved');
    assert.ok(resolved, 'approval-resolved emitted for the timeout settle');
    assert.strictEqual(resolved.decision, 'timeout');
    assert.strictEqual(resolved.approved, false);
    const decided = tl.find((e) => e.type === 'approval-decided');
    assert.strictEqual(decided && decided.decision, 'timeout');
    // a late user decision is a no-op (already settled)
    assert.strictEqual(agent.resolveApproval(resolved.id, true), false);
  } finally { if (prev == null) delete process.env.CC_APPROVAL_TIMEOUT_MS; else process.env.CC_APPROVAL_TIMEOUT_MS = prev; }
});

test('broker: deciding before the timeout clears it (no late second settle)', async () => {
  const prev = process.env.CC_APPROVAL_TIMEOUT_MS;
  process.env.CC_APPROVAL_TIMEOUT_MS = '80';
  try {
    const events = [];
    const p = agent.requestApproval('run-to2', { kind: 'bash', command: 'echo hi' }, (e) => events.push(e), null, false, null);
    const id = agent.listPendingApprovals()[0].id;
    agent.resolveApproval(id, false);
    assert.strictEqual(await p, false);
    await new Promise((r) => setTimeout(r, 160)); // past the would-be timeout
    const resolved = events.filter((e) => e.type === 'approval-resolved');
    assert.strictEqual(resolved.length, 1, 'exactly one settle emission');
    assert.strictEqual(resolved[0].decision, 'rejected');
  } finally { if (prev == null) delete process.env.CC_APPROVAL_TIMEOUT_MS; else process.env.CC_APPROVAL_TIMEOUT_MS = prev; }
});

test('broker deadline: approval-request and listPendingApprovals carry the expiry; disabled timeout → null deadline', async () => {
  const prev = process.env.CC_APPROVAL_TIMEOUT_MS;
  try {
    process.env.CC_APPROVAL_TIMEOUT_MS = '120000';
    const events = [];
    const p1 = agent.requestApproval('run-dl1', { kind: 'edit', path: 'dl.txt' }, (e) => events.push(e), null, false, null);
    const req = events.find((e) => e.type === 'approval-request');
    assert.ok(req, 'request emitted');
    const soon = Date.now() + 120000;
    assert.ok(typeof req.deadline === 'number' && Math.abs(req.deadline - soon) < 5000, 'deadline ≈ now+120s: ' + req.deadline);
    const listed = agent.listPendingApprovals().find((x) => x.id === req.id);
    assert.strictEqual(listed.deadline, req.deadline, 'resync list carries the same deadline');
    agent.resolveApproval(req.id, false);
    await p1;
    process.env.CC_APPROVAL_TIMEOUT_MS = '0';
    const events2 = [];
    const p2 = agent.requestApproval('run-dl2', { kind: 'bash', command: 'echo x' }, (e) => events2.push(e), null, false, null);
    const req2 = events2.find((e) => e.type === 'approval-request');
    assert.strictEqual(req2.deadline, null, 'timeout disabled → null deadline');
    agent.resolveApproval(req2.id, false);
    await p2;
  } finally { if (prev == null) delete process.env.CC_APPROVAL_TIMEOUT_MS; else process.env.CC_APPROVAL_TIMEOUT_MS = prev; }
});

test('test-result events are persisted to the timeline (restore parity with the live panel)', async () => {
  const fs = require('fs');
  const path = require('path');
  const os = require('os');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ccui-tl-'));
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ scripts: { test: 'node -e "process.exit(0)"' } }));
  const tl = [];
  const ctx = { root, mode: 'yolo', approve: async () => true, emit: (e) => { if (e.type === 'test-result') tl.push({ type: 'test-result', code: e.code }); }, signal: null, runId: 'tl-1', checkpointFiles: new Map() };
  const { executeTool } = require('../server/tools');
  const out = String(await executeTool('run_tests', {}, ctx));
  assert.match(out, /exit/);
  // the agent wrappedEmit timelines test-result the same way memory-suggestion is handled
  const agentSrc = fs.readFileSync(path.join(__dirname, '..', 'server', 'agent.js'), 'utf8');
  assert.match(agentSrc, /e\.type === 'test-result'[\s\S]{0,120}tl\(/, 'wrappedEmit persists test-result to timeline');
});
test('verifyRun: oversized JSON change reports too-large problem instead of parsing whole file', () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ccui-vr-'));
  fs.writeFileSync(path.join(root, 'big.json'), '{"pad":"' + 'p'.repeat(3 * 1024 * 1024) + '"}');
  const v = agent.verifyRun(root, ['big.json']);
  assert.strictEqual(v.allOk, false);
  assert.match(v.checks[0].problem, /too large to verify/);
});

test('broker settle path is complete: guard, timer clear, listener removal, map delete, universal resolve emit', () => {
  const fs2 = require('fs'); const path2 = require('path');
  const agent = fs2.readFileSync(path2.join(__dirname, '..', 'server', 'agent.js'), 'utf8');
  const finish = agent.slice(agent.indexOf('const finish ='), agent.indexOf('pendingApprovals.set'));
  assert.match(finish, /if \(settled\) return;/, 'settled-guard first');
  assert.match(finish, /clearTimeout\(timer\)/, 'expiry timer cleared on settle');
  assert.match(finish, /removeEventListener\('abort'/, 'abort listener removed on settle');
  assert.match(finish, /pendingApprovals\.delete\(id\)/, 'map entry deleted on settle');
  assert.match(finish, /approval-resolved/, 'live-clear emitted on every settle path');
  assert.match(finish, /approval-decided/, 'timeline record on every settle path');
  assert.ok(!/timer\.unref\(\)/.test(agent), 'expiry timer refd while unsettled (parked run = live work; cleared on settle)');
  assert.strictEqual((agent.match(/approvalTimeoutMs\(\)/g) || []).length, 2, 'waitMs read once per request (deadline/timer agree) + definition');
});

test('broker: a throwing approval hook is evicted; later approvals never invoke it again', async () => {
  const agent = require('../server/agent');
  let badCalls = 0;
  const off = agent.onApprovalRequest(async () => { badCalls++; throw new Error('hook boom'); });
  try {
    const emit = () => {};
    const p1 = agent.requestApproval('run-evict-1', { kind: 'bash', command: 'echo hi' }, emit, null, false, null);
    await new Promise((r) => setTimeout(r, 60)); // race runs: thrower invoked + evicted
    assert.strictEqual(agent.resolveApproval([...agent.pendingApprovals.keys()].find((k) => agent.pendingApprovals.get(k).runId === 'run-evict-1'), false), true);
    assert.strictEqual(await p1, false);
    const callsAfterFirst = badCalls;
    assert.ok(callsAfterFirst >= 1, 'thrower was invoked on the first race');
    const p2 = agent.requestApproval('run-evict-2', { kind: 'bash', command: 'echo hi2' }, emit, null, false, null);
    await new Promise((r) => setTimeout(r, 60));
    assert.strictEqual(badCalls, callsAfterFirst, 'evicted hook not invoked on later approvals');
    assert.strictEqual(agent.resolveApproval([...agent.pendingApprovals.keys()].find((k) => agent.pendingApprovals.get(k).runId === 'run-evict-2'), true), true);
    assert.strictEqual(await p2, true);
  } finally { off(); }
});

test('turn-cap honesty: capped mid-work runs flag turnLimitReached in events, timeline, return', () => {
  const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'server', 'agent.js'), 'utf8');
  assert.match(src, /let lastTurnHadTools = false;/, 'flag declared');
  assert.match(src, /lastTurnHadTools = true;/, 'set after a tool-bearing turn completes');
  assert.match(src, /turnLimitReached = turns >= maxTurns && lastTurnHadTools/, 'computed from cap + pending-work shape');
  assert.match(src, /type: 'run-done'[^}]*turnLimitReached/, 'run-done carries it');
  assert.match(src, /type: 'run-summary'[^}]*turnLimitReached|turnLimitReached,?\s*\n/, 'summary carries it');
  assert.match(src, /verify, turnLimitReached \}/, 'return value carries it');
  assert.match(src, /while \(turns < maxTurns\)/, 'loop bound unchanged');
});
