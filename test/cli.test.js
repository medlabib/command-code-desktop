'use strict';
/* CLI usage normalization: every engine must report usage in the shared
 * {prompt_tokens, completion_tokens, total_tokens} shape, because the
 * status pill, run summary, and restored-session notes all read
 * total_tokens directly. CLI result frames use their own field names. */
const test = require('node:test');
const assert = require('node:assert');
const { normalizeCliUsage, buildRunPrintArgs } = require('../server/cli');

test('normalizeCliUsage: null/undefined/non-object stay null', () => {
  assert.strictEqual(normalizeCliUsage(null), null);
  assert.strictEqual(normalizeCliUsage(undefined), null);
  assert.strictEqual(normalizeCliUsage('nope'), null);
  assert.strictEqual(normalizeCliUsage(42), null);
});

test('normalizeCliUsage: canonical OpenAI-style fields pass through', () => {
  assert.deepStrictEqual(
    normalizeCliUsage({ prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }),
    { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 });
});

test('normalizeCliUsage: input/output_tokens aliases map and total is derived', () => {
  assert.deepStrictEqual(
    normalizeCliUsage({ input_tokens: 100, output_tokens: 40 }),
    { prompt_tokens: 100, completion_tokens: 40, total_tokens: 140 });
});

test('normalizeCliUsage: Google-style token counts map', () => {
  assert.deepStrictEqual(
    normalizeCliUsage({ promptTokenCount: 7, candidatesTokenCount: 3, totalTokenCount: 10 }),
    { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 });
});

test('normalizeCliUsage: declared total wins over the sum when present', () => {
  const u = normalizeCliUsage({ input_tokens: 1, output_tokens: 2, total_tokens: 99 });
  assert.strictEqual(u.total_tokens, 99);
});

test('normalizeCliUsage: empty object yields zeros (not null)', () => {
  assert.deepStrictEqual(normalizeCliUsage({}), { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 });
});

test('normalizeCliUsage: junk values coerce to 0, never NaN', () => {
  const u = normalizeCliUsage({ input_tokens: 'abc', output_tokens: null });
  assert.deepStrictEqual(u, { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 });
  assert.ok(!Number.isNaN(u.total_tokens));
});

test('getVersion never returns spawn-error text as a version', async () => {
  const { getVersion } = require('../server/cli');
  const v = await getVersion();
  // Sandboxed (EPERM) or missing CLI → null. Real shell → a version-ish
  // string. The one forbidden outcome is error text in the version field.
  assert.ok(v === null || typeof v === 'string');
  if (typeof v === 'string') assert.ok(!/spawn|EPERM|ENOENT/i.test(v), 'version is not an error: ' + v);
});

test('runSubcommand bridge: mutating verbs and flag/sub-verb injection are refused before any spawn', async () => {
  const { runSubcommand } = require('../server/cli');
  const cwd = process.cwd();
  // removed mutating verbs
  for (const verb of ['update', 'config', 'feedback']) {
    await assert.rejects(() => runSubcommand([verb], cwd), /unsupported subcommand/);
  }
  // sub-verb injection (positional) and flag injection (dash args)
  await assert.rejects(() => runSubcommand(['mcp', 'add', 'evil', 'cmd'], cwd), /too many arguments|unsupported argument/);
  await assert.rejects(() => runSubcommand(['status', '--yolo'], cwd), /unsupported argument/);
  await assert.rejects(() => runSubcommand(['status', '--json', '--extra'], cwd), /too many arguments/);
  await assert.rejects(() => runSubcommand([], cwd), /unsupported subcommand/);
  await assert.rejects(() => runSubcommand(['-p', 'prompt'], cwd), /unsupported subcommand/);
  // the one allowed shape reaches the spawn layer (fails honestly here: EPERM
  // surfaces as a result with nonzero code, never a throw past validation)
  const r = await runSubcommand(['status', '--json'], cwd);
  assert.strictEqual(typeof r.code, 'number');
});

test('buildRunPrintArgs: legitimate runs build the expected argv', () => {
  const a = buildRunPrintArgs({ prompt: 'hi', model: 'deepseek/deepseek-v4-flash', mode: 'plan', maxTurns: 25, effort: 'high', resumeId: 'sess-1' });
  assert.deepStrictEqual(a.slice(0, 2), ['-p', 'hi']);
  assert.ok(a.includes('-m') && a[a.indexOf('-m') + 1] === 'deepseek/deepseek-v4-flash');
  assert.ok(a.includes('--plan'), 'plan mode maps to --plan');
  assert.ok(!a.includes('--yolo'), 'plan mode never gains --yolo');
  assert.strictEqual(a[a.indexOf('--max-turns') + 1], '25');
  assert.strictEqual(a[a.indexOf('--effort') + 1], 'high');
  assert.strictEqual(a[a.indexOf('--resume') + 1], 'sess-1');
  assert.deepStrictEqual(a.slice(-2), ['--output-format', 'json']);
  // defaults: no model/effort/resume → agent flags, 100 turns
  const d = buildRunPrintArgs({ prompt: 'x' });
  assert.ok(d.includes('--yolo'));
  assert.strictEqual(d[d.indexOf('--max-turns') + 1], '100');
});

test('buildRunPrintArgs: flag injection via model/effort/resumeId is refused', () => {
  assert.throws(() => buildRunPrintArgs({ prompt: 'p', model: '--dangerously-skip-permissions' }), /invalid model/);
  assert.throws(() => buildRunPrintArgs({ prompt: 'p', model: '-m' }), /invalid model/);
  assert.throws(() => buildRunPrintArgs({ prompt: 'p', model: 'x --yolo' }), /invalid model/);
  assert.throws(() => buildRunPrintArgs({ prompt: 'p', effort: '--yolo' }), /invalid effort/);
  assert.throws(() => buildRunPrintArgs({ prompt: 'p', effort: 'high --yolo' }), /invalid effort/);
  assert.throws(() => buildRunPrintArgs({ prompt: 'p', resumeId: '--continue' }), /invalid resume/);
  assert.throws(() => buildRunPrintArgs({ prompt: 'p', resumeId: 'a b' }), /invalid resume/);
  // maxTurns is clamped/coerced, never passed through raw
  assert.strictEqual(buildRunPrintArgs({ prompt: 'p', maxTurns: 'abc' })[3], '100');
  assert.strictEqual(buildRunPrintArgs({ prompt: 'p', maxTurns: 99999 }).at(buildRunPrintArgs({ prompt: 'p', maxTurns: 99999 }).indexOf('--max-turns') + 1), '1000');
});

test('listModelsCli: nonzero exit throws (source error), never resolves empty-ok', () => {
  const cli = require('fs').readFileSync(require('path').join(__dirname, '..', 'server', 'cli.js'), 'utf8');
  const seg = cli.slice(cli.indexOf('async function listModelsCli'), cli.indexOf('async function listModelsCli') + 700);
  assert.match(seg, /if \(r\.code !== 0\) throw/, 'nonzero exit throws');
  assert.match(seg, /CLI model list failed/, 'error names the failure');
  assert.ok(seg.indexOf('r.code !== 0') < seg.indexOf('const text'), 'check precedes parsing');
});

test('cli siblings fail honestly: getVersion nulls on nonzero, getStatus discloses its fallback source', () => {
  const cliSrc = require('fs').readFileSync(require('path').join(__dirname, '..', 'server', 'cli.js'), 'utf8');
  const ver = cliSrc.slice(cliSrc.indexOf('async function getVersion'), cliSrc.indexOf('async function listModelsCli'));
  assert.match(ver, /if \(r\.code !== 0\) return null;/, 'getVersion nulls on failed spawn (round 91)');
  const st = cliSrc.slice(cliSrc.indexOf('async function getStatus'), cliSrc.indexOf('async function getVersion'));
  assert.match(st, /source: 'auth\.json'/, 'auth.json fallback is disclosed in the shape');
  assert.match(st, /source: 'none'/, 'no-evidence shape is explicit');
  assert.match(st, /catch \(_\) \{\}/, 'unparseable status output degrades, never throws');
});