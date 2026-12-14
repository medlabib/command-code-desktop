'use strict';
/* Spawn-capable smoke checks for CI/normal shells. Credential-free and
 * fixture-only by design (see .github/workflows/ci.yml §3 of the execution
 * guidance): proves the paths that are BLOCKED in the authoring sandbox —
 * real child-process spawning, Git init/status, fixture test execution via
 * the app's own run path shape, and a real worktree add/list/remove — on a
 * machine where spawning actually works (GitHub Windows runner or a normal
 * desktop shell). Run with: node scripts/ci-smoke.js
 *
 * Exit 0 only if every check passes; each failure names its layer.
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync, spawnSync } = require('child_process');

const failures = [];
function check(name, fn) {
  try {
    fn();
    console.log('PASS ' + name);
  } catch (e) {
    failures.push(name + ': ' + (e && e.message || e));
    console.log('FAIL ' + name + ' — ' + (e && e.message || e));
  }
}
function assert(cond, msg) { if (!cond) throw new Error(msg); }
function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ccd-ci-smoke-'));
console.log('smoke workspace: ' + root);

check('node child-process spawning works', () => {
  const r = spawnSync(process.execPath, ['-e', 'process.stdout.write("spawn-ok")'], { encoding: 'utf8' });
  assert(!r.error, 'spawnSync error: ' + (r.error && r.error.message));
  must(r.stdout === 'spawn-ok', 'spawn stdout mismatch: ' + JSON.stringify(r.stdout));
  must(r.status === 0, 'spawn exit code ' + r.status);
});

let repo = null;
check('git repository init + commit', () => {
  repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  fs.writeFileSync(path.join(repo, 'hello.txt'), 'hello\n');
  git(repo, ['init', '-b', 'main']);
  git(repo, ['config', 'user.email', 'smoke@example.invalid']);
  git(repo, ['config', 'user.name', 'CI Smoke']);
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-m', 'smoke: initial']);
  const head = git(repo, ['rev-parse', '--short', 'HEAD']).trim();
  assert(/^[0-9a-f]{7,}$/.test(head), 'HEAD resolves: ' + head);
});

check('fixture test command actually runs and reports its exit code', () => {
  const fix = path.join(root, 'fixture-app');
  fs.mkdirSync(path.join(fix, 'test'), { recursive: true });
  fs.writeFileSync(path.join(fix, 'package.json'), JSON.stringify({ name: 'smoke-fixture', version: '0.1.0', scripts: { test: 'node test/run.js' } }, null, 2));
  fs.writeFileSync(path.join(fix, 'test', 'run.js'), "'use strict';\nconsole.log('fixture tests ran');\n");
  const r = spawnSync(process.execPath, ['test/run.js'], { cwd: fix, encoding: 'utf8' });
  if (r.status !== 0) throw new Error('fixture exit code ' + r.status + ' (expected 0)');
  if (!/fixture tests ran/.test(r.stdout || '')) throw new Error('fixture output missing marker: ' + JSON.stringify(r.stdout).slice(0, 120));
});

async function main() {
  const ws = require('../server/workspace');
  try {
    const s = await ws.gitStatus(repo);
    const ok = s.repo && !s.unavailable;
    console.log((ok ? 'PASS' : 'FAIL') + ' app gitStatus on real repo (branch=' + (s.branch || '?') + ')');
    if (!ok) failures.push('app gitStatus: ' + JSON.stringify(s).slice(0, 200));
  } catch (e) {
    failures.push('app gitStatus threw: ' + (e && e.message || e));
    console.log('FAIL app gitStatus threw — ' + (e && e.message || e));
  }
  try {
    const wt = await ws.gitWorktreeAdd(repo, 'smoke-' + Date.now().toString(36));
    must(wt && wt.path && wt.branch, 'worktree created with branch');
    const list = await ws.gitWorktreeList(repo);
    must(list.some((w) => String(w.branch).includes('smoke-')), 'worktree listed: ' + JSON.stringify(list.map((w) => w.branch)));
    const branches = await ws.gitBranches(repo);
    must(Array.isArray(branches) && branches.length >= 1, 'branches readable');
    console.log('PASS git worktree add/list + branches via app helpers');
    try { git(repo, ['worktree', 'remove', '--force', wt.path]); } catch (_) {}
    try { git(repo, ['branch', '-D', wt.branch]); } catch (_) {}
  } catch (e) {
    failures.push('worktree round-trip: ' + (e && e.message || e));
    console.log('FAIL worktree round-trip — ' + (e && e.message || e));
  }
  console.log(failures.length ? '\nSMOKE FAILED (' + failures.length + '):\n- ' + failures.join('\n- ') : '\nSMOKE OK — all spawn-backed checks passed');
  process.exit(failures.length ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
