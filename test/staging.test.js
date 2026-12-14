'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const staging = require('../server/staging');

function tmpRoot() { return fs.mkdtempSync(path.join(os.tmpdir(), 'ccui-stage-')); }

test('staged edit does not touch disk until applied', () => {
  const root = tmpRoot();
  fs.writeFileSync(path.join(root, 'f.txt'), 'one\ntwo\nthree');
  const st = staging.createStage(root, { runId: 'r1', path: 'f.txt', tool: 'edit_file', before: 'one\ntwo\nthree', after: 'one\nTWO\nthree' });
  assert.strictEqual(st.status, 'pending');
  assert.strictEqual(fs.readFileSync(path.join(root, 'f.txt'), 'utf8'), 'one\ntwo\nthree');
  staging.applyStage(root, st.id);
  assert.strictEqual(fs.readFileSync(path.join(root, 'f.txt'), 'utf8'), 'one\nTWO\nthree');
  assert.strictEqual(st.status, 'applied');
});

test('rejected stage never touches disk', () => {
  const root = tmpRoot();
  fs.writeFileSync(path.join(root, 'f.txt'), 'keep');
  const st = staging.createStage(root, { path: 'f.txt', before: 'keep', after: 'changed' });
  staging.rejectStage(st.id);
  assert.strictEqual(fs.readFileSync(path.join(root, 'f.txt'), 'utf8'), 'keep');
});

test('apply detects disk conflict (precondition)', () => {
  const root = tmpRoot();
  fs.writeFileSync(path.join(root, 'f.txt'), 'v1');
  const st = staging.createStage(root, { path: 'f.txt', before: 'v1', after: 'v2' });
  fs.writeFileSync(path.join(root, 'f.txt'), 'someone else');
  assert.throws(() => staging.applyStage(root, st.id), /conflict/);
  assert.strictEqual(fs.readFileSync(path.join(root, 'f.txt'), 'utf8'), 'someone else');
});

test('per-hunk apply only applies accepted hunks', () => {
  const root = tmpRoot();
  // changes spaced >6 lines apart so diffLines emits two distinct hunks
  const before = 'a\nb\nc\nd\ne\nf\ng\nh\ni\nj\nk\nl\nm\nn\no\np';
  const after = 'a\nB\nc\nd\ne\nf\ng\nh\ni\nj\nk\nl\nm\nN\no\np';
  fs.writeFileSync(path.join(root, 'f.txt'), before);
  const st = staging.createStage(root, { path: 'f.txt', before, after });
  assert.ok(st.hunks.length >= 2, 'expected at least 2 hunks, got ' + st.hunks.length);
  // accept only the first hunk
  staging.applyHunks(root, st.id, [0]);
  const result = fs.readFileSync(path.join(root, 'f.txt'), 'utf8');
  assert.ok(result.includes('\nB\n'), 'first hunk applied');
  assert.ok(!result.includes('\nN\n'), 'second hunk not applied');
});

test('new file stage applies cleanly', () => {
  const root = tmpRoot();
  const st = staging.createStage(root, { path: 'new/deep.txt', before: '', after: 'fresh' });
  staging.applyStage(root, st.id);
  assert.strictEqual(fs.readFileSync(path.join(root, 'new/deep.txt'), 'utf8'), 'fresh');
});

test('checkpoint restore reverts files', () => {
  const root = tmpRoot();
  fs.writeFileSync(path.join(root, 'f.txt'), 'orig');
  const cp = staging.createCheckpoint('run1', [{ path: 'f.txt', before: 'orig', existed: true }]);
  fs.writeFileSync(path.join(root, 'f.txt'), 'mutated');
  const r = staging.restoreCheckpoint(root, cp.id);
  assert.deepStrictEqual(r.restored, ['f.txt']);
  assert.strictEqual(fs.readFileSync(path.join(root, 'f.txt'), 'utf8'), 'orig');
});

test('persistence: pending stages survive attachRoot reload; decided+old pruned on load', () => {
  const root = tmpRoot();
  staging.attachRoot(root);
  const st = staging.createStage(root, { runId: 'persist-1', path: 'f.txt', tool: 'write_file', before: '', after: 'hello\n' });
  assert.ok(fs.existsSync(path.join(root, '.cmd-ui', 'stages.json')), 'stages file written on create');
  // simulate restart: fresh attach loads the file
  staging.attachRoot(root);
  const loaded = staging.getStage(st.id);
  assert.ok(loaded, 'pending stage restored after reload');
  assert.strictEqual(loaded.status, 'pending');
  assert.strictEqual(loaded.after, 'hello\n');
  // apply after reload works against disk state
  staging.applyStage(root, st.id);
  assert.strictEqual(fs.readFileSync(path.join(root, 'f.txt'), 'utf8'), 'hello\n');
});

test('cross-workspace guard: a stage refuses to apply under a different root', () => {
  const rootA = tmpRoot();
  const rootB = tmpRoot();
  const st = staging.createStage(rootA, { runId: 'xw-1', path: 'g.txt', tool: 'write_file', before: '', after: 'data\n' });
  assert.throws(() => staging.applyStage(rootB, st.id), /different workspace/);
  assert.throws(() => staging.applyHunks(rootB, st.id, [0]), /different workspace/);
  assert.throws(() => staging.rejectStage(st.id, rootB), /different workspace/);
  assert.ok(!fs.existsSync(path.join(rootB, 'g.txt')), 'nothing written into the wrong workspace');
  // still pending and applicable in its own workspace
  staging.applyStage(rootA, st.id);
  assert.strictEqual(fs.readFileSync(path.join(rootA, 'g.txt'), 'utf8'), 'data\n');
});

test('checkpoint persistence: refs survive attachRoot reload and restore still works; cross-workspace refused', () => {
  const root = tmpRoot();
  const other = tmpRoot();
  staging.attachRoot(root);
  fs.writeFileSync(path.join(root, 'f.txt'), 'changed\n');
  const cp = staging.createCheckpoint(root, 'run-cp', [{ path: 'f.txt', before: 'orig\n', existed: true }]);
  assert.ok(fs.existsSync(path.join(root, '.cmd-ui', 'checkpoints.json')), 'checkpoints file written');
  // simulate restart
  staging.attachRoot(root);
  const loaded = staging.getCheckpoint(cp.id);
  assert.ok(loaded, 'checkpoint restored after reload');
  const r = staging.restoreCheckpoint(root, cp.id);
  assert.deepStrictEqual(r.restored, ['f.txt']);
  assert.strictEqual(fs.readFileSync(path.join(root, 'f.txt'), 'utf8'), 'orig\n');
  // cross-workspace restore refused
  assert.throws(() => staging.restoreCheckpoint(other, cp.id), /different workspace/);
});

test('createStage refuses content over the 2 MB staging cap', () => {
  const root = tmpRoot();
  const big = 'x'.repeat(3 * 1024 * 1024);
  assert.throws(() => staging.createStage(root, { runId: 'cap-2', path: 'a.txt', tool: 'write_file', before: '', after: big }), /staging cap/);
  assert.throws(() => staging.createStage(root, { runId: 'cap-3', path: 'a.txt', tool: 'edit_file', before: big, after: 'y' }), /staging cap/);
});

test('coalesced persists: burst lands on flush; wipe cancels pending writes (no resurrection)', async () => {
  const root = tmpRoot();
  staging.attachRoot(root);
  for (let i = 0; i < 10; i++) staging.createStage(root, { runId: 'burst-' + i, path: 'b' + i + '.txt', tool: 'write_file', before: '', after: 'x\n' });
  staging.flushStagingPersists();
  const j = JSON.parse(fs.readFileSync(path.join(root, '.cmd-ui', 'stages.json'), 'utf8'));
  assert.strictEqual(j.stages.filter((s) => s.runId.startsWith('burst-')).length, 10, 'all burst stages persisted after flush');
  // wipe inside the coalesce window: pending timer must not resurrect files
  staging.createStage(root, { runId: 'burst-late', path: 'late.txt', tool: 'write_file', before: '', after: 'y\n' });
  const c = staging.clearForRoot(root);
  assert.ok(c.stages >= 1);
  await new Promise((r) => setTimeout(r, 400)); // past the 260ms trailing window
  assert.ok(!fs.existsSync(path.join(root, '.cmd-ui', 'stages.json')), 'no resurrection after wipe');
  staging.attachRoot(root);
  assert.strictEqual(staging.listStages({ runId: 'burst-late' }).length, 0);
});
