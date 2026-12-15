'use strict';
/* Cockpit Phase F — persistent memory v2 with migration, candidates and
 * evidence/supersession.
 *
 * v2 record:
 *   { id, text, scope:'project'|'user', type:'fact'|'preference'|'decision'|
 *     'convention'|'constraint', tags[], source, provenance, confidence,
 *     evidence:[{kind, ref, ts}], links:[id], feedback:{up:0,down:0},
 *     supersedes:[id], supersededBy:id|null, createdAt, updatedAt, revision }
 *
 * Differences from v1 (server/memory.js, kept working as the legacy API):
 *  - stored as {version:2, items:[], candidates:[]} per scope;
 *  - records carry a TYPE and EVIDENCE, and may supersede an older record
 *    (the older one is kept, marked `supersededBy`, and excluded from
 *    retrieval);
 *  - a candidate must be REVIEWED before it becomes a record — agent output
 *    is untrusted input and is never silently admitted;
 *  - migration from v1 is explicit and reversible: the v1 file is copied to
 *    `<store>.v1-backup.json` before any v2 write, and `rollback()` restores
 *    the v1 file and removes the v2 file.
 *
 * Secrets: SECRET_RE refuses credential-shaped text at every write
 * (records, candidates, evidence refs). Everything is bounded (1000 records,
 * 200 candidates per scope, 4000 chars text, 24 evidence/links, 12 tags).
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { readTextCapped, atomicWriteFile } = require('./helpers');
const { SECRET_RE } = require('./memory');

const STORE_VERSION = 2;
const MAX_ITEMS = 1000;
const MAX_CANDIDATES = 200;
const MAX_TEXT = 4000;
const READ_CAP = 8 * 1024 * 1024;
const TYPES = new Set(['fact', 'preference', 'decision', 'convention', 'constraint']);

function storePath(scope, root) {
  const base = scope === 'user'
    ? path.join(process.env.USERPROFILE || process.env.HOME || '', '.commandcode', 'ui-memory-v2.json')
    : path.join(root, '.cmd-ui', 'memory-v2.json');
  return base;
}
function legacyPath(scope, root) {
  return scope === 'user'
    ? path.join(process.env.USERPROFILE || process.env.HOME || '', '.commandcode', 'ui-memory.json')
    : path.join(root, '.cmd-ui', 'memory.json');
}
function backupPath(scope, root) { return legacyPath(scope, root) + '.v1-backup.json'; }
function migrationLogPath(scope, root) { return storePath(scope, root).replace(/\.json$/, '.migration.json'); }

function emptyStore() { return { version: STORE_VERSION, items: [], candidates: [] }; }

function loadScope(scope, root) {
  try {
    const raw = readTextCapped(storePath(scope, root), READ_CAP);
    if (!raw) return emptyStore();
    const j = JSON.parse(raw);
    if (j && j.version === STORE_VERSION && Array.isArray(j.items)) {
      return { version: STORE_VERSION, items: j.items, candidates: Array.isArray(j.candidates) ? j.candidates : [] };
    }
  } catch (_) { /* corrupt store: fall through to empty (v1 backup remains) */ }
  return emptyStore();
}
function saveScope(scope, root, data) {
  if (data.items.length > MAX_ITEMS) data.items = data.items.slice(-MAX_ITEMS);
  if (data.candidates.length > MAX_CANDIDATES) data.candidates = data.candidates.slice(-MAX_CANDIDATES);
  atomicWriteFile(storePath(scope, root), JSON.stringify(data, null, 2));
}

function assertClean(text, what) {
  const clean = String(text == null ? '' : text).trim();
  if (!clean) throw new Error((what || 'memory') + ' text required');
  if (SECRET_RE.test(clean)) throw new Error('refused: this looks like a secret/credential');
  return clean;
}

function cleanRefs(arr, max = 24) {
  if (!Array.isArray(arr)) return [];
  return arr.slice(0, max).map((e) => {
    if (typeof e === 'string') return { kind: 'note', ref: assertClean(e, 'evidence'), ts: Date.now() };
    const o = e && typeof e === 'object' ? e : {};
    return {
      kind: String(o.kind || 'note').slice(0, 40),
      ref: assertClean(o.ref == null ? '' : o.ref, 'evidence'),
      ts: Number.isFinite(Number(o.ts)) ? Number(o.ts) : Date.now(),
    };
  });
}

/* ---- migration ---- */
function readLegacy(scope, root) {
  try {
    const raw = readTextCapped(legacyPath(scope, root), READ_CAP);
    if (!raw) return null;
    const j = JSON.parse(raw);
    if (j && Array.isArray(j.items)) return j;
  } catch (_) {}
  return null;
}

function backupLegacy(scope, root) {
  const src = legacyPath(scope, root);
  if (!fs.existsSync(src)) return null;
  const dest = backupPath(scope, root);
  if (!fs.existsSync(dest)) fs.copyFileSync(src, dest);
  return dest;
}

/* Migrate one scope's v1 store to v2. Idempotent: with an existing v2 store
 * and `force` false this is a no-op. The v1 file is copied to a backup
 * BEFORE anything is written (rollback restores it). */
function migrateScope(scope, root, { force = false } = {}) {
  const existing = readTextCapped(storePath(scope, root), READ_CAP);
  if (existing && !force) {
    try { const j = JSON.parse(existing); if (j && j.version === STORE_VERSION) return { migrated: 0, skipped: true, backup: backupPath(scope, root) }; } catch (_) {}
  }
  const legacy = readLegacy(scope, root);
  if (!legacy) return { migrated: 0, skipped: true, backup: null };
  const backup = backupLegacy(scope, root);
  const now = Date.now();
  const items = (legacy.items || []).filter((it) => it && it.id && it.text && !SECRET_RE.test(String(it.text))).map((it) => ({
    id: String(it.id),
    text: String(it.text).slice(0, MAX_TEXT),
    scope: it.scope === 'user' ? 'user' : 'project',
    type: 'fact',
    tags: Array.isArray(it.tags) ? it.tags.map(String).slice(0, 12) : [],
    source: String(it.source || 'manual'),
    provenance: String(it.provenance || 'user'),
    confidence: 0.5,
    evidence: [{ kind: 'migration', ref: 'v1 memory record', ts: now }],
    links: [], feedback: { up: 0, down: 0 }, supersedes: [], supersededBy: null,
    createdAt: Number(it.createdAt) || now,
    updatedAt: Number(it.updatedAt) || now,
    revision: 1,
  }));
  const data = { version: STORE_VERSION, items, candidates: [] };
  saveScope(scope, root, data);
  try { atomicWriteFile(migrationLogPath(scope, root), JSON.stringify({ at: now, from: 1, to: STORE_VERSION, migrated: items.length, backup })); } catch (_) {}
  return { migrated: items.length, skipped: false, backup, total: legacy.items ? legacy.items.length : 0 };
}

/* Roll back a scope to v1: restore the v1 backup over the legacy file and
 * remove the v2 store. Refuses when no backup exists (never destroys v2 data
 * without a v1 copy to go back to). */
function rollbackScope(scope, root) {
  const backup = backupPath(scope, root);
  if (!fs.existsSync(backup)) return { ok: false, error: 'no v1 backup to restore' };
  fs.copyFileSync(backup, legacyPath(scope, root));
  try { fs.unlinkSync(storePath(scope, root)); } catch (_) {}
  try { fs.unlinkSync(migrationLogPath(scope, root)); } catch (_) {}
  return { ok: true, restored: legacyPath(scope, root) };
}

/* ---- records ---- */
function allItems(root, { includeSuperseded = false } = {}) {
  const items = [...loadScope('project', root).items, ...loadScope('user', root).items];
  return includeSuperseded ? items : items.filter((it) => !it.supersededBy);
}
function findItem(id, root) {
  for (const scope of ['project', 'user']) {
    const data = loadScope(scope, root);
    const it = data.items.find((x) => x.id === id);
    if (it) return { data, item: it, scope };
  }
  return null;
}

function createItem(text, scope, root, opts = {}) {
  const clean = assertClean(text, 'memory');
  const type = TYPES.has(opts.type) ? opts.type : 'fact';
  const item = {
    id: 'mem2-' + crypto.randomBytes(4).toString('hex'),
    text: clean.slice(0, MAX_TEXT),
    scope: scope === 'user' ? 'user' : 'project',
    type,
    tags: Array.isArray(opts.tags) ? opts.tags.map(String).slice(0, 12) : [],
    source: String(opts.source || 'manual'),
    provenance: String(opts.provenance || 'user'),
    confidence: Number.isFinite(Number(opts.confidence)) ? Math.max(0, Math.min(1, Number(opts.confidence))) : 0.5,
    evidence: cleanRefs(opts.evidence),
    links: Array.isArray(opts.links) ? opts.links.map(String).slice(0, 24) : [],
    feedback: { up: 0, down: 0 },
    supersedes: Array.isArray(opts.supersedes) ? opts.supersedes.map(String).slice(0, 24) : [],
    supersededBy: null,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    revision: 1,
  };
  const data = loadScope(item.scope, root);
  data.items.push(item);
  // Supersession: the new record replaces each listed older record.
  for (const oldId of item.supersedes) {
    const old = data.items.find((x) => x.id === oldId);
    if (old && !old.supersededBy) { old.supersededBy = item.id; old.updatedAt = Date.now(); }
  }
  saveScope(item.scope, root, data);
  return item;
}

function updateItem(id, text, root, opts = {}) {
  const found = findItem(id, root);
  if (!found) throw new Error('memory item not found: ' + id);
  if (text != null) found.item.text = assertClean(text, 'memory').slice(0, MAX_TEXT);
  if (Array.isArray(opts.tags)) found.item.tags = opts.tags.map(String).slice(0, 12);
  if (TYPES.has(opts.type)) found.item.type = opts.type;
  if (Array.isArray(opts.evidence)) found.item.evidence = cleanRefs(opts.evidence);
  if (Number.isFinite(Number(opts.confidence))) found.item.confidence = Math.max(0, Math.min(1, Number(opts.confidence)));
  found.item.revision = (found.item.revision || 1) + 1;
  found.item.updatedAt = Date.now();
  saveScope(found.scope, root, found.data);
  return found.item;
}

function forgetItem(id, root) {
  for (const scope of ['project', 'user']) {
    const data = loadScope(scope, root);
    const n = data.items.length;
    data.items = data.items.filter((x) => x.id !== id);
    if (data.items.length !== n) {
      // Clean dangling references to the forgotten record.
      for (const it of data.items) {
        if (Array.isArray(it.supersedes)) it.supersedes = it.supersedes.filter((x) => x !== id);
        if (it.supersededBy === id) it.supersededBy = null;
        if (Array.isArray(it.links)) it.links = it.links.filter((x) => x !== id);
      }
      saveScope(scope, root, data);
      return true;
    }
  }
  return false;
}

/* Feedback: user-rated usefulness, stored on the record and used by retrieval
 * as a small tie-breaker. */
function feedback(id, direction, root) {
  const dir = direction === 'down' ? 'down' : direction === 'up' ? 'up' : null;
  if (!dir) throw new Error('feedback direction must be up or down');
  const found = findItem(id, root);
  if (!found) throw new Error('memory item not found: ' + id);
  found.item.feedback = found.item.feedback || { up: 0, down: 0 };
  found.item.feedback[dir] = (found.item.feedback[dir] || 0) + 1;
  found.item.updatedAt = Date.now();
  saveScope(found.scope, root, found.data);
  return found.item;
}

/* ---- candidate lifecycle (agent suggestions await review) ---- */
function addCandidate(text, scope, root, opts = {}) {
  const clean = assertClean(text, 'candidate');
  const data = loadScope(scope === 'user' ? 'user' : 'project', root);
  if (data.candidates.some((c) => c.status === 'pending' && c.text === clean)) {
    return { candidate: data.candidates.find((c) => c.status === 'pending' && c.text === clean), duplicate: true };
  }
  const cand = {
    id: 'mcand-' + crypto.randomBytes(4).toString('hex'),
    text: clean.slice(0, MAX_TEXT),
    scope: scope === 'user' ? 'user' : 'project',
    type: TYPES.has(opts.type) ? opts.type : 'fact',
    tags: Array.isArray(opts.tags) ? opts.tags.map(String).slice(0, 12) : [],
    source: String(opts.source || 'agent-suggestion'),
    provenance: String(opts.provenance || 'agent'),
    evidence: cleanRefs(opts.evidence),
    status: 'pending',
    createdAt: Date.now(),
    decidedAt: null,
    recordId: null,
    reason: null,
  };
  data.candidates.push(cand);
  saveScope(scope === 'user' ? 'user' : 'project', root, data);
  return { candidate: cand, duplicate: false };
}

function listCandidates(root, { status = 'pending' } = {}) {
  const out = [];
  for (const scope of ['project', 'user']) {
    for (const c of loadScope(scope, root).candidates) if (!status || c.status === status) out.push(c);
  }
  return out.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
}

function decideCandidate(id, action, root, opts = {}) {
  for (const scope of ['project', 'user']) {
    const data = loadScope(scope, root);
    const cand = data.candidates.find((c) => c.id === id);
    if (!cand) continue;
    if (cand.status !== 'pending') return { ok: false, error: 'candidate already ' + cand.status, candidate: cand };
    if (action === 'reject') {
      cand.status = 'rejected';
      cand.decidedAt = Date.now();
      cand.reason = String(opts.reason || 'rejected').slice(0, 200);
      saveScope(scope, root, data);
      return { ok: true, candidate: cand, record: null };
    }
    if (action !== 'admit') return { ok: false, error: 'unknown action: ' + action };
    const record = createItem(cand.text, cand.scope, root, {
      type: opts.type || cand.type,
      tags: opts.tags || cand.tags,
      source: 'candidate',
      provenance: cand.provenance,
      evidence: cand.evidence.length ? cand.evidence : [{ kind: 'candidate', ref: id, ts: Date.now() }],
      supersedes: Array.isArray(opts.supersedes) ? opts.supersedes : [],
    });
    cand.status = 'admitted';
    cand.decidedAt = Date.now();
    cand.recordId = record.id;
    saveScope(scope, root, data);
    return { ok: true, candidate: cand, record };
  }
  return { ok: false, error: 'candidate not found: ' + id };
}

/* ---- export / wipe ---- */
function exportAll(root) {
  return {
    version: STORE_VERSION,
    project: loadScope('project', root),
    user: loadScope('user', root),
  };
}
function wipe(root, { includeUser = false } = {}) {
  let records = 0, candidates = 0;
  // Project scope by default: the user store lives outside the workspace and
  // must not disappear because one workspace was reset.
  for (const scope of (includeUser ? ['project', 'user'] : ['project'])) {
    const d = loadScope(scope, root);
    records += d.items.length;
    candidates += d.candidates.length;
    try { fs.unlinkSync(storePath(scope, root)); } catch (_) {}
  }
  return { records, candidates };
}

module.exports = {
  STORE_VERSION, TYPES, MAX_ITEMS, MAX_CANDIDATES, MAX_TEXT,
  storePath, legacyPath, backupPath, migrationLogPath,
  loadScope, saveScope, readLegacy,
  migrateScope, rollbackScope,
  allItems, findItem, createItem, updateItem, forgetItem, feedback,
  addCandidate, listCandidates, decideCandidate,
  exportAll, wipe,
};
