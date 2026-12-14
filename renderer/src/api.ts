// API client + SSE event bus for the Command Code backend.
// Optional local token (CC_UI_TOKEN): stored locally, sent as X-CC-Token on
// every request. EventSource cannot set headers, so it uses ?token= instead
// (server accepts both; events are GET-only and read-only).

const TOKEN_KEY = 'ccui.apiToken';
export function getApiToken(): string {
  try { return localStorage.getItem(TOKEN_KEY) || ''; } catch { return ''; }
}
export function setApiToken(t: string): void {
  try { if (t) localStorage.setItem(TOKEN_KEY, t); else localStorage.removeItem(TOKEN_KEY); } catch { /* ignore */ }
}

export async function api<T = unknown>(path: string, opts: RequestInit = {}): Promise<T> {
  const token = getApiToken();
  const headers: Record<string, string> = { 'Content-Type': 'application/json', ...(token ? { 'X-CC-Token': token } : {}) };
  const res = await fetch(path, { headers, ...opts });
  const j = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    const baseMsg = String(j.error || ('HTTP ' + res.status));
    throw new Error(res.status === 401 ? baseMsg + ' — check the local API token in Settings → Safety' : baseMsg);
  }
  return j as T;
}

export type AgentEvent = Record<string, unknown> & { type: string; runId?: string };

type Handler = (evt: AgentEvent) => void;
const handlers = new Set<Handler>();
let es: EventSource | null = null;
/* Highest broadcast seq already delivered to handlers. Replay after a
 * reconnect can re-deliver frames the client processed before its
 * Last-Event-ID advanced (crash mid-flight); dropping seq <= lastSeq makes
 * every handler idempotent under replay (token appends, run-start resets,
 * tool cards). */
let lastSeq = 0;

export function connectEvents(onOpen?: () => void): void {
  if (onOpen) esOnOpen = onOpen;
  if (es) return;
  openEventSource(onOpen);
}

let esOnOpen: (() => void) | undefined;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

function openEventSource(onOpen?: () => void): void {
  const token = getApiToken();
  const src = new EventSource('/api/events' + (token ? '?token=' + encodeURIComponent(token) : ''));
  es = src;
  src.onmessage = (ev) => {
    let data: AgentEvent & { ts?: number; seq?: number };
    try { data = JSON.parse(ev.data); } catch { return; }
    if (typeof data.seq === 'number') {
      if (data.seq <= lastSeq) return; // replay duplicate — already applied
      lastSeq = data.seq;
    }
    for (const h of handlers) { try { h(data); } catch { /* keep bus alive */ } }
  };
  src.onopen = () => { if (onOpen) onOpen(); };
  src.onerror = () => {
    // readyState CONNECTING = browser auto-retrying (transient). CLOSED =
    // permanent failure (e.g. 401 after token rotation): the browser will
    // never retry this EventSource, and its URL still holds the old token.
    // Tear down and reconnect fresh (current token) after a short pause.
    if (src.readyState === EventSource.CLOSED && es === src) {
      es = null;
      src.close();
      if (!reconnectTimer) {
        reconnectTimer = setTimeout(() => { reconnectTimer = null; openEventSource(esOnOpen); }, 1500);
      }
    }
  };
}

/* Force a reconnect with the current token (call after setApiToken). */
export function reconnectEvents(): void {
  if (es) { try { es.close(); } catch { /* noop */ } es = null; }
  if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
  openEventSource(esOnOpen);
}

export function onEvent(handler: Handler): () => void {
  handlers.add(handler);
  return () => { handlers.delete(handler); };
}

export function esc(s: unknown): string {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
