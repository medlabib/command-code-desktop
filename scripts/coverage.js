'use strict';
/* Measures executed-line coverage for the authored CommonJS application code
 * from V8 coverage written by the normal in-process test chain.
 *
 * Usage:
 *   node scripts/coverage.js
 *
 * The script runs `npm test` with NODE_V8_COVERAGE pointing at a temporary
 * directory, reads the resulting JSON coverage, and reports the percentage
 * of non-empty lines reached by at least one executed V8 usage range.
 *
 * Scope: server.js, server/*.js, and electron/*.js. Renderer/public UI and
 * test files are intentionally excluded because they are not executed by the
 * Node test chain in a browser-like environment.
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');

function applicationFiles() {
  const files = ['server.js'];
  for (const dir of ['server', 'electron']) {
    for (const name of fs.readdirSync(path.join(ROOT, dir)).filter((f) => f.endsWith('.js')).sort()) {
      files.push(dir + '/' + name);
    }
  }
  return files;
}

function lineIndex(text) {
  const lines = text.split(/\r?\n/);
  const starts = [0];
  for (const line of lines) starts.push(starts[starts.length - 1] + Buffer.byteLength(line, 'utf8') + 1);
  return { lines, starts };
}

function lineAt(starts, offset) {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = Math.floor((lo + hi + 1) / 2);
    if (starts[mid] <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

function mark(info, start, end) {
  if (end <= start) return;
  let i = lineAt(info.starts, start);
  while (i < info.lines.length && info.starts[i] < end) {
    const lineStart = info.starts[i];
    const lineEnd = lineStart + Buffer.byteLength(info.lines[i], 'utf8');
    if (end > lineStart && start < lineEnd && info.lines[i].trim()) info.hit.add(i);
    i++;
  }
}

function measure(coverageDir, files) {
  const perFile = {};
  for (const rel of files) {
    const { lines, starts } = lineIndex(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
    perFile[rel] = { lines, starts, hit: new Set() };
  }

  for (const name of fs.readdirSync(coverageDir).filter((f) => f.endsWith('.json'))) {
    const coverage = JSON.parse(fs.readFileSync(path.join(coverageDir, name), 'utf8'));
    for (const script of coverage.result || []) {
      let rel = '';
      try {
        rel = path.relative(ROOT, decodeURIComponent(new URL(script.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))).split(path.sep).join('/');
      } catch (_) {}
      const info = perFile[rel];
      if (!info) continue;
      for (const fn of script.functions || []) {
        const ranges = fn.ranges || [];
        if (fn.isBlockCoverage) {
          for (let i = 0; i < ranges.length; i++) {
            if (ranges[i].count > 0) {
              const end = i + 1 < ranges.length ? ranges[i + 1].startOffset : ranges[i].endOffset;
              mark(info, ranges[i].startOffset, end);
            }
          }
        } else if (ranges.length && ranges[0].count > 0) {
          mark(info, ranges[0].startOffset, ranges[0].endOffset);
        }
      }
    }
  }

  let covered = 0;
  let total = 0;
  const rows = [];
  for (const rel of files) {
    const info = perFile[rel];
    let executable = 0;
    info.lines.forEach((line) => { if (line.trim()) executable++; });
    const pct = executable ? (100 * info.hit.size) / executable : 0;
    rows.push({ rel, hit: info.hit.size, total: executable, pct });
    covered += info.hit.size;
    total += executable;
  }
  return { rows, covered, total, pct: total ? (100 * covered) / total : 0 };
}

function main() {
  const coverageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'command-code-desktop-coverage-'));
  const files = applicationFiles();
  try {
    const isWindows = process.platform === 'win32';
    const result = spawnSync(
      isWindows ? process.env.ComSpec || 'cmd.exe' : 'npm',
      isWindows ? ['/d', '/s', '/c', 'npm test'] : ['test'],
      {
        cwd: ROOT,
        stdio: 'inherit',
        env: { ...process.env, NODE_V8_COVERAGE: coverageDir },
        shell: false,
      }
    );
    if (result.error) throw result.error;
    if (result.status !== 0) {
      console.error('Coverage measurement stopped because npm test exited with status ' + result.status + '.');
      process.exit(result.status || 1);
    }
    const measurement = measure(coverageDir, files);
    console.log('\nApplication line coverage (server.js, server/, electron/):');
    for (const row of measurement.rows) {
      console.log(row.rel.padEnd(28) + String(row.hit).padStart(5) + ' / ' + String(row.total).padEnd(5) + row.pct.toFixed(1) + '%');
    }
    console.log('TOTAL'.padEnd(28) + String(measurement.covered).padStart(5) + ' / ' + String(measurement.total).padEnd(5) + measurement.pct.toFixed(1) + '%');
  } finally {
    fs.rmSync(coverageDir, { recursive: true, force: true });
  }
}

main();
