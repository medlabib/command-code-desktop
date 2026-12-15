import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, connectEvents, reconnectEvents, onEvent, esc, getApiToken, setApiToken } from './api';
import type {
  ActivityView, ApprovalRequest, BottomTab, CheckpointInfo, ContextInspect, DiffHunk, EditorTab,
  Engine, GitStatus, LayoutState, MemoryItem, Mode, ModelInfo, ProviderInfo, SessionFull,
  SessionSummary, Stage, StatusInfo, TelegramState, TreeNode,
} from './types';
import { CodeEditor } from './components/CodeEditor';
import { DiffView } from './components/DiffView';
import { AgentThread, type ThreadItem } from './components/AgentThread';
import { TerminalView } from './components/TerminalView';
import { CockpitView } from './components/CockpitView';
import { CommandStrip } from './components/CommandStrip';

const MODE_LABELS: Record<string, string> = { plan: 'Plan', agent: 'Agent', yolo: 'YOLO', swarm: 'Swarm', orchestrator: 'Orchestrator', accept: 'Accept' };
const MODE_RISK: Record<string, string> = { plan: 'safe Ãƒâ€šÃ‚Â· read-only', agent: 'gated Ãƒâ€šÃ‚Â· staged review', yolo: 'high risk Ãƒâ€šÃ‚Â· auto-applies', swarm: 'parallel workers', orchestrator: 'staged pipeline', accept: 'auto-accept' };

const LAYOUT_KEY = 'ccui.workbench.layout.v2';
function loadLayout(): LayoutState {
  try {
    const raw = localStorage.getItem(LAYOUT_KEY);
    if (raw) return { sidebarOpen: true, sidebarWidth: 260, agentWidth: 420, bottomOpen: true, bottomHeight: 190, activity: 'explorer', bottomTab: 'terminal', ...(JSON.parse(raw) as Partial<LayoutState>) };
  } catch { /* ignore */ }
  return { sidebarOpen: true, sidebarWidth: 260, agentWidth: 420, bottomOpen: true, bottomHeight: 190, activity: 'explorer', bottomTab: 'terminal' };
}

function fileIcon(name: string): string {
  const ext = (name.split('.').pop() || '').toLowerCase();
  const map: Record<string, string> = { js: 'JS', ts: 'TS', tsx: 'TSX', jsx: 'JSX', json: '{}', md: 'MD', css: '#', html: 'HT', py: 'PY', rs: 'RS', go: 'GO', java: 'JV', rb: 'RB', sh: 'SH', yml: 'YL', yaml: 'YL', toml: 'TM', txt: 'TX' };
  return map[ext] || 'Ãƒâ€šÃ‚Â·';
}

let uidSeq = 0;
const uid = (p: string) => p + '-' + (++uidSeq) + '-' + Math.random().toString(36).slice(2, 7);

export function App() {
  const [layout, setLayout] = useState<LayoutState>(loadLayout);
  const [root, setRoot] = useState<string>('');
  const [tree, setTree] = useState<TreeNode[]>([]);
  const [treeTruncated, setTreeTruncated] = useState(false);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [treeFilter, setTreeFilter] = useState('');
  const [git, setGit] = useState<GitStatus | null>(null);
  const [status, setStatus] = useState<StatusInfo | null>(null);
  const [serverDown, setServerDown] = useState(false);
  const [apiTokenDraft, setApiTokenDraft] = useState(() => getApiToken());
  const [models, setModels] = useState<ModelInfo[]>([]);
  const [modelsNote, setModelsNote] = useState<string>('');
  const [model, setModel] = useState<string | null>(null);
  const [providers, setProviders] = useState<ProviderInfo[]>([]);
  const [preferResponses, setPreferResponses] = useState<boolean>(() => { try { return localStorage.getItem('ccui.preferResponses') === '1'; } catch { return false; } });
  const [mode, setMode] = useState<Mode>('agent');
  const [engine, setEngine] = useState<Engine>('api');
  const [tabs, setTabs] = useState<EditorTab[]>([]);
  const tabsRef = useRef<EditorTab[]>([]);
  useEffect(() => { tabsRef.current = tabs; }, [tabs]);
  const [activePath, setActivePath] = useState<string | null>(null);
  const [cursor, setCursor] = useState({ line: 1, col: 1 });
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [session, setSession] = useState<SessionFull | null>(null);
  const [items, setItems] = useState<ThreadItem[]>([]);
  const [stages, setStages] = useState<Map<string, Stage>>(new Map());
  const [reviewStageId, setReviewStageId] = useState<string | null>(null);
  const [reviewHunksSel, setReviewHunksSel] = useState<Set<number>>(new Set());
  const [checkpoints, setCheckpoints] = useState<CheckpointInfo[]>([]);
  const [pendingApprovals, setPendingApprovals] = useState<ApprovalRequest[]>([]);
  const [running, setRunning] = useState(false);
  const [activeRunId, setActiveRunId] = useState<string | null>(null);
  const [usage, setUsage] = useState<{ total_tokens?: number } | null>(null);
  const [prompt, setPrompt] = useState('');
  const [lastPrompt, setLastPrompt] = useState('');
  const [attachFile, setAttachFile] = useState<string | null>(null);
  const [attachSel, setAttachSel] = useState('');
  const [moreOpen, setMoreOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [paletteQuery, setPaletteQuery] = useState('');
  const [paletteFiles, setPaletteFiles] = useState<string[]>([]);
  const [paletteSel, setPaletteSel] = useState(0);
  const [inspect, setInspect] = useState<ContextInspect | null>(null);
  const [memItems, setMemItems] = useState<MemoryItem[]>([]);
  const [memDraft, setMemDraft] = useState('');
  const [memTags, setMemTags] = useState('');
  const [memScope, setMemScope] = useState<'project' | 'user'>('project');
  const [memEditing, setMemEditing] = useState<string | null>(null);
  const [memEditText, setMemEditText] = useState('');
  const [tg, setTg] = useState<TelegramState | null>(null);
  const [tgCode, setTgCode] = useState('');
  const [tgAudit, setTgAudit] = useState<{ ts: number; event: string; [k: string]: unknown }[]>([]);
  const [searchQ, setSearchQ] = useState('');
  const [searchMode, setSearchMode] = useState<'files' | 'grep'>('files');
  const [searchResults, setSearchResults] = useState<{ path: string; line?: number; text?: string }[]>([]);
  const [searchTruncated, setSearchTruncated] = useState(0); // results shown of `scanned` files (0 = complete)
  const [problems, setProblems] = useState<{ severity: string; message: string; path?: string }[]>([]);
  const [testOut, setTestOut] = useState('');
  const [testRunning, setTestRunning] = useState(false);
  const [toastMsg, setToastMsg] = useState('');
  const [skills, setSkills] = useState<{ installed: string[]; dir: string } | null>(null);
  const [mcp, setMcp] = useState<{ servers: string[]; configPath: string; permissions?: { default: string }; tools?: { namespaced: string; server: string; permission: string }[] } | null>(null);
  const toastTimer = useRef<number | undefined>(undefined);
  const promptRef = useRef<HTMLTextAreaElement>(null);
  const runStartedRef = useRef<Record<string, boolean>>({});

  const toast = useCallback((msg: string) => {
    setToastMsg(msg);
    window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToastMsg(''), 3600);
  }, []);

  useEffect(() => { try { localStorage.setItem(LAYOUT_KEY, JSON.stringify(layout)); } catch { /* ignore */ } }, [layout]);

  const activeTab = useMemo(() => tabs.find((t) => t.path === activePath) || null, [tabs, activePath]);
  const approval = pendingApprovals[0] || null;

  const setLayoutPart = useCallback((patch: Partial<LayoutState>) => setLayout((l) => ({ ...l, ...patch })), []);

  /* ---------------- loading ---------------- */
  const loadWorkspace = useCallback(async () => {
    try {
      const w = await api<{ root: string; tree: TreeNode[]; treeTruncated?: boolean }>('/api/workspace');
      setRoot(w.root);
      setTree(w.tree || []);
      setTreeTruncated(!!w.treeTruncated);
      setExpanded((prev) => {
        const next = { ...prev };
        for (const n of w.tree || []) if (n.dir && next[n.path] == null) next[n.path] = true;
        return next;
      });
    } catch { /* offline */ }
  }, []);

  const loadGit = useCallback(async () => {
    try { const g = await api<GitStatus>('/api/git/status'); setGit(g); } catch { /* ignore */ }
  }, []);

  const loadStatus = useCallback(async () => {
    try {
      const s = await api<StatusInfo>('/api/status');
      setStatus(s);
      setServerDown(false);
      if (s.providers) setProviders(s.providers);
      if (s.telegram) setTg(s.telegram);
    } catch { setServerDown(true); }
  }, []);

  const saveApiToken = useCallback(() => {
    setApiToken(apiTokenDraft.trim());
    reconnectEvents();
    toast(apiTokenDraft.trim() ? 'Token saved ÃƒÂ¢Ã¢â€šÂ¬Ã¢â‚¬Â mutating actions will authenticate' : 'Token cleared');
    loadStatus();
  }, [apiTokenDraft, loadStatus, toast]);

  const loadModels = useCallback(async () => {
    try {
      const r = await api<{ models: ModelInfo[]; defaultModel: string; sources?: { cli?: { ok: boolean; error?: string }; api?: { ok: boolean; error?: string } }; stale?: boolean }>('/api/models');
      setModels(r.models || []);
      // Surface partial catalog degradation instead of a silently-shrunk picker.
      const down: string[] = [];
      const cliSrc = r.sources?.cli;
      const apiSrc = r.sources?.api;
      if (cliSrc && !cliSrc.ok) down.push('CLI models unavailable' + (cliSrc.error ? ' (' + cliSrc.error + ')' : ''));
      if (apiSrc && !apiSrc.ok) down.push('API models unavailable' + (apiSrc.error ? ' (' + apiSrc.error + ')' : ''));
      if (r.stale) down.push('showing cached catalog (refresh failed)');
      setModelsNote(down.join(' Â· '));
      if (r.defaultModel && (r.models || []).some((m) => m.id === r.defaultModel)) setModel(r.defaultModel);
      else if (r.models && r.models[0]) setModel(r.models[0].id);
    } catch { /* ignore */ }
  }, []);

  const loadSessions = useCallback(async () => {
    try { const r = await api<{ sessions: SessionSummary[] }>('/api/sessions'); setSessions(r.sessions || []); } catch { /* ignore */ }
  }, []);

  const loadStages = useCallback(async () => {
    try {
      const r = await api<{ stages: Stage[] }>('/api/stages?status=pending');
      setStages((prev) => { const next = new Map(prev); for (const s of r.stages || []) next.set(s.id, s); return next; });
    } catch { /* ignore */ }
  }, []);

  const loadCheckpoints = useCallback(async () => {
    try { const r = await api<{ checkpoints: CheckpointInfo[] }>('/api/checkpoints'); setCheckpoints(r.checkpoints || []); } catch { /* ignore */ }
  }, []);

  const loadMemory = useCallback(async () => {
    try { const r = await api<{ items: MemoryItem[] }>('/api/memory'); setMemItems(r.items || []); } catch { /* ignore */ }
  }, []);

  const [suggestions, setSuggestions] = useState<{ id: string; text: string; tags?: string[]; ts?: number }[]>([]);
  const loadSuggestions = useCallback(async () => {
    try { const r = await api<{ suggestions: typeof suggestions }>('/api/memory/suggestions'); setSuggestions(r.suggestions || []); } catch { /* ignore */ }
  }, []);

  const decideSuggestion = useCallback(async (id: string, action: 'approve' | 'dismiss') => {
    try {
      await api('/api/memory/suggestions/' + id + '/' + action, { method: 'POST', body: JSON.stringify({}) });
      loadSuggestions();
      if (action === 'approve') { loadMemory(); toast('Memory saved from suggestion'); }
    } catch (e) { toast((e as Error).message); }
  }, [loadSuggestions, loadMemory, toast]);

  const loadTelegram = useCallback(async () => {
    try { const t = await api<TelegramState>('/api/telegram/status'); setTg(t); } catch { /* ignore */ }
    try { const a = await api<{ entries: typeof tgAudit }>('/api/telegram/audit?limit=12'); setTgAudit(a.entries || []); } catch { /* ignore */ }
  }, []);

  const loadProblems = useCallback(async () => {
    try { const r = await api<{ problems: typeof problems }>('/api/diagnostics'); setProblems(r.problems || []); } catch { /* ignore */ }
  }, []);

  const loadCatalogs = useCallback(async () => {
    api<{ installed: string[]; dir: string }>('/api/skills').then(setSkills).catch(() => {});
    api<{ servers: string[]; configPath: string }>('/api/mcp').then(setMcp).catch(() => {});
  }, []);

  /* ---------------- editor ---------------- */
  const hashContent = useCallback(async (s: string): Promise<string | undefined> => {
    try {
      const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
      return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, 16);
    } catch { return undefined; }
  }, []);

  const openFile = useCallback(async (path: string) => {
    setTabs((ts) => {
      if (ts.some((t) => t.path === path)) return ts;
      return ts;
    });
    setActivePath(path);
    try {
      const f = await api<{ path: string; content?: string; binary?: boolean }>('/api/files?path=' + encodeURIComponent(path));
      if (f.binary) { toast('Binary file ÃƒÂ¢Ã¢â€šÂ¬Ã¢â‚¬Â not editable'); return; }
      const content = f.content || '';
      const savedHash = await hashContent(content);
      setTabs((ts) => {
        const ex = ts.find((t) => t.path === path);
        if (ex) return ts.map((t) => (t.path === path && !t.dirty ? { ...t, content, saved: content, savedHash } : t));
        return [...ts, { path, content, saved: content, dirty: false, savedHash }];
      });
      try { localStorage.setItem('ccui.lastFile', path); } catch { /* ignore */ }
    } catch (e) {
      const msg = (e as Error).message || '';
      if (/too large/i.test(msg)) {
        // Oversized file: open a view-only window via streaming range reads
        // (the whole-load cap stays for editing; the agent can still edit).
        try {
          const r = await api<{ content?: string; totalLines?: number | null; binary?: boolean }>('/api/files/range?path=' + encodeURIComponent(path) + '&start=1&end=2000');
          if (r.binary) { toast('Binary file — not editable'); return; }
          const content = r.content || '';
          setTabs((ts) => {
            const ex = ts.find((t) => t.path === path);
            if (ex) return ts;
            return [...ts, { path, content, saved: content, dirty: false, readOnly: true, totalLines: r.totalLines ?? null }];
          });
          toast('Large file (' + msg + ') — opened read-only (first 2000 lines)');
          return;
        } catch { /* fall through to the plain error toast */ }
      }
      toast('Cannot open: ' + msg);
    }
  }, [toast, hashContent]);

  const mutateTab = useCallback((path: string, fn: (t: EditorTab) => EditorTab) => {
    setTabs((ts) => ts.map((t) => (t.path === path ? fn(t) : t)));
  }, []);

  const saveActive = useCallback(async () => {
    const t = tabs.find((x) => x.path === activePath);
    if (!t || !t.dirty) return;
    try {
      // Optimistic concurrency: send the hash of the content this edit is
      // based on; the server refuses (409) if the file changed on disk
      // meanwhile (e.g. an agent edit not yet reflected in this tab).
      const baseHash = t.savedHash || (await hashContent(t.saved));
      await api('/api/files/write', { method: 'POST', body: JSON.stringify({ path: t.path, content: t.content, ...(baseHash ? { baseHash } : {}) }) });
      const savedHash = await hashContent(t.content);
      mutateTab(t.path, (x) => ({ ...x, saved: x.content, dirty: false, savedHash }));
      toast('Saved ' + t.path);
      loadGit();
    } catch (e) {
      const msg = (e as Error).message;
      if (msg.includes('conflict')) {
        toast('ÃƒÂ¢Ã…Â¡Ã‚Â  ' + t.path + ' changed on disk ÃƒÂ¢Ã¢â€šÂ¬Ã¢â‚¬Â reload the file before saving (your edits are still in the editor)');
      } else {
        toast('Save failed: ' + msg);
      }
    }
  }, [tabs, activePath, mutateTab, toast, loadGit, hashContent]);

  /* External-change revalidation (no file watcher): when the window regains
   * focus, re-read every tab's file. Clean tabs silently refresh; dirty
   * tabs are warned (and protected by the save-time 409) ÃƒÂ¢Ã¢â€šÂ¬Ã¢â‚¬Â never touched. */
  const revalidateTabs = useCallback(async (onlyPath?: string) => {
    const current = tabsRef.current.filter((t) => !onlyPath || t.path === onlyPath);
    for (const t of current) {
      try {
        const f = await api<{ content?: string; binary?: boolean }>('/api/files?path=' + encodeURIComponent(t.path));
        if (f.binary || f.content == null) continue;
        const curHash = await hashContent(f.content);
        if (curHash && t.savedHash && curHash === t.savedHash) continue; // unchanged
        const now = tabsRef.current.find((x) => x.path === t.path);
        if (!now) continue;
        if (now.dirty) {
          toast('ÃƒÂ¢Ã…Â¡Ã‚Â  ' + t.path + ' changed on disk while you have unsaved edits ÃƒÂ¢Ã¢â€šÂ¬Ã¢â‚¬Â saving will ask you to reload first');
        } else {
          mutateTab(t.path, (x) => ({ ...x, content: f.content as string, saved: f.content as string, savedHash: curHash }));
        }
      } catch (e) {
        // File deleted on disk: close CLEAN tabs (their content is gone);
        // dirty tabs keep their buffer (only copy left) with a warning ÃƒÂ¢Ã¢â€šÂ¬Ã¢â‚¬Â
        // the save-time 409 still guards an accidental resurrection.
        if (!/ENOENT|no such file|not found/i.test(String((e as Error).message || e))) continue;
        const now = tabsRef.current.find((x) => x.path === t.path);
        if (!now) continue;
        if (now.dirty) {
          toast('ÃƒÂ¢Ã…Â¡Ã‚Â  ' + t.path + ' was deleted on disk ÃƒÂ¢Ã¢â€šÂ¬Ã¢â‚¬Â your unsaved edits exist only in this tab');
        } else {
          setTabs((ts) => ts.filter((x) => x.path !== t.path));
          setActivePath((cur) => (cur === t.path ? (tabsRef.current.find((x) => x.path !== t.path)?.path || null) : cur));
          toast('Closed ' + t.path + ' (deleted on disk)');
        }
      }
    }
  }, [hashContent, mutateTab, toast]);

  useEffect(() => {
    const onVis = () => { if (document.visibilityState === 'visible') void revalidateTabs(); };
    document.addEventListener('visibilitychange', onVis);
    window.addEventListener('focus', onVis);
    return () => {
      document.removeEventListener('visibilitychange', onVis);
      window.removeEventListener('focus', onVis);
    };
  }, [revalidateTabs]);

  const closeTab = useCallback((path: string) => {
    setTabs((ts) => {
      const t = ts.find((x) => x.path === path);
      if (t?.dirty && !confirm('Discard unsaved changes to ' + path + '?')) return ts;
      const next = ts.filter((x) => x.path !== path);
      if (activePath === path) setActivePath(next[0]?.path || null);
      return next;
    });
  }, [activePath]);

  /* ---------------- thread helpers ---------------- */
  const pushItem = useCallback((item: ThreadItem) => setItems((prev) => [...prev, item]), []);
  const patchItem = useCallback((id: string, patch: Partial<ThreadItem>) => {
    setItems((prev) => prev.map((it) => (it.id === id ? { ...it, ...patch } : it)));
  }, []);

  const upsertStage = useCallback((st: Stage) => {
    setStages((prev) => { const next = new Map(prev); next.set(st.id, st); return next; });
  }, []);

  /* ---------------- session handling ---------------- */
  const hydrateSession = useCallback((s: SessionFull) => {
    setSession(s);
    if (s.mode) setMode(s.mode as Mode);
    if (s.model) setModel(s.model);
    const tl = s.timeline || [];
    if (!tl.length) {
      setItems((s.messages || []).map((m) => m.role === 'user'
        ? { kind: 'user' as const, id: uid('u'), text: m.content, mode: m.mode }
        : { kind: 'assistant' as const, id: uid('a'), text: m.content }));
      return;
    }
    // Chronological replay: merge messages + timeline by timestamp so tools
    // and edits appear BETWEEN the turns that produced them (previously all
    // messages rendered first, then all tool cards appended at the end).
    type Stamped = { ts: number; seq: number; make: () => ThreadItem | null };
    let restoredTestOut: string[] | null = null;
    const stamped: Stamped[] = [];
    let seq = 0;
    for (const m of s.messages || []) {
      stamped.push({ ts: m.ts || 0, seq: seq++, make: () => m.role === 'user'
        ? { kind: 'user', id: uid('u'), text: m.content, mode: m.mode }
        : { kind: 'assistant', id: uid('a'), text: m.content } });
    }
    const toolById = new Map<string, ThreadItem>();
    const proposedByStage = new Map<string, ThreadItem>();
    for (const e of tl) {
      const ts = typeof e.ts === 'number' ? e.ts : 0;
      if (e.type === 'tool-start') {
        const it: ThreadItem = { kind: 'tool', id: String(e.id || uid('tool')), name: String(e.name || ''), summary: String(e.name || ''), args: (e.args as Record<string, unknown>) || {}, status: 'running' };
        toolById.set(it.id, it);
        stamped.push({ ts, seq: seq++, make: () => it });
      } else if (e.type === 'tool-end') {
        const it = toolById.get(String(e.id));
        if (it) { it.status = e.denied ? 'denied' : 'ok'; it.resultPreview = String(e.resultPreview || ''); }
      } else if (e.type === 'edit-proposed') {
        const sid = String(e.stageId || '');
        const it: ThreadItem = { kind: 'edit-proposed', id: uid('ep'), stageId: sid, path: String(e.path || ''), tool: String(e.tool || ''), add: Number(e.add || 0), del: Number(e.del || 0), stageStatus: 'pending' };
        proposedByStage.set(sid, it);
        stamped.push({ ts, seq: seq++, make: () => it });
      } else if (e.type === 'edit-applied') {
        const sid = String(e.stageId || '');
        const appliedStatus = e.status === 'partial' ? 'partial' : 'applied';
        const prior = proposedByStage.get(sid);
        if (prior) prior.stageStatus = appliedStatus;
        stamped.push({ ts, seq: seq++, make: () => ({ kind: 'edit', id: uid('ed'), stageId: sid, path: String(e.path || ''), add: Number(e.add || 0), del: Number(e.del || 0), stageStatus: appliedStatus }) });
      } else if (e.type === 'edit-rejected') {
        const sid = String(e.stageId || '');
        const prior = proposedByStage.get(sid);
        if (prior) prior.stageStatus = 'rejected';
        else stamped.push({ ts, seq: seq++, make: () => ({ kind: 'note', id: uid('n'), text: 'ÃƒÂ¢Ã…â€œÃ¢â‚¬â€ Rejected staged edit: ' + String(e.path || ''), status: 'err' }) });
      } else if (e.type === 'approval-decided') {
        if (e.decision === 'rejected' && e.stageId) {
          const prior = proposedByStage.get(String(e.stageId));
          if (prior) prior.stageStatus = 'rejected';
        }
        stamped.push({ ts, seq: seq++, make: () => ({ kind: 'note', id: uid('n'), text: 'approval ' + String(e.decision || '') + (e.path ? ': ' + String(e.path) : ''), status: (e.decision === 'rejected' || e.decision === 'timeout') ? 'err' : 'ok' }) });
      } else if (e.type === 'memory-suggestion') {
        stamped.push({ ts, seq: seq++, make: () => ({ kind: 'mem-suggest', id: uid('ms'), text: String(e.text || '') }) });
      } else if (e.type === 'run-error') {
        stamped.push({ ts, seq: seq++, make: () => ({ kind: 'note', id: uid('n'), text: 'ÃƒÂ¢Ã…Â¡Ã‚Â  ' + String(e.error || 'run failed'), status: 'err' }) });
      } else if (e.type === 'run-start') {
        if (e.permissionNote) stamped.push({ ts, seq: seq++, make: () => ({ kind: 'note', id: uid('n'), text: '⚠ ' + String(e.permissionNote), status: 'err' }) });
        if (e.requestedMode) stamped.push({ ts, seq: seq++, make: () => ({ kind: 'note', id: uid('n'), text: 'Mode "' + String(e.requestedMode) + '" not recognized — running as ' + String(e.mode || 'agent') }) });
      } else if (e.type === 'run-aborted') {
        stamped.push({ ts, seq: seq++, make: () => ({ kind: 'note', id: uid('n'), text: 'Run stopped.', status: 'err' }) });
      } else if (e.type === 'swarm-worktree-error') {
        stamped.push({ ts, seq: seq++, make: () => ({ kind: 'note', id: uid('n'), text: '⚠ worker ' + String(e.index) + ' worktree failed: ' + String(e.error || ''), status: 'err' }) });
      } else if (e.type === 'orch-worktree-error') {
        stamped.push({ ts, seq: seq++, make: () => ({ kind: 'note', id: uid('n'), text: '⚠ orchestrator worktree failed: ' + String(e.error || ''), status: 'err' }) });
      } else if (e.type === 'swarm-start') {
        stamped.push({ ts, seq: seq++, make: () => ({ kind: 'note', id: uid('n'), text: 'Swarm starting: ' + String(e.count || '') + ' workers' + (e.git ? ' (git worktrees)' : ' (shared checkout)') + (e.permissionNote ? ' — ' + String(e.permissionNote) : ''), status: e.permissionNote ? 'err' : undefined }) });
      } else if (e.type === 'swarm-plan') {
        const tasks = (e.tasks as { title: string }[]) || [];
        stamped.push({ ts, seq: seq++, make: () => ({ kind: 'note', id: uid('n'), text: 'ÃƒÂ°Ã…Â¸Ã‚ÂÃ‚Â Swarm plan: ' + tasks.map((t) => t.title).join(' Ãƒâ€šÃ‚Â· ') }) });
      } else if (e.type === 'swarm-task-done') {
        stamped.push({ ts, seq: seq++, make: () => ({ kind: 'swarm-worker', id: uid('sw'), workerIndex: Number(e.index || 0), workerTitle: String(e.title || ''), status: e.ok ? 'ok' : 'err', cancelled: !!e.cancelled, text: e.text ? String(e.text).slice(0, 600) : (e.cancelled ? 'cancelled by user' : '') }) });
      } else if (e.type === 'swarm-summary' || e.type === 'orch-summary') {
        stamped.push({ ts, seq: seq++, make: () => ({ kind: 'summary', id: uid('sum'), text: String(e.text || '') }) });
      } else if (e.type === 'swarm-review') {
        const review = e.review as { workers?: { title: string; branch: string | null; changedFiles: string[] | null; unavailable: boolean; mergeCommand?: string }[]; conflicts?: { path: string; workers: number[] }[]; note?: string } | undefined;
        stamped.push({ ts, seq: seq++, make: () => {
          const lines = ['ÃƒÂ°Ã…Â¸Ã‚ÂÃ‚Â Swarm merge review ÃƒÂ¢Ã¢â€šÂ¬Ã¢â‚¬Â review each branch before merging:'];
          for (const w of review?.workers || []) {
            const files = w.unavailable ? '(git unavailable here)' : w.changedFiles ? '(' + w.changedFiles.length + ' changed: ' + w.changedFiles.slice(0, 6).join(', ') + (w.changedFiles.length > 6 ? 'ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦' : '') + ')' : '(no worktree)';
            lines.push('ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¢ ' + w.title + ' ÃƒÂ¢Ã¢â‚¬Â Ã¢â‚¬â„¢ ' + (w.branch || '(shared checkout)') + ' ' + files + (w.mergeCommand ? '\n  `' + w.mergeCommand + '`' : ''));
          }
          for (const c of review?.conflicts || []) lines.push('ÃƒÂ¢Ã…Â¡Ã‚Â  Conflict risk: ' + c.path + ' touched by workers ' + c.workers.join(', ') + ' ÃƒÂ¢Ã¢â€šÂ¬Ã¢â‚¬Â merge carefully');
          if (review?.note) lines.push(review.note);
          return { kind: 'summary', id: uid('sum'), text: lines.join('\n') };
        } });
      } else if (e.type === 'orch-plan') {
        const stagesList = (e.stages as { title: string }[]) || [];
        stamped.push({ ts, seq: seq++, make: () => ({ kind: 'note', id: uid('n'), text: 'ÃƒÂ°Ã…Â¸Ã…Â½Ã‚Â¼ Orchestrator stages: ' + stagesList.map((s) => s.title).join(' ÃƒÂ¢Ã¢â‚¬Â Ã¢â‚¬â„¢ ') + (e.permissionNote ? ' — ' + String(e.permissionNote) : '') }) });
      } else if (e.type === 'orch-stage-start') {
        stamped.push({ ts, seq: seq++, make: () => ({ kind: 'note', id: uid('n'), text: '▶ stage ' + String(e.index) + ': ' + String(e.title || '') }) });
      } else if (e.type === 'orch-stage-done') {
        stamped.push({ ts, seq: seq++, make: () => ({ kind: 'note', id: uid('n'), text: (e.ok ? 'ÃƒÂ¢Ã…â€œÃ¢â‚¬Å“' : 'ÃƒÂ¢Ã…â€œÃ¢â‚¬â€') + ' stage ' + String(e.index) + ' ' + String(e.title || ''), status: e.ok ? 'ok' : 'err' }) });
      } else if (e.type === 'test-result') {
        const tr = { code: Number(e.code), command: String(e.command || '') };
        if (!restoredTestOut) restoredTestOut = [];
        restoredTestOut.push('[agent run_tests] exit ' + tr.code + ' — ' + tr.command);
        stamped.push({ ts, seq: seq++, make: () => ({ kind: 'note', id: uid('n'), text: (tr.code === 0 ? '✓ tests passed' : '✗ tests failed (exit ' + tr.code + ')') + ' — ' + (tr.command || 'npm test'), status: tr.code === 0 ? 'ok' : 'err' }) });
      } else if (e.type === 'run-done') {
        stamped.push({ ts, seq: seq++, make: () => {
          const v = e.verify as { allOk?: boolean; checks?: { path: string; ok: boolean; problem?: string }[] } | undefined;
          const cf = (e.changedFiles as string[]) || [];
          let text = '✓ run finished · ' + (((e.usage as { total_tokens?: number }) || {}).total_tokens || 0) + ' tok';
          if (cf.length) text += '\nChanged: ' + cf.join(', ');
          if (v && v.checks && v.checks.length) text += '\nVerify: ' + (v.allOk ? 'all checks passed' : v.checks.filter((c) => !c.ok).map((c) => c.path + ' (' + (c.problem || 'failed') + ')').join('; '));
          if ((e as { turnLimitReached?: boolean }).turnLimitReached) text += '\nTurn limit reached — stopped mid-work; applied edits stand, follow-up may be needed.';
          return { kind: 'note' as const, id: uid('n'), text, status: 'ok' as const };
        } });
      }
      // context-built / turn markers / summary records are inspector data, not thread items
    }
    stamped.sort((a, b) => a.ts - b.ts || a.seq - b.seq);
    const restored: ThreadItem[] = [];
    for (const s2 of stamped) { const it = s2.make(); if (it) restored.push(it); }
    // Any tool still 'running' was cancelled mid-flight ÃƒÂ¢Ã¢â€šÂ¬Ã¢â‚¬Â mark it interrupted,
    // never leave a restored session spinning forever.
    for (const it of restored) if (it.kind === 'tool' && it.status === 'running') it.status = 'err';
    setItems(restored);
    if (restoredTestOut && restoredTestOut.length) setTestOut((prev) => prev + '\\n' + restoredTestOut!.join('\\n'));
  }, []);

  const ensureSession = useCallback(async (): Promise<SessionFull | null> => {
    if (session) return session;
    try {
      const r = await api<{ session: SessionFull }>('/api/sessions', { method: 'POST', body: JSON.stringify({ title: 'Session ' + new Date().toLocaleTimeString(), mode, model }) });
      setSession(r.session);
      loadSessions();
      return r.session;
    } catch (e) { toast('Session: ' + (e as Error).message); return null; }
  }, [session, mode, model, toast, loadSessions]);

  const openSession = useCallback(async (id: string) => {
    try {
      const r = await api<{ session: SessionFull }>('/api/sessions/' + encodeURIComponent(id));
      hydrateSession(r.session);
      toast('Opened session: ' + r.session.title);
    } catch (e) { toast((e as Error).message); }
  }, [hydrateSession, toast]);

  const newSession = useCallback(async () => {
    try {
      const r = await api<{ session: SessionFull }>('/api/sessions', { method: 'POST', body: JSON.stringify({ title: 'Session ' + new Date().toLocaleTimeString(), mode, model }) });
      setSession(r.session);
      setItems([]);
      loadSessions();
      promptRef.current?.focus();
    } catch (e) { toast((e as Error).message); }
  }, [mode, model, toast, loadSessions]);

  const forkSession = useCallback(async (withWorktree: boolean) => {
    if (!session) { toast('No active session to fork'); return; }
    try {
      const r = await api<{ session: SessionFull }>('/api/sessions/' + encodeURIComponent(session.id) + '/fork', { method: 'POST', body: JSON.stringify({ worktree: withWorktree, title: session.title + ' (fork)' }) });
      hydrateSession(r.session);
      loadSessions();
      if (withWorktree && r.session.worktree) { toast('Forked into worktree ' + r.session.worktree.path); loadWorkspace(); }
      else toast('Forked session (history + timeline copied)');
    } catch (e) { toast('Fork failed: ' + (e as Error).message); }
  }, [session, toast, hydrateSession, loadSessions, loadWorkspace]);

  /* ---------------- runs ---------------- */
  const resolveApproval = useCallback(async (decision: 'now' | 'stage' | 'reject') => {
    const a = pendingApprovals[0];
    if (!a) return;
    setPendingApprovals((prev) => prev.slice(1));
    const approved = decision === 'now' ? true : decision === 'stage' ? 'stage' : false;
    try { await api('/api/approvals', { method: 'POST', body: JSON.stringify({ id: a.id, approved }) }); }
    catch (e) { toast((e as Error).message); }
  }, [pendingApprovals, toast]);

  const sendPrompt = useCallback(async (textOverride?: string) => {
    const text = (textOverride != null ? textOverride : prompt).trim();
    if (!text) return;
    if (running) { toast('A run is already in progress'); return; }
    setPrompt('');
    setLastPrompt(text);
    const sess = await ensureSession();
    setRunning(true);
    pushItem({ kind: 'user', id: uid('u'), text, mode: MODE_LABELS[mode] + (engine === 'cli' ? ' Ãƒâ€šÃ‚Â· CLI' : '') });
    const tab = activeTab;
    const snapshot = tab ? {
      filePath: tab.path,
      content: tab.content,
      selection: attachSel || undefined,
    } : (attachFile ? { filePath: attachFile, content: undefined } : null);
    if (attachFile && !tab) {
      // attach a file not currently open: fetch its content for context
      try {
        const f = await api<{ content?: string }>('/api/files?path=' + encodeURIComponent(attachFile));
        if (snapshot) snapshot.content = f.content;
      } catch { /* ignore */ }
    }
    try {
      const r = await api<{ runId: string }>('/api/runs', {
        method: 'POST',
        body: JSON.stringify({ engine, mode, prompt: text, model, sessionId: sess?.id, snapshot, preferResponses, maxTurns: mode === 'plan' ? 12 : 25 }),
      });
      setActiveRunId(r.runId);
      pushItem({ kind: 'note', id: uid('n'), text: 'ÃƒÂ¢Ã¢â‚¬â€œÃ‚Â¶ run ' + r.runId + ' Ãƒâ€šÃ‚Â· ' + engine + ' Ãƒâ€šÃ‚Â· ' + MODE_LABELS[mode] + (model ? ' Ãƒâ€šÃ‚Â· ' + model : '') + (engine === 'cli' ? ' (CLI requires --yolo for edits)' : '') });
    } catch (e) {
      setRunning(false);
      pushItem({ kind: 'note', id: uid('n'), text: 'ÃƒÂ¢Ã…Â¡Ã‚Â  ' + (e as Error).message, status: 'err' });
    }
  }, [prompt, running, engine, mode, model, preferResponses, activeTab, attachFile, attachSel, ensureSession, pushItem, toast]);

  const stopRun = useCallback(async () => {
    if (!activeRunId) return;
    try { await api('/api/runs/cancel', { method: 'POST', body: JSON.stringify({ runId: activeRunId }) }); } catch { /* ignore */ }
    pushItem({ kind: 'note', id: uid('n'), text: 'StoppingÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦', status: 'err' });
  }, [activeRunId, pushItem]);

  // Retry/resume: re-run the last prompt in the same session (history incl.
  // timeline is already persisted; compaction bounds what is resent).
  const retryLast = useCallback(async () => {
    if (!lastPrompt || running) return;
    pushItem({ kind: 'note', id: uid('n'), text: 'ÃƒÂ¢Ã¢â‚¬Â Ã‚Â» retrying last promptÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦' });
    await sendPrompt(lastPrompt);
  }, [lastPrompt, running, sendPrompt, pushItem]);

  /* ---------------- stage actions ---------------- */
  const applyStage = useCallback(async (stageId: string, hunks?: number[]) => {
    try {
      const endpoint = hunks ? '/api/stages/' + stageId + '/apply-hunks' : '/api/stages/' + stageId + '/apply';
      const r = await api<{ stage: Stage }>(endpoint, { method: 'POST', body: JSON.stringify(hunks ? { hunks } : {}) });
      upsertStage(r.stage);
      setReviewStageId(null);
      toast('Applied ' + r.stage.path);
      loadGit(); loadStages();
      if (tabs.some((t) => t.path === r.stage.path)) {
        const f = await api<{ content?: string }>('/api/files?path=' + encodeURIComponent(r.stage.path)).catch(() => null);
        if (f?.content != null) mutateTab(r.stage.path, (x) => ({ ...x, content: f.content as string, saved: f.content as string, dirty: false }));
      }
    } catch (e) { toast('Apply failed: ' + (e as Error).message); }
  }, [upsertStage, loadGit, loadStages, tabs, mutateTab, toast]);

  const rejectStage = useCallback(async (stageId: string) => {
    try {
      const r = await api<{ stage: Stage }>('/api/stages/' + stageId + '/reject', { method: 'POST', body: JSON.stringify({}) });
      upsertStage(r.stage);
      setReviewStageId(null);
      toast('Rejected ' + r.stage.path);
      loadStages();
    } catch (e) { toast((e as Error).message); }
  }, [upsertStage, loadStages, toast]);

  const openReview = useCallback((st: Stage) => {
    setReviewStageId(st.id);
    setReviewHunksSel(new Set(st.hunks.map((_, i) => i)));
  }, []);

  const restoreCheckpoint = useCallback(async (id: string) => {
    if (!confirm('Restore checkpoint ' + id + '? Files will revert to their pre-run state.')) return;
    try { const r = await api<{ restored: string[] }>('/api/checkpoints/' + id + '/restore', { method: 'POST', body: JSON.stringify({}) }); toast('Restored: ' + r.restored.join(', ')); loadGit(); loadWorkspace(); }
    catch (e) { toast((e as Error).message); }
  }, [loadGit, loadWorkspace, toast]);

  /* ---------------- context inspector ---------------- */
  const refreshInspect = useCallback(async () => {
    try {
      const tab = activeTab;
      const r = await api<{ inspect: ContextInspect }>('/api/context/inspect', {
        method: 'POST',
        body: JSON.stringify({ prompt: prompt || '(preview)', snapshot: tab ? { filePath: tab.path, content: tab.content, selection: attachSel || undefined } : null }),
      });
      setInspect(r.inspect);
    } catch { /* ignore */ }
  }, [activeTab, prompt, attachSel]);

  /* ---------------- memory actions ---------------- */
  const addMemory = useCallback(async () => {
    const text = memDraft.trim();
    if (!text) return;
    try {
      await api('/api/memory', { method: 'POST', body: JSON.stringify({ scope: memScope, text, tags: memTags.split(',').map((s) => s.trim()).filter(Boolean) }) });
      setMemDraft(''); setMemTags('');
      loadMemory();
      toast('Memory saved (' + memScope + ')');
    } catch (e) { toast((e as Error).message); }
  }, [memDraft, memTags, memScope, loadMemory, toast]);

  const saveMemoryEdit = useCallback(async (id: string) => {
    try { await api('/api/memory/' + id, { method: 'PUT', body: JSON.stringify({ text: memEditText }) }); setMemEditing(null); loadMemory(); }
    catch (e) { toast((e as Error).message); }
  }, [memEditText, loadMemory, toast]);

  const forgetMemory = useCallback(async (id: string) => {
    if (!confirm('Forget this memory item?')) return;
    try { await api('/api/memory/' + id, { method: 'DELETE' }); loadMemory(); } catch (e) { toast((e as Error).message); }
  }, [loadMemory, toast]);

  /* ---------------- telegram (Settings surface) ---------------- */
  const tgNewPairing = useCallback(async () => {
    try {
      const r = await api<{ code?: string; error?: string }>('/api/telegram/pairing', { method: 'POST', body: JSON.stringify({ action: 'new-pairing' }) });
      if (r.code) { setTgCode(r.code); toast('Pairing code: ' + r.code); }
      else toast(r.error || 'Telegram not enabled ÃƒÂ¢Ã¢â€šÂ¬Ã¢â‚¬Â set TELEGRAM_BOT_TOKEN');
      loadTelegram();
    } catch (e) { toast((e as Error).message); }
  }, [loadTelegram, toast]);

  const tgNotify = useCallback(async () => {
    try { const r = await api<{ sent?: number }>('/api/telegram/pairing', { method: 'POST', body: JSON.stringify({ action: 'notify', text: 'ÃƒÂ°Ã…Â¸Ã¢â‚¬ÂÃ¢â‚¬Â Test ping from Command Code' }) }); toast(r.sent ? 'Ping sent to ' + r.sent + ' chat(s)' : 'No paired chats'); }
    catch (e) { toast((e as Error).message); }
  }, [toast]);

  const tgUnpairAll = useCallback(async () => {
    if (!confirm('Unpair all Telegram chats?')) return;
    try { await api('/api/telegram/pairing', { method: 'POST', body: JSON.stringify({ action: 'unpair-all' }) }); loadTelegram(); } catch (e) { toast((e as Error).message); }
  }, [loadTelegram, toast]);

  /* ---------------- data export / wipe ---------------- */
  const exportData = useCallback(async () => {
    // Fetch (not a bare anchor) so the token header rides along when
    // CC_UI_TOKEN is configured ÃƒÂ¢Ã¢â€šÂ¬Ã¢â‚¬Â an anchor download would 401 silently.
    try {
      const token = getApiToken();
      const res = await fetch('/api/data/export', { headers: token ? { 'X-CC-Token': token } : {} });
      if (!res.ok) throw new Error('HTTP ' + res.status + ' ÃƒÂ¢Ã¢â€šÂ¬Ã¢â‚¬Â check the local API token in Settings ÃƒÂ¢Ã¢â‚¬Â Ã¢â‚¬â„¢ Safety');
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'command-code-export.json';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 4000);
      toast('Exported sessions + memory + suggestions (no secrets included)');
    } catch (e) { toast('Export failed: ' + (e as Error).message); }
  }, [toast]);

  const wipeData = useCallback(async (scope: 'sessions' | 'memory-project' | 'all') => {
    const label = scope === 'all' ? 'ALL sessions, memory (project + user), suggestions, and Telegram pairing/audit' : scope === 'sessions' ? 'all sessions in this workspace' : 'project memory in this workspace';
    if (!confirm('Delete ' + label + '? This cannot be undone. Export first if unsure.')) return;
    try {
      const r = await api<{ wiped: string[]; errors?: { scope: string; error: string }[] }>('/api/data/wipe', { method: 'POST', body: JSON.stringify({ confirm: 'WIPE', scope }) });
      const errs = r.errors || [];
      toast('Wiped: ' + (r.wiped || []).join(', ') + (errs.length ? ' Ãƒâ€šÃ‚Â· ÃƒÂ¢Ã…Â¡Ã‚Â  failed: ' + errs.map((e) => e.scope + ' (' + e.error + ')').join(', ') : ''));
      if (scope === 'sessions' || scope === 'all') { setSession(null); setItems([]); loadSessions(); }
      if (scope !== 'sessions') loadMemory();
      if (scope === 'all') { loadSuggestions(); loadTelegram(); }
    } catch (e) { toast((e as Error).message); }
  }, [loadSessions, loadMemory, loadSuggestions, loadTelegram, toast]);

  /* ---------------- search ---------------- */
  const runSearch = useCallback(async (q: string) => {
    if (!q.trim()) { setSearchResults([]); setSearchTruncated(0); return; }
    try {
      if (searchMode === 'files') {
        const r = await api<{ results: string[]; truncated?: boolean; scanned?: number }>('/api/files/search?q=' + encodeURIComponent(q));
        setSearchTruncated(r.truncated ? (r.results || []).length : 0);
        setSearchResults((r.results || []).map((p) => ({ path: p })));
      } else {
        const r = await api<{ results: { path: string; line: number; text: string }[]; truncated?: boolean; scanned?: number }>('/api/files/grep?q=' + encodeURIComponent(q));
        setSearchTruncated(r.truncated ? (r.results || []).length : 0);
        setSearchResults(r.results || []);
      }
    } catch { /* ignore */ }
  }, [searchMode]);

  /* ---------------- tests ---------------- */
  const runTests = useCallback(async () => {
    setTestRunning(true);
    setTestOut('Running npm testÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦\n');
    setLayoutPart({ bottomOpen: true, bottomTab: 'tests' });
    try {
      const r = await api<{ code: number; stdout: string; stderr: string }>('/api/tests/run', { method: 'POST', body: JSON.stringify({}) });
      setTestOut((r.stdout || '') + (r.stderr ? '\n[stderr]\n' + r.stderr : '') + '\n[exit ' + r.code + ']');
    } catch (e) { setTestOut('error: ' + (e as Error).message); }
    setTestRunning(false);
  }, [setLayoutPart]);

  /* ---------------- open folder ---------------- */
  const openFolderByPath = useCallback(async (p: string) => {
    try {
      const w = await api<{ root: string; tree: TreeNode[]; treeTruncated?: boolean }>('/api/workspace', { method: 'POST', body: JSON.stringify({ path: p }) });
      setRoot(w.root); setTree(w.tree || []); setTreeTruncated(!!w.treeTruncated);
      setTabs([]); setActivePath(null); setSession(null); setItems([]);
      for (const n of w.tree || []) if (n.dir) setExpanded((prev) => ({ ...prev, [n.path]: true }));
      loadGit(); loadSessions(); loadMemory(); loadStages();
      toast('Workspace ÃƒÂ¢Ã¢â‚¬Â Ã¢â‚¬â„¢ ' + w.root);
    } catch (e) { toast((e as Error).message); }
  }, [loadGit, loadSessions, loadMemory, loadStages, toast]);

  const pickFolder = useCallback(async () => {
    if (window.ccDesktop?.isDesktop) {
      const picked = await window.ccDesktop.pickFolder().catch(() => null);
      if (picked) openFolderByPath(picked);
      return;
    }
    const p = window.prompt('Absolute path to folder:', root || '');
    if (p) openFolderByPath(p);
  }, [root, openFolderByPath]);

  /* ---------------- events ---------------- */
  const assistantIdRef = useRef<string | null>(null);
  const toolIdsRef = useRef<Map<string, string>>(new Map());

  useEffect(() => {
    connectEvents(() => {
      setServerDown(false);
      // (Re)connect resync: frames can be lost from the replay ring
      // (500-frame rotation during a long streaming run) or emitted while
      // this tab was closed. Re-fetch authoritative snapshots on every
      // (re)open: pending approvals (run blocks forever otherwise),
      // pending stages (review cards), git status, and the run registry
      // (adopt a live run so Stop/status stay honest; clear stale running).
      void (async () => {
        try {
          const r = await api<{ approvals: ApprovalRequest[] }>('/api/approvals/list');
          const serverList = r.approvals || [];
          setPendingApprovals((prev) => {
            const ids = new Set(serverList.map((a) => a.id));
            const kept = prev.filter((p) => ids.has(p.id));
            const have = new Set(kept.map((p) => p.id));
            return [...kept, ...serverList.filter((a) => !have.has(a.id))];
          });
        } catch { /* offline ÃƒÂ¢Ã¢â€šÂ¬Ã¢â‚¬Â next reconnect retries */ }
        void loadStages();
        void loadGit();
        void loadSuggestions();
        void loadSessions();
        void loadMemory();
        void loadCheckpoints();
        void loadProblems();
        void loadTelegram();
        void loadCatalogs();
        try {
          const r = await api<{ runs: { runId: string; startedAt: number | null; idleMs: number }[] }>('/api/runs/list');
          const serverRuns = (r.runs || []).map((x) => (typeof x === 'string' ? { runId: x, startedAt: null, idleMs: 0 } : x));
          setActiveRunId((cur) => {
            if (!serverRuns.length) { if (cur) setRunning(false); return null; }
            const byStart = [...serverRuns].sort((a, b) => (a.startedAt || 0) - (b.startedAt || 0));
            const adopted = serverRuns.some((x) => x.runId === cur) ? cur : byStart[byStart.length - 1].runId;
            const adoptedRec = serverRuns.find((x) => x.runId === adopted);
            if (adoptedRec && adoptedRec.idleMs > 5 * 60 * 1000) toast('⚠ Reattached to a run idle for ' + Math.round(adoptedRec.idleMs / 60000) + ' min — it may be stuck; Cancel stops it');
            if (adopted && adopted !== cur) setRunning(true);
            return adopted;
          });
        } catch { /* offline ÃƒÂ¢Ã¢â€šÂ¬Ã¢â‚¬Â next reconnect retries */ }
      })();
    });
    const off = onEvent((raw) => {
      const e = raw as unknown as Record<string, unknown>;
      const type = String(e.type || '');
      if (type === 'workspace-changed') { loadWorkspace(); return; }
      if (type === 'file-changed') {
        // Another client (tab/window/shell) mutated files: revalidate the
        // affected tab by hash (clean ÃƒÂ¢Ã¢â‚¬Â Ã¢â‚¬â„¢ refresh, dirty ÃƒÂ¢Ã¢â‚¬Â Ã¢â‚¬â„¢ warn) and refresh
        // git state. Our own saves self-echo harmlessly (hashes match).
        const pth = typeof e.path === 'string' ? e.path : null;
        if (pth) void revalidateTabs(pth);
        loadGit();
        loadWorkspace();
        return;
      }
      if (type !== 'agent-event') return;
      const runId = String(e.runId || '');
      const mine = !activeRunId || runId === activeRunId || !runId;
      switch (String(e.type)) {
        case 'run-start': {
          assistantIdRef.current = uid('a');
          toolIdsRef.current = new Map();
          pushItem({ kind: 'assistant', id: assistantIdRef.current, text: '', status: 'running' });
          if (e.permissionNote) pushItem({ kind: 'note', id: uid('n'), text: 'ÃƒÂ¢Ã…Â¡Ã‚Â  ' + String(e.permissionNote), status: 'err' });
          if (e.requestedMode) pushItem({ kind: 'note', id: uid('n'), text: 'Mode "' + String(e.requestedMode) + '" not recognized ÃƒÂ¢Ã¢â€šÂ¬Ã¢â‚¬Â running as ' + String(e.mode || 'agent') });
          break;
        }
        case 'provider-route': {
          if (mine) pushItem({ kind: 'note', id: uid('n'), text: 'ÃƒÂ¢Ã¢â‚¬Â¡Ã‚Â¢ ' + String(e.provider || '') + '/' + String(e.endpoint || '') + ' Ãƒâ€šÃ‚Â· ' + String(e.model || '') });
          break;
        }
        case 'edit-rejected': {
          // Stage-linked rejections patch their card in AgentThread; the
          // fallback note is thread noise from other runs — gate on mine.
          if (mine) pushItem({ kind: 'note', id: uid('n'), text: 'ÃƒÂ¢Ã…â€œÃ¢â‚¬â€ Rejected staged edit: ' + String(e.path || '') });
          break;
        }
        case 'turn-start': {
          if (mine) pushItem({ kind: 'note', id: uid('n'), text: '— turn ' + String(e.turn || '') + ' —' });
          break;
        }
        case 'swarm-plan-start': {
          pushItem({ kind: 'note', id: uid('n'), text: '🐝 Planning swarm tasks…' });
          break;
        }
        case 'orch-plan-start': {
          pushItem({ kind: 'note', id: uid('n'), text: '🧭 Planning orchestrator stages…' });
          break;
        }
        case 'swarm-start': {
          pushItem({ kind: 'note', id: uid('n'), text: 'ÃƒÂ°Ã…Â¸Ã‚ÂÃ‚Â Swarm starting: ' + String(e.count || '') + ' workers' + (e.git ? ' (git worktrees)' : ' (shared checkout ÃƒÂ¢Ã¢â€šÂ¬Ã¢â‚¬Â not a git repo)') + (e.permissionNote ? ' — ' + String(e.permissionNote) : '') });
          break;
        }
        case 'swarm-worktree-error': {
          pushItem({ kind: 'note', id: uid('n'), text: 'ÃƒÂ¢Ã…Â¡Ã‚Â  worker ' + String(e.index) + ' worktree failed: ' + String(e.error || ''), status: 'err' });
          break;
        }
        case 'orch-worktree-error': {
          pushItem({ kind: 'note', id: uid('n'), text: 'ÃƒÂ¢Ã…Â¡Ã‚Â  orchestrator worktree failed: ' + String(e.error || ''), status: 'err' });
          break;
        }
        case 'token': {
          if (!assistantIdRef.current) { assistantIdRef.current = uid('a'); pushItem({ kind: 'assistant', id: assistantIdRef.current, text: '', status: 'running' }); }
          const aid = assistantIdRef.current;
          setItems((prev) => prev.map((it) => (it.id === aid ? { ...it, text: (it.text || '') + String(e.text || '') } : it)));
          break;
        }
        case 'tool-start': {
          const tid = String(e.id || uid('tool'));
          const itemId = uid('tool');
          toolIdsRef.current.set(tid, itemId);
          pushItem({ kind: 'tool', id: itemId, name: String(e.name || ''), summary: String(e.summary || e.name || ''), args: (e.args as Record<string, unknown>) || {}, status: 'running' });
          break;
        }
        case 'tool-end': {
          const itemId = toolIdsRef.current.get(String(e.id));
          if (itemId) patchItem(itemId, { status: e.denied ? 'denied' : 'ok', resultPreview: String(e.resultPreview || '') });
          break;
        }
        case 'edit-proposed': {
          const st: Stage = {
            id: String(e.stageId), runId: runId || null, path: String(e.path || ''), tool: String(e.tool || ''),
            delete: !!e.delete, before: String(e.before || ''), after: String(e.after || ''),
            hunks: (e.hunks as DiffHunk[]) || [], add: Number(e.add || 0), del: Number(e.del || 0),
            status: 'pending', createdAt: Date.now(), decidedAt: null,
          };
          upsertStage(st);
          pushItem({ kind: 'edit-proposed', id: uid('ep'), stageId: st.id, path: st.path, tool: st.tool, hunks: st.hunks, before: st.before, after: st.after, add: st.add, del: st.del });
          loadStages();
          break;
        }
        case 'edit': {
          const stageId = String(e.stageId || '');
          setStages((prev) => {
            const next = new Map(prev);
            const ex = next.get(stageId);
            if (ex) next.set(stageId, { ...ex, status: 'applied', decidedAt: Date.now() });
            return next;
          });
          pushItem({ kind: 'edit', id: uid('ed'), stageId, path: String(e.path || ''), tool: String(e.tool || ''), hunks: (e.hunks as DiffHunk[]) || [], before: String(e.before || ''), after: String(e.after || ''), add: Number(e.add || 0), del: Number(e.del || 0) });
          loadGit();
          if (e.path && tabs.some((t) => t.path === e.path)) {
            mutateTab(String(e.path), (x) => ({ ...x, content: String(e.after || ''), saved: String(e.after || ''), dirty: false }));
          }
          break;
        }
        case 'approval-request': {
          const req: ApprovalRequest = {
            id: String(e.id), runId: runId || null, kind: (e.kind as 'edit' | 'bash') || 'edit',
            path: e.path as string | undefined, before: e.before as string | undefined,
            after: e.after as string | undefined, command: e.command as string | undefined,
            stageId: e.stageId as string | undefined, tool: e.tool as string | undefined, delete: !!e.delete,
            deadline: (typeof e.deadline === 'number' ? e.deadline : null),
          };
          setPendingApprovals((prev) => (prev.some((p) => p.id === req.id) ? prev : [...prev, req]));
          break;
        }
        case 'approval-resolved': {
          setPendingApprovals((prev) => prev.filter((p) => p.id !== String(e.id)));
          if (String(e.decision || '') === 'timeout') {
            pushItem({ kind: 'note', id: uid('n'), text: '⏰ Approval timed out — nothing was applied or run. Send a new message to continue.', status: 'err' });
          }
          break;
        }
        case 'approval-risk': {
          const risk = e.risk as ApprovalRequest['risk'];
          if (risk) setPendingApprovals((prev) => prev.map((p) => (p.id === String(e.id) ? { ...p, risk } : p)));
          break;
        }
        case 'context-built': {
          if (mine) setInspect(e.inspect as ContextInspect);
          break;
        }
        case 'memory-suggestion': {
          pushItem({ kind: 'mem-suggest', id: uid('ms'), text: String(e.text || '') });
          void loadSuggestions();
          break;
        }
        case 'session-summary-updated': {
          if (mine) pushItem({ kind: 'note', id: uid('n'), text: 'ÃƒÂ°Ã…Â¸Ã‚Â§Ã‚Â  Session summary refreshed (covers ' + String(e.coversCount || '?') + ' earlier turns)' });
          break;
        }
        case 'run-summary': {
          const files = (e.changedFiles as string[]) || [];
          const verify = e.verify as { checks?: { path: string; ok: boolean; problem?: string }[]; allOk?: boolean; pendingStages?: number; testCommand?: string | null; note?: string } | undefined;
          let text = 'Turns: ' + String(e.turns || '') + ' Ãƒâ€šÃ‚Â· Tokens: ' + (((e.usage as { total_tokens?: number }) || {}).total_tokens || 0) + (files.length ? '\nChanged: ' + files.join(', ') : '\nNo files changed.');
          if (verify) {
            const bad = (verify.checks || []).filter((c) => !c.ok);
            text += '\nVerify: ' + (verify.allOk ? 'ÃƒÂ¢Ã…â€œÃ¢â‚¬Å“ all changed files OK' : 'ÃƒÂ¢Ã…Â¡Ã‚Â  ' + bad.map((c) => c.path + ' (' + (c.problem || 'check failed') + ')').join(', '));
            if (verify.pendingStages) text += '\nÃƒÂ¢Ã‚ÂÃ‚Â³ ' + verify.pendingStages + ' staged edit(s) still pending review';
            if (verify.note) text += '\nNext: ' + verify.note;
          }
          if ((e as { turnLimitReached?: boolean }).turnLimitReached) text += '\nTurn limit reached (' + String(e.turns || '') + ') — the run stopped mid-work; applied edits stand, but follow-up may be needed.';
          pushItem({ kind: 'summary', id: uid('sum'), text });
          break;
        }
        case 'test-result': {
          pushItem({ kind: 'note', id: uid('n'), text: (Number(e.code) === 0 ? 'ÃƒÂ¢Ã…â€œÃ¢â‚¬Å“ tests passed' : 'ÃƒÂ¢Ã…â€œÃ¢â‚¬â€ tests failed (exit ' + String(e.code) + ')') + ' ÃƒÂ¢Ã¢â€šÂ¬Ã¢â‚¬Â ' + String(e.command || 'npm test'), status: Number(e.code) === 0 ? 'ok' : 'err' });
          if (mine) setLayoutPart({ bottomOpen: true, bottomTab: 'tests' });
          setTestOut((prev) => prev + '\n[agent run_tests] exit ' + String(e.code) + ' ÃƒÂ¢Ã¢â€šÂ¬Ã¢â‚¬Â ' + String(e.command || ''));
          break;
        }
        case 'run-done': {
          // Terminal state is per-run: a worker's run-done must not flip the
          // lead UI idle, patch its bubble, or fire its notification.
          if (mine) {
            if (e.usage) setUsage(e.usage as { total_tokens?: number });
            if (assistantIdRef.current) patchItem(assistantIdRef.current, { status: 'ok' });
            setRunning(false);
            if (window.ccDesktop?.isDesktop) { void window.ccDesktop.notify('Run finished').catch(() => {}); }
          }
          loadGit(); loadCheckpoints(); loadStages();
          break;
        }
        case 'run-error': {
          if (mine) {
            pushItem({ kind: 'note', id: uid('n'), text: 'ÃƒÂ¢Ã…Â¡Ã‚Â  ' + String(e.error || 'run failed') + (e.errorCode ? ' [' + String(e.errorCode) + ']' : ''), status: 'err' });
            setRunning(false);
            if (window.ccDesktop?.isDesktop) { void window.ccDesktop.notify('Run failed').catch(() => {}); }
          }
          break;
        }
        case 'run-aborted': {
          if (mine) {
            pushItem({ kind: 'note', id: uid('n'), text: 'Run stopped.', status: 'err' });
            setRunning(false);
          }
          break;
        }
        case 'checkpoint-created': {
          loadCheckpoints();
          break;
        }
        case 'swarm-plan': {
          const tasks = (e.tasks as { title: string }[]) || [];
          pushItem({ kind: 'note', id: uid('n'), text: 'ÃƒÂ°Ã…Â¸Ã‚ÂÃ‚Â Swarm plan: ' + tasks.map((t) => t.title).join(' Ãƒâ€šÃ‚Â· ') });
          break;
        }
        case 'swarm-task-start': {
          pushItem({ kind: 'swarm-worker', id: 'swarm-' + String(e.index) + '-' + runId, workerIndex: Number(e.index), workerTitle: String(e.title || ''), workerRunId: runId + ':w' + String(e.index), status: 'running' });
          break;
        }
        case 'swarm-task-done': {
          const wid = 'swarm-' + String(e.index) + '-' + runId;
          patchItem(wid, { status: e.ok ? 'ok' : 'err', cancelled: !!e.cancelled, text: e.text ? String(e.text).slice(0, 600) : (e.cancelled ? 'cancelled by user' : '') });
          loadGit();
          break;
        }
        case 'swarm-summary': {
          pushItem({ kind: 'summary', id: uid('sum'), text: String(e.text || '') });
          break;
        }
        case 'swarm-review': {
          const review = e.review as { workers?: { title: string; branch: string | null; changedFiles: string[] | null; unavailable: boolean; mergeCommand?: string }[]; conflicts?: { path: string; workers: number[] }[]; note?: string } | undefined;
          const lines = ['ÃƒÂ°Ã…Â¸Ã‚ÂÃ‚Â Swarm merge review ÃƒÂ¢Ã¢â€šÂ¬Ã¢â‚¬Â review each branch before merging:'];
          for (const w of review?.workers || []) {
            const files = w.unavailable ? '(git unavailable here)' : w.changedFiles ? '(' + w.changedFiles.length + ' changed: ' + w.changedFiles.slice(0, 6).join(', ') + (w.changedFiles.length > 6 ? 'ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦' : '') + ')' : '(no worktree)';
            lines.push('ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¢ ' + w.title + ' ÃƒÂ¢Ã¢â‚¬Â Ã¢â‚¬â„¢ ' + (w.branch || '(shared checkout)') + ' ' + files + (w.mergeCommand ? '\n  `' + w.mergeCommand + '`' : ''));
          }
          for (const c of review?.conflicts || []) {
            lines.push('ÃƒÂ¢Ã…Â¡Ã‚Â  Conflict risk: ' + c.path + ' touched by workers ' + c.workers.join(', ') + ' ÃƒÂ¢Ã¢â€šÂ¬Ã¢â‚¬Â merge carefully');
          }
          if (review?.note) lines.push(review.note);
          pushItem({ kind: 'summary', id: uid('sum'), text: lines.join('\n') });
          break;
        }
        case 'orch-plan': {
          const stagesList = (e.stages as { title: string }[]) || [];
          pushItem({ kind: 'note', id: uid('n'), text: 'ÃƒÂ°Ã…Â¸Ã…Â½Ã‚Â¼ Orchestrator stages: ' + stagesList.map((s) => s.title).join(' ÃƒÂ¢Ã¢â‚¬Â Ã¢â‚¬â„¢ ') + (e.permissionNote ? ' — ' + String(e.permissionNote) : '') });
          break;
        }
        case 'orch-stage-start': {
          pushItem({ kind: 'note', id: uid('n'), text: 'ÃƒÂ¢Ã¢â‚¬â€œÃ‚Â¶ stage ' + String(e.index) + ': ' + String(e.title || '') });
          break;
        }
        case 'orch-stage-done': {
          pushItem({ kind: 'note', id: uid('n'), text: (e.ok ? 'ÃƒÂ¢Ã…â€œÃ¢â‚¬Å“' : 'ÃƒÂ¢Ã…â€œÃ¢â‚¬â€') + ' stage ' + String(e.index) + ' ' + String(e.title || ''), status: e.ok ? 'ok' : 'err' });
          loadGit();
          break;
        }
        case 'orch-summary': {
          pushItem({ kind: 'summary', id: uid('sum'), text: String(e.text || '') });
          break;
        }
        case 'cli-text': {
          if (!assistantIdRef.current) { assistantIdRef.current = uid('a'); pushItem({ kind: 'assistant', id: assistantIdRef.current, text: '', status: 'running' }); }
          const aid = assistantIdRef.current;
          setItems((prev) => prev.map((it) => (it.id === aid ? { ...it, text: (it.text || '') + '\n' + String(e.text || '') } : it)));
          break;
        }
        case 'cli-result': {
          if (e.finalText && assistantIdRef.current) patchItem(assistantIdRef.current, { text: String(e.finalText) });
          if (e.subtype === 'error') pushItem({ kind: 'note', id: uid('n'), text: 'CLI error: ' + String(e.error || ''), status: 'err' });
          break;
        }
        default:
          break;
      }
      void mine;
    });
    return off;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeRunId]);

  /* ---------------- boot ---------------- */
  useEffect(() => {
    loadWorkspace(); loadStatus(); loadModels(); loadSessions(); loadStages(); loadCheckpoints(); loadMemory(); loadSuggestions(); loadProblems(); loadGit();
    loadTelegram();
    loadCatalogs();
    const last = (() => { try { return localStorage.getItem('ccui.lastFile'); } catch { return null; } })();
    if (last) openFile(last).catch(() => {});
    setTimeout(() => promptRef.current?.focus(), 350);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (window.ccDesktop?.isDesktop) {
      const offToast = window.ccDesktop.onToast((msg) => toast(msg));
      const offHotkey = window.ccDesktop.onHotkey((name) => {
        if (name === 'palette') { setPaletteSel(0); setPaletteOpen(true); }
        if (name === 'terminal') setLayoutPart({ bottomOpen: true, bottomTab: 'terminal' });
      });
      return () => { offToast?.(); offHotkey?.(); };
    }
  }, [toast, setLayoutPart]);

  // refresh context inspector when prompt/open-file changes (debounced)
  useEffect(() => {
    const t = window.setTimeout(() => { void refreshInspect(); }, 500);
    return () => window.clearTimeout(t);
  }, [refreshInspect]);

  /* ---------------- keyboard ---------------- */
  const cycleTab = useCallback((dir: 1 | -1) => {
    if (!tabs.length) return;
    const idx = tabs.findIndex((t) => t.path === activePath);
    const next = tabs[(idx + dir + tabs.length) % tabs.length];
    if (next) setActivePath(next.path);
  }, [tabs, activePath]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const mod = e.ctrlKey || e.metaKey;
      if (mod && e.key.toLowerCase() === 'k') { e.preventDefault(); if (!paletteOpen) setPaletteSel(0); setPaletteOpen((v) => !v); }
      else if (mod && e.key.toLowerCase() === 's') { e.preventDefault(); void saveActive(); }
      else if (mod && e.key === '`') { e.preventDefault(); setLayoutPart({ bottomOpen: !layout.bottomOpen, bottomTab: 'terminal' }); }
      else if (mod && e.key.toLowerCase() === 'p') { e.preventDefault(); setLayoutPart({ activity: 'explorer', sidebarOpen: true }); setTimeout(() => document.getElementById('treeSearchInput')?.focus(), 60); }
      else if (mod && e.key.toLowerCase() === 'b') { e.preventDefault(); setLayoutPart({ sidebarOpen: !layout.sidebarOpen }); }
      else if (mod && e.key === 'Tab') {
        e.preventDefault();
        cycleTab(e.shiftKey ? -1 : 1);
      }
      else if (mod && /^[1-6]$/.test(e.key)) {
        e.preventDefault();
        const views: ActivityView[] = ['explorer', 'search', 'git', 'sessions', 'memory', 'settings'];
        setLayoutPart({ activity: views[Number(e.key) - 1], sidebarOpen: true });
      }
      else if (e.key === 'Escape') { setPaletteOpen(false); setMoreOpen(false); }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [saveActive, layout.bottomOpen, layout.sidebarOpen, setLayoutPart, tabs, activePath]);

  /* ---------------- resize handling ---------------- */
  const dragRef = useRef<{ kind: 'sidebar' | 'agent' | 'bottom'; startX: number; startY: number; startW: number; startH: number } | null>(null);
  const onHandleDown = (kind: 'sidebar' | 'agent' | 'bottom') => (e: React.MouseEvent) => {
    e.preventDefault();
    dragRef.current = {
      kind, startX: e.clientX, startY: e.clientY,
      startW: kind === 'sidebar' ? layout.sidebarWidth : kind === 'agent' ? layout.agentWidth : layout.bottomHeight,
      startH: layout.bottomHeight,
    };
    const move = (ev: MouseEvent) => {
      const d = dragRef.current;
      if (!d) return;
      if (d.kind === 'sidebar') setLayoutPart({ sidebarWidth: Math.max(170, Math.min(520, d.startW + (ev.clientX - d.startX))) });
      else if (d.kind === 'agent') setLayoutPart({ agentWidth: Math.max(280, Math.min(760, d.startW - (ev.clientX - d.startX))) });
      else setLayoutPart({ bottomHeight: Math.max(110, Math.min(520, d.startH - (ev.clientY - d.startY))) });
    };
    const up = () => {
      dragRef.current = null;
      document.removeEventListener('mousemove', move);
      document.removeEventListener('mouseup', up);
    };
    document.addEventListener('mousemove', move);
    document.addEventListener('mouseup', up);
  };
  // Keyboard resize for separators (WAI-ARIA window splitter pattern):
  // arrows move 10px (Shift = 40px), Home/End jump to min/max.
  const onHandleKey = (kind: 'sidebar' | 'agent' | 'bottom') => (e: React.KeyboardEvent) => {
    const step = e.shiftKey ? 40 : 10;
    const cur = kind === 'sidebar' ? layout.sidebarWidth : kind === 'agent' ? layout.agentWidth : layout.bottomHeight;
    const clamp = (v: number) => kind === 'sidebar' ? Math.max(170, Math.min(520, v)) : kind === 'agent' ? Math.max(280, Math.min(760, v)) : Math.max(110, Math.min(520, v));
    let next: number | null = null;
    if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') next = clamp(cur - step);
    else if (e.key === 'ArrowRight' || e.key === 'ArrowUp') next = clamp(cur + step);
    else if (e.key === 'Home') next = clamp(kind === 'sidebar' ? 170 : kind === 'agent' ? 280 : 110);
    else if (e.key === 'End') next = clamp(kind === 'sidebar' ? 520 : kind === 'agent' ? 760 : 520);
    if (next == null) return;
    e.preventDefault();
    if (kind === 'sidebar') setLayoutPart({ sidebarWidth: next });
    else if (kind === 'agent') setLayoutPart({ agentWidth: next });
    else setLayoutPart({ bottomHeight: next });
  };

  /* ---------------- render helpers ---------------- */
  const reviewStage = reviewStageId ? stages.get(reviewStageId) : undefined;

  const renderTree = (nodes: TreeNode[], depth = 0): React.ReactNode => nodes.map((n) => {
    const open = expanded[n.path] ?? n.dir;
    const gitCode = git?.repo ? git.files?.find((f) => f.path === n.path)?.code : undefined;
    const tab = tabs.find((t) => t.path === n.path);
    const hide = treeFilter && !n.path.toLowerCase().includes(treeFilter.toLowerCase()) && !(n.children || []).some((c) => c.path.toLowerCase().includes(treeFilter.toLowerCase()));
    if (hide && !n.dir) return null;
    return (
      <React.Fragment key={n.path}>
        <div className={'row' + (n.path === activePath ? ' active' : '')} style={{ paddingLeft: 6 + depth * 2 }} onClick={() => {
          if (n.dir) setExpanded((p) => ({ ...p, [n.path]: !open }));
          else void openFile(n.path);
        }} onContextMenu={(e) => {
          e.preventDefault();
          if (n.dir) {
            const choice = window.prompt('Folder "' + n.path + '" ÃƒÂ¢Ã¢â€šÂ¬Ã¢â‚¬Â type "file" for a new file inside, or "folder" for a new subfolder (Cancel to abort):', 'file');
            if (!choice) return;
            const c = choice.trim().toLowerCase();
            if (c === 'folder') {
              const name = window.prompt('New folder path (relative):', n.path + '/new-folder');
              if (!name) return;
              void (async () => { try { await api('/api/files/mkdir', { method: 'POST', body: JSON.stringify({ path: name.trim() }) }); loadWorkspace(); toast('Created folder ' + name.trim()); } catch (err) { toast((err as Error).message); } })();
            } else if (c === 'file') {
              const name = window.prompt('New file path (relative):', n.path + '/untitled.txt');
              if (!name) return;
              void (async () => { try { await api('/api/files/write', { method: 'POST', body: JSON.stringify({ path: name.trim(), content: '', createOnly: true }) }); loadWorkspace(); void openFile(name.trim()); } catch (err) { toast((err as Error).message); } })();
            }
            return;
          }
          const act = window.prompt('File "' + n.path + '" ÃƒÂ¢Ã¢â€šÂ¬Ã¢â‚¬Â type "rename" to move/rename, or "delete" to remove it (Cancel to abort):', 'rename');
          if (!act) return;
          const a = act.trim().toLowerCase();
          if (a === 'delete') {
            if (!confirm('Delete ' + n.path + '? This cannot be undone (git can restore tracked files).')) return;
            void (async () => { try { await api('/api/files/delete', { method: 'POST', body: JSON.stringify({ path: n.path }) }); loadWorkspace(); toast('Deleted ' + n.path); } catch (err) { toast((err as Error).message); } })();
            return;
          }
          if (a !== 'rename') return;
          const to = window.prompt('Rename / move to (workspace-relative path):', n.path);
          if (!to || to.trim() === n.path) return;
          const dest = to.trim();
          void (async () => {
            try {
              await api('/api/files/move', { method: 'POST', body: JSON.stringify({ from: n.path, to: dest }) });
              // re-key the open tab (if any) to the new path
              mutateTab(n.path, (x) => ({ ...x, path: dest }));
              setActivePath((cur) => (cur === n.path ? dest : cur));
              loadWorkspace();
              toast('Moved ' + n.path + ' ÃƒÂ¢Ã¢â‚¬Â Ã¢â‚¬â„¢ ' + dest);
            } catch (err) { toast((err as Error).message); }
          })();
        }}>
          <span className="chev">{n.dir ? (open ? 'ÃƒÂ¢Ã¢â‚¬â€œÃ‚Â¾' : 'ÃƒÂ¢Ã¢â‚¬â€œÃ‚Â¸') : ''}</span>
          <span className="ico">{n.dir ? 'ÃƒÂ°Ã…Â¸Ã¢â‚¬Å“Ã‚Â' : fileIcon(n.name)}</span>
          <span>{n.name}</span>
          {tab?.dirty && <span className="dirty-dot">ÃƒÂ¢Ã¢â‚¬â€Ã‚Â</span>}
          {gitCode && <span className="gitcode">{gitCode.trim() || 'M'}</span>}
        </div>
        {n.dir && open && <div className="kids">{renderTree(n.children || [], depth + 1)}</div>}
      </React.Fragment>
    );
  });

  const paletteCommands = useMemo(() => {
    const list: { label: string; hint: string; run: () => void }[] = [
      { label: 'New session', hint: 'session', run: () => { void newSession(); } },
      { label: 'Fork session (history)', hint: 'session', run: () => { void forkSession(false); } },
      { label: 'Fork session (worktree)', hint: 'session', run: () => { void forkSession(true); } },
      { label: 'Switch to Plan mode', hint: 'mode', run: () => setMode('plan') },
      { label: 'Switch to Agent mode', hint: 'mode', run: () => setMode('agent') },
      { label: 'Switch to YOLO mode', hint: 'mode', run: () => setMode('yolo') },
      { label: 'Switch to Swarm mode', hint: 'mode', run: () => setMode('swarm') },
      { label: 'Switch to Orchestrator mode', hint: 'mode', run: () => setMode('orchestrator') },
      { label: 'Toggle engine (API ÃƒÂ¢Ã¢â‚¬Â¡Ã¢â‚¬Å¾ CLI)', hint: 'run', run: () => setEngine((e) => (e === 'api' ? 'cli' : 'api')) },
      { label: 'Save file', hint: 'Ctrl+S', run: () => { void saveActive(); } },
      { label: 'Toggle terminal panel', hint: 'view', run: () => setLayoutPart({ bottomOpen: !layout.bottomOpen, bottomTab: 'terminal' }) },
      { label: 'Toggle sidebar', hint: 'view', run: () => setLayoutPart({ sidebarOpen: !layout.sidebarOpen }) },
      { label: 'Run tests (npm test)', hint: 'tests', run: () => { void runTests(); } },
      { label: 'Open Settings (Telegram, providers, memory)', hint: 'view', run: () => setLayoutPart({ activity: 'settings', sidebarOpen: true }) },
      { label: 'Explain open file', hint: 'agent', run: () => { if (!activeTab) { toast('Open a file first, then run this'); return; } void sendPrompt('Explain this file: what it does, key flows, and any risks.'); } },
      { label: 'Review recent changes', hint: 'agent', run: () => { void sendPrompt('Review the recent changes in this workspace (git diff / git status): summarize, flag bugs and risks.'); } },
    ];
    return list;
  }, [newSession, forkSession, saveActive, layout.bottomOpen, layout.sidebarOpen, runTests, sendPrompt, setLayoutPart]);

  useEffect(() => {
    if (!paletteOpen) return;
    const t = window.setTimeout(() => {
      if (!paletteQuery.trim()) { setPaletteFiles([]); return; }
      api<{ results: string[] }>('/api/files/search?q=' + encodeURIComponent(paletteQuery)).then((r) => setPaletteFiles((r.results || []).slice(0, 8))).catch(() => {});
    }, 180);
    return () => window.clearTimeout(t);
  }, [paletteOpen, paletteQuery]);

  const cycleMode = () => {
    const order: Mode[] = ['plan', 'agent', 'yolo'];
    const i = order.indexOf(mode);
    setMode(order[(i + 1) % order.length]);
  };

  /* ---------------- sidebar views ---------------- */
  const renderSidebar = () => {
    const act = layout.activity;
    if (!layout.sidebarOpen || !act) return null;
    if (act === 'explorer') {
      return (
        <div className="panel-body">
          <div className="tree-search"><input id="treeSearchInput" value={treeFilter} onChange={(e) => setTreeFilter(e.target.value)} placeholder="Filter filesÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ (Ctrl+P)" aria-label="Filter files" /></div>
          {treeTruncated && <div className="git-empty" title="The explorer shows at most 4000 entries / 12 levels deep">Ã¢Å¡Â  Tree truncated (4000 entries / depth limit) Ã¢â‚¬â€ use Search to find deeper files</div>}
          <div className="tree">{tree.length ? renderTree(tree) : <div className="git-empty">No files. Open a folder to get started.</div>}</div>
        </div>
      );
    }
    if (act === 'search') {
      return (
        <div className="panel-body">
          <div className="tree-search" style={{ display: 'flex', gap: 6 }}>
            <input value={searchQ} onChange={(e) => setSearchQ(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') void runSearch(searchQ); }} placeholder="SearchÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦" aria-label="Search query" style={{ flex: 1 }} />
            <button className="mini-btn" onClick={() => setSearchMode(searchMode === 'files' ? 'grep' : 'files')} title="Toggle files/content">{searchMode === 'files' ? 'Files' : 'Grep'}</button>
            <button className="mini-btn primary" onClick={() => void runSearch(searchQ)}>Go</button>
          </div>
          <div className="search-results">
            {searchResults.map((r, i) => (
              <div key={i} className="sr-item" onClick={() => void openFile(r.path)}>
                <span className="sr-path">{r.path}{r.line ? ':' + r.line : ''}</span>
                {r.text && <span className="sr-line">{r.text}</span>}
              </div>
            ))}
            {!searchResults.length && <div className="git-empty">Search files by name, or switch to Grep for content. Press Enter.</div>}
            {!!searchTruncated && <div className="git-empty">Only the first {searchTruncated} matches are shown — the scan was capped. Refine the query or path for completeness.</div>}
          </div>
        </div>
      );
    }
    if (act === 'git') {
      if (!git?.repo) return <div className="panel-body"><div className="git-empty">{git?.unavailable ? ('ÃƒÂ¢Ã…Â¡Ã‚Â  ' + (git.error || 'git unavailable in this environment')) : (<>Not a git repository. <button className="mini-btn" onClick={async () => { try { const g = await api<GitStatus>('/api/git', { method: 'POST', body: JSON.stringify({ action: 'init' }) }); setGit(g); } catch (e) { toast((e as Error).message); } }}>git init</button></>)}</div></div>;
      return (
        <div className="panel-body">
          <div className="tb-branch" style={{ padding: '2px 6px 8px' }}>ÃƒÂ¢Ã…Â½Ã¢â‚¬Â¡ {git.branch} Ãƒâ€šÃ‚Â· {git.files?.length || 0} changed</div>
          {(git.files || []).map((f) => (
            <div key={f.path} className="git-file" onClick={() => void openFile(f.path)}>
              <span className="code">{f.code.trim() || 'M'}</span><span>{f.path}</span>
              <span className="acts">
                <button onClick={async (e) => { e.stopPropagation(); try { await api('/api/git', { method: 'POST', body: JSON.stringify({ action: 'add', path: f.path }) }); loadGit(); } catch (err) { toast((err as Error).message); } }}>stage</button>
                <button onClick={async (e) => { e.stopPropagation(); if (confirm('Revert ' + f.path + '?')) { try { await api('/api/git', { method: 'POST', body: JSON.stringify({ action: 'checkout', path: f.path }) }); loadGit(); } catch (err) { toast((err as Error).message); } } }}>revert</button>
              </span>
            </div>
          ))}
          {!(git.files || []).length && <div className="git-empty">Working tree clean.</div>}
          <div className="git-commit-row">
            <input id="commitMsgInput" placeholder="Commit messageÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦" aria-label="Commit message" />
            <button className="mini-btn primary" onClick={async () => { const el = document.getElementById('commitMsgInput') as HTMLInputElement | null; try { await api('/api/git', { method: 'POST', body: JSON.stringify({ action: 'commit', message: el?.value || 'Command Code edit' }) }); toast('Committed'); loadGit(); } catch (e) { toast((e as Error).message); } }}>Commit all</button>
          </div>
          <div className="git-log">{(git.log || []).map((l) => <div key={l.hash + l.message}><span className="h">{l.hash}</span> {l.message}</div>)}</div>
          {checkpoints.length > 0 && (
            <div style={{ marginTop: 12 }}>
              <div className="panel-head" style={{ paddingLeft: 2 }}>CHECKPOINTS</div>
              {checkpoints.slice(0, 6).map((c) => (
                <div key={c.id} className="git-file"><span>{c.id}</span><span className="dim small">{new Date(c.createdAt).toLocaleTimeString()}</span><span className="acts"><button onClick={() => void restoreCheckpoint(c.id)}>restore</button></span></div>
              ))}
            </div>
          )}
        </div>
      );
    }
    if (act === 'sessions') {
      return (
        <div className="panel-body">
          {!sessions.length && <div className="git-empty">No sessions yet. Start one from the composer.</div>}
          {sessions.map((s) => (
            <div key={s.id} className={'session-item' + (session?.id === s.id ? ' active' : '')} onClick={() => void openSession(s.id)}>
              <div className="st">
                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }} title="Double-click to rename" onDoubleClick={(e) => { e.stopPropagation(); const t = window.prompt('Session title:', s.title); if (t && t.trim() && t.trim() !== s.title) { void (async () => { try { await api('/api/sessions/' + s.id + '/rename', { method: 'POST', body: JSON.stringify({ title: t.trim() }) }); loadSessions(); if (session?.id === s.id) setSession((cur) => (cur ? { ...cur, title: t.trim() } : cur)); } catch (err) { toast((err as Error).message); } })(); } }}>{s.title}</span>
                {s.parentId && <span className="fork-badge">ÃƒÂ¢Ã¢â‚¬ËœÃ†â€™ fork</span>}
                <button className="pin-btn" title={s.pinned ? 'Unpin' : 'Pin'} onClick={async (e) => { e.stopPropagation(); try { await api('/api/sessions/' + s.id + '/pin', { method: 'POST', body: JSON.stringify({ pinned: !s.pinned }) }); loadSessions(); } catch { /* ignore */ } }}>{s.pinned ? 'ÃƒÂ°Ã…Â¸Ã¢â‚¬Å“Ã…â€™' : 'ÃƒÂ°Ã…Â¸Ã¢â‚¬Å“Ã‚Â'}</button>
                <button className="pin-btn" title="Delete session" onClick={async (e) => { e.stopPropagation(); if (!confirm('Delete session "' + s.title + '"? This cannot be undone.')) return; try { await api('/api/sessions/' + s.id, { method: 'DELETE' }); if (session?.id === s.id) { setSession(null); setItems([]); } loadSessions(); } catch (err) { toast((err as Error).message); } }}>ÃƒÂ¢Ã…â€œÃ¢â‚¬Â¢</button>
              </div>
              <div className="sm">{MODE_LABELS[s.mode] || s.mode} Ãƒâ€šÃ‚Â· {s.msgCount} msgs{s.timelineCount ? ' Ãƒâ€šÃ‚Â· ' + s.timelineCount + ' timeline' : ''} Ãƒâ€šÃ‚Â· {new Date(s.updatedAt).toLocaleString()}</div>
            </div>
          ))}
        </div>
      );
    }
    if (act === 'memory') {
      return (
        <div className="panel-body">
          <div className="mem-add">
            <textarea value={memDraft} onChange={(e) => setMemDraft(e.target.value)} placeholder="Add an approved fact (project convention, test command, decisionÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦) ÃƒÂ¢Ã¢â€šÂ¬Ã¢â‚¬Â never secrets" aria-label="New memory text" rows={3} />
            <div style={{ display: 'flex', gap: 6 }}>
              <input value={memTags} onChange={(e) => setMemTags(e.target.value)} placeholder="tags, comma separated" aria-label="Memory tags" style={{ flex: 1 }} />
              <select value={memScope} onChange={(e) => setMemScope(e.target.value as 'project' | 'user')} aria-label="Memory scope">
                <option value="project">Project</option>
                <option value="user">User</option>
              </select>
              <button className="mini-btn primary" onClick={() => void addMemory()}>Save</button>
            </div>
            <div className="dim small">The agent may <em>suggest</em> memories ÃƒÂ¢Ã¢â€šÂ¬Ã¢â‚¬Â nothing is saved without you. Retrieval is lexical and budgeted; inspect via ÃƒÂ¢Ã¢â€šÂ¬Ã…â€œContextÃƒÂ¢Ã¢â€šÂ¬Ã‚Â.</div>
          </div>
          {suggestions.length > 0 && (
            <div style={{ marginBottom: 10 }}>
              <div className="panel-head" style={{ paddingLeft: 2 }}>SUGGESTED BY AGENT</div>
              {suggestions.map((s) => (
                <div key={s.id} className="mem-item" style={{ borderColor: '#4a3a14' }}>
                  <div className="mt">{s.text}</div>
                  <div className="ma">
                    <button className="mini-btn primary" onClick={() => void decideSuggestion(s.id, 'approve')}>Approve &amp; save</button>
                    <button className="mini-btn danger" onClick={() => void decideSuggestion(s.id, 'dismiss')}>Dismiss</button>
                  </div>
                </div>
              ))}
            </div>
          )}
          {!memItems.length && <div className="git-empty">No memory yet.</div>}
          {memItems.map((m) => (
            <div key={m.id} className="mem-item">
              {memEditing === m.id ? (
                <>
                  <textarea value={memEditText} onChange={(e) => setMemEditText(e.target.value)} aria-label="Edit memory" />
                  <div className="ma">
                    <button className="mini-btn primary" onClick={() => void saveMemoryEdit(m.id)}>Save</button>
                    <button className="mini-btn" onClick={() => setMemEditing(null)}>Cancel</button>
                  </div>
                </>
              ) : (
                <>
                  <div className="mt">{m.text}</div>
                  <div className="mm">
                    <span>{m.scope}</span><span>Ãƒâ€šÃ‚Â· {m.source}</span>
                    {(m.tags || []).map((t) => <span key={t} className="tag">{t}</span>)}
                    <span>Ãƒâ€šÃ‚Â· {new Date(m.updatedAt).toLocaleDateString()}</span>
                  </div>
                  <div className="ma">
                    <button className="mini-btn" onClick={() => { setMemEditing(m.id); setMemEditText(m.text); }}>Edit</button>
                    <button className="mini-btn danger" onClick={() => void forgetMemory(m.id)}>Forget</button>
                  </div>
                </>
              )}
            </div>
          ))}
        </div>
      );
    }
    // settings
    return (
      <div className="panel-body">
        <div className="set-row">
          <div className="st-title">Providers &amp; data sharing</div>
          <div className="st-desc">Workspace context goes only to the selected provider. Keys come from your environment / CLI login ÃƒÂ¢Ã¢â€šÂ¬Ã¢â‚¬Â never stored here.</div>
          {providers.map((p) => (
            <div key={p.id} className="prov-row"><span>{p.label}</span><span className={p.available ? '' : 'dim'}>{p.available ? 'ÃƒÂ¢Ã…â€œÃ¢â‚¬Å“ available' : 'not configured'}</span></div>
          ))}
          {providers.map((p) => <div key={p.id + '-d'} className="prov-row dest"><span>ÃƒÂ¢Ã¢â‚¬Â Ã‚Â³ sends to</span><span>{p.dataDestination}</span></div>)}
          <label className="set-row" style={{ display: 'flex', gap: 8, alignItems: 'center', cursor: 'pointer' }}>
            <input type="checkbox" checked={preferResponses} onChange={(e) => { setPreferResponses(e.target.checked); try { localStorage.setItem('ccui.preferResponses', e.target.checked ? '1' : '0'); } catch { /* ignore */ } }} />
            <span className="st-desc" style={{ marginTop: 0 }}>Prefer the OpenAI <b>Responses</b> endpoint where the model offers it (verified live; chat completions remains the default). Claude-only models always use <code>/messages</code>.</span>
          </label>
        </div>
        <div className="set-row">
          <div className="st-title">Telegram remote control</div>
          {tg?.enabled ? (
            <>
              <div className="st-desc">Bot {tg.bot ? '@' + tg.bot : ''} Ãƒâ€šÃ‚Â· {tg.chats || 0} paired chat(s){tg.allowYolo ? ' Ãƒâ€šÃ‚Â· YOLO allowed' : ''}</div>
              {!tg.paired && (
                <>
                  <div className="tg-code">{tgCode || 'Ãƒâ€šÃ‚Â·Ãƒâ€šÃ‚Â·Ãƒâ€šÃ‚Â·Ãƒâ€šÃ‚Â·Ãƒâ€šÃ‚Â·Ãƒâ€šÃ‚Â·'}</div>
                  <div className="st-desc">Send <code>/pair {tgCode || '&lt;code&gt;'}</code> to your bot. Single-use, expires soon.</div>
                </>
              )}
              <div style={{ display: 'flex', gap: 6, marginTop: 8, flexWrap: 'wrap' }}>
                <button className="mini-btn" onClick={() => void tgNewPairing()}>New pairing code</button>
                <button className="mini-btn" onClick={() => void tgNotify()}>Send test ping</button>
                {!!tg.paired && <button className="mini-btn danger" onClick={() => void tgUnpairAll()}>Unpair all</button>}
              </div>
              {tgAudit.length > 0 && (
                <div className="st-desc" style={{ marginTop: 8 }}>
                  <b>Recent activity</b> (.cmd-ui/telegram-audit.jsonl):<br />
                  {tgAudit.slice().reverse().map((e, i) => (
                    <span key={i}>{new Date(e.ts).toLocaleTimeString()} Ãƒâ€šÃ‚Â· {e.event}{typeof e.runId === 'string' ? ' ' + e.runId : ''}{typeof e.approved === 'boolean' ? ' ÃƒÂ¢Ã¢â‚¬Â Ã¢â‚¬â„¢ ' + (e.approved ? 'approved' : 'rejected') : ''}<br /></span>
                  ))}
                </div>
              )}
            </>
          ) : (
            <div className="st-desc">Off. Create a bot with <code>@BotFather</code>, set <code>TELEGRAM_BOT_TOKEN</code>, restart the app, then generate a pairing code here.</div>
          )}
        </div>
        <div className="set-row">
          <div className="st-title">Skills &amp; MCP</div>
          <div className="st-desc">Installed skills: {skills ? (skills.installed.length ? skills.installed.join(', ') : 'none') : 'ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦'}<br />MCP servers: {mcp ? (mcp.servers.length ? mcp.servers.join(', ') : 'none configured') : 'ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦'}<br />MCP tool policy: <b>{mcp?.permissions?.default || 'deny'}</b>-by-default{mcp?.tools?.length ? ' Ãƒâ€šÃ‚Â· ' + mcp.tools.length + ' tool(s): ' + mcp.tools.map((t) => t.namespaced + ' [' + t.permission + ']').join(', ') : ''}<br />Manage explicitly via the CLI (Settings never installs silently): <code>cmdc skills add ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦</code></div>
        </div>
        <div className="set-row">
          <div className="st-title">Context inspector</div>
          <div className="st-desc">What will be sent for the next run (live):</div>
          {inspect ? (
            <div className="ctx-inspect" style={{ marginTop: 6 }}>
              <div className="sec"><span>estimated tokens</span><span>{inspect.estimatedTokens} / {inspect.budgetTokens}</span></div>
              {inspect.sections.map((s, i) => <div key={i} className="sec"><span>{s.kind} Ãƒâ€šÃ‚Â· {s.title}</span><span>{s.tokens} tok</span></div>)}
              {inspect.truncated.length > 0 && <div className="sec dim"><span>over budget (truncated): {inspect.truncated.join(', ')}</span></div>}
              {(inspect.excluded || []).length > 0 && <div className="sec" style={{ color: 'var(--warn)' }}><span>withheld: {(inspect.excluded || []).map((x) => x.path + ' (' + x.reason + ')').join(', ')}</span></div>}
              <div className="sec"><span>history messages</span><span>{inspect.historyMessages}</span></div>
            </div>
          ) : <div className="dim small">Type in the composer to previewÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦</div>}
        </div>
        <div className="set-row">
          <div className="st-title">Safety</div>
          <div className="st-desc">API engine: edits are staged for review; shell commands ask first. CLI engine: headless runs need <code>--yolo</code> for edits ÃƒÂ¢Ã¢â€šÂ¬Ã¢â‚¬Â visibly higher risk. YOLO and Accept modes auto-apply edits and shell commands.{status?.riskScoring ? ' Advisory risk scoring (typesafe/jev) is ON ÃƒÂ¢Ã¢â€šÂ¬Ã¢â‚¬Â approval bars show a risk estimate; it never decides for you.' : ' Advisory risk scoring is off (set CC_RISK_SCORING=1 to annotate approvals with a risk estimate).'}</div>
          <div className="st-desc" style={{ marginTop: 6 }}>
            Local API token {status?.authRequired ? <span style={{ color: 'var(--warn)' }}>required by this server</span> : '(not required ÃƒÂ¢Ã¢â€šÂ¬Ã¢â‚¬Â loopback trust)'}. Stored only in this browser; sent as <code>X-CC-Token</code>. When the server sets <code>CC_UI_TOKEN</code>, every mutation plus sensitive reads (event stream, approvals, context preview, export, memory, full sessions) require it.
          </div>
          <div style={{ display: 'flex', gap: 6, marginTop: 6 }}>
            <input type="password" value={apiTokenDraft} onChange={(e) => setApiTokenDraft(e.target.value)} placeholder="CC_UI_TOKEN value" aria-label="Local API token" style={{ flex: 1, background: 'var(--bg2)', border: '1px solid var(--line2)', borderRadius: 6, color: 'var(--tx0)', padding: '5px 8px', fontSize: 12 }} />
            <button className="mini-btn" onClick={saveApiToken}>Save token</button>
          </div>
        </div>
        <div className="set-row">
          <div className="st-title">Your data</div>
          <div className="st-desc">Export sessions + memory + stage/checkpoint metadata as portable JSON (never contains API keys, bot tokens, or file contents from stages), or wipe local app data. Wiping is immediate and cannot be undone ÃƒÂ¢Ã¢â€šÂ¬Ã¢â‚¬Â export first if unsure.</div>
          <div style={{ display: 'flex', gap: 6, marginTop: 8, flexWrap: 'wrap' }}>
            <button className="mini-btn" onClick={exportData}>ÃƒÂ¢Ã‚Â¬Ã¢â‚¬Â¡ Export data (JSON)</button>
            <button className="mini-btn danger" onClick={() => void wipeData('sessions')}>Wipe sessions</button>
            <button className="mini-btn danger" onClick={() => void wipeData('memory-project')}>Wipe project memory</button>
            <button className="mini-btn danger" onClick={() => void wipeData('all')}>Wipe all</button>
          </div>
        </div>
      </div>
    );
  };

  /* ---------------- render ---------------- */
  return (
    <div id="app" onClick={() => { if (moreOpen) setMoreOpen(false); }}>
      {/* top bar */}
      <header id="topbar">
        <div className="tb-left">
          <div className="logo"><span className="logo-mark">&gt;_</span>Command&nbsp;Code</div>
          <div className="tb-project" title={root}>{root ? root.split(/[\\/]/).filter(Boolean).slice(-2).join('/') : 'no workspace'}</div>
          {git?.repo && <div className="tb-branch" title="Git branch">ÃƒÂ¢Ã…Â½Ã¢â‚¬Â¡ {git.branch}</div>}
          <button className="tb-btn" onClick={() => void pickFolder()} title="Open folder as workspace">Open folderÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦</button>
          <button className="tb-btn" onClick={() => { setPaletteSel(0); setPaletteOpen(true); }} title="Command palette (Ctrl+K)">ÃƒÂ¢Ã…â€™Ã‹Å“K</button>
        </div>
        <div className="mode-compact" role="tablist" aria-label="Mode">
          {(['plan', 'agent', 'yolo'] as Mode[]).map((m) => (
            <button key={m} data-mode={m} className={mode === m ? 'on' : ''} onClick={() => setMode(m)} title={MODE_RISK[m]}>{MODE_LABELS[m]}</button>
          ))}
          <div className="more-menu-wrap">
            <button onClick={(e) => { e.stopPropagation(); setMoreOpen(!moreOpen); }} title="More modes & engine">ÃƒÂ¢Ã¢â‚¬Â¹Ã‚Â¯ {(mode === 'swarm' || mode === 'orchestrator') ? MODE_LABELS[mode] : ''}</button>
            {moreOpen && (
              <div className="more-menu" onClick={(e) => e.stopPropagation()}>
                <button onClick={() => { setMode('swarm'); setMoreOpen(false); }}>Swarm <span className="dim">{mode === 'swarm' ? 'ÃƒÂ¢Ã…â€œÃ¢â‚¬Å“' : ''}</span></button>
                <button onClick={() => { setMode('orchestrator'); setMoreOpen(false); }}>Orchestrator <span className="dim">{mode === 'orchestrator' ? 'ÃƒÂ¢Ã…â€œÃ¢â‚¬Å“' : ''}</span></button>
                <div className="sep" />
                <button onClick={() => { setEngine(engine === 'api' ? 'cli' : 'api'); setMoreOpen(false); }}>Engine: {engine.toUpperCase()} ÃƒÂ¢Ã¢â‚¬Â¡Ã¢â‚¬Å¾</button>
                <div className="sep" />
                <button onClick={() => { setLayoutPart({ activity: 'settings', sidebarOpen: true }); setMoreOpen(false); }}>SettingsÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦</button>
              </div>
            )}
          </div>
        </div>
        <div className="tb-right">
          <div className={'run-status' + (running ? ' running' : usage ? ' done' : '')} title={running ? 'Run in progress' : 'Idle'}>
            <span className="dot" />{running ? 'runningÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦' : usage ? (usage.total_tokens || 0) + ' tok' : 'idle'}
          </div>
          <select id="modelSelect" value={model || ''} onChange={(e) => setModel(e.target.value)} title={modelsNote ? 'Model â€” âš  ' + modelsNote : 'Model'} aria-label="Model">
            {models.map((m) => <option key={m.id} value={m.id}>{m.id}{m.sources ? ' Ãƒâ€šÃ‚Â· ' + m.sources.join('+') : ''}</option>)}
          </select>
          <div className={'status-dot ' + (status?.cli?.authenticated ? 'ok' : 'bad')} title={serverDown ? 'Backend server unreachable — run node server.js' : status?.cli?.authenticated ? 'CLI: ' + (status.cli.user || '') : 'not logged in ÃƒÂ¢Ã¢â€šÂ¬Ã¢â‚¬Â run cmdc login'} />
          <span className="status-text">{serverDown ? 'server unreachable' : status?.cli?.authenticated ? (status.cli.user || 'logged in') : 'not logged in'}</span>
          {window.ccDesktop?.isDesktop && <span className="desk-badge">ÃƒÂ°Ã…Â¸Ã¢â‚¬â€œÃ‚Â¥ Desktop</span>}
        </div>
      </header>
      <CommandStrip />
      {serverDown && (
        <div className="server-down-banner" role="alert">
          ⚠ Backend server unreachable — this UI needs the Node server. Run <code>node server.js</code> (port 5173) alongside <code>npm run dev</code>, or open <code>http://127.0.0.1:5173</code> directly. Retrying automatically…
        </div>
      )}

      <div id="workbench">
        {/* activity rail */}
        <nav id="activityRail" aria-label="Activity">
          {([
            ['cockpit', '◈', 'Cockpit'],
            ['explorer', 'ÃƒÂ°Ã…Â¸Ã¢â‚¬â€Ã¢â‚¬Å¡', 'Explorer'],
            ['search', 'ÃƒÂ°Ã…Â¸Ã¢â‚¬ÂÃ…Â½', 'Search'],
            ['git', 'ÃƒÂ¢Ã¢â‚¬ËœÃ†â€™', 'Source Control'],
            ['sessions', 'ÃƒÂ°Ã…Â¸Ã¢â‚¬â„¢Ã‚Â¬', 'Sessions'],
            ['memory', 'ÃƒÂ°Ã…Â¸Ã‚Â§Ã‚Â ', 'Memory'],
          ] as [ActivityView, string, string][]).map(([v, icon, label]) => (
            <button key={v as string} className={'rail-btn' + (layout.activity === v && (v === 'cockpit' || layout.sidebarOpen) ? ' on' : '')} title={label} aria-label={label}
              onClick={() => {
                const active = layout.activity === v && (v === 'cockpit' || layout.sidebarOpen);
                if (active && v === 'cockpit') setLayoutPart({ activity: 'explorer', sidebarOpen: true });
                else setLayoutPart({ activity: active ? null : v, sidebarOpen: active ? false : v !== 'cockpit' });
              }}>
              {icon}
              {v === 'git' && (git?.files?.length || 0) > 0 && <span className="rail-badge">{git!.files!.length}</span>}
            </button>
          ))}
          <div className="rail-spacer" />
          <button className={'rail-btn' + (layout.activity === 'settings' && layout.sidebarOpen ? ' on' : '')} title="Settings" aria-label="Settings"
            onClick={() => setLayoutPart({ activity: layout.activity === 'settings' && layout.sidebarOpen ? null : 'settings', sidebarOpen: !(layout.activity === 'settings' && layout.sidebarOpen) })}>ÃƒÂ¢Ã…Â¡Ã¢â€žÂ¢</button>
        </nav>

        {/* sidebar */}
        {layout.sidebarOpen && layout.activity && (
          <>
            <aside id="sidebar" style={{ width: layout.sidebarWidth, flex: '0 0 ' + layout.sidebarWidth + 'px' }}>
              <div className="panel-head">
                <span>{layout.activity.toUpperCase()}</span>
                <span className="panel-actions">
                  {layout.activity === 'explorer' && (
                    <>
                      <button title="Refresh tree" onClick={() => void loadWorkspace()}>ÃƒÂ¢Ã…Â¸Ã‚Â³</button>
                      <button title="New file" onClick={async () => { const name = window.prompt('New file path (relative):', 'untitled.txt'); if (!name) return; try { await api('/api/files/write', { method: 'POST', body: JSON.stringify({ path: name, content: '', createOnly: true }) }); loadWorkspace(); void openFile(name); } catch (e) { toast((e as Error).message); } }}>ÃƒÂ¯Ã‚Â¼Ã¢â‚¬Â¹</button>
                    </>
                  )}
                  {layout.activity === 'sessions' && <button title="New session" onClick={() => void newSession()}>ÃƒÂ¯Ã‚Â¼Ã¢â‚¬Â¹</button>}
                  <button title="Hide sidebar" onClick={() => setLayoutPart({ sidebarOpen: false })}>ÃƒÂ¢Ã…â€œÃ¢â‚¬Â¢</button>
                </span>
              </div>
              {renderSidebar()}
            </aside>
            <div className="resize-handle" tabIndex={0} onMouseDown={onHandleDown('sidebar')} onKeyDown={onHandleKey('sidebar')} role="separator" aria-orientation="vertical" aria-label="Resize sidebar (arrow keys)" aria-valuenow={layout.sidebarWidth} aria-valuemin={170} aria-valuemax={520} />
          </>
        )}

        {/* center */}
        <section id="centerCol" className={layout.activity === 'cockpit' ? 'cockpit-active' : ''}>
          {layout.activity === 'cockpit' && <CockpitView model={model} />}
          <div className="tabs" role="tablist" aria-label="Open files">
            {tabs.map((t) => (
              <div key={t.path} className={'tab' + (t.path === activePath ? ' active' : '')} role="tab" aria-selected={t.path === activePath} onClick={() => setActivePath(t.path)}>
                <span>{t.path.split('/').pop()}</span>
                {t.dirty && <span className="dot">ÃƒÂ¢Ã¢â‚¬â€Ã‚Â</span>}
                {[...stages.values()].some((s) => s.path === t.path && s.status === 'pending') && <span className="staged-tag">staged</span>}
                <span className="x" title="Close" onClick={(e) => { e.stopPropagation(); closeTab(t.path); }}>ÃƒÂ¢Ã…â€œÃ¢â‚¬Â¢</span>
              </div>
            ))}
            {reviewStage && (
              <div className="tab active" role="tab" aria-selected>
                <span>ÃƒÂ¢Ã¢â‚¬ËœÃ†â€™ {reviewStage.path.split('/').pop()} (review)</span>
                <span className="x" title="Close review" onClick={() => setReviewStageId(null)}>ÃƒÂ¢Ã…â€œÃ¢â‚¬Â¢</span>
              </div>
            )}
            {!tabs.length && !reviewStage && <div className="dim small" style={{ padding: '6px 10px' }}>No file open ÃƒÂ¢Ã¢â€šÂ¬Ã¢â‚¬Â pick one from Explorer or press Ctrl+K</div>}
          </div>

          <div id="editorWrap">
            {reviewStage ? (
              <>
                <div className="diff-banner">
                  <span><strong>{reviewStage.path}</strong> ÃƒÂ¢Ã¢â€šÂ¬Ã¢â‚¬Â staged {reviewStage.delete ? 'deletion' : 'edit'} <span className="dim">(+{reviewStage.add} ÃƒÂ¢Ã‹â€ Ã¢â‚¬â„¢{reviewStage.del})</span></span>
                  <span className="spacer" />
                  <button className="mini-btn primary" onClick={() => void applyStage(reviewStage.id, [...reviewHunksSel])}>Apply selected</button>
                  <button className="mini-btn" onClick={() => void applyStage(reviewStage.id)}>Apply all</button>
                  <button className="mini-btn danger" onClick={() => void rejectStage(reviewStage.id)}>Reject</button>
                  <button className="mini-btn" onClick={() => setReviewStageId(null)}>Back to editor</button>
                </div>
                <div className="diff-scroll">
                  <DiffView path={reviewStage.path} hunks={reviewStage.hunks} selected={reviewHunksSel} onToggleHunk={(i) => setReviewHunksSel((prev) => { const n = new Set(prev); if (n.has(i)) n.delete(i); else n.add(i); return n; })} />
                </div>
              </>
            ) : activeTab ? (
              <>
                {activeTab.readOnly && (
                  <div className="readonly-banner" role="note">
                    🔒 Read-only — file exceeds the 2&nbsp;MB editor cap{activeTab.totalLines ? ' (' + activeTab.totalLines + ' lines; showing first 2000)' : ''}. Editing is disabled here; the agent can still propose edits, or split the file.
                  </div>
                )}
                <CodeEditor
                  tab={activeTab}
                  onChange={(content) => mutateTab(activeTab.path, (x) => ({ ...x, content, dirty: content !== x.saved }))}
                  onCursor={(line, col) => setCursor({ line, col })}
                  onSave={() => { void saveActive(); }}
                />
              </>
            ) : null}
            {!activeTab && !reviewStage && (
              <div className="empty-editor">
                <div className="empty-logo">&gt;_</div>
                <h2>Command Code</h2>
                <p>Open a file from the project tree, or describe a task to the agent ÃƒÂ¢Ã¢â‚¬Â Ã¢â‚¬â„¢</p>
                <p className="dim">Ctrl+K palette Ãƒâ€šÃ‚Â· Ctrl+P files Ãƒâ€šÃ‚Â· Ctrl+` terminal Ãƒâ€šÃ‚Â· Shift+Tab cycle mode</p>
              </div>
            )}
          </div>

          {/* bottom panel */}
          <div className="resize-handle-v" tabIndex={0} onMouseDown={onHandleDown('bottom')} onKeyDown={onHandleKey('bottom')} role="separator" aria-orientation="horizontal" aria-label="Resize bottom panel (arrow keys)" aria-valuenow={layout.bottomHeight} aria-valuemin={110} aria-valuemax={520} />
          <div id="bottomPanel" style={{ height: layout.bottomOpen ? layout.bottomHeight : 'auto' }}>
            <div className="bottom-head">
              {(['terminal', 'problems', 'tests', 'output'] as BottomTab[]).map((t) => (
                <button key={t} className={'bottom-tab' + (layout.bottomTab === t && layout.bottomOpen ? ' on' : '')} onClick={() => setLayoutPart({ bottomTab: t, bottomOpen: true })}>
                  {t.toUpperCase()}{t === 'problems' && problems.length ? ' (' + problems.length + ')' : ''}
                </button>
              ))}
              <span className="spacer" />
              {layout.bottomTab === 'tests' && <button className="mini-btn" onClick={() => void runTests()} disabled={testRunning}>{testRunning ? 'runningÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦' : 'ÃƒÂ¢Ã¢â‚¬â€œÃ‚Â¶ run tests'}</button>}
              <button className="mini-btn" onClick={() => setLayoutPart({ bottomOpen: !layout.bottomOpen })} title="Toggle panel">{layout.bottomOpen ? 'ÃƒÂ¢Ã¢â‚¬â€œÃ‚Â¾' : 'ÃƒÂ¢Ã¢â‚¬â€œÃ‚Â¸'}</button>
            </div>
            {layout.bottomOpen && (
              <div className="bottom-body">
                {layout.bottomTab === 'terminal' && <TerminalView active={layout.bottomOpen} />}
                {layout.bottomTab === 'problems' && (
                  <div className="problems-list">
                    {problems.length ? problems.map((p, i) => (
                      <div key={i} className="problem-row" onClick={() => p.path && void openFile(p.path)}>
                        <span className={'problem-sev ' + p.severity}>{p.severity}</span>
                        <span>{p.path ? p.path + ' ÃƒÂ¢Ã¢â€šÂ¬Ã¢â‚¬Â ' : ''}{p.message}</span>
                      </div>
                    )) : <div className="output-empty">No problems reported. Run tests or ask the agent to verify.</div>}
                  </div>
                )}
                {layout.bottomTab === 'tests' && <div className="test-output">{testOut || 'No test run yet. Press ÃƒÂ¢Ã¢â‚¬â€œÃ‚Â¶ run tests.'}</div>}
                {layout.bottomTab === 'output' && (
                  <div className="test-output">
                    {inspect ? 'Context for next run:\n' + inspect.sections.map((s) => '- ' + s.kind + ' Ãƒâ€šÃ‚Â· ' + s.title + ' (' + s.tokens + ' tok)').join('\n') + ((inspect.excluded || []).length ? '\nWithheld:\n' + (inspect.excluded || []).map((x) => '- ' + x.path + ' (' + x.reason + ')').join('\n') : '') + '\nEstimated: ' + inspect.estimatedTokens + ' / ' + inspect.budgetTokens + ' tok' : 'Output panel: context inspection appears here.'}
                  </div>
                )}
              </div>
            )}
          </div>

          <div id="statusbar">
            <span>{activeTab ? activeTab.path + (activeTab.dirty ? ' ÃƒÂ¢Ã¢â‚¬â€Ã‚Â' : '') : 'ÃƒÂ¢Ã¢â€šÂ¬Ã¢â‚¬Â'}</span>
            <span>{MODE_LABELS[mode]}{mode === 'yolo' ? ' ÃƒÂ¢Ã…Â¡Ã‚Â ' : ''}</span>
            <span>{engine === 'cli' ? 'CLI (cmdc -p)' : 'API (Provider)'}</span>
            <span>Ln {cursor.line}, Col {cursor.col}</span>
            <span className="sb-branch">{git?.repo ? 'ÃƒÂ¢Ã…Â½Ã¢â‚¬Â¡ ' + git.branch : ''}</span>
            <span className="sb-git">{git?.repo ? (git.files?.length || 0) + ' changed' : ''}</span>
            <span className="sb-spacer" />
            <span>{usage ? (usage.total_tokens || 0) + ' tok' : ''}</span>
          </div>
        </section>

        {/* agent pane */}
        {layout.activity !== 'cockpit' && <>
        <div className="resize-handle" tabIndex={0} onMouseDown={onHandleDown('agent')} onKeyDown={onHandleKey('agent')} role="separator" aria-orientation="vertical" aria-label="Resize agent pane (arrow keys)" aria-valuenow={layout.agentWidth} aria-valuemin={280} aria-valuemax={760} />
        <aside id="agentPane" style={{ width: layout.agentWidth, flex: '0 0 ' + layout.agentWidth + 'px' }}>
          <div className="panel-head">
            <span>AGENT</span>
            <span className="panel-actions">
              <button title="Fork session (history)" onClick={() => void forkSession(false)}>ÃƒÂ¢Ã¢â‚¬ËœÃ†â€™ Fork</button>
              <button title="Fork into worktree" onClick={() => void forkSession(true)}>ÃƒÂ°Ã…Â¸Ã…â€™Ã‚Â¿ Worktree</button>
              <button title="Clear view" onClick={() => setItems([])}>Clear</button>
            </span>
          </div>
          <AgentThread
            items={items}
            approval={approval ? { ...approval, detail: approval.kind === 'bash' ? approval.command : approval.path + (approval.delete ? ' (delete)' : '') } : null}
            onApprove={(d) => void resolveApproval(d)}
            onOpenStage={openReview}
            onOpenFile={(p) => void openFile(p)}
            onCancelWorker={(wid) => { void api('/api/runs/cancel-worker', { method: 'POST', body: JSON.stringify({ runId: wid }) }).then(() => toast('Worker cancelled: ' + wid)).catch((err) => toast((err as Error).message)); }}
            stages={stages}
            running={running}
          />
          <div className="composer">
            <div className="ctx-chips">
              {activeTab && (
                <span className="chip">ÃƒÂ°Ã…Â¸Ã¢â‚¬Å“Ã¢â‚¬Å¾ {activeTab.path}{attachSel ? ' Ãƒâ€šÃ‚Â· selection attached' : ''}
                  <button title="Detach" onClick={() => { setAttachSel(''); }}>ÃƒÂ¢Ã…â€œÃ¢â‚¬Â¢</button>
                </span>
              )}
              {attachFile && attachFile !== activeTab?.path && (
                <span className="chip">ÃƒÂ°Ã…Â¸Ã¢â‚¬Å“Ã…Â½ {attachFile}<button title="Detach" onClick={() => setAttachFile(null)}>ÃƒÂ¢Ã…â€œÃ¢â‚¬Â¢</button></span>
              )}
              <span className="chip">{MODE_LABELS[mode]} Ãƒâ€šÃ‚Â· {engine.toUpperCase()}</span>
              {engine === 'cli' && <span className="engine-warn">CLI edits require --yolo (higher risk)</span>}
            </div>
            <textarea
              ref={promptRef}
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); void sendPrompt(); } }}
              rows={3}
              placeholder={mode === 'plan' ? 'Ask for a plan (read-only)ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦' : 'Describe a taskÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦  (Enter to send Ãƒâ€šÃ‚Â· Shift+Enter newline)'}
              aria-label="Task prompt"
            />
            <div className="composer-row">
              <span className="dim small">{MODE_RISK[mode]}</span>
              <button className="mini-btn" title="Attach open file" onClick={() => { if (activeTab) setAttachFile(activeTab.path); }}>ÃƒÂ°Ã…Â¸Ã¢â‚¬Å“Ã…Â½ File</button>
              <button className="mini-btn" title="Attach selection (from editor cursor context)" onClick={() => { setAttachSel('selection ' + cursor.line + ':' + cursor.col); toast('Selection context will be captured from the open file'); }}>ÃƒÂ¢Ã…â€œÃ¢â‚¬Å¡ Selection</button>
              <span className="spacer" />
              {running && <button className="mini-btn danger" onClick={() => void stopRun()}>ÃƒÂ¢Ã¢â‚¬â€œÃ‚Â  Stop</button>}
              {!running && lastPrompt && <button className="mini-btn" onClick={() => void retryLast()} title="Re-run the last prompt in this session">ÃƒÂ¢Ã¢â‚¬Â Ã‚Â» Retry</button>}
              <button className="mini-btn primary" onClick={() => void sendPrompt()} disabled={running}>Send ÃƒÂ¢Ã‚ÂÃ…Â½</button>
            </div>
          </div>
        </aside>
        </>}
      </div>

      {/* palette */}
      {paletteOpen && (() => {
        const cmds = paletteCommands.filter((c) => !paletteQuery || c.label.toLowerCase().includes(paletteQuery.toLowerCase()));
        const total = cmds.length + paletteFiles.length;
        const clampSel = total ? Math.min(paletteSel, total - 1) : 0;
        const activate = (idx: number) => {
          if (idx < cmds.length) { setPaletteOpen(false); cmds[idx].run(); }
          else { const p = paletteFiles[idx - cmds.length]; if (p) { setPaletteOpen(false); void openFile(p); } }
        };
        return (
        <div className="palette" onClick={(e) => { if ((e.target as HTMLElement).id === 'palette') setPaletteOpen(false); }}>
          <div className="palette-box">
            <input id="paletteInput" autoFocus value={paletteQuery} onChange={(e) => { setPaletteQuery(e.target.value); setPaletteSel(0); }}
              onKeyDown={(e) => {
                if (e.key === 'Escape') setPaletteOpen(false);
                else if (e.key === 'ArrowDown') { e.preventDefault(); setPaletteSel((s) => Math.min(total - 1, s + 1)); }
                else if (e.key === 'ArrowUp') { e.preventDefault(); setPaletteSel((s) => Math.max(0, s - 1)); }
                else if (e.key === 'Enter') { e.preventDefault(); activate(clampSel); }
              }}
              placeholder="Type a command or fileÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦" aria-label="Command palette" />
            <div id="paletteList">
              {cmds.map((c, i) => (
                <div key={i} className={'pal-item' + (i === clampSel ? ' sel' : '')} onClick={() => activate(i)} onMouseEnter={() => setPaletteSel(i)}>
                  <span className="pk">cmd</span><span>{c.label}</span><span className="ph">{c.hint}</span>
                </div>
              ))}
              {paletteFiles.map((p, j) => (
                <div key={p} className={'pal-item' + (cmds.length + j === clampSel ? ' sel' : '')} onClick={() => activate(cmds.length + j)} onMouseEnter={() => setPaletteSel(cmds.length + j)}>
                  <span className="pk">file</span><span>{p}</span><span className="ph">open</span>
                </div>
              ))}
            </div>
          </div>
        </div>
        );
      })()}

      {toastMsg && <div className="toast" role="status">{toastMsg}</div>}
      <span className="hidden">{esc(root)}</span>
    </div>
  );
}
