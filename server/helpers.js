'use strict';
/* Shared small utilities for the Command Code Desktop server. Zero dependencies. */

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const readline = require('readline');

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  // no-store on every API response: sensitive reads (export, memory,
  // single-session, audit) must never sit in a browser/intermediary cache;
  // nosniff prevents content-type confusion on JSON payloads.
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body), 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  res.end(body);
}
function sendError(res, code, message) {
  // Never leak absolute filesystem paths (or stack-shaped text) to clients:
  // Node fs errors embed them ('ENOENT ... stat 'C:\Users\...\file''). Reduce
  // quoted absolute paths to their basename; everything else passes through.
  let msg = String(message || 'error');
  msg = msg.replace(/'([A-Za-z]:\\[^']+)'/g, (m, p) => "'" + p.split(/[\\/]/).pop() + "'");
  msg = msg.replace(/'(\/[^']+)'/g, (m, p) => "'" + p.split('/').pop() + "'");
  if (/\nat\s+.+\(.+:\d+:\d+\)/.test(msg) || msg.includes('node:internal')) msg = 'request failed';
  sendJson(res, code, { error: msg });
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      if (size > 25 * 1024 * 1024) return; // cap tripped: discard the rest
      size += c.length;
      if (size > 25 * 1024 * 1024) {
        const e = new Error('request too large'); e.status = 413; reject(e);
        // Defer the destroy one tick so the router catch-all can flush the
        // 413 response first — destroying synchronously turns it into an
        // opaque ECONNRESET for the client.
        setImmediate(() => { try { req.destroy(); } catch (_) {} });
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      let parsed;
      try { parsed = JSON.parse(raw); } catch (_) { const e = new Error('invalid JSON body'); e.status = 400; return reject(e); }
      // Handlers assume an object body; null/primitives would crash property
      // reads (null.scope → TypeError → 500). Coerce to {} (arrays pass:
      // named-prop reads on them are harmless and already tolerated).
      if (parsed === null || typeof parsed !== 'object') parsed = {};
      resolve(parsed);
    });
    req.on('error', reject);
  });
}

/* Platform shell selection — single source of truth for every spawn site.
 * Returns {cmd, argsFor(command)}: PowerShell -Command on Windows,
 * bash -c elsewhere. Interactive sessions use shellArgsForSession(). */
function shellFor(platform = process.platform) {
  const isWin = platform === 'win32';
  return {
    cmd: isWin ? 'powershell.exe' : 'bash',
    argsFor: (command) => (isWin ? ['-NoProfile', '-Command', command] : ['-c', command]),
    argsForSession: () => (isWin ? ['-NoProfile', '-NoLogo', '-Command', '-'] : []),
    isWin,
  };
}

/* Run a command, resolve {code, stdout, stderr}. */
function run(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(cmd, args, {
        cwd: opts.cwd, env: { ...process.env, ...(opts.env || {}) },
        shell: opts.shell || false, stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (e) { return resolve({ code: -1, stdout: '', stderr: String(e && e.message || e) }); }
    let out = '', err = '';
    const cap = opts.maxOut || 1024 * 1024;
    child.stdout.on('data', (d) => { if (out.length < cap) out += d.toString(); });
    child.stderr.on('data', (d) => { if (err.length < cap) err += d.toString(); });
    const timer = opts.timeoutMs ? setTimeout(() => { try { child.kill(); } catch (_) {} }, opts.timeoutMs) : null;
    child.on('error', (e) => { if (timer) clearTimeout(timer); resolve({ code: -1, stdout: out, stderr: err + String(e && e.message || e) }); });
    child.on('close', (code) => { if (timer) clearTimeout(timer); resolve({ code: code == null ? -1 : code, stdout: out, stderr: err }); });
  });
}

/* Spawn with streamed stdout lines; kills on abort signal. cb(line) may return false to stop. */
function spawnLines(cmd, args, opts, cb) {
  let child;
  try {
    child = spawn(cmd, args, {
      cwd: opts.cwd, env: { ...process.env, ...(opts.env || {}) },
      shell: opts.shell || false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (e) {
    // Synchronous spawn failure (EPERM in sandboxes, ENOENT, bad cwd…):
    // surface it through the same synthetic-line channel instead of throwing.
    const detail = 'Failed to launch "' + cmd + '" (' + String(e && e.message || e) + '). If this says EPERM/ENOENT: is the binary installed and on PATH? On Windows the CLI ships as `cmdc` (npm i -g command-code).';
    try { cb('__spawn_error__ ' + detail); } catch (_) {}
    return { child: null, done: Promise.resolve(-1) };
  }
  const rl = readline.createInterface({ input: child.stdout });
  let stopped = false;
  rl.on('line', (line) => { if (!stopped && cb(line) === false) stopped = true; });
  if (opts.onStderr) child.stderr.on('data', (d) => opts.onStderr(d.toString()));
  if (opts.signal) {
    const onAbort = () => {
      // Windows: kill() hits only the direct process — a shim-spawned CLI
      // worker (grandchild) would survive the abort and keep editing files.
      // taskkill /T takes the whole tree; any failure degrades to kill().
      if (process.platform === 'win32' && child.pid) {
        try {
          const tk = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', shell: false, windowsHide: true });
          tk.on('error', () => { try { child.kill(); } catch (_) {} });
          return;
        } catch (_) { /* fall through to kill() */ }
      }
      try { child.kill(); } catch (_) {}
    };
    if (opts.signal.aborted) onAbort();
    else opts.signal.addEventListener('abort', onAbort, { once: true });
  }
  // 'error' (e.g. spawn EPERM/ENOENT) may fire without 'close'; resolve once, emit a synthetic error line.
  const done = new Promise((resolve) => {
    let settled = false;
    child.on('error', (e) => {
      const detail = 'Failed to launch "' + cmd + '" (' + String(e && e.message || e) + '). If this says EPERM/ENOENT: is the binary installed and on PATH? On Windows the CLI ships as `cmdc` (npm i -g command-code).';
      try { cb('__spawn_error__ ' + detail); } catch (_) {}
      if (!settled) { settled = true; resolve(-1); }
    });
    child.on('close', (code) => { if (!settled) { settled = true; resolve(code == null ? -1 : code); } });
  });
  return { child, done };
}

/* ---- path safety: everything must stay inside the workspace root ---- */
function safeResolve(root, rel) {
  const abs = path.resolve(root, rel || '.');
  const r = path.resolve(root);
  if (abs !== r && !abs.startsWith(r + path.sep)) throw new Error('path escapes workspace');
  return abs;
}
/* Symlink-aware resolve for writes/reads: the lexically-resolved path is
 * checked, then its realpath (when it exists) must also stay inside root's
 * realpath. Prevents symlink escapes (e.g. link -> C:\Windows). */
function safeResolveReal(root, rel) {
  const abs = safeResolve(root, rel);
  try {
    const realRoot = fs.realpathSync(path.resolve(root));
    let probe = abs;
    // walk up to the nearest existing ancestor
    while (!fs.existsSync(probe)) {
      const parent = path.dirname(probe);
      if (parent === probe) break;
      probe = parent;
    }
    const realProbe = fs.realpathSync(probe);
    if (realProbe !== realRoot && !realProbe.startsWith(realRoot + path.sep)) {
      throw new Error('path escapes workspace through a symlink');
    }
    // if the full path exists, its realpath must be inside too
    if (fs.existsSync(abs)) {
      const realAbs = fs.realpathSync(abs);
      if (realAbs !== realRoot && !realAbs.startsWith(realRoot + path.sep)) {
        throw new Error('path escapes workspace through a symlink');
      }
    }
  } catch (e) {
    if (e && /escapes workspace/.test(e.message || '')) throw e;
    // ENOENT races etc.: fall back to lexical check result
  }
  return abs;
}
function relOf(root, abs) { return path.relative(root, abs).split(path.sep).join('/'); }

/* Stat-capped whole-file read for config/state JSON: returns null when the
 * file is missing, not a file, or over capBytes — callers degrade through
 * their existing catch/empty paths. Prevents a hostile/corrupt multi-GB
 * state file from being parsed wholesale on every boot/list/advertise. */
function readTextCapped(abs, capBytes) {
  try {
    const st = fs.statSync(abs);
    if (!st.isFile() || st.size > capBytes) return null;
    return fs.readFileSync(abs, 'utf8');
  } catch (_) { return null; }
}

/* Atomic whole-file write (tmp + rename): a crash/power-loss mid-write
 * leaves the previous file intact instead of a torn store that loaders
 * degrade to empty (silent data loss). Same pattern staging/sessions use. */
function atomicWriteFile(abs, content) {
  const dir = path.dirname(abs);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = abs + '.tmp-' + process.pid + '-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6);
  fs.writeFileSync(tmp, content, 'utf8');
  fs.renameSync(tmp, abs);
}

const IGNORE_DIRS = new Set(['.git', 'node_modules', '.commandcode', 'dist', 'build', '.next', 'out', 'target', '__pycache__', '.venv', 'venv', '.idea', '.vscode', '.npm-cache', '.cache', '.turbo', '.parcel-cache', 'dist-app', '.cmd-ui']);

/* Secret-bearing paths: never indexed by search/grep, never auto-included
 * as open-file context. Explicit user reads (read_file tool / editor open)
 * still work — this governs *automatic* inclusion, per guide decision 6. */
const SECRET_BASENAMES = new Set(['.env', '.env.local', '.env.production', 'id_rsa', 'id_ed25519', 'id_ecdsa', 'id_dsa', '.npmrc', '.pypirc', 'credentials', 'credentials.json', '.git-credentials', '.netrc', 'auth.json', 'secrets.json', 'service-account.json']);
function isSensitivePath(rel) {
  const parts = String(rel || '').split('/').filter(Boolean);
  const base = parts[parts.length - 1] || '';
  if (SECRET_BASENAMES.has(base)) return true;
  if (/^\.env($|\.)/.test(base) && base !== '.env.example' && base !== '.env.sample') return true;
  if (/\.(pem|key|p12|pfx|crt|cer|der)$/i.test(base)) return true;
  if (/\.key$/i.test(base)) return true;
  if (parts.some((p) => p === '.ssh' || p === '.aws' || p === '.gnupg' || p === '.kube')) return true;
  return false;
}

/* Minimal .gitignore matcher (cached per root+mtime): supports blank/comment
 * lines, directory patterns (`name/`), root-anchored (`/name`), glob `*`
 * within a segment, and `**` spanning segments. Negation (`!`) unsupported
 * by design — treated as non-matching (conservative: stays ignored). */
const gitignoreCache = new Map();
function loadGitignore(root) {
  const p = path.join(root, '.gitignore');
  let mtime = 0;
  try { mtime = fs.statSync(p).mtimeMs; } catch (_) { return []; }
  const hit = gitignoreCache.get(p);
  if (hit && hit.mtime === mtime) return hit.patterns;
  let patterns = [];
  try {
    patterns = fs.readFileSync(p, 'utf8').split('\n')
      .map((l) => l.trim()).filter((l) => l && !l.startsWith('#') && !l.startsWith('!'))
      .map((raw) => {
        const dirOnly = raw.endsWith('/');
        const anchored = raw.startsWith('/');
        const body = raw.replace(/^\//, '').replace(/\/$/, '');
        return { raw, dirOnly, anchored, body };
      });
  } catch (_) {}
  if (gitignoreCache.size > 64) gitignoreCache.clear();
  gitignoreCache.set(p, { mtime, patterns });
  return patterns;
}
function globToRegExp(glob) {
  // Hostile-workspace guard: a pathological pattern (**a**a**…b) against a
  // long path backtracks exponentially — each `.*` segment multiplies the
  // search space, so the gate is on `**` COUNT (input length alone is only
  // the multiplier). Over-gated patterns degrade to an escaped literal
  // match (still ignores exact paths — fail-safe for secrets, no regex
  // surface); patterns over 500 chars likewise.
  const starStar = (glob.match(/\*\*/g) || []).length;
  if (glob.length > 500 || starStar > 2) return new RegExp('^' + glob.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$');
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') { re += '.*'; i++; if (glob[i + 1] === '/') i++; }
      else re += '[^/]*';
    } else if ('+.^${}()|[]\\'.includes(c)) re += '\\' + c;
    else re += c;
  }
  return new RegExp('^' + re + '$');
}
function isGitignored(root, rel, isDir) {
  const patterns = loadGitignore(root);
  if (!patterns.length) return false;
  const norm = String(rel || '').split(path.sep).join('/');
  for (const pat of patterns) {
    if (pat.dirOnly && !isDir) {
      // still matches files under an ignored dir
      const dirRe = globToRegExp(pat.body);
      const segs = norm.split('/');
      for (let i = 0; i < segs.length - 0; i++) {
        if (dirRe.test(segs.slice(0, i + 1).join('/')) && i < segs.length) { if (i < segs.length - (isDir ? 0 : 0)) return true; }
      }
      continue;
    }
    if (pat.anchored) {
      if (globToRegExp(pat.body).test(norm)) return true;
      if (!pat.body.includes('/') && norm.split('/').some((s) => globToRegExp(pat.body).test(s))) return true;
    } else if (!pat.body.includes('/')) {
      if (norm.split('/').some((s) => globToRegExp(pat.body).test(s))) return true;
    } else {
      if (globToRegExp(pat.body).test(norm)) return true;
    }
  }
  return false;
}
/* One gate for automatic inclusion (search/grep/context): sensitive OR ignored. */
function isExcludedFromContext(root, rel, isDir) {
  if (isSensitivePath(rel)) return true;
  return isGitignored(root, rel, !!isDir);
}
const textCache = new Map(); // abs path -> {mtime, buf} (WeakMap keys must be objects — strings throw)
function isTextFile(abs) {
  try {
    const st = fs.statSync(abs);
    if (!st.isFile()) return false;
    // NOTE: no size clause here — this is a CONTENT classifier (sampled).
    // Whole-file size limits live in readFile (throws) — conflating the two
    // made every >2MB text file "binary" to range reads + the editor.
    let ent = textCache.get(abs);
    if (!ent || ent.mtime !== st.mtimeMs) {
      const fd = fs.openSync(abs, 'r');
      const want = Math.min(8192, st.size);
      const buf = Buffer.alloc(want);
      const bytesRead = fs.readSync(fd, buf, 0, want, 0);
      fs.closeSync(fd);
      // slice to bytes actually read — alloc() zero-padding would look "binary"
      ent = { mtime: st.mtimeMs, buf: buf.subarray(0, bytesRead) };
      if (textCache.size > 512) textCache.clear();
      textCache.set(abs, ent);
    }
    return !ent.buf.subarray(0, Math.min(ent.buf.length, 4096)).includes(0);
  } catch (_) { return false; }
}

/* Naive LCS line diff (files are small in this UI; LCS table is fine). */
function diffLines(aText, bText) {
  const a = String(aText).split('\n'), b = String(bText).split('\n');
  const n = a.length, m = b.length;
  if (n * m > 4_000_000) {
    // Fallback: whole-file hunk
    return { hunks: [{ type: 'replace', oldStart: 1, newStart: 1, lines: [...a.map((t) => ({ t: '-', text: t })), ...b.map((t) => ({ t: '+', text: t }))] }] };
  }
  const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--)
    dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const ops = [];
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) { ops.push({ t: ' ', text: a[i], oldLn: i + 1, newLn: j + 1 }); i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) { ops.push({ t: '-', text: a[i], oldLn: i + 1 }); i++; }
    else { ops.push({ t: '+', text: b[j], newLn: j + 1 }); j++; }
  }
  while (i < n) { ops.push({ t: '-', text: a[i], oldLn: i + 1 }); i++; }
  while (j < m) { ops.push({ t: '+', text: b[j], newLn: j + 1 }); j++; }
  // group into hunks with 3 lines of context
  const CTX = 3, hunks = [];
  let cur = null;
  const flush = () => { if (cur) { cur.lines = cur.lines; hunks.push(cur); cur = null; } };
  for (let k = 0; k < ops.length; k++) {
    const op = ops[k];
    if (op.t === ' ') {
      const nearChange = ops.slice(Math.max(0, k - CTX), Math.min(ops.length, k + CTX + 1)).some((o) => o.t !== ' ');
      if (cur && nearChange) cur.lines.push(op);
      else if (cur) { flush(); }
      continue;
    }
    if (!cur) {
      const pre = ops.slice(Math.max(0, k - CTX), k).filter((o) => o.t === ' ');
      cur = {
        type: 'replace',
        oldStart: (pre[0] && pre[0].oldLn) || op.oldLn || 1,
        newStart: (pre[0] && pre[0].newLn) || op.newLn || 1,
        lines: [...pre],
      };
    }
    cur.lines.push(op);
  }
  flush();
  for (const h of hunks) {
    h.oldStart = h.lines.find((l) => l.oldLn != null)?.oldLn ?? h.oldStart;
    h.newStart = h.lines.find((l) => l.newLn != null)?.newLn ?? h.newStart;
  }
  return { hunks };
}

function countChanges(hunks) {
  let add = 0, del = 0;
  for (const h of hunks) for (const l of h.lines) { if (l.t === '+') add++; else if (l.t === '-') del++; }
  return { add, del };
}

module.exports = { sendJson, sendError, readBody, run, spawnLines, shellFor, safeResolve, safeResolveReal, relOf, IGNORE_DIRS, isTextFile, diffLines, countChanges, isSensitivePath, loadGitignore, isGitignored, isExcludedFromContext, readTextCapped, atomicWriteFile };
