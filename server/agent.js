'use strict';
/* Agent runtime: predictable pipeline
 *   buildContext → provider stream → validate tools → execute → verify/summarize
 *
 * Provider adapters (providers.js) normalize streaming/tool-calls/usage/errors.
 * Edits are staged (tools.js + staging.js); the approval broker decides:
 *   plan → read-only tools only
 *   agent → staging approval (desktop/Telegram decides; 'stage' parks the edit)
 *   yolo → auto-approve + apply (explicitly higher-risk, labelled in UI)
 * Every run records a replayable timeline via ctx.onTimeline callbacks
 * (server.js persists it into the session).
 */

const providers = require('./providers');
const { TOOLS, WRITE_TOOLS, executeTool, toolSummary } = require('./tools');
const { buildContext } = require('./context');
const wsapi = require('./workspace');

let approvalSeq = 0;
const pendingApprovals = new Map(); // id -> {resolve, runId, kind, payload}
const approvalHooks = []; // external approvers (Telegram) — fn(payload) may return true/false/'stage'
function onApprovalRequest(fn) { approvalHooks.push(fn); return () => { const i = approvalHooks.indexOf(fn); if (i >= 0) approvalHooks.splice(i, 1); }; }
function listPendingApprovals() {
  return [...pendingApprovals.values()].map((p) => ({ id: p.id, runId: p.runId, kind: p.kind, path: p.payload.path, command: p.payload.command, stageId: p.payload.stageId, tool: p.payload.tool || null, delete: !!p.payload.delete, risk: p.payload.risk || null, deadline: p.deadline || null }));
}
/* Advisory risk scoring (typesafe/jev): annotates payload.risk before the
 * request is emitted. Never decides — the human/broker still decides. */
function riskScoringEnabled() {
  return process.env.CC_RISK_SCORING === '1';
}
async function annotateRisk(payload) {
  if (!riskScoringEnabled()) return;
  try {
    const { scoreApprovalRisk } = require('./providers');
    const state = payload.kind === 'bash'
      ? 'Agent requests approval to run shell command: ' + String(payload.command || '').slice(0, 2000) + '. Mode policy: approvals required for shell.'
      : 'Agent requests ' + (payload.delete ? 'deletion' : 'edit') + ' of file ' + String(payload.path || '?') + '. Before=' + Math.min(String(payload.before || '').length, 2000) + ' chars, after=' + Math.min(String(payload.after || '').length, 2000) + ' chars.';
    const risk = await scoreApprovalRisk(state);
    if (risk) payload.risk = risk;
  } catch (_) {}
}

/* Approval wait bound: an undecided approval parks its run forever by
 * default — a tab closed hours ago leaves a zombie run whose staged context
 * may be stale. Default 10 min; CC_APPROVAL_TIMEOUT_MS overrides (0 = off).
 * A timeout decides like a rejection (never applies) but is recorded and
 * reported distinctly — nobody "rejected" it, it simply expired. */
function approvalTimeoutMs() {
  const v = Number(process.env.CC_APPROVAL_TIMEOUT_MS);
  return Number.isFinite(v) && v >= 0 ? v : 10 * 60 * 1000;
}

function requestApproval(runId, payload, emit, signal, autoApprove, timeline) {
  if (autoApprove) return Promise.resolve(true);
  return new Promise((resolve) => {
    const id = 'appr-' + (++approvalSeq) + '-' + Date.now().toString(36);
    let settled = false;
    let timer = null;
    const finish = (decision) => {
      if (settled) return;
      settled = true;
      if (timer) { clearTimeout(timer); timer = null; }
      if (signal) { try { signal.removeEventListener('abort', onAbort); } catch (_) {} }
      pendingApprovals.delete(id);
      const label = decision === true ? 'approved' : decision === 'stage' ? 'staged' : decision === 'timeout' ? 'timeout' : 'rejected';
      if (timeline) timeline({ type: 'approval-decided', approvalId: id, decision: label, kind: payload.kind, path: payload.path || null, stageId: payload.stageId || null });
      // Live-clear every connected client's approval bar on ANY settle path
      // (user click, Telegram hook, abort, timeout) — previously only the
      // route-decided path broadcast this, so timeouts/aborts left stale bars.
      try { emit({ type: 'approval-resolved', id, runId, approved: decision === true, decision: label }); } catch (_) {}
      resolve(decision);
    };
    pendingApprovals.set(id, { id, runId, kind: payload.kind, payload, resolve: finish, deadline: null });
    const waitMs = approvalTimeoutMs();
    const deadline = waitMs > 0 ? Date.now() + waitMs : null;
    pendingApprovals.get(id).deadline = deadline;
    emit({ type: 'approval-request', id, runId, deadline, ...payload });
    if (timeline) timeline({ type: 'approval-requested', approvalId: id, kind: payload.kind, path: payload.path || null, stageId: payload.stageId || null });
    // Advisory risk scoring runs in the BACKGROUND (never blocks the
    // approval, never decides): when it lands, annotate + emit an update.
    if (riskScoringEnabled() && !settled) {
      (async () => {
        await annotateRisk(payload);
        if (settled || !payload.risk) return;
        const entry = pendingApprovals.get(id);
        if (entry) entry.payload.risk = payload.risk;
        emit({ type: 'approval-risk', id, runId, risk: payload.risk });
        if (timeline) timeline({ type: 'approval-risk', approvalId: id, risk: payload.risk });
      })().catch(() => {});
    }
    // External approvers (Telegram) race against desktop resolve.
    (async () => {
      for (const fn of approvalHooks.slice()) {
        if (settled) return;
        try {
          const decision = await fn({ id, runId, ...payload, risk: payload.risk });
          if (decision === true || decision === false || decision === 'stage') { finish(decision); return; }
        } catch (_) {
          const i = approvalHooks.indexOf(fn);
          if (i >= 0) approvalHooks.splice(i, 1); // evict a throwing hook (round-202 discipline)
        }
      }
    })();
    const onAbort = () => finish(false);
    if (signal) {
      if (signal.aborted) { finish(false); return; }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    if (waitMs > 0) {
      // Deliberately NOT unref'd: an unsettled approval is live work (a run
      // is parked on this promise), so the loop must stay alive until a
      // settle path clears the timer (all of them do — round 203). An
      // unref'd timer lets `node --test` cancel still-pending specs when
      // the loop drains (CI failure, run 49309176937) — and, in production,
      // would let the process exit mid-approval without a terminal state.
      timer = setTimeout(() => finish('timeout'), waitMs);
    }
  });
}
function resolveApproval(id, approved) {
  const p = pendingApprovals.get(id);
  if (!p) return false;
  const decision = approved === 'stage' ? 'stage' : !!approved;
  p.resolve(decision);
  return true;
}

const MODE_POLICY = {
  plan: { readOnly: true, autoApprove: true, label: 'Plan', risk: 'low' },
  agent: { readOnly: false, autoApprove: false, label: 'Agent', risk: 'medium' },
  yolo: { readOnly: false, autoApprove: true, label: 'YOLO', risk: 'high' },
  accept: { readOnly: false, autoApprove: true, label: 'Accept edits', risk: 'medium' },
};

function messagesForModel(ctxBuilt, prompt, mode) {
  const msgs = [...ctxBuilt.history];
  let userContent = prompt;
  if (ctxBuilt.openFile) userContent += '\n\n--- Currently open file: ' + ctxBuilt.openFile.path + ' ---\n' + ctxBuilt.openFile.content + '\n--- end open file ---';
  if (ctxBuilt.selection) userContent += '\nSelected text:\n' + ctxBuilt.selection;
  if (mode === 'plan') userContent += '\n\n(Plan mode: read-only. Produce a clear stepwise plan and stop.)';
  msgs.push({ role: 'user', content: userContent });
  return msgs;
}

async function runAgent({ runId, sessionId, root, model, modelMeta, mode, prompt, history, snapshot, emit, signal, maxTurns = 25, onTimeline, checkpointSink }) {
  const tl = (evt) => { try { if (onTimeline) onTimeline({ runId, ts: Date.now(), ...evt }); } catch (_) {} };
  const policy = MODE_POLICY[mode] || MODE_POLICY.agent;
  // Tool advertisement: Plan withholds write tools; MCP tools are never
  // advertised in the API engine (execution refused in tools.js as well).
  const tools = (policy.readOnly ? TOOLS.filter((t) => !WRITE_TOOLS.has(t.function.name)) : TOOLS)
    .filter((t) => !String(t.function.name).startsWith('mcp:'));

  // --- 1. Build context ---
  let git = null;
  try { git = await wsapi.gitStatus(root); } catch (_) { git = null; }
  const built = await buildContext({ root, prompt, snapshot, history, git });
  let system = built.system;
  if (policy.readOnly) system += '\n\nYou are in PLAN MODE. You may ONLY read, list, search and grep. Do NOT edit files or run shell commands. Produce a clear, stepwise implementation plan and stop.';
  tl({ type: 'context-built', inspect: built.inspect });
  emit({ type: 'context-built', runId, inspect: built.inspect });

  const messages = messagesForModel(built, prompt, mode);
  const adapter = providers.adapterForModel(model, modelMeta);
  const caps = adapter.capabilities(modelMeta || {});
  emit({ type: 'provider-route', runId, provider: adapter.id, endpoint: caps.endpoint, model });

  const checkpointFiles = new Map();
  const approve = (kind, payload) => {
    if (policy.readOnly) return Promise.resolve(false);
    // Agent mode: park edits as staged unless the user approves immediately.
    // The approval UI offers Approve now / Stage for later / Reject.
    return requestApproval(runId, { kind, ...payload }, emit, signal, policy.autoApprove, tl);
  };
  const ctx = { root, mode, approve, emit: (e) => { emit(e); }, signal, runId, sessionId: sessionId || null, checkpointFiles };
  const wrappedEmit = (e) => {
    emit(e);
    if (e.type === 'edit-proposed') tl({ type: 'edit-proposed', stageId: e.stageId, path: e.path, tool: e.tool, add: e.add, del: e.del });
    if (e.type === 'edit') tl({ type: 'edit-applied', stageId: e.stageId, path: e.path, add: e.add, del: e.del });
    if (e.type === 'memory-suggestion') tl({ type: 'memory-suggestion', text: e.text });
    if (e.type === 'test-result') tl({ type: 'test-result', code: e.code, command: e.command, source: e.source });
  };
  ctx.emit = wrappedEmit;

  let turns = 0;
  const usageTotal = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
  const changedFiles = new Set();
  let lastText = '';
  let lastTurnHadTools = false;

  // --- 2/3/4. Call provider → validate → execute loop ---
  while (turns < maxTurns) {
    if (signal && signal.aborted) { emit({ type: 'run-aborted', runId }); tl({ type: 'run-aborted' }); finalizeCheckpoint(checkpointSink, runId, checkpointFiles); return { ok: false, aborted: true }; }
    turns++;
    emit({ type: 'turn-start', runId, turn: turns });
    tl({ type: 'turn-start', turn: turns });
    let streamed = '';
    let res;
    try {
      res = await adapter.stream({
        model, modelMeta, messages, tools, system, signal,
        onDelta: (t) => { streamed += t; emit({ type: 'token', runId, text: t }); },
      });
    } catch (e) {
      const err = { message: String(e && e.message || e), code: e && e.code || 'server', status: e && e.status || null };
      // User cancellation surfaces as a thrown abort from the stream, not a
      // provider failure — emit the clean terminal state, not an error.
      if (err.code === 'aborted' || (signal && signal.aborted)) {
        emit({ type: 'run-aborted', runId });
        tl({ type: 'run-aborted' });
        finalizeCheckpoint(checkpointSink, runId, checkpointFiles);
        return { ok: false, aborted: true };
      }
      emit({ type: 'run-error', runId, error: err.message, errorCode: err.code });
      tl({ type: 'run-error', error: err.message, code: err.code });
      finalizeCheckpoint(checkpointSink, runId, checkpointFiles);
      return { ok: false, error: err.message, errorCode: err.code };
    }
    lastText = res.content || lastText;
    if (res.usage) {
      usageTotal.prompt_tokens += res.usage.prompt_tokens || 0;
      usageTotal.completion_tokens += res.usage.completion_tokens || 0;
      usageTotal.total_tokens += res.usage.total_tokens || (res.usage.prompt_tokens || 0) + (res.usage.completion_tokens || 0);
    }
    const assistantMsg = { role: 'assistant', content: res.content || '' };
    if (res.toolCalls && res.toolCalls.length) {
      assistantMsg.tool_calls = res.toolCalls.map((t) => ({ id: t.id || ('call_' + turns + '_' + Math.random().toString(36).slice(2, 8)), type: 'function', function: { name: t.function.name, arguments: t.function.arguments } }));
    }
    messages.push(assistantMsg);
    if (res.content) tl({ type: 'assistant-text', turn: turns, text: res.content.slice(0, 20000) });

    if (!res.toolCalls || !res.toolCalls.length) {
      emit({ type: 'turn-end', runId, turn: turns, usage: res.usage, finishReason: res.finishReason });
      break;
    }

    for (const tc of res.toolCalls) {
      let args = {};
      try { args = JSON.parse(tc.function.arguments || '{}'); } catch (_) { args = {}; }
      const id = tc.id || ('call_' + turns + '_' + Math.random().toString(36).slice(2, 8));
      const summary = toolSummary(tc.function.name, args);
      emit({ type: 'tool-start', runId, id, name: tc.function.name, args, summary });
      tl({ type: 'tool-start', id, name: tc.function.name, args, turn: turns });
      if (policy.readOnly && WRITE_TOOLS.has(tc.function.name)) {
        const denied = 'Blocked: tool "' + tc.function.name + '" is not available in Plan mode.';
        emit({ type: 'tool-end', runId, id, name: tc.function.name, resultPreview: denied, denied: true });
        tl({ type: 'tool-end', id, name: tc.function.name, denied: true, resultPreview: denied });
        messages.push({ role: 'tool', tool_call_id: id, content: denied });
        continue;
      }
      const raw = await executeTool(tc.function.name, args, ctx);
      const result = (raw && typeof raw === 'object' && raw.error) ? ('[' + tc.function.name + ' blocked] ' + raw.error) : String(raw == null ? '' : raw);
      emit({ type: 'tool-end', runId, id, name: tc.function.name, resultPreview: result.slice(0, 2000) });
      tl({ type: 'tool-end', id, name: tc.function.name, resultPreview: result.slice(0, 4000) });
      if (/^(Edited|Wrote|Deleted) /.test(result)) {
        const m = result.match(/^(?:Edited|Wrote|Deleted) (\S+)/);
        if (m) changedFiles.add(m[1]);
      }
      messages.push({ role: 'tool', tool_call_id: id, content: result });
    }
    emit({ type: 'turn-end', runId, turn: turns, usage: res.usage, finishReason: res.finishReason });
    tl({ type: 'turn-end', turn: turns, usage: res.usage });
    lastTurnHadTools = true;
  }

  // --- 5. Verify + summarize ---
  // Enforced verify step (guide decision 5): after any applied edit, run
  // pure-fs checks over the touched files and attach evidence to the summary.
  // No spawn (works in Plan-adjacent contexts and sandboxes); actual test
  // *execution* remains the model's run_tests/bash step, surfaced separately.
  const verify = verifyRun(root, [...changedFiles]);
  // Turn-cap honesty: ending because maxTurns ran out mid-work (final turn
  // still had tool calls) must not read as a clean ok:true finish.
  const turnLimitReached = turns >= maxTurns && lastTurnHadTools;
  const summary = {
    turns, usage: usageTotal, changedFiles: [...changedFiles], verify,
    text: lastText, turnLimitReached,
  };
  emit({ type: 'run-summary', runId, ...summary });
  emit({ type: 'run-done', runId, usage: usageTotal, turns, changedFiles: [...changedFiles], verify, turnLimitReached });
  tl({ type: 'run-done', usage: usageTotal, turns, changedFiles: [...changedFiles], verify, turnLimitReached });
  finalizeCheckpoint(checkpointSink, runId, checkpointFiles);
  return { ok: true, usage: usageTotal, turns, text: lastText, changedFiles: [...changedFiles], verify, turnLimitReached };
}

/* Post-run verification over changed files (pure fs, no spawn):
 * existence, JSON validity for .json files, byte size; plus pending-stage
 * count and the discovered test command for the next-action hint. */
function verifyRun(root, changedFiles) {
  const fs = require('fs');
  const path = require('path');
  const checks = [];
  for (const rel of changedFiles || []) {
    const abs = path.join(root, rel);
    let st = null;
    try { st = fs.statSync(abs); } catch (_) {}
    if (!st) { checks.push({ path: rel, ok: false, problem: 'missing after edit' }); continue; }
    if (rel.endsWith('.json')) {
      if (st.size > 2 * 1024 * 1024) { checks.push({ path: rel, ok: false, problem: 'too large to verify (' + (st.size / 1024).toFixed(0) + ' KB > 2 MB cap)' }); continue; }
      try { JSON.parse(fs.readFileSync(abs, 'utf8')); checks.push({ path: rel, ok: true, bytes: st.size }); }
      catch (e) { checks.push({ path: rel, ok: false, problem: 'invalid JSON: ' + (e && e.message || e) }); }
    } else {
      checks.push({ path: rel, ok: true, bytes: st.size });
    }
  }
  let pendingStages = 0;
  try { pendingStages = require('./staging').listStages({ status: 'pending' }).length; } catch (_) {}
  let testCommand = null;
  try { const d = require('./tools').discoverTestCommand(root); if (d) testCommand = d.display; } catch (_) {}
  return {
    checks,
    allOk: checks.every((c) => c.ok),
    pendingStages,
    testCommand,
    note: testCommand ? 'Run tests to verify: ' + testCommand : 'No test command discovered — consider adding one (package.json "test" script).',
  };
}

function finalizeCheckpoint(sink, runId, checkpointFiles) {
  if (!sink || !checkpointFiles || !checkpointFiles.size) return;
  try { sink(runId, [...checkpointFiles.values()]); } catch (_) {}
}

module.exports = { runAgent, requestApproval, resolveApproval, pendingApprovals, listPendingApprovals, onApprovalRequest, MODE_POLICY, verifyRun };
