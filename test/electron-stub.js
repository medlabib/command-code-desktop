'use strict';
/* Minimal `electron` stub for smoke-loading electron/main.js without the
 * binary. Records calls so tests can assert the startup sequence:
 * single-instance lock → createServer → listen → window → tray → IPC.
 * Usage: NODE_PATH=<this dir's parent>/test/stub_modules node electron/main.js
 * (see electron-smoke.test.js — it copies this file into place itself.)
 */
const calls = [];
function rec(name, extra) { calls.push({ name, ...(extra || {}) }); }

class FakeWindow {
  constructor(opts) { rec('BrowserWindow', { opts }); (electron.__windows = electron.__windows || []).push(this); this._handlers = {}; this.webContents = { on: (ev, fn) => { calls.push({ name: 'webContents.on:' + ev }); }, send: (...a) => rec('webContents.send', { args: a }), setWindowOpenHandler: (fn) => rec('webContents.setWindowOpenHandler') }; }
  on(ev, fn) { this._handlers[ev] = fn; }
  loadURL(url) { rec('loadURL', { url }); }
  hide() { rec('win.hide'); } show() { rec('win.show'); } focus() { rec('win.focus'); }
  isMinimized() { return false; } restore() { rec('win.restore'); }
  isDestroyed() { return false; }
}
class FakeTray {
  constructor(icon) { rec('Tray'); }
  setToolTip() {} setContextMenu(m) { rec('tray.setContextMenu'); } on() {}
}
class FakeNotification {
  constructor(opts) { rec('Notification', { title: opts && opts.title }); }
  show() {}
}
const app = {
  _handlers: {},
  requestSingleInstanceLock: () => { rec('requestSingleInstanceLock'); return true; },
  quit: () => rec('app.quit'),
  whenReady: () => { rec('app.whenReady'); return Promise.resolve(); },
  on: (ev, fn) => { app._handlers[ev] = fn; rec('app.on:' + ev); },
};
const ipcHandlers = {};
const electron = {
  app,
  BrowserWindow: FakeWindow,
  Tray: FakeTray,
  Menu: { buildFromTemplate: (tpl) => { rec('Menu.buildFromTemplate', { items: tpl.map((i) => i.label).filter(Boolean) }); electron.__menuItems = tpl; return tpl; } },
  dialog: {
    showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
    showErrorBox: (t, m) => rec('dialog.showErrorBox', { title: t }),
  },
  nativeImage: {
    createFromPath: (p) => { rec('nativeImage.createFromPath', { p }); return { resize: () => ({}) }; },
    createEmpty: () => ({}),
  },
  ipcMain: {
    handle: (ch, fn) => { ipcHandlers[ch] = fn; rec('ipcMain.handle:' + ch); },
    on: (ch, fn) => { ipcHandlers[ch] = fn; rec('ipcMain.on:' + ch); },
  },
  globalShortcut: { register: (acc) => { rec('globalShortcut.register:' + acc); return true; }, unregisterAll: () => {} },
  Notification: FakeNotification,
  shell: { openExternal: async (u) => { rec('shell.openExternal', { u }); } },
};
module.exports = electron;
module.exports.__calls = calls;
module.exports.__ipcHandlers = ipcHandlers;
