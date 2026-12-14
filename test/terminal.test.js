'use strict';
/* Terminal session contract: create/list/get/input/kill.
 * In spawn-blocked sandboxes creation must fail cleanly (400 with reason,
 * no phantom session); on a normal shell sessions are live and writable.
 * Tests accept either outcome but assert the contract holds in both. */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

function tmpRoot() { return fs.mkdtempSync(path.join(os.tmpdir(), 'ccui-term-')); }

async function withServer(fn) {
  const root = tmpRoot();
  delete require.cache[require.resolve('../server.js')];
  const { createServer } = require('../server.js');
  const created = createServer({ root, port: 0 });
  await new Promise((r) => created.server.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + created.server.address().port;
  try { await fn(base); } finally { await new Promise((r) => created.server.close(r)); }
}

async function j(base, p, opts = {}) {
  const res = await fetch(base + p, { headers: { 'Content-Type': 'application/json' }, ...opts });
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body };
}

test('GET sessions list starts empty and is well-formed', async () => {
  await withServer(async (base) => {
    const r = await j(base, '/api/terminal/sessions');
    assert.strictEqual(r.status, 200);
    assert.ok(Array.isArray(r.body.sessions));
  });
});

test('create either yields a live session or fails cleanly (400 + reason, list unchanged)', async () => {
  await withServer(async (base) => {
    const before = await j(base, '/api/terminal/sessions');
    const created = await j(base, '/api/terminal/sessions', { method: 'POST', body: JSON.stringify({}) });
    if (created.status === 200) {
      const s = created.body.session;
      assert.ok(s.id && s.alive === true, 'live session shape');
      // input round-trip (may or may not echo in piped shells)
      const inp = await j(base, '/api/terminal/sessions/' + s.id + '/input', { method: 'POST', body: JSON.stringify({ text: 'echo ccui-probe' }) });
      assert.strictEqual(inp.status, 200);
      const kill = await j(base, '/api/terminal/sessions/' + s.id + '/kill', { method: 'POST', body: '{}' });
      assert.strictEqual(kill.status, 200);
      assert.strictEqual(kill.body.ok, true);
    } else {
      assert.strictEqual(created.status, 400, 'spawn-blocked creation is a clean 400, not 500/hang');
      assert.ok(String(created.body.error || '').length > 0, 'error explains the failure');
      assert.match(String(created.body.error), /failed to start shell/, 'error names the failure mode');
      const after = await j(base, '/api/terminal/sessions');
      assert.strictEqual(after.body.sessions.length, before.body.sessions.length, 'no phantom session registered');
    }
  });
});

test('unknown session id: GET 404, input/kill are clean errors/false', async () => {
  await withServer(async (base) => {
    const got = await j(base, '/api/terminal/sessions/term-nope');
    assert.strictEqual(got.status, 404);
    const inp = await j(base, '/api/terminal/sessions/term-nope/input', { method: 'POST', body: JSON.stringify({ text: 'hi' }) });
    assert.strictEqual(inp.status, 400);
    const kill = await j(base, '/api/terminal/sessions/term-nope/kill', { method: 'POST', body: '{}' });
    assert.strictEqual(kill.status, 200);
    assert.strictEqual(kill.body.ok, false);
  });
});

test('one-shot terminal/run: honest shape in both environments, timedOut always present', async () => {
  await withServer(async (base) => {
    const r = await j(base, '/api/terminal/run', { method: 'POST', body: JSON.stringify({ command: 'echo ccui-oneshot-probe' }) });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(typeof r.body.code, 'number');
    assert.strictEqual(r.body.timedOut, false, 'fast command never reports timedOut');
    if (r.body.code === 0) {
      assert.ok(String(r.body.stdout).includes('ccui-oneshot-probe'), 'real shell echoed the probe');
    } else {
      // spawn-blocked sandbox: failure must be explained, never a fake exit 0
      assert.ok(String(r.body.stderr || '').length > 0, 'failure explains itself on stderr');
      assert.ok(!String(r.body.stdout).includes('ccui-oneshot-probe'), 'no fabricated output');
    }
    const empty = await j(base, '/api/terminal/run', { method: 'POST', body: JSON.stringify({}) });
    assert.strictEqual(empty.status, 400, 'empty command is a clean 400');
    assert.ok(String(empty.body.error || '').includes('command required'));
  });
});
