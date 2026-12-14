/* Command Code Desktop — frontend. Zero dependencies, plain DOM.
 * Editor with transparent-textarea highlighting, live agent diffs, SSE run
 * streaming, approval broker UI, modes, palette, git panel, terminal.
 */
'use strict';
const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];
const esc = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
const debounce = (fn, ms) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };

const state = {
  root: null, tree: [], git: null,
  tabs: [], // {path, content, saved, dirty, before}
  activePath: null,
  mode: 'agent', engine: 'api',
  model: null, models: [],
  session: null, sessions: [],
  running: false, activeRunId: null,
  pendingApproval: null,
  expanded: {}, // tree paths expanded
  pendingEdits: {}, // path -> {before, after}
  lastUsage: null,
  termOpen: true,
};

const TOKEN_KEY = 'ccui.apiToken';
function getToken() { try { return localStorage.getItem(TOKEN_KEY) || ''; } catch { return ''; } }
function setToken(t) { try { if (t) localStorage.setItem(TOKEN_KEY, t); else localStorage.removeItem(TOKEN_KEY); } catch { /* ignore */ } }

async function api(path, opts = {}) {
  const token = getToken();
  const headers = { 'Content-Type': 'application/json', ...(token ? { 'X-CC-Token': token } : {}), ...(opts.headers || {}) };
  const res = await fetch(path, { ...opts, headers });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(res.status === 401 ? (j.error || 'HTTP 401') + ' — set the local API token via the 🔑 button' : (j.error || ('HTTP ' + res.status)));
  return j;
}
function toast(msg) {
  const t = $('#toast'); t.textContent = msg; t.classList.remove('hidden');
  clearTimeout(t._h); t._h = setTimeout(() => t.classList.add('hidden'), 3200);
}

/* ---------------- syntax highlight (regex, best-effort) ---------------- */
function highlight(code, lang) {
  let s = esc(code);
  const rules = [
    [/(\/\/[^\n]*|\/\*[\s\S]*?\*\/|#[^\n]*)/g, 'tok-com'],
    [/("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)/g, 'tok-str'],
    [/\b(const|let|var|function|return|if|else|for|while|class|import|from|export|await|async|new|try|catch|throw|switch|case|break|continue|typeof|instanceof|in|of|do|yield|static|get|set|extends|super|this|null|undefined|true|false|fn|pub|impl|struct|enum|match|def|print|lambda|pass|raise|with|as|from|public|private|protected|void|int|string|bool|float|double)\b/g, 'tok-kw'],
    [/\b(\d[\d_]*\.?\d*)\b/g, 'tok-num'],
    [/([A-Za-z_$][\w$]*)(?=\s*\()/g, 'tok-fn'],
  ];
  // tokenize sequentially to avoid nested spans
  const combined = new RegExp(rules.map(([re]) => '(' + re.source + ')').join('|'), 'g');
  const classes = rules.map(([, c]) => c);
  let out = '', last = 0, m;
  combined.lastIndex = 0;
  while ((m = combined.exec(s))) {
    out += s.slice(last, m.index);
    let cls = 'tok-fn';
    for (let i = 0; i < classes.length; i++) if (m[i + 1] != null) { cls = classes[i]; break; }
    out += '<span class="' + cls + '">' + m[0] + '</span>';
    last = m.index + m[0].length;
    if (m[0].length === 0) combined.lastIndex++;
  }
  out += s.slice(last);
  return out + '\n';
}

/* ---------------- tree ---------------- */
function fileIcon(name) {
  const ext = (name.split('.').pop() || '').toLowerCase();
  const map = { js: 'JS', ts: 'TS', tsx: 'TSX', jsx: 'JSX', json: '{}', md: 'MD', css: '#', html: 'HT', py: 'PY', rs: 'RS', go: 'GO', java: 'JV', rb: 'RB', sh: 'SH', yml: 'YL', yaml: 'YL', toml: 'TM', txt: 'TX', gitignore: 'GI' };
  return map[ext] || '·';
}
function renderTree(nodes, container, depth) {
  container.innerHTML = '';
  for (const n of nodes) {
    const row = document.createElement('div');
    row.className = 'row' + (n.path === state.activePath ? ' active' : '');
    row.dataset.path = n.path;
    const gitCode = state.git && state.git.repo ? (state.git.files.find((f) => f.path === n.path) || {}).code : null;
    const tab = state.tabs.find((t) => t.path === n.path);
    row.innerHTML = '<span class="chev">' + (n.dir ? (state.expanded[n.path] ? '▾' : '▸') : '') + '</span>' +
      '<span class="ico">' + (n.dir ? '📁' : esc(fileIcon(n.name))) + '</span>' +
      '<span>' + esc(n.name) + '</span>' +
      (tab && tab.dirty ? '<span class="dirty-dot">●</span>' : '') +
      (gitCode ? '<span class="gitcode">' + esc(gitCode.trim() || 'M') + '</span>' : '');
    row.onclick = () => {
      if (n.dir) { state.expanded[n.path] = !state.expanded[n.path]; renderTreeRoot(); }
      else openFile(n.path);
    };
    row.oncontextmenu = async (ev) => {
      ev.preventDefault();
      if (n.dir) {
        const choice = prompt('Folder "' + n.path + '" — type "file" for a new file inside, or "folder" for a new subfolder (Cancel to abort):', 'file');
        if (!choice) return;
        const c = choice.trim().toLowerCase();
        try {
          if (c === 'folder') {
            const name = prompt('New folder path (relative):', n.path + '/new-folder');
            if (!name) return;
            await api('/api/files/mkdir', { method: 'POST', body: JSON.stringify({ path: name.trim() }) });
            loadWorkspaceTreeOnly();
            toast('Created folder ' + name.trim());
          } else if (c === 'file') {
            const name = prompt('New file path (relative):', n.path + '/untitled.txt');
            if (!name) return;
            await api('/api/files/write', { method: 'POST', body: JSON.stringify({ path: name.trim(), content: '', createOnly: true }) });
            loadWorkspaceTreeOnly();
            openFile(name.trim());
          }
        } catch (e) { toast(e.message); }
        return;
      }
      const act = prompt('File "' + n.path + '" — type "rename" to move/rename, or "delete" to remove it (Cancel to abort):', 'rename');
      if (!act) return;
      const a = act.trim().toLowerCase();
      try {
        if (a === 'delete') {
          if (!confirm('Delete ' + n.path + '? This cannot be undone (git can restore tracked files).')) return;
          await api('/api/files/delete', { method: 'POST', body: JSON.stringify({ path: n.path }) });
          loadWorkspaceTreeOnly();
          toast('Deleted ' + n.path);
          return;
        }
        if (a !== 'rename') return;
        const to = prompt('Rename / move to (workspace-relative path):', n.path);
        if (!to || to.trim() === n.path) return;
        const dest = to.trim();
        await api('/api/files/move', { method: 'POST', body: JSON.stringify({ from: n.path, to: dest }) });
        const t = state.tabs.find((x) => x.path === n.path);
        if (t) { t.path = dest; if (state.activePath === n.path) state.activePath = dest; }
        loadWorkspaceTreeOnly();
        toast('Moved ' + n.path + ' → ' + dest);
      } catch (e) { toast(e.message); }
    };
    container.appendChild(row);
    if (n.dir && state.expanded[n.path]) {
      const kids = document.createElement('div');
      kids.className = 'kids';
      renderTree(n.children || [], kids, depth + 1);
      container.appendChild(kids);
    }
  }
}
function renderTreeRoot() {
  const host = $('#fileTree');
  renderTree(state.tree || [], host, 0);
  if (state.treeTruncated && host) {
    const note = document.createElement('div');
    note.className = 'git-empty';
    note.textContent = '⚠ Tree truncated (4000 entries / depth limit) — use Search for deeper files';
    host.prepend(note);
  }
}

/* ---------------- editor / tabs ---------------- */
const editor = $('#editor'), highlightEl = $('#highlight'), gutter = $('#gutter'), codeScroll = $('#codeScroll');
function activeTab() { return state.tabs.find((t) => t.path === state.activePath) || null; }
function syncEditor() {
  const tab = activeTab();
  const empty = !tab;
  $('#emptyEditor').style.display = empty ? 'flex' : 'none';
  editor.style.visibility = empty ? 'hidden' : 'visible';
  highlightEl.style.visibility = empty ? 'hidden' : 'visible';
  gutter.style.visibility = empty ? 'hidden' : 'visible';
  if (!tab) { editor.value = ''; highlightEl.innerHTML = ''; gutter.textContent = ''; editor.readOnly = false; return; }
  editor.readOnly = !!tab.readOnly;
  if (document.activeElement !== editor) editor.value = tab.content;
  renderHighlight();
  updateStatus();
}
function renderHighlight() {
  const tab = activeTab(); if (!tab) return;
  const pos = editor.selectionStart || 0;
  highlightEl.innerHTML = highlight(tab.content, '');
  const lines = tab.content.split('\n').length;
  let g = '';
  for (let i = 1; i <= lines; i++) g += i + '\n';
  gutter.textContent = g;
  syncScroll();
  editor.setSelectionRange(pos, pos);
}
function syncScroll() {
  highlightEl.style.transform = 'translate(' + (-codeScroll.scrollLeft) + 'px,' + (-codeScroll.scrollTop) + 'px)';
  gutter.style.transform = 'translateY(' + (-codeScroll.scrollTop) + 'px)';
  gutter.scrollTop = codeScroll.scrollTop;
}
codeScroll.addEventListener('scroll', syncScroll);
editor.addEventListener('input', () => { const t = activeTab(); if (!t) return; t.content = editor.value; t.dirty = t.content !== t.saved; renderTabs(); renderHighlight(); updateStatus(); });
editor.addEventListener('keyup', updatePos);
editor.addEventListener('click', updatePos);
editor.addEventListener('keydown', (e) => {
  if (e.key === 'Tab') {
    e.preventDefault();
    const { selectionStart: s, selectionEnd: en } = editor;
    editor.setRangeText('  ', s, en, 'end');
    editor.dispatchEvent(new Event('input'));
  }
});
function updatePos() {
  const t = editor.value.slice(0, editor.selectionStart || 0);
  const lines = t.split('\n');
  $('#sbPos').textContent = 'Ln ' + lines.length + ', Col ' + (lines[lines.length - 1].length + 1);
}
function updateStatus() {
  const t = activeTab();
  $('#sbFile').textContent = t ? t.path + (t.dirty ? ' ●' : '') : '—';
  $('#sbMode').textContent = modeLabel(state.mode);
  $('#sbEngine').textContent = state.engine === 'cli' ? 'CLI (cmdc -p)' : 'API (Provider)';
  $('#sbBranch').textContent = state.git && state.git.repo ? '⎇ ' + state.git.branch : '';
  $('#sbGit').textContent = state.git && state.git.repo ? state.git.files.length + ' changed' : (state.git && state.git.unavailable ? 'git unavailable' : (state.git ? 'not a git repo' : ''));
  if (state.lastUsage) $('#sbUsage').textContent = (state.lastUsage.total_tokens || 0) + ' tok';
}

async function openFile(path) {
  const existing = state.tabs.find((t) => t.path === path);
  if (existing) { state.activePath = path; renderTabs(); syncEditor(); renderTreeRoot(); return; }
  try {
    const f = await api('/api/files?path=' + encodeURIComponent(path));
    if (f.binary) { toast('Binary file — not editable'); return; }
    state.tabs.push({ path: f.path, content: f.content, saved: f.content, dirty: false, savedHash: await hashContent(f.content) });
    state.activePath = f.path;
    renderTabs(); syncEditor(); renderTreeRoot(); hideDiff();
    localStorage.setItem('ccui.lastFile', f.path);
  } catch (e) {
    if (/too large/i.test(e.message || '')) {
      // Oversized: view-only window via streaming range reads (editing cap stays)
      try {
        const r = await api('/api/files/range?path=' + encodeURIComponent(path) + '&start=1&end=2000');
        if (r.binary) { toast('Binary file — not editable'); return; }
        const content = r.content || '';
        state.tabs.push({ path, content, saved: content, dirty: false, readOnly: true, totalLines: r.totalLines });
        state.activePath = path;
        renderTabs(); syncEditor(); renderTreeRoot(); hideDiff();
        toast('Large file — opened read-only (first 2000 lines)' + (r.totalLines ? ' of ' + r.totalLines : ''));
        return;
      } catch (_) { /* fall through to plain error */ }
    }
    toast('Cannot open: ' + e.message);
  }
}
function renderTabs() {
  const wrap = $('#tabs'); wrap.innerHTML = '';
  for (const t of state.tabs) {
    const el = document.createElement('div');
    el.className = 'tab' + (t.path === state.activePath ? ' active' : '');
    el.innerHTML = '<span>' + esc(t.path.split('/').pop()) + '</span>' + (t.dirty ? '<span class="dot">●</span>' : '') + '<span class="x" title="Close">✕</span>';
    el.onclick = (e) => {
      if (e.target.classList.contains('x')) {
        if (t.dirty && !confirm('Discard unsaved changes to ' + t.path + '?')) return;
        state.tabs = state.tabs.filter((x) => x.path !== t.path);
        if (state.activePath === t.path) state.activePath = state.tabs[0] ? state.tabs[0].path : null;
      } else state.activePath = t.path;
      renderTabs(); syncEditor(); renderTreeRoot();
      if (!activeTab()) hideDiff();
    };
    wrap.appendChild(el);
  }
}
/* sha256-16 of a string (matches the server's baseHash language). */
async function hashContent(s) {
  try {
    const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(s == null ? '' : s)));
    return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, 16);
  } catch (_) { return undefined; }
}
async function saveActive() {
  const t = activeTab(); if (!t || !t.dirty) return;
  try {
    const baseHash = t.savedHash || (await hashContent(t.saved));
    const r = await api('/api/files/write', { method: 'POST', body: JSON.stringify({ path: t.path, content: t.content, ...(baseHash ? { baseHash } : {}) }) });
    t.saved = t.content; t.dirty = false; t.savedHash = await hashContent(t.content);
    if (r.git) state.git = r.git;
    renderTabs(); renderGit(); updateStatus(); renderTreeRoot();
  } catch (e) {
    if (String(e.message).includes('conflict')) toast('⚠ ' + t.path + ' changed on disk — reload the file before saving (your edits are still in the editor)');
    else toast('Save failed: ' + e.message);
  }
}

/* ---------------- diff view ---------------- */
let diffState = null; // {path, before, after}
function showDiff(path, before, after, hunks) {
  diffState = { path, before, after };
  const counts = { add: 0, del: 0 };
  for (const h of hunks) for (const l of h.lines) { if (l.t === '+') counts.add++; else if (l.t === '-') counts.del++; }
  $('#diffBannerText').innerHTML = '<strong>' + esc(path) + '</strong> edited by agent &nbsp;<span class="plus" style="color:var(--acc)">+' + counts.add + '</span> <span style="color:var(--err)">−' + counts.del + '</span>';
  $('#diffBanner').classList.remove('hidden');
  const view = $('#diffView');
  let html = '<div class="diff-hunk"><div class="diff-file-head">' + esc(path) + '</div>';
  for (const h of hunks) {
    html += '<div class="diff-hunk"><div class="diff-hunk-head">@@ −' + h.oldStart + ' +' + h.newStart + ' @@</div>';
    for (const l of h.lines) {
      const cls = l.t === '+' ? 'add' : l.t === '-' ? 'del' : 'ctx';
      html += '<div class="dl ' + cls + '"><span class="ln">' + (l.oldLn || '') + '</span><span class="ln">' + (l.newLn || '') + '</span><span class="sign">' + (l.t === ' ' ? ' ' : l.t) + '</span><span>' + esc(l.text) + '</span></div>';
    }
    html += '</div>';
  }
  html += '</div>';
  view.innerHTML = html;
  view.classList.remove('hidden');
  $('#editorBody').style.display = 'none';
  $('#diffView').scrollTop = 0;
}
function hideDiff() {
  diffState = null;
  $('#diffBanner').classList.add('hidden');
  $('#diffView').classList.add('hidden');
  $('#editorBody').style.display = '';
}
$('#diffClose').onclick = hideDiff;
$('#diffAccept').onclick = async () => {
  if (!diffState) return;
  const p = diffState.path;
  delete state.pendingEdits[p];
  hideDiff();
  const t = state.tabs.find((x) => x.path === p);
  if (t) { t.saved = t.content; t.dirty = false; renderTabs(); }
  toast('Accepted edits to ' + p);
  loadGit();
};
$('#diffRevert').onclick = async () => {
  if (!diffState) return;
  const { path, before } = diffState;
  try {
    await api('/api/files/write', { method: 'POST', body: JSON.stringify({ path, content: before }) });
    delete state.pendingEdits[path];
    const t = state.tabs.find((x) => x.path === path);
    if (t) { t.content = before; t.saved = before; t.dirty = false; }
    renderTabs(); syncEditor(); hideDiff(); loadGit();
    toast('Reverted ' + path);
  } catch (e) { toast('Revert failed: ' + e.message); }
};

/* ---------------- modes / engine / model ---------------- */
const MODE_LABELS = { plan: 'Plan', agent: 'Agent', yolo: 'YOLO', swarm: 'Swarm', orchestrator: 'Orchestrator' };
function modeLabel(m) { return MODE_LABELS[m] || m; }
function setMode(m) {
  state.mode = m;
  $$('#modeSwitch button').forEach((b) => b.classList.toggle('on', b.dataset.mode === m));
  const hints = {
    plan: 'Plan is read-only — the agent only reads & proposes',
    agent: 'Agent asks before every edit / shell command',
    yolo: 'YOLO auto-approves everything (API loop) / --yolo (CLI)',
    swarm: 'Swarm splits the goal into parallel workers (git worktrees)',
    orchestrator: 'Orchestrator runs staged pipeline + reviewer',
  };
  $('#composerHint').textContent = hints[m] || '';
  updateStatus(); updateCtxChips();
}
$('#modeSwitch').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-mode]'); if (!b) return;
  setMode(b.dataset.mode);
});
function setEngine(e) {
  state.engine = e;
  $('#engineLabel').textContent = e.toUpperCase();
  updateStatus();
}
$('#engineToggle').onclick = () => setEngine(state.engine === 'api' ? 'cli' : 'api');
async function loadModels() {
  try {
    const r = await api('/api/models');
    state.models = r.models;
    const sel = $('#modelSelect');
    sel.innerHTML = '';
    for (const m of r.models) {
      const o = document.createElement('option');
      o.value = m.id; o.textContent = m.id + (m.sources ? ' · ' + m.sources.join('+') : '');
      sel.appendChild(o);
    }
    state.model = r.defaultModel && r.models.find((m) => m.id === r.defaultModel) ? r.defaultModel : (r.models[0] && r.models[0].id);
    if (state.model) sel.value = state.model;
    const down = [];
    if (r.sources && r.sources.cli && !r.sources.cli.ok) down.push('CLI models unavailable' + (r.sources.cli.error ? ' (' + r.sources.cli.error + ')' : ''));
    if (r.sources && r.sources.api && !r.sources.api.ok) down.push('API models unavailable' + (r.sources.api.error ? ' (' + r.sources.api.error + ')' : ''));
    if (r.stale) down.push('cached catalog (refresh failed)');
    if (down.length) { sel.title = 'Model — ⚠ ' + down.join(' · '); toast('⚠ ' + down.join(' · ')); }
    else sel.title = 'Model';
  } catch (e) { toast('Models: ' + e.message); }
}
$('#modelSelect').onchange = (e) => { state.model = e.target.value; };

/* ---------------- context chips ---------------- */
function updateCtxChips() {
  const wrap = $('#ctxChips'); wrap.innerHTML = '';
  const t = activeTab();
  if (t) {
    const sel = editor.value.slice(editor.selectionStart || 0, editor.selectionEnd || 0);
    const chip = document.createElement('span');
    chip.className = 'chip';
    chip.innerHTML = '📄 ' + esc(t.path) + (sel ? ' · ' + sel.split('\n').length + ' lines selected' : '') + ' <button title="Detach">✕</button>';
    chip.querySelector('button').onclick = () => { state.tabs = state.tabs.filter((x) => x.path !== t.path); if (state.activePath === t.path) state.activePath = null; renderTabs(); syncEditor(); };
    wrap.appendChild(chip);
  }
  const sm = document.createElement('span');
  sm.className = 'chip';
  sm.textContent = modeLabel(state.mode) + ' · ' + state.engine.toUpperCase();
  wrap.appendChild(sm);
}
setInterval(updateCtxChips, 2500);

/* ---------------- thread rendering ---------------- */
const thread = $('#thread');
function addUserMsg(text, meta = {}) {
  const el = document.createElement('div');
  el.className = 'msg user';
  el.innerHTML = '<div class="mhead"><span>YOU</span><span class="dim">' + esc(meta.mode || '') + '</span></div><div class="mbody">' + esc(text) + '</div>';
  thread.appendChild(el); scrollThread();
  return el;
}
function addAssistantMsg(initial = '') {
  const el = document.createElement('div');
  el.className = 'msg assistant';
  el.innerHTML = '<div class="mhead"><span>COMMAND CODE</span><span class="spinner run-spin"></span></div><div class="mbody">' + esc(initial) + '</div>';
  thread.appendChild(el); scrollThread();
  return el;
}
function appendToken(el, text) {
  const body = el.querySelector('.mbody');
  body.textContent += text;
  scrollThread();
}
function finalizeAssistant(el, text) {
  const spin = el.querySelector('.run-spin'); if (spin) spin.remove();
  if (text != null) el.querySelector('.mbody').textContent = text;
  scrollThread();
}
function addToolCard(summary, id) {
  const el = document.createElement('div');
  el.className = 'tool-card'; el.dataset.toolId = id || ('t' + Math.random().toString(36).slice(2));
  el.innerHTML = '<div class="tsum"><span>' + esc(summary) + '</span><span class="tstat run">running…</span></div><div class="tres hidden"></div>';
  thread.appendChild(el); scrollThread();
  return el;
}
function finishToolCard(el, resultText, ok = true) {
  if (!el) return;
  const st = el.querySelector('.tstat');
  st.textContent = ok ? 'done' : 'failed'; st.className = 'tstat ' + (ok ? 'ok' : 'err');
  const res = el.querySelector('.tres');
  if (resultText) { res.textContent = resultText; res.classList.remove('hidden'); }
  scrollThread();
}
function addEditCard(evt) {
  const el = document.createElement('div');
  el.className = 'edit-card';
  let mini = '';
  for (const h of (evt.hunks || []).slice(0, 3)) {
    for (const l of h.lines.slice(0, 40)) {
      const cls = l.t === '+' ? 'add' : l.t === '-' ? 'del' : 'ctx';
      mini += '<div class="dl ' + cls + '"><span class="sign">' + (l.t === ' ' ? ' ' : l.t) + '</span><span>' + esc(l.text) + '</span></div>';
    }
  }
  el.innerHTML = '<div class="eh"><span>✎</span><span class="path">' + esc(evt.path) + '</span><span class="plus">+' + (evt.add || 0) + '</span><span class="minus">−' + (evt.del || 0) + '</span><span class="spacer"></span><button class="mini-btn view-diff">View diff</button></div>' +
    (mini ? '<div class="mini-diff">' + mini + '</div>' : '');
  el.querySelector('.view-diff').onclick = () => showDiff(evt.path, evt.before, evt.after, evt.hunks);
  thread.appendChild(el); scrollThread();
  return el;
}
function addSysNote(text, cls = '') {
  const el = document.createElement('div');
  el.className = 'sys-note ' + cls;
  el.textContent = text;
  thread.appendChild(el); scrollThread();
  return el;
}
function addPlanCard(text) {
  const el = document.createElement('div');
  el.className = 'plan-card';
  el.innerHTML = '<div class="mhead" style="font-size:10.5px;letter-spacing:.08em;color:var(--tx2);font-weight:700;margin-bottom:4px">PLAN</div><div class="mbody" style="white-space:pre-wrap">' + esc(text) + '</div>';
  thread.appendChild(el); scrollThread();
  return el;
}
function scrollThread() { thread.scrollTop = thread.scrollHeight; }

/* ---------------- SSE run handling ---------------- */
let currentAssistantEl = null;
let toolCards = {}; // toolCallId -> el
let eventSource = null;
let lastSeq = 0; // highest broadcast seq applied (replay dedupe, mirrors React bus)
let eventReconnectTimer = null;
function connectEvents() {
  if (eventSource) return;
  const token = getToken();
  const es = new EventSource('/api/events' + (token ? '?token=' + encodeURIComponent(token) : ''));
  eventSource = es;
  es.onmessage = (ev) => {
    let data;
    try { data = JSON.parse(ev.data); } catch (_) { return; }
    if (typeof data.seq === 'number') {
      if (data.seq <= lastSeq) return; // replay duplicate — already applied
      lastSeq = data.seq;
    }
    if (data.type !== 'agent-event') {
      if (data.type === 'workspace-changed') { toast('Workspace: ' + data.root); loadWorkspace(); }
      if (data.type === 'file-changed') {
        if (data.path) revalidateTabs(data.path);
        loadGit();
        if (typeof loadWorkspaceTreeOnly === 'function') loadWorkspaceTreeOnly();
      }
      return;
    }
    const e = data;
    const runIdMatch = state.activeRunId && e.runId === state.activeRunId;
    switch (e.type) {
      case 'run-start':
        currentAssistantEl = addAssistantMsg('');
        toolCards = {};
        if (e.permissionNote) addSysNote('⚠ ' + e.permissionNote, 'err');
        if (e.requestedMode && e.requestedMode !== e.mode) addSysNote('Mode "' + e.requestedMode + '" is not available here — running as "' + e.mode + '" instead.', 'err');
        break;
      case 'token':
        if (runIdMatch || !state.activeRunId) {
          if (!currentAssistantEl) currentAssistantEl = addAssistantMsg('');
          appendToken(currentAssistantEl, e.text);
        }
        break;
      case 'tool-start': {
        const card = addToolCard(e.summary || e.name, e.id);
        toolCards[e.id] = card;
        break;
      }
      case 'tool-end': {
        const card = toolCards[e.id];
        finishToolCard(card, e.resultPreview || '', !e.denied);
        if (e.denied && card) card.querySelector('.tstat').textContent = 'denied';
        break;
      }
      case 'edit': {
        state.pendingEdits[e.path] = { before: e.before, after: e.after };
        const tab = state.tabs.find((t) => t.path === e.path);
        if (tab) { tab.content = e.after; tab.saved = e.after; tab.dirty = false; tab.savedHash = undefined; renderTabs(); }
        else if (e.path) {
          // open the edited file so the user sees it immediately
          state.tabs.push({ path: e.path, content: e.after, saved: e.after, dirty: false });
          state.activePath = e.path; renderTabs();
        }
        if (state.activePath === e.path) syncEditor();
        addEditCard(e);
        showDiff(e.path, e.before, e.after, e.hunks);
        loadGit();
        loadStagesPanel();
        break;
      }
      case 'approval-request':
        showApproval(e);
        break;
      case 'approval-risk': {
        // Advisory only (never decides): annotate the visible approval bar.
        const t = $('#approvalText');
        if (t && state.pendingApproval === e.id && e.risk) {
          t.innerHTML += '<div class="risk-line">⚠ advisory risk: <b>' + Math.round((e.risk.risk || 0) * 100) + '%</b>' + (e.risk.recommended ? ' · suggested: ' + esc(String(e.risk.recommended)) : '') + '</div>';
        }
        break;
      }
      case 'edit-proposed':
        addSysNote('✎ staged edit proposed: ' + e.path + ' (+' + (e.add || 0) + ' −' + (e.del || 0) + ') — decide in the approval bar or PENDING EDITS panel');
        loadStagesPanel();
        break;
      case 'checkpoint-created':
        loadCheckpointsPanel();
        break;
      case 'edit-rejected':
        addSysNote('✗ rejected staged edit: ' + e.path);
        loadStagesPanel();
        break;
      case 'run-summary': {
        if (runIdMatch || !state.activeRunId) {
          const v = e.verify;
          if (v && v.allOk === false) {
            const bad = (v.checks || []).filter((c) => !c.ok).map((c) => c.path + ' (' + (c.problem || 'check failed') + ')');
            addSysNote('⚠ verify: ' + bad.join(', '), 'err');
          }
          if (v && v.pendingStages) addSysNote('⏳ ' + v.pendingStages + ' staged edit(s) pending review');
          if (e.turnLimitReached) addSysNote('⚠ Turn limit reached (' + (e.turns || '') + ') — run stopped mid-work; applied edits stand, follow-up may be needed.', 'err');
        }
        break;
      }
      case 'test-result':
        addSysNote((Number(e.code) === 0 ? '✓ tests passed' : '✗ tests failed (exit ' + e.code + ')') + ' — ' + (e.command || 'npm test'), Number(e.code) === 0 ? 'ok' : 'err');
        break;
      case 'approval-resolved':
        if (e.decision === 'timeout') addSysNote('⏰ Approval timed out — nothing was applied or run.', 'err');
        if (state.pendingApproval === e.id) hideApproval();
        break;
      case 'turn-start':
        if (runIdMatch || !state.activeRunId) addSysNote('— turn ' + e.turn + ' —');
        break;
      case 'run-done': {
        const mineDone = runIdMatch || !state.activeRunId;
        if (mineDone && e.usage) state.lastUsage = e.usage;
        if (mineDone && currentAssistantEl) {
          const spin = currentAssistantEl.querySelector('.run-spin');
          if (spin) spin.remove();
        }
        if (mineDone && e.mode === 'plan' && currentAssistantEl) {
          const body = currentAssistantEl.querySelector('.mbody');
          if (body && body.textContent.trim()) {
            const plan = addPlanCard(body.textContent);
            // keep assistant bubble too (streamed), plan card duplicates for visibility
          }
        }
        if (mineDone) setRunning(false);
        updateStatus();
        loadGit();
        break;
      }
      case 'run-error':
        if (runIdMatch || !state.activeRunId) {
          addSysNote('⚠ ' + e.error, 'err');
          if (currentAssistantEl) { const s = currentAssistantEl.querySelector('.run-spin'); if (s) s.remove(); }
          setRunning(false);
        }
        break;
      case 'run-aborted':
        if (runIdMatch || !state.activeRunId) { addSysNote('Run stopped.', 'err'); setRunning(false); }
        break;
      case 'cli-event': {
        const ev = e.event || {};
        if (ev.type === 'tool_running') addSysNote('⚙ ' + (ev.description || ev.toolName || 'tool'), '');
        if (ev.type === 'text_delta' && ev.text) { if (!currentAssistantEl) currentAssistantEl = addAssistantMsg(''); appendToken(currentAssistantEl, ev.text); }
        break;
      }
      case 'cli-text':
        if (!currentAssistantEl) currentAssistantEl = addAssistantMsg('');
        appendToken(currentAssistantEl, '\n' + e.text);
        break;
      case 'cli-result':
        if (e.finalText && currentAssistantEl) finalizeAssistant(currentAssistantEl, e.finalText);
        if (e.subtype === 'error') addSysNote('CLI error: ' + (e.error || ''), 'err');
        break;
      case 'swarm-worktree-error':
        addSysNote('⚠ worker ' + e.index + ' worktree failed: ' + (e.error || ''), 'err');
        break;
      case 'orch-worktree-error':
        addSysNote('⚠ orchestrator worktree failed: ' + (e.error || ''), 'err');
        break;
      case 'swarm-plan-start':
        addSysNote('🐝 Planning swarm tasks…');
        break;
      case 'orch-plan-start':
        addSysNote('🧭 Planning orchestrator stages…');
        break;
      case 'swarm-start':
        addSysNote('🐝 Swarm starting: ' + (e.count || '') + ' workers' + (e.git ? ' (git worktrees)' : ' (shared checkout — not a git repo)') + (e.permissionNote ? ' — ⚠ ' + e.permissionNote : ''), e.permissionNote ? 'err' : undefined);
        break;
      case 'swarm-plan':
        addSysNote('Swarm plan: ' + (e.tasks || []).map((t) => t.title).join(' · '));
        break;
      case 'swarm-task-start': {
        const note = addSysNote('🐝 worker ' + e.index + ' — ' + e.title + (e.worktree ? ' [' + e.worktree.branch + ']' : ''));
        const cancelBtn = document.createElement('button');
        cancelBtn.className = 'mini-btn danger';
        cancelBtn.textContent = 'cancel worker';
        cancelBtn.style.marginLeft = '8px';
        cancelBtn.onclick = async () => {
          try {
            await api('/api/runs/cancel-worker', { method: 'POST', body: JSON.stringify({ runId: e.runId, index: e.index }) });
            cancelBtn.disabled = true; cancelBtn.textContent = 'cancelling…';
          } catch (err) { toast(err.message); }
        };
        note.appendChild(cancelBtn);
        break;
      }
      case 'swarm-task-done':
        addSysNote((e.ok ? '✓' : '✗') + ' worker ' + e.index + ' ' + e.title + (e.worktree ? ' → branch ' + e.worktree.branch : ''), e.ok ? 'ok' : 'err');
        if (e.text) addSysNote(e.text.slice(0, 400));
        loadGit();
        break;
      case 'swarm-summary':
        addPlanCard(e.text || '');
        break;
      case 'swarm-review': {
        const rev = e.review || {};
        const lines = ['🐝 Swarm merge review — review each branch before merging:'];
        for (const w of (rev.workers || [])) lines.push('• ' + w.title + ' ' + (w.branch || '(shared checkout)') + ' ' + (w.unavailable ? '(git unavailable here)' : w.changedFiles ? '(' + w.changedFiles.length + ' changed)' : '(no worktree)') + (w.mergeCommand ? '\n  `' + w.mergeCommand + '`' : ''));
        for (const c of (rev.conflicts || [])) lines.push('⚠ Conflict risk: ' + c.path + ' touched by workers ' + c.workers.join(', '));
        if (rev.note) lines.push(rev.note);
        addPlanCard(lines.join('\n'));
        break;
      }
      case 'memory-suggestion':
        addSysNote('🧠 memory suggested: ' + String(e.text || '').slice(0, 200));
        break;
      case 'orch-plan':
        addSysNote('Orchestrator stages: ' + (e.stages || []).map((s) => s.title).join(' → ') + (e.permissionNote ? ' — ' + e.permissionNote : ''));
        break;
      case 'orch-stage-start':
        addSysNote('▶ stage ' + e.index + ': ' + e.title);
        break;
      case 'orch-stage-done':
        addSysNote((e.ok ? '✓' : '✗') + ' stage ' + e.index + ' ' + e.title, e.ok ? 'ok' : 'err');
        loadGit();
        break;
      case 'orch-summary':
        addPlanCard(e.text || '');
        break;
      default:
        break;
    }
  };
  es.onopen = () => {
    if (typeof loadStatus === 'function') loadStatus();
    // (Re)connect resync — mirrors the React bus: frames lost to replay-ring
    // rotation or emitted while closed are recovered from REST snapshots.
    void (async () => {
      try {
        const r = await api('/api/approvals/list');
        const pending = (r.approvals || [])[0];
        if (pending && !state.pendingApproval) showApproval(pending);
        else if (!pending && state.pendingApproval) hideApproval();
      } catch (_) {}
      if (typeof loadStagesPanel === 'function') loadStagesPanel();
      if (typeof loadCheckpointsPanel === 'function') loadCheckpointsPanel();
      if (typeof loadMemoryPanel === 'function') loadMemoryPanel();
      if (typeof loadSessions === 'function') loadSessions();
      if (typeof loadGit === 'function') loadGit();
    })();
  };
  es.onerror = () => {
    // CONNECTING = browser auto-retrying (transient). CLOSED = permanent
    // (e.g. 401 after token rotation): tear down and reconnect with the
    // CURRENT token after a pause — the old URL is never retried.
    if (es.readyState === EventSource.CLOSED && eventSource === es) {
      eventSource = null;
      try { es.close(); } catch (_) {}
      if (!eventReconnectTimer) {
        eventReconnectTimer = setTimeout(() => { eventReconnectTimer = null; connectEvents(); }, 1500);
      }
    }
  };
}

/* approvals */
function showApproval(e) {
  state.pendingApproval = e.id;
  const bar = $('#approvalBar');
  bar.classList.remove('hidden');
  let detail = '';
  if (e.kind === 'edit') {
    detail = 'Edit file: ' + e.path + '\n' + String(e.after || '').slice(0, 600);
    // preview diff if hunks not provided — show first differing lines
    const a = String(e.before || '').split('\n'), b = String(e.after || '').split('\n');
    const diffLines = [];
    const max = Math.max(a.length, b.length);
    for (let i = 0; i < max && diffLines.length < 14; i++) {
      if (a[i] !== b[i]) { if (a[i] != null) diffLines.push('- ' + a[i]); if (b[i] != null) diffLines.push('+ ' + b[i]); }
    }
    detail = 'Edit file: ' + e.path + (diffLines.length ? '\n' + diffLines.join('\n') : '');
    showDiff(e.path, e.before, e.after, [{ oldStart: 1, newStart: 1, lines: diffPreviewLines(e.before, e.after) }]);
  } else if (e.kind === 'bash') {
    detail = 'Run shell command:\n' + e.command;
  }
  $('#approvalText').innerHTML = '<strong>Approval needed</strong> <span class="dim">(' + esc(state.mode) + ' mode)</span><div class="mono">' + esc(detail) + '</div>' + (typeof e.deadline === 'number' ? '<div class="countdown-line" id="approvalCountdown"></div>' : '');
  startApprovalCountdown(typeof e.deadline === 'number' ? e.deadline : null);
}
let approvalCountdownTimer = null;
function startApprovalCountdown(deadline) {
  if (approvalCountdownTimer) { clearInterval(approvalCountdownTimer); approvalCountdownTimer = null; }
  if (!deadline) return;
  const render = () => {
    const el = $('#approvalCountdown');
    if (!el) return;
    const sec = Math.max(0, Math.floor((deadline - Date.now()) / 1000));
    const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
    el.textContent = '⏱ expires in ' + (h ? h + ':' + String(m).padStart(2, '0') + ':' + String(s).padStart(2, '0') : String(m).padStart(2, '0') + ':' + String(s).padStart(2, '0')) + (sec <= 30 ? ' — decide soon or it times out' : '');
    el.classList.toggle('urgent', sec <= 30);
  };
  render();
  approvalCountdownTimer = setInterval(render, 1000);
}
function diffPreviewLines(before, after) {
  const a = String(before || '').split('\n'), b = String(after || '').split('\n');
  const out = [];
  const max = Math.max(a.length, b.length);
  for (let i = 0; i < max; i++) {
    if (a[i] === b[i]) out.push({ t: ' ', text: a[i] || '', oldLn: i + 1, newLn: i + 1 });
    else { if (a[i] != null) out.push({ t: '-', text: a[i], oldLn: i + 1 }); if (b[i] != null) out.push({ t: '+', text: b[i], newLn: i + 1 }); }
  }
  return out;
}
function hideApproval() {
  if (approvalCountdownTimer) { clearInterval(approvalCountdownTimer); approvalCountdownTimer = null; }
  $('#approvalBar').classList.add('hidden');
  state.pendingApproval = null;
}
async function resolveApproval(approved) {
  if (!state.pendingApproval) return;
  const id = state.pendingApproval;
  hideApproval();
  try { await api('/api/approvals', { method: 'POST', body: JSON.stringify({ id, approved }) }); } catch (e) { toast(e.message); }
}
$('#approveYes').onclick = () => resolveApproval(true);
$('#approveNo').onclick = () => resolveApproval(false);

function setRunning(on) {
  state.running = on;
  $('#btnSend').classList.toggle('hidden', on);
  $('#btnStop').classList.toggle('hidden', !on);
  $('#prompt').disabled = false;
}

/* ---------------- send run ---------------- */
async function ensureSession() {
  if (state.session) return state.session;
  const r = await api('/api/sessions', { method: 'POST', body: JSON.stringify({ title: 'Session ' + new Date().toLocaleTimeString(), mode: state.mode, model: state.model }) });
  state.session = r.session;
  loadSessions();
  return r.session;
}
async function sendPrompt(textOverride) {
  const prompt = (textOverride != null ? textOverride : $('#prompt').value).trim();
  if (!prompt) return;
  if (state.running) { toast('A run is already in progress'); return; }
  $('#prompt').value = '';
  const sess = await ensureSession().catch((e) => { toast('Session: ' + e.message); return null; });
  setRunning(true);
  const mode = state.mode, engine = state.engine;
  addUserMsg(prompt, { mode: modeLabel(mode) + (engine === 'cli' ? ' · CLI' : '') });
  const tab = activeTab();
  const snapshot = tab ? { filePath: tab.path, content: tab.content, selection: editor.value.slice(editor.selectionStart || 0, editor.selectionEnd || 0) || undefined } : null;
  try {
    const r = await api('/api/runs', {
      method: 'POST',
      body: JSON.stringify({
        engine, mode, prompt, model: state.model,
        sessionId: sess ? sess.id : undefined,
        snapshot,
        maxTurns: mode === 'plan' ? 12 : 25,
      }),
    });
    state.activeRunId = r.runId;
    addSysNote('▶ run ' + r.runId + ' · ' + engine + ' · ' + modeLabel(mode) + (state.model ? ' · ' + state.model : ''));
  } catch (e) {
    setRunning(false);
    addSysNote('⚠ ' + e.message, 'err');
  }
}
$('#btnSend').onclick = () => sendPrompt();
$('#prompt').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendPrompt(); }
});
$('#btnStop').onclick = async () => {
  if (!state.activeRunId) return;
  try { await api('/api/runs/cancel', { method: 'POST', body: JSON.stringify({ runId: state.activeRunId }) }); } catch (_) {}
  addSysNote('Stopping…', 'err');
};
$('#btnClear').onclick = () => { thread.innerHTML = ''; };

/* ---------------- sessions UI ---------------- */
async function loadSessions() {
  try {
    const r = await api('/api/sessions');
    state.sessions = r.sessions;
    const wrap = $('#sessionList'); wrap.innerHTML = '';
    if (!r.sessions.length) { wrap.innerHTML = '<div class="git-empty">No sessions yet.</div>'; return; }
    for (const s of r.sessions) {
      const el = document.createElement('div');
      el.className = 'session-item' + (state.session && state.session.id === s.id ? ' active' : '');
      el.innerHTML = '<div class="st">' + esc(s.title) + (s.parentId ? ' <span class="fork-badge">⑃ fork</span>' : '') + (s.worktree ? ' <span class="fork-badge">🌿 ' + esc(s.worktree.branch || '') + '</span>' : '') + '</div>' +
        '<div class="sm">' + esc(modeLabel(s.mode)) + ' · ' + (s.msgCount || 0) + ' msgs · ' + new Date(s.updatedAt).toLocaleString() + '</div>';
      el.title = 'Double-click to rename';
      el.ondblclick = async (ev) => {
        ev.stopPropagation();
        const t = prompt('Session title:', s.title);
        if (!t || !t.trim() || t.trim() === s.title) return;
        try { await api('/api/sessions/' + encodeURIComponent(s.id) + '/rename', { method: 'POST', body: JSON.stringify({ title: t.trim() }) }); loadSessions(); }
        catch (e) { toast(e.message); }
      };
      const pin = document.createElement('button');
      pin.textContent = s.pinned ? '📌' : '📍';
      pin.title = s.pinned ? 'Unpin' : 'Pin';
      pin.style.cssText = 'float:right;background:none;border:0;color:var(--tx3)';
      pin.onclick = async (ev) => {
        ev.stopPropagation();
        try { await api('/api/sessions/' + encodeURIComponent(s.id) + '/pin', { method: 'POST', body: JSON.stringify({ pinned: !s.pinned }) }); loadSessions(); }
        catch (e) { toast(e.message); }
      };
      el.appendChild(pin);
      el.onclick = async () => {
        try {
          const r2 = await api('/api/sessions/' + encodeURIComponent(s.id));
          state.session = r2.session;
          if (r2.session.mode) setMode(r2.session.mode);
          if (r2.session.model) { state.model = r2.session.model; const sel = $('#modelSelect'); if (sel) sel.value = r2.session.model; }
          renderSessionThread(r2.session);
          loadSessions();
          toast('Opened session: ' + r2.session.title);
        } catch (e) { toast(e.message); }
      };
      const del = document.createElement('button');
      del.textContent = '✕'; del.title = 'Delete session';
      del.style.cssText = 'float:right;background:none;border:0;color:var(--tx3)';
      del.onclick = async (ev) => {
        ev.stopPropagation();
        if (!confirm('Delete this session?')) return;
        await api('/api/sessions/' + encodeURIComponent(s.id), { method: 'DELETE' }).catch(() => {});
        if (state.session && state.session.id === s.id) state.session = null;
        loadSessions();
      };
      el.appendChild(del);
      wrap.appendChild(el);
    }
  } catch (e) { /* server down */ }
}
$('#btnNewSession').onclick = async () => {
  try {
    const r = await api('/api/sessions', { method: 'POST', body: JSON.stringify({ title: 'Session ' + new Date().toLocaleTimeString(), mode: state.mode, model: state.model }) });
    state.session = r.session;
    thread.innerHTML = '';
    loadSessions();
    $('#prompt').focus();
  } catch (e) { toast(e.message); }
};
$('#btnFork').onclick = async () => {
  if (!state.session) { toast('No active session to fork'); return; }
  const useWt = confirm('Fork with a new git worktree (isolated branch)?\nOK = worktree fork · Cancel = history-only fork');
  try {
    const r = await api('/api/sessions/' + encodeURIComponent(state.session.id) + '/fork', {
      method: 'POST',
      body: JSON.stringify({ worktree: useWt, title: state.session.title + ' (fork)' }),
    });
    state.session = r.session;
    renderSessionThread(r.session);
    loadSessions();
    toast(useWt && r.session.worktree ? 'Forked into worktree ' + r.session.worktree.path : 'Forked session (history copied)');
    if (r.session.worktree) { state.root = r.session.worktree.path; loadWorkspace(); }
  } catch (e) { toast('Fork failed: ' + e.message); }
};

/* ---------------- git panel ---------------- */
async function loadGit() {
  try {
    const g = await api('/api/git/status');
    state.git = g;
    renderGit(); updateStatus(); renderTreeRoot();
  } catch (_) {}
}
function renderGit() {
  const p = $('#gitPanel');
  const g = state.git;
  if (!g) { p.innerHTML = '<div class="git-empty">Loading…</div>'; return; }
  if (g.unavailable) { p.innerHTML = '<div class="git-empty">git unavailable in this environment' + (g.error ? ': ' + esc(g.error) : '') + '</div>'; return; }
  if (!g.repo) { p.innerHTML = '<div class="git-empty">Not a git repository. <button class="mini-btn" id="gpInit">git init</button></div>'; const b = $('#gpInit'); if (b) b.onclick = gitInit; return; }
  let html = '<div class="gbranch">⎇ ' + esc(g.branch) + ' · ' + (g.files.length) + ' changed</div>';
  if (!g.files.length) html += '<div class="git-empty">Working tree clean.</div>';
  for (const f of g.files) {
    html += '<div class="git-file" data-path="' + esc(f.path) + '"><span class="code">' + esc(f.code.trim() || 'M') + '</span><span>' + esc(f.path) + '</span>' +
      '<span class="acts"><button data-act="stage">stage</button><button data-act="commit">commit</button><button data-act="revert">revert</button></span></div>';
  }
  html += '<div class="git-commit-row"><input id="commitMsg" placeholder="Commit message…" /><button class="mini-btn primary" id="gpCommitAll">Commit all</button></div>';
  html += '<div class="git-log">' + (g.log || []).map((l) => '<div><span class="h">' + esc(l.hash) + '</span> ' + esc(l.message) + '</div>').join('') + '</div>';
  p.innerHTML = html;
  p.querySelectorAll('.git-file').forEach((row) => {
    const path = row.dataset.path;
    row.onclick = (e) => { if (!e.target.closest('button')) openFile(path); };
    row.querySelectorAll('button').forEach((b) => {
      b.onclick = async (e) => {
        e.stopPropagation();
        const act = b.dataset.act;
        try {
          if (act === 'stage') await api('/api/git', { method: 'POST', body: JSON.stringify({ action: 'add', path }) });
          else if (act === 'revert') { if (confirm('Revert ' + path + '? (git checkout --)')) await api('/api/git', { method: 'POST', body: JSON.stringify({ action: 'checkout', path }) }); }
          else if (act === 'commit') await api('/api/git', { method: 'POST', body: JSON.stringify({ action: 'commit', path, message: 'Command Code Desktop: ' + path }) });
          loadGit(); loadWorkspaceTreeOnly();
        } catch (err) { toast(err.message); }
      };
    });
  });
  const ca = $('#gpCommitAll');
  if (ca) ca.onclick = async () => {
    const msg = ($('#commitMsg') || {}).value || 'Command Code Desktop edit';
    try { await api('/api/git', { method: 'POST', body: JSON.stringify({ action: 'commit', message: msg }) }); toast('Committed'); loadGit(); }
    catch (e) { toast(e.message); }
  };
}
async function gitInit() {
  try { const g = await api('/api/git', { method: 'POST', body: JSON.stringify({ action: 'init' }) }); state.git = g; renderGit(); updateStatus(); toast('Initialized git repo'); }
  catch (e) { toast(e.message); }
}
$('#btnGitInit').onclick = gitInit;
$('#btnGitRefresh').onclick = loadGit;

/* ---------------- workspace ---------------- */
async function loadWorkspace() {
  try {
    const w = await api('/api/workspace');
    state.root = w.root; state.tree = w.tree; state.treeTruncated = !!w.treeTruncated;
    $('#tbProject').textContent = w.root;
    $('#tbProject').title = w.root;
    $('#termCwd').textContent = w.root;
    // expand first-level dirs
    for (const n of (w.tree || [])) if (n.dir) state.expanded[n.path] = true;
    renderTreeRoot();
    loadGit();
  } catch (e) { /* offline */ }
}
async function loadWorkspaceTreeOnly() {
  try { const w = await api('/api/workspace'); state.tree = w.tree; state.root = w.root; state.treeTruncated = !!w.treeTruncated; renderTreeRoot(); } catch (_) {}
}
$('#btnRefreshTree').onclick = loadWorkspaceTreeOnly;
$('#btnNewFile').onclick = async () => {
  const name = prompt('New file path (relative to workspace):', 'untitled.txt');
  if (!name) return;
  try { await api('/api/files/write', { method: 'POST', body: JSON.stringify({ path: name, content: '', createOnly: true }) }); loadWorkspaceTreeOnly(); openFile(name); }
  catch (e) { toast(e.message); }
};
async function openFolderByPath(p) {
  try {
    const w = await api('/api/workspace', { method: 'POST', body: JSON.stringify({ path: p }) });
    state.root = w.root; state.tree = w.tree; state.tabs = []; state.activePath = null; state.session = null;
    thread.innerHTML = '';
    $('#tbProject').textContent = w.root;
    $('#termCwd').textContent = w.root;
    for (const n of (w.tree || [])) if (n.dir) state.expanded[n.path] = true;
    renderTabs(); syncEditor(); renderTreeRoot(); loadGit(); loadSessions();
    toast('Workspace → ' + w.root);
  } catch (e) { toast(e.message); }
}
$('#btnOpenFolder').onclick = async () => {
  // Desktop (Electron): native picker. Browser: prompt().
  if (window.ccDesktop && window.ccDesktop.isDesktop) {
    const picked = await window.ccDesktop.pickFolder().catch(() => null);
    if (picked) openFolderByPath(picked);
    return;
  }
  const p = prompt('Absolute path to folder:', state.root || '');
  if (p) openFolderByPath(p);
};

/* tree search (fuzzy-ish server search) */
$('#treeSearch').addEventListener('input', debounce(async (e) => {
  const q = e.target.value.trim();
  if (!q) { renderTreeRoot(); return; }
  try {
    const r = await api('/api/files/search?q=' + encodeURIComponent(q));
    const wrap = $('#fileTree'); wrap.innerHTML = '';
    if (!r.results.length) { wrap.innerHTML = '<div class="git-empty" style="padding:6px 10px">No matches</div>'; return; }
    for (const pth of r.results) {
      const row = document.createElement('div');
      row.className = 'row';
      row.innerHTML = '<span class="ico">' + esc(fileIcon(pth.split('/').pop())) + '</span><span>' + esc(pth) + '</span>';
      row.onclick = () => openFile(pth);
      wrap.appendChild(row);
    }
    if (r.truncated) {
      const note = document.createElement('div');
      note.className = 'git-empty';
      note.style.padding = '6px 10px';
      note.textContent = 'Only the first ' + r.results.length + ' matches are shown — the scan was capped. Refine the query for completeness.';
      wrap.appendChild(note);
    }
  } catch (_) {}
}, 180));

/* ---------------- terminal ---------------- */
function termPrint(text, cls) {
  const out = $('#termOut');
  const d = document.createElement('div');
  d.className = cls || 'tui-out';
  d.textContent = text;
  out.appendChild(d);
  out.scrollTop = out.scrollHeight;
}
async function runTerm(cmd) {
  termPrint('❯ ' + cmd, 'tui-cmd');
  try {
    const r = await api('/api/terminal/run', { method: 'POST', body: JSON.stringify({ command: cmd }) });
    if (r.stdout) termPrint(r.stdout, 'tui-out');
    if (r.stderr) termPrint(r.stderr, 'tui-err');
    termPrint('[exit ' + r.code + ']', 'tui-out');
  } catch (e) { termPrint('error: ' + e.message, 'tui-err'); }
}
$('#termInput').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { const v = e.target.value.trim(); e.target.value = ''; if (v) runTerm(v); }
});
$('#termToggle').onclick = () => {
  state.termOpen = !state.termOpen;
  $('#termBody').classList.toggle('collapsed', !state.termOpen);
  $('#termToggle').textContent = state.termOpen ? '▾' : '▸';
};

/* ---------------- palette ---------------- */
const PALETTE = [
  { label: 'New session', hint: 'session', run: () => $('#btnNewSession').click() },
  { label: 'Fork session…', hint: 'session', run: () => $('#btnFork').click() },
  { label: 'Switch to Plan mode', hint: 'mode', run: () => setMode('plan') },
  { label: 'Switch to Agent mode', hint: 'mode', run: () => setMode('agent') },
  { label: 'Switch to YOLO mode', hint: 'mode', run: () => setMode('yolo') },
  { label: 'Switch to Swarm mode', hint: 'mode', run: () => setMode('swarm') },
  { label: 'Switch to Orchestrator mode', hint: 'mode', run: () => setMode('orchestrator') },
  { label: 'Toggle engine (API ⇄ CLI)', hint: 'run', run: () => setEngine(state.engine === 'api' ? 'cli' : 'api') },
  { label: 'Save file', hint: 'Ctrl+S', run: saveActive },
  { label: 'Toggle terminal (Ctrl+`)', hint: 'view', run: () => $('#termToggle').click() },
  { label: 'Git: refresh status', hint: 'git', run: loadGit },
  { label: 'Git: init repo', hint: 'git', run: gitInit },
  { label: 'Open folder…', hint: 'workspace', run: () => $('#btnOpenFolder').click() },
  { label: 'Run: explain selected/open file', hint: 'agent', run: () => sendPrompt('Explain this file: what it does, key flows, and any risks.') },
  { label: 'Run: review recent changes', hint: 'agent', run: () => sendPrompt('Review the recent changes in this workspace (git diff / git status): summarize changes, flag bugs and risks.') },
  { label: 'Run: write tests for open file', hint: 'agent', run: () => sendPrompt('Write tests for the currently open file and run them.') },
];
let palSel = 0, palItems = [];
function openPalette() {
  $('#palette').classList.remove('hidden');
  const inp = $('#paletteInput'); inp.value = ''; inp.focus();
  renderPalette('');
}
function closePalette() { $('#palette').classList.add('hidden'); }
function renderPalette(q) {
  const query = q.toLowerCase();
  const fileMatches = [];
  const list = $('#paletteList');
  const cmds = PALETTE.filter((c) => !query || c.label.toLowerCase().includes(query));
  palItems = [...cmds.map((c) => ({ kind: 'cmd', ...c })), ...fileMatches];
  palSel = 0;
  list.innerHTML = '';
  palItems.forEach((it, i) => {
    const el = document.createElement('div');
    el.className = 'pal-item' + (i === palSel ? ' sel' : '');
    el.innerHTML = '<span class="pk">' + esc(it.kind === 'file' ? 'file' : 'cmd') + '</span><span>' + esc(it.label) + '</span><span class="ph">' + esc(it.hint || '') + '</span>';
    el.onclick = () => runPalette(i);
    list.appendChild(el);
  });
  if (q) {
    api('/api/files/search?q=' + encodeURIComponent(q)).then((r) => {
      const extra = r.results.slice(0, 8).map((pth) => ({ kind: 'file', label: pth, hint: 'open', run: () => openFile(pth) }));
      palItems = palItems.concat(extra);
      extra.forEach((it, j) => {
        const el = document.createElement('div');
        el.className = 'pal-item';
        el.innerHTML = '<span class="pk">file</span><span>' + esc(it.label) + '</span><span class="ph">open</span>';
        el.onclick = () => runPalette(palItems.length - extra.length + j);
        list.appendChild(el);
      });
    }).catch(() => {});
  }
}
function runPalette(i) {
  const it = palItems[i]; if (!it) return;
  closePalette(); it.run();
}
$('#paletteInput').addEventListener('input', (e) => renderPalette(e.target.value));
$('#paletteInput').addEventListener('keydown', (e) => {
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    palSel = Math.max(0, Math.min(palItems.length - 1, palSel + (e.key === 'ArrowDown' ? 1 : -1)));
    $$('#paletteList .pal-item').forEach((el, i) => el.classList.toggle('sel', i === palSel));
  } else if (e.key === 'Enter') { e.preventDefault(); runPalette(palSel); }
  else if (e.key === 'Escape') closePalette();
});
$('#palette').addEventListener('click', (e) => { if (e.target.id === 'palette') closePalette(); });
$('#btnPaletteTop').onclick = openPalette;
$('#btnToken').onclick = () => {
  const t = prompt('Local API token (CC_UI_TOKEN) — required by the server for all mutations and sensitive reads (events, approvals, context preview, export, memory, full sessions). Leave empty to clear:', getToken());
  if (t == null) return;
  setToken(t.trim());
  toast(t.trim() ? 'Token saved — reconnecting…' : 'Token cleared');
  location.reload();
};

/* Your data: export (authenticated fetch → blob, token rides along) + scoped wipe. */
$('#btnDataExport').onclick = async () => {
  try {
    const token = getToken();
    const res = await fetch('/api/data/export', { headers: token ? { 'X-CC-Token': token } : {} });
    if (!res.ok) throw new Error('HTTP ' + res.status + ' — set the token via the 🔑 button');
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = 'command-code-export.json';
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
    toast('Exported sessions + memory + suggestions (no secrets included)');
  } catch (e) { toast('Export failed: ' + e.message); }
};
async function wipeData(scope) {
  const label = scope === 'all'
    ? 'ALL sessions, memory (project + user), suggestions, and Telegram pairing/audit'
    : scope === 'sessions' ? 'all sessions in this workspace' : 'project memory in this workspace';
  if (!confirm('Delete ' + label + '? This cannot be undone. Export first if unsure.')) return;
  try {
    const r = await api('/api/data/wipe', { method: 'POST', body: JSON.stringify({ confirm: 'WIPE', scope }) });
    const errs = r.errors || [];
    toast('Wiped: ' + (r.wiped || []).join(', ') + (errs.length ? ' · ⚠ failed: ' + errs.map((e) => e.scope + ' (' + e.error + ')').join(', ') : ''));
    if (scope === 'sessions' || scope === 'all') { loadSessions(); thread.innerHTML = ''; }
    if (typeof loadTelegram === 'function') loadTelegram();
  } catch (e) { toast(e.message); }
}
$('#btnWipeSessions').onclick = () => wipeData('sessions');
$('#btnWipeMemory').onclick = () => wipeData('memory-project');
$('#btnWipeAll').onclick = () => wipeData('all');

/* ---------------- global keys ---------------- */
document.addEventListener('keydown', (e) => {
  const mod = e.ctrlKey || e.metaKey;
  if (mod && e.key.toLowerCase() === 'k') { e.preventDefault(); openPalette(); }
  else if (mod && e.key.toLowerCase() === 'p') { e.preventDefault(); $('#treeSearch').focus(); }
  else if (mod && e.key.toLowerCase() === 's') { e.preventDefault(); saveActive(); }
  else if (mod && e.key === '`') { e.preventDefault(); $('#termToggle').click(); }
  else if (e.key === 'Tab' && e.shiftKey && document.activeElement === document.body) {
    e.preventDefault();
    const order = ['plan', 'agent', 'yolo'];
    const i = order.indexOf(state.mode);
    setMode(order[(i + 1) % order.length]);
  }
  else if (e.key === 'Escape' && !$('#palette').classList.contains('hidden')) closePalette();
});
editor.addEventListener('keydown', (e) => {
  if (e.key === 'Tab' && e.shiftKey) {
    e.preventDefault();
    const order = ['plan', 'agent', 'yolo'];
    const i = order.indexOf(state.mode);
    setMode(order[(i + 1) % order.length]);
  }
});

/* ---------------- status ---------------- */
async function loadStatus() {
  try {
    const s = await api('/api/status');
    state.status = s;
    const banner = $('#serverDownBanner'); if (banner) banner.classList.add('hidden');
    const dot = $('#statusDot'), txt = $('#statusText');
    if (s.cli && s.cli.authenticated) {
      dot.className = 'status-dot ok';
      txt.textContent = (s.cli.user || 'logged in') + (s.version ? ' · v' + s.version : '');
      dot.title = 'CLI authenticated as ' + s.cli.user + ' · model ' + (s.cli.model || '?');
    } else {
      dot.className = 'status-dot bad';
      txt.textContent = 'not logged in — run `cmdc login`';
      dot.title = 'CLI not logged in — run `cmdc login`';
    }
  } catch (e) {
    const dot = $('#statusDot');
    if (dot) { dot.className = 'status-dot bad'; dot.title = 'Backend server unreachable — run `node server.js`'; }
    $('#statusText').textContent = 'server unreachable';
    const banner = $('#serverDownBanner'); if (banner) banner.classList.remove('hidden');
  }
}

/* ---------------- telegram panel ---------------- */
async function loadTelegram() {
  const p = $('#telegramPanel');
  let t = null;
  try { t = await api('/api/telegram/status'); } catch (_) { t = null; }
  const badge = $('#tgBadge');
  if (!t || !t.enabled) {
    badge.textContent = '✈ Telegram off';
    badge.classList.remove('on');
    p.innerHTML = '<div class="tg-hint">Remote control is <strong>off</strong>. Create a bot with <code>@BotFather</code>, then set <code>TELEGRAM_BOT_TOKEN</code> and restart the app.</div>' +
      '<div class="tg-actions"><button class="mini-btn" id="tgHow">How to set up</button></div>';
    const how = $('#tgHow');
    if (how) how.onclick = () => toast('1) Message @BotFather → /newbot → copy token · 2) set TELEGRAM_BOT_TOKEN=<token> · 3) restart app · 4) /pair with the code below');
    return;
  }
  badge.textContent = t.paired ? '✈ Telegram (' + t.chats + ')' : '✈ Pair Telegram';
  badge.classList.toggle('on', !!t.paired);
  let html = '';
  html += '<div class="tg-row"><span class="dot ' + (t.paired ? 'ok' : '') + '"></span><span>' + (t.bot ? '@' + esc(t.bot) : 'bot') + ' · ' + t.chats + ' paired chat(s)' + (t.allowYolo ? ' · YOLO allowed' : '') + '</span></div>';
  if (!t.paired) {
    html += '<div class="tg-hint" style="margin-top:4px">Send this code to your bot in Telegram:</div>';
    html += '<div class="tg-code" id="tgPairCode">······</div>';
    html += '<div class="tg-hint">Then send <code>/pair &lt;code&gt;</code> in the chat. Code expires in ~' + (t.pairingExpiresInMin || '?') + ' min, single use.</div>';
  } else {
    html += '<div class="tg-hint">Paired chats can <code>/run</code>, <code>/plan</code>, <code>/stop</code> and approve edits from Telegram. Active runs: ' + (t.activeRuns || 0) + '</div>';
  }
  html += '<div class="tg-actions">' +
    '<button class="mini-btn" id="tgNewCode">New pairing code</button>' +
    '<button class="mini-btn" id="tgTest">Send test ping</button>' +
    (t.paired ? '<button class="mini-btn danger" id="tgUnpairAll">Unpair all</button>' : '') +
    '</div>';
  p.innerHTML = html;
  const codeEl = $('#tgPairCode');
  if (codeEl && !t.paired) {
    // Fetch a fresh code to display (generating one is harmless; it's single-use + expiring)
    try {
      const r = await api('/api/telegram/pairing', { method: 'POST', body: JSON.stringify({ action: 'new-pairing' }) });
      if (r && r.code) codeEl.textContent = r.code;
    } catch (_) {}
  }
  const nb = $('#tgNewCode');
  if (nb) nb.onclick = async () => {
    try {
      const r = await api('/api/telegram/pairing', { method: 'POST', body: JSON.stringify({ action: 'new-pairing' }) });
      if (codeEl && r.code) codeEl.textContent = r.code;
      toast('New pairing code generated (valid ~' + (r.expiresInMin || 10) + ' min)');
    } catch (e) { toast(e.message); }
  };
  const tp = $('#tgTest');
  if (tp) tp.onclick = async () => {
    try {
      const r = await api('/api/telegram/pairing', { method: 'POST', body: JSON.stringify({ action: 'notify', text: '🔔 Test ping from Command Code Desktop' }) });
      toast(r.sent ? 'Ping sent to ' + r.sent + ' chat(s)' : 'No paired chats to ping');
    } catch (e) { toast(e.message); }
  };
  const ua = $('#tgUnpairAll');
  if (ua) ua.onclick = async () => {
    if (!confirm('Unpair all Telegram chats? They will need a new code.')) return;
    try { await api('/api/telegram/pairing', { method: 'POST', body: JSON.stringify({ action: 'unpair-all' }) }); loadTelegram(); }
    catch (e) { toast(e.message); }
  };
}
$('#btnTgRefresh').onclick = loadTelegram;
$('#tgBadge').onclick = () => { $('#telegramPanel').scrollIntoView({ behavior: 'smooth', block: 'center' }); loadTelegram(); };

/* ---------------- desktop (Electron) integration ---------------- */
function initDesktop() {
  if (!window.ccDesktop || !window.ccDesktop.isDesktop) return;
  $('#deskBadge').classList.remove('hidden');
  window.ccDesktop.onToast((msg) => toast(msg));
  window.ccDesktop.onHotkey((name) => {
    if (name === 'palette') openPalette();
    if (name === 'terminal') $('#termToggle').click();
  });
}

/* ---------------- pending stages + memory (fallback parity) ----------------
 * Full React parity (per-hunk review, memory CRUD) stays in the React UI;
 * the fallback gets the decision-critical minimum: staged edits can be
 * applied/rejected here (never stranded), and memory is inspectable. */
async function loadStagesPanel() {
  const p = $('#stagesPanel');
  if (!p) return;
  try {
    const r = await api('/api/stages?status=pending');
    const stages = r.stages || [];
    if (!stages.length) { p.innerHTML = '<div class="git-empty">No staged edits.</div>'; return; }
    p.innerHTML = '';
    for (const s of stages) {
      const row = document.createElement('div');
      row.className = 'git-file';
      row.innerHTML = '<span>' + esc(s.path) + '</span><span class="plus">+' + (s.add || 0) + '</span><span class="minus">−' + (s.del || 0) + '</span>' +
        '<span class="acts"><button data-act="apply">apply</button><button data-act="reject">reject</button></span>';
      row.querySelectorAll('button').forEach((b) => {
        b.onclick = async (ev) => {
          ev.stopPropagation();
          try {
            await api('/api/stages/' + encodeURIComponent(s.id) + '/' + b.dataset.act, { method: 'POST', body: JSON.stringify({}) });
            toast(b.dataset.act === 'apply' ? 'Applied: ' + s.path : 'Rejected: ' + s.path);
            loadStagesPanel(); loadGit();
          } catch (e) { toast(e.message); }
        };
      });
      p.appendChild(row);
    }
  } catch (e) { p.innerHTML = '<div class="git-empty">Stages unavailable: ' + esc(e.message) + '</div>'; }
}
async function loadMemoryPanel() {
  const p = $('#memoryPanel');
  if (!p) return;
  try {
    const r = await api('/api/memory');
    const items = r.items || [];
    if (!items.length) { p.innerHTML = '<div class="git-empty">No memory yet. (Manage in the React UI)</div>'; return; }
    p.innerHTML = items.map((m) =>
      '<div class="tg-row"><span class="dim">' + esc(m.scope || '') + '</span><span>' + esc(m.text || '') + '</span></div>'
    ).join('') + '<div class="tg-hint">Read-only here — add/edit/forget in the React UI.</div>';
  } catch (e) { p.innerHTML = '<div class="git-empty">Memory unavailable: ' + esc(e.message) + '</div>'; }
}
$('#btnStagesRefresh').onclick = () => loadStagesPanel();
$('#btnMemoryRefresh').onclick = () => loadMemoryPanel();

/* Checkpoints / context inspector / diagnostics / tests (fallback parity) */
async function loadCheckpointsPanel() {
  const p = $('#checkpointsPanel');
  if (!p) return;
  try {
    const r = await api('/api/checkpoints');
    const cps = r.checkpoints || [];
    if (!cps.length) { p.innerHTML = '<div class="git-empty">No checkpoints yet.</div>'; return; }
    p.innerHTML = '';
    for (const c of cps.slice(-8).reverse()) {
      const row = document.createElement('div');
      row.className = 'git-file';
      const when = c.createdAt ? new Date(c.createdAt).toLocaleTimeString() : '';
      const files = (c.files || []).join(', ');
      row.innerHTML = '<span>' + esc(when) + ' · ' + esc(files) + '</span>' +
        '<span class="acts"><button data-act="restore">restore</button></span>';
      row.querySelector('button').onclick = async (ev) => {
        ev.stopPropagation();
        if (!confirm('Restore checkpoint (' + files + ')? Current contents of those files will be overwritten.')) return;
        try {
          const rr = await api('/api/checkpoints/' + encodeURIComponent(c.id) + '/restore', { method: 'POST', body: JSON.stringify({}) });
          toast('Restored: ' + ((rr.restored || []).join(', ') || files));
          loadCheckpointsPanel(); loadGit();
          if (state.activePath) openFile(state.activePath).catch(() => {});
        } catch (e) { toast(e.message); }
      };
      p.appendChild(row);
    }
  } catch (e) { p.innerHTML = '<div class="git-empty">Checkpoints unavailable: ' + esc(e.message) + '</div>'; }
}
$('#btnCpRefresh').onclick = () => loadCheckpointsPanel();

async function loadDiagnosticsPanel() {
  const p = $('#diagnosticsPanel');
  if (!p) return;
  try {
    const r = await api('/api/diagnostics');
    const problems = r.problems || [];
    p.innerHTML = problems.length
      ? problems.map((pr) => '<div class="tg-row"><span class="dim">' + esc(pr.severity || '') + '</span><span>' + esc(pr.path ? pr.path + ': ' : '') + esc(pr.message || '') + '</span></div>').join('')
      : '<div class="git-empty">No problems reported.</div>';
  } catch (e) { p.innerHTML = '<div class="git-empty">Diagnostics unavailable: ' + esc(e.message) + '</div>'; }
}
$('#btnDiagRefresh').onclick = () => loadDiagnosticsPanel();

$('#btnInspectCtx').onclick = async () => {
  try {
    const tab = state.tabs.find((t) => t.path === state.activePath);
    const snapshot = tab ? { filePath: tab.path, content: tab.content } : null;
    const r = await api('/api/context/inspect', { method: 'POST', body: JSON.stringify({ prompt: ($('#prompt').value || '').trim(), snapshot }) });
    const insp = r.inspect || {};
    const lines = ['Context that would be sent (~' + (insp.estimatedTokens || 0) + ' tok):'];
    for (const s of insp.sections || []) lines.push('• ' + (s.title || s.kind || 'section') + (s.chars ? ' (' + s.chars + ' chars)' : ''));
    for (const ex of insp.excluded || []) lines.push('⦸ withheld: ' + ex.path + ' — ' + ex.reason);
    if (insp.truncated) lines.push('⚠ truncated to budget');
    addSysNote(lines.join('\n'));
    toast('Context inspector: see thread note (sections + withheld files)');
  } catch (e) { toast('Inspect failed: ' + e.message); }
};

$('#btnRunTests').onclick = async () => {
  termPrint('\n$ npm test\n', 'tui-out');
  try {
    const r = await api('/api/tests/run', { method: 'POST', body: JSON.stringify({}) });
    termPrint((r.stdout || '') + (r.stderr ? '\n' + r.stderr : '') + '\n[exit ' + r.code + (r.timedOut ? ' · timed out' : '') + ']\n', r.code === 0 ? 'tui-out' : 'tui-err');
    loadDiagnosticsPanel();
  } catch (e) { termPrint('[tests failed to run: ' + e.message + ']\n', 'tui-err'); }
};

/* Chronological session restore (fallback idiom): merge messages + timeline
 * by timestamp so tools/edits/approvals appear between the turns that
 * produced them — mirrors the React hydration (round 38), minus rich cards. */
function renderSessionThread(session) {
  thread.innerHTML = '';
  const msgs = session.messages || [];
  const tl = session.timeline || [];
  if (!tl.length) {
    for (const m of msgs) {
      if (m.role === 'user') addUserMsg(m.content, { mode: '' });
      else if (m.role === 'assistant') { const el2 = addAssistantMsg(''); finalizeAssistant(el2, m.content); }
    }
    return;
  }
  const items = [];
  let seq = 0;
  for (const m of msgs) items.push({ ts: m.ts || 0, seq: seq++, run: () => {
    if (m.role === 'user') addUserMsg(m.content, { mode: '' });
    else if (m.role === 'assistant') { const el2 = addAssistantMsg(''); finalizeAssistant(el2, m.content); }
  } });
  const openTools = new Map();
  for (const e of tl) {
    const ts = typeof e.ts === 'number' ? e.ts : 0;
    if (e.type === 'tool-start') {
      openTools.set(String(e.id), e.name || 'tool');
      items.push({ ts, seq: seq++, run: () => addSysNote('⚙ ' + (e.name || 'tool') + '…') });
    } else if (e.type === 'tool-end') {
      openTools.delete(String(e.id));
      items.push({ ts, seq: seq++, run: () => addSysNote((e.denied ? '✗ denied: ' : '✓ ') + (e.name || 'tool') + (e.resultPreview ? ' — ' + String(e.resultPreview).slice(0, 120) : ''), e.denied ? 'err' : '') });
    } else if (e.type === 'edit-proposed' || e.type === 'edit-applied' || e.type === 'edit-rejected') {
      const label = e.type === 'edit-proposed' ? '✎ proposed' : e.type === 'edit-applied' ? '✎ applied' : '✗ rejected';
      items.push({ ts, seq: seq++, run: () => addSysNote(label + ': ' + (e.path || '') + ' (+' + (e.add || 0) + ' −' + (e.del || 0) + ')') });
    } else if (e.type === 'approval-decided') {
      items.push({ ts, seq: seq++, run: () => addSysNote('approval ' + (e.decision || '') + (e.path ? ': ' + e.path : ''), (e.decision === 'rejected' || e.decision === 'timeout') ? 'err' : 'ok') });
    } else if (e.type === 'memory-suggestion') {
      items.push({ ts, seq: seq++, run: () => addSysNote('🧠 memory suggested: ' + String(e.text || '').slice(0, 200)) });
    } else if (e.type === 'run-error') {
      items.push({ ts, seq: seq++, run: () => addSysNote('⚠ ' + (e.error || 'run failed'), 'err') });
    } else if (e.type === 'run-aborted') {
      items.push({ ts, seq: seq++, run: () => addSysNote('Run stopped.', 'err') });
    } else if (e.type === 'run-done') {
      items.push({ ts, seq: seq++, run: () => {
        let t = '✓ run finished · ' + (((e.usage || {}).total_tokens) || 0) + ' tok';
        if (e.changedFiles && e.changedFiles.length) t += '\nChanged: ' + e.changedFiles.join(', ');
        if (e.verify && e.verify.checks && e.verify.checks.length) {
          t += '\nVerify: ' + (e.verify.allOk ? 'all checks passed' : e.verify.checks.filter((c) => !c.ok).map((c) => c.path + ' (' + (c.problem || 'failed') + ')').join('; '));
        }
        if (e.turnLimitReached) t += '\nTurn limit reached — stopped mid-work; applied edits stand, follow-up may be needed.';
        addSysNote(t, 'ok');
      } });
    } else if (e.type === 'test-result') {
      items.push({ ts, seq: seq++, run: () => addSysNote((Number(e.code) === 0 ? '✓ tests passed' : '✗ tests failed (exit ' + e.code + ')') + ' — ' + (e.command || 'npm test'), Number(e.code) === 0 ? 'ok' : 'err') });
    } else if (e.type === 'run-start') {
      if (e.permissionNote || (e.requestedMode && e.requestedMode !== e.mode)) items.push({ ts, seq: seq++, run: () => { if (e.permissionNote) addSysNote('⚠ ' + e.permissionNote, 'err'); if (e.requestedMode && e.requestedMode !== e.mode) addSysNote('Mode "' + e.requestedMode + '" is not available here — running as "' + e.mode + '" instead.', 'err'); } });
    } else if (e.type === 'swarm-worktree-error') {
      items.push({ ts, seq: seq++, run: () => addSysNote('⚠ worker ' + e.index + ' worktree failed: ' + (e.error || ''), 'err') });
    } else if (e.type === 'orch-worktree-error') {
      items.push({ ts, seq: seq++, run: () => addSysNote('⚠ orchestrator worktree failed: ' + (e.error || ''), 'err') });
    } else if (e.type === 'swarm-start') {
      items.push({ ts, seq: seq++, run: () => addSysNote('🐝 Swarm starting: ' + (e.count || '') + ' workers' + (e.git ? ' (git worktrees)' : ' (shared checkout — not a git repo)') + (e.permissionNote ? ' — ⚠ ' + e.permissionNote : ''), e.permissionNote ? 'err' : undefined) });
    } else if (e.type === 'swarm-plan') {
      items.push({ ts, seq: seq++, run: () => addSysNote('Swarm plan: ' + (e.tasks || []).map((t) => t.title).join(' · ')) });
    } else if (e.type === 'swarm-task-done') {
      items.push({ ts, seq: seq++, run: () => addSysNote((e.ok ? '✓' : '✗') + ' worker ' + e.index + ' ' + e.title, e.ok ? 'ok' : 'err') });
    } else if (e.type === 'swarm-summary' || e.type === 'orch-summary') {
      items.push({ ts, seq: seq++, run: () => { if (e.text) addPlanCard(e.text); } });
    } else if (e.type === 'swarm-review') {
      items.push({ ts, seq: seq++, run: () => {
        const rev = e.review || {};
        const lines = ['🐝 Swarm merge review — review each branch before merging:'];
        for (const w of (rev.workers || [])) lines.push('• ' + w.title + ' ' + (w.branch || '(shared checkout)') + ' ' + (w.unavailable ? '(git unavailable here)' : w.changedFiles ? '(' + w.changedFiles.length + ' changed)' : '(no worktree)') + (w.mergeCommand ? '\n  `' + w.mergeCommand + '`' : ''));
        for (const c of (rev.conflicts || [])) lines.push('⚠ Conflict risk: ' + c.path + ' touched by workers ' + c.workers.join(', '));
        if (rev.note) lines.push(rev.note);
        addPlanCard(lines.join('\n'));
      } });
    } else if (e.type === 'orch-plan') {
      items.push({ ts, seq: seq++, run: () => addSysNote('Orchestrator stages: ' + (e.stages || []).map((s) => s.title).join(' → ') + (e.permissionNote ? ' — ' + e.permissionNote : '')) });
    } else if (e.type === 'orch-stage-start') {
      items.push({ ts, seq: seq++, run: () => addSysNote('▶ stage ' + e.index + ': ' + e.title) });
    } else if (e.type === 'orch-stage-done') {
      items.push({ ts, seq: seq++, run: () => addSysNote((e.ok ? '✓' : '✗') + ' stage ' + e.index + ' ' + e.title, e.ok ? 'ok' : 'err') });
    }
    // context-built / turn markers: inspector data, not thread items
  }
  items.sort((a, b) => a.ts - b.ts || a.seq - b.seq);
  for (const it of items) it.run();
  for (const name of openTools.values()) addSysNote('⚠ ' + name + ' interrupted (run stopped mid-tool)', 'err');
}

/* External-change revalidation on focus (no file watcher): clean tabs
 * silently refresh; dirty tabs are warned, never touched (the save-time
 * 409 guard protects them). Mirrors the React shell. */
async function revalidateTabs(onlyPath) {
  for (const t of [...state.tabs]) {
    if (onlyPath && t.path !== onlyPath) continue;
    try {
      const f = await api('/api/files?path=' + encodeURIComponent(t.path));
      if (f.binary || f.content == null) continue;
      const cur = await hashContent(f.content);
      if (cur && t.savedHash && cur === t.savedHash) continue;
      const now = state.tabs.find((x) => x.path === t.path);
      if (!now) continue;
      if (now.dirty) {
        toast('⚠ ' + t.path + ' changed on disk while you have unsaved edits — saving will ask you to reload first');
      } else {
        now.content = f.content; now.saved = f.content; now.savedHash = cur;
        if (state.activePath === t.path) syncEditor();
        renderTabs();
      }
    } catch (e) {
      // Deleted on disk: close clean tabs; dirty tabs keep their buffer
      // (only copy left) with a warning. Other errors leave the tab alone.
      if (!/ENOENT|no such file|not found/i.test(String((e && e.message) || e))) continue;
      const now = state.tabs.find((x) => x.path === t.path);
      if (!now) continue;
      if (now.dirty) {
        toast('⚠ ' + t.path + ' was deleted on disk — your unsaved edits exist only in this tab');
      } else {
        state.tabs = state.tabs.filter((x) => x.path !== t.path);
        if (state.activePath === t.path) state.activePath = state.tabs[0] ? state.tabs[0].path : null;
        renderTabs(); syncEditor();
        toast('Closed ' + t.path + ' (deleted on disk)');
      }
    }
  }
}
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') revalidateTabs(); });
window.addEventListener('focus', () => revalidateTabs());

/* ---------------- boot ---------------- */
(async function boot() {
  setMode('agent');
  initDesktop();
  connectEvents();
  await loadWorkspace();
  await loadStatus();
  await loadModels();
  await loadSessions();
  loadTelegram();
  loadStagesPanel();
  loadMemoryPanel();
  loadCheckpointsPanel();
  loadDiagnosticsPanel();
  const last = localStorage.getItem('ccui.lastFile');
  if (last) openFile(last).catch(() => {});
  termPrint('Command Code Desktop terminal — commands run in the workspace root.', 'tui-out');
  setTimeout(() => $('#prompt').focus(), 300);
})();
