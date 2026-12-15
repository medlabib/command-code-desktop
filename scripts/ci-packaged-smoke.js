'use strict';
/* Packaged-app launch smoke for a spawn-capable Windows runner.
 *
 * Exercises the real packaged Electron executable (dist-app/win-unpacked),
 * not the server in isolation: launch with CC_UI_ROOT set to a disposable
 * fixture and an explicit loopback port, wait for the local API to answer,
 * confirm the workspace it reports is the fixture, then terminate the app.
 *
 * This does NOT replace the interactive desktop checks (tray menu, native
 * folders picker, notification centre, installer) — those remain manual per
 * EXTERNAL_VERIFICATION_RUNBOOK.md. It proves the packaged binary starts and
 * serves its API on the runner.
 *
 * Usage: node scripts/ci-packaged-smoke.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const http = require('http');
const { spawn, execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const CANDIDATE_DIRS = [
  path.join(ROOT, 'dist-app', 'win-unpacked'),
  path.join(ROOT, 'dist-app'),
];
const EXE_NAMES = ['Command Code Desktop.exe', 'command-code-desktop.exe'];

function findExe() {
  for (const dir of CANDIDATE_DIRS) {
    for (const name of EXE_NAMES) {
      const p = path.join(dir, name);
      if (fs.existsSync(p)) return p;
    }
    try {
      const hits = fs.readdirSync(dir).filter((f) => /\.exe$/i.test(f) && /command code desktop/i.test(f));
      if (hits.length) return path.join(dir, hits[0]);
    } catch (_) {}
  }
  return null;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

function getJson(port, urlPath, timeoutMs = 2000) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: urlPath, timeout: timeoutMs }, (res) => {
      let data = '';
      res.on('data', (c) => data += c);
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(data); } catch (_) {}
        resolve({ status: res.statusCode, json, text: data });
      });
    });
    req.on('timeout', () => { req.destroy(); resolve({ status: 0, json: null, text: 'timeout' }); });
    req.on('error', () => resolve({ status: 0, json: null, text: '' }));
  });
}

function killTree(pid) {
  if (!pid) return;
  try {
    if (process.platform === 'win32') execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
    else process.kill(pid, 'SIGTERM');
  } catch (_) {
    try { process.kill(pid); } catch (_) {}
  }
}

async function main() {
  const exe = findExe();
  if (!exe) {
    console.error('PACKAGED-SMOKE: no packaged executable found under dist-app/ (build with electron-builder --dir first)');
    process.exit(1);
  }
  console.log('PACKAGED-SMOKE exe:', path.basename(exe), '(' + path.dirname(exe) + ')');
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'ccd-packaged-smoke-'));
  fs.writeFileSync(path.join(fixture, 'AGENTS.md'), '# packaged smoke fixture\n- harmless\n');
  const port = await freePort();
  console.log('PACKAGED-SMOKE workspace:', fixture, 'port:', port);

  let child = null;
  let failed = null;
  try {
    child = spawn(exe, ['--disable-gpu'], {
      env: { ...process.env, CC_UI_ROOT: fixture, CC_UI_PORT: String(port) },
      stdio: 'ignore',
      windowsHide: false,
    });
    child.on('error', (e) => { failed = 'launch error: ' + (e && e.message || e); });
    console.log('PACKAGED-SMOKE pid:', child.pid);

    const deadline = Date.now() + 90000;
    let health = null;
    while (Date.now() < deadline && !failed) {
      health = await getJson(port, '/api/health', 1500);
      if (health && health.status === 200) break;
      if (child.exitCode != null) { failed = 'app exited early with code ' + child.exitCode; break; }
      await new Promise((r) => setTimeout(r, 1000));
    }
    if (failed) throw new Error(failed);
    if (!health || health.status !== 200) throw new Error('API did not become ready within 90s');
    console.log('PACKAGED-SMOKE health OK:', JSON.stringify(health.json));

    const status = await getJson(port, '/api/status', 3000);
    if (status.status !== 200 || !status.json) throw new Error('GET /api/status failed: HTTP ' + status.status);
    const reportedRoot = String(status.json.root || '');
    const same = path.resolve(reportedRoot).toLowerCase() === path.resolve(fixture).toLowerCase();
    if (!same) throw new Error('app reports workspace ' + reportedRoot + ' but fixture was ' + fixture);
    console.log('PACKAGED-SMOKE workspace isolation OK (root=' + reportedRoot + ')');

    // UI shell served from the packaged resources.
    const index = await getJson(port, '/', 3000);
    const looksLikeApp = index.status === 200 && /<!doctype html|<html/i.test(index.text || '');
    if (!looksLikeApp) throw new Error('packaged UI did not serve HTML at / (HTTP ' + index.status + ')');
    console.log('PACKAGED-SMOKE packaged UI served (' + (index.text || '').length + ' bytes)');

    console.log('PACKAGED-SMOKE OK — packaged app launched, served its API and UI, and was isolated to the fixture workspace');
  } catch (e) {
    console.error('PACKAGED-SMOKE FAILED —', e && e.message || e);
    process.exitCode = 1;
  } finally {
    try { if (child && child.pid) killTree(child.pid); } catch (_) {}
    try { fs.rmSync(fixture, { recursive: true, force: true }); } catch (_) {}
  }
}

main().catch((e) => { console.error('PACKAGED-SMOKE error:', e && e.message || e); process.exit(1); });
