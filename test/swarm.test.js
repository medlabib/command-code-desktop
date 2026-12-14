'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { buildSwarmReview, cancelWorker, listWorkers, detectOverlaps } = require('../server/swarm');

test('buildSwarmReview: shared-checkout workers get merge guidance shape', async () => {
  const review = await buildSwarmReview([
    { index: 0, title: 'Worker A', worktree: null },
    { index: 1, title: 'Worker B', worktree: null },
  ]);
  assert.strictEqual(review.workers.length, 2);
  assert.strictEqual(review.workers[0].branch, null);
  assert.strictEqual(review.workers[0].changedFiles, null);
  assert.ok(review.note.includes('Review'));
});

test('buildSwarmReview: worktree workers report branch + merge command (counts degrade honestly)', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ccui-swarm-'));
  const review = await buildSwarmReview([
    { index: 0, title: 'Worker A', worktree: { path: root, branch: 'swarm-x-0', name: 'swarm-x-0' } },
  ]);
  const w = review.workers[0];
  assert.strictEqual(w.branch, 'swarm-x-0');
  assert.strictEqual(w.mergeCommand, 'git merge swarm-x-0');
  // In a sandbox without spawn, git is unavailable and we say so; on a real
  // shell the temp dir is not a repo and changedFiles stays null. Either
  // way the shape must be complete — never a throw.
  assert.ok('changedFiles' in w && 'unavailable' in w);
});

test('cancelWorker on unknown id is a false no-op; listWorkers starts empty', () => {
  assert.deepStrictEqual(listWorkers(), []);
  assert.strictEqual(cancelWorker('run-404:w0'), false);
});

test('detectOverlaps flags files touched by multiple workers', () => {
  const items = [
    { index: 0, changedFiles: ['a.txt', 'shared.js'] },
    { index: 1, changedFiles: ['b.txt', 'shared.js'] },
    { index: 2, changedFiles: ['c.txt'] },
    { index: 3, changedFiles: null },
  ];
  const conflicts = detectOverlaps(items);
  assert.strictEqual(conflicts.length, 1);
  assert.strictEqual(conflicts[0].path, 'shared.js');
  assert.deepStrictEqual(conflicts[0].workers, [0, 1]);
  assert.deepStrictEqual(detectOverlaps([{ index: 0, changedFiles: [] }]), []);
});

test('buildSwarmReview surfaces conflicts in note + conflicts[] (shared-checkout, no git needed)', async () => {
  const review = await buildSwarmReview([
    { index: 0, title: 'A', worktree: null, changedFiles: ['x.js'] },
    { index: 1, title: 'B', worktree: null, changedFiles: ['x.js', 'y.js'] },
  ]);
  assert.strictEqual(review.conflicts.length, 1);
  assert.match(review.note, /multiple workers/);
  assert.match(review.note, /x\.js/);
});

test('swarm/orchestrator terminals are honest: aborted / all-failed never emit clean run-done', () => {
  const sw = fs.readFileSync(path.join(__dirname, '..', 'server', 'swarm.js'), 'utf8');
  assert.match(sw, /results\[i\] = \{ error:/, 'pool isolates per-item failures into slots');
  assert.match(sw, /if \(!r\.ok\) break;/, 'failed orchestrator stage stops dependent stages');
  assert.match(sw, /Orchestrator: no stage succeeded/, 'all-failed orchestrator is a run-error');
  assert.match(sw, /orch-failed/, 'typed error code on the orchestrator terminal');
  assert.match(sw, /task\._ok = /, 'worker outcomes recorded on the task');
  assert.match(sw, /Swarm: no worker succeeded/, 'all-failed swarm is a run-error');
  assert.match(sw, /swarm-failed/, 'typed error code on the swarm terminal');
});

test('extractJsonObject: balanced, string-aware, prose-tolerant', () => {
  const { extractJsonObject } = require('../server/swarm');
  assert.strictEqual(extractJsonObject('no braces here'), null);
  assert.strictEqual(extractJsonObject('{"a":1'), null, 'unbalanced -> null');
  assert.strictEqual(extractJsonObject('pre {"a":{"b":"}"}} trailing } prose'), '{"a":{"b":"}"}}', 'braces in strings ignored, stops at balance');
  assert.strictEqual(extractJsonObject('```json\n{"tasks":[]}\n```'), '{"tasks":[]}', 'fenced JSON extracted');
  assert.strictEqual(extractJsonObject('x {"s":"a\\"b{c}"} y'), '{"s":"a\\"b{c}"}', 'escapes honored');
  const sw = fs.readFileSync(path.join(__dirname, '..', 'server', 'swarm.js'), 'utf8');
  assert.match(sw, /slice\(0, 8\)\.map/, 'task count capped at 8');
  assert.match(sw, /slice\(0, 8000\)/, 'task prompts capped (no prompt-bomb)');
  assert.match(sw, /slice\(0, 200\)/, 'titles capped');
});
