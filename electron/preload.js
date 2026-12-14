'use strict';
/* Preload bridge — exposes a tiny, safe API to the renderer. */
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('ccDesktop', {
  isDesktop: true,
  pickFolder: () => ipcRenderer.invoke('cc:pick-folder'),
  notify: (body) => ipcRenderer.invoke('cc:notify', body),
  // Telegram enable/disable is tray-driven; the renderer uses the HTTP
  // pairing API instead — no bridge member (dead surface removed round 166).
  // Return an unsubscribe so remounts (StrictMode dev, hot reload) don't
  // stack duplicate listeners that double-fire toasts/hotkeys.
  onToast: (cb) => {
    const fn = (_e, msg) => cb(msg);
    ipcRenderer.on('cc-toast', fn);
    return () => ipcRenderer.removeListener('cc-toast', fn);
  },
  onHotkey: (cb) => {
    const fn = (_e, name) => cb(name);
    ipcRenderer.on('cc-hotkey', fn);
    return () => ipcRenderer.removeListener('cc-hotkey', fn);
  },
});
