'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const sessions = require('../server/sessions');

function tmpRoot() { return fs.mkdtempSync(path.join(os.tmpdir(), 'ccui-sess-')); }

test('v1 session migrates to v2 preserving messages', () => {
  const v1 = {
    id: 's-old-1', title: 'Old', mode: 'agent', model: null,
    root: '/somewhere', parentId: null, worktree: null, cliSessionId: null,
    createdAt: 1, updatedAt: 2, pinned: false,
    messages: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'hello' }],
  };
  const v2 = sessions.migrate(JSON.parse(JSON.stringify(v1)));
  assert.strictEqual(v2.version, 2);
  assert.strictEqual(v2.messages.length, 2);
  assert.deepStrictEqual(v2.timeline, []);
  assert.strictEqual(v2.summary, null);
});

test('session lifecycle: create, append, timeline, reload from disk', () => {
  const root = tmpRoot();
  // isolate module state to this root's store
  sessions.load(root);
  const s = sessions.newSession(root, { title: 'T', mode: 'agent' });
  sessions.append(s.id, { role: 'user', content: 'do it', ts: Date.now() });
  sessions.appendTimeline(s.id, [{ type: 'tool-start', name: 'read_file' }, { type: 'run-done' }]);
  sessions.setSummary(s.id, { text: 'summary', at: Date.now() });
  // reload
  sessions.load(root);
  const again = sessions.get(s.id);
  assert.ok(again, 'session survives reload');
  assert.strictEqual(again.messages.length, 1);
  assert.strictEqual(again.timeline.length, 2);
  assert.strictEqual(again.summary.text, 'summary');
  assert.strictEqual(again.version, 2);
  const list = sessions.list(root);
  assert.strictEqual(list[0].msgCount, 1);
  assert.strictEqual(list[0].timelineCount, 2);
});

test('compactHistory never drops the uncovered middle when a summary went stale', () => {
  const msgs = [];
  for (let i = 0; i < 30; i++) msgs.push({ role: i % 2 ? 'assistant' : 'user', content: 'msg-' + i });
  // Summary written when head was 10; head is now 18 (30 - 12 tail).
  const stale = { messages: msgs, summary: { text: 'SUMMARY-TEXT', coversCount: 10 } };
  const out = sessions.compactHistory(stale, 12);
  const sys = out[0].content;
  assert.ok(sys.includes('SUMMARY-TEXT'), 'summary present');
  assert.ok(sys.includes('Since that summary'), 'middle section present');
  // every head message 10..17 must appear (truncated form) somewhere in system text
  for (let i = 10; i < 18; i++) assert.ok(sys.includes('msg-' + i), 'head msg ' + i + ' not lost in the gap');
  // tail intact and complete
  assert.strictEqual(out.length, 13);
  assert.strictEqual(out[12].content, 'msg-29');
  // fully-covered summary adds no middle section
  const fresh = { messages: msgs, summary: { text: 'SUMMARY-TEXT', coversCount: 18 } };
  assert.ok(!sessions.compactHistory(fresh, 12)[0].content.includes('Since that summary'));
  // legacy summary without coversCount: assumed full coverage (no middle)
  const legacy = { messages: msgs, summary: { text: 'SUMMARY-TEXT' } };
  assert.ok(!sessions.compactHistory(legacy, 12)[0].content.includes('Since that summary'));
});

test('compactHistory summarizes head and keeps tail', () => {
  const msgs = [];
  for (let i = 0; i < 30; i++) msgs.push({ role: i % 2 ? 'assistant' : 'user', content: 'msg ' + i });
  const out = sessions.compactHistory({ messages: msgs, summary: null }, 12);
  assert.strictEqual(out[0].role, 'system');
  assert.ok(out[0].content.includes('Summary'));
  assert.strictEqual(out.length, 13);
  assert.strictEqual(out[out.length - 1].content, 'msg 29');
});

test('fork carries pinned flag, timeline, summary, and deep-copies messages', async () => {
  const root = tmpRoot();
  sessions.load(root);
  const s = sessions.newSession(root, { title: 'Parent', mode: 'plan', pinned: true });
  sessions.append(s.id, { role: 'user', content: 'q1', ts: 1 });
  sessions.appendTimeline(s.id, [{ type: 'tool-start', name: 'read_file', ts: 2 }]);
  sessions.setSummary(s.id, { text: 'sum', at: 3 });
  const f = await sessions.fork(s.id, {});
  assert.strictEqual(f.pinned, true, 'pin carried to fork');
  assert.strictEqual(f.parentId, s.id);
  assert.strictEqual(f.title, 'Parent (fork)');
  assert.strictEqual(f.timeline.length, 1);
  assert.strictEqual(f.summary.text, 'sum');
  // deep copy: mutating the fork must not touch the parent
  f.messages.push({ role: 'user', content: 'fork-only', ts: 9 });
  assert.strictEqual(sessions.get(s.id).messages.length, 1);
  assert.strictEqual(sessions.get(f.id).messages.length, 2);
});

test('compactHistory is pure: session.messages (the restore source) is never mutated or truncated', () => {
  const msgs = [];
  for (let i = 0; i < 30; i++) msgs.push({ role: i % 2 ? 'assistant' : 'user', content: 'msg-' + i });
  const session = { messages: msgs, summary: { text: 'S', coversCount: 5 } };
  const before = JSON.stringify(session.messages);
  sessions.compactHistory(session, 12);
  assert.strictEqual(session.messages.length, 30);
  assert.strictEqual(JSON.stringify(session.messages), before, 'restore source bytes unchanged');
});

test('ingestion bounds: append caps oversized content with a marker; titles cap at 200 chars', () => {
  const root = tmpRoot();
  sessions.load(root);
  const s = sessions.newSession(root, { title: 't'.repeat(500) });
  assert.strictEqual(s.title.length, 200, 'newSession title capped');
  const big = 'x'.repeat(250000);
  sessions.append(s.id, { role: 'assistant', content: big, ts: Date.now() });
  const got = sessions.get(s.id).messages[0];
  assert.ok(got.content.length < 201000, 'stored content bounded: ' + got.content.length);
  assert.match(got.content, /…truncated 50000 chars…/, 'truncation marked with the count');
  sessions.append(s.id, { role: 'user', content: 'small', ts: Date.now() });
  assert.strictEqual(sessions.get(s.id).messages[1].content, 'small', 'normal content untouched');
  sessions.rename(s.id, 'r'.repeat(400));
  assert.strictEqual(sessions.get(s.id).title.length, 200, 'rename title capped');
});

test('persist coalescing: burst appends land after flush; structural ops persist immediately', async () => {
  const root = tmpRoot();
  sessions.load(root);
  const s = sessions.newSession(root, { title: 'coalesce probe' });
  const file = sessions.storePath(root);
  const before = fs.statSync(file).mtimeMs;
  for (let i = 0; i < 30; i++) sessions.append(s.id, { role: 'user', content: 'burst ' + i, ts: Date.now() });
  // immediately after the burst the file may lag (coalesced) — but never loses data after flush
  sessions.flushPersist();
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  const stored = raw.sessions.find((x) => x.id === s.id);
  assert.strictEqual(stored.messages.length, 30, 'all burst messages persisted after flush');
  assert.ok(fs.statSync(file).mtimeMs >= before);
  // structural op persists synchronously (no flush needed)
  sessions.rename(s.id, 'renamed instantly');
  const raw2 = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.strictEqual(raw2.sessions.find((x) => x.id === s.id).title, 'renamed instantly');
});
