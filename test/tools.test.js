'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { validateToolArgs, executeTool, WRITE_TOOLS, TOOLS, discoverTestCommand, formatDiagnostics } = require('../server/tools');
const staging = require('../server/staging');

function tmpRoot() { return fs.mkdtempSync(path.join(os.tmpdir(), 'ccui-tools-')); }
const ctxFor = (root, approve) => ({ root, mode: 'agent', approve: approve || (async () => 'stage'), emit: () => {}, signal: null, runId: 'test-run', checkpointFiles: new Map() });

test('validateToolArgs flags missing required fields per tool', () => {
  assert.match(validateToolArgs('read_file', {}), /path/);
  assert.strictEqual(validateToolArgs('read_file', { path: 'a.txt' }), null);
  assert.match(validateToolArgs('edit_file', { path: 'a.txt' }), /old_string/);
  assert.match(validateToolArgs('edit_file', { path: 'a.txt', old_string: 'x' }), /new_string/);
  assert.strictEqual(validateToolArgs('edit_file', { path: 'a.txt', old_string: 'x', new_string: 'y' }), null);
  assert.match(validateToolArgs('bash', {}), /command/);
  assert.strictEqual(validateToolArgs('git_status', {}), null);
  assert.strictEqual(validateToolArgs('list_files', {}), null);
});

test('executeTool rejects missing args without touching disk', async () => {
  const root = tmpRoot();
  const r = await executeTool('write_file', { path: 'x.txt' }, ctxFor(root));
  assert.match(String(r), /invalid/);
  assert.ok(!fs.existsSync(path.join(root, 'x.txt')));
});

test('executeTool blocks path traversal on writes', async () => {
  const root = tmpRoot();
  const r = await executeTool('write_file', { path: '../escape.txt', content: 'pwned' }, ctxFor(root));
  const msg = typeof r === 'object' ? r.error : String(r);
  assert.match(msg, /escapes workspace/);
  assert.ok(!fs.existsSync(path.join(root, '..', 'escape.txt')));
});

test('executeTool stages edits: disk untouched until stage applied', async () => {
  const root = tmpRoot();
  fs.writeFileSync(path.join(root, 'f.txt'), 'before');
  const events = [];
  const ctx = ctxFor(root, async () => 'stage');
  ctx.emit = (e) => events.push(e);
  const r = await executeTool('edit_file', { path: 'f.txt', old_string: 'before', new_string: 'after' }, ctx);
  assert.match(String(r), /staged for review/);
  assert.strictEqual(fs.readFileSync(path.join(root, 'f.txt'), 'utf8'), 'before');
  const proposed = events.find((e) => e.type === 'edit-proposed');
  assert.ok(proposed, 'edit-proposed emitted');
  const st = staging.getStage(proposed.stageId);
  assert.strictEqual(st.status, 'pending');
  staging.applyStage(root, st.id);
  assert.strictEqual(fs.readFileSync(path.join(root, 'f.txt'), 'utf8'), 'after');
});

test('executeTool: user rejection leaves disk untouched and stage rejected', async () => {
  const root = tmpRoot();
  fs.writeFileSync(path.join(root, 'f.txt'), 'keep');
  const events = [];
  const ctx = ctxFor(root, async () => false);
  ctx.emit = (e) => events.push(e);
  const r = await executeTool('write_file', { path: 'f.txt', content: 'overwrite' }, ctx);
  assert.match(String(r), /rejected/);
  assert.strictEqual(fs.readFileSync(path.join(root, 'f.txt'), 'utf8'), 'keep');
  const proposed = events.find((e) => e.type === 'edit-proposed');
  assert.strictEqual(staging.getStage(proposed.stageId).status, 'rejected');
});

test('executeTool: edit_file with ambiguous old_string errors clearly', async () => {
  const root = tmpRoot();
  fs.writeFileSync(path.join(root, 'f.txt'), 'dup\ndup');
  const r = await executeTool('edit_file', { path: 'f.txt', old_string: 'dup', new_string: 'x' }, ctxFor(root));
  assert.match(String(r), /occurs 2 times/);
});

test('WRITE_TOOLS covers all mutating tools', () => {
  for (const n of ['edit_file', 'write_file', 'delete_file', 'bash', 'run_tests']) assert.ok(WRITE_TOOLS.has(n), n);
  const defined = new Set(TOOLS.map((t) => t.function.name));
  for (const n of WRITE_TOOLS) assert.ok(defined.has(n), n + ' is defined');
  assert.ok(!WRITE_TOOLS.has('diagnostics'), 'diagnostics is read-only (Plan-safe)');
});

test('discoverTestCommand: package.json test script wins', () => {
  const root = tmpRoot();
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ scripts: { test: 'node --test' } }));
  const d = discoverTestCommand(root);
  assert.ok(d);
  assert.strictEqual(d.display, 'npm test');
  assert.match(d.source, /package\.json/);
});

test('discoverTestCommand: Makefile, pytest, go fallbacks; null when none', () => {
  const mk = tmpRoot();
  fs.writeFileSync(path.join(mk, 'Makefile'), 'test:\n\tnpm test\n');
  assert.strictEqual(discoverTestCommand(mk).display, 'make test');
  const py = tmpRoot();
  fs.writeFileSync(path.join(py, 'pytest.ini'), '[pytest]\n');
  assert.strictEqual(discoverTestCommand(py).display, 'python -m pytest -q');
  const go = tmpRoot();
  fs.writeFileSync(path.join(go, 'go.mod'), 'module x\n');
  assert.strictEqual(discoverTestCommand(go).display, 'go test ./...');
  assert.strictEqual(discoverTestCommand(tmpRoot()), null);
});

test('diagnostics tool: pure-fs report, invalid JSON flagged, no spawn needed', async () => {
  const root = tmpRoot();
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'demo', scripts: { test: 'node --test', build: 'tsc' } }));
  fs.writeFileSync(path.join(root, 'tsconfig.json'), '{broken json');
  const out = String(await executeTool('diagnostics', {}, ctxFor(root)));
  assert.match(out, /name=demo/);
  assert.match(out, /test command: npm test/);
  assert.match(out, /tsconfig\.json: cannot inspect/);
  assert.match(out, /pending staged edits: 0/);
  const diag = formatDiagnostics(root);
  assert.strictEqual(typeof diag, 'string');
});

test('run_tests: approval gate honored (reject path), discovery miss is graceful', async () => {
  const root = tmpRoot();
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ scripts: { test: 'echo tests-ran' } }));
  const rejected = await executeTool('run_tests', {}, ctxFor(root, async () => false));
  assert.match(String(rejected), /rejected test command/);
  const empty = await executeTool('run_tests', {}, ctxFor(tmpRoot(), async () => true));
  assert.match(String(empty), /No test command discovered/);
});

test('bash tool: approval required; rejection never executes', async () => {
  const root = tmpRoot();
  let called = 0;
  const denied = await executeTool('bash', { command: 'echo should-not-run' }, ctxFor(root, async () => { called++; return false; }));
  assert.strictEqual(called, 1, 'approve consulted exactly once');
  assert.match(String(denied), /rejected shell command/);
});

test('bash tool: approved execution reports exit code honestly (spawn-blocked env yields failure, never fake success)', async () => {
  const root = tmpRoot();
  const out = String(await executeTool('bash', { command: 'echo hello-from-shell' }, ctxFor(root, async () => true)));
  // On a spawn-capable shell this contains the echo output with exit 0.
  // In spawn-blocked sandboxes it must contain a non-zero exit / failure —
  // the one unacceptable outcome is "[exit 0]" + "hello-from-shell" faked.
  assert.match(out, /\[exit -?\d+\]/, 'exit code always reported');
  if (!out.includes('hello-from-shell')) {
    assert.ok(!/\[exit 0\]/.test(out), 'blocked spawn must not claim exit 0');
  }
});

test('run_tests: approved path emits test-result event with the real exit code', async () => {
  const root = tmpRoot();
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ scripts: { test: 'echo tests-ran' } }));
  const events = [];
  const ctx = ctxFor(root, async () => true);
  ctx.emit = (e) => events.push(e);
  const out = String(await executeTool('run_tests', {}, ctx));
  const tr = events.find((e) => e.type === 'test-result');
  assert.ok(tr, 'test-result emitted');
  assert.strictEqual(tr.command, 'npm test');
  assert.strictEqual(typeof tr.code, 'number');
  // output must be consistent with the code: success only if output present
  if (tr.code === 0) assert.ok(out.length > 0);
});

test('MCP tools are refused in the API engine (deny-by-default, permission-aware)', async () => {
  const root = tmpRoot();
  const r = await executeTool('mcp:fs:read_file', { path: 'a.txt' }, ctxFor(root));
  const msg = typeof r === 'object' ? r.error : String(r);
  assert.match(msg, /mcp blocked/);
  assert.match(msg, /CLI engine/);
});

test('MCP refusal respects the registry: explicitly allowed tools still blocked (no client), with distinct reason', async () => {
  const root = tmpRoot();
  const fs2 = require('fs');
  const path2 = require('path');
  fs2.mkdirSync(path2.join(root, '.commandcode'), { recursive: true });
  fs2.writeFileSync(path2.join(root, '.commandcode', 'mcp.json'), JSON.stringify({
    mcpServers: { s: { command: 'x', tools: ['a'] } },
    permissions: { allow: ['mcp:s:a'] },
  }));
  const r = await executeTool('mcp:s:a', {}, ctxFor(root));
  const msg = typeof r === 'object' ? r.error : String(r);
  assert.match(msg, /mcp blocked/);
  assert.match(msg, /no in-process MCP client/);
});

test('git_diff tool never reports a fake clean tree: unavailable git is explicit', async () => {
  const root = tmpRoot();
  const out = String(await executeTool('git_diff', {}, ctxFor(root)));
  // Sandbox (git unavailable) and non-repo both must say so in words — the
  // one forbidden outcome is '' or '(no changes)' with git unable to run.
  assert.ok(!out.startsWith('(no changes)'), 'no fake clean-tree claim: ' + out.slice(0, 120));
  assert.match(out, /unavailable|Not a git repository/i);
});

test('search/grep report truncation honestly; scoped grep applies scope before the cap', async () => {
  const root = tmpRoot();
  const ws = require('../server/workspace');
  fs.mkdirSync(path.join(root, 'a'), { recursive: true });
  fs.mkdirSync(path.join(root, 'b'), { recursive: true });
  for (let i = 0; i < 5; i++) fs.writeFileSync(path.join(root, 'a', 'match-' + i + '.txt'), 'needle here\n');
  for (let i = 0; i < 5; i++) fs.writeFileSync(path.join(root, 'b', 'match-' + i + '.txt'), 'needle here\n');
  // tight limit → truncated flagged, not silent
  const s = ws.searchFiles(root, 'match', { limit: 3 });
  assert.strictEqual(s.results.length, 3);
  assert.strictEqual(s.truncated, true);
  assert.ok(s.scanned >= 3);
  const g = ws.grepFiles(root, 'needle', { limit: 2 });
  assert.strictEqual(g.results.length, 2);
  assert.strictEqual(g.truncated, true);
  // scoped grep: scope applies during traversal, cap counts in-scope hits
  const scoped = ws.grepFiles(root, 'needle', { limit: 3, onlyUnder: 'b' });
  assert.strictEqual(scoped.results.length, 3);
  assert.ok(scoped.results.every((h) => h.path.startsWith('b/')), 'scoped hits all under b/: ' + JSON.stringify(scoped.results.map((h) => h.path)));
  // tool text carries the truncation note
  const out = String(await executeTool('search_files', { query: 'match' }, ctxFor(root)));
  assert.ok(out.includes('match-'));
  assert.ok(!out.includes('truncated'), 'default limit (60) not hit by 10 files — no false truncation note');
});

test('walkTreeWithStats: small trees untruncated; depth cap reported honestly', () => {
  const root = tmpRoot();
  const ws = require('../server/workspace');
  fs.mkdirSync(path.join(root, 'a'), { recursive: true });
  fs.writeFileSync(path.join(root, 'a', 'f.txt'), 'x');
  const small = ws.walkTreeWithStats(root);
  assert.strictEqual(small.truncated, false);
  assert.strictEqual(small.depthHit, false);
  assert.ok(small.nodes >= 2);
  // 16-deep chain exceeds the 12-level bound
  let p = root;
  for (let i = 0; i < 16; i++) { p = path.join(p, 'd' + i); fs.mkdirSync(p); }
  fs.writeFileSync(path.join(p, 'deep.txt'), 'x');
  const deep = ws.walkTreeWithStats(root);
  assert.strictEqual(deep.depthHit, true);
  assert.strictEqual(deep.truncated, true);
});

test('plan gate at the executor: WRITE_TOOLS refused even with an auto-approving ctx', async () => {
  const root = tmpRoot();
  fs.writeFileSync(path.join(root, 'a.txt'), 'orig\n');
  // Hostile ctx: plan mode + approve that always says yes. The executor must
  // refuse on mode alone — never staging, never spawning, never touching disk.
  const planCtx = { root, mode: 'plan', approve: async () => true, emit: () => {}, signal: null, runId: 'plan-test', checkpointFiles: new Map() };
  for (const [name, args] of [
    ['write_file', { path: 'a.txt', content: 'pwned\n' }],
    ['edit_file', { path: 'a.txt', old_string: 'orig', new_string: 'pwned' }],
    ['delete_file', { path: 'a.txt' }],
    ['bash', { command: 'echo pwned' }],
    ['run_tests', {}],
  ]) {
    const out = String(await executeTool(name, args, planCtx));
    assert.match(out, /plan blocked/, name + ' refused in plan mode: ' + out.slice(0, 80));
  }
  assert.strictEqual(fs.readFileSync(path.join(root, 'a.txt'), 'utf8'), 'orig\n', 'disk untouched');
  const stagedForRoot = staging.listStages().filter((s) => s.path === 'a.txt' && s.runId === 'plan-test');
  assert.strictEqual(stagedForRoot.length, 0, 'no stages created by refused plan-mode calls');
  // read tools still work in plan mode
  const read = String(await executeTool('read_file', { path: 'a.txt' }, planCtx));
  assert.match(read, /orig/);
  // agent mode with auto-approve still applies (gate is plan-specific)
  const agentCtx = { root, mode: 'agent', approve: async () => true, emit: () => {}, signal: null, runId: 'agent-test', checkpointFiles: new Map() };
  const applied = String(await executeTool('write_file', { path: 'a.txt', content: 'via agent\n' }, agentCtx));
  assert.match(applied, /Edited|applied/i);
  assert.strictEqual(fs.readFileSync(path.join(root, 'a.txt'), 'utf8'), 'via agent\n');
});

test('readRange works on files over the readFile cap and matches old semantics on small files', () => {
  const root = tmpRoot();
  const ws = require('../server/workspace');
  // small file: identical numbering/format as before
  fs.writeFileSync(path.join(root, 'small.txt'), 'one\ntwo\nthree');
  const r1 = ws.readRange(root, 'small.txt', 2, 3);
  assert.strictEqual(r1.content, '   2  two\n   3  three');
  assert.strictEqual(r1.totalLines, 3);
  assert.strictEqual(r1.truncated, false);
  // trailing newline: split-semantics preserved (phantom last empty segment counts)
  fs.writeFileSync(path.join(root, 'nl.txt'), 'a\nb\n');
  const r2 = ws.readRange(root, 'nl.txt', 1, 99);
  assert.strictEqual(r2.totalLines, 3);
  assert.strictEqual(r2.content, '   1  a\n   2  b');
  // >2MB file: readFile throws, readRange still serves the requested window
  const big = [];
  for (let i = 1; i <= 300000; i++) big.push('line ' + i + ' ' + 'x'.repeat(8));
  fs.writeFileSync(path.join(root, 'big.txt'), big.join('\n'));
  assert.throws(() => ws.readFile(root, 'big.txt'), /too large/);
  const r3 = ws.readRange(root, 'big.txt', 299998, 300000);
  assert.match(r3.content, /299998/);
  assert.match(r3.content, /line 300000/);
  assert.strictEqual(r3.truncated, false);
  const r4 = ws.readRange(root, 'big.txt', 1, 2);
  assert.match(r4.content, /line 1 /);
  assert.strictEqual(r4.totalLines, null, 'early-terminated scan reports unknown total, not a guess');
  assert.strictEqual(r4.truncated, true);
});

test('read_file tool falls back to a range window on oversized files; read_range header never says "of null"', async () => {
  const root = tmpRoot();
  const ctx = ctxFor(root);
  const lines = [];
  for (let i = 1; i <= 120000; i++) lines.push('row-' + i + ' ' + 'y'.repeat(20));
  fs.writeFileSync(path.join(root, 'huge.txt'), lines.join('\n'));
  const out = String(await executeTool('read_file', { path: 'huge.txt' }, ctx));
  assert.match(out, /exceeds the 2 MB whole-read cap/, 'fallback header states the cap');
  assert.match(out, /row-1 /);
  assert.ok(out.length > 1000, 'substantial window content returned (char-cap may trim the tail)');
  assert.ok(!out.includes('row-2001'), 'window bounded at 2000 lines');
  const ranged = String(await executeTool('read_range', { path: 'huge.txt', start_line: 1, end_line: 2 }, ctx));
  assert.ok(!ranged.includes('of null'), 'no null total in header: ' + ranged.slice(0, 120));
  assert.match(ranged, /scan truncated|of 120000/);
});

test('staging cap: oversized existing file and oversized write content are refused pre-flight, disk untouched', async () => {
  const root = tmpRoot();
  const big = [];
  for (let i = 0; i < 120000; i++) big.push('row-' + i + ' ' + 'z'.repeat(20));
  fs.writeFileSync(path.join(root, 'huge.txt'), big.join('\n'));
  const ctx = { root, mode: 'yolo', approve: async () => true, emit: () => {}, signal: null, runId: 'cap-1', checkpointFiles: new Map() };
  const e1 = String(await executeTool('edit_file', { path: 'huge.txt', old_string: 'row-1', new_string: 'x' }, ctx));
  assert.match(e1, /too large to stage/, 'edit on oversized refused: ' + e1.slice(0, 100));
  assert.match(e1, /read_range/, 'message points at the viable path');
  const e2 = String(await executeTool('write_file', { path: 'huge.txt', content: 'small overwrite' }, ctx));
  assert.match(e2, /too large to stage/, 'write over oversized refused too (no silent clobber of a huge file)');
  const e3 = String(await executeTool('write_file', { path: 'new.txt', content: 'x'.repeat(3 * 1024 * 1024) }, ctx));
  assert.match(e3, /content too large to stage/, 'oversized new content refused');
  assert.ok(!fs.existsSync(path.join(root, 'new.txt')), 'nothing created');
  assert.ok(fs.readFileSync(path.join(root, 'huge.txt'), 'utf8').startsWith('row-0'), 'huge file untouched');
  // delete of an oversized file is also staging-bound (snapshot would balloon)
  const e4 = String(await executeTool('delete_file', { path: 'huge.txt' }, ctx));
  assert.match(e4, /too large to stage/);
});

test('diagnostics + discovery bound config reads: oversized package.json reported, not whole-loaded', () => {
  const root = tmpRoot();
  fs.writeFileSync(path.join(root, 'package.json'), '{"name":"x","scripts":{"test":"node --test"},"pad":"' + 'p'.repeat(2 * 1024 * 1024) + '"}');
  const diag = formatDiagnostics(root);
  assert.match(diag, /package\.json: cannot inspect — too large/, 'diagnostics honest about oversized config: ' + diag.split('\n')[1]);
  assert.strictEqual(discoverTestCommand(root), null, 'discovery skips uninspectable package.json instead of parsing megabytes');
  fs.writeFileSync(path.join(root, 'tsconfig.json'), '{broken');
  const diag2 = formatDiagnostics(root);
  assert.match(diag2, /tsconfig\.json: cannot inspect/, 'invalid config reported via capped reader');
});

test('list_files uses the shared IGNORE_DIRS: caches and .cmd-ui never surface, no side door via explicit path', async () => {
  const root = tmpRoot();
  for (const d of ['.cmd-ui', '.npm-cache', 'dist', 'src']) {
    fs.mkdirSync(path.join(root, d), { recursive: true });
    fs.writeFileSync(path.join(root, d, 'f.txt'), 'x\n');
  }
  const ctx = ctxFor(root);
  const all = String(await executeTool('list_files', { recursive: true }, ctx));
  assert.ok(!all.includes('.cmd-ui') && !all.includes('.npm-cache') && !all.includes('dist/'), 'excluded dirs absent from recursive listing: ' + all.slice(0, 120));
  assert.match(all, /src\/f\.txt/, 'real files still listed');
  const direct = String(await executeTool('list_files', { path: '.cmd-ui' }, ctx));
  assert.match(direct, /excluded directory/, 'explicit listing into .cmd-ui refused');
  const nested = String(await executeTool('list_files', { path: 'src/../.cmd-ui' }, ctx));
  assert.match(nested, /excluded directory/, 'segment check catches traversal into excluded dirs');
});

test('sensitive-target gate: .env/keys/.cmd-ui refused for read AND write tools; .env.example allowed', async () => {
  const root = tmpRoot();
  fs.mkdirSync(path.join(root, '.cmd-ui'), { recursive: true });
  fs.mkdirSync(path.join(root, '.ssh'), { recursive: true });
  fs.writeFileSync(path.join(root, '.env'), 'API_KEY=supersecret\n');
  fs.writeFileSync(path.join(root, '.env.example'), 'API_KEY=\n');
  fs.writeFileSync(path.join(root, '.cmd-ui', 'sessions.json'), '{"secret":"transcript"}');
  fs.writeFileSync(path.join(root, '.ssh', 'id_rsa'), 'PRIVATE KEY\n');
  fs.writeFileSync(path.join(root, 'key.pem'), 'CERT\n');
  const ctx = { root, mode: 'yolo', approve: async () => true, emit: () => {}, signal: null, runId: 'sec-1', checkpointFiles: new Map() };
  for (const [name, args] of [
    ['read_file', { path: '.env' }],
    ['read_range', { path: '.env', start_line: 1, end_line: 5 }],
    ['read_file', { path: '.cmd-ui/sessions.json' }],
    ['read_file', { path: '.ssh/id_rsa' }],
    ['read_file', { path: 'key.pem' }],
    ['write_file', { path: '.env', content: 'API_KEY=new\n' }],
    ['edit_file', { path: '.env', old_string: 'supersecret', new_string: 'x' }],
    ['delete_file', { path: '.env' }],
    ['edit_file', { path: '.cmd-ui/sessions.json', old_string: 'transcript', new_string: 'x' }],
  ]) {
    const raw = await executeTool(name, args, ctx);
    const text = raw && typeof raw === 'object' && raw.error ? raw.error : String(raw);
    assert.match(text, /sensitive or app-state/, name + ' ' + JSON.stringify(args.path) + ' refused: ' + text.slice(0, 100));
    assert.ok(!text.includes('supersecret') && !text.includes('transcript'), 'no secret content leaked in refusal');
  }
  assert.strictEqual(fs.readFileSync(path.join(root, '.env'), 'utf8'), 'API_KEY=supersecret\n', '.env untouched');
  // documented exception stays usable
  const ex = String(await executeTool('read_file', { path: '.env.example' }, ctx));
  assert.match(ex, /API_KEY=/);
  assert.ok(!ex.includes('supersecret'));
});

test('shell tools always surface the exit code (no silent success masquerade)', () => {
  const tools = fs.readFileSync(path.join(__dirname, '..', 'server', 'tools.js'), 'utf8');
  assert.match(tools, /\[exit ' \+ r\.code \+ '\]/, 'bash prefixes its exit code');
  assert.match(tools, /exit ' \+ r\.code/, 'run_tests prefixes its exit code');
  assert.match(tools, /type: 'test-result', runId: ctx\.runId, code: r\.code/, 'test-result event carries the real code');
  assert.match(tools, /Do not assume the workspace is or is not a repository/, 'git_status unavailable wording forbids clean assumption');
  assert.match(tools, /Do not assume there are no changes/, 'git_diff unavailable wording forbids clean assumption');
});

test('every whole-file read is size-gated (readFile/staging/diagnostics/verify/grep/Makefile)', () => {
  const ws = fs.readFileSync(path.join(__dirname, '..', 'server', 'workspace.js'), 'utf8');
  assert.match(ws, /st\.size > MAX_FILE/, 'readFile stat-gates at MAX_FILE before reading');
  assert.match(ws, /st\.size > 512 \* 1024/, 'grep skips files over 512KB');
  const tools = fs.readFileSync(path.join(__dirname, '..', 'server', 'tools.js'), 'utf8');
  assert.match(tools, /st\.size > ws\.MAX_FILE/, 'staging read stat-gates at MAX_FILE');
  assert.match(tools, /st\.size > JSON_INSPECT_CAP/, 'diagnostics JSON stat-gates at 1MB');
  assert.match(tools, /readTextCapped\(mk, 256 \* 1024\)/, 'Makefile probe stat-capped');
  const agent = fs.readFileSync(path.join(__dirname, '..', 'server', 'agent.js'), 'utf8');
  assert.match(agent, /st\.size > 2 \* 1024 \* 1024/, 'verifyRun JSON parse stat-gates at 2MB');
});

test('list_files walk is node-capped (huge trees stop descending, truncation marked)', async () => {
  const root = tmpRoot();
  for (let i = 0; i < 2500; i++) fs.writeFileSync(path.join(root, 'f' + i + '.txt'), 'x');
  const { executeTool } = require('../server/tools');
  const t0 = Date.now();
  const out = await executeTool('list_files', { path: '.', recursive: true }, { root, mode: 'agent', approve: async () => true, emit: () => {}, runId: 'r-listcap' });
  assert.ok(Date.now() - t0 < 5000, 'walk bounded in time');
  const text = String(out && out.error ? out.error : out);
  assert.ok(text.includes('truncated at 2000 entries'), 'truncation disclosed: ' + text.slice(-120));
  assert.ok(text.split('\n').length <= 2005, 'entry count bounded');
});
