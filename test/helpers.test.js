'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { safeResolve, safeResolveReal, diffLines, countChanges, isTextFile, shellFor } = require('../server/helpers');

function tmpRoot() { return fs.mkdtempSync(path.join(os.tmpdir(), 'ccui-test-')); }

test('safeResolve allows inside paths and root itself', () => {
  const root = tmpRoot();
  assert.strictEqual(safeResolve(root, ''), path.resolve(root));
  assert.strictEqual(safeResolve(root, 'a/b.txt'), path.join(path.resolve(root), 'a', 'b.txt'));
});

test('safeResolve rejects traversal escapes', () => {
  const root = tmpRoot();
  assert.throws(() => safeResolve(root, '../outside.txt'), /escapes workspace/);
  assert.throws(() => safeResolve(root, 'a/../../outside.txt'), /escapes workspace/);
  assert.throws(() => safeResolve(root, path.join(os.tmpdir(), 'evil.txt')), /escapes workspace/);
});

test('safeResolveReal rejects symlink escapes', () => {
  const root = tmpRoot();
  const outside = tmpRoot();
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'secret');
  let linked = false;
  try { fs.symlinkSync(outside, path.join(root, 'link'), 'dir'); linked = true; } catch (_) {}
  if (!linked) { test.skip('symlink not permitted'); return; }
  assert.throws(() => safeResolveReal(root, 'link/secret.txt'), /escapes workspace/);
  // legitimate file inside root still resolves
  fs.writeFileSync(path.join(root, 'ok.txt'), 'ok');
  assert.doesNotThrow(() => safeResolveReal(root, 'ok.txt'));
});

test('diffLines produces hunks with correct counts', () => {
  const before = 'a\nb\nc\nd\ne';
  const after = 'a\nB\nc\nd\ne\nf';
  const { hunks } = diffLines(before, after);
  assert.ok(hunks.length >= 1);
  const c = countChanges(hunks);
  assert.strictEqual(c.add, 2); // B, f
  assert.strictEqual(c.del, 1); // b
});

test('diffLines identical input yields no change lines', () => {
  const { hunks } = diffLines('x\ny', 'x\ny');
  const c = countChanges(hunks);
  assert.strictEqual(c.add, 0);
  assert.strictEqual(c.del, 0);
});

test('isTextFile distinguishes text from binary', () => {
  const root = tmpRoot();
  const txt = path.join(root, 'a.txt');
  fs.writeFileSync(txt, 'hello world\n');
  const bin = path.join(root, 'b.bin');
  fs.writeFileSync(bin, Buffer.from([0, 1, 2, 3, 255, 0]));
  assert.strictEqual(isTextFile(txt), true);
  assert.strictEqual(isTextFile(bin), false);
  assert.strictEqual(isTextFile(path.join(root, 'missing.txt')), false);
});

test('shellFor selects PowerShell on win32 and bash elsewhere (incl. session args)', () => {
  const win = shellFor('win32');
  assert.strictEqual(win.cmd, 'powershell.exe');
  assert.deepStrictEqual(win.argsFor('dir'), ['-NoProfile', '-Command', 'dir']);
  assert.deepStrictEqual(win.argsForSession(), ['-NoProfile', '-NoLogo', '-Command', '-']);
  for (const plat of ['linux', 'darwin']) {
    const sh = shellFor(plat);
    assert.strictEqual(sh.cmd, 'bash');
    assert.deepStrictEqual(sh.argsFor('ls'), ['-c', 'ls']);
    // bare bash reading stdin — never -i (needs a TTY for job control)
    assert.deepStrictEqual(sh.argsForSession(), []);
  }
});

test('walk/search skip cache + app-state dirs (.npm-cache, .cache, dist-app, .cmd-ui)', () => {
  const root = tmpRoot();
  for (const d of ['.npm-cache', '.cache', '.turbo', 'dist-app', '.cmd-ui']) {
    fs.mkdirSync(path.join(root, d), { recursive: true });
    fs.writeFileSync(path.join(root, d, 'needle-file.txt'), 'needle\n');
  }
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src', 'vis.txt'), 'needle\n');
  const ws = require('../server/workspace');
  const { tree } = ws.walkTreeWithStats(root);
  const flat = JSON.stringify(tree);
  assert.ok(!flat.includes('.npm-cache') && !flat.includes('.cmd-ui') && !flat.includes('dist-app'), 'tree excludes caches/app state');
  assert.ok(flat.includes('vis.txt'), 'real files still listed');
  const hits = ws.grepFiles(root, 'needle');
  assert.ok(hits.results.every((h) => h.path === 'src/vis.txt'), 'grep only sees real files: ' + JSON.stringify(hits.results.map((h) => h.path)));
  const status = fs.readFileSync(path.join(__dirname, '..', 'STATUS.md'), 'utf8');
  assert.match(status, /COCKPIT_PLAN\.md/, 'STATUS references the cockpit roadmap doc');
});

test('sendError never leaks absolute paths or stack text to clients', () => {
  const { sendError } = require('../server/helpers');
  const fake = () => { const r = { head: null, body: null, writeHead(c, h) { r.head = { c, h }; }, end(b) { r.body = b; } }; return r; };
  let r = fake();
  sendError(r, 404, "ENOENT: no such file or directory, stat 'C:\\Users\\ASUS\\Desktop\\command code\\no-such-file.txt'");
  let out = JSON.parse(r.body);
  assert.strictEqual(out.error, "ENOENT: no such file or directory, stat 'no-such-file.txt'", 'windows absolute path reduced to basename');
  r = fake();
  sendError(r, 400, "EACCES: permission denied, open '/home/user/project/.env'");
  out = JSON.parse(r.body);
  assert.strictEqual(out.error, "EACCES: permission denied, open '.env'", 'posix absolute path reduced to basename');
  r = fake();
  sendError(r, 500, 'boom\n    at Object.<anonymous> (/srv/app/server.js:42:11)\n    at node:internal/modules/cjs/loader:1234:14');
  out = JSON.parse(r.body);
  assert.strictEqual(out.error, 'request failed', 'stack-shaped text replaced wholesale');
  r = fake();
  sendError(r, 404, 'session not found');
  out = JSON.parse(r.body);
  assert.strictEqual(out.error, 'session not found', 'ordinary messages pass through untouched');
});

test('git helpers: mutators throw on nonzero, reads probe-gate, commit checks its staging add', () => {
  const ws = fs.readFileSync(path.join(__dirname, '..', 'server', 'workspace.js'), 'utf8');
  const throwers = (ws.match(/if \(r\.code !== 0\) throw/g) || []).length;
  assert.ok(throwers >= 5, 'mutators throw on nonzero exit (init/add/commit/checkout/worktree-add): ' + throwers);
  assert.match(ws, /addR\.code !== 0/, 'gitCommit checks its staging add (no partial-index commits)');
  assert.match(ws, /async function gitBranches[\s\S]{0,400}probe === null\) throw/, 'gitBranches probe-gated (no empty-masquerade)');
  assert.match(ws, /async function gitWorktreeList[\s\S]{0,400}probe === null\) throw/, 'gitWorktreeList probe-gated');
  assert.match(ws, /probe === null\) return \{ repo: false, unavailable: true/, 'gitStatus tri-state retained');
});

test('spawnLines abort kills the whole Windows process tree (no orphaned CLI workers)', () => {
  const h = fs.readFileSync(path.join(__dirname, '..', 'server', 'helpers.js'), 'utf8');
  const seg = h.slice(h.indexOf('function spawnLines'), h.indexOf('function spawnLines') + 2200);
  assert.match(seg, /taskkill/, 'win32 abort uses taskkill');
  assert.match(seg, /'\/T', '\/F'/, 'tree + force flags');
  assert.match(seg, /child\.kill\(\)/, 'falls back to plain kill on taskkill failure');
  assert.match(seg, /addEventListener\('abort', onAbort, \{ once: true \}\)/, 'once-only abort listener retained');
  assert.match(seg, /__spawn_error__/, 'spawn failures surface via the synthetic-line channel');
});

test('state/config reads are stat-capped (no wholesale parse of hostile files); memory writer bounded', () => {
  const sites = [
    ['server/providers.js', /readTextCapped\(p, 256 \* 1024\)/],
    ['server/cli.js', /readTextCapped\(p, 256 \* 1024\)/],
    ['server/telegram.js', /readTextCapped\(storePath\(root\), 1024 \* 1024\)/],
    ['server/sessions.js', /readTextCapped\(storePath\(root\), 32 \* 1024 \* 1024\)/],
    ['server/staging.js', /readTextCapped\(stagesFile\(root\), 128 \* 1024 \* 1024\)/],
    ['server/staging.js', /readTextCapped\(checkpointsFile\(root\), 32 \* 1024 \* 1024\)/],
    ['server/memory.js', /readTextCapped\(storeFor\(scope, root\), 8 \* 1024 \* 1024\)/],
    ['server.js', /readTextCapped\(path\.join\(root, '.cmd-ui', 'memory-suggestions\.json'\), 1024 \* 1024\)/],
  ];
  for (const [rel, re] of sites) {
    const src = fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
    assert.match(src, re, rel + ' reads via readTextCapped');
  }
  const mem = fs.readFileSync(path.join(__dirname, '..', 'server', 'memory.js'), 'utf8');
  assert.match(mem, /data\.items\.length > 1000/, 'memory writer keeps newest 1000 per scope');
  const h = fs.readFileSync(path.join(__dirname, '..', 'server', 'helpers.js'), 'utf8');
  assert.match(h, /function readTextCapped/, 'helper defined');
  assert.match(h, /st\.size > capBytes/, 'stat gate before read');
});

test('atomicWriteFile: tmp+rename, no residue, overwrite replaces whole', () => {
  const { atomicWriteFile } = require('../server/helpers');
  const dir = tmpRoot();
  const abs = path.join(dir, 'sub', 'store.json');
  atomicWriteFile(abs, '{"v":1}');
  assert.strictEqual(fs.readFileSync(abs, 'utf8'), '{"v":1}');
  atomicWriteFile(abs, '{"v":2}');
  assert.strictEqual(fs.readFileSync(abs, 'utf8'), '{"v":2}', 'second write replaces whole');
  const tmps = fs.readdirSync(path.dirname(abs)).filter((f) => f.includes('.tmp-'));
  assert.deepStrictEqual(tmps, [], 'no tmp residue');
  const mem = fs.readFileSync(path.join(__dirname, '..', 'server', 'memory.js'), 'utf8');
  assert.match(mem, /atomicWriteFile/, 'memory store writes atomically');
  const tg = fs.readFileSync(path.join(__dirname, '..', 'server', 'telegram.js'), 'utf8');
  assert.match(tg, /atomicWriteFile/, 'telegram store writes atomically');
});

test('diffLines: LCS under threshold, whole-file fallback above it (no quadratic table)', () => {
  const { diffLines, countChanges } = require('../server/helpers');
  const small = diffLines('a\nb\nc', 'a\nx\nc');
  const all = small.hunks.flatMap((h) => h.lines);
  assert.ok(all.some((l) => l.t === '-' && l.text === 'b'), 'removed line present');
  assert.ok(all.some((l) => l.t === '+' && l.text === 'x'), 'added line present');
  assert.deepStrictEqual(countChanges(small.hunks), { add: 1, del: 1 });
  // 3000 x 3000 lines = 9M cells > 4M cap -> fallback, fast, single hunk.
  const big = Array.from({ length: 3000 }, (_, i) => 'line' + i).join('\n');
  const t0 = Date.now();
  const fb = diffLines(big, big + '\nextra');
  assert.ok(Date.now() - t0 < 2000, 'fallback does not build the LCS table');
  assert.strictEqual(fb.hunks.length, 1, 'fallback is a single whole-file hunk');
  assert.strictEqual(fb.hunks[0].lines.filter((l) => l.t === '-').length, 3000, 'fallback carries all old lines');
  const same = diffLines('a\nb', 'a\nb');
  assert.deepStrictEqual(same.hunks, [], 'identical inputs diff empty');
});

test('globToRegExp: pathological patterns degrade to literal (no catastrophic backtracking)', () => {
  const { isGitignored } = require('../server/helpers');
  const root = tmpRoot();
  // Hostile pattern: nested ** segments that would backtrack hard against
  // a long non-matching path if compiled as a regex.
  const evil = '**a**a**a**a**a**a**a**a**b';
  fs.writeFileSync(path.join(root, '.gitignore'), evil + '\n' + 'x'.repeat(600) + '\n');
  const longPath = 'a'.repeat(5000) + '/file.txt';
  const t0 = Date.now();
  const r = isGitignored(root, longPath, false);
  assert.ok(Date.now() - t0 < 1000, 'pathological check is fast (got ' + (Date.now() - t0) + 'ms)');
  assert.strictEqual(r, false, 'hostile pattern does not match the long path');
  // Normal globs unaffected. Fresh root: the gitignore cache is mtime-keyed,
  // and a same-tick rewrite in the same root would serve stale patterns.
  const root2 = tmpRoot();
  fs.writeFileSync(path.join(root2, '.gitignore'), '*.log\nbuild/**\n');
  assert.strictEqual(isGitignored(root2, 'a/b/c.log', false), true, 'segment glob still works');
  assert.strictEqual(isGitignored(root2, 'src/x.js', false), false, 'non-match unaffected');
  const h = fs.readFileSync(path.join(__dirname, '..', 'server', 'helpers.js'), 'utf8');
  assert.match(h, /starStar > 2/, '**-count gate present');
});

test('searchFiles traversal is scanned-capped (huge trees stop early, disclosed)', () => {
  const { searchFiles } = require('../server/workspace');
  const root = tmpRoot();
  for (let i = 0; i < 2600; i++) fs.writeFileSync(path.join(root, 'f' + i + '.txt'), 'x');
  const t0 = Date.now();
  const r = searchFiles(root, 'no-such-name-zzz');
  assert.ok(Date.now() - t0 < 5000, 'walk bounded in time');
  assert.strictEqual(r.scanned, 2500, 'scan stopped at the 2500 cap');
  assert.strictEqual(r.truncated, true, 'partial scan disclosed');
  const hit = searchFiles(root, 'f42.txt');
  assert.ok(hit.results.includes('f42.txt'), 'matching names still found within budget');
});
