'use strict';
/* Interactive terminal sessions (no native PTY dependency).
 *
 * Strategy: on Windows spawn powershell.exe with piped stdio and keep it
 * alive as a persistent REPL child; on POSIX spawn bash similarly. This is
 * not a true TTY (no echo of typed chars, no cursor addressing), but it is
 * a real long-lived interactive shell the UI can drive: write commands,
 * read streamed output, resize is a no-op (documented), kill terminates.
 * Output is buffered (bounded) and replayed on (re)attach via REST polling
 * or streamed over SSE as `terminal-output` events.
 *
 * Security: sessions run with the workspace as cwd; only local UI callers
 * (loopback server) can create them. This matches the existing one-shot
 * terminal route's trust level.
 */

const { spawn } = require('child_process');
const crypto = require('crypto');

const sessions = new Map(); // id -> session
const MAX_BUFFER = 256 * 1024;

function createSession({ cwd, shell, emit }) {
  pruneSessions();
  const id = 'term-' + crypto.randomBytes(4).toString('hex');
  const { shellFor } = require('./helpers');
  const sh = shellFor();
  const cmd = shell || sh.cmd;
  // POSIX: bare `bash` reading stdin from a pipe (no -i: interactive mode
  // sources ~/.bashrc and expects job control, which a pipe cannot provide).
  const args = shell ? [] : sh.argsForSession();
  let child;
  try {
    child = spawn(cmd, args, { cwd, env: process.env, stdio: ['pipe', 'pipe', 'pipe'], shell: false });
  } catch (e) {
    return Promise.reject(new Error('failed to start shell: ' + (e && e.message || e)));
  }
  const session = {
    id, cwd, cmd, startedAt: Date.now(), alive: true, exitCode: null, error: null,
    buffer: '', seq: 0, child, emit: emit || null,
  };
  const push = (text, stream) => {
    if (!text) return;
    session.buffer += text;
    if (session.buffer.length > MAX_BUFFER) session.buffer = session.buffer.slice(-MAX_BUFFER);
    session.seq++;
    if (session.emit) { try { session.emit({ type: 'terminal-output', sessionId: id, seq: session.seq, stream, text }); } catch (_) {} }
  };
  child.stdout.on('data', (d) => push(d.toString(), 'stdout'));
  child.stderr.on('data', (d) => push(d.toString(), 'stderr'));
  child.stdin.on('error', () => {});
  child.on('error', (e) => { session.error = String(e && e.message || e); push('\n[terminal error: ' + session.error + ']\n', 'stderr'); session.alive = false; });
  child.on('close', (code) => {
    session.alive = false;
    session.exitCode = code == null ? -1 : code;
    push('\n[process exited ' + session.exitCode + ']\n', 'stderr');
    if (session.emit) { try { session.emit({ type: 'terminal-exit', sessionId: id, code: session.exitCode }); } catch (_) {} }
  });
  sessions.set(id, session);
  // greeting
  push('Command Code terminal — ' + cmd + ' @ ' + cwd + '\n', 'stdout');
  // Await the child's 'spawn' event (fires only on successful launch) with
  // a short grace window: spawn failures (EPERM in sandboxes, ENOENT for a
  // missing shell) arrive asynchronously — surface them as a rejected
  // create instead of a 200 with a dead session.
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return; settled = true;
      if (session.alive) resolve(sessionView(session, true));
      else { sessions.delete(id); reject(new Error('failed to start shell "' + cmd + '": ' + (session.error || 'exited immediately'))); }
    }, 250);
    child.on('spawn', () => {
      if (settled) return; settled = true; clearTimeout(timer);
      resolve(sessionView(session, true));
    });
    child.on('error', () => {
      if (settled) return; settled = true; clearTimeout(timer);
      sessions.delete(id);
      reject(new Error('failed to start shell "' + cmd + '": ' + (session.error || 'spawn failed')));
    });
  });
}
function sessionView(s, includeBuffer) {
  return {
    id: s.id, cwd: s.cwd, cmd: s.cmd, alive: s.alive, exitCode: s.exitCode,
    startedAt: s.startedAt, seq: s.seq, error: s.error || null,
    ...(includeBuffer ? { buffer: s.buffer } : {}),
  };
}

/* Prune dead sessions (keep the live ones + most recent dead for replay).
 * Called on create/list so a leaked tab can't grow the map forever. */
function pruneSessions(now = Date.now()) {
  const DEAD_TTL_MS = 10 * 60 * 1000;
  for (const [id, s] of sessions) {
    if (!s.alive && now - s.startedAt > DEAD_TTL_MS) sessions.delete(id);
  }
  // hard cap: evict oldest dead first, then oldest overall
  while (sessions.size > 16) {
    let victim = null;
    for (const [id, s] of sessions) { if (!s.alive) { victim = id; break; } }
    if (!victim) victim = sessions.keys().next().value;
    killSession(victim);
  }
}
function killAllSessions() {
  for (const id of [...sessions.keys()]) killSession(id);
}
function getSession(id) { const s = sessions.get(id); return s ? sessionView(s, true) : null; }
function listSessions() { pruneSessions(); return [...sessions.values()].map((s) => sessionView(s, false)); }
function writeInput(id, text) {
  const s = sessions.get(id);
  if (!s || !s.alive) throw new Error('terminal session not found or exited: ' + id);
  const line = String(text == null ? '' : text);
  s.child.stdin.write(line.endsWith('\n') ? line : line + '\n');
  return { ok: true, seq: s.seq };
}
function killSession(id) {
  const s = sessions.get(id);
  if (!s) return false;
  try { s.child.kill(); } catch (_) {}
  sessions.delete(id);
  return true;
}
function setEmit(id, emit) { const s = sessions.get(id); if (s) s.emit = emit; }

module.exports = { createSession, getSession, listSessions, writeInput, killSession, setEmit, pruneSessions, killAllSessions, _sessions: sessions };
