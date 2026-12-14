'use strict';
/* Command Code Desktop — Electron main process.
 * Hosts the zero-dep Node server (server.js createServer) in-process on
 * 127.0.0.1, opens it in a frameless-ish BrowserWindow, adds tray, native
 * folder picker, global shortcuts and single-instance behaviour.
 */

const path = require('path');
const fs = require('fs');
const { app, BrowserWindow, Tray, Menu, dialog, nativeImage, ipcMain, globalShortcut, Notification, shell } = require('electron');

const APP_DIR = path.join(__dirname, '..');
const { createServer } = require(path.join(APP_DIR, 'server.js'));
const telegramMod = require(path.join(APP_DIR, 'server', 'telegram.js'));

let win = null;
let tray = null;
let httpServer = null;
let createdServer = null;
let api = null;
let telegram = null;
let quitting = false;

const PORT = Number(process.env.CC_UI_PORT || 0); // 0 = ephemeral (desktop), env overrides

function iconPath() {
  const p = path.join(APP_DIR, 'assets', 'icon.png');
  return fs.existsSync(p) ? p : null;
}

function createWindow() {
  const icon = iconPath();
  win = new BrowserWindow({
    width: 1440, height: 900, minWidth: 900, minHeight: 600,
    backgroundColor: '#0a0c10',
    title: 'Command Code',
    autoHideMenuBar: true,
    icon: icon || undefined,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  win.on('closed', () => { win = null; });
  win.on('close', (e) => {
    // Close to tray instead of quitting (unless explicitly quitting)
    if (!quitting && tray) { e.preventDefault(); win.hide(); }
  });
  const url = 'http://127.0.0.1:' + httpServer.address().port + '/';
  // Navigation lockdown: the window may only ever show this app's own
  // loopback origin. Links (incl. model-emitted markdown) that would leave
  // it open in the OS browser instead — http(s) only, never file/app schemes.
  const appOrigin = new URL(url).origin;
  win.webContents.on('will-navigate', (e, navUrl) => {
    try {
      if (new URL(navUrl).origin !== appOrigin) e.preventDefault();
    } catch (_) { e.preventDefault(); }
  });
  win.webContents.setWindowOpenHandler(({ url: openUrl }) => {
    try {
      const u = new URL(openUrl);
      if (u.origin === appOrigin) return { action: 'allow' };
      if (u.protocol === 'http:' || u.protocol === 'https:') { shell.openExternal(openUrl).catch(() => {}); }
    } catch (_) {}
    return { action: 'deny' };
  });
  win.loadURL(url);
  win.webContents.on('did-fail-load', (_e, code, desc) => {
    console.error('[electron] load failed', code, desc);
  });
}

function showWindow() {
  if (!win) return createWindow();
  if (win.isMinimized()) win.restore();
  win.show(); win.focus();
}

function createTray() {
  try {
    const icon = iconPath() ? nativeImage.createFromPath(iconPath()).resize({ width: 32, height: 32 }) : nativeImage.createEmpty();
    tray = new Tray(icon);
    tray.setToolTip('Command Code Desktop');
    const menu = Menu.buildFromTemplate([
      { label: 'Open Command Code', click: showWindow },
      { label: 'Open folder…', click: pickFolder },
      { type: 'separator' },
      { label: 'Toggle Telegram remote', click: toggleTelegram },
      { type: 'separator' },
      { label: quitting ? 'Quit' : 'Quit', click: () => quitApp() },
    ]);
    tray.setContextMenu(menu);
    tray.on('click', showWindow);
  } catch (_) { tray = null; }
}

async function pickFolder() {
  if (!win) return;
  const r = await dialog.showOpenDialog(win, { properties: ['openDirectory'], title: 'Open workspace folder' });
  if (!r.canceled && r.filePaths[0]) {
    api.setRoot(r.filePaths[0]);
    toast('Workspace → ' + r.filePaths[0]);
  }
}

function toast(msg) {
  if (win && !win.isDestroyed()) win.webContents.send('cc-toast', msg);
  try { new Notification({ title: 'Command Code', body: String(msg).slice(0, 160) }).show(); } catch (_) {}
}

function toggleTelegram() {
  if (!telegram) return;
  const s = telegram.state();
  if (s.paired) {
    telegram.control({ action: 'unpair-all' });
    toast('Telegram: all devices unpaired');
  } else {
    const code = telegram.control({ action: 'new-pairing' });
    toast('Telegram pairing code: ' + (code.code || code.error || '?') + ' — send /pair <code> to your bot');
  }
}

function quitApp() {
  quitting = true;
  try { globalShortcut.unregisterAll(); } catch (_) {}
  try { if (telegram) telegram.stop(); } catch (_) {}
  // Full server teardown (created.close): flushes coalesced session/staging
  // writes, unsubscribes event hooks, kills terminal shells — raw
  // httpServer.close() would skip all of that. close() self-limits (~500ms);
  // the hard timeout below belt-and-braces the quit.
  let done = false;
  const finish = () => { if (!done) { done = true; app.quit(); } };
  if (createdServer) { createdServer.close().then(finish).catch(finish); setTimeout(finish, 2500).unref?.(); }
  else if (httpServer) httpServer.close(finish);
  else finish();
}

async function start() {
  const initialRoot = process.env.CC_UI_ROOT || APP_DIR;
  const created = createServer({ root: initialRoot, port: PORT });
  createdServer = created;
  httpServer = created.server;
  api = created.api;
  // Listen errors (EADDRINUSE on a fixed CC_UI_PORT) must reject into the
  // startup catch (error dialog) — the callback-only form never settles and
  // the 'error' event crashes main with no user-facing message.
  await new Promise((resolve, reject) => {
    const onErr = (e) => reject(e);
    httpServer.once('error', onErr);
    httpServer.listen(PORT, '127.0.0.1', () => { httpServer.removeListener('error', onErr); resolve(); });
  });
  const actualPort = httpServer.address().port;
  console.log('[electron] server on 127.0.0.1:' + actualPort + ' workspace: ' + api.getRoot());

  // Telegram bridge (no-op without token)
  try {
    telegram = telegramMod.startTelegram({ api, server: created, log: (...a) => console.log('[telegram]', ...a) });
  } catch (e) {
    console.log('[telegram] disabled:', e && e.message || e);
  }

  createWindow();
  createTray();

  // Native folder picker for the renderer. Sender-checked: only our own
  // app window may drive IPC (defense in depth — navigation lockdown already
  // keeps foreign content out, but the workspace switch is powerful).
  const fromAppWindow = (e) => !!win && e && e.sender === win.webContents;
  ipcMain.handle('cc:pick-folder', async (e) => {
    if (!fromAppWindow(e) || !win) return null;
    const r = await dialog.showOpenDialog(win, { properties: ['openDirectory'], title: 'Open workspace folder' });
    if (r.canceled || !r.filePaths[0]) return null;
    api.setRoot(r.filePaths[0]);
    return api.getRoot();
  });
  ipcMain.handle('cc:notify', (e, body) => {
    if (!fromAppWindow(e)) return false;
    try { new Notification({ title: 'Command Code', body: String(body || '').slice(0, 200) }).show(); } catch (_) {}
    return true;
  });
  // (Telegram enable/disable is tray-driven via direct call — no IPC surface.)

  try {
    globalShortcut.register('CommandOrControl+Shift+K', () => { if (win) win.webContents.send('cc-hotkey', 'palette'); });
    globalShortcut.register('CommandOrControl+Alt+T', () => { if (win) win.webContents.send('cc-hotkey', 'terminal'); });
  } catch (_) {}

  app.on('activate', showWindow);
  app.on('window-all-closed', () => { /* tray keeps us alive; quit comes from tray menu */ });
  // Any quit path that bypasses the tray (Cmd+Q on macOS, app.quit() from
  // elsewhere) must still run the full teardown — otherwise coalesced
  // writes never flush and terminal shells die uncleanly. quitApp() sets
  // `quitting` before its own app.quit(), so the re-fired before-quit
  // passes through instead of recursing.
  app.on('before-quit', (e) => {
    if (!quitting) { e.preventDefault(); quitApp(); }
  });
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', showWindow);
  app.whenReady().then(start).catch((e) => {
    console.error('[electron] startup failed', e);
    if (createdServer) { try { createdServer.close().catch(() => {}); } catch (_) {} }
    const detail = e && e.code === 'EADDRINUSE'
      ? 'Port ' + PORT + ' is already in use (is a web server or another Command Code instance running?). Free the port or unset CC_UI_PORT to use an ephemeral port.' + String.fromCharCode(10) + String.fromCharCode(10) + (e.stack || e)


      : (e && e.stack || e);
    try { dialog.showErrorBox('Command Code Desktop', 'Failed to start:\n' + detail); } catch (_) {}
    app.quit();
  });
}
