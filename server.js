'use strict';
/* Command Code Desktop â€” backend server (zero dependencies, Node >= 18).
 *
 * Serves the Zed-inspired frontend and exposes:
 *   REST: workspace files, git, CLI status/models, sessions, provider models
 *   SSE : /api/events  (broadcast bus)
 *   Runs: POST /api/run {engine: cli|api, mode: plan|agent|yolo|swarm|orchestrator, ...}
 *         streams AgentEvent frames over SSE tagged with runId.
 *
 * Workspace root: first folder on disk (argv[2] or cwd) that is NOT the app
 * install dir; switchable via POST /api/workspace {path}.
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const { sendJson, sendError, readBody, shellFor, safeResolve, relOf, diffLines, countChanges, readTextCapped } = require('./server/helpers');
const wsapi = require('./server/workspace');
const cli = require('./server/cli');
const agent = require('./server/agent');
const sessions = require('./server/sessions');
const swarm = require('./server/swarm');
const staging = require('./server/staging');
const memory = require('./server/memory');
const contextMod = require('./server/context');
const terminal = require('./server/terminal');
const providers = require('./server/providers');
const taskStore = require('./server/task-store');
const scheduler = require('./server/scheduler');
const capabilities = require('./server/capabilities');
const contextSnapshots = require('./server/context-snapshot');
const usageLedger = require('./server/usage');
const workingMemory = require('./server/working-memory');
const memoryV2 = require('./server/memory-v2');
const memoryIndex = require('./server/memory-index');
const audit = require('./server/audit');
const workflows = require('./server/workflows');
const taskContracts = require('./server/tasks');
const crypto = require('crypto');

const APP_DIR = __dirname;
const DEFAULT_MODEL = process.env.CC_UI_MODEL || 'deepseek/deepseek-v4-flash';

/* ---------------- SSE bus ---------------- */
const sseClients = new Set();
/* Content hash matching staging's baseHash (sha256 prefix-16) — used by the
 * editor-save precondition so both paths speak the same hash language. */
function stagingHash(s) { return crypto.createHash('sha256').update(String(s)).digest('hex').slice(0, 16); }
/* Replay ring buffer for SSE reconnects (Last-Event-ID): every broadcast
 * gets a monotonic id; the last MAX_REPLAY frames are retained and replayed
 * to reconnecting clients so events missed during a disconnect (server
 * restart, laptop sleep, token rotation) still reach the UI. */
let eventSeq = 0;
const MAX_REPLAY = 500;
const replayBuffer = []; // {id, data}
/* Drop all retained frames (workspace switch / server close): stale events
 * from another workspace must never replay into a reconnecting client. The
 * next broadcast (a workspace-changed marker) opens the new epoch. */
function purgeReplay() { replayBuffer.length = 0; }
let eventHooks = []; // extra listeners (Telegram bridge, Electron) â€” fn(type, payload)
function broadcast(type, payload) {
  const msg = { type, ...payload, ts: Date.now() };
  const id = ++eventSeq;
  msg.seq = id; // client-side dedupe key (replay must never double-apply)
  const data = 'id: ' + id + '\ndata: ' + JSON.stringify(msg) + '\n\n';
  replayBuffer.push({ id, data });
  if (replayBuffer.length > MAX_REPLAY) replayBuffer.splice(0, replayBuffer.length - MAX_REPLAY);
  for (const res of sseClients) {
    try { res.write(data); }
    catch (_) { sseClients.delete(res); try { res.end(); } catch (_) {} } // evict dead clients (half-open sockets)
  }
  for (const fn of eventHooks.slice()) {
    try { fn(msg); }
    catch (_) { eventHooks = eventHooks.filter((f) => f !== fn); } // evict a throwing hook — never let it spam every broadcast
  }
}
function onEvent(fn) { eventHooks.push(fn); return () => { eventHooks = eventHooks.filter((f) => f !== fn); }; }

/* Memory suggestions: agent-proposed facts awaiting user approval.
 * Captured from the event bus, persisted per-workspace, bounded (last 50
 * pending). Approving creates a real memory item (source: agent-suggestion);
 * dismissing drops it. Nothing is saved to memory without this step. */
const suggestionStore = new Map(); // root -> suggestion[]
function suggestionsFor(root) {
  if (!suggestionStore.has(root)) {
    try {
      const raw = readTextCapped(path.join(root, '.cmd-ui', 'memory-suggestions.json'), 1024 * 1024);
      const arr = raw ? JSON.parse(raw) : [];
      suggestionStore.set(root, Array.isArray(arr) ? arr : []);
    } catch (_) { suggestionStore.set(root, []); }
  }
  return suggestionStore.get(root);
}
function persistSuggestions(root) {
  try {
    fs.mkdirSync(path.join(root, '.cmd-ui'), { recursive: true });
    fs.writeFileSync(path.join(root, '.cmd-ui', 'memory-suggestions.json'), JSON.stringify(suggestionsFor(root).slice(-50), null, 2), 'utf8');
  } catch (_) {}
}
// Capture is wired per-server inside createServer (where ROOT is known):
// tools emit {type:'memory-suggestion'} wrapped by emitFor into agent-event
// frames, so broadcast delivers flattened {..., type:'memory-suggestion'}.
function handleSse(req, res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store',
    Connection: 'keep-alive', 'X-Accel-Buffering': 'no',
  });
  res.write(': connected\n\n');
  // Replay ONLY when the client presents a Last-Event-ID (EventSource sends
  // it automatically on reconnect). A headerless connect is a fresh client
  // (first load / page reload): replaying the whole ring would resurrect
  // ghost run-starts/tokens/approvals into a clean thread — fresh clients
  // start at the tail and resync state via the REST snapshots instead.
  const lastIdHeader = req.headers['last-event-id'];
  if (lastIdHeader != null && lastIdHeader !== '') {
    const lastId = Number(lastIdHeader) || 0;
    for (const entry of replayBuffer) {
      if (entry.id > lastId) { try { res.write(entry.data); } catch (_) {} }
    }
  }
  sseClients.add(res);
  const ping = setInterval(() => { try { res.write(': ping\n\n'); } catch (_) {} }, 20000);
  let cleaned = false;
  const cleanup = () => { if (cleaned) return; cleaned = true; clearInterval(ping); sseClients.delete(res); };
  req.on('close', cleanup);
  res.on('close', cleanup);
}

/* ---------------- runs ---------------- */
const runs = new Map(); // runId -> {controller}
let runSeq = 0;
let modelsCache = null; // {at, body} — 60s TTL merged model catalog (see /api/models)

/*
 * createServer(opts) â€” embeddable server factory (used by the CLI entrypoint
 * below, the Electron main process, and the Telegram bridge).
 * opts: {root, port, host, onEvent} â€” returns {server, api, setRoot, getRoot, close}
 * `api` exposes programmatic control for bridges: startRun, cancelRun, resolveApproval, getStatus...
 */
function createServer(opts = {}) {
  let ROOT = path.resolve(opts.root || APP_DIR);
  sessions.load(ROOT);
  staging.attachRoot(ROOT);
  taskStore.attachRoot(ROOT);
  contextSnapshots.attachRoot(ROOT);
  workingMemory.attachRoot(ROOT);
  // Phase F: migrate the legacy v1 project memory once (v1 is backed up first).
  try { memoryV2.migrateScope('project', ROOT); } catch (_) {}
  audit.attachRoot(ROOT);
  const scheduledRuns = new Map(); // engine runId -> durable task-run id
  let schedulerPumping = false;
  let budgetPaused = false; // budget threshold reached: dispatch paused until confirmed
  const emitFor = (runId) => (evt) => {
    const rec = runs.get(runId);
    if (rec) rec.lastEventAt = Date.now();
    // A run that reached a terminal state cannot still have a live approval:
    // leaving one parked would hold its ref'd expiry timer for up to 10
    // minutes (the process would not exit, and the promise would settle
    // against a dead run). Settle it now, denying by default.
    if (evt && (evt.type === 'run-done' || evt.type === 'run-error' || evt.type === 'run-aborted')) {
      try {
        for (const pending of agent.listPendingApprovals()) {
          if (pending && pending.runId === runId) agent.resolveApproval(pending.id, false);
        }
      } catch (_) {}
    }
    handleScheduledRunEvent(runId, evt);
    broadcast('agent-event', { runId, ...evt });
  };
  const unsubscribes = []; // cleaned up in close() so hooks never leak across instances

  // Capture memory-suggestion events for THIS workspace (approve/dismiss in UI).
  unsubscribes.push(onEvent((msg) => {
    try {
      if (msg.type === 'memory-suggestion' && msg.text) {
        const list = suggestionsFor(ROOT);
        const text = String(msg.text).slice(0, 2000);
        // Dedupe: a model repeating the same suggestion (retry/turn loop)
        // must not stack identical pending cards in the UI.
        const norm = (s) => String(s || '').trim().toLowerCase().replace(/\s+/g, ' ');
        if (list.some((s) => s.status === 'pending' && norm(s.text) === norm(text))) return;
        list.push({ id: 'sug-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6), text, tags: Array.isArray(msg.tags) ? msg.tags : [], runId: msg.runId || null, ts: msg.ts || Date.now(), status: 'pending' });
        while (list.length > 50) list.shift();
        persistSuggestions(ROOT);
      }
    } catch (_) {}
  }));

  // Phase D: persist an immutable, redacted context snapshot per run the
  // moment the agent reports what it assembled. Correlation comes from the
  // durable task-run map (cockpit dispatches) or the live run record.
  unsubscribes.push(onEvent((msg) => {
    try {
      if (msg.type !== 'context-built' || !msg.runId || !msg.inspect) return;
      const taskRunId = scheduledRuns.get(msg.runId) || null;
      const taskRun = taskRunId ? taskStore.getRun(taskRunId) : null;
      const rec = runs.get(msg.runId);
      contextSnapshots.record({
        runId: msg.runId,
        taskId: taskRun ? taskRun.taskId : null,
        sessionId: (taskRun && taskRun.sessionId) || (rec && rec.sessionId) || null,
        engine: (rec && rec.engine) || 'api',
        model: (rec && rec.model) || null,
        root: ROOT,
        inspect: msg.inspect,
      });
    } catch (_) { /* snapshots are evidence, never a reason to fail a run */ }
  }));

  // Phase G: compact audit trail for cockpit-relevant events. Entries carry
  // ids and one-line summaries only — never prompt bodies, tool output,
  // file contents or secrets (audit.append scrubs token shapes as a backstop).
  unsubscribes.push(onEvent((msg) => {
    try {
      if (!msg || !msg.type) return;
      const refs = { runId: msg.runId || msg.engineRunId || '', taskId: msg.taskId || '', id: msg.id || '' };
      if (msg.type === 'run-done') audit.append({ kind: 'run.done', actor: 'agent', summary: 'Run finished' + (msg.usage && msg.usage.totalTokens ? ' · tokens ' + msg.usage.totalTokens : ''), refs });
      else if (msg.type === 'run-error') audit.append({ kind: 'run.error', actor: 'agent', summary: 'Run failed: ' + String(msg.error || 'error').slice(0, 200), refs });
      else if (msg.type === 'run-aborted') audit.append({ kind: 'run.aborted', actor: 'agent', summary: 'Run aborted', refs });
      else if (msg.type === 'approval-resolved') audit.append({ kind: 'approval.resolved', actor: 'user', summary: 'Approval ' + (msg.approved ? 'approved' : 'denied') + (msg.decision ? ' (' + msg.decision + ')' : ''), refs });
      else if (msg.type === 'task-created') audit.append({ kind: 'task.created', actor: 'user', summary: 'Task created: ' + String(msg.taskId || (Array.isArray(msg.taskIds) ? msg.taskIds.length + ' tasks' : '')), refs });
      else if (msg.type === 'task-updated' && msg.status) audit.append({ kind: 'task.' + String(msg.status).slice(0, 30), actor: 'scheduler', summary: 'Task → ' + msg.status, refs });
      else if (msg.type === 'memory-suggestion') audit.append({ kind: 'memory.suggested', actor: 'agent', summary: 'Memory suggestion awaiting review', refs });
    } catch (_) {}
  }));
  /* Optional local API token: when CC_UI_TOKEN is set, mutating requests
   * need X-CC-Token (or ?token=). Loopback binding remains the default guard;
   * the token is for defence-in-depth when the port is forwarded/proxied. */
  const apiToken = opts.token || process.env.CC_UI_TOKEN || null;
  function authorized(req) {
    if (!apiToken) return true;
    if (req.headers['x-cc-token'] === apiToken) return true;
    // ?token= is honored ONLY for the SSE endpoint: EventSource cannot send
    // headers. Everywhere else the header is required, so the token never
    // lands in URLs (history/logs/referers) for ordinary API calls.
    try {
      const u = new URL(req.url, 'http://localhost');
      return u.pathname === '/api/events' && u.searchParams.get('token') === apiToken;
    } catch (_) { return false; }
  }
  function requireAuth(req, res) {
    if (authorized(req)) return true;
    sendError(res, 401, 'unauthorized — set X-CC-Token');
    return false;
  }

  /* CSRF/origin guard for mutating requests in default (no-token) mode:
   * browsers always send Origin on POSTs; a cross-origin page on a public
   * site must not be able to drive the loopback API. Non-browser clients
   * (curl, Electron renderer via same-origin fetch, tests) send no Origin
   * or a loopback one and pass. When a token IS configured, requireAuth
   * already covers mutations, but the origin check still applies as
   * defence-in-depth (token via ?token= could otherwise ride a redirect). */
  function originOk(req) {
    const origin = req.headers.origin;
    if (!origin) return true;
    try {
      const u = new URL(origin);
      return u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '::1';
    } catch (_) { return false; }
  }
  function requireOrigin(req, res) {
    if (originOk(req)) return true;
    sendError(res, 403, 'cross-origin request rejected');
    return false;
  }

  // model metadata cache for endpoint routing
  let modelMetaCache = new Map();
  let modelMetaAt = 0;
  async function modelMetaFor(modelId, preferResponses) {
    if (modelMetaCache.has(modelId) && Date.now() - modelMetaAt < 5 * 60 * 1000) {
      const hit = { ...modelMetaCache.get(modelId) };
      if (preferResponses) hit.preferEndpoint = 'responses';
      return hit;
    }
    // Metadata is OPTIONAL: never let a slow/blackholed models endpoint stall
    // a run. The fetch gets a short budget and is aborted if it overruns; the
    // run proceeds with whatever cache we already have.
    const budgetMs = Math.max(250, Number(process.env.CC_MODEL_META_BUDGET_MS) || 4000);
    const controller = new AbortController();
    const timer = setTimeout(() => { try { controller.abort(); } catch (_) {} }, budgetMs);
    if (timer.unref) timer.unref();
    try {
      const ms = await Promise.race([
        providers.listAllModels({ signal: controller.signal, timeoutMs: budgetMs }),
        new Promise((resolve) => { const t = setTimeout(() => resolve(null), budgetMs + 100); if (t.unref) t.unref(); }),
      ]);
      if (Array.isArray(ms) && ms.length) {
        modelMetaCache = new Map(ms.map((m) => [m.id, m]));
        modelMetaAt = Date.now();
      }
      const hit = modelMetaCache.get(modelId);
      if (hit) return preferResponses ? { ...hit, preferEndpoint: 'responses' } : hit;
    } catch (_) {} finally {
      clearTimeout(timer);
    }
    const hit = modelMetaCache.get(modelId) || null;
    return hit && preferResponses ? { ...hit, preferEndpoint: 'responses' } : hit;
  }

  /* Generate a rolling session summary with the model when compaction is
   * about to trigger and the stored summary is missing or leaves a gap
   * (>8 uncovered head messages). Best-effort: any failure falls back to the
   * truncation summary in compactHistory (which never drops messages). */
  async function ensureSessionSummary(session, model, modelMeta, emit, runId) {
    try {
      const msgs = (session.messages || []).filter((m) => m.role === 'user' || m.role === 'assistant');
      const headCount = Math.max(0, msgs.length - 12);
      const covered = session.summary && typeof session.summary.coversCount === 'number' ? session.summary.coversCount : 0;
      // Regenerate when the summary leaves a real gap (>8 uncovered head
      // messages). Smaller gaps are covered verbatim by compactHistory, so
      // freshness is an economy heuristic now, not a correctness one.
      if (session.summary && session.summary.text && headCount - covered <= 8) return;
      const head = msgs.slice(0, headCount).map((m) => (m.role === 'user' ? 'User: ' : 'Assistant: ') + String(m.content || '').slice(0, 1200)).join('\n');
      if (!head.trim()) return;
      const meta = modelMeta || (model ? await modelMetaFor(model) : null);
      const adapter = providers.adapterForModel(model || DEFAULT_MODEL, meta);
      const res = await adapter.stream({
        model: model || DEFAULT_MODEL, modelMeta: meta,
        system: 'Summarize this coding conversation into a compact briefing for continued work: goals, decisions, files changed, current state, open threads. Max ~400 words. No preamble.',
        messages: [{ role: 'user', content: head }],
        maxTokens: 900,
        onDelta: () => {},
      });
      const text = String(res.content || '').trim();
      if (!text) return;
      sessions.setSummary(session.id, { text: text.slice(0, 6000), at: Date.now(), coversCount: headCount, model: model || DEFAULT_MODEL });
      emit({ type: 'session-summary-updated', runId, coversCount: headCount, tokens: res.usage && res.usage.total_tokens });
    } catch (_) { /* truncation fallback in compactHistory */ }
  }

  async function startRun(body, internal = {}) {
    const runId = 'run-' + (++runSeq) + '-' + Date.now().toString(36);
    if (internal.taskRunId) scheduledRuns.set(runId, internal.taskRunId);
    const controller = new AbortController();
    const startedAt = Date.now();
    runs.set(runId, { controller, startedAt, lastEventAt: startedAt, mode: null, engine: null });
    const emit = emitFor(runId);

    // Server-side normalization (guide: permission behavior enforced server-side,
    // never silently: unknown engines are rejected, unknown modes coerce to
    // the *safest* interpretation and are echoed as effective values).
    const requestedEngine = String(body.engine || 'api').toLowerCase();
    const engine = ['api', 'cli'].includes(requestedEngine) ? requestedEngine : null;
    const requestedMode = String(body.mode || 'agent').toLowerCase();
    const KNOWN_MODES = ['plan', 'agent', 'accept', 'yolo', 'swarm', 'orchestrator'];
    const mode = KNOWN_MODES.includes(requestedMode) ? requestedMode : 'agent';
    { const rec = runs.get(runId); if (rec) { rec.mode = mode; rec.engine = engine; rec.model = body.model || null; } }
    if (!engine) {
      runs.delete(runId);
      emit({ type: 'run-error', runId, error: 'Unknown engine "' + requestedEngine + '" (expected "api" or "cli")', errorCode: 'capability' });
      return { runId, error: 'unknown engine' };
    }
    const root = (body.root && fs.existsSync(body.root)) ? path.resolve(body.root) : ROOT;
    const model = body.model || undefined;
    const prompt = String(body.prompt || '');
    // Semantic prompt bound: the transport cap (25 MB) is far above any real
    // prompt; an unbounded prompt would be persisted into session history
    // verbatim and blow the context budget silently. Reject pre-append.
    const PROMPT_CAP = 200000;
    if (prompt.length > PROMPT_CAP) {
      runs.delete(runId);
      emit({ type: 'run-error', runId, error: 'Prompt too large (' + prompt.length + ' chars > ' + PROMPT_CAP + ' cap). Send it in parts or as a file reference.', errorCode: 'capability' });
      return { runId, error: 'prompt too large' };
    }
    const sessionId = body.sessionId || null;
    const session = sessionId ? sessions.get(sessionId) : null;
    const snapshot = body.snapshot || null;
    // History compaction: rolling summary + tail when the session is long.
    // Generates a model summary when missing/stale (best-effort; truncation fallback).
    let history = session ? session.messages : (body.history || []);
    if (!session && Array.isArray(history)) {
      // Client-supplied history (no session): bound count + per-message size
      // with explicit markers — never silently reshape the client's context.
      history = history.slice(-200).map((m) => {
        const c = String((m && m.content) || '');
        return { role: (m && m.role) || 'user', content: c.length > 20000 ? c.slice(0, 20000) + '\n[…truncated ' + (c.length - 20000) + ' chars…]' : c };
      });
    }
    if (session && session.messages && session.messages.length > 14 && engine !== 'cli') {
      await ensureSessionSummary(session, model, body.modelMeta, emit, runId);
      history = sessions.compactHistory(session, 12);
    }
    if (session) sessions.append(session.id, { role: 'user', content: prompt, ts: Date.now(), mode });
    const timelineBuffer = [];
    const onTimeline = (evt) => {
      timelineBuffer.push(evt);
      if (session) sessions.appendTimeline(session.id, [evt]);
    };
    // Checkpoint sink: record first-touch file states for revert.
    const checkpointSink = (rid, files) => {
      try {
        const cp = staging.createCheckpoint(root, rid, files);
        if (session) sessions.addCheckpointRef(session.id, cp.id);
        emit({ type: 'checkpoint-created', runId: rid, checkpointId: cp.id, files: files.map((f) => f.path) });
      } catch (_) {}
    };
    emit({
      type: 'run-start', runId, engine, mode,
      requestedMode: requestedMode !== mode ? requestedMode : undefined,
      model: model || null, sessionId, source: body.source || 'web',
      permissionNote: engine === 'cli'
        ? 'CLI headless runs require --yolo for edits/shell (mode "' + mode + '" maps to --yolo flags); the gated API engine is the default.'
        : mode === 'yolo' ? 'YOLO: edits and shell auto-apply without approval.'
        : mode === 'accept' ? 'Accept mode: edits and shell commands auto-apply without approval (same effect as YOLO for execution; differs only in scoping intent).'
        : null,
    });

    const finish = (finalText) => {
      if (session && finalText) sessions.append(session.id, { role: 'assistant', content: finalText, ts: Date.now() });
      runs.delete(runId);
    };

    (async () => {
      try {
        if (engine === 'cli') {
          // CLI parity: track tool-starts so we can (a) close them with a
          // synthetic tool-end (cli.js emits starts only — live cards would
          // spin forever) and (b) persist tool/outcome entries to the
          // session timeline for restored-session fidelity.
          const openCliTools = new Map();
          const cliEmit = (evt) => {
            if (evt.type === 'tool-start' && evt.source === 'cli') {
              openCliTools.set(String(evt.id), evt);
              onTimeline({ type: 'tool-start', id: evt.id, name: evt.name, source: 'cli' });
            }
            emit(evt);
          };
          const closeCliTools = (ok) => {
            for (const [id, t] of openCliTools) {
              const end = { type: 'tool-end', id, name: t.name, source: 'cli', resultPreview: ok ? '(cli reported completion)' : '(cli run failed)' };
              onTimeline(end);
              emit({ ...end, runId });
            }
            openCliTools.clear();
          };
          const r = await cli.runPrint({
            prompt, cwd: root, model, mode, maxTurns: body.maxTurns || 100,
            resumeId: body.resumeId || (session && session.cliSessionId) || undefined,
            continueLast: !!body.continueLast && !body.resumeId,
            forkSession: !!body.forkSession,
            effort: body.effort, signal: controller.signal, emit: cliEmit,
          });
          const text = (r.result && r.result.finalText) || '';
          if (session && r.result && r.result.sessionId) { session.cliSessionId = r.result.sessionId; sessions.persist(root); }
          if (r.spawnError) {
            closeCliTools(false);
            emit({ type: 'run-error', runId, error: 'Failed to launch command-code CLI: ' + r.spawnError, errorCode: 'launch' });
            onTimeline({ type: 'run-error', error: 'Failed to launch command-code CLI: ' + r.spawnError, code: 'launch' });
          } else if (controller.signal.aborted) {
            // User pressed stop: aborted terminal, not a "finished" lie.
            closeCliTools(false);
            emit({ type: 'run-aborted', runId });
            onTimeline({ type: 'run-aborted' });
          } else {
            const ok = r.code === 0 && (!r.result || r.result.subtype !== 'error');
            closeCliTools(ok);
            const usage = r.result ? cli.normalizeCliUsage(r.result.usage) : null;
            if (!ok) {
              // Failed CLI run (nonzero exit / error subtype): run-error with
              // the evidence attached — never a clean run-done masquerade.
              const failMsg = 'CLI run failed (exit ' + r.code + (r.result && r.result.subtype ? ', subtype ' + r.result.subtype : '') + ')' + (r.result && r.result.error ? ': ' + String(r.result.error).slice(0, 300) : '');
              emit({ type: 'run-error', runId, error: failMsg, errorCode: 'cli-failed', code: r.code, subtype: r.result && r.result.subtype });
              onTimeline({ type: 'run-error', error: failMsg, code: 'cli-failed' });
            } else {
              emit({ type: 'run-done', runId, engine: 'cli', code: r.code, subtype: r.result && r.result.subtype, usage, durationMs: r.result && r.result.durationMs });
              onTimeline({ type: 'run-done', engine: 'cli', code: r.code, subtype: r.result && r.result.subtype, usage, turns: 0, changedFiles: [] });
            }
          }
          finish(text);
        } else if (mode === 'swarm') {
          const modelMeta = body.modelMeta || (model ? await modelMetaFor(model, !!body.preferResponses) : null);
          const runSwarm = (internal && internal.runSwarm) || opts.runSwarm || swarm.runSwarm;
          const r = await runSwarm({ runId, sessionId, root, model: model || DEFAULT_MODEL, modelMeta, goal: prompt, emit, signal: controller.signal, concurrency: body.concurrency || 3, maxTurns: body.maxTurns || 20, onTimeline });
          finish('Swarm finished (' + (r.tasks || 0) + ' workers).');
        } else if (mode === 'orchestrator') {
          const modelMeta = body.modelMeta || (model ? await modelMetaFor(model, !!body.preferResponses) : null);
          const runOrchestrator = (internal && internal.runOrchestrator) || opts.runOrchestrator || swarm.runOrchestrator;
          const r = await runOrchestrator({ runId, sessionId, root, model: model || DEFAULT_MODEL, modelMeta, goal: prompt, emit, signal: controller.signal, maxTurns: body.maxTurns || 20, useWorktree: !!body.worktree, onTimeline });
          finish('Orchestrator finished (' + (r.stages || 0) + ' stages).');
        } else {
          const modelMeta = body.modelMeta || (model ? await modelMetaFor(model, !!body.preferResponses) : null);
          const runAgent = (internal && internal.runAgent) || opts.runAgent || agent.runAgent;
          const r = await runAgent({ runId, sessionId, root, model: model || DEFAULT_MODEL, modelMeta, mode, prompt, history, snapshot, emit, signal: controller.signal, maxTurns: body.maxTurns || 25, onTimeline, checkpointSink });
          finish(r.text || '');
        }
      } catch (e) {
        emit({ type: 'run-error', runId, error: String(e && e.message || e) });
        finish('');
      }
    })();

    return { runId };
  }

  /* Phase C: correlate Swarm/Orchestrator child events (workers/stages) to
   * the durable run record. Each child carries its own status, timing,
   * changed-file count, worktree branch and error; the review snapshot is
   * stored separately for manual merge/review. */
  function updateScheduledChildren(taskRunId, evt) {
    const run = taskStore.getRun(taskRunId);
    if (!run) return false;
    const children = Array.isArray(run.children) ? run.children.map((c) => ({ ...c })) : [];
    const idx = Number.isFinite(Number(evt.index)) ? Math.floor(Number(evt.index)) : 0;
    const ensure = (kind) => {
      let c = children.find((x) => x.index === idx && x.kind === kind);
      if (!c) {
        c = { index: idx, kind, title: '', status: 'pending', startedAt: null, finishedAt: null, changedFiles: 0, error: null, worktree: null };
        children.push(c);
      }
      return c;
    };
    if (evt.type === 'swarm-plan' || evt.type === 'orch-plan') {
      const kind = evt.type === 'swarm-plan' ? 'worker' : 'stage';
      const list = evt.type === 'swarm-plan' ? (evt.tasks || []) : (evt.stages || []);
      const fresh = list.slice(0, 32).map((t, i) => ({
        index: Number.isFinite(Number(t && t.index)) ? Math.floor(Number(t.index)) : i,
        kind,
        title: String(t && t.title || '').slice(0, 200),
        status: 'pending', startedAt: null, finishedAt: null, changedFiles: 0, error: null, worktree: null,
      }));
      taskStore.updateRun(taskRunId, { children: fresh, permissionNote: evt.permissionNote || run.permissionNote || null });
      return true;
    }
    if (evt.type === 'swarm-start') {
      taskStore.updateRun(taskRunId, { isolated: !!evt.isolated, permissionNote: evt.permissionNote || null });
      return true;
    }
    if (evt.type === 'swarm-worktree-error' || evt.type === 'orch-worktree-error') {
      const c = ensure(evt.type === 'swarm-worktree-error' ? 'worker' : 'stage');
      c.error = String(evt.error || 'worktree error').slice(0, 300);
      taskStore.updateRun(taskRunId, { children });
      return true;
    }
    if (evt.type === 'swarm-task-start' || evt.type === 'orch-stage-start') {
      const c = ensure(evt.type === 'swarm-task-start' ? 'worker' : 'stage');
      c.status = 'running';
      c.startedAt = c.startedAt || Date.now();
      if (!c.title) c.title = String(evt.title || '').slice(0, 200);
      if (evt.worktree && typeof evt.worktree === 'object' && evt.worktree.branch) c.worktree = { branch: String(evt.worktree.branch).slice(0, 200) };
      taskStore.updateRun(taskRunId, { children });
      return true;
    }
    if (evt.type === 'swarm-task-done' || evt.type === 'orch-stage-done') {
      const c = ensure(evt.type === 'swarm-task-done' ? 'worker' : 'stage');
      c.status = evt.ok ? 'done' : (evt.cancelled ? 'cancelled' : 'failed');
      c.finishedAt = Date.now();
      if (evt.error) c.error = String(evt.error).slice(0, 300);
      if (Array.isArray(evt.changedFiles)) c.changedFiles = evt.changedFiles.length;
      if (evt.usage && typeof evt.usage === "object") {
        const u = evt.usage;
        const tk = Number(u.totalTokens != null ? u.totalTokens : (u.total_tokens != null ? u.total_tokens : (Number(u.prompt_tokens || 0) + Number(u.completion_tokens || 0))));
        if (Number.isFinite(tk) && tk >= 0) c.usageTokens = (Number(c.usageTokens) || 0) + tk;
      }
      taskStore.updateRun(taskRunId, { children });
      return true;
    }
    if (evt.type === 'swarm-review' && evt.review && Array.isArray(evt.review.workers)) {
      taskStore.updateRun(taskRunId, {
        review: {
          workers: evt.review.workers.slice(0, 32).map((w, i) => ({
            index: Number.isFinite(Number(w && w.index)) ? Math.floor(Number(w.index)) : i,
            title: String(w && w.title || '').slice(0, 200),
            ok: !!(w && w.ok),
            changedFiles: Array.isArray(w && w.changedFiles) ? w.changedFiles.length : (Number(w && w.changedFiles) || 0),
          })),
        },
      });
      return true;
    }
    return false;
  }

  function finalizeChildren(taskRunId, status) {
    const r = taskStore.getRun(taskRunId);
    if (!r || !Array.isArray(r.children) || !r.children.length) return [];
    return r.children.map((c) => (['pending', 'running'].includes(c.status)
      ? { ...c, status, finishedAt: c.finishedAt || Date.now(), error: status === 'failed' ? (c.error || 'run failed') : c.error }
      : c));
  }

  function handleScheduledRunEvent(engineRunId, evt) {
    const taskRunId = scheduledRuns.get(engineRunId);
    if (!taskRunId) return;
    const run = taskStore.getRun(taskRunId);
    if (!run) { scheduledRuns.delete(engineRunId); return; }
    const task = taskStore.getTask(run.taskId);
    if (evt.type === 'run-start') {
      taskStore.setRunStatus(taskRunId, 'running', { engineRunId, sessionId: evt.sessionId });
      if (task) taskStore.setTaskStatus(task.id, 'running');
      broadcast('agent-event', { type: 'task-updated', taskId: run.taskId, runId: taskRunId, engineRunId, status: 'running' });
      return;
    }
    if (updateScheduledChildren(taskRunId, evt)) {
      broadcast('agent-event', { type: 'task-updated', taskId: run.taskId, runId: taskRunId, engineRunId, status: taskStore.getRun(taskRunId)?.status });
      return;
    }
    if (evt.type === 'run-done') {
      taskStore.setRunStatus(taskRunId, 'done', {
        engineRunId, sessionId: evt.sessionId, usage: evt.usage || null,
        children: finalizeChildren(taskRunId, 'done'), review: evt.review || null,
      });
      if (task) taskStore.setTaskStatus(task.id, 'done');
    } else if (evt.type === 'run-error') {
      taskStore.setRunStatus(taskRunId, 'failed', {
        engineRunId, failureReason: String(evt.error || 'run failed'),
        children: finalizeChildren(taskRunId, 'failed'), review: evt.review || null,
      });
      if (task) taskStore.setTaskStatus(task.id, 'failed');
    } else if (evt.type === 'run-aborted') {
      taskStore.setRunStatus(taskRunId, 'cancelled', { engineRunId, children: finalizeChildren(taskRunId, 'cancelled') });
      if (task && task.status !== 'done') taskStore.setTaskStatus(task.id, 'cancelled');
    } else return;

    scheduledRuns.delete(engineRunId);
    broadcast('agent-event', { type: 'task-updated', taskId: run.taskId, runId: taskRunId, engineRunId, status: taskStore.getRun(taskRunId)?.status });
    queueMicrotask(() => pumpTaskQueue());
  }

  function pumpTaskQueue() {
    if (schedulerPumping) return;
    schedulerPumping = true;
    try {
      scheduler.blockFailedDependents();
      const next = scheduler.nextQueuedRun({
        tasks: taskStore.listTasks(),
        runs: taskStore.listRuns(),
        activeRuns: scheduledRuns.size,
        concurrency: 1,
      });
      if (next.action !== 'dispatch') return;
      const { run, task } = next;
      if (run.engine !== 'api' || !['plan', 'agent', 'swarm', 'orchestrator'].includes(run.mode)) {
        const reason = 'Cockpit queue dispatches the app-owned API engine in Plan, Agent, Swarm or Orchestrator mode (CLI/YOLO remain separate).';
        taskStore.setRunStatus(run.id, 'failed', { failureReason: reason });
        taskStore.setTaskStatus(task.id, 'failed');
        broadcast('agent-event', { type: 'task-updated', taskId: task.id, runId: run.id, status: 'failed', error: reason });
        queueMicrotask(() => pumpTaskQueue());
        return;
      }
      // Budget gate: when a threshold is configured and leaf usage has reached
      // it, stop dispatching until the user confirms. The queue is not
      // destroyed — the run stays queued and resumes after confirmation.
      const bud = taskStore.getBudget();
      if (bud.thresholdTokens > 0 && !bud.confirmed) {
        const totalTokens = usageSummary().total.totalTokens;
        if (totalTokens >= bud.thresholdTokens) {
          if (!budgetPaused) {
            budgetPaused = true;
            broadcast('agent-event', {
              type: 'budget-paused', taskId: task.id, runId: run.id,
              totalTokens, thresholdTokens: bud.thresholdTokens,
            });
          }
          return;
        }
      }
      const session = sessions.newSession(ROOT, { title: 'Cockpit: ' + (task.title || task.goal).slice(0, 100), mode: run.mode, model: run.model });
      taskStore.setRunStatus(run.id, 'starting', { sessionId: session.id });
      // Phase E: seed the run's working memory with the task goal (secret-filtered on write).
      try { workingMemory.append(run.id, { kind: 'fact', source: 'scheduler', text: 'Task goal: ' + task.goal, taskId: task.id }); } catch (_) {}
      try {
        const acceptance = (task.acceptanceCriteria || []).filter(Boolean);
        const prompt = acceptance.length
          ? task.goal + '\n\nAcceptance criteria:\n' + acceptance.map((item) => '- ' + item).join('\n')
          : task.goal;
        const started = startRun({ engine: 'api', mode: run.mode, prompt, model: run.model || undefined, sessionId: session.id, source: 'cockpit' }, { taskRunId: run.id });
        Promise.resolve(started).then((r) => {
          if (r && r.error && scheduledRuns.size && taskStore.getRun(run.id)?.status === 'starting') {
            scheduledRuns.delete(r.runId);
            taskStore.setRunStatus(run.id, 'failed', { failureReason: r.error });
            taskStore.setTaskStatus(task.id, 'failed');
            broadcast('agent-event', { type: 'task-updated', taskId: task.id, runId: run.id, status: 'failed', error: r.error });
            queueMicrotask(() => pumpTaskQueue());
          }
        }).catch((e) => {
          scheduledRuns.delete([...scheduledRuns.entries()].find(([, id]) => id === run.id)?.[0]);
          taskStore.setRunStatus(run.id, 'failed', { failureReason: String(e && e.message || e) });
          taskStore.setTaskStatus(task.id, 'failed');
          broadcast('agent-event', { type: 'task-updated', taskId: task.id, runId: run.id, status: 'failed' });
          queueMicrotask(() => pumpTaskQueue());
        });
      } catch (e) {
        for (const [engineId, id] of scheduledRuns) if (id === run.id) scheduledRuns.delete(engineId);
        taskStore.setRunStatus(run.id, 'failed', { failureReason: String(e && e.message || e) });
        taskStore.setTaskStatus(task.id, 'failed');
        broadcast('agent-event', { type: 'task-updated', taskId: task.id, runId: run.id, status: 'failed' });
        queueMicrotask(() => pumpTaskQueue());
      }
    } finally {
      schedulerPumping = false;
    }
  }

  function cancelRun(runId) {
    const r = runs.get(runId);
    if (r) { try { r.controller.abort(); } catch (_) {} return true; }
    return false;
  }
  function listRuns() {
    return [...runs.entries()].map(([runId, r]) => ({
      runId, mode: r.mode || null, engine: r.engine || null,
      startedAt: r.startedAt || null, lastEventAt: r.lastEventAt || r.startedAt || null,
      ageMs: r.startedAt ? Date.now() - r.startedAt : 0,
      idleMs: r.lastEventAt ? Date.now() - r.lastEventAt : 0,
    }));
  }
  /* Stale-run sweep: a run whose stream hangs (TCP stall, wedged provider)
   * parks forever otherwise — no events, no terminal state, immortal entry.
   * Runs silent for > CC_RUN_STALE_MS (default 30 min, 0 disables) are
   * aborted through the normal signal path (run-aborted surfaces).
   * Approval-parked runs are EXEMPT: silence while waiting on a human is
   * by design, and the broker's own expiry (round 98) bounds them — the
   * sweep must not pre-empt a pending decision. */
  function runStaleMs() {
    const v = Number(process.env.CC_RUN_STALE_MS);
    return Number.isFinite(v) && v >= 0 ? v : 30 * 60 * 1000;
  }
  function sweepStaleRuns() {
    const limit = runStaleMs();
    if (!limit) return 0;
    const now = Date.now();
    let parkedRunIds = null;
    try { parkedRunIds = new Set(agent.listPendingApprovals().map((p) => p.runId)); } catch (_) {}
    let aborted = 0;
    for (const [runId, r] of runs) {
      if (parkedRunIds && parkedRunIds.has(runId)) continue; // waiting on a human — not stuck
      if (r.lastEventAt && now - r.lastEventAt > limit) {
        try { r.controller.abort(); } catch (_) {}
        const rec = runs.get(runId);
        if (rec) rec.lastEventAt = now; // one-shot: don't re-abort every tick
        aborted++;
      }
    }
    return aborted;
  }
  const staleTimer = setInterval(() => { sweepStaleRuns(); }, 60000);
  if (staleTimer.unref) staleTimer.unref();

  /* ---------------- static ---------------- */
  const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.woff2': 'font/woff2' };
  // Defense-in-depth for both shells (loopback-only already bounds risk):
  // bundled assets only, no objects/frames, inline styles allowed because
  // CodeMirror/xterm inject <style> at runtime. Scripts are external files
  // in both shells, so script-src 'self' needs no unsafe-inline.
  const SECURITY_HEADERS = {
    'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'",
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  };
  // Conditional GET support for static files (round 198): browsers send
  // If-Modified-Since on revalidation once we emit Last-Modified; honor it
  // at second granularity (HTTP-date precision).
  function notModified(req, mtime) {
    const ims = req && req.headers && req.headers['if-modified-since'];
    if (!ims) return false;
    const t = Date.parse(ims);
    if (Number.isNaN(t)) return false;
    return Math.floor(mtime.getTime() / 1000) <= Math.floor(t / 1000);
  }
  function serveStatic(req, reqPath, res) {
    let rel;
    try { rel = reqPath === '/' ? 'index.html' : decodeURIComponent(reqPath.slice(1)); }
    catch (_) { return sendError(res, 400, 'bad path encoding'); }
    if (!rel) rel = 'index.html';
    // NUL bytes make path.join throw TypeError (500 via catch-all) — reject
    // them as the bad paths they are, before any fs call.
    if (rel.includes('\0')) return sendError(res, 400, 'bad path');
    const distDir = path.join(APP_DIR, 'dist');
    const pubDir = path.join(APP_DIR, 'public');
    // Prefer the Vite build output; fall back to the legacy public/ shell.
    let abs = path.join(distDir, rel);
    if (!abs.startsWith(distDir)) return sendError(res, 403, 'forbidden');
    fs.stat(abs, (err, st) => {
      if (err || !st.isFile()) {
        const pubAbs = path.join(pubDir, rel);
        if (pubAbs.startsWith(pubDir)) {
          fs.stat(pubAbs, (e2, st2) => {
            if (!e2 && st2.isFile()) {
              const et2 = MIME[path.extname(pubAbs)] || 'application/octet-stream';
              const lm2 = st2.mtime.toUTCString();
              if (notModified(req, st2.mtime)) { res.writeHead(304, { 'Cache-Control': 'no-cache', 'Last-Modified': lm2, ...SECURITY_HEADERS }); return res.end(); }
              res.writeHead(200, { 'Content-Type': et2, 'Cache-Control': 'no-cache', 'Last-Modified': lm2, ...SECURITY_HEADERS });
              fs.createReadStream(pubAbs).pipe(res);
              return;
            }
            const idxDist = path.join(distDir, 'index.html');
            const idxPub = path.join(pubDir, 'index.html');
            const idx = fs.existsSync(idxDist) ? idxDist : idxPub;
            fs.readFile(idx, (e3, data) => {
              if (e3) return sendError(res, 404, 'not found');
              res.writeHead(200, { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-cache', ...SECURITY_HEADERS }); res.end(data);
            });
          });
          return;
        }
        return sendError(res, 403, 'forbidden');
      }
      const et = MIME[path.extname(abs)] || 'application/octet-stream';
      // Vite content-hashed assets (/assets/<name>-<hash>.js|css) are immutable
      // by URL — cache them hard. Everything else (index.html, unhashed files)
      // must revalidate so upgrades never serve a stale shell.
      const cacheCtl = rel.startsWith('assets/') ? 'public, max-age=31536000, immutable' : 'no-cache';
      const lm = st.mtime.toUTCString();
      if (notModified(req, st.mtime)) { res.writeHead(304, { 'Cache-Control': cacheCtl, 'Last-Modified': lm, ...SECURITY_HEADERS }); return res.end(); }
      res.writeHead(200, { 'Content-Type': et, 'Cache-Control': cacheCtl, 'Last-Modified': lm, ...SECURITY_HEADERS });
      fs.createReadStream(abs).pipe(res);
    });
  }

  /* ---------------- router (closure over ROOT) ---------------- */
  async function route(req, res) {
    const url = new URL(req.url, 'http://localhost');
    const p = url.pathname;
    const q = url.searchParams;

    // Method discipline (round 196): the API speaks GET/HEAD/POST/PUT/DELETE.
    // Anything else (OPTIONS/TRACE/PATCH/...) is rejected here instead of
    // falling through method-less read routes or the 404 tail.
    if (p.startsWith('/api/') && !['GET', 'HEAD', 'POST', 'PUT', 'DELETE'].includes(req.method)) {
      return sendError(res, 405, 'method not allowed');
    }
    // HEAD is GET without a body (round 197): normalize so every GET read
    // route answers HEAD identically (Node suppresses the body on the wire).
    // Mutations compare POST/PUT/DELETE literally and stay unreachable.
    if (req.method === 'HEAD') req.method = 'GET';

    // CSRF choke point: all mutating API calls must be same-origin/loopback
    // or origin-less (native clients, curl, tests).
    if (p.startsWith('/api/') && req.method !== 'GET' && req.method !== 'HEAD') {
      if (!requireOrigin(req, res)) return;
      // Token-mode backstop (round 145): when CC_UI_TOKEN is configured,
      // EVERY mutation requires it — not just the routes that remember to
      // call requireAuth. Origin-less local processes otherwise bypass the
      // token entirely on routes that forgot. Per-route checks remain as
      // they were; this makes the policy structural, not per-route memory.
      if (apiToken && !authorized(req)) return sendError(res, 401, 'unauthorized — set X-CC-Token');
    }

    if (p === '/api/events' && req.method === 'GET') {
      // The event bus is the richest sensitive read there is (tool results,
      // edit diffs, approval payloads) — it must honor the token like every
      // other sensitive read. EventSource sends ?token= (it cannot set
      // headers); authorized() accepts both. Round-29 sensitive-read gating
      // missed this route.
      if (!requireAuth(req, res)) return;
      return handleSse(req, res);
    }
    if (p === '/api/health') return sendJson(res, 200, { ok: true, root: ROOT, time: Date.now() });
    if (p === '/api/status') {
      const [cliStatus, version] = await Promise.all([cli.getStatus(ROOT), cli.getVersion()]);
      return sendJson(res, 200, { cli: cliStatus, version, root: ROOT, apiKey: !!providers.ccApiKey(), defaultModel: DEFAULT_MODEL, telegram: telegramState(), authRequired: !!apiToken, riskScoring: process.env.CC_RISK_SCORING === '1' });
    }
    if (p === '/api/models') {
      // Per-source error text rides in a 200 body — sanitize like sendError
      // (round 178): no absolute paths, capped length.
      const sanitizeErrText = (reason) => String(reason && reason.message || reason || 'failed')
        .replace(/'([A-Za-z]:\\[^']+)'/g, (m, pp) => "'" + pp.split(/[\\/]/).pop() + "'")
        .replace(/'(\/[^']+)'/g, (m, pp) => "'" + pp.split('/').pop() + "'")
        .slice(0, 200);
      // 60s TTL cache: the merged catalog costs a CLI spawn + a network
      // call per fetch; partial failures are reported per-source (never a
      // silently-shrunk picker), and a failed refresh serves stale data
      // labeled as such instead of an empty catalog.
      const now = Date.now();
      if (modelsCache && now - modelsCache.at < 60000) return sendJson(res, 200, { ...modelsCache.body, cached: true });
      const [fromCli, fromApi] = await Promise.allSettled([cli.listModelsCli(ROOT), providers.commandcodeAdapter.listModels()]);
      const cliModels = fromCli.status === 'fulfilled' ? fromCli.value : [];
      const apiModels = fromApi.status === 'fulfilled' ? fromApi.value : [];
      const sources = {
        cli: fromCli.status === 'fulfilled' ? { ok: true, count: cliModels.length } : { ok: false, error: String(fromCli.reason && fromCli.reason.message || fromCli.reason || 'failed').slice(0, 200) },
        api: fromApi.status === 'fulfilled' ? { ok: true, count: apiModels.length } : { ok: false, error: String(fromApi.reason && fromApi.reason.message || fromApi.reason || 'failed').slice(0, 200) },
      };
      if (!cliModels.length && !apiModels.length && modelsCache) {
        return sendJson(res, 200, { ...modelsCache.body, cached: true, stale: true, sources });
      }
      const byId = new Map();
      for (const m of cliModels) byId.set(m.id, { ...m, sources: ['cli'] });
      for (const m of apiModels) {
        const ex = byId.get(m.id);
        if (ex) { ex.sources = [...new Set([...ex.sources, 'api'])]; ex.endpoints = m.endpoints; }
        else byId.set(m.id, { id: m.id, sources: ['api'], endpoints: m.endpoints });
      }
      const body = { models: [...byId.values()], cliCount: cliModels.length, apiCount: apiModels.length, defaultModel: DEFAULT_MODEL, sources };
      // Cache only a full-success merge: a partial catalog (one source down)
      // is served fresh so the next request retries instead of sticking for
      // the whole TTL. (Both-empty never reaches here — stale path above.)
      if (sources.cli.ok && sources.api.ok) modelsCache = { at: now, body };
      return sendJson(res, 200, body);
    }
    if (p === '/api/workspace' && req.method === 'GET') {
      const wt = wsapi.walkTreeWithStats(ROOT);
      return sendJson(res, 200, { root: ROOT, tree: wt.tree, treeTruncated: wt.truncated, treeNodes: wt.nodes, name: path.basename(ROOT) });
    }
    if (p === '/api/workspace' && req.method === 'POST') {
      if (!requireAuth(req, res)) return;
      const body = await readBody(req);
      const target = path.resolve(String(body.path || ''));
      if (!fs.existsSync(target) || !fs.statSync(target).isDirectory()) return sendError(res, 400, 'directory does not exist: ' + target);
      ROOT = target;
      sessions.load(ROOT);
  staging.attachRoot(ROOT);
      taskStore.attachRoot(ROOT);
      contextSnapshots.attachRoot(ROOT);
  workingMemory.attachRoot(ROOT);
      purgeReplay();
      broadcast('workspace-changed', { root: ROOT });
      const wt = wsapi.walkTreeWithStats(ROOT);
      return sendJson(res, 200, { root: ROOT, tree: wt.tree, treeTruncated: wt.truncated, treeNodes: wt.nodes, name: path.basename(ROOT) });
    }
    if (p === '/api/files') {
      const rel = q.get('path') || '';
      try { return sendJson(res, 200, wsapi.readFile(ROOT, rel)); }
      catch (e) {
        const msg = String(e && e.message || e);
        const code = /ENOENT|no such file/i.test(msg) ? 404 : 400;
        return sendError(res, code, msg);
      }
    }
    if (p === '/api/files/range') {
      const rel = q.get('path') || '';
      try { return sendJson(res, 200, wsapi.readRange(ROOT, rel, Number(q.get('start') || 1), Number(q.get('end') || 0))); }
      catch (e) {
        const msg = String(e && e.message || e);
        const code = /ENOENT|no such file/i.test(msg) ? 404 : 400;
        return sendError(res, code, msg);
      }
    }
    if (p === '/api/files/write' && req.method === 'POST') {
      if (!requireAuth(req, res)) return;
      const body = await readBody(req);
      try {
        // Optimistic-concurrency guard (same pattern as staged applies):
        // when the client supplies baseHash (hash of the content its edit
        // is based on), refuse to clobber a file that changed underneath —
        // e.g. the agent edited it after the tab was opened.
        const abs = safeResolve(ROOT, String(body.path || ''));
        // Manual-write size bound (editor parity, rounds 114–117): the editor
        // whole-loads at most MAX_FILE, so writes above it would create files
        // nothing can reopen editably. 413 with the viable paths named.
        const contentStr = String(body.content == null ? '' : body.content);
        if (Buffer.byteLength(contentStr) > wsapi.MAX_FILE) {
          return sendError(res, 413, 'content exceeds the 2 MB manual-write cap (' + (Buffer.byteLength(contentStr) / 1024).toFixed(0) + ' KB): ' + relOf(ROOT, abs) + '. Use the agent (bash) for bulk writes, or split the file.');
        }
        if (body.createOnly && fs.existsSync(abs)) {
          return sendError(res, 409, 'file already exists: ' + relOf(ROOT, abs));
        }
        if (body.baseHash) {
          // Stream-hash the current file (never whole-load an unbounded file
          // just to compare hashes).
          let curHash = stagingHash('');
          if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
            const crypto = require('crypto');
            const h = crypto.createHash('sha256');
            await new Promise((resolveHash, rejectHash) => {
              const rs = fs.createReadStream(abs);
              rs.on('data', (c) => h.update(c));
              rs.on('end', resolveHash);
              rs.on('error', rejectHash);
            });
            curHash = h.digest('hex').slice(0, 16);
          }
          if (curHash !== String(body.baseHash)) {
            return sendJson(res, 409, { error: 'conflict: ' + relOf(ROOT, abs) + ' changed on disk since you opened it (reload the file before saving)', code: 'conflict', currentHash: curHash });
          }
        }
        const r = wsapi.writeFile(ROOT, body.path, contentStr);
        broadcast('file-changed', { path: r.path, op: 'write' });
        const st = await wsapi.gitStatus(ROOT);
        return sendJson(res, 200, { ...r, git: st });
      } catch (e) { return sendError(res, 400, String(e.message || e)); }
    }
    if (p === '/api/files/diff') {
      const rel = q.get('path') || '';
      try {
        const abs = safeResolve(ROOT, rel);
        // Bounded whole-loads (diff is quadratic in lines): refuse oversized
        // inputs honestly instead of loading/diffing unbounded content.
        // Stat first; the provided-base side is length-checked the same way.
        if (fs.existsSync(abs) && fs.statSync(abs).size > wsapi.MAX_FILE) {
          return sendError(res, 413, 'file too large to diff (' + (fs.statSync(abs).size / 1024).toFixed(0) + ' KB > 2 MB cap): ' + rel + '. Use /api/files/range to inspect windows.');
        }
        const current = fs.existsSync(abs) ? fs.readFileSync(abs, 'utf8') : '';
        const base = q.get('base');
        if (base != null && String(base).length > wsapi.MAX_FILE) {
          return sendError(res, 413, 'provided base exceeds the 2 MB diff cap');
        }
        let other = '';
        // baseKind is explicit provenance: 'provided' | 'head' | 'untracked'
        // (in HEAD's tree? no — legitimately all-new) | 'not-a-repo' |
        // 'unavailable' (git couldn't run — diffing against '' would claim
        // the whole file is new, which is exactly the lie this prevents).
        let baseKind;
        let unavailable = false;
        let error = null;
        if (base != null) { other = String(base); baseKind = 'provided'; }
        else {
          const orig = await wsapi.gitStatus(ROOT);
          if (orig.unavailable) { baseKind = 'unavailable'; unavailable = true; error = orig.error || 'git unavailable'; }
          else if (!orig.repo) { baseKind = 'not-a-repo'; }
          else {
            const { run } = require('./server/helpers');
            const r = await run('git', ['show', 'HEAD:' + relOf(ROOT, abs)], { cwd: ROOT });
            if (r.code === 0 && r.stdout.length > wsapi.MAX_FILE) {
              return sendError(res, 413, 'HEAD version exceeds the 2 MB diff cap: ' + rel);
            }
            if (r.code === 0) { other = r.stdout; baseKind = 'head'; }
            else { baseKind = 'untracked'; }
          }
        }
        const d = diffLines(other, current);
        return sendJson(res, 200, { path: rel, hunks: d.hunks, counts: countChanges(d.hunks), base: baseKind === 'provided' ? 'provided' : 'HEAD', baseKind, unavailable, ...(error ? { error } : {}) });
      } catch (e) { return sendError(res, 400, String(e.message || e)); }
    }
    if (p === '/api/files/search') return sendJson(res, 200, wsapi.searchFiles(ROOT, q.get('q') || '', { limit: 80 }));
    if (p === '/api/files/grep') return sendJson(res, 200, wsapi.grepFiles(ROOT, q.get('q') || '', { limit: 150 }));
    if (p === '/api/files/range') {
      const rel = q.get('path') || '';
      try { return sendJson(res, 200, wsapi.readRange(ROOT, rel, Number(q.get('start') || 1), Number(q.get('end') || 0) || undefined)); }
      catch (e) { return sendError(res, 400, String(e.message || e)); }
    }
    if (p === '/api/files/mkdir' && req.method === 'POST') {
      if (!requireAuth(req, res)) return;
      const body = await readBody(req);
      try {
        const rel = String(body.path || '').trim();
        if (!rel) return sendError(res, 400, 'path required');
        const abs = safeResolve(ROOT, rel);
        if (fs.existsSync(abs) && !fs.statSync(abs).isDirectory()) {
          return sendError(res, 409, 'a file already exists there: ' + relOf(ROOT, abs));
        }
        fs.mkdirSync(abs, { recursive: true });
        broadcast('file-changed', { path: relOf(ROOT, abs), op: 'mkdir' });
        return sendJson(res, 200, { path: relOf(ROOT, abs) });
      } catch (e) { return sendError(res, 400, String(e.message || e)); }
    }
    if (p === '/api/files/delete' && req.method === 'POST') {
      if (!requireAuth(req, res)) return;
      const body = await readBody(req);
      try {
        const r = wsapi.deleteFile(ROOT, body.path);
        broadcast('file-changed', { path: r.path, op: 'delete' });
        return sendJson(res, 200, r);
      }
      catch (e) { return sendError(res, 400, String(e.message || e)); }
    }
    if (p === '/api/files/move' && req.method === 'POST') {
      if (!requireAuth(req, res)) return;
      const body = await readBody(req);
      try {
        const from = String(body.from || '');
        const to = String(body.to || '');
        if (!from || !to) return sendError(res, 400, 'from and to required');
        const toAbs = safeResolve(ROOT, to);
        if (!body.overwrite && fs.existsSync(toAbs)) {
          return sendError(res, 409, 'destination already exists: ' + relOf(ROOT, toAbs) + ' (pass overwrite:true to replace)');
        }
        const r = wsapi.moveFile(ROOT, from, to);
        broadcast('file-changed', { path: r.from, op: 'move-from' });
        broadcast('file-changed', { path: r.to, op: 'move-to' });
        return sendJson(res, 200, r);
      } catch (e) { return sendError(res, 400, String(e.message || e)); }
    }

    /* ---------------- staged edits / checkpoints ---------------- */
    if (p === '/api/stages' && req.method === 'GET') {
      return sendJson(res, 200, { stages: staging.listStages({ status: q.get('status') || undefined, runId: q.get('runId') || undefined }).map(publicStage) });
    }
    const stageMatch = p.match(/^\/api\/stages\/([^/]+)\/(apply|reject|apply-hunks)$/);
    if (stageMatch && req.method === 'POST') {
      if (!requireAuth(req, res)) return;
      const id = decodeURIComponent(stageMatch[1]);
      const action = stageMatch[2];
      const body = await readBody(req).catch(() => ({}));
      try {
        let st;
        if (action === 'apply') {
          const s0 = staging.getStage(id);
          if (!s0) throw new Error('stage not found');
          if (s0.delete) { wsapi.deleteFile(ROOT, s0.path); s0.status = 'applied'; s0.decidedAt = Date.now(); st = s0; }
          else st = staging.applyStage(ROOT, id);
          broadcast('agent-event', { type: 'edit', runId: st.runId, stageId: st.id, path: st.path, before: st.before, after: st.after, hunks: st.hunks, add: st.add, del: st.del, tool: st.tool, appliedVia: 'review' });
          appendStageTimeline(st, { type: 'edit-applied', stageId: st.id, path: st.path, add: st.add, del: st.del, appliedVia: 'review', status: st.status });
        } else if (action === 'reject') {
          st = staging.rejectStage(id);
          broadcast('agent-event', { type: 'edit-rejected', runId: st.runId, stageId: st.id, path: st.path });
          appendStageTimeline(st, { type: 'edit-rejected', stageId: st.id, path: st.path, status: 'rejected' });
        } else {
          st = staging.applyHunks(ROOT, id, body.hunks || []);
          broadcast('agent-event', { type: 'edit', runId: st.runId, stageId: st.id, path: st.path, before: st.before, after: st.appliedText || st.after, hunks: st.hunks, add: st.add, del: st.del, tool: st.tool, appliedVia: 'review-hunks' });
          appendStageTimeline(st, { type: 'edit-applied', stageId: st.id, path: st.path, add: st.add, del: st.del, appliedVia: 'review-hunks', status: st.status });
        }
        return sendJson(res, 200, { stage: publicStage(st) });
      } catch (e) { return sendError(res, 400, String(e.message || e)); }
    }
    if (p === '/api/checkpoints' && req.method === 'GET') {
      return sendJson(res, 200, { checkpoints: staging.listCheckpoints().map((c) => ({ id: c.id, runId: c.runId, createdAt: c.createdAt, files: c.files.map((f) => f.path) })) });
    }
    const cpRestore = p.match(/^\/api\/checkpoints\/([^/]+)\/restore$/);
    if (cpRestore && req.method === 'POST') {
      if (!requireAuth(req, res)) return;
      try {
        const r = staging.restoreCheckpoint(ROOT, decodeURIComponent(cpRestore[1]));
        for (const pth of (r.restored || [])) broadcast('file-changed', { path: pth, op: 'restore' });
        return sendJson(res, 200, r);
      }
      catch (e) { return sendError(res, 400, String(e.message || e)); }
    }

    /* ---------------- context + memory ---------------- */
    if (p === '/api/context/inspect' && req.method === 'POST') {
      // Response carries a system-prompt preview (instructions/memory/open
      // file excerpts) — a sensitive read; gate like /api/memory.
      if (!requireAuth(req, res)) return;
      const body = await readBody(req).catch(() => ({}));
      try {
        const git = await wsapi.gitStatus(ROOT).catch(() => null);
        const built = await contextMod.buildContext({ root: ROOT, prompt: body.prompt || '', snapshot: body.snapshot || null, history: body.history || [], git });
        return sendJson(res, 200, { inspect: built.inspect, systemPreview: built.system.slice(0, 4000), provider: 'commandcode', dataDestination: 'api.commandcode.ai' });
      } catch (e) { return sendError(res, 400, String(e.message || e)); }
    }
    if (p === '/api/memory' && req.method === 'GET') {
      if (!requireAuth(req, res)) return;
      return sendJson(res, 200, { items: memory.allItems(ROOT) });
    }
    if (p === '/api/memory' && req.method === 'POST') {
      if (!requireAuth(req, res)) return;
      const body = await readBody(req);
      try { return sendJson(res, 200, { item: memory.createItem(body.text, body.scope === 'user' ? 'user' : 'project', ROOT, { tags: body.tags || [], source: body.source || 'manual', provenance: body.provenance || 'user' }) }); }
      catch (e) { return sendError(res, 400, String(e.message || e)); }
    }
    /* ---------------- Cockpit Phase G: typed workflows + audit ------------ */
    if (p === '/api/workflows' && req.method === 'GET') {
      return sendJson(res, 200, { workflows: workflows.listWorkflows() });
    }
    if (p === '/api/workflows' && req.method === 'POST') {
      if (!requireAuth(req, res)) return;
      const body = await readBody(req);
      try { return sendJson(res, 200, await runWorkflow(String(body.id || ''), body.inputs || {})); }
      catch (e) { return sendError(res, 400, String(e.message || e)); }
    }
    if (p === '/api/audit' && req.method === 'GET') {
      if (!requireAuth(req, res)) return;
      return sendJson(res, 200, { entries: audit.list({ limit: Number(q.get('limit') || 100), kind: q.get('kind') || null, since: q.get('since') || null }) });
    }
    /* ---------------- Cockpit Phase F: memory v2 + measured retrieval ------
     * Typed, evidence-backed records with candidate review, supersession,
     * feedback and export/rollback; lexical BM25 retrieval with explainable
     * reasons and abstention, measured against the optional index. All
     * routes are auth-gated (memory content is sensitive). */
    if (p === '/api/memory/v2' && req.method === 'GET') {
      if (!requireAuth(req, res)) return;
      const includeSuperseded = q.get('includeSuperseded') === '1';
      return sendJson(res, 200, {
        version: memoryV2.STORE_VERSION,
        items: memoryV2.allItems(ROOT, { includeSuperseded }),
        candidates: memoryV2.listCandidates(ROOT, { status: q.get('status') || null }),
        migration: { log: memoryV2.migrationLogPath('project', ROOT), backup: memoryV2.backupPath('project', ROOT) },
      });
    }
    if (p === '/api/memory/v2/items' && req.method === 'POST') {
      if (!requireAuth(req, res)) return;
      const body = await readBody(req);
      try { return sendJson(res, 200, { item: memoryV2.createItem(body.text, body.scope, ROOT, body) }); }
      catch (e) { return sendError(res, 400, String(e.message || e)); }
    }
    if (p === '/api/memory/v2/candidates' && req.method === 'GET') {
      if (!requireAuth(req, res)) return;
      return sendJson(res, 200, { candidates: memoryV2.listCandidates(ROOT, { status: q.get('status') || null }) });
    }
    if (p === '/api/memory/v2/candidates' && req.method === 'POST') {
      if (!requireAuth(req, res)) return;
      const body = await readBody(req);
      try { return sendJson(res, 200, { ok: true, ...memoryV2.addCandidate(body.text, body.scope, ROOT, body) }); }
      catch (e) { return sendError(res, 400, String(e.message || e)); }
    }
    if (p === '/api/memory/v2/retrieve' && req.method === 'GET') {
      if (!requireAuth(req, res)) return;
      const items = memoryV2.allItems(ROOT, { includeSuperseded: false });
      return sendJson(res, 200, memoryIndex.retrieve(items, q.get('q') || '', {
        limit: Number(q.get('limit') || 8),
        budgetChars: Number(q.get('budget') || 4000),
        minScore: Number(q.get('minScore') || memoryIndex.DEFAULT_MIN_SCORE),
        scope: q.get('scope') || null,
        useIndex: q.get('useIndex') === '1',
      }));
    }
    if (p === '/api/memory/v2/benchmark' && req.method === 'GET') {
      if (!requireAuth(req, res)) return;
      const qs = String(q.get('q') || '').split('|').map((s) => s.trim()).filter(Boolean);
      const items = memoryV2.allItems(ROOT, { includeSuperseded: false });
      return sendJson(res, 200, memoryIndex.benchmark(items, qs.length ? qs : ['build', 'test command'], {
        iterations: Number(q.get('iterations') || 25), scope: q.get('scope') || null,
      }));
    }
    if (p === '/api/memory/v2/migrate' && req.method === 'POST') {
      if (!requireAuth(req, res)) return;
      const body = await readBody(req).catch(() => ({}));
      const scope = body.scope === 'user' ? 'user' : 'project';
      try { return sendJson(res, 200, { ok: true, scope, ...memoryV2.migrateScope(scope, ROOT, { force: !!body.force }) }); }
      catch (e) { return sendError(res, 400, String(e.message || e)); }
    }
    if (p === '/api/memory/v2/rollback' && req.method === 'POST') {
      if (!requireAuth(req, res)) return;
      const body = await readBody(req).catch(() => ({}));
      const scope = body.scope === 'user' ? 'user' : 'project';
      return sendJson(res, 200, { scope, ...memoryV2.rollbackScope(scope, ROOT) });
    }
    const memV2Cand = p.match(/^\/api\/memory\/v2\/candidates\/([^/]+)\/(admit|reject)$/);
    if (memV2Cand && req.method === 'POST') {
      if (!requireAuth(req, res)) return;
      const body = await readBody(req).catch(() => ({}));
      try {
        const out = memoryV2.decideCandidate(decodeURIComponent(memV2Cand[1]), memV2Cand[2], ROOT, body);
        if (out && out.ok) audit.append({ kind: 'memory.candidate.' + (out.candidate.status === 'admitted' ? 'admitted' : 'rejected'), actor: 'user', summary: 'Memory candidate ' + out.candidate.status, refs: { candidateId: out.candidate.id, recordId: out.record ? out.record.id : '' } });
        return sendJson(res, 200, out);
      }
      catch (e) { return sendError(res, 400, String(e.message || e)); }
    }
    const memV2Item = p.match(/^\/api\/memory\/v2\/items\/([^/]+)(?:\/(feedback))?$/);
    if (memV2Item) {
      if (!requireAuth(req, res)) return;
      const id = decodeURIComponent(memV2Item[1]);
      try {
        if (memV2Item[2] === 'feedback' && req.method === 'POST') {
          const body = await readBody(req).catch(() => ({}));
          return sendJson(res, 200, { item: memoryV2.feedback(id, body.direction, ROOT) });
        }
        if (!memV2Item[2] && req.method === 'DELETE') return sendJson(res, 200, { ok: memoryV2.forgetItem(id, ROOT) });
        if (!memV2Item[2] && (req.method === 'PUT' || req.method === 'POST')) {
          const body = await readBody(req);
          return sendJson(res, 200, { item: memoryV2.updateItem(id, body.text, ROOT, body) });
        }
        return sendError(res, 405, 'method not allowed');
      } catch (e) { return sendError(res, 404, String(e.message || e)); }
    }
    const memMatch = p.match(/^\/api\/memory\/([^/]+)$/);
    if (memMatch) {
      const id = decodeURIComponent(memMatch[1]);
      if (req.method === 'DELETE') {
        if (!requireAuth(req, res)) return;
        return sendJson(res, 200, { ok: memory.forgetItem(id, ROOT) });
      }
      if (req.method === 'PUT' || req.method === 'POST') {
        if (!requireAuth(req, res)) return;
        const body = await readBody(req);
        try { return sendJson(res, 200, { item: memory.updateItem(id, body.text, ROOT, { tags: body.tags }) }); }
        catch (e) { return sendError(res, 400, String(e.message || e)); }
      }
    }
    if (p === '/api/memory/search') {
      return sendJson(res, 200, { items: memory.retrieve(ROOT, q.get('q') || '', { budgetChars: Number(q.get('budget') || 4000), limit: Number(q.get('limit') || 8) }) });
    }
    if (p === '/api/instructions') {
      return sendJson(res, 200, { instructions: memory.discoverInstructions(ROOT, q.get('file') || null).map((i) => ({ rel: i.rel, bytes: i.bytes, preview: i.text.slice(0, 500) })) });
    }
    if (p === '/api/memory/suggestions' && req.method === 'GET') {
      return sendJson(res, 200, { suggestions: suggestionsFor(ROOT).filter((s) => s.status === 'pending') });
    }
    const sugMatch = p.match(/^\/api\/memory\/suggestions\/([^/]+)\/(approve|dismiss)$/);
    if (sugMatch && req.method === 'POST') {
      if (!requireAuth(req, res)) return;
      const id = decodeURIComponent(sugMatch[1]);
      const action = sugMatch[2];
      const body = await readBody(req).catch(() => ({}));
      const list = suggestionsFor(ROOT);
      const sug = list.find((s) => s.id === id);
      if (!sug) return sendError(res, 404, 'suggestion not found');
      if (action === 'dismiss') {
        sug.status = 'dismissed';
        persistSuggestions(ROOT);
        return sendJson(res, 200, { ok: true, suggestion: sug });
      }
      try {
        const item = memory.createItem(sug.text, body.scope === 'user' ? 'user' : 'project', ROOT, { tags: sug.tags || [], source: 'agent-suggestion', provenance: 'agent via session ' + (sug.runId || '?') });
        sug.status = 'approved';
        sug.memoryId = item.id;
        persistSuggestions(ROOT);
        broadcast('memory-updated', { root: ROOT });
        return sendJson(res, 200, { ok: true, suggestion: sug, item });
      } catch (e) { return sendError(res, 400, String(e.message || e)); }
    }

    /* ---------------- providers / settings ---------------- */
    if (p === '/api/providers') {
      return sendJson(res, 200, { providers: providers.providerCatalog(), hasToken: !!apiToken });
    }
    if (p === '/api/settings') {
      return sendJson(res, 200, {
        root: ROOT, defaultModel: DEFAULT_MODEL,
        providers: providers.providerCatalog(),
        telegram: telegramState(),
        authRequired: !!apiToken,
        riskScoring: process.env.CC_RISK_SCORING === '1',
      });
    }

    if (p === '/api/git/status') return sendJson(res, 200, await wsapi.gitStatus(ROOT));
    if (p === '/api/git/diff') return sendJson(res, 200, await wsapi.gitDiff(ROOT, q.get('path') || undefined));
    if (p === '/api/git/branches') {
      const probe = await wsapi.gitProbe(ROOT);
      if (probe === null) return sendJson(res, 200, { branches: [], unavailable: true, error: 'git is unavailable or failed to run in this environment (check PATH: git)' });
      return sendJson(res, 200, { branches: await wsapi.gitBranches(ROOT) });
    }
    if (p === '/api/git/worktrees') {
      const probe = await wsapi.gitProbe(ROOT);
      if (probe === null) return sendJson(res, 200, { worktrees: [], unavailable: true, error: 'git is unavailable or failed to run in this environment (check PATH: git)' });
      return sendJson(res, 200, { worktrees: await wsapi.gitWorktreeList(ROOT) });
    }
    if (p === '/api/git' && req.method === 'POST') {
      if (!requireAuth(req, res)) return;
      const body = await readBody(req);
      try {
        switch (body.action) {
          case 'init': { const r = await wsapi.gitInit(ROOT); broadcast('file-changed', { path: body.path || null, op: 'git', action: 'init' }); return sendJson(res, 200, r); }
          case 'add': { const r = await wsapi.gitAdd(ROOT, body.path); broadcast('file-changed', { path: body.path || null, op: 'git', action: 'add' }); return sendJson(res, 200, r); }
          case 'commit': { const r = await wsapi.gitCommit(ROOT, body.path, body.message); broadcast('file-changed', { path: body.path || null, op: 'git', action: 'commit' }); return sendJson(res, 200, r); }
          case 'checkout': { const r = await wsapi.gitCheckout(ROOT, body.path); broadcast('file-changed', { path: body.path || null, op: 'git', action: 'checkout' }); return sendJson(res, 200, r); }
          case 'worktree-add': {
            const w = await wsapi.gitWorktreeAdd(ROOT, body.name);
            broadcast('file-changed', { path: null, op: 'git', action: 'worktree-add' });
            return sendJson(res, 200, { worktree: w, worktrees: await wsapi.gitWorktreeList(ROOT) });
          }
          default: return sendError(res, 400, 'unknown git action');
        }
      } catch (e) { return sendError(res, 400, String(e && e.message || e)); }
    }

    if (p === '/api/runs' && req.method === 'POST') {
      if (!requireAuth(req, res)) return;
      const body = await readBody(req);
      if (!body.prompt) return sendError(res, 400, 'prompt required');
      return sendJson(res, 200, await startRun(body));
    }
    if (p === '/api/runs/cancel' && req.method === 'POST') {
      if (!requireAuth(req, res)) return;
      const body = await readBody(req);
      return sendJson(res, 200, { ok: cancelRun(body.runId) });
    }
    if (p === '/api/cockpit/status' && req.method === 'GET') {
      if (!requireAuth(req, res)) return;
      return sendJson(res, 200, await cockpitStatus());
    }
    if (p === '/api/runs/list') return sendJson(res, 200, { runs: listRuns() });
    if (p === '/api/runs/cancel-worker' && req.method === 'POST') {
      if (!requireAuth(req, res)) return;
      const body = await readBody(req);
      const ok = swarm.cancelWorker(body.runId) || cancelRun(body.runId);
      return sendJson(res, 200, { ok });
    }
    if (p === '/api/runs/workers') return sendJson(res, 200, { workers: swarm.listWorkers() });
    if (p === '/api/approvals' && req.method === 'POST') {
      if (!requireAuth(req, res)) return;
      const body = await readBody(req);
      return sendJson(res, 200, handleApproval(body));
    }
    if (p === '/api/approvals/list') {
      // Same payload class as the (now-gated) SSE approval-request frames:
      // pending commands/paths — gate like other sensitive reads.
      if (!requireAuth(req, res)) return;
      return sendJson(res, 200, { approvals: agent.listPendingApprovals() });
    }

    if (p === '/api/telegram/status') return sendJson(res, 200, telegramState());
    if (p === '/api/telegram/audit') {
      if (!requireAuth(req, res)) return;
      const entries = telegramBridge && telegramBridge.readAudit ? telegramBridge.readAudit(Number(q.get('limit') || 50)) : [];
      return sendJson(res, 200, { entries });
    }
    if (p === '/api/telegram/pairing' && req.method === 'POST') {
      if (!requireAuth(req, res)) return;
      const body = await readBody(req).catch(() => ({}));
      const t = telegramCtl(body);
      return sendJson(res, 200, t);
    }

    if (p === '/api/sessions' && req.method === 'GET') return sendJson(res, 200, { sessions: sessions.list(ROOT) });
    if (p === '/api/sessions' && req.method === 'POST') {
      if (!requireAuth(req, res)) return;
      const body = await readBody(req);
      const s = sessions.newSession(body.root && fs.existsSync(body.root) ? path.resolve(body.root) : ROOT, body);
      return sendJson(res, 200, { session: s });
    }
    const sessMatch = p.match(/^\/api\/sessions\/([^/]+)(\/(fork|rename|messages|timeline|summary|pin))?$/);
    if (sessMatch) {
      const id = decodeURIComponent(sessMatch[1]);
      const sub = sessMatch[3];
      if (req.method === 'GET' && !sub) {
        if (!requireAuth(req, res)) return;
        const s = sessions.get(id);
        if (!s) return sendError(res, 404, 'session not found');
        return sendJson(res, 200, { session: s });
      }
      if (req.method === 'DELETE' && !sub) {
        if (!requireAuth(req, res)) return;
        return sendJson(res, 200, { ok: sessions.remove(id) });
      }
      if (req.method === 'POST' && sub === 'fork') {
        if (!requireAuth(req, res)) return;
        const body = await readBody(req).catch(() => ({}));
        try { return sendJson(res, 200, { session: await sessions.fork(id, body || {}) }); }
        catch (e) { return sendError(res, 400, String(e.message || e)); }
      }
      if (req.method === 'POST' && sub === 'rename') {
        if (!requireAuth(req, res)) return;
        const body = await readBody(req);
        const renamed = sessions.rename(id, body.title);
        if (!renamed) return sendError(res, 404, 'session not found');
        return sendJson(res, 200, { session: renamed });
      }
      if (req.method === 'POST' && sub === 'pin') {
        if (!requireAuth(req, res)) return;
        const body = await readBody(req).catch(() => ({}));
        const pinned = sessions.setPinned(id, body.pinned);
        if (!pinned) return sendError(res, 404, 'session not found');
        return sendJson(res, 200, { session: pinned });
      }
      if (req.method === 'POST' && sub === 'messages') {
        if (!requireAuth(req, res)) return;
        const body = await readBody(req);
        return sendJson(res, 200, { session: sessions.append(id, body.message) });
      }
      if (req.method === 'POST' && sub === 'timeline') {
        if (!requireAuth(req, res)) return;
        const body = await readBody(req);
        return sendJson(res, 200, { session: sessions.appendTimeline(id, body.entries || [body.entry]) });
      }
      if (req.method === 'POST' && sub === 'summary') {
        if (!requireAuth(req, res)) return;
        const body = await readBody(req);
        return sendJson(res, 200, { session: sessions.setSummary(id, body.summary) });
      }
      return sendError(res, 404, 'not found');
    }

    if (p === '/api/cli' && req.method === 'POST') {
      if (!requireAuth(req, res)) return;
      const body = await readBody(req);
      try { return sendJson(res, 200, await cli.runSubcommand(body.args, body.cwd && fs.existsSync(body.cwd) ? body.cwd : ROOT)); }
      catch (e) { return sendError(res, 400, String(e.message || e)); }
    }

    if (p === '/api/terminal/run' && req.method === 'POST') {
      if (!requireAuth(req, res)) return;
      const body = await readBody(req);
      const cmd = String(body.command || '');
      if (!cmd.trim()) return sendJson(res, 400, { error: 'command required' });
      const sh = shellFor();
      return new Promise((resolve) => {
        let child, settled = false;
        const done = (obj) => { if (!settled) { settled = true; sendJson(res, 200, obj); resolve(); } };
        try {
          child = spawn(sh.cmd, sh.argsFor(cmd), { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
        } catch (e) {
          return done({ code: -1, stdout: '', stderr: 'Failed to launch shell: ' + String(e && e.message || e), timedOut: false });
        }
        let out = '', err = '', timedOut = false;
        const timer = setTimeout(() => { timedOut = true; try { child.kill(); } catch (_) {} }, body.timeoutMs || 60000);
        child.stdout.on('data', (d) => { out += d.toString(); if (out.length > 512 * 1024) out = out.slice(-512 * 1024); });
        child.stderr.on('data', (d) => { err += d.toString(); if (err.length > 256 * 1024) err = err.slice(-256 * 1024); });
        child.on('close', (code) => { clearTimeout(timer); done({ code: code == null ? -1 : code, stdout: out, stderr: err, timedOut }); });
        child.on('error', (e) => { clearTimeout(timer); done({ code: -1, stdout: out, stderr: err + String(e.message || e), timedOut }); });
      });
    }

    /* ---------------- interactive terminal sessions ---------------- */
    if (p === '/api/terminal/sessions' && req.method === 'GET') {
      return sendJson(res, 200, { sessions: terminal.listSessions() });
    }
    if (p === '/api/terminal/sessions' && req.method === 'POST') {
      if (!requireAuth(req, res)) return;
      const body = await readBody(req).catch(() => ({}));
      try {
        const s = await terminal.createSession({ cwd: ROOT, emit: (e) => broadcast('terminal-event', e) });
        return sendJson(res, 200, { session: s });
      } catch (e) { return sendError(res, 400, String(e.message || e)); }
    }
    const termMatch = p.match(/^\/api\/terminal\/sessions\/([^/]+)(\/(input|kill))?$/);
    if (termMatch) {
      const id = decodeURIComponent(termMatch[1]);
      const sub = termMatch[2];
      if (req.method === 'GET' && !sub) {
        const s = terminal.getSession(id);
        if (!s) return sendError(res, 404, 'terminal session not found');
        return sendJson(res, 200, { session: s });
      }
      if (req.method === 'POST' && sub === '/input') {
        if (!requireAuth(req, res)) return;
        const body = await readBody(req);
        try { return sendJson(res, 200, terminal.writeInput(id, body.text)); }
        catch (e) { return sendError(res, 400, String(e.message || e)); }
      }
      if (req.method === 'POST' && sub === '/kill') {
        if (!requireAuth(req, res)) return;
        return sendJson(res, 200, { ok: terminal.killSession(id) });
      }
      if (req.method === 'DELETE' && !sub) {
        if (!requireAuth(req, res)) return;
        return sendJson(res, 200, { ok: terminal.killSession(id) });
      }
    }

    /* ---------------- diagnostics / tests ---------------- */
    if (p === '/api/diagnostics') {
      // Lightweight diagnostics: package.json scripts + a syntax check on
      // recently-staged/edited JS files via `node --check` (best-effort).
      const problems = [];
      try {
        const pkgPath = path.join(ROOT, 'package.json');
        if (fs.existsSync(pkgPath)) {
          const r = require('./server/tools').readJsonCapped(pkgPath);
          if (!r.ok) problems.push({ severity: 'error', message: 'package.json unreadable: ' + r.problem, path: 'package.json' });
          else if (r.value.scripts && r.value.scripts.test) problems.push({ severity: 'info', message: 'test script: ' + r.value.scripts.test, path: 'package.json' });
        }
      } catch (e) { problems.push({ severity: 'error', message: 'package.json unreadable: ' + e.message, path: 'package.json' }); }
      return sendJson(res, 200, { problems, checkedAt: Date.now() });
    }
    if (p === '/api/tests/run' && req.method === 'POST') {
      if (!requireAuth(req, res)) return;
      const sh = shellFor();
      const cmd = 'npm test';
      return new Promise((resolve) => {
        let child, settled = false;
        const done = (obj) => { if (!settled) { settled = true; sendJson(res, 200, obj); resolve(); } };
        try {
          child = spawn(sh.cmd, sh.argsFor(cmd), { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
        } catch (e) {
          return done({ code: -1, stdout: '', stderr: 'Failed to launch shell: ' + String(e && e.message || e), timedOut: false });
        }
        let out = '', err = '', timedOut = false;
        const timer = setTimeout(() => { timedOut = true; try { child.kill(); } catch (_) {} }, 300000);
        child.stdout.on('data', (d) => { out += d.toString(); if (out.length > 512 * 1024) out = out.slice(-512 * 1024); });
        child.stderr.on('data', (d) => { err += d.toString(); if (err.length > 256 * 1024) err = err.slice(-256 * 1024); });
        child.on('close', (code) => { clearTimeout(timer); done({ code: code == null ? -1 : code, stdout: out, stderr: err, timedOut }); });
        child.on('error', (e) => { clearTimeout(timer); done({ code: -1, stdout: out, stderr: err + String(e.message || e), timedOut }); });
      });
    }

    /* ---------------- Cockpit: task authoring + serial dispatch ------------
     * Task/run content is user-authored and sensitive; reads and mutations
     * are gated like memory. Scheduler dispatch is serial and API-only. */
    if (p === '/api/capabilities' && req.method === 'GET') {
      return sendJson(res, 200, { capabilities: capabilities.listCapabilities(), cliBaseline: capabilities.KNOWN_CLI_BASELINE, drift: await capabilityDrift() });
    }
    if (p === '/api/tasks' && req.method === 'GET') {
      if (!requireAuth(req, res)) return;
      return sendJson(res, 200, { tasks: taskStore.listTasks(), runs: taskStore.listRuns() });
    }
    if (p === '/api/tasks' && req.method === 'POST') {
      if (!requireAuth(req, res)) return;
      const body = await readBody(req);
      try {
        if (Array.isArray(body.tasks)) {
          const plan = taskStore.createPlan(body.tasks);
          broadcast('agent-event', { type: 'task-created', root: ROOT, taskIds: plan.map((t) => t.id) });
          return sendJson(res, 200, { tasks: plan, dryRun: scheduler.dryRun(plan) });
        }
        const task = taskStore.createTask(body.task && typeof body.task === 'object' ? body.task : body);
        broadcast('agent-event', { type: 'task-created', root: ROOT, taskId: task.id });
        return sendJson(res, 200, { task });
      } catch (e) { return sendError(res, 400, String(e.message || e)); }
    }
    if (p === '/api/tasks/decompose' && req.method === 'POST') {
      if (!requireAuth(req, res)) return;
      const body = await readBody(req);
      const goal = String(body.goal || '').trim();
      const kind = body.kind === 'orchestrator' ? 'orchestrator' : 'swarm';
      if (!goal) return sendError(res, 400, 'goal required');
      try {
        const model = body.model || DEFAULT_MODEL;
        const modelMeta = body.modelMeta || await modelMetaFor(model, !!body.preferResponses);
        const planner = opts.planTasks || swarm.planTasks;
        const planned = await planner({ model, modelMeta, goal, kind });
        if (!Array.isArray(planned) || !planned.length) return sendError(res, 400, 'planner returned an empty plan');
        const draft = planned.slice(0, 8).map((item, i) => ({
          id: taskContracts.newId('task'),
          title: String(item.title || ('Task ' + (i + 1))).slice(0, 200),
          goal: String(item.prompt || item.goal || item.title || goal).slice(0, 8000),
          dependencies: kind === 'orchestrator' && i > 0 ? [] : [],
          acceptanceCriteria: [],
          priority: planned.length - i,
        }));
        // Ordered stages form an explicit dependency chain. Swarm proposals
        // remain independent; the user can edit either graph before saving.
        if (kind === 'orchestrator') for (let i = 1; i < draft.length; i++) draft[i].dependencies = [draft[i - 1].id];
        taskContracts.validatePlan(draft, { projectId: taskStore.projectIdFor(ROOT) });
        return sendJson(res, 200, { goal, kind, draft, dryRun: scheduler.dryRun(draft) });
      } catch (e) { return sendError(res, 400, String(e.message || e)); }
    }
    if (p === '/api/tasks/dispatch' && req.method === 'POST') {
      if (!requireAuth(req, res)) return;
      const body = await readBody(req);
      const ids = Array.isArray(body.taskIds) ? [...new Set(body.taskIds.map(String))] : [];
      const engine = String(body.engine || 'api');
      const mode = String(body.mode || 'agent');
      if (!ids.length || ids.length > 64) return sendError(res, 400, 'taskIds must contain 1 to 64 task ids');
      if (engine !== 'api' || !['plan', 'agent', 'swarm', 'orchestrator'].includes(mode)) return sendError(res, 400, 'Cockpit queue dispatch supports the app-owned API engine in Plan, Agent, Swarm or Orchestrator mode');
      try {
        const queued = [];
        for (const taskId of ids) {
          const out = scheduler.queueTask(taskId, { idempotencyKey: 'cockpit:' + taskId + ':' + (taskStore.getTask(taskId)?.planRevision || 1), engine, mode, model: body.model || null, permissionProfile: mode });
          queued.push({ taskId, run: out.run, created: out.created });
        }
        pumpTaskQueue();
        return sendJson(res, 200, { ok: true, queued, tasks: taskStore.listTasks(), runs: taskStore.listRuns() });
      } catch (e) { return sendError(res, 400, String(e.message || e)); }
    }
    const taskMatch = p.match(/^\/api\/tasks\/([^/]+)(?:\/(runs|queue|cancel|retry|dry-run))?$/);
    if (taskMatch) {
      if (!requireAuth(req, res)) return;
      const taskId = decodeURIComponent(taskMatch[1]);
      const action = taskMatch[2] || null;
      try {
        if (!action && req.method === 'GET') {
          const task = taskStore.getTask(taskId);
          if (!task) return sendError(res, 404, 'task not found');
          return sendJson(res, 200, { task, runs: taskStore.runsForTask(taskId) });
        }
        if (!action && (req.method === 'PUT' || req.method === 'POST')) {
          const body = await readBody(req);
          const patch = body && typeof body === 'object' && body.task && typeof body.task === 'object' ? body.task : body;
          const task = taskStore.updateTask(taskId, patch || {});
          if (!task) return sendError(res, 404, 'task not found');
          broadcast('task-updated', { root: ROOT, taskId });
          return sendJson(res, 200, { task });
        }
        if (!action && req.method === 'DELETE') {
          const ok = taskStore.removeTask(taskId);
          if (!ok) return sendError(res, 404, 'task not found');
          broadcast('task-updated', { root: ROOT, taskId, deleted: true });
          return sendJson(res, 200, { ok: true });
        }
        if (action === 'dry-run' && req.method === 'GET') {
          const task = taskStore.getTask(taskId);
          if (!task) return sendError(res, 404, 'task not found');
          const related = taskStore.listTasks().filter((t) => t.id === taskId || (t.dependencies || []).includes(taskId) || (task.dependencies || []).includes(t.id));
          return sendJson(res, 200, { task, dryRun: scheduler.dryRun(related.length ? related : [task]) });
        }
        if (action === 'queue' && req.method === 'POST') {
          const body = await readBody(req).catch(() => ({}));
          const engine = String(body.engine || 'api');
          const mode = String(body.mode || 'agent');
          if (engine !== 'api' || !['plan', 'agent', 'swarm', 'orchestrator'].includes(mode)) return sendError(res, 400, 'Cockpit queue dispatch supports the app-owned API engine in Plan, Agent, Swarm or Orchestrator mode');
          const out = scheduler.queueTask(taskId, {
            idempotencyKey: body.idempotencyKey || null,
            engine, mode, model: body.model || null, permissionProfile: mode,
          });
          broadcast('agent-event', { type: 'task-updated', root: ROOT, taskId, runId: out.run.id, status: out.run.status });
          pumpTaskQueue();
          return sendJson(res, 200, { ok: true, created: out.created, run: out.run, task: taskStore.getTask(taskId) });
        }
        if (action === 'runs' && req.method === 'POST') {
          const body = await readBody(req);
          const out = taskStore.createRun({ ...(body.run && typeof body.run === 'object' ? body.run : body), taskId }, { idempotencyKey: body.idempotencyKey || null });
          broadcast('task-updated', { root: ROOT, taskId, runId: out.run.id });
          return sendJson(res, 200, { ok: true, created: out.created, run: out.run });
        }
        if (action === 'cancel' && req.method === 'POST') {
          const body = await readBody(req).catch(() => ({}));
          const out = scheduler.cancelTask(taskId, { cascade: !!body.cascade });
          if (out.missing) return sendError(res, 404, 'task not found');
          for (const [engineRunId, taskRunId] of scheduledRuns) {
            const scheduled = taskStore.getRun(taskRunId);
            if (scheduled && out.cancelled.includes(scheduled.taskId)) cancelRun(engineRunId);
          }
          broadcast('agent-event', { type: 'task-updated', root: ROOT, taskId, cancelled: out.cancelled });
          return sendJson(res, 200, { ok: true, cancelled: out.cancelled, tasks: taskStore.listTasks(), runs: taskStore.listRuns() });
        }
        if (action === 'retry' && req.method === 'POST') {
          const body = await readBody(req).catch(() => ({}));
          const engine = String(body.engine || 'api');
          const mode = String(body.mode || 'agent');
          if (engine !== 'api' || !['plan', 'agent', 'swarm', 'orchestrator'].includes(mode)) return sendError(res, 400, 'Cockpit queue dispatch supports the app-owned API engine in Plan, Agent, Swarm or Orchestrator mode');
          const out = scheduler.retryTask(taskId, { engine, mode, model: body.model || null, permissionProfile: mode });
          broadcast('agent-event', { type: 'task-updated', root: ROOT, taskId, runId: out.run.id, status: out.run.status });
          pumpTaskQueue();
          return sendJson(res, 200, { ok: true, created: out.created, run: out.run, task: taskStore.getTask(taskId) });
        }
        return sendError(res, 405, 'method not allowed');
      } catch (e) { return sendError(res, 400, String(e.message || e)); }
    }

    /* ---------------- Cockpit Phase D: context snapshots + usage ledger -----
     * Snapshots are immutable evidence of what each agent received; usage
     * aggregates LEAF invocations only and keeps provider/CLI/estimated
     * provenance distinct. Both are sensitive reads (they describe prompts
     * and workspace activity) so they honour the token gate. */
    if (p === '/api/context/snapshots' && req.method === 'GET') {
      if (!requireAuth(req, res)) return;
      return sendJson(res, 200, {
        snapshots: contextSnapshots.list({
          runId: q.get('runId') || null,
          taskId: q.get('taskId') || null,
          limit: Number(q.get('limit') || 50),
        }),
      });
    }
    const snapshotMatch = p.match(/^\/api\/context\/snapshots\/([^/]+)$/);
    if (snapshotMatch && req.method === 'GET') {
      if (!requireAuth(req, res)) return;
      const snap = contextSnapshots.get(decodeURIComponent(snapshotMatch[1]));
      if (!snap) return sendError(res, 404, 'context snapshot not found');
      return sendJson(res, 200, { snapshot: snap });
    }
    if (p === '/api/usage' && req.method === 'GET') {
      if (!requireAuth(req, res)) return;
      const runId = q.get('runId') || null;
      const taskId = q.get('taskId') || null;
      let selected = taskStore.listRuns();
      if (runId) selected = selected.filter((r) => r.id === runId);
      if (taskId) selected = selected.filter((r) => r.taskId === taskId);
      const leaves = [];
      const unreported = [];
      for (const r of selected) {
        const raw = r.usage;
        if (!usageLedger.normalizeUsage(raw)) { unreported.push(r.id); continue; }
        // A durable run record's usage IS one leaf invocation; provenance is
        // the engine that reported it, and pricing is never invented.
        const entry = usageLedger.makeEntry(raw, { provenance: r.engine === 'cli' ? 'cli' : 'provider' });
        if (entry) leaves.push(entry);
      }
      const total = usageLedger.sumLeaves(leaves);
      const storedBudget = taskStore.getBudget();
      const effectiveThreshold = Number(q.get('budget') || 0) || storedBudget.thresholdTokens;
      const budget = { ...usageLedger.checkBudget(total, effectiveThreshold), thresholdTokens: effectiveThreshold || null, confirmed: storedBudget.confirmed };
      return sendJson(res, 200, {
        runs: selected.length,
        withUsage: leaves.length,
        unreportedRuns: unreported.length,
        total,
        budget,
      });
    }

    /* Budget threshold (usage ledger): dispatch pauses for confirmation when
     * the leaf total reaches the configured threshold; confirm resumes the
     * queue. Setting a new threshold requires fresh confirmation. */
    if (p === '/api/usage/budget' && req.method === 'POST') {
      if (!requireAuth(req, res)) return;
      const body = await readBody(req).catch(() => ({}));
      try {
        const b = taskStore.setBudget({ thresholdTokens: body.thresholdTokens });
        budgetPaused = false;
        audit.append({ kind: 'budget.set', actor: 'user', summary: 'Usage budget threshold set to ' + (b.thresholdTokens || 'off'), refs: {} });
        pumpTaskQueue();
        return sendJson(res, 200, { ok: true, budget: b });
      } catch (e) { return sendError(res, 400, String(e.message || e)); }
    }
    if (p === '/api/usage/budget/confirm' && req.method === 'POST') {
      if (!requireAuth(req, res)) return;
      try {
        const b = taskStore.confirmBudget();
        budgetPaused = false;
        audit.append({ kind: 'budget.confirmed', actor: 'user', summary: 'Usage budget pause confirmed — dispatch resumed', refs: {} });
        pumpTaskQueue();
        return sendJson(res, 200, { ok: true, budget: b });
      } catch (e) { return sendError(res, 400, String(e.message || e)); }
    }
    /* ---------------- Cockpit Phase E: fast working memory -----------------
     * Bounded per-run working set (facts/decisions/files/next), explicit
     * invalidation, minimized handoff packages, lexical retrieval with
     * measured latency. Sensitive read + mutation gated like the rest. */
    if (p === '/api/working-memory/stats' && req.method === 'GET') {
      if (!requireAuth(req, res)) return;
      return sendJson(res, 200, workingMemory.stats());
    }
    if (p === '/api/working-memory/retrieve' && req.method === 'GET') {
      if (!requireAuth(req, res)) return;
      const runId = q.get('runId') || '';
      if (!runId) return sendError(res, 400, 'runId is required');
      return sendJson(res, 200, workingMemory.retrieve(runId, q.get('q') || '', {
        limit: Number(q.get('limit') || 8),
        budgetChars: Number(q.get('budget') || 4000),
        includeInvalid: q.get('includeInvalid') === '1',
      }));
    }
    if (p === '/api/working-memory' && req.method === 'GET') {
      if (!requireAuth(req, res)) return;
      const runId = q.get('runId') || null;
      if (runId) return sendJson(res, 200, { run: workingMemory.get(runId), stats: workingMemory.stats() });
      return sendJson(res, 200, { runs: workingMemory.list(), stats: workingMemory.stats() });
    }
    if (p === '/api/working-memory' && req.method === 'POST') {
      if (!requireAuth(req, res)) return;
      const body = await readBody(req);
      try {
        const out = workingMemory.append(body.runId, {
          kind: body.kind, text: body.text, source: body.source, refs: body.refs, pinned: body.pinned, taskId: body.taskId,
        });
        return sendJson(res, 200, { ok: true, entry: out.entry, evicted: out.evicted });
      } catch (e) { return sendError(res, 400, String(e.message || e)); }
    }
    const wmMatch = p.match(/^\/api\/working-memory\/([^/]+)(?:\/(handoff|invalidate))?$/);
    if (wmMatch) {
      if (!requireAuth(req, res)) return;
      const runId = decodeURIComponent(wmMatch[1]);
      const action = wmMatch[2] || null;
      try {
        if (!action && req.method === 'GET') {
          const rec = workingMemory.get(runId);
          if (!rec) return sendError(res, 404, 'no working memory for run');
          return sendJson(res, 200, { run: rec });
        }
        if (!action && req.method === 'DELETE') {
          return sendJson(res, 200, { ok: true, ...workingMemory.clearRun(runId) });
        }
        if (action === 'handoff' && req.method === 'GET') {
          return sendJson(res, 200, workingMemory.handoff(runId, { goal: q.get('goal') || null, taskId: q.get('taskId') || null }));
        }
        if (action === 'invalidate' && req.method === 'POST') {
          const body = await readBody(req).catch(() => ({}));
          return sendJson(res, 200, { ok: true, ...workingMemory.invalidate(runId, { reason: body.reason || 'invalidated', entryId: body.entryId || null }) });
        }
        return sendError(res, 405, 'method not allowed');
      } catch (e) { return sendError(res, 400, String(e.message || e)); }
    }
    /* ---------------- skills / MCP (configured-surface) ---------------- */
    if (p === '/api/skills') {
      // Surface what the CLI knows about; mutations go through /api/cli (explicit).
      const skillsDir = path.join(ROOT, '.commandcode', 'skills');
      let installed = [], skillsTruncated = false;
      try {
        if (fs.existsSync(skillsDir)) {
          const names = fs.readdirSync(skillsDir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort();
          skillsTruncated = names.length > 256;
          installed = names.slice(0, 256);
        }
      } catch (_) {}
      return sendJson(res, 200, { installed, truncated: skillsTruncated, dir: skillsDir, note: 'Manage via CLI: cmdc skills add|list|remove (Settings → Skills). Agent cannot install silently.' });
    }
    if (p === '/api/mcp') {
      const registry = require('./server/mcp').listMcpTools(ROOT);
      return sendJson(res, 200, {
        ...registry,
        note: 'MCP execution runs through the CLI engine (cmdc speaks MCP natively). The API engine refuses MCP tools until the in-process client is built — permissions above are deny-by-default.',
      });
    }

    /* ---------------- data export / deletion (Phase 5) ----------------
     * Export: portable JSON bundle (sessions incl. timeline, memory items,
     * checkpoint metadata, durable Cockpit tasks/runs) — never credentials/tokens.
     * Wipe: scoped deletion requiring {confirm:'WIPE'} + auth when token set.
     * Scopes: 'sessions' | 'tasks' | 'memory-project' | 'memory-user' | 'all' */
    if (p === '/api/data/export') {
      if (!requireAuth(req, res)) return;
      const bundle = {
        app: 'command-code-desktop', version: 2, exportedAt: new Date().toISOString(), root: ROOT,
        sessions: sessions.list(ROOT).map((s) => sessions.get(s.id)).filter(Boolean),
        tasks: taskStore.exportForRoot(ROOT),
        contextSnapshots: contextSnapshots.exportForRoot(ROOT),
        workingMemory: workingMemory.exportForRoot(),
        memoryV2: memoryV2.exportAll(ROOT),
        audit: audit.exportForRoot(),
        memory: { project: memory.loadScope('project', ROOT).items, user: memory.loadScope('user', ROOT).items },
        suggestions: suggestionsFor(ROOT).filter((s) => s.status === 'pending'),
        stages: staging.listStages().map((s) => ({ id: s.id, runId: s.runId, path: s.path, tool: s.tool, status: s.status, createdAt: s.createdAt, add: s.add, del: s.del })),
        checkpoints: staging.listCheckpoints().map((c) => ({ id: c.id, runId: c.runId, createdAt: c.createdAt, files: c.files.map((f) => f.path) })),
        note: 'Secrets are never exported. Restore: drop sessions back via the Sessions API or copy into <workspace>/.cmd-ui/sessions.json (v2 shape).',
      };
      const body = JSON.stringify(bundle, null, 2);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Disposition': 'attachment; filename="command-code-export.json"', 'Content-Length': Buffer.byteLength(body), 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
      return res.end(body);
    }
    if (p === '/api/data/wipe' && req.method === 'POST') {
      if (!requireAuth(req, res)) return;
      const body = await readBody(req).catch(() => ({}));
      if (body.confirm !== 'WIPE') return sendError(res, 400, 'confirmation required: POST {confirm:"WIPE", scope:"sessions|tasks|memory-project|memory-user|all"}');
      const scope = String(body.scope || 'all');
      const wiped = [];
      const wipeErrors = [];
      const step = (label, fn) => { try { fn(); } catch (e) { wipeErrors.push({ scope: label, error: String(e && e.message || e) }); } };
      const wipeSessions = () => {
        for (const s of sessions.list(ROOT).map((x) => x.id)) sessions.remove(s);
        try { fs.unlinkSync(path.join(ROOT, '.cmd-ui', 'sessions.json')); } catch (_) {}
        wiped.push('sessions');
      };
      const wipeMemory = ( which) => {
        const data = memory.loadScope(which, ROOT);
        const n = data.items.length;
        memory.saveScope(which, ROOT, { version: 1, items: [] });
        wiped.push('memory-' + which + ' (' + n + ')');
      };
      const wipeSuggestions = () => {
        const cur = suggestionsFor(ROOT);
        const n = cur.filter((s) => s.status === 'pending').length;
        suggestionStore.set(ROOT, []);
        persistSuggestions(ROOT);
        wiped.push('suggestions (' + n + ')');
      };
      const wipeTelegram = () => {
        // Pairing + audit are personal data (chat IDs): part of 'all' only —
        // scoped wipes leave the bridge untouched (it has its own unpair).
        // Clear the bridge's in-memory store first (else its next save
        // resurrects telegram.json), then remove the files.
        try { telegramCtl({ action: 'unpair-all' }); } catch (_) {}
        for (const f of ['telegram.json', 'telegram-audit.jsonl']) {
          try { fs.unlinkSync(path.join(ROOT, '.cmd-ui', f)); } catch (_) {}
        }
        wiped.push('telegram-pairing+audit');
      };
      const wipeStagesCheckpoints = () => {
        const c = staging.clearForRoot(ROOT);
        wiped.push('stages (' + c.stages + ')');
        wiped.push('checkpoints (' + c.checkpoints + ')');
      };
      const wipeTasks = () => {
        const c = taskStore.clearForRoot(ROOT);
        wiped.push('tasks (' + c.tasks + ')');
        wiped.push('task-runs (' + c.runs + ')');
      };
      const wipeContextSnapshots = () => {
        const c = contextSnapshots.clearForRoot(ROOT);
        wiped.push('context-snapshots (' + c.snapshots + ')');
      };
      const wipeWorkingMemory = () => {
        const c = workingMemory.clearForRoot(ROOT);
        wiped.push('working-memory (' + c.runs + ')');
      };
      const wipeMemoryV2 = () => {
        const c = memoryV2.wipe(ROOT, { includeUser: scope === 'all' });
        wiped.push('memory-v2 (' + c.records + ' records, ' + c.candidates + ' candidates)');
      };
      const wipeAudit = () => {
        const c = audit.clearForRoot(ROOT);
        wiped.push('audit (' + c.entries + ')');
      };
      if (scope === 'sessions' || scope === 'all') step('sessions', wipeSessions);
      if (scope === 'tasks' || scope === 'all') step('tasks', wipeTasks);
      if (scope === 'context' || scope === 'all') step('context', wipeContextSnapshots);
      if (scope === 'working-memory' || scope === 'all') step('working-memory', wipeWorkingMemory);
      if (scope === 'memory-v2' || scope === 'all') step('memory-v2', wipeMemoryV2);
      if (scope === 'audit' || scope === 'all') step('audit', wipeAudit);
      if (scope === 'memory-project' || scope === 'all') step('memory-project', () => wipeMemory('project'));
      if (scope === 'memory-user' || scope === 'all') step('memory-user', () => wipeMemory('user'));
      if (scope === 'all') { step('suggestions', wipeSuggestions); step('telegram', wipeTelegram); step('stages+checkpoints', wipeStagesCheckpoints); }
      if (!['sessions', 'tasks', 'context', 'working-memory', 'memory-v2', 'audit', 'memory-project', 'memory-user', 'all'].includes(scope)) return sendError(res, 400, 'unknown scope: ' + scope);
      broadcast('workspace-changed', { root: ROOT });
      return sendJson(res, 200, { ok: true, wiped, errors: wipeErrors });
    }

    if (p.startsWith('/api/')) return sendError(res, 404, 'unknown api route: ' + p);
    // Static serving is read-only: only GET/HEAD mean anything here. Other
    // methods used to fall through and serve the file anyway (round 196).
    if (req.method !== 'GET' && req.method !== 'HEAD') return sendError(res, 405, 'method not allowed');
    return serveStatic(req, p, res);
  }

  const server = http.createServer((req, res) => {
    route(req, res).catch((e) => {
      try {
        // Body-parse errors carry their HTTP status (400 invalid JSON /
        // 413 too large); everything else is a genuine 500.
        const status = e && Number.isInteger(e.status) && e.status >= 400 && e.status < 500 ? e.status : 500;
        if (!res.headersSent) sendError(res, status, String(e && e.message || e));
        else if (!res.writableEnded) res.end();
      } catch (_) {}
    });
  });

  if (opts.onEvent) unsubscribes.push(onEvent(opts.onEvent));

  /* ---- Cockpit Phase G: typed workflow runner + usage summary helper ---- */
  function usageSummary({ runId = null, taskId = null } = {}) {
    let selected = taskStore.listRuns();
    if (runId) selected = selected.filter((r) => r.id === runId);
    if (taskId) selected = selected.filter((r) => r.taskId === taskId);
    const leaves = [];
    const unreported = [];
    for (const r of selected) {
      if (!usageLedger.normalizeUsage(r.usage)) { unreported.push(r.id); continue; }
      const entry = usageLedger.makeEntry(r.usage, { provenance: r.engine === 'cli' ? 'cli' : 'provider' });
      if (entry) leaves.push(entry);
    }
    return { runs: selected.length, withUsage: leaves.length, unreportedRuns: unreported.length, total: usageLedger.sumLeaves(leaves) };
  }

  async function runWorkflow(id, rawInputs) {
    const found = workflows.getWorkflow(id);
    if (!found) throw new Error('unknown workflow: ' + String(id).slice(0, 60));
    if (!found.described.runnable) throw new Error('workflow ' + id + ' is not runnable here: ' + (found.described.reason || 'capability unavailable'));
    const inputs = workflows.validateInputs(found.def, rawInputs);
    audit.append({ kind: 'workflow.run', actor: 'user', summary: 'Workflow ' + id + ' invoked', refs: { workflow: id } });
    let result;
    switch (id) {
      case 'context.inspect': {
        const git = await wsapi.gitStatus(ROOT).catch(() => null);
        const built = await contextMod.buildContext({ root: ROOT, prompt: inputs.prompt || '', snapshot: inputs.file ? { filePath: inputs.file } : null, history: [], git });
        result = { inspect: built.inspect, systemPreview: built.system.slice(0, 4000), provider: 'commandcode', dataDestination: 'api.commandcode.ai' };
        break;
      }
      case 'memory.search':
        result = memoryIndex.retrieve(memoryV2.allItems(ROOT), inputs.q || '', { limit: inputs.limit || 8, budgetChars: 4000 });
        break;
      case 'git.review':
        result = { git: await wsapi.gitStatus(ROOT).catch((e) => ({ unavailable: true, error: String(e && e.message || e) })) };
        break;
      case 'usage.summary':
        result = usageSummary({ runId: inputs.runId || null, taskId: inputs.taskId || null });
        break;
      case 'audit.recent':
        result = { entries: audit.list({ limit: inputs.limit || 50, kind: inputs.kind || null }) };
        break;
      case 'task.create': {
        const task = taskStore.createTask({ goal: inputs.goal, acceptanceCriteria: [] });
        broadcast('task-created', { root: ROOT, taskId: task.id });
        result = { task };
        break;
      }
      case 'task.dispatch': {
        const queued = [];
        for (const taskId of inputs.taskIds) {
          const out = scheduler.queueTask(taskId, {
            idempotencyKey: 'cockpit:' + taskId + ':' + (taskStore.getTask(taskId)?.planRevision || 1),
            engine: 'api', mode: inputs.mode || 'agent', permissionProfile: inputs.mode || 'agent',
          });
          queued.push({ taskId, run: out.run, created: out.created });
        }
        pumpTaskQueue();
        result = { ok: true, queued };
        break;
      }
      default: throw new Error('workflow has no handler: ' + id);
    }
    audit.append({ kind: 'workflow.done', actor: 'server', summary: 'Workflow ' + id + ' completed', refs: { workflow: id } });
    return { ok: true, id, workflow: found.described, result };
  }
  /* Outcome 7: capability drift probe — compare the installed CLI's reported
   * version against the verified baseline; fail closed into warnings rather
   * than trusting an unverified surface. No probe = cannot assess (warn). */
  async function capabilityDrift() {
    let version = null;
    try { version = await cli.getVersion(); } catch (_) {}
    const probe = version ? { version, outputFormats: ['json'] } : null;
    return { version, ...capabilities.checkDrift(probe) };
  }
  /* ---- Phase G/outcome-1: compact global command strip aggregate ---- */
  async function cockpitStatus() {
    const git = await wsapi.gitStatus(ROOT).catch(() => ({ unavailable: true }));
    const active = listRuns().map((r) => {
      const rec = runs.get(r.runId) || {};
      const mode = r.mode || 'agent';
      let risk = mode === 'plan' ? 'read' : (mode === 'agent' ? 'supervised' : 'unattended');
      if (r.engine === 'cli') risk = 'cli-yolo';
      return {
        runId: r.runId, engine: r.engine || 'api', mode, model: rec.model || null,
        startedAt: r.startedAt || null, ageMs: r.ageMs || 0, idleMs: r.idleMs || 0, risk,
        permissionNote: risk === 'cli-yolo'
          ? 'Headless CLI: --yolo has no per-edit approval parity.'
          : (risk === 'unattended' ? 'Unattended (auto-apply) — review the result.' : null),
      };
    });
    const tasks = taskStore.listTasks();
    const leaves = [];
    for (const run of taskStore.listRuns()) {
      if (!usageLedger.normalizeUsage(run.usage)) continue;
      const entry = usageLedger.makeEntry(run.usage, { provenance: run.engine === 'cli' ? 'cli' : 'provider' });
      if (entry) leaves.push(entry);
    }
    const total = usageLedger.sumLeaves(leaves);
    let approvals = 0;
    try { approvals = agent.listPendingApprovals().length; } catch (_) {}
    const recentErrors = audit.list({ limit: 50 }).filter((e) => /(^|\.)(error|failed)$/.test(e.kind)).slice(0, 3).map((e) => ({ ts: e.ts, kind: e.kind, summary: e.summary }));
    const warnings = [];
    const drift = await capabilityDrift();
    if (!drift.ok) warnings.push({ kind: 'capability-drift', message: drift.warnings.join('; ') });
    if (git && git.unavailable) warnings.push({ kind: 'git-unavailable', message: 'Git is unavailable in this environment — status is unknown, not clean.' });
    if (!providers.ccApiKey()) warnings.push({ kind: 'no-provider-key', message: 'No Command Code provider key is configured; API runs will fail until one is set.' });
    const bud = taskStore.getBudget();
    const budgetOver = bud.thresholdTokens > 0 && total.totalTokens >= bud.thresholdTokens;
    if (budgetOver && !bud.confirmed) warnings.push({ kind: 'budget-paused', message: 'Usage budget threshold reached (' + total.totalTokens + ' / ' + bud.thresholdTokens + ' tokens) — dispatch paused until confirmed.' });
    return {
      workspace: {
        name: path.basename(ROOT),
        git: { repo: !!(git && git.repo), branch: (git && git.branch) || null, dirty: git && Array.isArray(git.files) ? git.files.length : 0, unavailable: !!(git && git.unavailable) },
      },
      activeRuns: active,
      approvals: { pending: approvals },
      tasks: {
        running: tasks.filter((t) => t.status === 'running').length,
        queued: tasks.filter((t) => t.status === 'queued').length,
        blocked: tasks.filter((t) => t.status === 'blocked').length,
        failed: tasks.filter((t) => t.status === 'failed').length,
      },
      usage: { totalTokens: total.totalTokens, provenance: total.provenance, leaves: total.leaves, cost: total.cost },
      budget: { thresholdTokens: bud.thresholdTokens || null, confirmed: bud.confirmed, over: budgetOver },
      controls: { cancel: true, pause: false, resume: false, note: 'Run cancellation is supported; pausing/resuming a live provider stream is not.' },
      capabilityDrift: { ok: drift.ok, cliVersion: drift.version || null, warnings: drift.warnings },
      recentErrors,
      warnings,
    };
  }
  const api = {
    startRun, cancelRun, listRuns,
    // Test seams (same pattern as terminal._sessions): drive the stale sweep
    // deterministically and inspect/backdate run records.
    _sweepStaleRuns: () => sweepStaleRuns(),
    _runRecord: (runId) => runs.get(runId) || null,
    resolveApproval: (id, approved) => handleApproval({ id, approved }),
    getRoot: () => ROOT,
    setRoot: (target) => {
      ROOT = path.resolve(target);
      sessions.load(ROOT);
  staging.attachRoot(ROOT);
      taskStore.attachRoot(ROOT);
      contextSnapshots.attachRoot(ROOT);
  workingMemory.attachRoot(ROOT);
      purgeReplay();
      broadcast('workspace-changed', { root: ROOT });
      return ROOT;
    },
    getStatus: async () => {
      const [cliStatus, version] = await Promise.all([cli.getStatus(ROOT), cli.getVersion()]);
      return { cli: cliStatus, version, root: ROOT, apiKey: !!providers.ccApiKey(), defaultModel: DEFAULT_MODEL, telegram: telegramState(), providers: providers.providerCatalog(), staged: staging.listStages({ status: 'pending' }).length, riskScoring: process.env.CC_RISK_SCORING === '1' };
    },
    telegramState: () => telegramState(),
    telegramCtl: (body) => telegramCtl(body),
    sessions, staging, terminal, memory, taskStore, scheduler, capabilities, contextSnapshots, workingMemory, memoryV2, memoryIndex, audit, workflows,
  };
  return {
    server, api, getRoot: api.getRoot, setRoot: api.setRoot,
    close: () => new Promise((r) => {
      for (const off of unsubscribes.splice(0)) { try { off(); } catch (_) {} }
      try { clearInterval(staleTimer); } catch (_) {}
      // Settle every parked approval before teardown. An approval is a live
      // promise holding a ref'd expiry timer; abandoning it would keep the
      // process alive until the 10-minute timeout, and would leave a run
      // parked with no way to reach a terminal state. Denying is the safe
      // settle: nothing is applied, and the run ends as aborted/rejected.
      try {
        for (const pending of agent.listPendingApprovals()) {
          try { agent.resolveApproval(pending.id, false); } catch (_) {}
        }
      } catch (_) {}
      try { sessions.flushPersist(); } catch (_) {}
      try { staging.flushStagingPersists(); } catch (_) {}
      try { taskStore.flushPersist(); } catch (_) {}
      try { contextSnapshots.flushPersist(); } catch (_) {}
      try { workingMemory.flushPersist(); } catch (_) {}
      try { audit.flushPersist(); } catch (_) {}
      try { terminal.killAllSessions(); } catch (_) {}
      purgeReplay();
      server.close(() => r());
      // Idle keep-alive connections are NOT ended by server.close() — they sit
      // until the client times them out, which holds a ref'd socket handle and
      // delays process exit (measured: ~10 min linger in node:test, 664 s CI
      // chain). End them explicitly; also the right behaviour for Electron
      // quit and Ctrl-C.
      try { if (typeof server.closeIdleConnections === 'function') server.closeIdleConnections(); } catch (_) {}
      try { if (typeof server.closeAllConnections === 'function') server.closeAllConnections(); } catch (_) {}
      // safety: don't hang close() on lingering keep-alive sockets
      setTimeout(() => r(), 500).unref?.();
    }),
  };
}

/* Telegram bridge singleton (set by server/telegram.js when started) */
let telegramBridge = null;
function telegramState() {
  if (!telegramBridge) return { enabled: false, paired: false, chats: 0, mode: null, note: 'not started â€” set TELEGRAM_BOT_TOKEN' };
  try { return telegramBridge.state(); } catch (e) { return { enabled: false, error: String(e && e.message || e) }; }
}
function telegramCtl(body) {
  if (!telegramBridge) return { ok: false, error: 'telegram bridge not started' };
  try { return telegramBridge.control(body || {}); } catch (e) { return { ok: false, error: String(e && e.message || e) }; }
}
function setTelegramBridge(b) { telegramBridge = b; }

/* Approval resolution shared by HTTP + bridges. `approved` may be
 * true | false | 'stage' (park the edit for review). */
function handleApproval(body) {
  const decision = body.approved === 'stage' ? 'stage' : !!body.approved;
  const ok = agent.resolveApproval(body.id, decision);
  broadcast('agent-event', { type: 'approval-resolved', id: body.id, approved: decision });
  return { ok };
}
/* Record a review decision on the owning session's timeline (if known),
 * so restored sessions show the outcome even after a server restart. */
function appendStageTimeline(st, entry) {
  try {
    if (st && st.sessionId) {
      sessions.appendTimeline(st.sessionId, [{ runId: st.runId, ts: Date.now(), ...entry }]);
    }
  } catch (_) {}
}
function publicStage(st) {
  if (!st) return null;
  return {
    id: st.id, runId: st.runId, path: st.path, tool: st.tool, delete: !!st.delete,
    before: st.before, after: st.after, hunks: st.hunks, add: st.add, del: st.del,
    status: st.status, createdAt: st.createdAt, decidedAt: st.decidedAt, baseHash: st.baseHash,
  };
}

/* standalone entrypoint */
if (require.main === module) {
  const rootArg = path.resolve(process.argv[2] || APP_DIR);
  const port = Number(process.env.CC_UI_PORT || process.argv[3] || 5173);
  const created = createServer({ root: rootArg });
  const { server } = created;
  // Listen failures (EADDRINUSE is the common one: another instance or the
  // dev server already holds the port) get a plain-language exit — the
  // unhandled 'error' event otherwise crashes with a raw stack.
  server.on('error', (e) => {
    if (e && e.code === 'EADDRINUSE') {
      console.error('Port ' + port + ' is already in use — another Command Code Desktop instance is probably running.');
      console.error('Stop it, or pick another port: CC_UI_PORT=5174 node server.js  ·  Desktop app: npm run desktop');
    } else {
      console.error('Failed to start server:', e && e.stack || e);
    }
    process.exit(1);
  });
  server.listen(port, '127.0.0.1', () => {
    console.log('Command Code Desktop -> http://127.0.0.1:' + port + '  workspace: ' + rootArg);
  });
  // Graceful shutdown: flush coalesced writes (sessions/staging), kill
  // terminal shells, unsubscribe hooks — a hard kill would lose the
  // <=250ms coalesce windows and orphan shell processes.
  let shuttingDown = false;
  const shutdown = (sig) => {
    if (shuttingDown) { process.exit(1); }
    shuttingDown = true;
    console.log('[' + sig + '] shutting down...');
    created.close().then(() => process.exit(0)).catch(() => process.exit(1));
    setTimeout(() => process.exit(1), 3000).unref?.();
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

module.exports = { createServer, onEvent, broadcast, setTelegramBridge, APP_DIR, DEFAULT_MODEL };
