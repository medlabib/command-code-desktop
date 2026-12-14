'use strict';
/* Electron main-process smoke test (no binary): loads electron/main.js with
 * a stubbed `electron` module and asserts the startup sequence executes:
 * single-instance lock → in-process server listen → BrowserWindow → tray →
 * IPC handlers registered. Complements electron-contract.test.js (static
 * invariants) with dynamic execution evidence. Runs in-process: main.js
 * calls app.whenReady().then(start) — we wait for the recorded calls.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');

test('electron main boots: lock → server → window → tray → IPC (stubbed electron)', async () => {
  const root = path.join(__dirname, '..');
  const stub = require('./electron-stub.js');
  const origLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === 'electron') return stub;
    return origLoad.apply(this, arguments);
  };
  // telegram start will no-op without a token; ensure deterministic
  const prevTok = process.env.TELEGRAM_BOT_TOKEN;
  delete process.env.TELEGRAM_BOT_TOKEN;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ccui-electron-'));
  const prevRoot = process.env.CC_UI_ROOT;
  process.env.CC_UI_ROOT = tmp;
  try {
    delete require.cache[require.resolve('../electron/main.js')];
    require('../electron/main.js');
    // whenReady resolves → start() runs async (server listen + window/tray)
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 100));
      if (stub.__calls.some((c) => c.name === 'ipcMain.handle:cc:pick-folder')) break;
    }
    const names = stub.__calls.map((c) => c.name);
    assert.ok(names.includes('requestSingleInstanceLock'), 'single-instance lock taken');
    assert.ok(names.includes('BrowserWindow'), 'window created');
    const load = stub.__calls.find((c) => c.name === 'loadURL');
    assert.ok(load && /^http:\/\/127\.0\.0\.1:\d+\/$/.test(load.url), 'window loads loopback server URL: ' + (load && load.url));
    assert.ok(names.includes('Tray'), 'tray created');
    assert.ok(names.includes('ipcMain.handle:cc:pick-folder'), 'folder picker IPC registered');
    assert.ok(names.includes('ipcMain.handle:cc:notify'), 'notify IPC registered');
    assert.ok(!names.includes('ipcMain.on:cc:toggle-telegram'), 'toggle-telegram IPC removed (tray-driven; no dead bridge surface, round 166)');
    assert.ok(names.some((n) => n.startsWith('globalShortcut.register:')), 'hotkeys registered');
    assert.ok(names.includes('webContents.on:will-navigate'), 'navigation lockdown registered');
    assert.ok(names.includes('webContents.setWindowOpenHandler'), 'window-open policy registered');
    // the embedded server must actually answer on the loaded port
    const port = Number(new URL(load.url).port);
    const health = await (await fetch('http://127.0.0.1:' + port + '/api/health')).json();
    assert.strictEqual(health.ok, true);
    assert.strictEqual(health.root, tmp);
    // Sender validation: foreign senders are refused; the app window passes.
    const pick = stub.__ipcHandlers['cc:pick-folder'];
    const notify = stub.__ipcHandlers['cc:notify'];
    const appWin = (stub.__windows || [])[0];
    assert.ok(pick && notify && appWin, 'ipc handlers + window available');
    assert.strictEqual(await pick({ sender: { id: 'foreign' } }), null, 'foreign sender cannot drive folder picker');
    assert.strictEqual(notify({ sender: { id: 'foreign' } }, 'hi'), false, 'foreign sender cannot notify');
    assert.strictEqual(notify({ sender: appWin.webContents }, 'hello'), true, 'app window can notify');
    // exercise the real quit path (tray Quit → closes server → app.quit)
    const quitItem = (stub.__menuItems || []).find((i) => i.label === 'Quit');
    assert.ok(quitItem && typeof quitItem.click === 'function', 'tray Quit item exists');
    quitItem.click();
    await new Promise((r) => setTimeout(r, 400));
    assert.ok(stub.__calls.some((c) => c.name === 'app.quit'), 'quit path reached app.quit (server closed)');
  } finally {
    // Teardown even when an assertion above threw: drive the real quit path
    // so the embedded server closes. Without this, a mid-boot failure leaves
    // listening handles open and hangs the whole npm-test chain silently
    // (round 166 incident: 10 minutes with no output).
    try {
      const q = (stub.__menuItems || []).find((i) => i.label === 'Quit');
      if (q && typeof q.click === 'function') q.click();
    } catch (_) {}
    Module._load = origLoad;
    if (prevTok == null) delete process.env.TELEGRAM_BOT_TOKEN; else process.env.TELEGRAM_BOT_TOKEN = prevTok;
    if (prevRoot == null) delete process.env.CC_UI_ROOT; else process.env.CC_UI_ROOT = prevRoot;
  }
});
