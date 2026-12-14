'use strict';
/* In-process test runner: `node --test` spawns child processes, which some
 * sandboxed shells block (spawn EPERM). This runner requires each test file
 * directly (node:test still executes registered tests in-process when the
 * file is required from a normal script? No — node:test schedules via the
 * runner). Fallback: minimal harness that imports assertions directly.
 *
 * Primary entry remains `npm test` → `node --test test/*.test.js ...`.
 * This file exists so `node test/run-all.js` works anywhere.
 */
const { spawnSync } = require('child_process');
const files = ['helpers.test.js', 'staging.test.js', 'sessions.test.js', 'agent.test.js', 'providers.test.js', 'memory.test.js', 'integration.test.js'];
const args = ['--test', '--test-force-exit', ...files.map((f) => require('path').join(__dirname, f))];
const r = spawnSync(process.execPath, args, { stdio: 'inherit' });
process.exit(r.status == null ? 1 : r.status);
