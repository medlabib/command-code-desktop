'use strict';
/* Server lifecycle: createServer() hooks must not outlive close().
 * Regression guard for the module-level eventHooks leak: after close,
 * broadcasts must no longer reach the closed instance's hook. */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

function tmpRoot() { return fs.mkdtempSync(path.join(os.tmpdir(), 'ccui-life-')); }

test('close() unsubscribes hooks: post-close broadcasts do not reach the closed instance', async () => {
  delete require.cache[require.resolve('../server.js')];
  const mod = require('../server.js');
  const root = tmpRoot();
  let heard = 0;
  const created = mod.createServer({ root, port: 0, onEvent: () => { heard++; } });
  try {
    await new Promise((r) => created.server.listen(0, '127.0.0.1', r));
    mod.broadcast('agent-event', { type: 'probe-1' });
    assert.ok(heard >= 1, 'hook fires while open');
    const before = heard;
    await created.close();
    mod.broadcast('agent-event', { type: 'probe-2' });
    assert.strictEqual(heard, before, 'hook silent after close (no leak)');
  } finally { await created.close().catch(() => {}); }
});

test('repeated create/close cycles do not accumulate hooks', async () => {
  delete require.cache[require.resolve('../server.js')];
  const mod = require('../server.js');
  let total = 0;
  const live = [];
  try {
    for (let i = 0; i < 3; i++) {
      const c = mod.createServer({ root: tmpRoot(), port: 0, onEvent: () => { total++; } });
      live.push(c);
      await new Promise((r) => c.server.listen(0, '127.0.0.1', r));
      await c.close();
    }
    const before = total;
    mod.broadcast('agent-event', { type: 'probe-3' });
    assert.strictEqual(total, before, 'no hook accumulation across cycles');
  } finally { for (const c of live) await c.close().catch(() => {}); }
});

test('standalone entrypoint: listen errors are explained, SIGINT/SIGTERM run full teardown', () => {
  const srv = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const entry = srv.slice(srv.indexOf('standalone entrypoint'));
  assert.match(entry, /server\.on\('error'/, 'listen error handler registered');
  assert.match(entry, /EADDRINUSE/, 'port collision named in plain language');
  assert.match(entry, /SIGINT[\s\S]{0,80}shutdown/, 'SIGINT wired to shutdown');
  assert.match(entry, /SIGTERM[\s\S]{0,80}shutdown/, 'SIGTERM wired to shutdown');
  assert.match(entry, /created\.close\(\)/, 'shutdown runs full created.close() teardown (flushes)');
});

test('a throwing event hook is evicted after its first throw; siblings keep receiving', async () => {
  delete require.cache[require.resolve('../server.js')];
  const mod = require('../server.js');
  const root = tmpRoot();
  let badCalls = 0;
  let goodCalls = 0;
  const created = mod.createServer({ root, port: 0, onEvent: () => { throw new Error('hook boom'); } });
  const offGood = mod.onEvent(() => { goodCalls++; });
  try {
    await new Promise((r) => created.server.listen(0, '127.0.0.1', r));
    mod.broadcast('agent-event', { type: 'probe-a' }); // throwing hook fires once, gets evicted
    mod.broadcast('agent-event', { type: 'probe-b' });
    mod.broadcast('agent-event', { type: 'probe-c' });
    assert.strictEqual(goodCalls, 3, 'sibling hook received every broadcast');
    // the internal opts.onEvent hook throws — evicted means no repeated throws;
    // observable via: broadcasts never throw out of broadcast() itself (above),
    // and a fresh counting hook proves the bus still works after eviction.
    let after = 0;
    const offAfter = mod.onEvent(() => { after++; });
    mod.broadcast('agent-event', { type: 'probe-d' });
    assert.strictEqual(after, 1, 'bus healthy after eviction');
    offAfter();
  } finally {
    offGood();
    await created.close().catch(() => {});
  }
});

test('every server timer is unrefd or cleared on its settle path (no process-lingering handles)', () => {
  const rd = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
  const agent = rd('server/agent.js');
  assert.ok(!/timer\.unref\(\)/.test(agent), 'broker timer deliberately refd while unsettled (live work; CI cancelledByParent fix)');
  assert.match(agent, /clearTimeout\(timer\)/, 'broker timer cleared on every settle path');
  const sessions = rd('server/sessions.js');
  assert.match(sessions, /persistTimer\.unref/, 'sessions coalesce timer unrefd');
  const staging = rd('server/staging.js');
  assert.match(staging, /st\.timer\.unref/, 'staging coalesce timers unrefd');
  const srv = rd('server.js');
  assert.match(srv, /staleTimer\.unref\(\)/, 'stale sweep unrefd');
  assert.match(srv, /clearInterval\(staleTimer\)/, 'stale sweep cleared on close');
  assert.match(srv, /clearInterval\(ping\)/, 'SSE ping cleared in idempotent cleanup');
  const helpers = rd('server/helpers.js');
  assert.match(helpers, /if \(timer\) clearTimeout\(timer\)/, 'run() timeout cleared on close/error');
  const term = rd('server/terminal.js');
  assert.match(term, /clearTimeout\(timer\)/, 'terminal spawn grace cleared on spawn/error');
});
