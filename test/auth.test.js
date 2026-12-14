'use strict';
/* Auth matrix: with CC_UI_TOKEN set, every mutating route AND every
 * sensitive read (export, single-session, memory, audit) must 401 without
 * the token and pass with it; ordinary reads stay open (loopback model). */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

function tmpRoot() { return fs.mkdtempSync(path.join(os.tmpdir(), 'ccui-auth-')); }

async function withTokenServer(fn) {
  const root = tmpRoot();
  fs.writeFileSync(path.join(root, 'a.txt'), 'hi');
  const prev = process.env.CC_UI_TOKEN;
  process.env.CC_UI_TOKEN = 'test-token-xyz';
  delete require.cache[require.resolve('../server.js')];
  const { createServer } = require('../server.js');
  const created = createServer({ root, port: 0 });
  await new Promise((r) => created.server.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + created.server.address().port;
  try { await fn(base, root); }
  finally {
    await new Promise((r) => created.server.close(r));
    if (prev == null) delete process.env.CC_UI_TOKEN; else process.env.CC_UI_TOKEN = prev;
  }
}

async function probe(base, method, p, { token = false, body } = {}) {
  const res = await fetch(base + p, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { 'X-CC-Token': 'test-token-xyz' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return res.status;
}

const SENSITIVE_GETS = ['/api/data/export', '/api/memory', '/api/telegram/audit', '/api/approvals/list'];
const MUTATIONS = [
  ['POST', '/api/git', { action: 'init' }],
  ['POST', '/api/cli', { args: ['status'] }],
  ['POST', '/api/sessions', { title: 'x' }],
  ['POST', '/api/telegram/pairing', { action: 'new-pairing' }],
  ['POST', '/api/workspace', { path: '.' }],
  ['POST', '/api/files/write', { path: 'z.txt', content: 'x' }],
  ['POST', '/api/files/delete', { path: 'z.txt' }],
  ['POST', '/api/memory', { scope: 'project', text: 'hello' }],
  ['POST', '/api/runs', { prompt: 'hi' }],
  ['POST', '/api/runs/cancel', { runId: 'nope' }],
  ['POST', '/api/approvals', { id: 'nope', approved: true }],
  ['POST', '/api/data/wipe', { confirm: 'WIPE', scope: 'sessions' }],
  ['POST', '/api/terminal/run', { command: 'echo hi' }],
  ['POST', '/api/tests/run', {}],
  ['POST', '/api/context/inspect', { prompt: 'hi' }],
  ['POST', '/api/files/mkdir', { path: 'd' }],
  ['POST', '/api/files/move', { from: 'a.txt', to: 'b.txt' }],
  ['POST', '/api/stages/nope/apply', {}],
  ['POST', '/api/checkpoints/nope/restore', {}],
  ['POST', '/api/runs/cancel-worker', { runId: 'nope' }],
  ['POST', '/api/sessions/nope/rename', { title: 'x' }],
  ['POST', '/api/sessions/nope/pin', { pinned: true }],
  ['POST', '/api/terminal/sessions', {}],
  ['POST', '/api/memory/suggestions/nope/approve', {}],
];

test('sensitive GETs 401 without token, pass with token', async () => {
  await withTokenServer(async (base) => {
    for (const p of SENSITIVE_GETS) {
      assert.strictEqual(await probe(base, 'GET', p), 401, p + ' gated');
      assert.strictEqual(await probe(base, 'GET', p, { token: true }), 200, p + ' open with token');
    }
  });
});

test('all mutating routes 401 without token', async () => {
  await withTokenServer(async (base) => {
    for (const [method, p, body] of MUTATIONS) {
      const status = await probe(base, method, p, { body });
      assert.strictEqual(status, 401, method + ' ' + p + ' must be gated (got ' + status + ')');
    }
  });
});

test('mutating routes pass WITH token (global gate does not break legitimate clients)', async () => {
  await withTokenServer(async (base) => {
    // A representative subset spanning old per-route gates and the
    // round-145 global backstop (mkdir/move/stage/restore/terminal).
    assert.strictEqual(await probe(base, 'POST', '/api/files/mkdir', { token: true, body: { path: 'tokdir' } }), 200);
    assert.strictEqual(await probe(base, 'POST', '/api/files/write', { token: true, body: { path: 'tok.txt', content: 'x' } }), 200);
    assert.strictEqual(await probe(base, 'POST', '/api/files/move', { token: true, body: { from: 'tok.txt', to: 'tok2.txt' } }), 200);
    assert.strictEqual(await probe(base, 'POST', '/api/sessions', { token: true, body: { title: 'tok session' } }), 200);
    assert.strictEqual(await probe(base, 'POST', '/api/memory', { token: true, body: { scope: 'project', text: 'tok memory' } }), 200);
    assert.strictEqual(await probe(base, 'POST', '/api/context/inspect', { token: true, body: { prompt: 'hi' } }), 200);
  });
});

test('ordinary reads stay open without token (loopback trust model)', async () => {
  await withTokenServer(async (base) => {
    for (const p of ['/api/health', '/api/status', '/api/providers', '/api/settings', '/api/workspace', '/api/sessions', '/api/memory/search?q=x', '/api/instructions', '/api/mcp', '/api/skills']) {
      const status = await probe(base, 'GET', p);
      assert.strictEqual(status, 200, p + ' open');
    }
  });
});

test('single-session GET is gated (full history is sensitive)', async () => {
  await withTokenServer(async (base) => {
    const created = await (await fetch(base + '/api/sessions', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CC-Token': 'test-token-xyz' }, body: JSON.stringify({ title: 's' }) })).json();
    const id = created.session.id;
    assert.strictEqual(await probe(base, 'GET', '/api/sessions/' + id), 401);
    assert.strictEqual(await probe(base, 'GET', '/api/sessions/' + id, { token: true }), 200);
  });
});

test('git branches/worktrees report unavailable honestly when git cannot run', async () => {
  await withTokenServer(async (base) => {
    const b = await (await fetch(base + '/api/git/branches', { headers: { 'X-CC-Token': 'test-token-xyz' } })).json();
    const w = await (await fetch(base + '/api/git/worktrees', { headers: { 'X-CC-Token': 'test-token-xyz' } })).json();
    // In spawn-capable environments these return real data; in sandboxed
    // ones they must say so instead of empty arrays.
    for (const [label, body, key] of [['branches', b, 'branches'], ['worktrees', w, 'worktrees']]) {
      assert.ok(Array.isArray(body[key]), label + ' is an array');
      if (body.unavailable) assert.ok(String(body.error || '').length > 0, label + ' explains unavailability');
    }
    const st = await (await fetch(base + '/api/git/status', { headers: { 'X-CC-Token': 'test-token-xyz' } })).json();
    assert.ok(typeof st.repo === 'boolean', 'status always carries repo boolean');
  });
});

/* CSRF origin guard (no-token default mode): cross-origin POSTs rejected,
 * loopback/no-origin POSTs pass. Run against a token-less server. */
async function withPlainServer(fn) {
  const root = tmpRoot();
  fs.writeFileSync(path.join(root, 'a.txt'), 'hi');
  delete require.cache[require.resolve('../server.js')];
  const prev = process.env.CC_UI_TOKEN;
  delete process.env.CC_UI_TOKEN;
  const { createServer } = require('../server.js');
  const created = createServer({ root, port: 0 });
  await new Promise((r) => created.server.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + created.server.address().port;
  try { await fn(base); }
  finally { await new Promise((r) => created.server.close(r)); if (prev != null) process.env.CC_UI_TOKEN = prev; }
}

test('CSRF guard: cross-origin mutation rejected, loopback and origin-less pass', async () => {
  await withPlainServer(async (base) => {
    const evil = await fetch(base + '/api/sessions', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example.com' }, body: JSON.stringify({ title: 'x' }) });
    assert.strictEqual(evil.status, 403, 'cross-origin POST rejected');
    const loopback = await fetch(base + '/api/sessions', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'http://127.0.0.1:5173' }, body: JSON.stringify({ title: 'x' }) });
    assert.strictEqual(loopback.status, 200, 'loopback Origin passes');
    const noOrigin = await fetch(base + '/api/sessions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title: 'x' }) });
    assert.strictEqual(noOrigin.status, 200, 'origin-less (native client) passes');
    const evilGet = await fetch(base + '/api/health', { headers: { Origin: 'https://evil.example.com' } });
    assert.strictEqual(evilGet.status, 200, 'GETs unaffected by origin guard');
  });
});

test('SSE endpoint honors the token: 401 without it, streams with ?token= (EventSource path)', async () => {
  await withTokenServer(async (base) => {
    const noTok = await fetch(base + '/api/events');
    assert.strictEqual(noTok.status, 401, 'event stream gated like other sensitive reads');
    const wrongTok = await fetch(base + '/api/events?token=wrong');
    assert.strictEqual(wrongTok.status, 401, 'wrong token refused');
    const ok = await fetch(base + '/api/events?token=test-token-xyz');
    assert.strictEqual(ok.status, 200, 'correct ?token= opens the stream');
    const reader = ok.body.getReader();
    const first = await reader.read();
    assert.ok(first.done === false, 'stream yields frames');
    await reader.cancel();
    const hdr = await fetch(base + '/api/events', { headers: { 'X-CC-Token': 'test-token-xyz' } });
    assert.strictEqual(hdr.status, 200, 'header token also accepted');
    await hdr.body.cancel();
  });
});

test('?token= honored only for SSE; header required everywhere else (URL exposure minimized)', async () => {
  await withTokenServer(async (base) => {
    assert.strictEqual(await probe(base, 'GET', '/api/memory?token=test-token-xyz'), 401, 'query token refused on sensitive GET');
    assert.strictEqual(await probe(base, 'POST', '/api/sessions?token=test-token-xyz', { body: { title: 'q' } }), 401, 'query token refused on mutation');
    assert.strictEqual(await probe(base, 'GET', '/api/memory', { token: true }), 200, 'header still works on sensitive GET');
    assert.strictEqual(await probe(base, 'POST', '/api/sessions', { token: true, body: { title: 'h' } }), 200, 'header still works on mutation');
  });
});
