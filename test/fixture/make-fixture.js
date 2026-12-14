'use strict';
/* Creates a small git fixture workspace for integration tests / manual E2E.
 * Usage: node test/fixture/make-fixture.js [destDir]
 * Default dest: <repo>/test/fixture-workspace (gitignored).
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const dest = path.resolve(process.argv[2] || path.join(__dirname, '..', 'fixture-workspace'));
fs.mkdirSync(dest, { recursive: true });
const write = (rel, content) => {
  const abs = path.join(dest, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, 'utf8');
};
write('package.json', JSON.stringify({ name: 'fixture', version: '0.1.0', scripts: { test: 'node --test test/' } }, null, 2) + '\n');
write('src/math.js', 'function add(a, b) {\n  return a + b;\n}\n\nfunction sub(a, b) {\n  return a - b;\n}\n\nmodule.exports = { add, sub };\n');
write('test/math.test.js', "'use strict';\nconst test = require('node:test');\nconst assert = require('node:assert');\nconst { add, sub } = require('../src/math');\ntest('add', () => assert.strictEqual(add(2, 3), 5));\ntest('sub', () => assert.strictEqual(sub(5, 3), 2));\n");
write('AGENTS.md', '# Fixture project rules\n\n- Tests run with `npm test`.\n- Keep functions pure.\n');
try {
  execFileSync('git', ['init'], { cwd: dest, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'fixture@example.invalid'], { cwd: dest, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Fixture'], { cwd: dest, stdio: 'ignore' });
  execFileSync('git', ['add', '-A'], { cwd: dest, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'fixture: initial commit', '--allow-empty'], { cwd: dest, stdio: 'ignore' });
  console.log('fixture ready at ' + dest + ' (git repo with 1 commit)');
} catch (e) {
  console.log('fixture files written at ' + dest + ' (git init failed: ' + (e && e.message || e) + ')');
}
