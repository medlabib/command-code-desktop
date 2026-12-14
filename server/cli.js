'use strict';
/* Real Command Code CLI integration (v0.44+ verified locally).
 * Binary resolution: prefer the package entrypoint run directly with node
 * (avoids the Windows .ps1 shim mangling quoted prompts). Falls back to
 * `cmdc` / `command-code` on PATH.
 * Headless runs: `cmdc -p "<prompt>" --output-format json` streams NDJSON
 * AgentEvent frames + one final result line. Edits/shell in headless mode
 * require --yolo (docs: headless permissions), so agent/yolo map to --yolo,
 * plan maps to --plan (read-only).
 */

const fs = require('fs');
const path = require('path');
const { run, spawnLines } = require('./helpers');

function findCliEntry() {
  const candidates = [];
  if (process.env.APPDATA) candidates.push(path.join(process.env.APPDATA, 'npm', 'node_modules', 'command-code', 'dist', 'index.mjs'));
  candidates.push(path.join(process.env.USERPROFILE || '', 'AppData', 'Roaming', 'npm', 'node_modules', 'command-code', 'dist', 'index.mjs'));
  candidates.push(path.join(process.env.HOME || '', '.npm-global', 'lib', 'node_modules', 'command-code', 'dist', 'index.mjs'));
  candidates.push('/usr/local/lib/node_modules/command-code/dist/index.mjs');
  candidates.push('/usr/lib/node_modules/command-code/dist/index.mjs');
  for (const c of candidates) { try { if (fs.existsSync(c)) return c; } catch (_) {} }
  return null;
}

function cliInvocation(args) {
  const entry = findCliEntry();
  if (entry) return { cmd: process.execPath, args: [entry, ...args] };
  // Windows shim name is cmdc; elsewhere command-code.
  return { cmd: process.platform === 'win32' ? 'cmdc' : 'command-code', args, shell: false };
}

async function runRaw(args, opts = {}) {
  const inv = cliInvocation(args);
  return run(inv.cmd, inv.args, { cwd: opts.cwd, timeoutMs: opts.timeoutMs || 60000, shell: inv.shell, maxOut: 1024 * 1024 });
}

async function getStatus(cwd) {
  // Preferred: status --json
  let r = await runRaw(['status', '--json'], { cwd: cwd || process.cwd(), timeoutMs: 30000 });
  try {
    const line = r.stdout.split('\n').map((s) => s.trim()).find((s) => s.startsWith('{'));
    if (line) {
      const j = JSON.parse(line);
      return { authenticated: !!j.authenticated, user: j.user || null, provider: j.provider || 'command-code', model: j.model || null, version: j.version || null, source: 'cli status --json' };
    }
  } catch (_) {}
  // Fallback: auth.json presence (no key material exposed)
  try {
    const p = path.join(process.env.USERPROFILE || process.env.HOME || '', '.commandcode', 'auth.json');
    const raw = require('./helpers').readTextCapped(p, 256 * 1024);
    if (raw) {
      const j = JSON.parse(raw);
      if (j && j.apiKey) return { authenticated: true, user: j.userName || null, provider: 'command-code', model: null, version: null, source: 'auth.json' };
    }
  } catch (_) {}
  return { authenticated: false, user: null, provider: 'command-code', model: null, version: null, source: 'none' };
}

async function getVersion() {
  const r = await runRaw(['--version'], { timeoutMs: 20000 });
  // A failed spawn must read as "unknown version" (null), never as the
  // error text masquerading as a version string in status surfaces.
  if (r.code !== 0) return null;
  return (r.stdout || '').trim().split('\n')[0] || null;
}

async function listModelsCli(cwd) {
  const r = await runRaw(['--list-models'], { cwd, timeoutMs: 60000 });
  // A failed spawn (EPERM/ENOENT/blocked shell) must read as a source ERROR,
  // not ok:true with zero models — the picker would otherwise present an
  // empty CLI catalog as truth (round-91 getVersion rule, applied here).
  if (r.code !== 0) throw new Error('CLI model list failed' + (r.stderr ? ': ' + String(r.stderr).trim().split('\n').pop().slice(0, 160) : ' (exit ' + r.code + ')'));
  const text = r.stdout || r.stderr || '';
  const models = [];
  let group = '';
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    if (/^[A-Z][A-Za-z ]+$/.test(line) && !line.includes('/') && line.length < 30 && !models.length || /^(Open Source|Anthropic|OpenAI|Google|Pebble|Meta|Mistral|xAI|DeepSeek|Qwen|Sakana|Moonshot|Zhipu|MiniMax|Other)$/.test(line)) { group = line; continue; }
    const m = line.match(/^(\S+)\s{2,}(.+)$/);
    if (m && (m[1].includes('/') || /^[a-z0-9][a-z0-9._:-]*$/i.test(m[1]))) {
      models.push({ id: m[1], description: m[2].trim().slice(0, 140), group: group || undefined, source: 'cli' });
    }
  }
  return models;
}

const PERMISSION_FLAGS = {
  plan: ['--plan', '--permission-mode', 'plan'],
  agent: ['--yolo'],           // headless: edits blocked unless --yolo (UI above it gates provider mode)
  yolo: ['--yolo', '--dangerously-skip-permissions'],
  swarm: ['--yolo'],
  orchestrator: ['--yolo'],
  accept: ['--yolo', '--permission-mode', 'accept-edits'],
};

/*
 * Stream a headless CLI run. opts: {prompt, cwd, model, mode, maxTurns, resumeId, continueLast, forkSession, signal, emit, onStderrLine}
 * Emits normalized events; resolves {code, result, events:count}.
 */
/*
 * Build the argv for a headless run. Caller-supplied values (model, effort,
 * resumeId) are an injection surface: spawn is argv-form (no shell), but a
 * value like `--dangerously-skip-permissions` could still be parsed as a
 * fresh flag and silently escalate past the selected mode. So option values
 * are charset-validated (model ids, effort levels, session ids) and any
 * dash-leading value is refused; maxTurns is clamped to an integer range.
 * Throws on invalid input — callers surface it as a run error, never spawn.
 */
const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:\/-]*$/;
const EFFORT_RE = /^(low|medium|high|xhigh|max|\d+)$/i;
const RESUME_ID_RE = /^[A-Za-z0-9._:-]+$/;
function buildRunPrintArgs(opts) {
  const args = ['-p', String(opts.prompt || '')];
  if (opts.model != null && opts.model !== '') {
    const model = String(opts.model);
    if (model.startsWith('-') || !MODEL_ID_RE.test(model) || model.length > 200) throw new Error('invalid model id for CLI run: ' + model.slice(0, 60));
    args.push('-m', model);
  }
  const turns = Math.floor(Number(opts.maxTurns));
  args.push('--max-turns', String(Number.isFinite(turns) && turns > 0 ? Math.min(turns, 1000) : 100));
  args.push('--skip-onboarding');
  for (const f of (PERMISSION_FLAGS[opts.mode] || PERMISSION_FLAGS.agent)) args.push(f);
  if (opts.resumeId) {
    const resumeId = String(opts.resumeId);
    if (resumeId.startsWith('-') || !RESUME_ID_RE.test(resumeId) || resumeId.length > 200) throw new Error('invalid resume session id for CLI run');
    args.push('--resume', resumeId);
  }
  else if (opts.continueLast) args.push('--continue');
  if (opts.forkSession) args.push('--fork-session');
  if (opts.effort != null && opts.effort !== '') {
    const effort = String(opts.effort);
    if (effort.startsWith('-') || !EFFORT_RE.test(effort)) throw new Error('invalid effort level for CLI run: ' + effort.slice(0, 40));
    args.push('--effort', effort);
  }
  args.push('--output-format', 'json');
  return args;
}

function runPrint(opts) {
  const args = buildRunPrintArgs(opts);

  const inv = cliInvocation(args);
  let result = null, eventCount = 0, sawJson = false, spawnError = null;
  const { done } = spawnLines(inv.cmd, inv.args, {
    cwd: opts.cwd,
    signal: opts.signal,
    onStderr: (chunk) => {
      if (opts.onStderrLine) for (const l of String(chunk).split('\n')) if (l.trim()) opts.onStderrLine(l);
    },
  }, (line) => {
    const t = line.trim();
    if (!t) return;
    if (t.startsWith('__spawn_error__')) {
      // Record the launch failure; the completion path in server.js turns
      // this into exactly one terminal run-error (no duplicate advice suffix,
      // no run-error + run-done pair).
      spawnError = t.slice('__spawn_error__ '.length);
      return;
    }
    let obj = null;
    try { obj = JSON.parse(t); } catch (_) {}
    if (obj && (obj.type === 'event' || obj.type === 'result')) {
      sawJson = true;
      eventCount++;
      if (obj.type === 'result') {
        result = obj;
        opts.emit({ type: 'cli-result', subtype: obj.subtype, stopReason: obj.stopReason, sessionId: obj.sessionId, usage: normalizeCliUsage(obj.usage), durationMs: obj.durationMs, finalText: obj.finalText || '', error: obj.error });
      } else {
        const ev = obj.event || {};
        opts.emit({ type: 'cli-event', event: ev });
        if (ev.type === 'tool_running') {
          opts.emit({ type: 'tool-start', id: ev.toolCallId || ('cli-' + eventCount), name: ev.toolName || 'tool', summary: ev.description || ev.toolName || '', source: 'cli' });
        }
      }
      return;
    }
    // Non-JSON stdout (text fallback / mixed): forward as log text
    opts.emit({ type: 'cli-text', text: t });
  });
  return done.then((code) => ({ code, result, eventCount, sawJson, spawnError }));
}

/* Normalize CLI usage to the app-wide {prompt_tokens, completion_tokens,
 * total_tokens} shape the renderer + timeline expect (same contract the API
 * adapters and agent accumulator produce). The CLI's own result frames may
 * use input/output_tokens or totalTokenCount-style fields; null stays null
 * so "no usage reported" remains distinguishable from zero. */
function normalizeCliUsage(u) {
  if (!u || typeof u !== 'object') return null;
  const prompt = Number(u.prompt_tokens ?? u.input_tokens ?? u.inputTokenCount ?? u.promptTokenCount ?? 0) || 0;
  const completion = Number(u.completion_tokens ?? u.output_tokens ?? u.outputTokenCount ?? u.candidatesTokenCount ?? 0) || 0;
  const declared = Number(u.total_tokens ?? u.totalTokenCount ?? 0) || 0;
  return { prompt_tokens: prompt, completion_tokens: completion, total_tokens: declared || prompt + completion };
}

/* Read-only CLI surface for /api/cli. Mutating verbs (update/config/feedback)
 * and arbitrary sub-verbs/flags are deliberately NOT reachable here: this
 * bridge exists to read status/info, and anything beyond `[sub]` / `[sub,
 * '--json']` would let flag- or sub-verb-injection turn a read surface into
 * a mutation surface (e.g. `mcp add`). Legitimate mutations go through the
 * explicit run paths (API approvals / CLI engine), never this bridge. */
const SUBCOMMANDS = new Set(['info', 'status', 'whoami', 'help', 'taste', 'mcp', 'skills', 'plugins', 'mods', 'providers']);
const ALLOWED_FLAGS = new Set(['--json']);
async function runSubcommand(args, cwd) {
  const list = (args || []).map(String);
  if (!list.length || !SUBCOMMANDS.has(list[0])) throw new Error('unsupported subcommand: ' + list[0]);
  if (list.length > 2) throw new Error('too many arguments for subcommand bridge (max: <subcommand> [--json])');
  for (const a of list.slice(1)) {
    if (!ALLOWED_FLAGS.has(a)) throw new Error('unsupported argument for subcommand bridge: ' + a + ' (only --json is allowed)');
  }
  const r = await runRaw(list, { cwd, timeoutMs: 120000 });
  return { code: r.code, stdout: r.stdout, stderr: r.stderr };
}

module.exports = { findCliEntry, cliInvocation, runRaw, getStatus, getVersion, listModelsCli, runPrint, buildRunPrintArgs, runSubcommand, PERMISSION_FLAGS, normalizeCliUsage };
