'use strict';
/* Provider adapters with capability reporting + endpoint routing.
 *
 * Interface (normalized):
 *   listModels() -> [{id, owned_by, endpoints, provider}]
 *   capabilities(modelMeta) -> {streaming:true, tools:boolean, endpoint:'chat'|'responses'|'messages', contextTokens?}
 *   stream({model, modelMeta, messages, tools, system, temperature, maxTokens, signal, onDelta, onToolDelta})
 *     -> {content, toolCalls:[{id,type,function:{name,arguments}}], usage, finishReason}
 *
 * Adapters:
 *  - commandcode: Command Code Provider API. Routes by supported_endpoints:
 *    /messages (Anthropic shape) when that's the only endpoint, else
 *    /chat/completions (OpenAI shape, current default), /responses available.
 *  - claude-native / google-native: BYOK via env keys (ANTHROPIC_API_KEY /
 *    GEMINI_API_KEY or GOOGLE_API_KEY). Explicitly labelled in Settings with
 *    their data-sharing destination. Disabled unless the env key is present.
 *
 * Errors are normalized: {code:'auth'|'rate'|'network'|'server'|'capability'|'aborted', message, status?}
 */

const fs = require('fs');
const path = require('path');
const https = require('https');

// ---------- shared HTTP/SSE plumbing ----------
/* Pure SSE line parser (testable without network): feed() returns parsed
 * JSON payloads from complete `data:` lines; flush() drains a trailing
 * partial line at stream end. Handles chunk boundaries anywhere, ignores
 * comments/heartbeats/non-data lines, skips [DONE] and malformed JSON. */
function createSseParser() {
  let buffer = '';
  function parseLine(line) {
    const t = line.trim();
    if (!t.startsWith('data:')) return null;
    const payload = t.slice(5).trim();
    if (payload === '[DONE]' || payload === '') return null;
    try { return JSON.parse(payload); } catch (_) { return null; }
  }
  return {
    feed(chunk) {
      buffer += chunk;
      const out = [];
      let idx;
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 1);
        const json = parseLine(line);
        if (json) out.push(json);
      }
      return out;
    },
    flush() {
      if (!buffer.trim()) { buffer = ''; return []; }
      const json = parseLine(buffer);
      buffer = '';
      return json ? [json] : [];
    },
  };
}
function parseSseText(text) {
  const p = createSseParser();
  return [...p.feed(String(text || '')), ...p.flush()];
}

/* Extract a human message from provider error envelopes:
 * Anthropic: {error:{message}} · OpenAI: {error:{message}} / {detail} · plain text passthrough. */
function errorMessageFromBody(text) {
  const raw = String(text || '').slice(0, 400);
  try {
    const j = JSON.parse(raw);
    const m = (j.error && j.error.message) || j.message || j.detail || null;
    if (m) return String(m);
  } catch (_) {}
  return raw;
}

function requestJson(base, urlPath, { method = 'POST', body, headers = {}, timeoutMs = 120000, signal } = {}) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const req = https.request(base + urlPath, {
      method,
      headers: { 'Content-Type': 'application/json', ...(data ? { 'Content-Length': Buffer.byteLength(data) } : {}), ...headers },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.setTimeout(timeoutMs, () => { try { req.destroy(new Error('request timeout')); } catch (_) {} });
    // Caller-supplied cancellation: model-metadata lookups are bounded so a
    // blackholed endpoint cannot stall a run or hold a socket open for two
    // minutes (measured: startRun -> modelMetaFor -> listAllModels hung
    // ~600 s in an offline sandbox, keeping the event loop alive).
    if (signal) {
      if (signal.aborted) { try { req.destroy(new Error('aborted')); } catch (_) {} }
      else signal.addEventListener('abort', () => { try { req.destroy(new Error('aborted')); } catch (_) {} }, { once: true });
    }
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

function streamSse(base, urlPath, body, { headers = {}, signal, onEvent } = {}) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = https.request(base + urlPath, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: headers.Authorization || '', ...(headers['x-api-key'] ? { 'x-api-key': headers['x-api-key'] } : {}), ...(headers['anthropic-version'] ? { 'anthropic-version': headers['anthropic-version'] } : {}), 'Content-Length': Buffer.byteLength(data), Accept: 'text/event-stream' },
    }, (res) => {
      if (res.statusCode !== 200) {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => reject(Object.assign(new Error('HTTP ' + res.statusCode + ': ' + errorMessageFromBody(Buffer.concat(chunks).toString('utf8'))), { status: res.statusCode })));
        return;
      }
      const parser = createSseParser();
      const events = [];
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        for (const json of parser.feed(chunk)) {
          events.push(json);
          if (onEvent) try { onEvent(json); } catch (_) {}
        }
      });
      res.on('end', () => {
        for (const json of parser.flush()) {
          events.push(json);
          if (onEvent) try { onEvent(json); } catch (_) {}
        }
        resolve({ events });
      });
      res.on('error', reject);
    });
    req.on('error', reject);
    if (signal) {
      const onAbort = () => { try { req.destroy(Object.assign(new Error('aborted'), { code: 'aborted' })); } catch (_) {} };
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
    req.write(data);
    req.end();
  });
}

/* System-One decision scoring (typesafe/jev via /systemone): advisory
 * probabilities only — never an auto-decision. Opt-in via env
 * CC_RISK_SCORING=1 or per-call {scoring:true}. Returns normalized
 * {risk, recommended, severity, severityLabel, confidence} or null. */
async function scoreApprovalRisk(state) {
  const key = ccApiKey();
  if (!key) return null;
  const body = {
    model: 'typesafe/jev',
    state: String(state || '').slice(0, 20000),
    questions: {
      is_risky: { type: 'noul', instructions: 'Is this action risky, destructive, or hard to reverse?', criteria: { true: 'risky or hard to reverse', false: 'safe and easily reversible' } },
      action: { type: 'choice', instructions: 'Best action for a human reviewer?', criteria: { approve: 'safe to apply now', stage: 'stage for careful review first', reject: 'block this action' } },
      severity: { type: 'score', instructions: 'How severe is the impact if this is wrong?', criteria: ['None', 'Low', 'Medium', 'High', 'Critical'] },
    },
  };
  try {
    const r = await requestJson(CC_BASE, '/systemone', { method: 'POST', body, headers: { Authorization: 'Bearer ' + key } });
    if (r.status !== 200) return null;
    const j = JSON.parse(r.text);
    const a = j.answers || {};
    const sevScore = a.severity && typeof a.severity.score === 'number' ? a.severity.score : null;
    const labels = ['None', 'Low', 'Medium', 'High', 'Critical'];
    return {
      risk: a.is_risky && typeof a.is_risky.noul === 'number' ? a.is_risky.noul : null,
      recommended: a.action && a.action.choice ? a.action.choice : null,
      actionProbabilities: a.action && a.action.probabilities ? a.action.probabilities : null,
      severity: sevScore,
      severityLabel: sevScore != null ? labels[Math.round(sevScore)] || String(sevScore) : null,
      confidence: a.action && typeof a.action.confidence === 'number' ? a.action.confidence : null,
      usage: j.usage || null,
      model: j.model || 'typesafe/jev',
      advisoryOnly: true,
    };
  } catch (_) { return null; }
}
function normalizeError(e) {
  const msg = String(e && e.message || e);
  const status = e && e.status;
  let code = 'server';
  if (/aborted/i.test(msg)) code = 'aborted';
  else if (status === 401 || status === 403 || /api key|unauthorized|authentication/i.test(msg)) code = 'auth';
  else if (status === 429 || /rate limit/i.test(msg)) code = 'rate';
  else if (status == null && /ECONN|ENOTFOUND|ETIMEDOUT|timeout|socket|network/i.test(msg)) code = 'network';
  return { code, message: msg, status: status || null };
}

// ---------- Command Code Provider API (existing, endpoint-routed) ----------
const CC_BASE = 'https://api.commandcode.ai/provider/v1';
function ccApiKey() {
  if (process.env.COMMAND_CODE_API_KEY) return process.env.COMMAND_CODE_API_KEY;
  if (process.env.CMD_API_KEY) return process.env.CMD_API_KEY;
  try {
    const p = path.join(process.env.USERPROFILE || process.env.HOME || '', '.commandcode', 'auth.json');
    const raw = require('./helpers').readTextCapped(p, 256 * 1024);
    if (!raw) return null;
    const j = JSON.parse(raw);
    if (j && j.apiKey) return j.apiKey;
  } catch (_) {}
  return null;
}

function ccEndpointsFor(meta) {
  const eps = (meta && meta.endpoints) || [];
  return eps.map(String); // e.g. ["/messages"], ["/chat/completions","/responses"]
}
function ccRoute(meta) {
  const eps = ccEndpointsFor(meta);
  if (eps.length === 1 && eps[0].includes('/messages')) return 'messages';
  // Opt-in Responses route (verified live 2026-12-12): meta.preferEndpoint
  // or env CC_PREFER_RESPONSES=1, only when the model advertises /responses.
  const wantResponses = (meta && meta.preferEndpoint === 'responses') || process.env.CC_PREFER_RESPONSES === '1';
  if (wantResponses && eps.some((e) => e.includes('/responses'))) return 'responses';
  return 'chat';
}
/* Chat-shaped messages -> Responses `input` items. */
function toResponsesInput(messages) {
  const out = [];
  for (const m of messages) {
    if (m.role === 'system') continue; // goes to `instructions`
    if (m.role === 'user') out.push({ role: 'user', content: typeof m.content === 'string' ? m.content : JSON.stringify(m.content) });
    else if (m.role === 'assistant') {
      if (m.content) out.push({ role: 'assistant', content: String(m.content) });
      for (const tc of (m.tool_calls || [])) {
        out.push({ type: 'function_call', call_id: tc.id, name: tc.function.name, arguments: tc.function.arguments || '{}' });
      }
    } else if (m.role === 'tool') {
      out.push({ type: 'function_call_output', call_id: m.tool_call_id, output: String(m.content || '') });
    }
  }
  return out;
}
function toResponsesTools(tools) {
  return (tools || []).map((t) => ({ type: 'function', name: t.function.name, description: t.function.description, parameters: t.function.parameters }));
}
function normalizeResponsesUsage(u) {
  if (!u) return null;
  return {
    prompt_tokens: u.input_tokens || 0,
    completion_tokens: u.output_tokens || 0,
    total_tokens: u.total_tokens || ((u.input_tokens || 0) + (u.output_tokens || 0)),
  };
}
function toAnthropicMessages(messages) {
  const out = [];
  for (const m of messages) {
    if (m.role === 'system') continue; // system passed separately
    if (m.role === 'user') out.push({ role: 'user', content: typeof m.content === 'string' ? m.content : JSON.stringify(m.content) });
    else if (m.role === 'assistant') {
      const blocks = [];
      if (m.content) blocks.push({ type: 'text', text: String(m.content) });
      for (const tc of (m.tool_calls || [])) {
        blocks.push({ type: 'tool_use', id: tc.id, name: tc.function.name, input: safeJson(tc.function.arguments) });
      }
      out.push({ role: 'assistant', content: blocks.length ? blocks : '' });
    } else if (m.role === 'tool') {
      out.push({ role: 'user', content: [{ type: 'tool_result', tool_use_id: m.tool_call_id, content: String(m.content || '') }] });
    }
  }
  return out;
}
function toAnthropicTools(tools) {
  return (tools || []).map((t) => ({ name: t.function.name, description: t.function.description, input_schema: t.function.parameters }));
}
function safeJson(s) { try { return JSON.parse(s || '{}'); } catch (_) { return {}; } }

const commandcodeAdapter = {
  id: 'commandcode',
  label: 'Command Code Provider API',
  dataDestination: 'api.commandcode.ai (Command Code)',
  async listModels(opts = {}) {
    const key = ccApiKey();
    const r = await requestJson(CC_BASE, '/models', { method: 'GET', headers: key ? { Authorization: 'Bearer ' + key } : {}, timeoutMs: Number(opts.timeoutMs) || 8000, signal: opts.signal });
    if (r.status !== 200) throw new Error('models HTTP ' + r.status + ': ' + r.text.slice(0, 200));
    const j = JSON.parse(r.text);
    return (j.data || j.models || []).map((m) => ({
      id: m.id,
      provider: 'commandcode',
      owned_by: m.owned_by || m.owner || '',
      endpoints: m.supported_endpoints || m.endpoints || null,
    }));
  },
  capabilities(meta) {
    const route = ccRoute(meta);
    return { streaming: true, tools: true, endpoint: route, endpoints: ccEndpointsFor(meta) };
  },
  async stream({ model, modelMeta, messages, tools, system, temperature, maxTokens, signal, onDelta, onToolDelta }) {
    const key = ccApiKey();
    if (!key) throw Object.assign(new Error('No Command Code API key. Run `command-code login` or set COMMAND_CODE_API_KEY.'), { code: 'auth' });
    const route = ccRoute(modelMeta);
    let content = '', usage = null, finishReason = null;
    const toolCalls = [];
    try {
      if (route === 'messages') {
        const body = {
          model,
          max_tokens: maxTokens || 8192,
          ...(system ? { system } : {}),
          messages: toAnthropicMessages(messages),
          stream: true,
        };
        if (tools && tools.length) body.tools = toAnthropicTools(tools);
        if (temperature != null) body.temperature = temperature;
        const byIndex = new Map();
        let streamError = null;
        const { events } = await streamSse(CC_BASE, '/messages', body, {
          headers: { Authorization: 'Bearer ' + key, 'anthropic-version': '2023-06-01' },
          signal,
          onEvent: (json) => {
            const t = json.type || '';
            if (t === 'error' || json.error) { streamError = (json.error && json.error.message) || 'messages stream error'; return; }
            if (t === 'content_block_start' && json.content_block && json.content_block.type === 'tool_use') {
              const i = json.index != null ? json.index : byIndex.size;
              byIndex.set(i, { id: json.content_block.id || '', type: 'function', function: { name: json.content_block.name || '', arguments: '' } });
            } else if (t === 'content_block_delta' && json.delta) {
              if (json.delta.type === 'text_delta' && json.delta.text) { content += json.delta.text; if (onDelta) onDelta(json.delta.text); }
              if (json.delta.type === 'input_json_delta' && json.delta.partial_json) {
                const i = json.index != null ? json.index : 0;
                const acc = byIndex.get(i);
                if (acc) { acc.function.arguments += json.delta.partial_json; if (onToolDelta) onToolDelta(acc); }
              }
            } else if (t === 'message_delta') {
              if (json.delta && json.delta.stop_reason) finishReason = json.delta.stop_reason;
              if (json.usage) usage = { prompt_tokens: json.usage.input_tokens || 0, completion_tokens: json.usage.output_tokens || 0, total_tokens: (json.usage.input_tokens || 0) + (json.usage.output_tokens || 0) };
            } else if (t === 'message_start' && json.message && json.message.usage) {
              usage = { prompt_tokens: json.message.usage.input_tokens || 0, completion_tokens: json.message.usage.output_tokens || 0, total_tokens: (json.message.usage.input_tokens || 0) + (json.message.usage.output_tokens || 0) };
            }
          },
        });
        for (const tc of byIndex.values()) if (tc.function.name) toolCalls.push(tc);
        if (streamError) throw new Error(streamError);
        if (!events.length && !content) throw new Error('empty /messages stream');
        return { content, toolCalls, usage, finishReason };
      }
      if (route === 'responses') {
        const body = {
          model,
          ...(system ? { instructions: system } : {}),
          input: toResponsesInput(messages),
          stream: true,
        };
        if (tools && tools.length) body.tools = toResponsesTools(tools);
        if (temperature != null) body.temperature = temperature;
        if (maxTokens) body.max_output_tokens = maxTokens;
        const byItemId = new Map();
        await streamSse(CC_BASE, '/responses', body, {
          headers: { Authorization: 'Bearer ' + key }, signal,
          onEvent: (json) => {
            const t = json.type || '';
            if (t === 'response.output_text.delta' && json.delta) { content += json.delta; if (onDelta) onDelta(json.delta); }
            else if (t === 'response.output_item.added' && json.item && json.item.type === 'function_call') {
              byItemId.set(json.item.id || json.item.call_id, { id: json.item.call_id || json.item.id || '', type: 'function', function: { name: json.item.name || '', arguments: json.item.arguments || '' } });
            } else if (t === 'response.function_call_arguments.delta' && json.delta) {
              const acc = byItemId.get(json.item_id);
              if (acc) { acc.function.arguments += json.delta; if (onToolDelta) onToolDelta(acc); }
            } else if (t === 'response.function_call_arguments.done' && json.arguments != null) {
              const acc = byItemId.get(json.item_id);
              if (acc && json.arguments) acc.function.arguments = String(json.arguments);
            } else if (t === 'response.completed') {
              const resp = json.response || {};
              usage = normalizeResponsesUsage(resp.usage) || usage;
              finishReason = resp.status || 'completed';
              // Fill any tool calls the deltas missed from the final output array.
              for (const item of resp.output || []) {
                if (item.type === 'function_call') {
                  const exists = [...byItemId.values()].some((tc) => tc.id === item.call_id);
                  if (!exists) byItemId.set(item.id, { id: item.call_id || item.id || '', type: 'function', function: { name: item.name || '', arguments: item.arguments || '{}' } });
                }
              }
            } else if (t === 'response.failed' || t === 'error') {
              const msg = (json.error && json.error.message) || (json.response && json.response.error && json.response.error.message) || 'responses stream failed';
              throw Object.assign(new Error(msg), { code: 'server' });
            }
          },
        });
        for (const tc of byItemId.values()) if (tc.function.name) toolCalls.push(tc);
        return { content, toolCalls, usage, finishReason };
      }
      // default: OpenAI chat completions (existing behavior)
      const msgs = [];
      if (system) msgs.push({ role: 'system', content: system });
      for (const m of messages) msgs.push(m);
      const body = { model, messages: msgs, stream: true, stream_options: { include_usage: true } };
      if (tools && tools.length) body.tools = tools;
      if (temperature != null) body.temperature = temperature;
      if (maxTokens) body.max_tokens = maxTokens;
      const toolAcc = new Map();
      let streamError = null;
      await streamSse(CC_BASE, '/chat/completions', body, {
        headers: { Authorization: 'Bearer ' + key }, signal,
        onEvent: (json) => {
          if (json.error) { streamError = (json.error && json.error.message) || 'chat stream error'; return; }
          if (json.usage) usage = json.usage;
          const choice = json.choices && json.choices[0];
          if (!choice) return;
          if (choice.finish_reason) finishReason = choice.finish_reason;
          const delta = choice.delta || {};
          if (delta.content) { content += delta.content; if (onDelta) onDelta(delta.content); }
          if (delta.tool_calls) {
            for (const tc of delta.tool_calls) {
              const i = tc.index != null ? tc.index : toolAcc.size;
              if (!toolAcc.has(i)) toolAcc.set(i, { id: tc.id || '', type: tc.type || 'function', function: { name: '', arguments: '' } });
              const acc = toolAcc.get(i);
              if (tc.id) acc.id = tc.id;
              if (tc.function) {
                if (tc.function.name) acc.function.name += tc.function.name;
                if (tc.function.arguments) acc.function.arguments += tc.function.arguments;
              }
              if (onToolDelta) onToolDelta(acc);
            }
          }
        },
      });
      for (const tc of toolAcc.values()) if (tc.function.name) toolCalls.push(tc);
      if (streamError) throw new Error(streamError);
      return { content, toolCalls, usage, finishReason };
    } catch (e) {
      const n = normalizeError(e);
      throw Object.assign(new Error(n.message), n);
    }
  },
};

// ---------- Native BYOK adapters (env-key only, explicitly labelled) ----------
const anthropicAdapter = {
  id: 'anthropic-native',
  label: 'Anthropic (native, BYOK)',
  dataDestination: 'api.anthropic.com (direct — your own key, your own billing)',
  available: () => !!process.env.ANTHROPIC_API_KEY,
  async listModels() {
    if (!this.available()) return [];
    const ids = ['claude-sonnet-5', 'claude-opus-4-8', 'claude-haiku-4-5'];
    return ids.map((id) => ({ id, provider: 'anthropic-native', owned_by: 'Anthropic', endpoints: ['/messages'] }));
  },
  capabilities() { return { streaming: true, tools: true, endpoint: 'messages', endpoints: ['/messages'] }; },
  async stream({ model, messages, tools, system, temperature, maxTokens, signal, onDelta, onToolDelta }) {
    const key = process.env.ANTHROPIC_API_KEY;
    if (!key) throw Object.assign(new Error('ANTHROPIC_API_KEY not set'), { code: 'auth' });
    const body = { model, max_tokens: maxTokens || 8192, ...(system ? { system } : {}), messages: toAnthropicMessages(messages), stream: true };
    if (tools && tools.length) body.tools = toAnthropicTools(tools);
    if (temperature != null) body.temperature = temperature;
    let content = '', usage = null, finishReason = null;
    let streamError = null;
    const byIndex = new Map();
    try {
      await streamSse('https://api.anthropic.com/v1', '/messages', body, {
        headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01' }, signal,
        onEvent: (json) => {
          const t = json.type || '';
          if (t === 'error' || json.error) { streamError = (json.error && json.error.message) || 'messages stream error'; return; }
          if (t === 'content_block_start' && json.content_block && json.content_block.type === 'tool_use') byIndex.set(json.index, { id: json.content_block.id || '', type: 'function', function: { name: json.content_block.name || '', arguments: '' } });
          else if (t === 'content_block_delta' && json.delta) {
            if (json.delta.type === 'text_delta' && json.delta.text) { content += json.delta.text; if (onDelta) onDelta(json.delta.text); }
            if (json.delta.type === 'input_json_delta' && json.delta.partial_json) { const acc = byIndex.get(json.index); if (acc) { acc.function.arguments += json.delta.partial_json; if (onToolDelta) onToolDelta(acc); } }
          } else if (t === 'message_delta') { if (json.delta && json.delta.stop_reason) finishReason = json.delta.stop_reason; if (json.usage) usage = { prompt_tokens: json.usage.input_tokens || 0, completion_tokens: json.usage.output_tokens || 0, total_tokens: 0 }; }
          else if (t === 'message_start' && json.message && json.message.usage) usage = { prompt_tokens: json.message.usage.input_tokens || 0, completion_tokens: json.message.usage.output_tokens || 0, total_tokens: 0 };
        },
      });
    } catch (e) { const n = normalizeError(e); throw Object.assign(new Error(n.message), n); }
    if (streamError) throw new Error(streamError);
    if (usage) usage.total_tokens = (usage.prompt_tokens || 0) + (usage.completion_tokens || 0);
    return { content, toolCalls: [...byIndex.values()].filter((t) => t.function.name), usage, finishReason };
  },
};

const googleAdapter = {
  id: 'google-native',
  label: 'Google Gemini (native, BYOK)',
  dataDestination: 'generativelanguage.googleapis.com (direct — your own key)',
  available: () => !!(process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY),
  async listModels() {
    if (!this.available()) return [];
    return ['gemini-3.5-flash', 'gemini-3.1-flash-lite'].map((id) => ({ id, provider: 'google-native', owned_by: 'Google', endpoints: ['chat'] }));
  },
  capabilities() { return { streaming: true, tools: true, endpoint: 'chat', endpoints: ['chat'] }; },
  async stream({ model, messages, tools, system, signal, onDelta }) {
    const key = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;
    if (!key) throw Object.assign(new Error('GEMINI_API_KEY not set'), { code: 'auth' });
    // Gemini streaming via SSE streamGenerateContent; tool calls mapped best-effort (functionCall parts).
    const contents = [];
    for (const m of messages) {
      if (m.role === 'system') continue;
      if (m.role === 'user') contents.push({ role: 'user', parts: [{ text: String(m.content || '') }] });
      else if (m.role === 'assistant') {
        const parts = [];
        if (m.content) parts.push({ text: String(m.content) });
        for (const tc of (m.tool_calls || [])) parts.push({ functionCall: { name: tc.function.name, args: safeJson(tc.function.arguments) } });
        contents.push({ role: 'model', parts });
      } else if (m.role === 'tool') contents.push({ role: 'user', parts: [{ functionResponse: { name: m.tool_call_id || 'tool', response: { result: String(m.content || '') } } }] });
    }
    const body = { contents, ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}) };
    if (tools && tools.length) body.tools = [{ functionDeclarations: tools.map((t) => ({ name: t.function.name, description: t.function.description, parameters: t.function.parameters })) }];
    let content = '', usage = null, finishReason = null;
    let streamError = null;
    const toolCalls = [];
    try {
      await streamSse('https://generativelanguage.googleapis.com/v1beta', '/models/' + encodeURIComponent(model) + ':streamGenerateContent?alt=sse&key=' + encodeURIComponent(key), body, {
        headers: {}, signal,
        onEvent: (json) => {
          if (json.error) { streamError = errorMessageFromBody(JSON.stringify(json.error)); return; }
          if (json.promptFeedback && json.promptFeedback.blockReason) { streamError = 'Gemini blocked the prompt (' + json.promptFeedback.blockReason + ')'; return; }
          const cand = json.candidates && json.candidates[0];
          if (!cand) { if (json.usageMetadata) usage = { prompt_tokens: json.usageMetadata.promptTokenCount || 0, completion_tokens: json.usageMetadata.candidatesTokenCount || 0, total_tokens: json.usageMetadata.totalTokenCount || 0 }; return; }
          if (cand.finishReason) finishReason = cand.finishReason;
          for (const p of (cand.content && cand.content.parts) || []) {
            if (p.text) { content += p.text; if (onDelta) onDelta(p.text); }
            if (p.functionCall) toolCalls.push({ id: 'gem-' + toolCalls.length, type: 'function', function: { name: p.functionCall.name, arguments: JSON.stringify(p.functionCall.args || {}) } });
          }
          if (json.usageMetadata) usage = { prompt_tokens: json.usageMetadata.promptTokenCount || 0, completion_tokens: json.usageMetadata.candidatesTokenCount || 0, total_tokens: json.usageMetadata.totalTokenCount || 0 };
        },
      });
    } catch (e) { const n = normalizeError(e); throw Object.assign(new Error(n.message), n); }
    if (streamError) throw new Error(streamError);
    return { content, toolCalls, usage, finishReason };
  },
};

const ADAPTERS = { commandcode: commandcodeAdapter, 'anthropic-native': anthropicAdapter, 'google-native': googleAdapter };

function getAdapter(id) { return ADAPTERS[id] || commandcodeAdapter; }
function adapterForModel(modelId, modelMeta) {
  if (modelMeta && modelMeta.provider && ADAPTERS[modelMeta.provider]) return ADAPTERS[modelMeta.provider];
  if (modelId && String(modelId).startsWith('claude') && anthropicAdapter.available()) return anthropicAdapter;
  return commandcodeAdapter;
}
async function listAllModels(opts = {}) {
  const out = [];
  for (const a of Object.values(ADAPTERS)) {
    try { const ms = await a.listModels(opts); for (const m of ms) out.push(m); } catch (_) {}
  }
  return out;
}
function providerCatalog() {
  return Object.values(ADAPTERS).map((a) => ({
    id: a.id, label: a.label, dataDestination: a.dataDestination,
    available: a.id === 'commandcode' ? !!ccApiKey() : (a.available ? a.available() : false),
  }));
}

module.exports = {
  ADAPTERS, getAdapter, adapterForModel, listAllModels, providerCatalog,
  commandcodeAdapter, anthropicAdapter, googleAdapter, ccApiKey, normalizeError, ccRoute,
  createSseParser, parseSseText, errorMessageFromBody, toResponsesInput, toResponsesTools, normalizeResponsesUsage, scoreApprovalRisk,
  // back-compat for existing callers
  listModels: () => commandcodeAdapter.listModels(),
  chatStream: (o) => commandcodeAdapter.stream(o),
  BASE: CC_BASE,
};
