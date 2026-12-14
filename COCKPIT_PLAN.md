# Command Code Cockpit — Technical Product & Architecture Plan

**Status:** Proposed roadmap, not an implementation specification frozen in stone  
**Date:** 2026-12-12  
**Scope:** Swarm and orchestrator operations, task management, CLI capability integration, usage/context observability, and fast + persistent agent memory.

## 1. Product intent

Evolve Command Code from an editor with advanced run modes into a **supervisable agent-work cockpit**. A user should be able to see the goal, the task graph, every active agent and tool, the context each agent received, resource/usage consumption, approvals, changed files, verification, and durable knowledge learned from the work—without losing the existing editor-first workflow.

This is an extension of the current system, not a rewrite. Keep the React + TypeScript renderer, local Node server, REST/SSE contract, provider adapters, CLI integration, staged edits, session timeline, context inspector, memory CRUD, Swarm/Orchestrator, and Electron boundary. Add a cockpit surface that composes these existing capabilities and identify gaps explicitly.

### Product outcomes

1. **Legibility:** answer “what is running, why, with what access, using what context, and at what cost?” in one glance.
2. **User-directed work:** create tasks manually or ask an agent to decompose a goal; inspect and edit the plan before execution.
3. **Controlled autonomy:** delegate, parallelize, retry, resume, pause, cancel, review and merge deliberately. No new mode silently weakens permissions.
4. **CLI parity without CLI opacity:** expose useful Command Code CLI workflows and session features, while the UI remains the supervisory layer for approvals, audit, memory, workspace boundaries and verification.
5. **Useful memory:** preserve exact evidence and task state in fast working memory; promote only useful, attributable, user-controlled knowledge to persistent memory.
6. **Measured quality:** evaluate task completion, regressions, memory recall, context efficiency, latency and cost—not just whether the model produced a plausible summary.

## 2. Baseline in this repository

The following are already present and should be reused:

- `renderer/src/App.tsx`: workbench, activity rail, sidebar, editor, agent thread, bottom panels, run state and a basic usage chip.
- `renderer/src/components/AgentThread.tsx`: tool/edit cards, approval bar and per-worker rows/cancellation.
- `server.js`: run lifecycle, REST endpoints and SSE event bus.
- `server/agent.js`, `server/tools.js`, `server/providers.js`: app-owned agent loop, gated tools, provider streaming and normalized usage.
- `server/cli.js`: headless CLI NDJSON stream, CLI session resume/fork, effort, modes, models/status and allowlisted subcommands. **Headless CLI writes/shell require `--yolo`; this is not equivalent to the app-owned approval broker.**
- `server/swarm.js`: planner, bounded concurrent workers, best-effort worktrees, worker cancellation and merge-review payload; Orchestrator stages run sequentially.
- `server/sessions.js`: versioned session storage, event timeline, rolling summary and CLI session ID.
- `server/context.js`: deterministic context assembly and inspector, with approximate token accounting.
- `server/memory.js`: inspectable project/user memory, secret refusal and deterministic lexical retrieval.
- `renderer/src/types.ts`: mode/event/session/context/memory types.
- `STATUS.md`: Phase 0–3 are reported complete; real-shell CLI/Git/worktree/Electron verification remains pending. Swarm merge remains manual, and persistent checkpoints are not implemented.

The current UI has some usage and worker visibility, but not a unified task board, run-level cost ledger, per-worker context/usage, full context provenance, or persistent task graph. Do not describe these as existing features.

## 3. Cockpit information architecture

Add a **Cockpit view** as a first-class activity-rail destination, retaining the current Editor/Agent layout as the default. It should be responsive and usable without requiring every pane to be open at once.

### 3.1 Global command strip

Persistent compact header:

- Workspace + Git branch/dirty status.
- Active task/run and elapsed time.
- Engine (app API vs CLI), provider/model, permission profile and risk badge.
- Pause/resume/cancel controls where supported.
- Context budget and current-run token/usage summary, clearly separating estimates from provider-reported usage.
- Approval count and error/warning indicator.

CLI mode must carry a visible capability note whenever its headless permission flags exceed the app's staged policy. Do not make `--yolo` look equivalent to “approve each edit.”

### 3.2 Cockpit main canvas

Use three coordinated surfaces:

1. **Task graph / queue:** task title, state, dependency edges, assigned worker/engine, priority, retry count, output branch/worktree, changed-file count, verification status. Provide list and graph views; list is the accessible default.
2. **Live runs:** a card per orchestrator stage or swarm worker, showing current phase, last event, tool activity, heartbeat/elapsed time, permission profile, context size, usage, files touched and individual cancel/retry. Selecting a card scopes the timeline and inspector to that worker.
3. **Evidence / inspector:** tabs for Context, Events, Changes, Checks, Memory and Usage. Every claim links back to its task, event, file, source span, approval or provider usage record.

### 3.3 Context and usage cockpit panels

- **Context:** ordered request sections, source path/line when available, inclusion reason, token estimate vs actual if supported, excluded/secret/ignored files, truncation, retrieved memories and session summary coverage. Allow preview before run and inspect the exact immutable request snapshot after run.
- **Usage:** current task/run, worker, stage, session and workspace totals. Track input/output/cached/reasoning tokens if available, duration, retries, tool calls, test runs and estimated cost. Show model/pricing source and calculation time; if pricing is unknown, show tokens and “cost unavailable,” never invent a price.
- **Changes/checks:** staged/applied/rejected edits, per-hunk decision, tests/diagnostics, exit code, test output reference and before/after checkpoint references.
- All counters must distinguish **provider-reported**, **CLI-reported**, and **estimated** fields. Never sum worker totals twice when a parent summary already aggregates them.

### 3.4 Task creation and authoring

Provide a “New task” flow with:

- Goal, acceptance criteria, scope/files, priority, dependencies, selected engine/model, execution mode, permission profile, concurrency limit and optional deadline/time budget.
- Manual task creation and “decompose with planner.” The planner proposes a DAG; the user can rename, split, merge, reorder, edit prompts, remove tasks, and mark dependencies before “Run plan.”
- A dry-run summary: estimated parallelism, workspace/worktree strategy, writes/shell/MCP capability, context budget, expected verification and relevant known memories.
- Task templates as saved, inspectable project/user data; templates are not executable code.

## 4. Task, run and event model

The existing `session` and `runId` models are not a durable task scheduler. Add versioned, explicit entities while preserving old sessions and event consumers.

### 4.1 Proposed records

```ts
interface Task {
  id: string;
  projectId: string;
  goal: string;
  acceptanceCriteria: string[];
  status: 'draft' | 'ready' | 'queued' | 'running' | 'blocked' | 'review' | 'done' | 'failed' | 'cancelled';
  dependencies: string[];
  parentTaskId?: string;
  assignedRunId?: string;
  priority: number;
  createdAt: number;
  updatedAt: number;
  planRevision: number;
}

interface RunRecord {
  id: string;
  taskId: string;
  parentRunId?: string;
  sessionId?: string;
  engine: 'api' | 'cli';
  mode: string;
  model?: string;
  permissionProfile: string;
  status: 'queued' | 'starting' | 'running' | 'waiting-approval' | 'verifying' | 'done' | 'failed' | 'cancelled';
  workerIndex?: number;
  worktree?: { path: string; branch: string };
  contextSnapshotId?: string;
  usage: UsageLedger;
  startedAt?: number;
  finishedAt?: number;
}
```

Keep existing session timeline entries as the detailed audit stream; add schema versioning and stable `taskId`, `parentRunId`, `workerId` and `eventId` correlation fields. Store task/run records atomically under `.cmd-ui/` with a migration plan. Set bounds/retention policies and include data in export/wipe APIs. Keep large tool output in bounded artifacts (or file references), not unbounded JSON event payloads.

### 4.2 Scheduler behavior

- Validate the DAG for missing dependencies and cycles before launch.
- Only schedule tasks whose dependencies succeeded; blocked/failed predecessors are visible and require explicit retry/override.
- Enforce a global concurrency ceiling and per-provider/model limits; user-selected concurrency is a maximum, not a promise.
- Idempotency key per task attempt prevents duplicate starts after reconnect/retry.
- Use worktrees for parallel edits in Git workspaces. If unavailable, default to **read-only analysis** or serialized execution unless the user explicitly accepts shared-checkout write collisions. Current shared-root fallback is useful for dev/test but unsafe as an implicit production concurrency strategy.
- Cancellation cascades from parent to children; single-worker cancellation does not cancel siblings. Persist requested/confirmed cancellation and clean up worker registrations/worktrees with explicit lifecycle states.
- Preserve manual merge/review by default. A future merge queue can propose validated merges; it must not merge or overwrite conflicts without user confirmation.

### 4.3 Event contract

Maintain the SSE event stream and ignore-unknown compatibility. Add normalized event families such as:

- `task-created|task-updated|task-blocked|task-ready`
- `run-queued|run-phase|run-heartbeat|run-paused|run-resumed`
- `usage-update|context-snapshot|context-retrieval`
- `worker-log|worker-artifact|worker-heartbeat`
- `verification-start|verification-result`
- `memory-candidate|memory-approved|memory-updated|memory-invalidated`

Every event needs timestamp, task/run/session correlation, source (`api`, `cli`, `scheduler`, `user`), and a bounded payload. Persist durable events before or atomically with state transitions. SSE is a live transport, not the source of truth; reconnect should replay from a cursor or reload canonical records.

## 5. CLI capabilities and stronger supervision

### 5.1 Integration strategy

Continue to support two distinct execution paths:

- **Managed API agent:** app owns planning, context, tool permissions, staged edits, approval broker, checkpoints and verification. This remains the safe default.
- **Command Code CLI:** `server/cli.js` launches the real headless CLI and normalizes NDJSON. Preserve CLI-native session IDs/resume/fork, mode/effort/model selection, status/model discovery and allowlisted subcommands. Surface native CLI events with provenance and unknown-event tolerance.

Do not pretend CLI's headless `--yolo` can be wrapped in per-edit approval after the fact. If a user selects CLI execution with write/shell capability, the cockpit must display that capability, require an explicit per-run authorization, record the exact flags and provide a stop control. Prefer CLI Plan for read-only planning when appropriate. Investigate ACP or a verified interactive protocol for finer-grained events/permissions before promising permission parity; do not add a PTY solely to expose slash commands without Windows lifecycle and security tests.

### 5.2 Capability registry

Create a server-owned registry describing each capability by engine support, inputs/outputs, permission tier, data destination and evidence source. Candidate user-facing workflows from the CLI surface include `/goal`, `/loop`, `/compact`, `/context`, `/usage`, `/taste`, `/memory`, `/review`, `/init`, `/rewind`, and CLI `mcp`/`skills`/`plugins` commands where supported. Verify behavior against the installed CLI/version before exposing them; some are interactive TTY commands, not valid headless actions.

Expose supported actions as typed UI commands and explicit workflows, not arbitrary slash-string passthrough. Each entry must state whether it runs inside the API engine, through headless CLI, or is unavailable pending ACP/PTY. Keep MCP/Skills deny-by-default with namespaced tool provenance, individual permission grants, and audit events.

### 5.3 Stronger-than-CLI supervision layer

The cockpit adds controls around the CLI, not unsupported control inside it:

- Preflight displays requested permissions, workspace, model/provider, CLI version, resume/fork target and effective flags.
- Per-run approval for high-risk CLI execution; hard deny outside the chosen workspace when enforceable, otherwise disclose limitations and do not claim confinement.
- Independent cancellation, stdout/stderr/event capture with bounded logs, exit-code classification, duration and usage ingestion.
- Workspace snapshot/checkpoint before risky execution, diff scan after, secret scan/redaction for logs/export, and review/verification gate before marking task done.
- Persist CLI session ID separately from app session ID and link them; resume/fork behavior must be tested for cross-workspace safety.
- Capability drift detection: compare known CLI version/flags/event schema and fail closed or warn when unsupported flags change.

## 6. Context and usage instrumentation

### 6.1 Context provenance

Promote current context assembly output into a durable, immutable run snapshot. Include:

- Builder version, time, context budget and estimate method.
- System/instruction source paths and applicable directory scope.
- Git state revision/dirty files, open file/selection hashes, task description and acceptance criteria.
- Session summary revision and exact history range included.
- Memory IDs/revisions, retrieval method, score components and reason for inclusion.
- Included/excluded/truncated sections and safety filter decision; do not store secret contents in a diagnostic snapshot.
- Provider/engine route and outgoing request payload hash. Raw prompt capture should be configurable and secret-redacted; default inspector stores enough provenance to explain composition, not indiscriminately duplicate sensitive data.

`server/context.js` currently estimates tokens as chars/4. Keep that explicitly approximate unless a provider tokenizer is available. Record model-reported usage separately. Add an inspector view that shows the actual serialized request where safe, with redacted sections and copy/export controls.

### 6.2 Usage ledger

Normalize provider and CLI results to a common ledger:

```ts
interface UsageLedger {
  inputTokens?: number;
  outputTokens?: number;
  cachedInputTokens?: number;
  reasoningTokens?: number;
  totalTokens?: number;
  durationMs?: number;
  toolCalls?: number;
  testRuns?: number;
  cost?: { amount: number; currency: string; source: string; asOf: number };
  provenance: 'provider' | 'cli' | 'estimated' | 'mixed';
}
```

Instrument planner calls, worker/stage runs, reviewer calls, retries and summarization calls. Each model invocation emits one stable `usage-update`; parent totals derive from leaf invocations to avoid double counting. Add budget thresholds that pause and request confirmation rather than silently launching more work. Do not use `/systemone` probabilistic output as an approval authority; it may later inform recommendations only, with deterministic policy remaining server-side.

## 7. Memory architecture: fast working memory + persistent memory

### 7.1 Design principles from current research

Research through December 2026 does not establish one universally best memory backend. Dialogue QA and agentic environment/task benchmarks test different things. The plan therefore treats research findings as design constraints and evaluation hypotheses, not guarantees:

- **Separate short-term working state from long-term memory.** AgeMem (ACL 2026) treats storing, retrieving, summarizing and deleting as agent actions, supporting explicit memory operations—but its trained policy does not imply the same policy is safe or optimal for a coding IDE.
- **Preserve evidence and update time-aware facts.** LongMemEval (ICLR 2025) evaluates multi-session reasoning, temporal reasoning, knowledge updates and abstention. Store source event/time and validity intervals; allow “unknown” rather than inventing a value.
- **Remember actions and consequences, not only chat facts.** AMA-Bench (ICML 2026) and MemoryArena (ICML 2026) emphasize causal/agent-environment traces and interdependent tasks. Capture action → observation → result/verification links, not just transcript summaries.
- **Keep retrieval inspectable and composable.** A-MEM (NeurIPS 2025) explores structured atomic notes and links. Use links and typed relations as a later layer, but do not make graph extraction mandatory for initial memory retrieval.
- **Use admission control.** A-MAC (2026 preprint) motivates transparent utility/confidence/novelty/recency/type signals rather than retaining everything. Use these as explainable candidate-ranking factors, not an unvalidated autonomous write rule.
- **Do not assume embeddings or extracted summaries beat raw/exact evidence.** An independent November 2026 LoCoMo replication reported its tested full-context and plain vector baselines outperforming tested Mem0/Graphiti configurations. This is a single replication with a specific protocol, not a universal result; it reinforces keeping source records and measuring retrieval quality locally.

### 7.2 Two memory speeds and ownership

**A. Fast memory (ephemeral working set)**

- Lifetime: task/run/session; process-local hot cache with durable backing only when it is part of the session/task record.
- Contents: active goal and acceptance checks, approved plan revision, current subtask state, assumptions/questions, files and symbols already inspected, tool-result references, failures/retry notes, last known workspace state, selected persistent-memory IDs, and short rolling summaries.
- Operations: append event, pin/unpin fact for current run, retrieve exact event/artifact, summarize a bounded span, invalidate stale state after files/branch change, hand off a compact state package to a worker.
- Storage: bounded in-memory `RunWorkingSet` keyed by run ID; periodic checkpoints into versioned session/task records. Avoid reloading entire sessions for every event. Target local retrieval under 50 ms at p95 for the configured local corpus; measure, do not claim before benchmark.
- Workers receive explicit, minimized handoff packages, not an automatic dump of the parent's whole conversation. Every package records origin and is inspectable.

**B. Persistent memory (cross-run knowledge)**

Maintain existing project and user scopes, but evolve entries into typed, evidence-backed records:

```ts
interface PersistentMemory {
  id: string;
  scope: 'project' | 'user';
  kind: 'preference' | 'architecture' | 'workflow' | 'constraint' | 'lesson' | 'decision' | 'fact';
  text: string;
  tags: string[];
  sourceRefs: { sessionId?: string; taskId?: string; runId?: string; eventId?: string; file?: string; lineStart?: number; lineEnd?: number }[];
  observedAt: number;
  validFrom?: number;
  validUntil?: number;
  confidence: number;
  status: 'candidate' | 'approved' | 'superseded' | 'rejected';
  supersedes?: string[];
  links?: { type: string; targetId: string }[];
  createdAt: number;
  updatedAt: number;
  policy: 'manual' | 'approved-suggestion' | 'auto-approved-policy';
}
```

- Preserve stable IDs and provenance. New memory candidates should include quote/source references where possible.
- Default: agent proposes; user approves, edits or rejects. Offer explicit opt-in policies for auto-saving narrow, low-risk categories (e.g. repeated preferences or verified repo commands) with preview, confidence threshold and audit trail. Never silently save arbitrary conversation.
- Contradictions create a new version and mark the old item superseded; they do not destructively overwrite the only history. Retrieved facts display “last observed” and source.
- Existing secret filtering remains, but add sensitive-path and content redaction in the candidate pipeline. Never persist credentials, raw environment values or unrestricted tool output.
- Include memory scope, data location, export, per-item forget, full wipe and retention controls.

### 7.3 Retrieval pipeline

Implement in stages, retaining deterministic fallbacks:

1. Exact IDs, file paths, symbols, tags and task/session references.
2. Current task/session fast-memory retrieval.
3. Existing lexical term retrieval upgraded with BM25-style term frequency/length normalization, temporal recency, type filter and project/user scope.
4. Optional local vector index behind a `MemoryIndex` interface only after benchmark data shows lexical misses that matter. Embeddings must be local or user-configured; no surprise cloud embedding call. Retain raw evidence and lexical fallback.
5. Optional graph expansion over explicitly created `supersedes`, `caused`, `verified-by`, `depends-on`, `related-to` links. Bound hops and show paths; do not infer causal edges without evidence.
6. Rerank a small candidate set using only already-configured model/provider when enabled; report added latency/cost and keep deterministic mode.

Return candidates with reason scores (exact match, lexical, recency, task relation, confidence), evidence references, and omitted candidates. Context inspector shows why each memory entered the prompt.

### 7.4 Write and consolidation lifecycle

`candidate → safety check → deduplicate/contradiction check → admission scoring → user review or opt-in policy → approved versioned record → retrieval feedback`.

- Admission factors: future usefulness, source confidence, novelty, recency/validity and typed prior; all visible to reviewer.
- Consolidation can merge duplicated memories into a new version while retaining source links. A scheduled/background process must be cancellable and never rewrite approved records without a revision event.
- Retrieval feedback (used, helpful, contradicted, stale) updates ranking signals, not factual content automatically.
- Deletion removes the record and index entries; audit policy should preserve only the minimum deletion tombstone needed for referential cleanup, with clear user disclosure.

## 8. API and module boundaries

Add contracts incrementally; exact routes must follow existing auth and error conventions.

### Proposed endpoints

- `GET/POST /api/tasks`, `GET/PUT/DELETE /api/tasks/:id`, `POST /api/tasks/:id/decompose`, `POST /api/tasks/:id/plan/approve`.
- `POST /api/tasks/:id/runs`, `POST /api/runs/:id/pause`, `POST /api/runs/:id/resume`, `POST /api/runs/:id/retry`, existing cancel routes extended to task/parent semantics.
- `GET /api/runs`, `GET /api/runs/:id`, `GET /api/runs/:id/events?after=<cursor>`, `GET /api/runs/:id/usage`.
- `GET /api/context/snapshots/:id` and `GET /api/context/snapshots/:id/sections` with redaction; existing `/api/context/inspect` remains a preview route.
- `GET /api/memory/:id/links`, `POST /api/memory/:id/feedback`, candidate review/decision endpoints, and retrieval diagnostics.
- `GET /api/capabilities` describing CLI version, available commands, engine support, permission tier and known limitations.

### Proposed server modules

- `server/tasks.js`: schema validation, DAG validation, task persistence, state transitions.
- `server/scheduler.js`: bounded queue, dependencies, cancellation propagation, concurrency limits and dispatch.
- `server/usage.js`: per-invocation normalized ledger and pricing adapter.
- `server/working-memory.js`: in-memory bounded run state and worker handoff serialization.
- `server/memory-index.js`: lexical baseline + optional pluggable vector/graph index; `memory.js` remains storage/domain API during migration.
- `server/capabilities.js`: engine/CLI/provider capability registry and version probes.

Do not create all modules in one refactor. First establish storage/API tests, then wire one path end-to-end.

## 9. Security, privacy and failure behavior

- Continue loopback-only binding and token-gate mutating endpoints. The API auth gate must cover task, memory, scheduler and CLI mutation routes.
- Server enforces workspace boundaries, permissions and allowed capability set; renderer visibility is not authorization.
- Agent/CLI output is untrusted input. Escape/sanitize rendered content and never execute memory text, a task prompt, or a recalled shell command without normal policy checks.
- Distinguish app-managed staged edits from CLI direct writes. Record effective CLI flags; reject unsupported claims of sandboxing.
- Secrets are excluded from automatic context and memory. Redact logs, error payloads, telemetry and export bundles. Keep provider destinations visible.
- Persist state transitions atomically, tolerate corrupt/truncated event tails, recover orphaned running states as interrupted after restart, and offer resume/retry only when safe.
- Bound event/log sizes and worker concurrency; backpressure SSE consumers; prevent one worker's output from exhausting renderer memory.
- Approval, cancellation, memory decisions, task-plan revisions and merge actions are append-only auditable events.
- Data export/wipe must include task records, memory indexes, cached embeddings and run artifacts. Test deleting a workspace does not leave dangling memory indices or global references.

## 10. Delivery roadmap

### Phase A — Measurement and contracts

- Baseline current UI/server behavior and add tests for usage normalization, task serialization, event correlation, DAG cycle detection and memory provenance.
- Document current CLI/headless capability matrix against the installed version. Run normal-shell CLI/Git/Electron smoke tests; leave blocked statuses explicit.
- Define event schema, retention limits, task/run state machine, API auth matrix and permission profiles.

**Exit:** contracts documented, existing tests/build pass, current behavior benchmarked, no duplicate usage counting.

### Phase B — Task authoring and durable task records

- Add versioned task store + migration-safe persistence and CRUD API.
- Build task list and create/edit/decompose/approve-plan UI.
- Add dependency validation, dry-run display and serial scheduler first; keep concurrent dispatch behind feature flag until cancellation/recovery tests pass.

**Exit:** tasks survive restart; user can create, inspect, edit and cancel a draft/queued task; cyclic or invalid plans fail with actionable errors.

### Phase C — Swarm/Orchestrator cockpit

- Adapt current `server/swarm.js` events to task/run entities and correlated event IDs.
- Add per-worker context/usage/status/output, bounded logs, retries, pause/cancel semantics, worktree lifecycle and review queue.
- Make no-Git shared-root behavior explicit, safe and user-approved for concurrent writes.
- Add orchestrator stage dependency/edit controls; reviewer output references evidence, not just prose.

**Exit:** restart/reconnect restores canonical run state; parent/worker cancellation behaves deterministically; concurrent fixture-Git edits do not collide silently.

### Phase D — Context and usage observability

- Persist immutable context snapshots with redacted provenance, section-level estimate, exclusion/truncation and selected memory IDs.
- Normalize provider/CLI usage per invocation and aggregate leaf runs only.
- Build inspector and budget threshold controls; keep unknown provider cost unavailable.

**Exit:** user can answer what was sent, why, how much context it used, and what usage came from each worker/stage; export remains secret-free.

### Phase E — Fast working memory

- Introduce bounded per-run working set, event/artifact references and explicit worker handoff packages.
- Add invalidation on branch/workspace/file changes and session restart hydration.
- Add context compaction policies with inspectable summary coverage and fallback to exact events.

**Exit:** long task can resume after restart without losing plan/verified facts; handoffs are smaller than full parent history and traceable; latency measured.

### Phase F — Persistent memory v2 and measured retrieval

- Migrate current project/user JSON schema with backup, migration test and rollback path.
- Add candidate lifecycle, evidence references, time/version/supersession and visible admission scoring.
- Benchmark lexical baseline vs BM25, optional embeddings and optional graph expansion; ship only strategies that improve measured coding-task recall without unacceptable latency or false recall.
- Add evaluation harness using synthetic repo tasks and selected public memory benchmarks where licenses/privacy allow.

**Exit:** every recalled fact is inspectable and deletable; obsolete/conflicting facts are surfaced; no auto-write outside explicit user policy; regression suite tracks recall, precision, abstention, latency and tokens.

### Phase G — CLI capability surface and release hardening

- Add capability registry and curated workflow palette; keep unsupported TTY actions labeled unavailable until ACP/PTY verified.
- Add restart/reconnect, concurrent run, crash recovery, Windows packaged Electron and data wipe/export E2E.
- Document permission difference between engines and migration/backup behavior.

**Exit:** a clean Windows install passes one full task flow from task creation through CLI/API execution, review, checks, memory suggestion, restart and audit inspection.

## 11. Verification and acceptance metrics

Track metrics by engine, model, task type and memory strategy:

- Task completion against deterministic acceptance checks; test/build pass rate; regression rate.
- Plan edit rate, dependency-block rate, time-to-first-action, wall-clock time, cancellation latency and recovery success.
- Swarm conflict rate, duplicate file touch rate, worktree cleanup rate and reviewer-found defect rate.
- Context precision/recall via manual and synthetic ground truth; omitted-relevant-section rate; estimate-vs-reported token error.
- Memory candidate precision, approval/edit/reject rate, retrieval precision/recall, temporal update correctness, contradiction/abstention accuracy and source coverage.
- P50/P95 local retrieval latency, context tokens saved, model-call count and cost where provider pricing is known.
- Security tests: cross-workspace path, secret inclusion, unauthorized mutation, stale approval, CLI flag mismatch, corrupt persistence, oversized event and export/wipe completeness.

Do not use headline benchmark score as a release gate in isolation. Public research benchmarks differ in domain, model, prompts and grader; add a local coding-agent memory suite that measures whether recalled knowledge improves later repository tasks.

## 12. Research references (reviewed 2026-12-12)

- LongMemEval, ICLR 2025 — multi-session reasoning, temporal reasoning, knowledge updates and abstention: https://proceedings.iclr.cc/paper_files/paper/2025/hash/d813d324dbf0598bbdc9c8e79740ed01-Abstract-Conference.html
- A-MEM, NeurIPS 2025 — structured atomic notes, linking and memory evolution: https://arxiv.org/abs/2502.12110
- AgeMem, ACL 2026 — unified short-/long-term memory operations as agent actions: https://aclanthology.org/2026.acl-long.981/
- MemoryArena, ICML 2026 — interdependent multi-session agent-environment tasks: https://proceedings.mlr.press/v306/he26am.html
- AMA-Bench, ICML 2026 — long-horizon agent traces, causal/state memory, tool-augmented retrieval: https://proceedings.mlr.press/v306/zhao26bs.html
- A-MAC, 2026 preprint — interpretable memory admission signals: https://arxiv.org/abs/2603.04549
- Independent LoCoMo replication, November 2026 — useful counterpoint on full-context, vector, Mem0 and Graphiti under one specific protocol; treat as non-peer-reviewed, protocol-specific evidence: https://hagraeso.github.io/narva-memory-bench/

**Research caveat:** cited system results are not directly comparable. The implementation should prioritize transparent baselines, source-grounded evidence, and repeatable local tests over adopting a vendor memory stack or graph/vector database by default.
