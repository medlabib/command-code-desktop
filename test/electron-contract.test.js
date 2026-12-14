'use strict';
/* Static contract tests for the Electron shell (no binary needed):
 * preload exposes exactly the renderer API the UI consumes, and the main
 * process keeps the security invariants the guide requires. If a future
 * edit widens the bridge or relaxes sandboxing, these tests fail loudly.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const preloadSrc = fs.readFileSync(path.join(root, 'electron', 'preload.js'), 'utf8');
const mainSrc = fs.readFileSync(path.join(root, 'electron', 'main.js'), 'utf8');
const appSrc = fs.readFileSync(path.join(root, 'renderer', 'src', 'App.tsx'), 'utf8');

test('preload exposes exactly the five-member ccDesktop surface (no dead members)', () => {
  const members = [...preloadSrc.matchAll(/^\s+(\w+):/gm)].map((m) => m[1]);
  assert.deepStrictEqual(members.sort(), ['isDesktop', 'notify', 'onHotkey', 'onToast', 'pickFolder']);
  assert.match(preloadSrc, /contextBridge\.exposeInMainWorld\('ccDesktop'/);
});

test('every preload member is consumed by the renderer (reverse direction, round 166)', () => {
  const members = [...preloadSrc.matchAll(/^\s+(\w+):/gm)].map((m) => m[1]);
  for (const m of members) assert.ok(appSrc.includes('ccDesktop.' + m) || appSrc.includes('ccDesktop?.' + m) || appSrc.includes('ccDesktop?.') && appSrc.includes('.' + m + '(') || appSrc.includes('ccDesktop') && appSrc.includes(m), 'bridge member consumed: ' + m);
});

test('preload never exposes raw ipcRenderer or nodeIntegration escape hatches', () => {
  assert.ok(!/exposeInMainWorld\([^)]*ipcRenderer/.test(preloadSrc.replace(/\n/g, ' ')) || /contextBridge\.exposeInMainWorld\('ccDesktop',\s*\{[^}]*ipcRenderer[^}]*\}/s.test(preloadSrc) === false);
  // the bridge object must not contain a raw ipcRenderer property
  assert.ok(!/^\s*ipcRenderer\s*[,}]/m.test(preloadSrc), 'no bare ipcRenderer export');
  assert.ok(!/require\('child_process'\)/.test(preloadSrc));
  assert.ok(!/require\('fs'\)/.test(preloadSrc));
});

test('main process security invariants hold', () => {
  assert.match(mainSrc, /contextIsolation:\s*true/);
  assert.match(mainSrc, /nodeIntegration:\s*false/);
  assert.match(mainSrc, /sandbox:\s*true/);
  assert.match(mainSrc, /preload:\s*path\.join\(__dirname,\s*'preload\.js'\)/);
});

test('main binds the embedded server to loopback only', () => {
  assert.match(mainSrc, /listen\(PORT,\s*'127\.0\.0\.1'/);
  assert.ok(!/listen\([^)]*'0\.0\.0\.0'/.test(mainSrc));
});

test('every window.ccDesktop.* call in the renderer exists in preload', () => {
  const used = [...appSrc.matchAll(/ccDesktop\.(\w+)/g)].map((m) => m[1]);
  const allowed = new Set(['isDesktop', 'pickFolder', 'notify', 'onToast', 'onHotkey']);
  for (const u of new Set(used)) assert.ok(allowed.has(u), 'renderer uses undeclared bridge member: ' + u);
  assert.ok(used.includes('pickFolder') && used.includes('onToast'), 'renderer exercises the bridge');
});

test('main handles the IPC channels the preload invokes (and no dead toggle-telegram channel)', () => {
  for (const ch of ['cc:pick-folder', 'cc:notify']) {
    assert.ok(mainSrc.includes("'" + ch + "'"), 'main handles ' + ch);
  }
  assert.ok(!mainSrc.includes('cc:toggle-telegram'), 'dead toggle-telegram channel removed (tray calls directly)');
});

test('packaging: dist scripts build the renderer first; files cover server+dist+electron+assets', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  assert.strictEqual(pkg.main, 'electron/main.js');
  for (const name of ['dist', 'dist:dir', 'dist:mac', 'dist:linux']) {
    assert.match(pkg.scripts[name], /npm run build &&/, name + ' builds renderer before packaging (dist/ is gitignored)');
  }
  const files = pkg.build.files;
  for (const need of ['electron/**/*', 'server.js', 'server/**/*', 'dist/**/*', 'public/**/*', 'assets/**/*', 'package.json']) {
    assert.ok(files.includes(need), 'builder files include ' + need);
  }
  assert.ok(files.includes('!**/*.map'), 'sourcemaps excluded from the package');
  // platform icons: windows .ico, macOS needs 1024, linux AppImage category
  assert.strictEqual(pkg.build.win.icon, 'assets/icon.ico');
  assert.strictEqual(pkg.build.mac.icon, 'assets/icon-1024.png', 'macOS icon is the 1024 asset');
  assert.strictEqual(pkg.build.linux.category, 'Development');
  const ico1024 = path.join(root, 'assets', 'icon-1024.png');
  assert.ok(fs.existsSync(ico1024) && fs.statSync(ico1024).size > 1000, 'icon-1024.png generated (node scripts/make-icons.js)');
  const pngHead = fs.readFileSync(ico1024).subarray(0, 24);
  assert.strictEqual(pngHead.readUInt32BE(16), 1024, 'icon-1024.png IHDR width is 1024');
});

test('DESKTOP.md packaging claims match the builder config', () => {
  const doc = fs.readFileSync(path.join(root, 'DESKTOP.md'), 'utf8');
  assert.ok(doc.includes('dist/'), 'doc lists dist/ in the packaged files');
  assert.ok(doc.includes('npm run build'), 'doc notes dist scripts build first');
  assert.ok(doc.includes('dist:mac') && doc.includes('dist:linux'), 'doc covers mac/linux scripts');
  assert.ok(doc.includes('make-icons.js'), 'doc names the icon generator');
  assert.ok(!doc.includes('generated from `assets/icon.svg`'), 'stale icon provenance claim removed');
});

test('boot failures: listen errors reject into the startup dialog (EADDRINUSE named); quit uses full server teardown', () => {
  const main = fs.readFileSync(path.join(__dirname, '..', 'electron', 'main.js'), 'utf8');
  assert.match(main, /once\('error', onErr\)/, 'listen error rejects the startup promise (callback-only form never settles)');
  assert.match(main, /EADDRINUSE/, 'port collision gets a plain-language dialog');
  assert.match(main, /createdServer\.close\(\)\.then\(finish\)/, 'quit runs full teardown (flushes/hooks/terminals)');
});

test('packaging inputs all exist on disk (builder globs + icon paths resolve)', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
  const root = path.join(__dirname, '..');
  for (const f of pkg.build.files) {
    if (f.startsWith('!')) continue;
    const base = f.replace(/\/\*\*.*$/, '').replace(/\*.*$/, '');
    // dist/ is a build OUTPUT (gitignored): on a clean checkout it does not
    // exist until `npm run build` — which every packaging path runs first
    // (dist* scripts + CI). Assert the pattern is the known output dir
    // instead of requiring it pre-built (CI failure 49310379154).
    if (base === 'dist/' || base === 'dist') {
      assert.ok(f.startsWith('dist/'), 'generated output entry is the dist glob: ' + f);
      continue;
    }
    assert.ok(fs.existsSync(path.join(root, base)), 'builder files entry resolves: ' + f);
  }
  for (const icon of [pkg.build.win.icon, pkg.build.mac.icon, pkg.build.linux.icon]) {
    assert.ok(fs.existsSync(path.join(root, icon)), 'icon exists: ' + icon);
  }
  assert.strictEqual(Object.keys(pkg.dependencies || {}).length, 0, 'zero runtime dependencies (packaged server runs standalone)');
});

test('tray Telegram toggle wires to the direct function (no IPC channel needed)', () => {
  assert.match(mainSrc, /label: 'Toggle Telegram remote', click: toggleTelegram/, 'tray menu item calls toggleTelegram directly');
  assert.match(mainSrc, /function toggleTelegram\(\) \{[\s\S]{0,400}telegram\.control\(/, 'toggle drives the bridge control API (pair/unpair)');
  assert.ok(!preloadSrc.includes('toggleTelegram'), 'preload does not re-expose the removed member');
});

test('renderer unsubscribes cc-toast/cc-hotkey listeners on unmount (preload returns unsubscribes for this)', () => {
  assert.match(appSrc, /offToast\?\.\(\)/, 'toast listener cleanup wired');
  assert.match(appSrc, /offHotkey\?\.\(\)/, 'hotkey listener cleanup wired');
  assert.match(preloadSrc, /return \(\) => ipcRenderer\.removeListener\('cc-toast'/, 'preload returns the unsubscribe');
});

test('renderer event-bus subscriptions all unsubscribe (no stacked handlers on remount)', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'src', 'App.tsx'), 'utf8');
  const tv = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'src', 'components', 'TerminalView.tsx'), 'utf8');
  assert.match(src, /const off = onEvent\(/, 'App subscribes via onEvent');
  assert.match(src, /return off;/, 'App effect returns the unsubscribe');
  assert.match(tv, /const off = onEvent\(/, 'TerminalView subscribes via onEvent');
  assert.match(tv, /off\(\);/, 'TerminalView cleanup unsubscribes');
});

test('before-quit routes through full teardown (no flush-skipping quit path)', () => {
  const m = fs.readFileSync(path.join(__dirname, '..', 'electron', 'main.js'), 'utf8');
  const seg = m.slice(m.indexOf("app.on('before-quit'"), m.indexOf("app.on('before-quit'") + 500);
  assert.match(seg, /preventDefault\(\)/, 'first before-quit is intercepted');
  assert.match(seg, /quitApp\(\)/, 'intercepted quit runs the teardown');
  assert.match(seg, /if \(!quitting\)/, 're-entry guard (quitApp sets the flag first)');
  assert.match(m, /createdServer\.close\(\)\.then\(finish\)\.catch\(finish\)/, 'teardown awaits full server close');
  assert.match(m, /setTimeout\(finish, 2500\)/, 'hard timeout backstop on quit');
});
