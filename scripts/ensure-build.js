'use strict';
/* Build-if-stale for the launchers (start.bat / start-desktop.bat).
 * The old launchers built only when dist/index.html was ABSENT — after any
 * source edit they silently served the stale build. This compares the
 * newest renderer input mtime against dist/index.html and rebuilds when
 * stale (or missing). Exit codes: 0 = fresh or built OK, 1 = build failed
 * (launchers decide whether to proceed with the fallback/stale shell). */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const APP_DIR = path.join(__dirname, '..');
const DIST_INDEX = path.join(APP_DIR, 'dist', 'index.html');
const INPUTS = [
  path.join(APP_DIR, 'renderer', 'src'),
  path.join(APP_DIR, 'renderer', 'index.html'),
  path.join(APP_DIR, 'vite.config.ts'),
  path.join(APP_DIR, 'tsconfig.json'),
  path.join(APP_DIR, 'package.json'),
];

function newestMtime(p) {
  let st;
  try { st = fs.statSync(p); } catch (_) { return 0; }
  if (!st.isDirectory()) return st.mtimeMs;
  let max = st.mtimeMs;
  for (const e of fs.readdirSync(p, { withFileTypes: true })) {
    const m = newestMtime(path.join(p, e.name));
    if (m > max) max = m;
  }
  return max;
}

function isStale() {
  let distMtime = 0;
  try { distMtime = fs.statSync(DIST_INDEX).mtimeMs; } catch (_) { return true; }
  // Partial builds (index.html present, assets wiped) must also rebuild:
  // the server would otherwise serve HTML whose bundles 404 into the SPA
  // fallback — a blank page that looks like a server bug.
  try {
    const assets = fs.readdirSync(path.join(APP_DIR, 'dist', 'assets'));
    if (!assets.some((f) => f.endsWith('.js'))) return true;
  } catch (_) { return true; }
  for (const p of INPUTS) { if (newestMtime(p) > distMtime) return true; }
  return false;
}

if (require.main === module) {
  if (!isStale()) {
    console.log('Renderer build is up to date — skipping build.');
    process.exit(0);
  }
  console.log('Renderer build is missing or stale — building (npm run build)...');
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const r = spawnSync(npm, ['run', 'build'], { cwd: APP_DIR, stdio: 'inherit', shell: process.platform === 'win32' });
  if (r.error) {
    console.error('Could not run the build (' + npm + ': ' + (r.error.code || r.error.message) + '). Is Node/npm installed and on PATH?');
    process.exit(1);
  }
  process.exit(r.status === 0 ? 0 : 1);
}

module.exports = { isStale, newestMtime };
