'use strict';
/* Cockpit Phase G — durable, bounded audit log.
 *
 * Append-only record of cockpit-relevant actions and outcomes so a user can
 * answer "what happened, in what order, and who decided it?" without reading
 * raw logs or the event stream. Entries are small, redacted (secret shapes
 * scrubbed, workspace root replaced) and NEVER carry prompt bodies, tool
 * output, file contents or credentials — only kind/actor/summary/ref ids.
 *
 * Bounds: 500 entries, 500 chars per summary, 300 chars per ref; store
 * `.cmd-ui/audit.json` read with an 8 MB cap and written atomically with the
 * same 250 ms coalescing window as the other stores (flush on attach/close/
 * wipe). `clearForRoot` cancels pending writes before unlinking so a trailing
 * timer can never resurrect a wiped file.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { readTextCapped, atomicWriteFile } = require('./helpers');

const STORE_VERSION = 1;
const MAX_ENTRIES = 500;
const READ_CAP = 8 * 1024 * 1024;
const SUMMARY_CHARS = 500;

const SECRET_SHAPES = [
  /\bsk-[A-Za-z0-9_\-]{12,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{16,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{16,}\b/g,
  /\bAIza[0-9A-Za-z_\-]{20,}\b/g,
  /\bBearer\s+[A-Za-z0-9._\-]{12,}\b/gi,
  /\b\d{8,10}:[A-Za-z0-9_\-]{30,}\b/g,
  /\bxox[baprs]-[A-Za-z0-9\-]{10,}\b/g,
  /\b[A-Fa-f0-9]{40,}\b/g,
];

function scrub(s) {
  let out = String(s == null ? '' : s);
  for (const re of SECRET_SHAPES) out = out.replace(re, '[redacted]');
  return out;
}
function capStr(s, max) { const v = String(s == null ? '' : s); return v.length > max ? v.slice(0, max) + '…' : v; }

let attachedRoot = null;
let entries = [];
let lastLoadError = null;
let lastPersistAt = 0;
let persistTimer = null;
let persistTimerRoot = null;

function storePath(root) { return path.join(root, '.cmd-ui', 'audit.json'); }

function persist(root) {
  if (!root) return;
  try {
    atomicWriteFile(storePath(root), JSON.stringify({ version: STORE_VERSION, savedAt: Date.now(), entries: entries.slice(-MAX_ENTRIES) }));
    lastPersistAt = Date.now();
  } catch (_) {}
}

function schedulePersist(root) {
  if (!root) return;
  if (Date.now() - lastPersistAt >= 250) { persist(root); return; }
  persistTimerRoot = root;
  if (persistTimer) return;
  persistTimer = setTimeout(() => {
    persistTimer = null;
    if (persistTimerRoot) { const r = persistTimerRoot; persistTimerRoot = null; persist(r); }
  }, 260);
  if (persistTimer.unref) persistTimer.unref();
}

function flushPersist() {
  if (persistTimer) { clearTimeout(persistTimer); persistTimer = null; }
  if (persistTimerRoot) { const r = persistTimerRoot; persistTimerRoot = null; persist(r); }
}

function load(root) {
  flushPersist();
  lastLoadError = null;
  entries = [];
  if (!root) return { loaded: 0 };
  try {
    const raw = readTextCapped(storePath(root), READ_CAP);
    if (!raw) return { loaded: 0 };
    const parsed = JSON.parse(raw);
    const arr = parsed && Array.isArray(parsed.entries) ? parsed.entries : [];
    entries = arr.filter((e) => e && e.id).slice(-MAX_ENTRIES);
    return { loaded: entries.length };
  } catch (e) {
    lastLoadError = String(e && e.message || e);
    return { loaded: 0, error: lastLoadError };
  }
}

function attachRoot(root) {
  if (!root) return null;
  const prev = attachedRoot;
  if (prev && prev !== root) persist(prev);
  attachedRoot = root;
  return load(root);
}

function append({ kind, actor = 'user', summary = '', refs = null } = {}) {
  const entry = {
    id: 'aud-' + crypto.randomBytes(5).toString('hex'),
    ts: Date.now(),
    kind: capStr(kind || 'event', 60),
    actor: capStr(actor, 40),
    summary: scrub(capStr(summary, SUMMARY_CHARS)),
    refs: refs && typeof refs === 'object' ? Object.fromEntries(Object.entries(refs).slice(0, 12).map(([k, v]) => [capStr(k, 30), scrub(capStr(v, 300))])) : null,
  };
  entries.push(entry);
  if (entries.length > MAX_ENTRIES) entries = entries.slice(-MAX_ENTRIES);
  schedulePersist(attachedRoot);
  return entry;
}

function list({ limit = 100, kind = null, since = null } = {}) {
  let out = entries.slice();
  if (kind) out = out.filter((e) => e.kind === kind);
  if (since) out = out.filter((e) => (e.ts || 0) >= Number(since));
  out.sort((a, b) => (b.ts || 0) - (a.ts || 0));
  return out.slice(0, Math.max(1, Math.min(Number(limit) || 100, MAX_ENTRIES)));
}

function clearForRoot(root) {
  if (persistTimer) { clearTimeout(persistTimer); persistTimer = null; }
  persistTimerRoot = null;
  const n = entries.length;
  if (!root || root === attachedRoot) entries = [];
  if (root) { try { fs.unlinkSync(storePath(root)); } catch (_) {} }
  return { entries: n };
}

function exportForRoot() { return { version: STORE_VERSION, entries: entries.slice(-MAX_ENTRIES) }; }

module.exports = {
  STORE_VERSION, MAX_ENTRIES,
  storePath, attachRoot, load, persist, flushPersist, append, list, clearForRoot, exportForRoot,
  _state: () => ({ root: attachedRoot, entries, lastLoadError }),
};
