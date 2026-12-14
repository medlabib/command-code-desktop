'use strict';
const test = require('node:test');
const assert = require('node:assert');
const providers = require('../server/providers');

test('ccRoute picks /messages only when it is the sole endpoint', () => {
  assert.strictEqual(providers.ccRoute({ endpoints: ['/messages'] }), 'messages');
  assert.strictEqual(providers.ccRoute({ endpoints: ['/chat/completions', '/responses'] }), 'chat');
  assert.strictEqual(providers.ccRoute({ endpoints: null }), 'chat');
  assert.strictEqual(providers.ccRoute(null), 'chat');
});

test('adapterForModel routes claude to native only when key present', () => {
  const prev = process.env.ANTHROPIC_API_KEY;
  delete process.env.ANTHROPIC_API_KEY;
  try {
    const a = providers.adapterForModel('claude-sonnet-5', { provider: 'commandcode', endpoints: ['/messages'] });
    assert.strictEqual(a.id, 'commandcode');
  } finally { if (prev != null) process.env.ANTHROPIC_API_KEY = prev; }
});

test('normalizeError classifies common failures', () => {
  assert.strictEqual(providers.normalizeError(new Error('HTTP 401 Unauthorized')).code, 'auth');
  assert.strictEqual(providers.normalizeError(Object.assign(new Error('x'), { status: 429 })).code, 'rate');
  assert.strictEqual(providers.normalizeError(new Error('aborted')).code, 'aborted');
  assert.strictEqual(providers.normalizeError(new Error('connect ETIMEDOUT 1.2.3.4:443')).code, 'network');
});

test('providerCatalog exposes data destinations, never keys', () => {
  const cat = providers.providerCatalog();
  assert.ok(cat.some((p) => p.id === 'commandcode'));
  for (const p of cat) {
    assert.ok(p.dataDestination, p.id + ' declares a data destination');
    assert.ok(!JSON.stringify(p).match(/\bsk-[A-Za-z0-9]{8,}\b/), 'no key material in catalog');
  }
});

/* ---------- SSE parser (provider stream parsing) ---------- */

test('SSE parser: parses data lines, skips heartbeats and [DONE]', () => {
  const out = providers.parseSseText(': ping\ndata: {"a":1}\n\ndata: [DONE]\ndata: {"b":2}\n');
  assert.deepStrictEqual(out, [{ a: 1 }, { b: 2 }]);
});

test('SSE parser: handles chunk boundaries mid-line and mid-JSON', () => {
  const p = providers.createSseParser();
  const o1 = p.feed('data: {"hel');
  const o2 = p.feed('lo":"wor');
  const o3 = p.feed('ld"}\ndata: {"x"');
  const o4 = p.feed(':9}\n');
  assert.deepStrictEqual(o1, []);
  assert.deepStrictEqual(o2, []);
  assert.deepStrictEqual(o3, [{ hello: 'world' }]);
  assert.deepStrictEqual(o4, [{ x: 9 }]);
  assert.deepStrictEqual(p.flush(), []);
});

test('SSE parser: flush drains a trailing partial line (no final newline)', () => {
  const p = providers.createSseParser();
  assert.deepStrictEqual(p.feed('data: {"last":true}'), []);
  assert.deepStrictEqual(p.flush(), [{ last: true }]);
  // second flush is empty
  assert.deepStrictEqual(p.flush(), []);
});

test('SSE parser: malformed JSON lines are skipped, valid ones still parse', () => {
  const out = providers.parseSseText('data: {not json}\ndata: {"ok":1}\ndata: \n');
  assert.deepStrictEqual(out, [{ ok: 1 }]);
});

test('SSE parser: OpenAI-style token deltas accumulate correctly', () => {
  const frames = [
    { choices: [{ delta: { content: 'Hel' } }] },
    { choices: [{ delta: { content: 'lo' } }] },
    { choices: [{ delta: {}, finish_reason: 'stop' }], usage: { total_tokens: 5 } },
  ];
  const text = frames.map((f) => 'data: ' + JSON.stringify(f) + '\n').join('') + 'data: [DONE]\n';
  const parsed = providers.parseSseText(text);
  assert.strictEqual(parsed.length, 3);
  const joined = parsed.map((f) => (f.choices && f.choices[0].delta.content) || '').join('');
  assert.strictEqual(joined, 'Hello');
  assert.strictEqual(parsed[2].usage.total_tokens, 5);
});

/* ---------- Responses route helpers ---------- */

test('ccRoute honors preferEndpoint=responses only when advertised', () => {
  assert.strictEqual(providers.ccRoute({ endpoints: ['/responses'], preferEndpoint: 'responses' }), 'responses');
  assert.strictEqual(providers.ccRoute({ endpoints: ['/chat/completions'], preferEndpoint: 'responses' }), 'chat');
  assert.strictEqual(providers.ccRoute({ endpoints: ['/responses'] }), 'chat'); // default stays chat unless opted in
  assert.strictEqual(providers.ccRoute({ endpoints: ['/messages'], preferEndpoint: 'responses' }), 'messages'); // messages-only wins
});

test('toResponsesInput maps tool calls and outputs to Responses items', () => {
  const input = providers.toResponsesInput([
    { role: 'system', content: 'ignored (goes to instructions)' },
    { role: 'user', content: 'read it' },
    { role: 'assistant', content: '', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.txt"}' } }] },
    { role: 'tool', tool_call_id: 'call_1', content: 'file body' },
  ]);
  assert.strictEqual(input.length, 3);
  assert.strictEqual(input[0].role, 'user');
  assert.deepStrictEqual(input[1], { type: 'function_call', call_id: 'call_1', name: 'read_file', arguments: '{"path":"a.txt"}' });
  assert.deepStrictEqual(input[2], { type: 'function_call_output', call_id: 'call_1', output: 'file body' });
});

test('normalizeResponsesUsage maps token fields', () => {
  assert.deepStrictEqual(
    providers.normalizeResponsesUsage({ input_tokens: 10, output_tokens: 5, total_tokens: 15 }),
    { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  );
  assert.strictEqual(providers.normalizeResponsesUsage(null), null);
});

test('errorMessageFromBody extracts Anthropic/OpenAI envelopes, passes plain text through', () => {
  assert.strictEqual(providers.errorMessageFromBody('{"error":{"message":"MODEL_NOT_IN_PLAN: x"}}'), 'MODEL_NOT_IN_PLAN: x');
  assert.strictEqual(providers.errorMessageFromBody('{"detail":"nope"}'), 'nope');
  assert.strictEqual(providers.errorMessageFromBody('plain failure'), 'plain failure');
});

test('mid-stream error frames throw in every consumer (never a silent empty success)', () => {
  const pv = require('fs').readFileSync(require('path').join(__dirname, '..', 'server', 'providers.js'), 'utf8');
  const checks = (pv.match(/if \(streamError\) throw new Error\(streamError\)/g) || []).length;
  assert.ok(checks >= 4, 'post-stream error throw in messages/chat/anthropic/google consumers: ' + checks);
  assert.match(pv, /promptFeedback\.blockReason/, 'Gemini safety-block surfaced as an error');
  assert.match(pv, /t === 'error' \|\| json\.error/, 'Anthropic error frames captured');
  assert.match(pv, /json\.error\) \{ streamError =/, 'chat error frames captured');
});
