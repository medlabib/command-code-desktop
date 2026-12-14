'use strict';
/* Inspectable memory + instruction discovery.
 *
 * Scopes:
 *  - project: <workspace>/.cmd-ui/memory.json   (user-approved facts)
 *  - user:    ~/.commandcode/ui-memory.json      (preferences across workspaces)
 * Items: {id, text, scope, tags[], createdAt, updatedAt, source/provenance}
 * Retrieval: deterministic lexical ranking (term overlap), bounded by budget.
 * Secrets guard: items matching credential patterns are refused.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const SECRET_RE = /(api[_-]?key|secret|password|passwd|token|bearer|private[_-]?key|BEGIN .*PRIVATE KEY|aws_access|ghp_[A-Za-z0-9]|sk-[A-Za-z0-9]|xox[baprs]-)/i;

function userMemoryPath() {
  const home = process.env.USERPROFILE || process.env.HOME || '';
  return path.join(home, '.commandcode', 'ui-memory.json');
}
function projectMemoryPath(root) { return path.join(root, '.cmd-ui', 'memory.json'); }
function storeFor(scope, root) { return scope === 'user' ? userMemoryPath() : projectMemoryPath(root); }

function loadScope(scope, root) {
  try {
    const raw = require('./helpers').readTextCapped(storeFor(scope, root), 8 * 1024 * 1024);
    if (!raw) return { version: 1, items: [] };
    const j = JSON.parse(raw);
    if (j && j.version === 1 && Array.isArray(j.items)) return j;
  } catch (_) {}
  return { version: 1, items: [] };
}
function saveScope(scope, root, data) {
  const p = storeFor(scope, root);
  require('./helpers').atomicWriteFile(p, JSON.stringify(data, null, 2));
}
function allItems(root) {
  return [...loadScope('project', root).items, ...loadScope('user', root).items];
}
function createItem(text, scope, root, opts = {}) {
  const clean = String(text || '').trim();
  if (!clean) throw new Error('memory text required');
  if (SECRET_RE.test(clean)) throw new Error('refused: this looks like a secret/credential');
  const now = Date.now();
  const item = {
    id: 'mem-' + crypto.randomBytes(4).toString('hex'),
    text: clean.slice(0, 4000),
    scope: scope === 'user' ? 'user' : 'project',
    tags: Array.isArray(opts.tags) ? opts.tags.map(String).slice(0, 12) : [],
    createdAt: now,
    updatedAt: now,
    source: String(opts.source || 'manual'),
    provenance: String(opts.provenance || 'user'),
  };
  const data = loadScope(item.scope, root);
  data.items.push(item);
  // Writer-side bound: keep newest 1000 per scope (sessions/stages precedent).
  // Without it the store — and every retrieve() scan — grows forever.
  if (data.items.length > 1000) data.items = data.items.slice(-1000);
  saveScope(item.scope, root, data);
  return item;
}
function updateItem(id, text, root, opts = {}) {
  for (const scope of ['project', 'user']) {
    const data = loadScope(scope, root);
    const it = data.items.find((x) => x.id === id);
    if (!it) continue;
    if (text != null) {
      const clean = String(text).trim();
      if (!clean) throw new Error('memory text required');
      if (SECRET_RE.test(clean)) throw new Error('refused: this looks like a secret/credential');
      it.text = clean.slice(0, 4000);
    }
    if (Array.isArray(opts.tags)) it.tags = opts.tags.map(String).slice(0, 12);
    it.updatedAt = Date.now();
    saveScope(scope, root, data);
    return it;
  }
  throw new Error('memory item not found: ' + id);
}
function forgetItem(id, root) {
  for (const scope of ['project', 'user']) {
    const data = loadScope(scope, root);
    const n = data.items.length;
    data.items = data.items.filter((x) => x.id !== id);
    if (data.items.length !== n) { saveScope(scope, root, data); return true; }
  }
  return false;
}
function terms(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9\s/_-]/g, ' ').split(/\s+/).filter((w) => w.length > 2);
}
function scoreItem(item, queryTerms) {
  const hay = (item.text + ' ' + (item.tags || []).join(' ')).toLowerCase();
  let score = 0;
  for (const t of queryTerms) if (hay.includes(t)) score += (t.length >= 6 ? 2 : 1);
  return score;
}
/* Retrieve relevant items within a character budget. Deterministic. */
function retrieve(root, query, opts = {}) {
  const budget = Math.max(200, opts.budgetChars || 4000);
  const qt = terms(query);
  const items = allItems(root)
    .map((it) => ({ it, score: qt.length ? scoreItem(it, qt) : 1 }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score || b.it.updatedAt - a.it.updatedAt);
  const out = [];
  let used = 0;
  for (const x of items) {
    const cost = x.it.text.length + 32;
    if (used + cost > budget) continue;
    used += cost;
    out.push({ ...x.it, score: x.score });
    if (out.length >= (opts.limit || 8)) break;
  }
  return out;
}

/* ---------------- instruction discovery ---------------- */
const INSTRUCTION_FILES = ['AGENTS.md', 'CLAUDE.md', 'GEMINI.md', '.commandcode/instructions.md', '.cursorrules'];
const seenCache = new Map();
function discoverInstructions(root, activeFileRel) {
  const found = [];
  const add = (rel) => {
    if (found.some((f) => f.rel === rel)) return;
    try {
      const abs = path.join(root, rel);
      const st = fs.statSync(abs);
      if (!st.isFile() || st.size > 64 * 1024) return;
      const text = fs.readFileSync(abs, 'utf8');
      found.push({ rel, abs, bytes: st.size, text: text.slice(0, 16384) });
    } catch (_) {}
  };
  for (const f of INSTRUCTION_FILES) add(f);
  // per-directory rules from root down to the active file's directory
  if (activeFileRel) {
    const parts = activeFileRel.split('/').slice(0, -1);
    let acc = '';
    for (const part of parts) {
      acc = acc ? acc + '/' + part : part;
      for (const f of ['AGENTS.md', 'CLAUDE.md', 'GEMINI.md']) add(acc + '/' + f);
    }
  }
  // user-level instructions
  try {
    const up = path.join(process.env.USERPROFILE || process.env.HOME || '', '.commandcode', 'AGENTS.md');
    const st = fs.statSync(up);
    if (st.isFile() && st.size <= 64 * 1024) found.unshift({ rel: '~/.commandcode/AGENTS.md', abs: up, bytes: st.size, text: fs.readFileSync(up, 'utf8').slice(0, 16384) });
  } catch (_) {}
  return found;
}

module.exports = {
  SECRET_RE, allItems, createItem, updateItem, forgetItem, retrieve,
  discoverInstructions, loadScope, saveScope, userMemoryPath, projectMemoryPath,
};
