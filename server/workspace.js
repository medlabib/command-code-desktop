'use strict';
/* Workspace & git operations: tree walking, file CRUD, search, git status/diff, worktrees. */

const fs = require('fs');
const path = require('path');
const { run, safeResolve, safeResolveReal, relOf, IGNORE_DIRS, isTextFile, isExcludedFromContext } = require('./helpers');

const MAX_FILE = 2 * 1024 * 1024;
let versionCounter = 0;

function walkTree(root, rel = '', depth = 0, out = [], stats) {
  // Bounds: depth ≤ 12, ≤ 4000 nodes GLOBALLY (the counter is shared across
  // recursion via `stats`). Hitting either bound is reported via stats so
  // the UI never presents a partial tree as complete.
  const st = stats || (walkTree._lastStats = { nodes: 0, truncated: false, depthHit: false });
  if (depth > 12) { st.depthHit = true; st.truncated = true; return out; }
  if (st.nodes > 4000) { st.truncated = true; return out; }
  const abs = safeResolve(root, rel);
  let entries;
  try { entries = fs.readdirSync(abs, { withFileTypes: true }); } catch (_) { return out; }
  entries.sort((a, b) => (a.isDirectory() !== b.isDirectory() ? (a.isDirectory() ? -1 : 1) : a.name.localeCompare(b.name)));
  for (const e of entries) {
    if (e.isDirectory() && IGNORE_DIRS.has(e.name)) continue;
    if (st.nodes > 4000) { st.truncated = true; break; }
    const childRel = rel ? rel + '/' + e.name : e.name;
    st.nodes++;
    if (e.isDirectory()) {
      out.push({ name: e.name, path: childRel, dir: true, children: [] });
      walkTree(root, childRel, depth + 1, out[out.length - 1].children, st);
    } else if (e.isFile()) {
      out.push({ name: e.name, path: childRel, dir: false });
    }
  }
  return out;
}
function walkTreeWithStats(root) {
  const stats = { nodes: 0, truncated: false, depthHit: false };
  const tree = walkTree(root, '', 0, [], stats);
  return { tree, truncated: stats.truncated, nodes: stats.nodes, depthHit: stats.depthHit };
}

function readFile(root, rel) {
  const abs = safeResolveReal(root, rel);
  const st = fs.statSync(abs);
  if (!st.isFile()) throw new Error('not a file');
  if (st.size > MAX_FILE) throw new Error('file too large (' + (st.size / 1024).toFixed(0) + ' KB > 2 MB)');
  if (!isTextFile(abs)) return { binary: true, path: relOf(root, abs), size: st.size };
  return { path: relOf(root, abs), content: fs.readFileSync(abs, 'utf8'), size: st.size, mtime: st.mtimeMs };
}

function writeFile(root, rel, content) {
  const abs = safeResolveReal(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  const tmp = abs + '.tmp-' + process.pid + '-' + Date.now().toString(36);
  fs.writeFileSync(tmp, content, 'utf8');
  fs.renameSync(tmp, abs);
  return { path: relOf(root, abs), size: Buffer.byteLength(content), version: ++versionCounter };
}

function deleteFile(root, rel) {
  const abs = safeResolveReal(root, rel);
  const st = fs.statSync(abs);
  if (st.isDirectory()) throw new Error('deleteFile: not a file');
  fs.unlinkSync(abs);
  return { path: relOf(root, abs), version: ++versionCounter };
}
function moveFile(root, fromRel, toRel) {
  const from = safeResolveReal(root, fromRel);
  const to = safeResolveReal(root, toRel);
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.renameSync(from, to);
  return { from: relOf(root, from), to: relOf(root, to), version: ++versionCounter };
}
function readRange(root, rel, startLine, endLine) {
  // Range reads must work on >MAX_FILE files (that's their purpose): scan
  // line-by-line with a hard byte budget instead of loading the whole file.
  // Output format is unchanged (line-number prefixed lines).
  const abs = safeResolveReal(root, rel);
  const st = fs.statSync(abs);
  if (!st.isFile()) throw new Error('not a file');
  if (!isTextFile(abs)) return { binary: true, path: relOf(root, abs), size: st.size };
  const s = Math.max(1, startLine || 1);
  const wantEnd = endLine && endLine > 0 ? endLine : Infinity;
  const SCAN_CAP = 32 * 1024 * 1024; // stop scanning (and say so) beyond this
  const fd = fs.openSync(abs, 'r');
  try {
    const buf = Buffer.alloc(Math.min(st.size, 65536));
    let pos = 0, lineNo = 1, scanned = 0, truncated = false;
    const picked = [];
    let carry = '';
    let hitEnd = false;
    outer: while (pos < st.size) {
      if (scanned >= SCAN_CAP) { truncated = true; break; }
      const n = fs.readSync(fd, buf, 0, Math.min(buf.length, st.size - pos), pos);
      if (n <= 0) break;
      pos += n; scanned += n;
      const text = carry + buf.subarray(0, n).toString('utf8');
      const parts = text.split('\n');
      carry = parts.pop();
      for (const part of parts) {
        if (lineNo >= s && lineNo <= wantEnd) picked.push(part);
        lineNo++;
        if (lineNo > wantEnd) { hitEnd = true; truncated = pos < st.size; break outer; }
      }
    }
    if (!hitEnd && !truncated && pos >= st.size) {
      // final unterminated line (carry is '' when the file ends with \n —
      // that last real line was already counted in-loop)
      if (lineNo >= s && lineNo <= wantEnd && (carry.length > 0 || st.size === 0)) picked.push(carry);
    }
    const e = picked.length ? s + picked.length - 1 : s - 1;
    return {
      path: relOf(root, abs), startLine: s, endLine: e,
      totalLines: truncated || hitEnd ? null : lineNo,
      scannedBytes: scanned, truncated,
      content: picked.map((l, i) => String(s + i).padStart(4, ' ') + '  ' + l).join('\n'),
    };
  } finally { fs.closeSync(fd); }
}

function searchFiles(root, query, opts = {}) {
  const q = String(query || '').toLowerCase();
  if (!q) return { results: [], truncated: false, scanned: 0 };
  const out = [];
  const stack = [''];
  const limit = opts.limit || 60;
  let scanned = 0;
  let hitScanCap = false;
  // Traversal-capped like grepFiles: without a scanned bound, a huge
  // workspace walks to exhaustion just to answer "no matches".
  while (stack.length && out.length < limit && scanned < 2500) {
    const rel = stack.pop();
    let entries;
    try { entries = fs.readdirSync(safeResolve(root, rel), { withFileTypes: true }); } catch (_) { continue; }
    for (const e of entries) {
      const p = rel ? rel + '/' + e.name : e.name;
      if (e.isDirectory()) { if (!IGNORE_DIRS.has(e.name) && !isExcludedFromContext(root, p, true)) stack.push(p); }
      else if (e.isFile()) {
        if (isExcludedFromContext(root, p, false)) continue;
        scanned++;
        if (scanned >= 2500) { hitScanCap = true; break; } // exact cap mid-directory too (entries may remain unexamined here)
        if (e.name.toLowerCase().includes(q) || p.toLowerCase().includes(q)) {
          out.push(p);
          if (out.length >= limit) break; // exact cap (was batch-overshooting per directory)
        }
      }
    }
  }
  // truncated when a cap stopped the walk early: matches cap with dirs
  // unexplored, or scanned cap reached (mid-dir entries may be unexamined)
  return { results: out, truncated: hitScanCap || (out.length >= limit && stack.length > 0), scanned };
}

function grepFiles(root, query, opts = {}) {
  const q = String(query || '');
  if (!q) return { results: [], truncated: false, scanned: 0 };
  const out = [];
  const limit = opts.limit || 120;
  const onlyUnder = opts.onlyUnder ? String(opts.onlyUnder).replace(/\\/g, '/').replace(/\/+$/, '') : '';
  const stack = [onlyUnder || ''];
  let files = 0;
  let hitFileCap = false;
  while (stack.length && files < 2500 && out.length < limit) {
    const rel = stack.pop();
    let entries;
    try { entries = fs.readdirSync(safeResolve(root, rel), { withFileTypes: true }); } catch (_) { continue; }
    for (const e of entries) {
      const p = rel ? rel + '/' + e.name : e.name;
      if (e.isDirectory()) { if (!IGNORE_DIRS.has(e.name) && !isExcludedFromContext(root, p, true)) stack.push(p); continue; }
      if (!e.isFile()) continue;
      if (isExcludedFromContext(root, p, false)) continue;
      const abs = safeResolve(root, p);
      let st;
      try { st = fs.statSync(abs); } catch (_) { continue; }
      if (st.size > 512 * 1024) continue;
      files++;
      if (files >= 2500) { hitFileCap = true; break; } // exact cap mid-directory too
      let text;
      try { text = fs.readFileSync(abs, 'utf8'); } catch (_) { continue; }
      if (text.includes('\0')) continue;
      const lines = text.split('\n');
      for (let i = 0; i < lines.length && out.length < limit; i++) {
        if (lines[i].includes(q)) out.push({ path: p, line: i + 1, text: lines[i].trim().slice(0, 240) });
      }
    }
  }
  const truncated = out.length >= limit || hitFileCap;
  return { results: out, truncated, scanned: files };
}

/* ---------------- git ---------------- */
/* Tri-state: true (repo) | false (not a repo) | null (git unavailable/failed).
 * Callers must distinguish — "git missing on PATH" must never look like
 * "clean working tree". */
async function gitProbe(root) {
  const r = await run('git', ['rev-parse', '--is-inside-work-tree'], { cwd: root });
  if (r.stdout.trim() === 'true') return true;
  if (r.stdout.trim() === 'false') return false;
  // git echoes 'fatal: not a git repository' on stderr with exit 128 when
  // genuinely not a repo; anything else (spawn EPERM/ENOENT) is "unavailable".
  if (/not a git repository/i.test(r.stderr || '')) return false;
  return null;
}
async function gitIsRepo(root) {
  return (await gitProbe(root)) === true;
}
async function gitStatus(root) {
  const probe = await gitProbe(root);
  if (probe === null) return { repo: false, unavailable: true, error: 'git is unavailable or failed to run in this environment (check PATH: git)' };
  if (!probe) return { repo: false };
  const [branchR, statusR, logR] = await Promise.all([
    run('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: root }),
    run('git', ['status', '--porcelain'], { cwd: root }),
    run('git', ['log', '--oneline', '-8'], { cwd: root }),
  ]);
  const files = statusR.stdout.split('\n').filter(Boolean).map((line) => {
    const code = line.slice(0, 2);
    let p = line.slice(3).trim();
    if (p.includes(' -> ')) p = p.split(' -> ')[1];
    return { code, path: p };
  });
  return {
    repo: true,
    branch: branchR.stdout.trim() || 'HEAD',
    files,
    log: logR.stdout.split('\n').filter(Boolean).map((s) => { const [hash, ...rest] = s.split(' '); return { hash, message: rest.join(' ') }; }),
  };
}
async function gitDiff(root, rel) {
  // Tri-state like gitStatus: an empty string must never masquerade as
  // "clean tree" when git simply couldn't run.
  const probe = await gitProbe(root);
  if (probe === null) return { diff: '', unavailable: true, error: 'git is unavailable or failed to run in this environment (check PATH: git)' };
  if (!probe) return { diff: '', unavailable: false, repo: false };
  const r = await run('git', ['diff', '--no-color', '--', rel || '.'], { cwd: root, maxOut: 4 * 1024 * 1024 });
  if (r.code !== 0) return { diff: '', unavailable: true, error: (r.stderr || r.stdout || 'git diff failed').trim().slice(0, 400) || 'git diff failed' };
  return { diff: r.stdout, unavailable: false, repo: true };
}
async function gitInit(root) {
  const r = await run('git', ['init'], { cwd: root });
  if (r.code !== 0) throw new Error((r.stderr || r.stdout || 'git init failed').trim().slice(0, 400) || 'git init failed');
  return gitStatus(root);
}
async function gitAdd(root, rel) {
  const r = await run('git', ['add', '--', rel || '.'], { cwd: root });
  if (r.code !== 0) throw new Error((r.stderr || r.stdout || 'git add failed').trim().slice(0, 400) || 'git add failed');
  return gitStatus(root);
}
async function gitCommit(root, rel, message) {
  const addR = await run('git', ['add', '--', rel || '.'], { cwd: root });
  if (addR.code !== 0) throw new Error((addR.stderr || addR.stdout || 'git add failed').trim().slice(0, 400) || 'git add failed');
  const r = await run('git', ['commit', '-m', message || 'Command Code Desktop edit'], { cwd: root });
  if (r.code !== 0) throw new Error((r.stderr || r.stdout || 'git commit failed').trim().slice(0, 600));
  return gitStatus(root);
}
async function gitCheckout(root, rel) {
  const r = await run('git', ['checkout', '--', rel || '.'], { cwd: root });
  if (r.code !== 0) throw new Error((r.stderr || 'git checkout failed').trim().slice(0, 400));
  return gitStatus(root);
}
async function gitBranches(root) {
  // Probe-gated like gitStatus: a failed spawn/not-a-repo must not parse to
  // [] and masquerade as "repo with no branches".
  const probe = await gitProbe(root);
  if (probe === null) throw new Error('git is unavailable or failed to run in this environment (check PATH: git)');
  if (!probe) return [];
  const r = await run('git', ['branch', '--list'], { cwd: root });
  if (r.code !== 0) throw new Error((r.stderr || r.stdout || 'git branch failed').trim().slice(0, 400) || 'git branch failed');
  return r.stdout.split('\n').map((s) => s.trim()).filter(Boolean).map((s) => ({ name: s.replace(/^\*\s*/, ''), current: s.startsWith('*') }));
}
async function gitWorktreeList(root) {
  const probe = await gitProbe(root);
  if (probe === null) throw new Error('git is unavailable or failed to run in this environment (check PATH: git)');
  if (!probe) return [];
  const r = await run('git', ['worktree', 'list', '--porcelain'], { cwd: root });
  if (r.code !== 0) throw new Error((r.stderr || r.stdout || 'git worktree list failed').trim().slice(0, 400) || 'git worktree list failed');
  const out = [];
  let cur = null;
  for (const line of r.stdout.split('\n')) {
    if (line.startsWith('worktree ')) { cur = { path: line.slice(9), branch: '', head: '' }; out.push(cur); }
    else if (cur && line.startsWith('branch ')) cur.branch = line.slice(7).replace('refs/heads/', '');
    else if (cur && line.startsWith('HEAD ')) cur.head = line.slice(5);
  }
  return out;
}
async function gitWorktreeAdd(root, name) {
  const safe = String(name || 'agent-' + Date.now().toString(36)).replace(/[^a-zA-Z0-9._-]/g, '-');
  const base = path.dirname(root);
  const dest = path.join(base, path.basename(root) + '-' + safe);
  const r = await run('git', ['worktree', 'add', '-b', safe, dest], { cwd: root, timeoutMs: 60000 });
  if (r.code !== 0) throw new Error((r.stderr || r.stdout || 'worktree add failed').trim().slice(0, 600));
  return { path: dest, branch: safe, name: safe };
}

module.exports = {
  MAX_FILE,
  walkTree, walkTreeWithStats, readFile, readRange, writeFile, deleteFile, moveFile, searchFiles, grepFiles,
  gitProbe, gitIsRepo, gitStatus, gitDiff, gitInit, gitAdd, gitCommit, gitCheckout, gitBranches, gitWorktreeList, gitWorktreeAdd,
};
