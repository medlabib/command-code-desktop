// Shared renderer types — mirror the server's event/API contract.

export type Mode = 'plan' | 'agent' | 'yolo' | 'swarm' | 'orchestrator' | 'accept';
export type Engine = 'api' | 'cli';
export type ActivityView = 'cockpit' | 'explorer' | 'search' | 'git' | 'sessions' | 'memory' | 'settings' | null;
export type BottomTab = 'terminal' | 'problems' | 'tests' | 'output';

export interface TreeNode {
  name: string;
  path: string;
  dir: boolean;
  children?: TreeNode[];
}

export interface GitFile { code: string; path: string; }
export interface GitStatus {
  repo: boolean;
  unavailable?: boolean;
  error?: string;
  branch?: string;
  files?: GitFile[];
  log?: { hash: string; message: string }[];
}

export interface ModelInfo {
  id: string;
  description?: string;
  group?: string;
  source?: string;
  sources?: string[];
  endpoints?: string[] | null;
  provider?: string;
}

export interface SessionSummary {
  id: string;
  title: string;
  mode: string;
  model: string | null;
  parentId: string | null;
  worktree: { path: string; branch: string; name?: string } | null;
  cliSessionId: string | null;
  updatedAt: number;
  createdAt?: number;
  pinned?: boolean;
  version?: number;
  msgCount: number;
  timelineCount?: number;
  hasSummary?: boolean;
}

export interface SessionMessage { role: 'user' | 'assistant' | 'system'; content: string; ts?: number; mode?: string; }

export interface TimelineEntry {
  type: string;
  runId?: string;
  ts?: number;
  [key: string]: unknown;
}

export interface SessionFull {
  id: string;
  title: string;
  mode: string;
  model: string | null;
  root: string;
  parentId: string | null;
  worktree: SessionSummary['worktree'];
  cliSessionId: string | null;
  createdAt: number;
  updatedAt: number;
  pinned?: boolean;
  version?: number;
  messages: SessionMessage[];
  timeline?: TimelineEntry[];
  summary?: { text: string; at?: number } | null;
  checkpoints?: string[];
}

export interface DiffLine { t: '+' | '-' | ' '; text: string; oldLn?: number; newLn?: number; }
export interface DiffHunk { type?: string; oldStart: number; newStart: number; lines: DiffLine[]; }

export interface Stage {
  id: string;
  runId: string | null;
  path: string;
  tool: string;
  delete?: boolean;
  before: string;
  after: string;
  hunks: DiffHunk[];
  add: number;
  del: number;
  status: 'pending' | 'applied' | 'rejected' | 'partial';
  createdAt: number;
  decidedAt: number | null;
  baseHash?: string;
}

export interface CheckpointInfo { id: string; runId: string | null; createdAt: number; files: string[]; }

export interface CockpitTask {
  id: string;
  projectId: string;
  title: string;
  goal: string;
  acceptanceCriteria: string[];
  status: 'draft' | 'ready' | 'queued' | 'running' | 'blocked' | 'review' | 'done' | 'failed' | 'cancelled';
  dependencies: string[];
  parentTaskId?: string | null;
  assignedRunId?: string | null;
  priority: number;
  createdAt: number;
  updatedAt: number;
  planRevision: number;
}

export interface CockpitRun {
  id: string;
  taskId: string;
  engine: Engine;
  mode: string;
  model: string | null;
  status: 'queued' | 'starting' | 'running' | 'waiting-approval' | 'verifying' | 'done' | 'failed' | 'cancelled';
  engineRunId?: string | null;
  sessionId?: string | null;
  failureReason?: string | null;
  usage?: { totalTokens?: number; inputTokens?: number; outputTokens?: number } | null;
  startedAt?: number | null;
  finishedAt?: number | null;
  isolated?: boolean | null;
  permissionNote?: string | null;
  children?: { index: number; kind: 'worker' | 'stage'; title: string; status: string; changedFiles: number; usageTokens?: number | null; error?: string | null }[];
  review?: { workers?: { index: number; title: string; ok: boolean; changedFiles: number }[] } | null;
}

export interface MemoryItem {
  id: string;
  text: string;
  scope: 'project' | 'user';
  tags: string[];
  createdAt: number;
  updatedAt: number;
  source: string;
  provenance: string;
  score?: number;
}

export interface ContextSection {
  kind: string;
  title: string;
  tokens: number;
  bytes?: number;
  items?: string[];
}
export interface ContextInspect {
  budgetTokens: number;
  estimatedTokens: number;
  sections: ContextSection[];
  excluded?: { path: string; reason: string }[];
  truncated: string[];
  instructions: string[];
  memoryItems: { id: string; scope: string; score: number; preview: string }[];
  historyMessages: number;
}

export interface ProviderInfo { id: string; label: string; dataDestination: string; available: boolean; }

export interface TelegramState {
  enabled: boolean;
  bot?: string | null;
  paired?: boolean;
  chats?: number;
  pairingActive?: boolean;
  pairingExpiresInMin?: number;
  allowYolo?: boolean;
  pendingApprovals?: number;
  activeRuns?: number;
  note?: string;
}

export interface StatusInfo {
  cli: { authenticated: boolean; user: string | null; provider: string; model: string | null; version: string | null; source?: string };
  version: string | null;
  root: string;
  apiKey: boolean;
  defaultModel: string;
  telegram: TelegramState;
  providers?: ProviderInfo[];
  staged?: number;
  riskScoring?: boolean;
  authRequired?: boolean;
}

export interface EditorTab {
  path: string;
  content: string;
  saved: string;
  dirty: boolean;
  /** sha256-16 of `saved` — lets focus-revalidation detect external edits */
  savedHash?: string;
  /** Oversized files (>2MB whole-load cap) open view-only via range reads */
  readOnly?: boolean;
  totalLines?: number | null;
}

export interface ApprovalRequest {
  id: string;
  runId: string | null;
  kind: 'edit' | 'bash';
  path?: string;
  before?: string;
  after?: string;
  command?: string;
  stageId?: string;
  tool?: string;
  delete?: boolean;
  /** Epoch ms when this approval expires (server-enforced); null = no expiry. */
  deadline?: number | null;
  risk?: {
    risk: number | null;
    recommended: string | null;
    severity: number | null;
    severityLabel: string | null;
    confidence: number | null;
    advisoryOnly?: boolean;
  } | null;
}

export interface LayoutState {
  sidebarOpen: boolean;
  sidebarWidth: number;
  agentWidth: number;
  bottomOpen: boolean;
  bottomHeight: number;
  activity: ActivityView;
  bottomTab: BottomTab;
}

declare global {
  interface Window {
    ccDesktop?: {
      isDesktop: boolean;
      pickFolder: () => Promise<string | null>;
      notify: (body: string) => Promise<boolean>;
      onToast: (cb: (msg: string) => void) => (() => void) | void;
      onHotkey: (cb: (name: string) => void) => (() => void) | void;
    };
  }
}
