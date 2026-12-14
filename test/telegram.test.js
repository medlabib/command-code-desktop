'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

function tmpRoot() { return fs.mkdtempSync(path.join(os.tmpdir(), 'ccui-tg-')); }

test('disabled stub (no token): state reports disabled, audit is a no-op sink', async () => {
  const prevTok = process.env.TELEGRAM_BOT_TOKEN;
  const prevAlt = process.env.CC_TELEGRAM_TOKEN;
  delete process.env.TELEGRAM_BOT_TOKEN;
  delete process.env.CC_TELEGRAM_TOKEN;
  try {
    const tg = require('../server/telegram');
    const api = { getRoot: () => tmpRoot(), listRuns: () => [], startRun: async () => ({ runId: 'x' }), resolveApproval: () => false, sessions: { list: () => [] } };
    const bridge = tg.startTelegram({ api, log: () => {} });
    const st = bridge.state();
    assert.strictEqual(st.enabled, false);
    assert.strictEqual(await bridge.decideApproval('appr-1', true, '123'), false);
    assert.deepStrictEqual(bridge.readAudit(), []);
    bridge.audit('paired', { chatId: '1' }); // must not throw
    bridge.stop();
  } finally {
    if (prevTok == null) delete process.env.TELEGRAM_BOT_TOKEN; else process.env.TELEGRAM_BOT_TOKEN = prevTok;
    if (prevAlt == null) delete process.env.CC_TELEGRAM_TOKEN; else process.env.CC_TELEGRAM_TOKEN = prevAlt;
  }
});

test('audit log round-trips events and is bounded-readable', async () => {
  const prev = process.env.TELEGRAM_BOT_TOKEN;
  process.env.TELEGRAM_BOT_TOKEN = 'test-token-not-real';
  const root = tmpRoot();
  // pre-pair a chat so state() reflects reality without network
  fs.mkdirSync(path.join(root, '.cmd-ui'), { recursive: true });
  fs.writeFileSync(path.join(root, '.cmd-ui', 'telegram.json'), JSON.stringify({ paired: { '42': { at: Date.now(), name: 'Tester' } } }));
  const tg = require('../server/telegram');
  const api = {
    getRoot: () => root,
    listRuns: () => [],
    resolveApproval: () => true,
    startRun: async () => ({ runId: 'r1' }),
    getStatus: async () => ({}),
    sessions: { list: () => [] },
  };
  const bridge = tg.startTelegram({ api, log: () => {} });
  try {
    bridge.audit('paired', { chatId: '42', name: 'Tester' });
    bridge.audit('run-started', { runId: 'r1', mode: 'agent', via: '/run', chatId: '42' });
    bridge.audit('approval-decided', { id: 'appr-9', approved: true, chatId: '42' });
    const entries = bridge.readAudit(50);
    assert.strictEqual(entries.length, 3);
    assert.strictEqual(entries[0].event, 'paired');
    assert.strictEqual(entries[2].event, 'approval-decided');
    assert.strictEqual(entries[2].approved, true);
    // file is JSONL on disk under the workspace
    const raw = fs.readFileSync(path.join(root, '.cmd-ui', 'telegram-audit.jsonl'), 'utf8');
    assert.strictEqual(raw.trim().split('\n').length, 3);
  } finally {
    bridge.stop();
    if (prev == null) delete process.env.TELEGRAM_BOT_TOKEN; else process.env.TELEGRAM_BOT_TOKEN = prev;
  }
});

test('decideApproval with no pending Telegram entry still resolves via broker once', async () => {
  const prev = process.env.TELEGRAM_BOT_TOKEN;
  process.env.TELEGRAM_BOT_TOKEN = 'test-token-not-real';
  const root = tmpRoot();
  const tg = require('../server/telegram');
  let brokerCalls = 0;
  const api = {
    getRoot: () => root,
    listRuns: () => [],
    resolveApproval: () => { brokerCalls++; return true; },
    startRun: async () => ({ runId: 'r1' }),
    getStatus: async () => ({}),
    sessions: { list: () => [] },
  };
  const bridge = tg.startTelegram({ api, log: () => {} });
  try {
    const ok = await bridge.decideApproval('appr-unknown', true, '42');
    assert.strictEqual(ok, true);
    assert.strictEqual(brokerCalls, 1);
  } finally {
    bridge.stop();
    if (prev == null) delete process.env.TELEGRAM_BOT_TOKEN; else process.env.TELEGRAM_BOT_TOKEN = prev;
  }
});

test('telegram runs carry a persistent per-chat sessionId; /new rotates it', async () => {
  const prev = process.env.TELEGRAM_BOT_TOKEN;
  process.env.TELEGRAM_BOT_TOKEN = 'test-token-not-real';
  const root = tmpRoot();
  fs.mkdirSync(path.join(root, '.cmd-ui'), { recursive: true });
  fs.writeFileSync(path.join(root, '.cmd-ui', 'telegram.json'), JSON.stringify({ paired: { '42': { at: Date.now(), name: 'Tester' } } }));
  const tg = require('../server/telegram');
  const sessions = new Map();
  let seq = 0;
  const starts = [];
  const api = {
    getRoot: () => root,
    listRuns: () => [],
    resolveApproval: () => true,
    startRun: async (body) => { starts.push(body); return { runId: 'r' + starts.length }; },
    getStatus: async () => ({}),
    sessions: {
      list: () => [...sessions.values()],
      get: (id) => sessions.get(id) || null,
      newSession: (_r, opts) => { const s = { id: 's' + (++seq), title: opts.title, mode: opts.mode, messages: [], timeline: [] }; sessions.set(s.id, s); return s; },
    },
  };
  const bridge = tg.startTelegram({ api, log: () => {} });
  try {
    const msg = (text) => ({ chat: { id: 42 }, text, from: { first_name: 'Tester' } });
    await bridge._handleMessage(msg('hello from telegram'));
    await bridge._handleMessage(msg('/run second task'));
    assert.strictEqual(starts.length, 2);
    assert.ok(starts[0].sessionId, 'first run carries a sessionId');
    assert.strictEqual(starts[0].source, 'telegram');
    assert.strictEqual(starts[1].sessionId, starts[0].sessionId, 'same chat reuses its session');
    // mapping persisted in the telegram store
    const stored = JSON.parse(fs.readFileSync(path.join(root, '.cmd-ui', 'telegram.json'), 'utf8'));
    assert.strictEqual(stored.chatSessions['42'], starts[0].sessionId);
    // /new rotates
    await bridge._handleMessage(msg('/new'));
    await bridge._handleMessage(msg('third task'));
    assert.strictEqual(starts.length, 3);
    assert.notStrictEqual(starts[2].sessionId, starts[0].sessionId, '/new rotated the session');
    // different chat gets a different session
    const sid99 = bridge._chatSessionId(99, 'agent');
    assert.ok(sid99 && sid99 !== starts[2].sessionId);
  } finally {
    bridge.stop();
    if (prev == null) delete process.env.TELEGRAM_BOT_TOKEN; else process.env.TELEGRAM_BOT_TOKEN = prev;
  }
});

test('/stop cancels by runId string from enriched listRuns records (round-101 shape regression)', async () => {
  const prev = process.env.TELEGRAM_BOT_TOKEN;
  process.env.TELEGRAM_BOT_TOKEN = 'test-token-not-real';
  const root = tmpRoot();
  fs.mkdirSync(path.join(root, '.cmd-ui'), { recursive: true });
  fs.writeFileSync(path.join(root, '.cmd-ui', 'telegram.json'), JSON.stringify({ paired: { '42': { at: Date.now(), name: 'Tester' } } }));
  const tg = require('../server/telegram');
  const cancelled = [];
  const api = {
    getRoot: () => root,
    listRuns: () => [{ runId: 'run-7-abc', mode: 'agent', engine: 'api', startedAt: Date.now(), lastEventAt: Date.now(), ageMs: 1, idleMs: 1 }],
    cancelRun: (id) => { cancelled.push(id); return typeof id === 'string'; },
    resolveApproval: () => true,
    startRun: async () => ({ runId: 'r1' }),
    getStatus: async () => ({}),
    sessions: { list: () => [] },
  };
  const bridge = tg.startTelegram({ api, log: () => {} });
  try {
    await bridge._handleMessage({ chat: { id: 42 }, text: '/stop', from: { first_name: 'Tester' } });
    assert.deepStrictEqual(cancelled, ['run-7-abc'], 'cancelRun received the id string, not the record object');
    await bridge._handleMessage({ chat: { id: 42 }, text: '/status', from: { first_name: 'Tester' } }); // must not throw on record-shaped runs
  } finally {
    bridge.stop();
    if (prev == null) delete process.env.TELEGRAM_BOT_TOKEN; else process.env.TELEGRAM_BOT_TOKEN = prev;
  }
});

test('audit log stays bounded and JSONL-clean across truncation (no partial lines)', async () => {
  const prev = process.env.TELEGRAM_BOT_TOKEN;
  process.env.TELEGRAM_BOT_TOKEN = 'test-token-not-real';
  const root = tmpRoot();
  const tg = require('../server/telegram');
  const api = { getRoot: () => root, listRuns: () => [], resolveApproval: () => true, startRun: async () => ({ runId: 'r' }), getStatus: async () => ({}), sessions: { list: () => [] } };
  const bridge = tg.startTelegram({ api, log: () => {} });
  try {
    for (let i = 0; i < 6000; i++) bridge.audit('run-started', { runId: 'r' + i, mode: 'agent', via: '/run', chatId: '42', pad: 'x'.repeat(40) });
    const p = path.join(root, '.cmd-ui', 'telegram-audit.jsonl');
    const raw = fs.readFileSync(p, 'utf8');
    assert.ok(Buffer.byteLength(raw) <= 512 * 1024 + 4096, 'file bounded near 512KB, got ' + Buffer.byteLength(raw));
    const lines = raw.trim().split('\n').filter(Boolean);
    for (const l of lines) assert.doesNotThrow(() => JSON.parse(l), 'every retained line parses (no partial record)');
    const entries = bridge.readAudit(10);
    assert.strictEqual(entries.length, 10, 'readAudit returns the newest 10');
    assert.strictEqual(entries[entries.length - 1].runId, 'r5999', 'newest entry preserved');
  } finally {
    bridge.stop();
    if (prev == null) delete process.env.TELEGRAM_BOT_TOKEN; else process.env.TELEGRAM_BOT_TOKEN = prev;
  }
});

test('unpair controls forget the chat session mapping too (no orphaned chatSessions)', async () => {
  const prev = process.env.TELEGRAM_BOT_TOKEN;
  process.env.TELEGRAM_BOT_TOKEN = 'test-token-not-real';
  const root = tmpRoot();
  fs.mkdirSync(path.join(root, '.cmd-ui'), { recursive: true });
  fs.writeFileSync(path.join(root, '.cmd-ui', 'telegram.json'), JSON.stringify({
    paired: { '42': { at: Date.now(), name: 'A' }, '99': { at: Date.now(), name: 'B' } },
    chatSessions: { '42': 'sess-42', '99': 'sess-99' },
  }));
  const tg = require('../server/telegram');
  const api = { getRoot: () => root, listRuns: () => [], resolveApproval: () => true, startRun: async () => ({ runId: 'r' }), getStatus: async () => ({}), sessions: { list: () => [] } };
  const bridge = tg.startTelegram({ api, log: () => {} });
  try {
    bridge.control({ action: 'unpair', chatId: '42' });
    let stored = JSON.parse(fs.readFileSync(path.join(root, '.cmd-ui', 'telegram.json'), 'utf8'));
    assert.ok(!stored.paired['42'], 'chat 42 unpaired');
    assert.ok(!stored.chatSessions['42'], 'chat 42 session mapping forgotten');
    assert.ok(stored.paired['99'] && stored.chatSessions['99'], 'other chats untouched');
    bridge.control({ action: 'unpair-all' });
    stored = JSON.parse(fs.readFileSync(path.join(root, '.cmd-ui', 'telegram.json'), 'utf8'));
    assert.deepStrictEqual(stored.paired, {}, 'unpair-all clears pairings');
    assert.deepStrictEqual(stored.chatSessions, {}, 'unpair-all clears session mappings');
  } finally {
    bridge.stop();
    if (prev == null) delete process.env.TELEGRAM_BOT_TOKEN; else process.env.TELEGRAM_BOT_TOKEN = prev;
  }
});

test('unpair paths clear runtime chat state; poll honors retry_after', () => {
  const tg = fs.readFileSync(path.join(__dirname, '..', 'server', 'telegram.js'), 'utf8');
  assert.match(tg, /chatMode\.delete\(chatId\); chatRun\.delete\(chatId\)/, '/unpair command clears runtime maps');
  assert.match(tg, /chatMode\.clear\(\); chatRun\.clear\(\)/, 'unpair-all clears runtime maps');
  assert.match(tg, /chatMode\.delete\(Number\(body\.chatId\)\)/, 'unpair control clears runtime maps');
  assert.match(tg, /retry_after/, 'poll backoff honors Telegram retry_after');
  assert.match(tg, /Math\.min\(retryAfter \* 1000, 120000\)/, 'retry_after capped at 120s');
});

test('bridge pending approvals: timer cleared on decide, drained on stop (no lingering races)', () => {
  const tg = fs.readFileSync(path.join(__dirname, '..', 'server', 'telegram.js'), 'utf8');
  assert.match(tg, /if \(p\.timer\) clearTimeout\(p\.timer\)/, 'decide clears the expiry timer');
  assert.match(tg, /pendingTgApprovals\.clear\(\)/, 'stop drains pending entries');
  assert.match(tg, /p\.resolve\(undefined\)/, 'drain resolves as fallthrough (desktop decision stands)');
  assert.match(tg, /timer\.unref\(\)/, 'bridge expiry timer unrefd');
});

test('run-aborted clears its run buffer (no immortal entries); trunc never splits surrogates', () => {
  const tg = fs.readFileSync(path.join(__dirname, '..', 'server', 'telegram.js'), 'utf8');
  const ab = tg.slice(tg.indexOf("case 'run-aborted'"), tg.indexOf("case 'run-aborted'") + 420);
  assert.match(ab, /runBuffers\.delete\(e\.runId\)/, 'aborted run buffer deleted');
  assert.match(ab, /Run stopped/, 'paired chats notified of the abort');
  assert.match(tg, /0xd800/, 'trunc backs off a split surrogate pair');
  assert.match(tg, /slice\(0, 4000\)/, 'outbound text capped under Telegram 4096 limit');
});

test('every run-terminal event type deletes its bridge buffer (no immortal runBuffers)', () => {
  const tg = fs.readFileSync(path.join(__dirname, '..', 'server', 'telegram.js'), 'utf8');
  const seg = tg.slice(tg.indexOf('function handleServerEvent'), tg.indexOf('function handleServerEvent') + 3200);
  for (const t of ['run-done', 'run-error', 'run-aborted']) {
    const i = seg.indexOf("case '" + t + "'");
    assert.ok(i >= 0, t + ' case present');
    assert.match(seg.slice(i, i + 400), /runBuffers\.delete\(e\.runId\)/, t + ' deletes its buffer');
  }
  assert.match(seg, /case 'run-start': \{\s*runBuffers\.set\(e\.runId/, 'buffer created at run-start');
  assert.match(seg, /case 'token': \{[\s\S]{0,200}slice\(-20000\)/, 'accumulated text tail-capped at 20K');
});
