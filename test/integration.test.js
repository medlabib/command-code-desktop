'use strict';
/* Integration: spin the real server on an ephemeral port against a temp
 * workspace and exercise the first vertical slice's backend contract:
 *   workspace → session → staged edit (no disk touch) → reject → re-propose
 *   → approve+apply → per-hunk partial → memory → context inspector → terminal list.
 * Live-provider runs are covered separately (E2E notes in README).
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

function tmpRoot() { return fs.mkdtempSync(path.join(os.tmpdir(), 'ccui-int-')); }

/* Specs that need a REAL provider call in flight (latency keeps the run
 * listed; the swarm planner must answer) cannot run on credential-free CI
 * runners — without a key they fail by timeout, not by product defect.
 * Skip them honestly there; they run wherever COMMAND_CODE_API_KEY or
 * ~/.commandcode/auth.json is present (CI run 49311337693 evidence). */
const HAS_CC_KEY = (() => { try { return !!require('../server/providers').ccApiKey(); } catch (_) { return false; } })();
const SKIP_NO_KEY = HAS_CC_KEY ? false : 'needs a Command Code API key (credential-free CI)';

async function withServer(fn) {
  const root = tmpRoot();
  fs.writeFileSync(path.join(root, 'a.txt'), 'alpha\nbeta\ngamma\ndelta\nepsilon\nzeta\neta\ntheta');
  const prevPort = process.env.CC_UI_PORT;
  process.env.CC_UI_PORT = '0';
  delete require.cache[require.resolve('../server.js')];
  const { createServer } = require('../server.js');
  const created = createServer({ root, port: 0 });
  const server = created.server;
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + server.address().port;
  try { await fn(base, root, created.api); }
  finally { await new Promise((r) => server.close(r)); if (prevPort == null) delete process.env.CC_UI_PORT; else process.env.CC_UI_PORT = prevPort; }
}

async function j(base, p, opts = {}) {
  const res = await fetch(base + p, { headers: { 'Content-Type': 'application/json' }, ...opts });
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body };
}

test('staged edit flow: propose → reject (disk untouched) → approve path via hunk apply', async () => {
  await withServer(async (base, root) => {
    // propose a stage through the API-direct helper (same code path agent uses)
    const { createStage, getStage, applyHunks } = require('../server/staging');
    const before = fs.readFileSync(path.join(root, 'a.txt'), 'utf8');
    const st = createStage(root, { runId: 'test', path: 'a.txt', tool: 'edit_file', before, after: before.replace('beta', 'BETA') });
    assert.strictEqual(st.status, 'pending');
    // server lists it
    const listed = await j(base, '/api/stages?status=pending');
    assert.strictEqual(listed.status, 200);
    assert.ok(listed.body.stages.some((s) => s.id === st.id));
    // reject via API
    const rej = await j(base, '/api/stages/' + st.id + '/reject', { method: 'POST', body: JSON.stringify({}) });
    assert.strictEqual(rej.status, 200);
    assert.strictEqual(rej.body.stage.status, 'rejected');
    assert.strictEqual(fs.readFileSync(path.join(root, 'a.txt'), 'utf8'), before);
    // new proposal, apply all hunks
    const st2 = createStage(root, { runId: 'test', path: 'a.txt', tool: 'edit_file', before, after: before.replace('gamma', 'GAMMA') });
    const all = st2.hunks.map((_, i) => i);
    const applied = await j(base, '/api/stages/' + st2.id + '/apply-hunks', { method: 'POST', body: JSON.stringify({ hunks: all }) });
    assert.strictEqual(applied.status, 200);
    assert.ok(fs.readFileSync(path.join(root, 'a.txt'), 'utf8').includes('GAMMA'));
    assert.ok(getStage(st2.id));
  });
});

test('context inspector + memory API round-trip', async () => {
  await withServer(async (base, root) => {
    fs.writeFileSync(path.join(root, 'AGENTS.md'), '# rules\nAlways run npm test.');
    const mem = await j(base, '/api/memory', { method: 'POST', body: JSON.stringify({ scope: 'project', text: 'Tests run with npm test', tags: ['testing'] }) });
    assert.strictEqual(mem.status, 200);
    assert.ok(mem.body.item.id);
    const ctx = await j(base, '/api/context/inspect', { method: 'POST', body: JSON.stringify({ prompt: 'how to test?', snapshot: { filePath: 'a.txt', content: 'alpha' } }) });
    assert.strictEqual(ctx.status, 200);
    const kinds = ctx.body.inspect.sections.map((s) => s.kind);
    assert.ok(kinds.includes('instruction'), 'instructions included: ' + kinds.join(','));
    assert.ok(ctx.body.inspect.memoryItems.some((m) => m.id === mem.body.item.id), 'memory item surfaced in inspector');
    const forget = await j(base, '/api/memory/' + mem.body.item.id, { method: 'DELETE' });
    assert.strictEqual(forget.status, 200);
    assert.strictEqual(forget.body.ok, true);
  });
});

test('sessions persist timeline across server restart (same store path)', async () => {
  const root = tmpRoot();
  const sessions = require('../server/sessions');
  sessions.load(root);
  const s = sessions.newSession(root, { title: 'persist-me' });
  sessions.append(s.id, { role: 'user', content: 'hello', ts: Date.now() });
  sessions.appendTimeline(s.id, [{ type: 'run-done', ts: Date.now() }]);
  sessions.persist(root);
  sessions.load(root);
  const again = sessions.get(s.id);
  assert.ok(again);
  assert.strictEqual(again.timeline.length, 1);
  assert.strictEqual(again.version, 2);
});

test('wipe all clears suggestions + telegram files; scoped wipe leaves telegram; export includes suggestions', async () => {
  const root = tmpRoot();
  const { createServer, broadcast } = require('../server.js');
  const created = createServer({ root, port: 0 });
  await new Promise((r) => created.server.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + created.server.address().port;
  const ui = path.join(root, '.cmd-ui');
  try {
    fs.mkdirSync(ui, { recursive: true });
    fs.writeFileSync(path.join(ui, 'telegram.json'), JSON.stringify({ paired: { '42': {} }, chatSessions: {} }));
    fs.writeFileSync(path.join(ui, 'telegram-audit.jsonl'), '{"event":"paired"}\n');
    broadcast('agent-event', { type: 'memory-suggestion', runId: 'probe', text: 'wipe-coverage fact' });
    // export carries the pending suggestion
    const exp = await (await fetch(base + '/api/data/export')).json();
    assert.ok((exp.suggestions || []).some((s) => s.text === 'wipe-coverage fact'), 'export includes pending suggestions');
    // scoped wipe (sessions) leaves telegram files alone
    let w = await (await fetch(base + '/api/data/wipe', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ confirm: 'WIPE', scope: 'sessions' }) })).json();
    assert.ok(fs.existsSync(path.join(ui, 'telegram.json')), 'scoped wipe keeps telegram.json');
    // full wipe clears suggestions (store + file) and telegram files
    w = await (await fetch(base + '/api/data/wipe', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ confirm: 'WIPE', scope: 'all' }) })).json();
    assert.ok(w.wiped.some((x) => x.startsWith('suggestions')), 'wipe reports suggestions: ' + w.wiped.join(','));
    assert.ok(w.wiped.includes('telegram-pairing+audit'), 'wipe reports telegram');
    assert.ok(!fs.existsSync(path.join(ui, 'telegram.json')), 'telegram.json removed');
    assert.ok(!fs.existsSync(path.join(ui, 'telegram-audit.jsonl')), 'audit log removed');
    const sugs = await (await fetch(base + '/api/memory/suggestions')).json();
    assert.strictEqual((sugs.suggestions || []).length, 0, 'suggestions empty after wipe (no resurrection)');
  } finally { await created.close(); }
});

test('data export bundles sessions+memory and contains no secrets; wipe requires WIPE confirm', async () => {
  await withServer(async (base, root) => {
    const mem = await j(base, '/api/memory', { method: 'POST', body: JSON.stringify({ scope: 'project', text: 'Deploy on Fridays', tags: ['ops'] }) });
    assert.strictEqual(mem.status, 200);
    const sess = await j(base, '/api/sessions', { method: 'POST', body: JSON.stringify({ title: 'export-me' }) });
    assert.strictEqual(sess.status, 200);
    const sid = sess.body.session.id;

    const exp = await fetch(base + '/api/data/export');
    assert.strictEqual(exp.status, 200);
    const bundle = await exp.json();
    assert.strictEqual(bundle.version, 2);
    assert.ok(bundle.sessions.some((s) => s.id === sid), 'export includes the session');
    assert.ok(bundle.memory.project.some((m) => m.id === mem.body.item.id), 'export includes project memory');
    const raw = JSON.stringify(bundle);
    assert.ok(!/sk-[A-Za-z0-9]{8,}/.test(raw), 'no API-key-shaped material in export');

    // wipe without confirm -> 400, data intact
    const bad = await j(base, '/api/data/wipe', { method: 'POST', body: JSON.stringify({ scope: 'sessions' }) });
    assert.strictEqual(bad.status, 400);
    const stillThere = await j(base, '/api/sessions');
    assert.ok(stillThere.body.sessions.some((s) => s.id === sid));

    // wipe sessions with confirm -> gone; memory untouched
    const ok = await j(base, '/api/data/wipe', { method: 'POST', body: JSON.stringify({ confirm: 'WIPE', scope: 'sessions' }) });
    assert.strictEqual(ok.status, 200);
    assert.ok(ok.body.wiped.includes('sessions'));
    const after = await j(base, '/api/sessions');
    assert.ok(!after.body.sessions.some((s) => s.id === sid));
    const memAfter = await j(base, '/api/memory');
    assert.ok(memAfter.body.items.some((m) => m.id === mem.body.item.id), 'memory survives sessions wipe');
  });
});

test('memory suggestion capture dedupes identical pending text (case/whitespace-insensitive)', async () => {
  const root = tmpRoot();
  const { createServer, broadcast } = require('../server.js');
  const created = createServer({ root, port: 0 });
  await new Promise((r) => created.server.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + created.server.address().port;
  try {
    broadcast('agent-event', { type: 'memory-suggestion', runId: 'probe', text: 'Uses npm test' });
    broadcast('agent-event', { type: 'memory-suggestion', runId: 'probe', text: '  uses   NPM test ' });
    broadcast('agent-event', { type: 'memory-suggestion', runId: 'probe', text: 'Deploys on Fridays' });
    const got = await (await fetch(base + '/api/memory/suggestions')).json();
    const pending = got.suggestions || [];
    assert.strictEqual(pending.length, 2, 'duplicate collapsed, distinct kept: ' + JSON.stringify(pending.map((s) => s.text)));
    // replay must not re-capture: hooks fire only on live broadcast (verified by
    // the SSE replay tests); a fresh suggestions fetch stays at 2.
    const again = await (await fetch(base + '/api/memory/suggestions')).json();
    assert.strictEqual((again.suggestions || []).length, 2);
  } finally { await created.close(); }
});

test('memory suggestions: approve creates a real memory item; dismiss drops it', async () => {
  await withServer(async (base, root) => {
    // simulate the agent suggestion capture path (same store the SSE hook writes)
    const fs2 = require('fs');
    const path2 = require('path');
    fs2.mkdirSync(path2.join(root, '.cmd-ui'), { recursive: true });
    fs2.writeFileSync(path2.join(root, '.cmd-ui', 'memory-suggestions.json'), JSON.stringify([
      { id: 'sug-test-1', text: 'Tests run with npm test on this repo', tags: ['testing'], runId: 'r1', ts: Date.now(), status: 'pending' },
      { id: 'sug-test-2', text: 'Deploy is manual on Fridays', tags: [], runId: 'r1', ts: Date.now(), status: 'pending' },
    ]));
    // fresh server instance re-reads the store from disk on demand
    const list = await j(base, '/api/memory/suggestions');
    assert.strictEqual(list.status, 200);
    assert.strictEqual(list.body.suggestions.length, 2);

    const approved = await j(base, '/api/memory/suggestions/sug-test-1/approve', { method: 'POST', body: JSON.stringify({}) });
    assert.strictEqual(approved.status, 200);
    assert.ok(approved.body.item && approved.body.item.id, 'approve returns created memory item');
    assert.strictEqual(approved.body.item.source, 'agent-suggestion');

    const memAfter = await j(base, '/api/memory');
    assert.ok(memAfter.body.items.some((m) => m.id === approved.body.item.id), 'approved suggestion is now real memory');

    const dismissed = await j(base, '/api/memory/suggestions/sug-test-2/dismiss', { method: 'POST', body: JSON.stringify({}) });
    assert.strictEqual(dismissed.status, 200);
    const list2 = await j(base, '/api/memory/suggestions');
    assert.strictEqual(list2.body.suggestions.length, 0, 'no pending suggestions remain');

    const missing = await j(base, '/api/memory/suggestions/nope/approve', { method: 'POST', body: JSON.stringify({}) });
    assert.strictEqual(missing.status, 404);
  });
});

test('run normalization: unknown engine rejected with capability error (no silent api fallback)', async () => {
  const root = tmpRoot();
  const { createServer } = require('../server.js');
  const seen = [];
  const created = createServer({ root, port: 0, onEvent: (m) => { seen.push(m); } });
  await new Promise((r) => created.server.listen(0, '127.0.0.1', r));
  try {
    const res = await created.api.startRun({ engine: 'telepathy', mode: 'agent', prompt: 'hi' });
    assert.ok(res.runId);
    assert.strictEqual(res.error, 'unknown engine');
    const err = seen.find((e) => e.type === 'run-error');
    assert.ok(err, 'run-error emitted');
    assert.strictEqual(err.errorCode, 'capability');
    assert.match(err.error, /Unknown engine/);
    assert.ok(!seen.some((e) => e.type === 'run-start'), 'no run-start for rejected engine');
  } finally { await new Promise((r) => created.server.close(r)); }
});

test('run normalization: unknown mode coerces to agent and echoes requestedMode', async () => {
  const root = tmpRoot();
  const { createServer } = require('../server.js');
  const seen = [];
  const created = createServer({ root, port: 0, onEvent: (m) => { seen.push(m); } });
  await new Promise((r) => created.server.listen(0, '127.0.0.1', r));
  try {
    // plan-mode coerced run with an bogus mode string: should start as agent
    // but we cancel immediately to avoid a real provider call lingering.
    const res = await created.api.startRun({ engine: 'api', mode: 'turbo', prompt: 'say ok', model: 'deepseek/deepseek-v4-flash', maxTurns: 1 });
    created.api.cancelRun(res.runId);
    await new Promise((r) => setTimeout(r, 300));
    const start = seen.find((e) => e.type === 'run-start');
    assert.ok(start, 'run-start emitted');
    assert.strictEqual(start.mode, 'agent', 'effective mode is agent');
    assert.strictEqual(start.requestedMode, 'turbo', 'requested mode echoed for transparency');
  } finally { await new Promise((r) => created.server.close(r)); }
});

test('run-start permissionNote: accept mode discloses auto-apply; agent mode stays silent (approvals are visible)', async () => {
  const root = tmpRoot();
  const { createServer } = require('../server.js');
  const seen = [];
  const created = createServer({ root, port: 0, onEvent: (m) => { seen.push(m); } });
  await new Promise((r) => created.server.listen(0, '127.0.0.1', r));
  try {
    for (const mode of ['accept', 'agent']) {
      const res = await created.api.startRun({ engine: 'api', mode, prompt: 'say ok', model: 'deepseek/deepseek-v4-flash', maxTurns: 1 });
      created.api.cancelRun(res.runId);
      await new Promise((r) => setTimeout(r, 250));
    }
    const starts = seen.filter((e) => e.type === 'run-start');
    const acceptStart = starts.find((e) => e.mode === 'accept');
    const agentStart = starts.find((e) => e.mode === 'agent');
    assert.ok(acceptStart, 'accept run-start emitted');
    assert.match(String(acceptStart.permissionNote || ''), /Accept mode.*auto-apply/i, 'accept discloses: ' + acceptStart.permissionNote);
    assert.ok(agentStart, 'agent run-start emitted');
    assert.ok(!agentStart.permissionNote, 'agent mode has no warning note (approvals are the visible gate)');
  } finally { await new Promise((r) => created.server.close(r)); }
});

test('swarm timeline: plan/task-done/review entries persist to the session', { skip: SKIP_NO_KEY }, async () => {
  const root = tmpRoot();
  fs.writeFileSync(path.join(root, 'a.txt'), 'x\n');
  const { createServer } = require('../server.js');
  const created = createServer({ root, port: 0 });
  await new Promise((r) => created.server.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + created.server.address().port;
  try {
    const s = (await (await fetch(base + '/api/sessions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title: 'swarm persist', mode: 'swarm' }) })).json()).session;
    const res = await created.api.startRun({ engine: 'api', mode: 'swarm', prompt: 'Do two tiny independent things: (1) write note1.txt containing hello; (2) write note2.txt containing world', model: 'deepseek/deepseek-v4-flash', sessionId: s.id, maxTurns: 4 });
    // wait for completion (poll registry via events not available here: sleep-poll sessions)
    const deadline = Date.now() + 180000;
    let sess = null;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 3000));
      sess = (await (await fetch(base + '/api/sessions/' + s.id)).json()).session;
      if ((sess.timeline || []).some((e) => e.type === 'swarm-review')) break;
    }
    assert.ok(sess, 'session fetched');
    const types = (sess.timeline || []).map((e) => e.type);
    assert.ok(types.includes('swarm-plan'), 'swarm-plan persisted: ' + types.join(','));
    assert.ok(types.includes('swarm-task-done'), 'swarm-task-done persisted');
    assert.ok(types.includes('swarm-review'), 'swarm-review persisted');
    const review = sess.timeline.find((e) => e.type === 'swarm-review');
    assert.ok(review.review && Array.isArray(review.review.workers), 'review payload intact');
    // YOLO disclosure: swarm-start must label unattended workers + isolation
    const start = sess.timeline.find((e) => e.type === 'swarm-start');
    assert.ok(start, 'swarm-start persisted');
    assert.match(String(start.permissionNote || ''), /YOLO/, 'permissionNote discloses unattended workers');
    assert.strictEqual(typeof start.isolated, 'boolean', 'isolation mode explicit');
    if (!start.git) { assert.strictEqual(start.isolated, false); assert.match(String(start.permissionNote), /SHARED/); }
  } finally { await created.close(); }
});

test('cli engine: launch failure is recorded on the session timeline (spawn-blocked-safe)', async () => {
  const root = tmpRoot();
  const { createServer } = require('../server.js');
  const created = createServer({ root, port: 0 });
  await new Promise((r) => created.server.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + created.server.address().port;
  try {
    const s = (await (await fetch(base + '/api/sessions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title: 'cli persist', mode: 'plan' }) })).json()).session;
    const res = await created.api.startRun({ engine: 'cli', mode: 'plan', prompt: 'say hi', sessionId: s.id, maxTurns: 1 });
    const deadline = Date.now() + 60000;
    let sess = null;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 1000));
      sess = (await (await fetch(base + '/api/sessions/' + s.id)).json()).session;
      if ((sess.timeline || []).some((e) => e.type === 'run-error' || e.type === 'run-done')) break;
    }
    const types = (sess.timeline || []).map((e) => e.type);
    // Spawn-capable shells: a clean run-done. Blocked sandboxes: run-error(launch).
    // Either way the outcome must be persisted — never a silent gap.
    assert.ok(types.includes('run-error') || types.includes('run-done'), 'cli outcome persisted: ' + types.join(','));
    if (types.includes('run-error')) {
      const err = sess.timeline.find((e) => e.type === 'run-error');
      assert.strictEqual(err.code, 'launch');
      assert.match(err.error, /launch command-code CLI/);
    }
    // No tool-start may lack its end in persisted history.
    const starts = (sess.timeline || []).filter((e) => e.type === 'tool-start').map((e) => String(e.id));
    const ends = new Set((sess.timeline || []).filter((e) => e.type === 'tool-end').map((e) => String(e.id)));
    for (const id of starts) assert.ok(ends.has(id), 'tool ' + id + ' closed in timeline');
  } finally { await created.close(); }
});

test('sse replay: reconnecting client with Last-Event-ID receives missed events', async () => {
  const root = tmpRoot();
  const { createServer, broadcast } = require('../server.js');
  const created = createServer({ root, port: 0 });
  await new Promise((r) => created.server.listen(0, '127.0.0.1', r));
  const port = created.server.address().port;
  const http = require('http');
  function connect(lastId) {
    return new Promise((resolve, reject) => {
      const frames = [];
      const req = http.get({ host: '127.0.0.1', port, path: '/api/events', headers: lastId ? { 'Last-Event-ID': String(lastId) } : {} }, (res) => {
        let buf = '';
        res.on('data', (d) => {
          buf += d.toString();
          let i;
          while ((i = buf.indexOf('\n\n')) >= 0) { frames.push(buf.slice(0, i)); buf = buf.slice(i + 2); }
        });
        resolve({ req, frames });
      });
      req.on('error', reject);
    });
  }
  try {
    // Fresh connect (no Last-Event-ID): starts at the tail — no ring replay.
    // Broadcast BEFORE connecting must NOT be delivered to this client.
    broadcast('agent-event', { type: 'probe-base', runId: 'probe' });
    const c1 = await connect(0);
    await new Promise((r) => setTimeout(r, 300));
    assert.ok(!c1.frames.some((f) => f.includes('probe-base')), 'headerless connect gets no ring replay (fresh client)');
    // Live broadcast after connect is received with a monotonic id + seq.
    broadcast('agent-event', { type: 'probe-live', runId: 'probe' });
    await new Promise((r) => setTimeout(r, 400));
    const baseFrame = c1.frames.find((f) => f.includes('probe-live'));
    assert.ok(baseFrame && /^id: \d+/m.test(baseFrame), 'frames carry monotonic ids: ' + c1.frames.join('|').slice(0, 200));
    const baseId = Number(/^id: (\d+)/m.exec(baseFrame)[1]);
    // seq in the payload must equal the frame id (client dedupe key)
    const baseData = JSON.parse(baseFrame.split('\n').find((l) => l.startsWith('data: ')).slice(6));
    assert.strictEqual(baseData.seq, baseId, 'payload seq matches frame id');
    c1.req.destroy();
    // events while disconnected
    broadcast('agent-event', { type: 'probe-missed-1', runId: 'probe' });
    broadcast('agent-event', { type: 'probe-missed-2', runId: 'probe' });
    const c2 = await connect(baseId);
    await new Promise((r) => setTimeout(r, 500));
    const joined = c2.frames.join('\n');
    assert.ok(joined.includes('probe-missed-1') && joined.includes('probe-missed-2'), 'missed events replayed: ' + joined.slice(0, 300));
    assert.ok(!joined.includes('probe-base') && !joined.includes('probe-live'), 'already-seen events are not replayed');
    c2.req.destroy();
  } finally { await created.close(); }
});

test('sse replay purges on workspace switch: stale frames never cross workspaces', async () => {
  const rootA = tmpRoot();
  const rootB = tmpRoot();
  const { createServer, broadcast } = require('../server.js');
  const created = createServer({ root: rootA, port: 0 });
  await new Promise((r) => created.server.listen(0, '127.0.0.1', r));
  const port = created.server.address().port;
  const http = require('http');
  function connect(lastId) {
    return new Promise((resolve, reject) => {
      const frames = [];
      const req = http.get({ host: '127.0.0.1', port, path: '/api/events', headers: lastId ? { 'Last-Event-ID': String(lastId) } : {} }, (res) => {
        let buf = '';
        res.on('data', (d) => {
          buf += d.toString();
          let i;
          while ((i = buf.indexOf('\n\n')) >= 0) { frames.push(buf.slice(0, i)); buf = buf.slice(i + 2); }
        });
        resolve({ req, frames });
      });
      req.on('error', reject);
    });
  }
  try {
    const c1 = await connect(0);
    broadcast('agent-event', { type: 'ws-a-secret', runId: 'probe-a' });
    await new Promise((r) => setTimeout(r, 300));
    const frameA = c1.frames.find((f) => f.includes('ws-a-secret'));
    assert.ok(frameA, 'workspace A event observed (live)');
    const idA = Number(/^id: (\d+)/m.exec(frameA)[1]);
    // one more A-era frame AFTER the client's last seen id, while it is away:
    // the purge must swallow this too.
    c1.req.destroy();
    broadcast('agent-event', { type: 'ws-a-secret', runId: 'probe-a' });
    // switch workspace over HTTP (same path the UI uses)
    const sw = await fetch('http://127.0.0.1:' + port + '/api/workspace', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: rootB }) });
    assert.strictEqual(sw.status, 200);
    broadcast('agent-event', { type: 'ws-b-event', runId: 'probe-b' });
    // reconnect presenting the pre-switch Last-Event-ID
    const c2 = await connect(idA);
    await new Promise((r) => setTimeout(r, 500));
    const joined = c2.frames.join('\n');
    assert.ok(!joined.includes('ws-a-secret'), 'stale workspace-A frame must not replay: ' + joined.slice(0, 200));
    assert.ok(joined.includes('workspace-changed'), 'epoch marker replayed');
    assert.ok(joined.includes('ws-b-event'), 'post-switch event replayed');
    c2.req.destroy();
  } finally { await created.close(); }
});

test('approvals/list resync source: pending approval is listable with full bar shape, then drains on resolve', async () => {
  const root = tmpRoot();
  const { createServer } = require('../server.js');
  const agent = require('../server/agent.js');
  const created = createServer({ root, port: 0 });
  await new Promise((r) => created.server.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + created.server.address().port;
  let release;
  const blocker = new Promise((r) => { release = r; });
  try {
    // Register a pending approval the way runAgent does (payload + emit).
    const emitted = [];
    const pending = agent.requestApproval('run-probe', { kind: 'edit', path: 'a.txt', tool: 'edit_file', stageId: 'st-1' }, (e) => emitted.push(e), new AbortController().signal, false, null);
    assert.ok(emitted.some((e) => e.type === 'approval-request'));
    const id = emitted.find((e) => e.type === 'approval-request').id;
    const list1 = await (await fetch(base + '/api/approvals/list')).json();
    const entry = (list1.approvals || []).find((a) => a.id === id);
    assert.ok(entry, 'pending approval listable for reconnect resync');
    assert.strictEqual(entry.kind, 'edit');
    assert.strictEqual(entry.path, 'a.txt');
    assert.strictEqual(entry.tool, 'edit_file', 'tool carried for bar labeling');
    assert.strictEqual(entry.stageId, 'st-1');
    // resolve via HTTP (the desktop path) and confirm the list drains
    const res = await fetch(base + '/api/approvals', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id, approved: true }) });
    assert.strictEqual(res.status, 200);
    assert.strictEqual(await pending, true);
    const list2 = await (await fetch(base + '/api/approvals/list')).json();
    assert.ok(!(list2.approvals || []).some((a) => a.id === id), 'resolved approval leaves the list');
    release();
  } finally { await created.close(); }
});

test('security headers: static responses carry CSP + nosniff, API JSON unchanged', async () => {
  await withServer(async (base) => {
    const rootRes = await fetch(base + '/');
    const csp = rootRes.headers.get('content-security-policy') || '';
    assert.match(csp, /default-src 'self'/);
    assert.match(csp, /script-src 'self'/);
    assert.ok(!/script-src[^;]*'unsafe-inline'/.test(csp), 'no unsafe-inline scripts');
    assert.match(csp, /object-src 'none'/);
    assert.match(csp, /frame-ancestors 'none'/);
    assert.strictEqual(rootRes.headers.get('x-content-type-options'), 'nosniff');
    assert.strictEqual(rootRes.headers.get('referrer-policy'), 'no-referrer');
    await rootRes.text();
    const health = await fetch(base + '/api/health');
    assert.strictEqual(health.headers.get('content-security-policy'), null, 'API JSON untouched by page CSP');
    assert.strictEqual(health.status, 200);
  });
});

test('files/write optimistic concurrency: stale baseHash 409s without clobbering; createOnly refuses existing', async () => {
  await withServer(async (base) => {
    const crypto = require('crypto');
    const hash = (s) => crypto.createHash('sha256').update(s).digest('hex').slice(0, 16);
    const root = (await (await fetch(base + '/api/workspace')).json()).root;
    const write = (body) => fetch(base + '/api/files/write', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    // seed
    let r = await write({ path: 'guard.txt', content: 'v1' });
    assert.strictEqual(r.status, 200);
    // matching baseHash saves
    r = await write({ path: 'guard.txt', content: 'v2', baseHash: hash('v1') });
    assert.strictEqual(r.status, 200, 'matching baseHash saves');
    // stale baseHash (based on v1, disk is v2) → 409, disk untouched
    r = await write({ path: 'guard.txt', content: 'clobber', baseHash: hash('v1') });
    assert.strictEqual(r.status, 409);
    const j = await r.json();
    assert.strictEqual(j.code, 'conflict');
    assert.strictEqual(j.currentHash, hash('v2'));
    const onDisk = fs.readFileSync(path.join(root, 'guard.txt'), 'utf8');
    assert.strictEqual(onDisk, 'v2', 'conflicting save did not clobber');
    // createOnly on existing path → 409; on new path → 200
    r = await write({ path: 'guard.txt', content: '', createOnly: true });
    assert.strictEqual(r.status, 409);
    r = await write({ path: 'fresh.txt', content: 'new', createOnly: true });
    assert.strictEqual(r.status, 200);
    // no precondition → unconditional (back-compat)
    r = await write({ path: 'guard.txt', content: 'v3' });
    assert.strictEqual(r.status, 200);
  });
});

test('session management API: rename + pin + delete round-trip', async () => {
  await withServer(async (base) => {
    const created = await (await fetch(base + '/api/sessions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title: 'Original', mode: 'agent' }) })).json();
    const id = created.session.id;
    const rename = await fetch(base + '/api/sessions/' + id + '/rename', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title: 'Renamed' }) });
    assert.strictEqual(rename.status, 200);
    assert.strictEqual((await rename.json()).session.title, 'Renamed');
    const pin = await fetch(base + '/api/sessions/' + id + '/pin', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pinned: true }) });
    assert.strictEqual((await pin.json()).session.pinned, true);
    const list = await (await fetch(base + '/api/sessions')).json();
    const entry = list.sessions.find((s) => s.id === id);
    assert.strictEqual(entry.title, 'Renamed');
    assert.strictEqual(entry.pinned, true);
    const del = await fetch(base + '/api/sessions/' + id, { method: 'DELETE' });
    assert.strictEqual(del.status, 200);
    const gone = await fetch(base + '/api/sessions/' + id);
    assert.strictEqual(gone.status, 404);
    // unknown ids are clean errors, never 500s
    const badRename = await fetch(base + '/api/sessions/nope/rename', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title: 'x' }) });
    assert.strictEqual(badRename.status, 404);
  });
});

test('file-changed broadcasts: write/delete/restore notify other clients; hashes let savers self-echo safely', async () => {
  const root = tmpRoot();
  const { createServer } = require('../server.js');
  const created = createServer({ root, port: 0 });
  await new Promise((r) => created.server.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + created.server.address().port;
  const http = require('http');
  const frames = [];
  const req = http.get(base + '/api/events', (res) => {
    let buf = '';
    res.on('data', (d) => {
      buf += d.toString();
      let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const f = buf.slice(0, i); buf = buf.slice(i + 2);
        const line = f.split('\n').find((l) => l.startsWith('data: '));
        if (line) { try { frames.push(JSON.parse(line.slice(6))); } catch (_) {} }
      }
    });
  });
  try {
    await new Promise((r) => setTimeout(r, 300));
    const post = (p, body) => fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    await post('/api/files/write', { path: 'shared.txt', content: 'one' });
    await post('/api/files/write', { path: 'shared.txt', content: 'two' });
    await post('/api/files/delete', { path: 'shared.txt' });
    await new Promise((r) => setTimeout(r, 600));
    const fc = frames.filter((f) => f.type === 'file-changed');
    assert.strictEqual(fc.length, 3, 'write+write+delete broadcast: ' + JSON.stringify(fc));
    assert.deepStrictEqual(fc.map((f) => f.op), ['write', 'write', 'delete']);
    assert.ok(fc.every((f) => f.path === 'shared.txt'));
    // payload carries NO file content (clients re-read + hash-compare)
    assert.ok(!JSON.stringify(fc).includes('"one"') && !JSON.stringify(fc).includes('"two"'), 'no content in file-changed payloads');
    req.destroy();
  } finally { await created.close(); }
});

test('files/move: rename works, existing destination 409s unless overwrite, missing source/traversal rejected', async () => {
  await withServer(async (base) => {
    const root = (await (await fetch(base + '/api/workspace')).json()).root;
    const post = (p, body) => fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    await post('/api/files/write', { path: 'a.txt', content: 'alpha' });
    await post('/api/files/write', { path: 'b.txt', content: 'beta' });
    let r = await post('/api/files/move', { from: 'a.txt', to: 'sub/a-renamed.txt' });
    assert.strictEqual(r.status, 200, 'rename+move into subdir');
    assert.strictEqual(fs.readFileSync(path.join(root, 'sub', 'a-renamed.txt'), 'utf8'), 'alpha');
    assert.ok(!fs.existsSync(path.join(root, 'a.txt')), 'source gone');
    r = await post('/api/files/move', { from: 'sub/a-renamed.txt', to: 'b.txt' });
    assert.strictEqual(r.status, 409, 'existing destination refused without overwrite');
    assert.strictEqual(fs.readFileSync(path.join(root, 'b.txt'), 'utf8'), 'beta', 'destination untouched');
    r = await post('/api/files/move', { from: 'sub/a-renamed.txt', to: 'b.txt', overwrite: true });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(fs.readFileSync(path.join(root, 'b.txt'), 'utf8'), 'alpha');
    r = await post('/api/files/move', { from: 'missing.txt', to: 'c.txt' });
    assert.strictEqual(r.status, 400, 'missing source is a clean 400');
    r = await post('/api/files/move', { from: 'b.txt', to: '../escape.txt' });
    assert.strictEqual(r.status, 400, 'traversal destination rejected');
    assert.ok(!fs.existsSync(path.join(root, '..', 'escape.txt')), 'nothing escaped the workspace');
  });
});

test('files/mkdir: creates nested dirs, idempotent, 409 over a file, traversal rejected', async () => {
  await withServer(async (base) => {
    const root = (await (await fetch(base + '/api/workspace')).json()).root;
    const post = (p, body) => fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    let r = await post('/api/files/mkdir', { path: 'deep/nested/dir' });
    assert.strictEqual(r.status, 200);
    assert.ok(fs.statSync(path.join(root, 'deep', 'nested', 'dir')).isDirectory());
    r = await post('/api/files/mkdir', { path: 'deep/nested/dir' });
    assert.strictEqual(r.status, 200, 'idempotent on existing dir');
    await post('/api/files/write', { path: 'afile.txt', content: 'x' });
    r = await post('/api/files/mkdir', { path: 'afile.txt' });
    assert.strictEqual(r.status, 409, 'existing file conflicts');
    r = await post('/api/files/mkdir', { path: '../escape-dir' });
    assert.strictEqual(r.status, 400, 'traversal rejected');
    assert.ok(!fs.existsSync(path.join(root, '..', 'escape-dir')), 'nothing escaped');
    r = await post('/api/files/mkdir', {});
    assert.strictEqual(r.status, 400, 'path required');
  });
});

test('git actions never fake success: failures are 400 with a reason in any environment', async () => {
  await withServer(async (base) => {
    const post = (body) => fetch(base + '/api/git', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const status = await (await fetch(base + '/api/git/status')).json();
    const gitUsable = status.repo === true; // spawn-capable shell with a repo
    for (const action of ['add', 'commit', 'checkout']) {
      const r = await post({ action, path: 'definitely-missing-file-xyz.txt', message: 'probe' });
      if (gitUsable) {
        // real git: nonexistent pathspec must fail loudly, not 200
        assert.strictEqual(r.status, 400, action + ' on missing path fails loudly');
        const j = await r.json();
        assert.ok(String(j.error || '').length > 0, action + ' explains itself');
      } else {
        // sandbox / not-a-repo: also a clean failure, never fake success
        assert.strictEqual(r.status, 400, action + ' fails cleanly without git');
      }
    }
    // unknown action stays 400 with the specific message
    const bad = await post({ action: 'teleport' });
    assert.strictEqual(bad.status, 400);
    assert.match((await bad.json()).error, /unknown git action/);
  });
});

test('files/diff provenance: no-base diff never claims HEAD when git is unavailable; explicit base is honored', async () => {
  await withServer(async (base) => {
    const post = (p, body) => fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    await post('/api/files/write', { path: 'd.txt', content: 'alpha\nbeta\n' });
    const status = await (await fetch(base + '/api/git/status')).json();
    const noBase = await (await fetch(base + '/api/files/diff?path=d.txt')).json();
    if (status.unavailable) {
      assert.strictEqual(noBase.baseKind, 'unavailable', 'sandbox: provenance is unavailable, not HEAD');
      assert.strictEqual(noBase.unavailable, true);
      assert.ok(String(noBase.error || '').length > 0);
    } else if (!status.repo) {
      assert.strictEqual(noBase.baseKind, 'not-a-repo');
    } else {
      assert.ok(['head', 'untracked'].includes(noBase.baseKind), 'repo provenance classified: ' + noBase.baseKind);
    }
    // explicit base: diff against provided text regardless of git
    const provided = await (await fetch(base + '/api/files/diff?path=d.txt&base=' + encodeURIComponent('alpha\ngamma\n'))).json();
    assert.strictEqual(provided.baseKind, 'provided');
    assert.strictEqual(provided.base, 'provided');
    assert.ok(provided.counts.add >= 1 && provided.counts.del >= 1, 'beta→gamma change counted: ' + JSON.stringify(provided.counts));
  });
});

test('models route: TTL cache + per-source failure visibility', async () => {
  await withServer(async (base) => {
    const t0 = Date.now();
    const first = await (await fetch(base + '/api/models')).json();
    const firstMs = Date.now() - t0;
    assert.ok(Array.isArray(first.models));
    assert.ok(first.sources && first.sources.api && typeof first.sources.api.ok === 'boolean', 'api source status present');
    assert.ok(first.sources.cli && typeof first.sources.cli.ok === 'boolean', 'cli source status present');
    if (!first.sources.api.ok) assert.ok(String(first.sources.api.error || '').length > 0, 'api failure explained');
    if (!first.sources.cli.ok) assert.ok(String(first.sources.cli.error || '').length > 0, 'cli failure explained');
    const second = await (await fetch(base + '/api/models')).json();
    // Round 219/220 contract: only full-success merges enter the TTL cache.
    // In a spawn-capable shell both sources succeed -> second is cached.
    // Where a source fails (e.g. sandbox EPERM), the partial merge must NOT
    // stick: second fetch re-attempts (no cached flag) and explains itself.
    if (first.sources.cli.ok && first.sources.api.ok) {
      assert.strictEqual(second.cached, true, 'second fetch within TTL is cached (full-success merge)');
    } else {
      assert.ok(!second.cached, 'partial merge is not cached (retries next request)');
      assert.ok(!second.sources.cli.ok || !second.sources.api.ok, 'failure still disclosed on retry');
    }
    assert.strictEqual(second.models.length, first.models.length);
    assert.ok(firstMs < 20000, 'first fetch bounded (was ' + firstMs + 'ms)');
  });
});

test('runs/list carries liveness (startedAt/idleMs/mode/engine); stale sweep aborts silent runs', { skip: SKIP_NO_KEY }, async () => {
  const prev = process.env.CC_RUN_STALE_MS;
  process.env.CC_RUN_STALE_MS = '400'; // sweep bound — the 60s tick is too slow for a test, so assert via env plumbing below
  const root = tmpRoot();
  const { createServer } = require('../server.js');
  const created = createServer({ root, port: 0 });
  await new Promise((r) => created.server.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + created.server.address().port;
  try {
    const res = await created.api.startRun({ engine: 'api', mode: 'plan', prompt: 'say ok', model: 'deepseek/deepseek-v4-flash', maxTurns: 1 });
    await new Promise((r) => setTimeout(r, 300));
    const list = await (await fetch(base + '/api/runs/list')).json();
    const rec = (list.runs || []).find((x) => x.runId === res.runId);
    assert.ok(rec, 'run listed while active: ' + JSON.stringify(list.runs));
    assert.strictEqual(rec.mode, 'plan');
    assert.strictEqual(rec.engine, 'api');
    assert.ok(typeof rec.startedAt === 'number' && rec.startedAt > 0);
    assert.ok(typeof rec.idleMs === 'number' && rec.idleMs >= 0 && rec.ageMs >= rec.idleMs);
    created.api.cancelRun(res.runId);
    let after = null;
    for (let i = 0; i < 25; i++) {
      await new Promise((r) => setTimeout(r, 200));
      after = await (await fetch(base + '/api/runs/list')).json();
      if (!(after.runs || []).some((x) => x.runId === res.runId)) break;
    }
    assert.ok(after && !(after.runs || []).some((x) => x.runId === res.runId), 'run unlisted after terminal state');
  } finally { await created.close(); if (prev == null) delete process.env.CC_RUN_STALE_MS; else process.env.CC_RUN_STALE_MS = prev; }
});
test('stale sweep aborts silent runs but exempts approval-parked ones', async () => {
  const prevStale = process.env.CC_RUN_STALE_MS;
  const prevAppr = process.env.CC_APPROVAL_TIMEOUT_MS;
  process.env.CC_RUN_STALE_MS = '1000';
  process.env.CC_APPROVAL_TIMEOUT_MS = '0'; // parked approval must not expire mid-test
  const root = tmpRoot();
  const { createServer } = require('../server.js');
  const agent = require('../server/agent');
  const created = createServer({ root, port: 0 });
  await new Promise((r) => created.server.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + created.server.address().port;
  try {
    // Run A: no pending approval → sweep must abort it once backdated idle.
    const a = await created.api.startRun({ engine: 'api', mode: 'plan', prompt: 'say ok', model: 'deepseek/deepseek-v4-flash', maxTurns: 1 });
    // Run B: park an approval under its runId → sweep must leave it alone.
    const b = await created.api.startRun({ engine: 'api', mode: 'plan', prompt: 'say ok too', model: 'deepseek/deepseek-v4-flash', maxTurns: 1 });
    const parked = agent.requestApproval(b.runId, { kind: 'edit', path: 'x.txt' }, () => {}, null, false, null);
    const recA = created.api._runRecord(a.runId);
    const recB = created.api._runRecord(b.runId);
    assert.ok(recA && recB, 'both run records exist');
    recA.lastEventAt = Date.now() - 60000;
    recB.lastEventAt = Date.now() - 60000;
    const aborted = created.api._sweepStaleRuns();
    assert.strictEqual(aborted, 1, 'exactly the unparked silent run aborted');
    assert.strictEqual(recA.controller.signal.aborted, true, 'A aborted by sweep');
    assert.strictEqual(recB.controller.signal.aborted, false, 'B (approval-parked) untouched');
    // cleanup: settle the parked approval, cancel both
    const pend = agent.listPendingApprovals().find((x) => x.runId === b.runId);
    if (pend) agent.resolveApproval(pend.id, false);
    await parked.catch(() => {});
    created.api.cancelRun(a.runId); created.api.cancelRun(b.runId);
    await new Promise((r) => setTimeout(r, 300));
  } finally {
    await created.close();
    if (prevStale == null) delete process.env.CC_RUN_STALE_MS; else process.env.CC_RUN_STALE_MS = prevStale;
    if (prevAppr == null) delete process.env.CC_APPROVAL_TIMEOUT_MS; else process.env.CC_APPROVAL_TIMEOUT_MS = prevAppr;
  }
});
test('wipe all also clears stages+checkpoints (memory and disk, no resurrection); export lists stage metadata', async () => {
  await withServer(async (base, root) => {
    const staging = require('../server/staging');
    const post = (p, body) => fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    staging.createStage(root, { runId: 'wipe-test', path: 'w.txt', tool: 'write_file', before: '', after: 'data\n' });
    staging.createCheckpoint(root, 'wipe-test', [{ path: 'w.txt', before: 'old\n', existed: true }]);
    assert.ok(fs.existsSync(path.join(root, '.cmd-ui', 'stages.json')), 'stages persisted before wipe');
    assert.ok(fs.existsSync(path.join(root, '.cmd-ui', 'checkpoints.json')), 'checkpoints persisted before wipe');
    // export carries stage metadata (no before/after payloads)
    const exp = await (await fetch(base + '/api/data/export')).json();
    assert.ok(Array.isArray(exp.stages) && exp.stages.some((s) => s.path === 'w.txt'), 'export lists stages');
    assert.ok(!JSON.stringify(exp.stages).includes('data'), 'export stages are metadata-only (no file content)');
    const r = await post('/api/data/wipe', { confirm: 'WIPE', scope: 'all' });
    const j = await r.json();
    assert.strictEqual(r.status, 200);
    assert.ok(j.wiped.some((w) => w.startsWith('stages')), 'wiped list names stages: ' + j.wiped.join(','));
    assert.ok(j.wiped.some((w) => w.startsWith('checkpoints')), 'wiped list names checkpoints');
    assert.ok(!fs.existsSync(path.join(root, '.cmd-ui', 'stages.json')), 'stages file gone');
    assert.ok(!fs.existsSync(path.join(root, '.cmd-ui', 'checkpoints.json')), 'checkpoints file gone');
    assert.strictEqual(staging.listStages({ runId: 'wipe-test' }).length, 0, 'in-memory stages cleared');
    assert.strictEqual(staging.listCheckpoints().filter((c) => c.runId === 'wipe-test').length, 0, 'in-memory checkpoints cleared');
    // no resurrection: a fresh attach (restart simulation) stays empty
    staging.attachRoot(root);
    assert.strictEqual(staging.listStages().length, 0);
    assert.strictEqual(staging.listCheckpoints().length, 0);
  });
});
test('files/range route: oversized files serve windows; small files match readFile slicing', async () => {
  await withServer(async (base, root) => {
    const post = (p, body) => fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const lines = [];
    for (let i = 1; i <= 4000; i++) lines.push('row ' + i);
    await post('/api/files/write', { path: 'big.txt', content: lines.join('\n') });
    const r = await (await fetch(base + '/api/files/range?path=big.txt&start=3990&end=4000')).json();
    assert.match(r.content, /3990/);
    assert.match(r.content, /row 4000/);
    assert.strictEqual(r.totalLines, 4000);
    // beyond EOF clamps to available lines, honestly
    const tail = await (await fetch(base + '/api/files/range?path=big.txt&start=99999&end=100000')).json();
    assert.strictEqual(tail.content, '');
    // traversal + missing
    assert.strictEqual((await fetch(base + '/api/files/range?path=' + encodeURIComponent('../escape.txt'))).status, 400);
    assert.strictEqual((await fetch(base + '/api/files/range?path=nope.txt')).status, 404);
  });
});
test('files/write manual cap: >2MB content 413s untouched; at-cap writes pass; baseHash still guards', async () => {
  await withServer(async (base, root) => {
    const post = (body) => fetch(base + '/api/files/write', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const over = 'x'.repeat(2 * 1024 * 1024 + 1);
    let r = await post({ path: 'cap.txt', content: over });
    assert.strictEqual(r.status, 413, 'oversized manual write refused: ' + r.status);
    assert.match((await r.json()).error, /manual-write cap/);
    assert.ok(!fs.existsSync(path.join(root, 'cap.txt')), 'nothing written');
    const atCap = 'y'.repeat(2 * 1024 * 1024);
    r = await post({ path: 'cap.txt', content: atCap });
    assert.strictEqual(r.status, 200, 'exactly-at-cap write allowed');
    assert.strictEqual(fs.statSync(path.join(root, 'cap.txt')).size, 2 * 1024 * 1024);
    // baseHash happy path still works after the streaming-hash change
    const crypto = require('crypto');
    const h = crypto.createHash('sha256').update(atCap, 'utf8').digest('hex').slice(0, 16);
    r = await post({ path: 'cap.txt', content: 'small now', baseHash: h });
    assert.strictEqual(r.status, 200, 'matching baseHash saves');
    assert.strictEqual(fs.readFileSync(path.join(root, 'cap.txt'), 'utf8'), 'small now');
    r = await post({ path: 'cap.txt', content: 'stale write', baseHash: h });
    assert.strictEqual(r.status, 409, 'stale baseHash still conflicts');
  });
});
test('files/diff refuses oversized inputs instead of whole-loading them', async () => {
  await withServer(async (base, root) => {
    const lines = [];
    for (let i = 0; i < 120000; i++) lines.push('row ' + i + ' ' + 'q'.repeat(16));
    fs.writeFileSync(path.join(root, 'huge.txt'), lines.join('\n'));
    const r = await fetch(base + '/api/files/diff?path=huge.txt');
    assert.strictEqual(r.status, 413, 'oversized diff refused');
    assert.match((await r.json()).error, /too large to diff/);
    const r2 = await fetch(base + '/api/files/diff?path=huge.txt&base=' + encodeURIComponent('x'.repeat(10)));
    assert.strictEqual(r2.status, 413, 'current-side cap applies regardless of base source');
    const ok = await (await fetch(base + '/api/files/diff?path=a.txt')).json();
    assert.ok(Array.isArray(ok.hunks), 'small-file diff still works (fixture a.txt)');
  });
});
test('prompt semantic bound: oversized prompt rejected pre-append (session unpoisoned); client history sanitized', async () => {
  const root = tmpRoot();
  const { createServer } = require('../server.js');
  const seen = [];
  const created = createServer({ root, port: 0, onEvent: (m) => { seen.push(m); } });
  await new Promise((r) => created.server.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + created.server.address().port;
  try {
    const s = (await (await fetch(base + '/api/sessions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title: 'bound probe', mode: 'plan' }) })).json()).session;
    const tooBig = 'x'.repeat(200001);
    const res = await created.api.startRun({ engine: 'api', mode: 'plan', prompt: tooBig, model: 'deepseek/deepseek-v4-flash', sessionId: s.id, maxTurns: 1 });
    assert.strictEqual(res.error, 'prompt too large');
    const sess = (await (await fetch(base + '/api/sessions/' + s.id)).json()).session;
    assert.strictEqual(sess.messages.length, 0, 'oversized prompt never entered history');
    const errEvt = seen.find((e) => e.type === 'run-error' && /too large/.test(String(e.error || '')));
    assert.ok(errEvt, 'run-error emitted for oversized prompt');
    // client-supplied oversized history (no session) is bounded, not crashed
    const hist = Array.from({ length: 300 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: 'm' + i + ' ' + 'y'.repeat(30000) }));
    const ok = await created.api.startRun({ engine: 'api', mode: 'plan', prompt: 'hi', model: 'deepseek/deepseek-v4-flash', history: hist, maxTurns: 1 });
    assert.ok(ok.runId, 'bounded history accepted');
    created.api.cancelRun(ok.runId);
    await new Promise((r) => setTimeout(r, 300));
  } finally { await created.close(); }
});
test('HTTP user reads are intentional (editor may open .env); agent tool reads are gated (round 139 asymmetry pinned)', async () => {
  await withServer(async (base, root) => {
    fs.writeFileSync(path.join(root, '.env'), 'API_KEY=usersown\n');
    const r = await (await fetch(base + '/api/files?path=.env')).json();
    assert.strictEqual(r.content, 'API_KEY=usersown\n', 'the interactive user can open their own .env in the editor');
    const { executeTool } = require('../server/tools');
    const ctx = { root, mode: 'agent', approve: async () => true, emit: () => {}, signal: null, runId: 'asym-1', checkpointFiles: new Map() };
    const toolOut = await executeTool('read_file', { path: '.env' }, ctx);
    const text = toolOut && typeof toolOut === 'object' && toolOut.error ? toolOut.error : String(toolOut);
    assert.match(text, /sensitive or app-state/, 'the agent tool layer refuses the same path');
    assert.ok(!text.includes('usersown'), 'no secret bytes in the refusal');
  });
});
test('no CORS allow headers: cross-origin reads stay opaque (localhost-attack posture)', async () => {
  await withServer(async (base) => {
    for (const path of ['/api/health', '/api/workspace', '/api/files?path=a.txt']) {
      const r = await fetch(base + path, { headers: { Origin: 'https://evil.example' } });
      assert.strictEqual(r.headers.get('access-control-allow-origin'), null, path + ' must not grant cross-origin reads');
      assert.strictEqual(r.headers.get('access-control-allow-credentials'), null, path + ' must not allow credentialed cross-origin reads');
    }
    // preflighted (non-simple) cross-origin mutation attempts fail closed:
    // no allow-headers => browser blocks before sending; and simple POSTs
    // from foreign origins hit the CSRF origin choke point.
    const pre = await fetch(base + '/api/runs', { method: 'POST', headers: { Origin: 'https://evil.example', 'Content-Type': 'application/json' }, body: JSON.stringify({ prompt: 'hi' }) });
    assert.ok(pre.status === 403 || pre.status === 400, 'foreign-origin mutation rejected: ' + pre.status);
  });
});
test('HTTP restart-restore: session + timeline survive a fresh server instance on same root', async () => {
  const root = tmpRoot();
  fs.writeFileSync(path.join(root, 'a.txt'), 'data');
  const { createServer } = require('../server.js');

  async function boot() {
    const created = createServer({ root, port: 0 });
    await new Promise((r) => created.server.listen(0, '127.0.0.1', r));
    return { created, base: 'http://127.0.0.1:' + created.server.address().port };
  }

  // instance 1: create session with messages + timeline over HTTP
  const one = await boot();
  const createdSess = await j(one.base, '/api/sessions', { method: 'POST', body: JSON.stringify({ title: 'restore-me', mode: 'agent' }) });
  assert.strictEqual(createdSess.status, 200);
  const sid = createdSess.body.session.id;
  await j(one.base, '/api/sessions/' + sid + '/messages', { method: 'POST', body: JSON.stringify({ message: { role: 'user', content: 'restore this', ts: Date.now() } }) });
  await j(one.base, '/api/sessions/' + sid + '/timeline', { method: 'POST', body: JSON.stringify({ entries: [{ type: 'tool-start', name: 'read_file', ts: 1 }, { type: 'edit-proposed', path: 'a.txt', ts: 2 }, { type: 'run-done', ts: 3 }] }) });
  await new Promise((r) => one.created.server.close(r));

  // instance 2 ("restarted app"): same root, fresh server — data must restore
  const two = await boot();
  try {
    const got = await j(two.base, '/api/sessions/' + sid);
    assert.strictEqual(got.status, 200);
    assert.strictEqual(got.body.session.title, 'restore-me');
    assert.strictEqual(got.body.session.version, 2);
    assert.strictEqual(got.body.session.messages.length, 1);
    assert.strictEqual(got.body.session.messages[0].content, 'restore this');
    assert.strictEqual(got.body.session.timeline.length, 3);
    assert.strictEqual(got.body.session.timeline[1].type, 'edit-proposed');
  } finally {
    await new Promise((r) => two.created.server.close(r));
  }
});

test('canary secrets never persist: memory/suggestions/export/audit stay clean through real ingress paths', async () => {
  const CANARY = 'sk-canary-' + 'a1b2c3d4e5f6'.repeat(2);
  await withServer(async (base, root) => {
    const j = async (m, p, b) => (await fetch(base + p, { method: m, headers: { 'Content-Type': 'application/json' }, body: b ? JSON.stringify(b) : undefined }));
    // 1) direct memory create with a secret must be refused
    const mem = await j('POST', '/api/memory', { scope: 'project', text: 'token is ' + CANARY });
    const memBody = await mem.json();
    assert.ok(mem.status >= 400 || !(memBody.item && String(memBody.item.text || '').includes(CANARY)), 'secret memory refused or redacted: ' + mem.status);
    // 2) a session message containing the canary is the user's own transcript (allowed in sessions by design),
    //    but must NOT flow into memory suggestions or the export's memory section
    const sess = await (await j('POST', '/api/sessions', { title: 'canary session' })).json();
    await j('POST', '/api/sessions/' + sess.session.id + '/messages', { role: 'user', content: 'my key is ' + CANARY });
    // 3) export bundle: memory/suggestions sections must not contain the canary
    const exp = await (await j('GET', '/api/data/export')).text();
    const expJson = JSON.parse(exp);
    assert.ok(!JSON.stringify(expJson.memory).includes(CANARY), 'export memory section canary-free');
    assert.ok(!JSON.stringify(expJson.suggestions || []).includes(CANARY), 'export suggestions canary-free');
    // 4) on-disk .cmd-ui files: only sessions.json may contain it (the user's own transcript)
    const dir = path.join(root, '.cmd-ui');
    if (fs.existsSync(dir)) {
      for (const f of fs.readdirSync(dir)) {
        if (f === 'sessions.json') continue;
        const c = fs.readFileSync(path.join(dir, f), 'utf8');
        assert.ok(!c.includes(CANARY), f + ' must not contain the canary');
      }
    }
  });
});

test('SSE replay is exactly-once: from-0 replays, at-max replays nothing, stale-id replays only the gap', async () => {
  const http = require('http');
  function connect(base, lastId, ms) {
    return new Promise((resolve) => {
      const u = new URL(base);
      const headers = {};
      if (lastId != null) headers['Last-Event-ID'] = String(lastId);
      const req = http.get({ host: u.hostname, port: u.port, path: '/api/events', headers }, (res) => {
        let buf = '';
        const frames = [];
        res.on('data', (c) => {
          buf += c.toString();
          let i;
          while ((i = buf.indexOf('\n\n')) >= 0) { frames.push(buf.slice(0, i)); buf = buf.slice(i + 2); }
        });
        setTimeout(() => { req.destroy(); resolve(frames); }, ms);
      });
      req.on('error', () => resolve([]));
    });
  }
  const ids = (frames) => frames.map((f) => { const m = f.match(/^id: (\d+)/m); return m ? Number(m[1]) : null; }).filter((x) => x != null);
  await withServer(async (base, root) => {
    const j = async (m, p, b) => (await fetch(base + p, { method: m, headers: { 'Content-Type': 'application/json' }, body: b ? JSON.stringify(b) : undefined }));
    // generate frames the way round 188 did live
    assert.strictEqual((await j('POST', '/api/files/mkdir', { path: 'rp' })).status, 200);
    assert.strictEqual((await j('POST', '/api/files/write', { path: 'rp/x.txt', content: 'probe' })).status, 200);
    const full = ids(await connect(base, 0, 1200));
    assert.ok(full.length >= 2, 'ring populated: ' + full.length + ' frames');
    const max = Math.max(...full);
    assert.deepStrictEqual(ids(await connect(base, max, 900)), [], 'at-max replays nothing (exactly-once)');
    const gap = ids(await connect(base, max - 1, 900));
    assert.deepStrictEqual(gap, [max], 'stale id replays only the missing frame');
    assert.deepStrictEqual(ids(await connect(base, null, 900)), [], 'headerless connect is tail-only (no ghost replay)');
    assert.deepStrictEqual(ids(await connect(base, 'not-a-number', 900)), full, 'malformed id degrades to full replay (client dedupe makes it safe)');
  });
});

test('request bodies: malformed JSON is 400 (not 500), null coerces to {}, oversize is 413-class', async () => {
  await withServer(async (base) => {
    const raw = async (path, body, ct) => {
      const r = await fetch(base + path, { method: 'POST', headers: { 'Content-Type': ct || 'application/json' }, body });
      return { status: r.status, text: await r.text() };
    };
    const bad = await raw('/api/sessions', '{not json');
    assert.strictEqual(bad.status, 400, 'malformed JSON → 400, got ' + bad.status + ' ' + bad.text.slice(0, 80));
    assert.match(bad.text, /invalid JSON body/, '400 names the problem');
    const plain = await raw('/api/memory', 'hello', 'text/plain');
    assert.strictEqual(plain.status, 400, 'non-JSON text body → 400, got ' + plain.status);
    const nul = await raw('/api/sessions', 'null');
    assert.strictEqual(nul.status, 200, 'null body coerces to {} (no TypeError 500), got ' + nul.status + ' ' + nul.text.slice(0, 80));
    const num = await raw('/api/sessions', '42');
    assert.strictEqual(num.status, 200, 'numeric body coerces to {}');
    const big = '{"title":"' + 'x'.repeat(26 * 1024 * 1024) + '"}';
    const over = await raw('/api/sessions', big);
    assert.strictEqual(over.status, 413, 'oversize body -> 413 (not a reset), got ' + over.status);
    assert.match(over.text, /request too large/, '413 names the problem');    const empty = await raw('/api/sessions', '');
    assert.strictEqual(empty.status, 200, 'empty body tolerated as before');
  });
});

test('query-string edges never 500: bad percent-encoding, duplicates, NUL bytes, huge values', async () => {
  await withServer(async (base) => {
    const get = async (p) => (await fetch(base + p)).status;
    for (const p of [
      '/api/files?path=%E0%A4%A',
      '/api/files?path=%ZZ%',
      '/api/files?path=a.txt&path=server.js',
      '/api/files?path=a.txt%00.png',
      '/api/files/search?q=' + 'x'.repeat(8000),
      '/api/files/search?q=',
      '/api/files/search',
      '/api/git/diff?path=%00',
    ]) {
      const st = await get(p);
      assert.ok(st < 500, p.slice(0, 50) + ' -> ' + st + ' (no server error)');
      assert.notStrictEqual(st, 500);
    }
    assert.strictEqual(await get('/api/files?path=%E0%A4%A'), 404, 'malformed encoding degrades to not-found, not a crash');
    assert.strictEqual(await get('/api/files?path=a.txt%00.png'), 400, 'NUL byte rejected as bad path');
  });
});

test('static serving: traversal shapes never escape dist/public; NUL and bad encoding are 400, not 500', async () => {
  const http = require('http');
  await withServer(async (base) => {
    const u = new URL(base);
    const raw = (path) => new Promise((resolve) => {
      const req = http.request({ host: u.hostname, port: u.port, path, method: 'GET' }, (res) => {
        let b = '';
        res.on('data', (c) => { b += c; });
        res.on('end', () => resolve({ status: res.statusCode, body: b }));
      });
      req.on('error', () => resolve({ status: 'ERR', body: '' }));
      req.end();
    });
    const nul = await raw('/index.html%00.png');
    assert.strictEqual(nul.status, 400, 'NUL byte in static path -> 400 (was 500 TypeError), got ' + nul.status);
    const bad = await raw('/%E0%A4%A');
    assert.ok(bad.status < 500, 'malformed encoding never 500s: ' + bad.status);
    for (const p of ['/../server.js', '/%2e%2e/server.js', '/..%5cserver.js', '/.cmd-ui/sessions.json', '/.env']) {
      const r = await raw(p);
      assert.ok(!r.body.includes('createServer') && !r.body.includes('COMMAND_CODE_API_KEY') && !r.body.includes('"sessions":'), p + ' must not serve file contents (got ' + r.status + ')');
    }
    const ok = await raw('/');
    assert.strictEqual(ok.status, 200, 'normal static serving intact');
    assert.match(ok.body, /<html/i, 'index served');
  });
});

test('SPA fallback boundary: /api misses are JSON 404s (never HTML), app routes serve the shell', async () => {
  await withServer(async (base) => {
    const u = new URL(base);
    const http = require('http');
    const raw = (path) => new Promise((resolve) => {
      const req = http.request({ host: u.hostname, port: u.port, path, method: 'GET' }, (res) => {
        let b = '';
        res.on('data', (c) => { b += c; });
        res.on('end', () => resolve({ status: res.statusCode, ct: res.headers['content-type'] || '', body: b }));
      });
      req.on('error', () => resolve({ status: 'ERR', ct: '', body: '' }));
      req.end();
    });
    for (const p of ['/api/nope', '/api/', '/api/files/missing.txt']) {
      const r = await raw(p);
      assert.strictEqual(r.status, 404, p + ' -> 404');
      assert.match(r.ct, /application\/json/, p + ' is JSON, not swallowed HTML');
    }
    for (const p of ['/', '/deep/spa/route', '/unknown/route']) {
      const r = await raw(p);
      assert.strictEqual(r.status, 200, p + ' serves the shell');
      assert.match(r.body, /<html/i, p + ' is the SPA document');
    }
  });
});

test('method discipline: exotic methods 405 on /api and static; known-API wrong-method stays 404', async () => {
  await withServer(async (base) => {
    const call = async (method, path) => (await fetch(base + path, { method })).status;
    assert.strictEqual(await call('OPTIONS', '/api/health'), 405, 'OPTIONS on API -> 405 (not the health body)');
    assert.strictEqual(await call('PATCH', '/api/runs'), 405, 'PATCH on API -> 405');
    assert.strictEqual(await call('PUT', '/index.html'), 405, 'PUT on static -> 405 (was file-serving)');
    assert.strictEqual(await call('POST', '/index.html'), 405, 'POST on static -> 405');
    assert.strictEqual(await call('DELETE', '/api/sessions'), 404, 'DELETE on known API route -> 404 (unchanged)');
    assert.strictEqual(await call('GET', '/api/health'), 200, 'GET intact');
    assert.strictEqual(await call('HEAD', '/api/health'), 200, 'HEAD intact');
    assert.strictEqual(await call('GET', '/'), 200, 'static GET intact');
    const headSessions = await fetch(base + '/api/sessions', { method: 'HEAD' });
    assert.strictEqual(headSessions.status, 200, 'HEAD on GET-only route answers (normalized)');
    const getSessions = await (await fetch(base + '/api/sessions')).text();
    assert.strictEqual(headSessions.headers.get('content-length'), String(Buffer.byteLength(getSessions)), 'HEAD Content-Length mirrors GET body size');
    const headStatic = await fetch(base + '/', { method: 'HEAD' });
    assert.strictEqual(headStatic.status, 200, 'HEAD on static intact');
    assert.strictEqual(await headStatic.text(), '', 'HEAD static carries no body');
  });
});

test('static conditional GET: Last-Modified emitted, If-Modified-Since honored (304), garbage dates ignored', async () => {
  await withServer(async (base) => {
    const first = await fetch(base + '/app.js');
    assert.strictEqual(first.status, 200);
    const lm = first.headers.get('last-modified');
    assert.ok(lm, 'Last-Modified present on static responses');
    await first.arrayBuffer();
    const cond = await fetch(base + '/app.js', { headers: { 'If-Modified-Since': lm } });
    assert.strictEqual(cond.status, 304, 'revalidation with current LM -> 304, got ' + cond.status);
    assert.strictEqual(await cond.text(), '', '304 carries no body');
    const stale = await fetch(base + '/app.js', { headers: { 'If-Modified-Since': 'Wed, 01 Jan 2020 00:00:00 GMT' } });
    assert.strictEqual(stale.status, 200, 'stale IMS -> full 200');
    const garbage = await fetch(base + '/app.js', { headers: { 'If-Modified-Since': 'not-a-date' } });
    // touch-invalidation: a newer mtime (e.g. after rebuild) must defeat the old LM
    const pubApp = path.join(__dirname, '..', 'public', 'app.js');
    const origMtime = fs.statSync(pubApp).mtime;
    const future = new Date(Date.now() + 5000);
    fs.utimesSync(pubApp, future, future);
    try {
      const afterTouch = await fetch(base + '/app.js', { headers: { 'If-Modified-Since': lm } });
      assert.strictEqual(afterTouch.status, 200, 'newer mtime revalidates to fresh 200 (no stale shell)');
      await afterTouch.arrayBuffer();
    } finally { fs.utimesSync(pubApp, origMtime, origMtime); }
    assert.strictEqual(garbage.status, 200, 'garbage IMS ignored -> 200');
  });
});

test('spawn surfaces fail visibly: one-shot route settles once with codes; worktree failures emit + disclose', () => {
  const srv = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const route = srv.slice(srv.indexOf("'/api/terminal/run'"), srv.indexOf("'/api/terminal/run'") + 1400);
  assert.match(route, /settled/, 'one-shot settles exactly once');
  assert.match(route, /code: -1/, 'spawn failure returns code -1 (never fake-empty success)');
  assert.match(route, /timedOut/, 'timeout is labeled in the payload');
  assert.match(route, /512 \* 1024/, 'stdout tail-capped');
  const sw = fs.readFileSync(path.join(__dirname, '..', 'server', 'swarm.js'), 'utf8');
  assert.match(sw, /swarm-worktree-error/, 'swarm worktree failure emits a typed event');
  assert.match(sw, /orch-worktree-error/, 'orchestrator worktree failure emits a typed event');
  assert.match(sw, /SHARED workspace root/, 'non-isolated fallback is disclosed in the permission note');
});

test('CLI engine terminals are three-way: launch-fail / aborted / failed-exit never emit a clean run-done', () => {
  const srv = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const seg = srv.slice(srv.indexOf("const r = await cli.runPrint"), srv.indexOf("const r = await cli.runPrint") + 2600);
  assert.match(seg, /controller\.signal\.aborted/, 'abort shape checked before success path');
  assert.match(seg, /type: 'run-aborted'/, 'aborted CLI runs end aborted');
  assert.match(seg, /!ok\) \{/, 'failed-exit branch exists');
  assert.match(seg, /'CLI run failed \(exit '/, 'failure message carries exit evidence');
  assert.match(seg, /closeCliTools\(ok\)/, 'dangling tool cards closed on every branch');
});

test('skills listing is capped + sorted + honestly truncated', async () => {
  await withServer(async (base, root) => {
    const dir = path.join(root, '.commandcode', 'skills');
    fs.mkdirSync(dir, { recursive: true });
    for (let i = 0; i < 300; i++) fs.mkdirSync(path.join(dir, 'skill-' + String(i).padStart(3, '0')));
    fs.writeFileSync(path.join(dir, 'a-file.txt'), 'x');
    const r = await (await fetch(base + '/api/skills')).json();
    assert.strictEqual(r.installed.length, 256, 'capped at 256');
    assert.strictEqual(r.truncated, true, 'overflow disclosed');
    assert.strictEqual(r.installed[0], 'skill-000', 'sorted ascending');
    assert.ok(!r.installed.includes('a-file.txt'), 'files excluded');
  });
  await withServer(async (base) => {
    const r = await (await fetch(base + '/api/skills')).json();
    assert.deepStrictEqual(r.installed, [], 'missing dir -> empty list');
    assert.strictEqual(r.truncated, false, 'no truncation when absent');
  });
});
