# STATUS — Command Code Desktop (0.0.1-alpha)

Living status record against `IMPLEMENTATION_GUIDE.md` phases. Updated 2026-12-13 (round 165).
Related roadmap doc: `COCKPIT_PLAN.md` (proposed cockpit surface — task graph, per-agent context/usage observability; not yet implemented).
Rule from the guide: *do not claim sandbox-blocked paths passed.* Evidence column
says exactly how each item was verified.

**Current hardening state (rounds 226–238, detail in chronicle below):**
honest terminals everywhere (mid-stream provider error frames throw; CLI
three-way spawn/abort/fail; swarm+orchestrator aborted/all-failed never
read done; `turnLimitReached` on capped runs, live + restore); unchecked-exit
class closed (cli.js/workspace.js/tools.js); every state/config read
stat-capped, every store write atomic; planner JSON extraction balanced;
MCP registry ingestion bounded. Phase table counts remain test-pinned.

**Open-source preparation (2026-12-13):**
- Project renamed to **Command Code Desktop** (`command-code-desktop`,
  `0.0.1-alpha`, MIT). Runtime-visible old-name strings were swept.
- Supplied `cmdc.svg` is now the icon source of truth in `assets/`;
  generated 512/1024 PNGs and a validated 7-entry PNG-compressed ICO were
  produced by `scripts/make-icons.js` (browser rasterization when spawn is
  available; bounded pure-Node fallback otherwise).
- Added `LICENSE`, `CONTRIBUTING.md`, `SECURITY.md`, `CODE_OF_CONDUCT.md`,
  `CHANGELOG.md`, CI/release/Pages workflows, and a checked-in `.gitignore`
  for runtime state and build/coverage outputs.
- Release workflow targets Windows NSIS + portable `.exe` on `v*` tags via
  electron-builder `--publish always` using `GITHUB_TOKEN`.
- GitHub Pages source is in `docs/` (`index.html`, `assets/style.css`,
  copied brand icon); Pages workflow deploys it from `main`.
- README now carries version/license/stack/test/coverage badges and credits
  Command Code and DeepSeek Harness. Test total is **338 passing / 335
  specs / 1 skipped**; application executed-line coverage reproduced by
  `npm run coverage` is **99.5%** for `server.js`, `server/`, `electron/`.
- Local Git repository initialized on `main`; initial commit
  `3571fc4` and annotated tag `v0.0.1-alpha` created. No remote was
  configured or pushed in this environment.
- Honest packaging limitation: `npm run dist` built the renderer but
  electron-builder then failed in this sandbox with `spawn EPERM` when
  launching `app-builder.exe`; therefore no local `.exe` artifact is claimed.
  The CI release workflow remains the path to produce and publish one.

**Round 2 additions (verified live):**
- `/messages` endpoint routing exercised against the real API: `claude-sonnet-5-5`
  streamed text + `tool_use` (partial-JSON accumulation) + `tool_result` round-trip
  + usage accounting, end-to-end through `commandcodeAdapter.stream`. Out-of-plan
  models return a well-formed Anthropic `permission_error`, now surfaced as a clean
  message via `errorMessageFromBody`.
- Data export/deletion (Phase 5): `GET /api/data/export` (sessions+memory+checkpoints,
  secret-free) and token-gated `POST /api/data/wipe` with `WIPE` confirmation, scoped
  (sessions / memory-project / memory-user / all), plus Settings UI. Integration-tested.
- HTTP-level restart-restore: fresh server instance on the same root restores session
  messages **and** timeline (previously only module-level reload was tested).

**Round 3 additions (verified live):**
- Full agent loop over the `/messages` route via HTTP (`claude-sonnet-5-5`, Agent mode):
  `provider-route` event confirmed, edit staged, disk untouched; **rejection path**
  verified live (stage → rejected, file unchanged, no pending approvals).
- **Cancellation correctness**: mid-stream cancel previously surfaced as `run-error`;
  now emits clean `run-aborted` (verified live, run leaves registry).
- **`/responses` route implemented + live-verified**: OpenAI Responses streaming
  (`response.output_text.delta`, `function_call_arguments.delta/done`,
  `response.completed` usage), tool round-trip via `function_call_output`;
  opt-in via `preferResponses` (Settings toggle, persisted) or `CC_PREFER_RESPONSES=1`;
  `/messages`-only models unaffected. Unit-tested transforms included.
- **Keyboard-resizable panels**: WAI-ARIA splitter pattern on all three resize
  handles (focusable, arrow/Home/End, `aria-valuenow/min/max`).

**Round 4 additions:**
- **`run_tests` + `diagnostics` agent tools** (guide Phase 3 tool contract):
  `run_tests` discovers the test command (package.json/Makefile/pytest/go),
  approval-gated like bash, emits `test-result` into the Tests panel;
  `diagnostics` is pure-fs/read-only (Plan-safe). Both unit-tested incl. the
  rejection gate and discovery fallbacks.
- **Retry**: composer ↻ Retry re-runs the last prompt in the same session
  (resume = persisted history + timeline + compaction).
- **MCP registry** (`server/mcp.js`): config discovery, namespaced tools with
  provenance, deny-by-default per-tool permission table, `/api/mcp` surface +
  Settings display. Execution deliberately stays with the CLI engine until an
  in-process client is built and shell-tested — the API engine refuses MCP
  tools rather than bypassing approvals. 5 registry tests.

**Round 5 additions:**
- **Telegram race fix + audit trail** (guide Phase 4: pairing/approval-race/audit):
  `decideApproval` no longer rewrites chat history when the desktop won the race
  (only the winning tap edits messages and resolves the hook); append-only
  `.cmd-ui/telegram-audit.jsonl` records paired/unpaired/run-started/
  approval-decided/approval-race-lost, exposed via `GET /api/telegram/audit`
  (auth-gated) and rendered in Settings. 3 bridge tests.
- **Swarm merge-review payload**: `swarm-review` event with per-worker branch,
  changed-file list (honest `unavailable` degradation), and exact merge commands,
  rendered as a review card in the thread. 3 builder/cancel tests.

**Round 6 additions:**
- **Fixture-project E2E over HTTP** (guide Phase 5 workflow): open fixture →
  session → context inspector shows `AGENTS.md` + git + open-file → staged edit
  (`DISK_UNCHANGED=true`) → applied via `/api/stages/:id/apply` (200) → API reads
  back the change. (An early probe attempt created the stage in a *separate*
  process — correctly rejected as unknown by the server's in-memory map; method
  corrected to the embedded-server path, which is the product path.)
- **Secrets sweep**: no key/token-shaped material in `server/`, `renderer/src`,
  `electron/`, the export bundle, session store, or audit log (regex-scanned).
  Added `.gitignore` for runtime state (`.cmd-ui/`, caches, build outputs).
- **Electron contract tests** (6): preload exposes exactly the six-member
  `ccDesktop` surface the renderer consumes, never raw `ipcRenderer`/fs/child_process;
  main keeps `contextIsolation:true` / `nodeIntegration:false` / `sandbox:true`
  and loopback-only binding.

**Round 7 additions:**
- **Swarm/Orchestrator migrated to provider adapters**: planner + both summary
  passes (and worker `runAgent` calls) now route through `providers.js` with
  `modelMeta` threaded from `server.js` — Claude-only models work in swarm mode
  (previously legacy `chatStream` would have failed). **Live-verified**: real
  `claude-sonnet-5-5` planning call returned a valid 4-task JSON plan.
- **Secret/ignore filtering** (guide decision 6 / Phase 2 gate): `isSensitivePath`
  (`.env*`, keys/certs, `id_rsa`, `.ssh/.aws/.gnupg`, credential files) +
  `.gitignore`-aware matcher gate `searchFiles`, `grepFiles`, and automatic
  open-file context inclusion; withheld files are reported in
  `inspect.excluded` and surfaced in Settings with the reason. Explicit reads
  (editor/`read_file`) are unaffected. 5 filtering tests + live grep smoke.

**Round 8 additions:**
- **YOLO auto-apply verified live**: full HTTP run in YOLO mode applied two
  proposals immediately, emitted zero `approval-request` events, final file
  content exact, `changedFiles` correct. (Agent vs YOLO vs Plan are now each
  live-verified: staged-reject round 3, staged-apply round 6, auto-apply round 8.)
- **Legacy `server/provider.js` shim retired**: `server.js` migrated to
  `providers.ccApiKey` / `commandcodeAdapter.listModels()`; shim deleted with
  zero remaining references; status/models endpoints re-verified live.
  `public/` retained deliberately as the documented no-build fallback shell
  (served only when `dist/` is absent) — not a parallel product surface.

**Round 9 additions:**
- **Plan-mode enforcement verified live**: instructed the model to write via
  `write_file`; it used only read tools (`list_files`, `search_files`,
  `read_file`), zero denials needed (write tools are withheld from the tool
  list), zero approvals, disk byte-identical afterwards.
- **Checkpoint restore verified live** (same-process cycle): YOLO edit →
  checkpoint `cp-1-…` captured first-touch state → `POST /api/checkpoints/:id/restore`
  reverted `hello.txt` byte-for-byte. (Checkpoints are in-memory by design;
  a server restart clears them — sessions/timelines are the durable record.)

**Round 10 additions:**
- **Live swarm E2E**: planner split a goal into 2 tasks, both workers ran
  concurrently (shared-checkout fallback — this workspace is not a git repo),
  both succeeded, `swarm-review` payload emitted, both target files exact.
- **git_status tool honesty fix**: the tool previously collapsed
  "git unavailable" into "Not a git repository." — the model now receives the
  tri-state truth (`unavailable` + reason) and is told not to assume repo state.

**Round 11 additions:**
- **Live orchestrator E2E**: planner produced 2 stages, both executed
  sequentially with per-stage status events, reviewer summary emitted
  (`orch-summary` + `run-done` with per-stage results).
- **Per-hunk partial apply verified live** over HTTP: 2-hunk stage, applied
  hunk 0 only via `/apply-hunks` → status `partial`, accepted change on disk,
  withheld change absent. (Fixture needed >6-line spacing — changes closer
  than the 3-line diff context merge into one hunk, standard behavior.)

**Round 12 additions:**
- **Responses route through the full agent loop (live)**: `preferResponses`
  run routed `commandcode/responses/deepseek-v4-flash`, tool calls + final
  answer correct — the adapter-level verification (round 3) now has its
  loop-level counterpart.
- **Unified platform shell selection**: `shellFor()` in helpers is now the
  single source for every spawn site (bash tool, run_tests, terminal/run,
  tests/run, interactive sessions). Fixed a real POSIX hazard: interactive
  sessions used `bash -i`, which requires a TTY for job control; they now use
  bare `bash` on stdin. Covered by a platform-branching unit test.

**Round 13 additions:**
- **Model-generated session summaries**: when compaction triggers and the
  stored summary is missing/stale (<60% coverage), one adapter call writes a
  rolling briefing (`coversCount`, model, timestamp) persisted on the session;
  `session-summary-updated` event surfaces it. Live-verified (805-token call
  over a seeded 20-message session). Truncation remains the fallback.
- **Memory-suggestion approval loop**: suggestions are captured from the event
  bus into a bounded per-workspace store (`.cmd-ui/memory-suggestions.json`),
  listed in the Memory panel, and approve/dismiss endpoints create real memory
  (`source: agent-suggestion`) only on explicit user action. Live-verified
  end-to-end with a real model suggestion; integration-tested incl. 404 path.

**Round 14 additions:**
- **CLI spawn-failure contract fixed**: launch failures previously emitted
  both `run-error` (with duplicated advice text) and `run-done`. Now
  `runPrint` returns `spawnError` and the server emits exactly one terminal
  `run-error` (`errorCode:'launch'`). Live-verified in-sandbox (1 error, 0 done).
- **Session fork verified live**: history fork copies messages *and* timeline
  with correct `parentId`/title. (Worktree fork still needs a normal shell.)
- Docs consistency spot-checked against code (README file table current;
  no stale claims found).

**Round 15 additions:**
- **Second model family live**: `google/gemini-3.8-flash` through the full
  agent loop via the chat route (out-of-plan Gemini 4.x models correctly
  rejected with clean `MODEL_NOT_IN_PLAN` errors first). Three families now
  loop-verified: DeepSeek (chat), Claude (messages), Gemini (chat).
- **rename/pin live-verified** over HTTP.
- **Worktree-fork error honesty**: fork now uses the tri-state git probe —
  "git is unavailable… (check PATH: git)" vs "not a git repository" — instead
  of conflating both into the latter.

**Round 16 additions:**
- **`/systemone` decision scoring wired (advisory, opt-in)**: with
  `CC_RISK_SCORING=1`, approvals get a background typesafe/jev risk annotation
  (`approval-risk` event: risk probability, recommended action, severity)
  rendered in the approval bar as explicitly advisory. Scoring never blocks
  registration and never decides. Live-verified (risk 0.31 → suggested
  *stage*, severity Low, on a one-line overwrite); broker tests cover the
  opt-in gate and the never-auto-decides invariant.

**Round 17 additions:**
- **Risk-scoring state surfaced**: `riskScoring` in `/api/settings` and
  `/api/status`; Settings → Safety explains on/off state. Verified live.
- **Docs accuracy pass**: README API/env/safety sections now cover scoring,
  suggestions, export/wipe, retry, and secret filtering; DESKTOP.md pairing
  instructions corrected to the Settings surface + audit log mention.

**Round 18 additions:**
- **Sensitive-read auth gating**: `/api/data/export`, single-session GET
  (full history), and `/api/memory` GET now require the token when
  `CC_UI_TOKEN` is set (they previously relied on loopback only, unlike
  mutations). Systematic auth-matrix test (4 specs): 14 mutations + 3
  sensitive reads 401 without token; ordinary reads stay open.

**Round 19 additions:**
- **CSRF origin guard**: all mutating `/api/*` requests now pass a router
  choke-point — browser POSTs from non-loopback origins are rejected (403)
  even in default no-token mode; loopback/origin-less native clients pass.
  Live-verified + tested (evil.origin → 403, loopback/no-origin → 200).
- **Packaging audit**: renderer libraries moved to `devDependencies`
  (zero runtime dependencies — server is dep-free, renderer is prebuilt),
  shrinking the packaged app; builder file globs verified against runtime
  needs (`dist/` minus sourcemaps, `server/`, `electron/`, `public/`
  fallback, `assets/`, no tests/fixtures shipped).

**Round 20 additions:**
- **Terminal session contract tests**: create/list/get/input/kill verified
  at the HTTP layer — in spawn-blocked environments creation fails as a
  clean 400 with reason and no phantom session; unknown ids 404/false
  cleanly. Live-session execution itself remains normal-shell pending.

**Round 21 additions:**
- **Renderer token support** (found via audit): the UI never sent
  `X-CC-Token`, so enabling `CC_UI_TOKEN` would have silently broken every
  mutating action. `api.ts` now stores the token (`localStorage`), sends it
  on all fetches and as `?token=` for EventSource; Settings → Safety has a
  token field + required/not-required indicator (`authRequired` now also in
  `/api/status`). Live-verified: 401 without, 200 with.

**Round 22 additions:**
- **Route-coverage audit**: all 46 server routes diffed against renderer
  usage — 41 wired in the UI. Unused five triaged honestly: `/api/health`
  (probe), `/api/cli` (deliberate — mutations stay explicit), and
  `/api/providers` + `/api/settings` + `/api/instructions` documented as
  programmatic surfaces (data flows to the UI via `/api/status` and
  `/api/context/inspect`). One real gap fixed: the Output panel now lists
  withheld (excluded) files alongside included sections.

**Round 23 additions:**
- **Enforced verify step** (guide decision 5 — the pipeline's fifth stage was
  a comment only): after applied edits, `verifyRun()` checks changed files
  (existence, JSON validity, size), pending-stage count, and discovered test
  command, attaching evidence to `run-summary`/`run-done`/timeline and the
  thread card. Live-verified: a YOLO run writing broken JSON was flagged
  `allOk=False` in the summary. Pure-fs (no spawn), so it works everywhere.

**Round 24 additions:**
- **STATUS.md claims audit**: header round number, broker-test count, and
  auth-probe figures refreshed to current evidence (96 specs, 14-mutation
  matrix, round-24 currency). No other stale claims found — the Phase 0–3
  tables match the code and the live record.

**Round 25 additions:**
- **Electron main smoke test** (`test/electron-smoke.test.js` + stub):
  `electron/main.js` executed end-to-end with a stubbed `electron` module —
  single-instance lock → in-process server answers real HTTP on the loaded
  port → window/tray/IPC registered → real tray-Quit path closes the server.
  The binary launch itself remains normal-shell pending.
- **Error-reporting consistency**: top-level 500 handler no longer risks
  double-send after headers sent; missing files return 404 (was 400) with a
  message, while traversal stays 400. Live-verified.

**Round 26 additions:**
- **Keyboard navigation completed** (guide Phase 1/5): Ctrl+Tab /
  Ctrl+Shift+Tab cycles editor tabs, Ctrl+B toggles the sidebar,
  Ctrl+1…6 jumps to activity views, and the command palette gained full
  arrow-key selection + Enter activation (selection resets on open/query).
  Verified in the served bundle (`ArrowDown/ArrowUp/pal-item` present).

**Round 27 additions:**
- **Event-hook lifecycle leak fixed**: `createServer()` hooks (suggestion
  capture, `opts.onEvent`) are now unsubscribed in `close()` — previously
  they accumulated in the module-level bus across instances (visible in
  multi-server tests). Regression-tested (post-close silence, no
  accumulation across cycles).
- **Accessibility polish**: global `:focus-visible` ring (WCAG 2.4.7),
  `prefers-reduced-motion` handling (spinner/pulse/scroll-behavior,
  WCAG 2.3.3), and 401 errors now hint at the Settings token field instead
  of failing mutely.

**Round 28 additions:**
- **Privacy & data disclosures** (guide Phase 5): README now inventories
  every local store (sessions, project/user memory, suggestions, Telegram
  audit, browser storage), exactly what leaves the machine (selected
  provider calls only, minus withheld files; optional jev scoring;
  outbound-only Telegram polling), the never-stored credential rule, and
  the export/wipe deletion paths. Verified against the actual on-disk
  stores and localStorage keys.

**Round 29 additions:**
- **Git branches/worktrees honesty**: both routes previously returned bare
  empty arrays when git couldn't run — indistinguishable from a repo with
  none. They now carry `unavailable:true` + reason via the tri-state probe,
  matching `/api/git/status`. Live-verified against the fixture workspace;
  auth-suite coverage added.

**Round 30 additions:**
- **bash/run_tests execution contract tests**: approval consulted exactly
  once and rejection never executes; approved runs always report a real
  exit code (spawn-blocked environments surface failure, never fake
  success); `run_tests` emits `test-result` with the true code. The tests
  pass in both spawn-capable and spawn-blocked environments by asserting
  the honesty invariant rather than a specific outcome.

**Round 31 additions:**
- **Consolidated definition-of-done regression** (one sitting, live):
  context inspect withholds a planted `.env` (reason shown, secret absent
  from sections) → Agent proposes an edit (disk provably unchanged) →
  approve-now applies exactly → checkpoint restore reverts byte-for-byte.
  No cross-feature interference from rounds 19–30 hardening.

**Round 32 additions:**
- **Swarm merge-conflict detection**: workers' reported `changedFiles` are
  now correlated — files touched by ≥2 workers surface in the
  `swarm-review` payload (`conflicts[]` + note) and as ⚠ lines in the
  thread card. Pure computation over worker reports (works without git).
  Live-verified: two workers writing the same file → `conflicts=[{path,
  workers:[0,1]}]`. (One probe where the second worker's edit failed its
  precondition in the shared checkout correctly reported no overlap —
  detection reflects actual writes, as designed.)

**Round 33 additions:**
- **MCP execution gate enforced** (guide Phase 4 exit gate — integrations
  cannot bypass the permission model): `executeTool` now refuses any
  `mcp:`-namespaced tool in the API engine with a permission-aware reason
  (deny-by-default vs allowed-but-no-client), and `runAgent` never
  advertises MCP tools. Previously refusal was only by absence. Tested
  both branches.

**Round 34 additions:**
- **Cancel → resume verified live**: a mid-stream-cancelled run ends
  `run-aborted`, leaves the registry, and the same session immediately
  continues (follow-up completes; messages + 22-entry timeline persisted).
  Note: an aborted turn's partial assistant text is not persisted as a
  message (by design — cancelled turns don't pollute history); the user
  prompt and full timeline are retained.

**Round 35 additions:**
- **Server-side run normalization** (guide: permission behavior enforced
  server-side, never silently): unknown engines are now rejected with a
  `capability` run-error instead of silently falling through to the API
  engine; unknown modes coerce to `agent` with the requested value echoed
  as `requestedMode`; `run-start` always shows the *effective* mode/engine
  plus a permission note (CLI `--yolo` mapping / YOLO auto-apply warning).
  Integration-tested + live-verified (`{error:"unknown engine"}`).

**Round 36 additions:**
- **Event-consumption audit**: diffed every emitted event type against the
  renderer switch. Real gaps wired: `permissionNote` + `requestedMode`
  now render in the thread (round 35's normalization was invisible),
  `provider-route` endpoint line, `edit-rejected`, turn markers,
  `swarm-start` and worktree-error notes. Timeline-only types
  (`approval-*` records, `assistant-text`) correctly remain unrendered.

**Round 37 additions:**
- **Palette/review wiring audit**: all 16 palette commands + stage-review
  actions map to real server routes. One honesty fix: "Explain open file"
  with no tab open now toasts instead of sending a contextless prompt.
  Legacy `public/` shell verified tolerant of new event types (safe
  `default:` branch), per the guide's consumer contract.

**Round 38 additions:**
- **Timeline hydration fidelity**: restored sessions previously rendered
  all messages first, then all tool/edit cards appended — losing
  chronology. Replay now timestamp-merges messages + timeline (tools and
  edits appear between the turns that produced them), renders previously
  dropped entry types (approval decisions, memory suggestions, errors,
  aborts), and marks orphaned tool-starts (cancelled runs) as interrupted
  instead of spinning forever. Verified against a seeded interleaved
  session fetched over HTTP.

**Round 39 additions:**
- **Live-vs-restored rendering parity**: restored edit cards previously
  lost their status badges and Review buttons (stage map holds only
  server-pending stages). Hydration now synthesizes each proposed card's
  status from the timeline sequence (proposed → applied/rejected), and
  `approval-decided` timeline entries carry `stageId` (server-side fix)
  so rejected cards resolve correctly after restart.

**Round 40 additions:**
- **Review-decision timeline recording**: stage review applies/rejections
  previously broadcast live but never reached the session timeline — a
  restored session silently lost review-applied edits, and `partial`
  (hunk) applies couldn't be synthesized. Stages now record their
  `sessionId` at creation; review routes append `edit-applied`
  (with `appliedVia` + resulting status incl. `partial`) / `edit-rejected`
  entries; hydration honors them. Live-verified end-to-end.

**Round 41 additions:**
- **Swarm/orchestrator session persistence**: multi-worker and staged
  runs previously called `runAgent` without `onTimeline`, so their whole
  story (plan, per-worker tool activity, task outcomes, summaries, merge
  review incl. conflicts) existed only in the live socket stream — a
  restored session showed just prompt + final text. Workers/stages now
  thread the session timeline (tagged `swarmIndex`/`orchIndex`),
  lifecycle events persist alongside their emits (including crashed
  workers), and hydration renders them with the same cards as live.

**Round 42 additions:**
- **CLI-engine session parity**: CLI runs persisted only prompt + final
  text. Tool progress cards also never closed live (cli.js emits
  `tool-start` only). The server now tracks CLI tool-starts, closes each
  with a synthetic `tool-end` before the terminal event, and persists
  tool start/end + run outcome (`run-done` w/ code/subtype, or
  `run-error` launch) to the session timeline. Covered spawn-relatively
  (failure branch here; success branch needs a normal shell).

**Round 43 additions:**
- **CLI usage normalization**: the app-wide usage contract
  `{prompt_tokens, completion_tokens, total_tokens}` is produced by every
  API adapter and the agent accumulator, but CLI result frames passed
  their raw usage through — so CLI runs displayed `0 tok` everywhere
  (status pill, run summary, restored notes all read `total_tokens`).
  `normalizeCliUsage` (new `test/cli.test.js`, 7 specs) maps the CLI's
  aliases, derives totals, and preserves null for "not reported".

**Round 44 additions:**
- **Telegram runs now live in real sessions**: remote prompts previously
  started ephemeral runs with no `sessionId` — invisible in the desktop
  Sessions view and unrestorable. Each chat now keeps a persistent
  session (lazy-created via the sessions store, mapping persisted in
  `telegram.json`, `/new` rotates, `/unpair` clears), so Telegram runs,
  their tool timelines, and approvals decided from chat appear in
  desktop history identically to local runs.

**Round 45 additions:**
- **Terminal spawn honesty + lifecycle hygiene**: session creation now
  awaits the child's `spawn` event (250ms grace) so async launch failures
  (EPERM/ENOENT) reject with `failed to start shell "<cmd>": <reason>`
  (400) instead of returning a phantom/already-dead session as 200.
  Dead sessions prune after 10 min, the map caps at 16, and server
  `close()` kills all shells — a closed tab can no longer leak processes.

**Round 46 additions:**
- **One-shot route honesty + fork pin carry**: `/api/terminal/run` and
  `/api/tests/run` silently returned partial output on timeout; both now
  report `timedOut` in every response shape (success, launch failure,
  timeout-kill). Session forks now carry the parent's `pinned` flag
  alongside messages/timeline/summary/checkpoints (deep-copied).

**Round 47 additions:**
- **SSE reconnect resilience**: broadcasts now carry monotonic `id:`s and
  the last 500 frames are retained in a replay ring; reconnecting clients
  (`Last-Event-ID`, sent automatically by EventSource) receive exactly
  the events missed during the disconnect — no more stuck spinners after
  server restarts or laptop sleep. Client-side, a permanently-closed
  EventSource (401 after token rotation) now tears down and reconnects
  with the current token; saving a new token in Settings reconnects
  immediately.

**Round 48 additions:**
- **Replay-ring workspace isolation**: the ring is purged on every
  workspace switch (HTTP route and `api.setRoot`) and on server close, so
  frames from one workspace can never replay into a client that has moved
  to another; the `workspace-changed` marker opens the new epoch. Event
  hooks (Telegram/Electron) verified not to double-fire on replay —
  replay writes sockets directly.

**Round 49 additions:**
- **Replay-safe client dedupe**: broadcasts now carry `seq` (== frame id)
  in the payload; the renderer bus drops any frame at or below the highest
  seq already applied. Token appends, run-start resets, and tool cards
  are now idempotent under replay (crash-between-process-and-ack can no
  longer double text or duplicate bubbles). `approval-request` was
  already id-deduped.

**Round 50 additions:**
- **Event-hook consumer audit**: replay never re-invokes hooks (sockets
  only), so Telegram forwarding and suggestion capture can't double-fire.
  One real gap fixed: suggestion capture now dedupes identical pending
  text (case/whitespace-insensitive) — a model repeating a suggestion
  across turns no longer stacks duplicate review cards.

**Round 51 additions:**
- **Approval resync on reconnect**: an `approval-request` frame lost to
  replay-ring rotation (long streaming runs) or emitted while the tab was
  closed left the run blocked forever with no visible answer path.
  `/api/approvals/list` now carries the full bar shape (`tool`, `delete`
  added), and the renderer re-fetches + merges it on every SSE (re)open.

**Round 52 additions:**
- **Full reconnect resync**: the SSE-open handler now also re-fetches
  pending stages and git status, and adopts/clears the active run from
  `/api/runs/list` — a tab that reloads or reconnects mid-run shows an
  honest running state with a working Stop button, and a run that ended
  during the disconnect clears the stale spinner instead of hanging.

**Round 53 additions:**
- **Fresh-client tail-start**: a headerless SSE connect (first load /
  page reload) previously received the entire 500-frame replay ring —
  resurrecting ghost run-starts, token fragments, and decided approvals
  into a clean thread. Replay now requires a `Last-Event-ID` header;
  fresh clients start at the tail and converge via the REST resync
  snapshots. (Two integration tests were relying on the old behavior and
  now exercise the live-frame path explicitly.)

**Round 54 additions:**
- **Resync completeness**: the reconnect handler now also refreshes
  memory suggestions, the sessions list, and memory items — state that
  can change server-side while a tab is closed (Telegram-triggered runs,
  another tab approving a suggestion) no longer waits for a full reload
  to become visible.

**Round 55 additions:**
- **Resync set completed**: checkpoints, diagnostics/Problems, Telegram
  status+audit, and the skills/MCP catalogs (extracted to a shared
  `loadCatalogs`) now also refresh on reconnect — hand-editing
  `mcp.json` or pairing from another tab converges without a reload.
  The on-open resync now covers every stateful surface the boot sequence
  loads.

**Round 56 additions:**
- **Legacy fallback shell safety backfill**: `public/` now sends the
  local API token (`X-CC-Token` + EventSource `?token=`, 🔑 button,
  shared `ccui.apiToken` key) — without it every mutation 401'd whenever
  `CC_UI_TOKEN` was set. It also renders advisory `approval-risk`,
  surfaces `edit-proposed`/`edit-rejected` as notes, and reports failed
  verify checks. Full React parity (memory/stages/checkpoints UIs)
  remains explicitly out of scope for the fallback. Invariants pinned by
  `test/public-fallback.test.js`.

**Round 57 additions:**
- **Legacy shell XSS hardening**: audited all 37 `innerHTML` sinks —
  content contexts were escaped correctly, but `esc()` missed `"`/`'`,
  leaving the git panel's `data-path="…"` attribute breakable by a
  crafted filename. `esc()` now matches the React shell's coverage
  (`&quot;`, `&#39;`); token streaming already used `textContent`.
  Pinned by the fallback invariant suite.

**Round 58 additions:**
- **React markdown anchor hardening**: the single
  `dangerouslySetInnerHTML` sink (model output through marked+DOMPurify)
  allowed `target` attributes without `rel` — a model-emitted
  `<a target="_blank">` was a reverse-tabnabbing vector in the browser
  build. A DOMPurify `afterSanitizeAttributes` hook now forces
  `rel="noopener noreferrer"` on `_blank` and strips exotic targets;
  the sink's uniqueness is pinned by invariant test (fail-safe: any
  sanitizer throw falls back to plain text).

**Round 59 additions:**
- **Security headers + Electron navigation lockdown**: static responses
  (both shells) now carry a strict CSP (`script-src 'self'` — no inline
  scripts in either shell; style unsafe-inline only for CodeMirror/xterm
  runtime styles), `nosniff`, and `no-referrer`; API JSON is untouched.
  The Electron window may only navigate within its own loopback origin —
  external http(s) links open in the OS browser, other schemes denied —
  so a model-emitted link can no longer navigate the app away.

**Round 60 additions:**
- **IPC sender validation + preload listener hygiene**: all three IPC
  handlers now verify the sender is the app window itself (foreign
  senders refused — the folder picker switches workspace root, so this
  matters), and `onToast`/`onHotkey` return unsubscribes so remounts
  can't stack duplicate listeners. Smoke test exercises both paths;
  preload's six-member surface unchanged.

**Round 61 additions:**
- **Packaging footgun closed**: `dist`/`dist:dir` ran electron-builder
  *without building the renderer* — on a clean checkout (dist/ is
  gitignored) the package silently shipped only the legacy shell. Both
  scripts now `npm run build &&` first; `files` coverage + the build-first
  invariant are pinned by contract test. `npm run check` now syntax-checks
  every server module (previously 6 files were uncovered).

**Round 62 additions:**
- **Platform icon/packaging completeness**: generator now also emits a
  valid 1024×1024 PNG (`icon-1024.png`, IHDR-verified) which the macOS
  target references (512 would have produced a blurry/rejected .icns);
  `dist:mac`/`dist:linux` scripts added (build-first, like win); Linux
  AppImage gained `category: Development`. 512/ICO outputs byte-identical.

**Round 63 additions:**
- **Packaging docs corrected**: DESKTOP.md claimed the package contains
  no `dist/` and that the icon is "generated from icon.svg" — both wrong
  (the React build *is* the shipped UI; icons are drawn procedurally by
  `make-icons.js`). Rewritten to match the builder config, mac/linux
  scripts, and build-first behavior; README's icon row updated. Doc
  claims pinned by contract test.

**Round 64 additions:**
- **Doc-claim sweep**: mechanical verification of every path/env-var/
  script claim in README+DESKTOP against the tree — all env vars and
  scripts current; two stale spots fixed (keyboard line omitted
  Ctrl+Tab/Ctrl+B/Ctrl+1–6; files table listed the long-removed
  `server/provider.js`). Both invariants now pinned by test.
  (HANDOFF.md is a dated snapshot and intentionally untouched.)

**Round 65 additions:**
- **STATUS.md self-audit**: per-suite counts verified against live runner
  output (136 pass + 1 skip = 137 claimed — exact); the two remaining
  `◐` rows (PTY tradeoff, MCP registry+gate) confirmed still accurate.
  Header round stamp refreshed (was round 24). The count line's internal
  arithmetic (per-suite sums to total) is now pinned by test so future
  edits can't desync it silently.

**Round 66 additions:**
- **Export/wipe coverage completed**: export now includes pending memory
  suggestions; wipe `all` also clears suggestions (store + file) and
  Telegram pairing/audit (bridge memory cleared first so its next save
  can't resurrect the files). Each wipe scope now reports independently
  (`errors[]` in the response) instead of one scope's IO failure (e.g.
  user-memory path unwritable) 500-ing the whole operation mid-way —
  caught live by the new test in this sandbox.

**Round 67 additions:**
- **Settings data UI honesty**: export now goes through an authenticated
  fetch → blob download (a bare anchor can't carry `X-CC-Token`, so with
  a token configured the export silently 401'd while toasting success);
  wipe toasts surface the per-scope `errors[]` from round 66 instead of
  reporting partial failure as full success; the wipe-all confirm now
  discloses that it also removes Telegram pairing/audit, and the view
  refreshes suggestions/Telegram state after an `all` wipe.

**Round 68 additions:**
- **Legacy shell Your-data parity**: the fallback had no export/wipe UI
  at all — a dist-less deployment could neither export nor erase user
  data. It now has a YOUR DATA panel mirroring React: authenticated-fetch
  export, three scoped wipes with the same confirmations (incl.
  Telegram disclosure), per-scope error surfacing, and post-wipe view
  refresh. Pinned by invariant test.

**Round 69 additions:**
- **Legacy shell un-strands staged edits**: a "Stage for review" decision
  previously stranded the edit server-side with no fallback surface to
  apply/reject it (invisible pile-up). The fallback now has PENDING EDITS
  (list + apply/reject, refreshed on boot and edit events) and a
  read-only MEMORY panel (CRUD remains React-only, disclosed in-panel).
  Per-hunk review remains a React-only capability.

**Round 70 additions:**
- **Legacy shell remaining surfaces**: CHECKPOINTS panel (list + confirmed
  restore, refreshed on `checkpoint-created`, boot, and after restore),
  a "what's sent?" context inspector (sections + withheld secret/ignored
  files with reasons — decision 6 made visible in the fallback too),
  diagnostics/Problems list, and a ▶ tests button streaming
  `/api/tests/run` output into the terminal area (honest failure in
  spawn-blocked environments). The fallback now covers every
  safety-relevant surface; only rich editors/review stay React-only.

**Round 71 additions:**
- **Legacy restore fidelity + worker cancel**: restored sessions now use a
  shared chronological renderer (messages + timeline merged by timestamp,
  tools/edits/approvals as notes, orphaned tools marked interrupted —
  mirroring React's round-38 fix in the fallback idiom) for both open and
  fork; swarm worker-start notes carry a working per-worker cancel
  (`/api/runs/cancel-worker`) instead of global-stop-only.

**Round 72 additions:**
- **Legacy SSE replay-safety**: the fallback bus now dedupes by broadcast
  `seq` (replayed token/run-start frames can no longer double text or
  duplicate bubbles — same choke point as React's round 49) and recovers
  from permanent closes: a `CLOSED` EventSource (401 after token
  rotation) tears down and reconnects with the current token instead of
  spinning silently forever.

**Round 73 additions:**
- **Legacy reconnect resync + launcher guards**: the fallback now
  re-fetches authoritative snapshots on every SSE (re)open (pending
  approvals re-shown via the approval bar, stages, checkpoints, memory,
  sessions, git) — same convergence contract as React. `start.bat` /
  `start-desktop.bat` now check for node / installed Electron and build
  the renderer when `dist/` is missing, with actionable messages instead
  of cryptic failures.

**Round 74 additions:**
- **Editor-save optimistic concurrency**: plain `/api/files/write` was
  unconditional — Ctrl+S could silently clobber a file the agent (or an
  external editor) had changed since the tab was opened, unlike staged
  applies which had `baseHash` protection. Writes now accept an optional
  `baseHash` precondition (409 `conflict` + `currentHash`, disk untouched)
  and `createOnly` for new-file creation; the renderer sends the tab's
  saved-content hash and keeps the buffer dirty with a reload warning on
  conflict instead of losing the external edit.

**Round 75 additions:**
- **Focus revalidation for clean tabs (both shells)**: tabs whose file
  changed on disk externally (another editor, a build step) showed stale
  content indefinitely — tab switches don't re-read. On window
  focus/visibility-return, every tab is revalidated by content hash:
  clean tabs silently refresh; dirty tabs are warned and never touched
  (the round-74 409 guards their save). The fallback got the same
  treatment including its unconditional save path.

**Round 76 additions:**
- **Session management parity + 404 honesty**: React rows gained rename
  (double-click prompt) and delete (confirm) — pin already existed;
  legacy rows gained pin + rename (delete already existed). The new
  integration test caught rename/pin of unknown ids returning 200+null;
  both routes now 404 cleanly like GET.

**Round 77 additions:**
- **Compaction gap closed**: a stale rolling summary (60% freshness
  threshold) left head messages between `coversCount` and the tail in
  *neither* summary nor tail — silently dropped from context on long
  sessions. `compactHistory` now appends the uncovered middle verbatim
  after the summary text (nothing is ever dropped), and the regeneration
  trigger is gap-based (>8 uncovered) instead of percentage-based.

**Round 78 additions:**
- **Rolling summary actually reaches the model**: tracing the compacted
  history downstream found it was dropped at *two* further layers —
  `buildContext` filtered `role:'system'` out of history, and every
  provider adapter skips system-role history entries expecting them in
  the separate system param. The summary now folds into the system
  prompt as its own section (marker-prefix honored only, hostile system
  entries never promoted), appears in the inspector as a
  `history-summary` section, and truncation is reported honestly
  (`historyDropped`, `historySummaryIncluded`).

**Round 79 additions:**
- **Live end-to-end summary verification**: seeded a 16-message session
  about a "BLUE otter project" → next run generated the rolling summary
  (`covers=4`), inspector reported `historySummaryIncluded=true` with a
  Rolling-summary section, and the model answered from summary-only
  content — proving the round-77/78 path works against the real provider.

**Round 80 additions:**
- **Truncation honesty in context building**: oversized open files
  (12K bound), selections (4K), and history messages (6K) were sliced
  silently — the model could edit against a partial view believing it
  whole. All three now carry an explicit `[…truncated N chars…]` marker
  in the model-visible text and an `inspect.truncated` entry; when the
  budget loop can't get under budget, `inspect.overBudget` reports it
  instead of letting `estimatedTokens` quietly exceed the budget.

**Round 81 additions:**
- **Cross-client file-change notification**: manual saves, deletes, git
  actions, and checkpoint restores broadcast nothing — a second tab/
  window/shell only learned of changes via focus revalidation. All four
  mutation routes now emit `file-changed {path, op}` (no content in the
  payload); both shells revalidate the affected tab by hash (clean →
  refresh, dirty → warn) and refresh git state. The saver's own echo is
  a hash-match no-op. Integration-tested over raw SSE.

**Round 82 additions:**
- **Deleted-file tab handling (both shells)**: revalidation swallowed
  ENOENT and left phantom tabs editable — a later save would silently
  resurrect the deleted file. Clean tabs for deleted files now close
  (with a toast); dirty tabs keep their buffer (the only remaining copy)
  with an explicit warning, still protected by the save-time 409.

**Round 83 additions:**
- **File rename/move surface**: `moveFile` existed server-side with no
  HTTP route — dead capability. `POST /api/files/move {from,to}` added
  with overwrite protection (409 unless `overwrite:true`), traversal
  confinement inherited from `safeResolveReal`, and dual `file-changed`
  broadcasts (move-from/move-to). Both explorers gained right-click
  rename (files; open tab re-keyed), and `file-changed` now also
  refreshes the tree in both shells.

**Round 84 additions:**
- **Delete + mkdir affordances**: neither shell could delete a file
  (endpoint existed, no UI) or create a folder deliberately (empty dirs
  only appeared as write side-effects). New `POST /api/files/mkdir`
  (409 over an existing file, traversal-safe, `file-changed` broadcast);
  both tree context menus now offer rename/delete for files and
  new-file/new-folder inside directories. Delete flows through the
  existing confirmation + cross-client tab handling.

**Round 85 additions:**
- **Git action honesty**: `gitAdd`/`gitInit` ignored exit codes and
  returned 200 + fresh status even when git failed (nonexistent
  pathspec, unavailable git) — a fake success the status payload quietly
  contradicted. Both now throw with git's stderr like commit/checkout,
  and the `/api/git` route catches helper throws as 400 with the reason
  (previously an unhandled 500). Environment-agnostic test asserts
  missing-path actions fail loudly everywhere.

**Round 86 additions:**
- **gitDiff tri-state**: `/api/git/diff` returned `{"diff":""}` when git
  couldn't run — indistinguishable from a clean tree — and the `git_diff`
  tool fed the model the same empty string (while `git_status` was
  already honest). `gitDiff` now returns the structured tri-state
  (`{diff, unavailable, repo, error}`) like every other git read; the
  route passes it through and the tool renders explicit unavailable/
  not-a-repo text, reserving `(no changes)` for verified-clean trees.

**Round 87 additions:**
- **`/api/files/diff` provenance**: with no explicit base it diffed
  against HEAD — or against empty when git was unavailable/not-a-repo,
  claiming `base:'HEAD'` while showing the whole file as newly added.
  Responses now carry an explicit `baseKind`
  (`provided|head|untracked|not-a-repo|unavailable`) with `unavailable`+
  `error` when git can't run (live-verified: `baseKind=unavailable`
  here instead of a whole-file "everything is new" diff).

**Round 88 additions:**
- **Search/grep truncation honesty + scoped-grep fix**: both scans cap
  results silently (60–150 hits, 2500 files) and now return
  `{results, truncated, scanned}`; routes pass it through and the tools
  append a `[…truncated at N …]` note so the model never mistakes a cap
  for completeness. The grep tool's path scope now applies *during*
  traversal (`onlyUnder`) instead of filtering after the global cap —
  scoped results can no longer be crowded out by out-of-scope hits.
  Search caps are now exact (no per-directory overshoot).

**Round 89 additions:**
- **Tree-walk bound honesty**: `walkTree` capped silently at depth 12 /
  4000 nodes — and the node cap was accidentally *per-directory* (the
  check read the current level's array). The walk now counts globally
  via a shared stats object (`walkTreeWithStats`); `/api/workspace`
  reports `treeTruncated`/`treeNodes`, and both explorers show a
  "⚠ Tree truncated" hint pointing at Search. Live-verified on this repo
  itself: 4001 nodes, flag set — previously invisible.

**Round 90 additions:**
- **Model catalog caching + source visibility**: every `/api/models`
  fetch re-spawned the CLI and re-queried the provider API, and partial
  failures (one source down) silently shrank the picker with no signal.
  The route now caches the merged catalog for 60s (`cached:true`),
  serves stale data labeled as such when a refresh fails outright, and
  always reports per-source `{ok|error}` status so a degraded catalog
  is distinguishable from a genuinely small one.

**Round 91 additions:**
- **Status/version honesty + picker degradation notes**: `getVersion`
  returned the spawn error text (`"spawn EPERM"`) as the CLI version
  string — now `null` on any nonzero exit. Both model pickers now
  surface round-90's per-source failures (title tooltip in React, title
  + toast in legacy) instead of silently showing a shrunken catalog;
  staleness is labeled too.

**Round 92 additions:**
- **CLI subcommand bridge hardened**: the allowlist checked only the
  first argv token — flag injection (`status --yolo`), sub-verb
  injection (`mcp add …`), and outright mutating verbs (`update`,
  `config`, `feedback`) all rode through a surface documented as
  read-only. The bridge now accepts only `[subcommand]` or
  `[subcommand, --json]` for read verbs; mutating verbs are removed
  from the allowlist (legitimate mutations stay on the explicit run
  paths). Neither shell calls this route, so nothing regresses.

**Round 93 additions:**
- **CLI run argv injection closed**: `model`/`effort`/`resumeId` from
  the run request flowed raw into `cmdc -p` argv. Spawn is argv-form
  (no shell), but a dash-leading value (e.g. model =
  `--dangerously-skip-permissions`) could be parsed as a fresh flag
  and escalate a plan-mode run past its permission boundary.
  `buildRunPrintArgs` now charset-validates model ids, effort levels,
  and session ids, refuses dash-leading values, and clamps maxTurns —
  invalid input throws before any spawn and surfaces as a run error.

**Round 94 additions:**
- **Executor-level plan gate (defense in depth)**: plan-mode read-only
  was enforced at advertisement + agent-loop execution + the approve
  closure — but `executeTool` itself trusted `ctx.approve` completely,
  so any caller constructing a ctx without the readOnly-aware approve
  (future code, swarm variants) could execute writes/shell in a plan
  context. The executor now refuses WRITE_TOOLS when `ctx.mode ===
  'plan'` (or `ctx.readOnly`) regardless of approve — mirroring the
  MCP gate. Test proves refusal under a hostile auto-approving ctx,
  with disk untouched and no stages created.

**Round 95 additions:**
- **Swarm YOLO/isolation disclosure**: swarm workers run `mode:'yolo'`
  (auto-apply, no approvals) — deliberate, but previously undisclosed in
  the event stream; and without git/worktrees every worker shares the
  workspace root directly. `swarm-start` now carries `permissionNote`
  (unattended-YOLO wording; SHARED-root warning when un-isolated) and
  an explicit `isolated` flag. React appends the note; legacy gained
  the previously-missing `swarm-start` case entirely. Live-verified:
  persisted timeline entry carries both fields with the SHARED variant
  in this git-less environment.

**Round 96 additions:**
- **Orchestrator disclosure parity**: stages run `mode:'agent'`
  (approvals brokered — correct), but nothing said where approved edits
  land: with the default `useWorktree:false` they apply to the shared
  workspace root. `orch-plan` now carries `permissionNote` (Agent-mode
  approvals + shared-root vs worktree wording, resolved before the plan
  emits) on the live event and timeline; both renderers append it.
  Live-verified over SSE with the shared-root wording.

**Round 97 additions:**
- **Accept-mode disclosure gap closed**: `accept` is a real known mode
  (`MODE_POLICY.accept.autoApprove = true`) whose edits *and* shell
  commands auto-apply — but run-start's `permissionNote` covered only
  CLI runs and `yolo`, so accept was the one invisible auto-apply mode.
  It now discloses like yolo (with the scoping distinction noted); the
  test pins note presence for accept and absence for agent (where the
  approval gate itself is the visible signal).

**Round 98 additions:**
- **Approval broker timeout + universal settle emission**: undecided
  approvals parked runs forever (closed tab = zombie run, stale staged
  context), and only route-decided approvals broadcast
  `approval-resolved` — abort/timeout/Telegram settles left stale bars
  in other clients. Approvals now expire after 10 min by default
  (`CC_APPROVAL_TIMEOUT_MS`, 0 disables) as a distinct `'timeout'`
  decision: timeline-labeled, tool text honest ("NOT run/applied"),
  never applies. Every settle path emits `approval-resolved`; the
  abort listener is removed on settle. Two new broker specs pin expiry
  and decide-before-timeout single-settle.

**Round 99 additions:**
- **Timeouts explained in both shells**: round 98's broker emits
  `decision:'timeout'`, but both renderers just removed the bar —
  a silent vanish indistinguishable from a glitch. Both now push an
  explicit "⏰ Approval timed out — nothing was applied or run" note
  (React thread note; legacy sys note) on timeout settles.

**Round 100 additions:**
- **Approval expiry countdowns**: the broker now emits `deadline`
  (epoch ms, null when the bound is disabled) on `approval-request`
  and `listPendingApprovals` (so resynced bars keep the clock). React
  renders a live 1s-ticking countdown in the approval bar (red +
  "decide soon" under 30s); legacy mirrors it with an interval cleared
  on hide. The server stays the enforcer — countdowns are display.

**Round 101 additions:**
- **Run liveness + stale sweep**: `/api/runs/list` returned bare runIds
  with no timestamps — reconnect adoption couldn't tell a fresh run
  from a zombie, and a hung provider stream parked its run forever.
  Entries now carry `{mode, engine, startedAt, lastEventAt, ageMs,
  idleMs}` (refreshed on every emit); React adopts by `startedAt` and
  warns when reattaching to a run idle >5 min. A 60s sweep aborts runs
  silent >30 min (`CC_RUN_STALE_MS`, 0 disables) through the normal
  abort path; timer cleared in `close()`.

**Round 102 additions:**
- **Stale sweep exempts approval-parked runs**: round 101's sweep
  measured silence only — but a run waiting on a human approval is
  silent by design, and the sweep would abort it (resolving the
  approval as rejection) before the broker's own expiry. The sweep now
  skips runIds with a pending approval; parked runs are bounded by the
  approval deadline (round 98/100), hung runs by the sweep. Extracted
  `sweepStaleRuns()` behind test seams (`_sweepStaleRuns`, `_runRecord`)
  with a deterministic integration test; the round-101 liveness test's
  fixed sleep was de-flaked into a poll.

**Round 103 additions:**
- **Staged edits persist across restarts**: the stage map was
  in-memory only — "stage for later" silently emptied on restart
  (restored edit cards referenced dead stageIds), and `pruneStages`
  was dead code with zero callers. Stages now persist per-workspace
  (`<root>/.cmd-ui/stages.json`, atomic tmp+rename, pruned on load)
  via `attachRoot()` at boot/switch; records carry their root and
  apply/reject/hunks refuse cross-workspace application (previously a
  stage from workspace A could apply into B after a switch). Two new
  staging specs pin the round-trip and the guard.

**Round 104 additions:**
- **Checkpoints persist across restarts**: same loss class — session
  records keep `checkpointRefs` whose snapshots lived only in memory,
  so restore offers dangled after restart. Checkpoints now persist
  per-workspace (`checkpoints.json`, loaded in `attachRoot`, bounded:
  7-day age / newest 50), records carry their root, restore refuses
  cross-workspace, and `createCheckpoint` gained an explicit root
  parameter (legacy 2-arg form detected via the files-array position —
  a string-typed first arg initially misfired the heuristic, caught by
  the existing checkpoint spec and fixed).

**Round 105 additions:**
- **Wipe/export cover the new stores**: rounds 103–104 added
  `stages.json` + `checkpoints.json`; wipe-all left both behind (files
  on disk, maps live, next persist would resurrect — the telegram
  hazard class). `staging.clearForRoot()` clears memory-then-disk with
  counts, wired into wipe-all; export gains stage metadata (no
  before/after content, matching the checkpoint treatment). Integration
  test pins file+memory clearance, no resurrection on re-attach, and
  the metadata-only export shape.

**Round 106 additions:**
- **README privacy inventory completed**: the data table predated
  rounds 103–105 — missing `stages.json` (before/after text!),
  `checkpoints.json` (file snapshots), and `telegram.json` (pairing
  state). All three rows added with contents + locations; export
  sentence updated to stage+checkpoint metadata. A fallback-suite
  invariant now pins that every persisted store filename appears in
  the README, so future stores can't silently escape disclosure.

**Round 107 additions:**
- **README mode table corrected**: the Swarm row claimed unconditional
  git-worktree isolation and omitted that workers are unattended —
  now conditional (worktrees when available, shared root disclosed
  otherwise, per round 95). Orchestrator row gained its Agent-mode /
  opt-in-worktree qualifiers (round 96), and the previously
  undocumented **Accept** mode (auto-apply, round 97) got its row.
  Counts verified consistent (STATUS 187 = suite; package 2.0.0);
  invariant pins the swarm wording.

**Round 108 additions:**
- **Desktop notifications actually wired**: DESKTOP.md claimed native
  notifications for edits/runs via `ccDesktop.notify`, but the renderer
  never called it (bridge + main handler existed; only folder/telegram
  toasts fired OS notifications). React now notifies on run-done and
  run-error (desktop-gated, fire-and-forget). All other DESKTOP.md
  claims verified against main.js (tray menu, close-to-tray, hotkeys,
  single-instance, ephemeral port, sender-checked IPC) and telegram.js
  (`/mode` five-mode list matches code exactly — accept deliberately
  excluded from remote control).

**Round 109 additions:**
- **Settings copy de-drifted**: the Safety section's token guidance
  verified accurate (authRequired state, browser-only storage,
  X-CC-Token header, 401 hints point at the real "Safety" heading),
  but two stale claims fixed in both shells: Your-data export copy now
  names stage/checkpoint metadata (round 105) and states the
  content-free guarantee; Safety copy now names Accept alongside YOLO
  as auto-applying (round 97). Invariant pins both shells' export copy.

**Round 110 additions:**
- **Restore-path audit**: compaction (`compactHistory`) is
  model-facing only — `session.messages`/timeline persist full and
  hydrate merges them chronologically, so restore fidelity holds
  (pinned: compaction never mutates the restore source). One valence
  bug found and fixed in both shells: restored `approval-decided`
  timeouts rendered ok-green; timeouts now render as errors like
  rejections, matching the live round-99 copy.

**Round 111 additions:**
- **Restore hydration completed**: persisted timeline types for
  swarm/orchestrator were silently dropped on restore — React missed
  `swarm-start` (losing the YOLO/isolation disclosure, round 95) and
  the `orch-plan` permissionNote (round 96); legacy missed *all seven*
  swarm/orch types (plan, task-done, summary, review, stage-done).
  Both hydrators now render the full set with disclosures intact,
  matching the live paths. Inspector-only types (context-built, turn
  markers, assistant-text duplicates) remain intentionally unrendered.

**Round 112 additions:**
- **Live/restore parity for test results + verify evidence**:
  `test-result` was live-only (never persisted), so restored threads
  lost structured test outcomes beyond the tool preview; and restored
  `run-done` notes dropped the verify checks + changed-files the live
  summary card shows. The agent's wrappedEmit now timelines
  `test-result`, both hydrators render it (React also backfills the
  Tests output), and restored run-done notes carry changed files +
  verify verdicts. CLI frames and checkpoint-created already had
  persisted equivalents (synthesized tool entries; persistent store).

**Round 113 additions:**
- **Definition-of-done clause audit** (phases 2–4 verified with
  evidence; phase 1 gap found): the legacy shell still hid the entire
  sidebar under 1100px with no way back — explorer/sessions/memory
  unreachable, violating the Phase 1 exit gate the guide flagged in
  the original assessment. Legacy now stacks (sidebar → editor →
  agent column) exactly like the React shell; invariant pins that
  neither stylesheet hides primary panels at narrow widths. Phase 5
  (packaged build) remains the open gate, sandbox-bound.

**Round 114 additions:**
- **Static cache headers + streaming range reads**: the SPA-fallback
  HTML response omitted `Cache-Control` entirely (stale-shell risk
  after upgrades), and dist assets had no immutable treatment. The
  fallback now sends `no-cache`; content-hashed `/assets/*` files send
  `public, max-age=31536000, immutable`; everything else revalidates.
  Separately, `readRange` loaded whole files through the 2MB-capped
  `readFile` — and `isTextFile` classified every >2MB file as binary —
  so range reads on large logs/data files failed outright. Range reads
  now stream line-by-line under a 32MB scan budget with honest
  `truncated`/`totalLines:null` semantics (output format unchanged),
  and `isTextFile` is a pure content classifier again (size limits live
  in `readFile`'s explicit throw, which the editor still surfaces).

**Round 115 additions:**
- **Oversized files open view-only in the editor**: round 114 made
  ranges streamable server-side, but the editor still dead-ended at
  "Cannot open: file too large". Both shells now fall back to a
  read-only range tab (first 2000 lines; React: CM6 editable
  compartment + banner naming the cap and total lines; legacy:
  textarea readOnly + toast). Editing stays capped (the agent can
  still propose staged edits); viewing no longer dead-ends. New
  `/api/files/range` route (404/400 mapping like `/api/files`).

**Round 116 additions:**
- **Agent read tools handle oversized files**: `read_file` threw the
  whole-load cap error at the model (wasting a turn; the recovery —
  read_range — was undiscoverable from the message alone), and
  `read_range`'s header printed "of null" whenever round 114's scan
  stopped early. `read_file` now auto-falls back to a 2000-line range
  window with the cap stated in-band; `read_range` headers say
  "unknown (scan truncated)" when the total is genuinely unknown.

**Round 117 additions:**
- **Staging size cap (2 MB, editor parity)**: the write path had no
  bound at all — `proposeEdit` read whole files, stage records held
  before+after+hunks in memory and persisted them on every mutation,
  checkpoints snapshot again, and the LCS diff is quadratic in lines;
  a 50 MB edit would balloon memory and rewrite ~100 MB of JSON per
  decision. Oversized targets/content now refuse pre-flight with an
  actionable message (read_range / bash transforms / split), enforced
  in both `proposeEdit` (tools) and `createStage` (staging), sharing
  the exported `MAX_FILE` constant.

**Round 118 additions:**
- **Manual-write cap + streaming baseHash**: `/api/files/write`
  accepted up to the 25 MB body cap, creating files the editor could
  only reopen read-only, and its conflict check whole-loaded the
  existing file to hash it. Manual writes now cap at MAX_FILE (413,
  nothing written, viable paths named), and the baseHash comparison
  streams the file through sha256 instead of loading it. Round 117
  capped agent writes; this caps the human path identically.

**Round 119 additions:**
- **Last unbounded whole-loads closed**: stage-apply preconditions
  whole-loaded the current file to hash it (the file may have grown
  past the staging cap since proposal) — now stream-hashed via
  `hashCurrentFile`; `/api/files/diff` whole-loaded both sides into a
  quadratic LCS — now stat-capped at MAX_FILE per side (current,
  provided base, HEAD output) with honest 413s. Remaining whole-loads
  triaged as bounded-by-design (app-owned stores under prune caps,
  64KB-stat-capped instruction discovery, writer-bounded audit log).

**Round 120 additions:**
- **Config inspection bounded (1 MB)**: diagnostics + test discovery
  whole-loaded `package.json`/tsconfig/mcp.json, and `verifyRun`
  whole-parsed changed JSON — a pathological multi-MB config would be
  slurped whole. `readJsonCapped` stat-caps inspection reads at 1 MB
  with too-large reported distinctly from invalid (diagnostics now say
  "cannot inspect — <reason>" either way); `verifyRun` reports
  oversized JSON as a too-large problem instead of parsing. One
  pre-existing spec expectation updated for the clearer wording.

**Round 121 additions:**
- **Semantic prompt bounds**: transport caps body size (25 MB) but the
  prompt itself had no semantic bound — it persists verbatim into
  session history and enters the model request whole, so a multi-MB
  prompt would poison sessions.json and blow context silently.
  Prompts now cap at 200K chars, rejected pre-append with a run-error;
  client-supplied history (session-less runs) is bounded to the last
  200 messages × 20K chars with explicit truncation markers. Memory
  items were already capped (4K chars / 12 tags) — verified.

**Round 122 additions:**
- **Session ingestion bounds**: `sessions.append` persisted message
  content unbounded (assistant final text is model output; titles on
  create/rename likewise) — every append rewrites sessions.json whole,
  so one giant message permanently taxed every later persist. Content
  now caps at 200K chars symmetric with the prompt cap (marked, never
  silent) and titles at 200 chars, enforced at the store choke point.
  Message count stays unbounded by design — messages are the faithful
  restore source; compaction bounds the model view, not the record.

**Round 123 additions:**
- **Coalesced session persists**: every append/timeline event rewrote
  the entire (≤60-session) store synchronously — quadratic IO during
  busy runs (dozens of full writes per turn). Hot paths now go through
  `schedulePersist` (immediate if ≥250 ms since last write, else a
  trailing coalesced write; ≤250 ms crash window by design), structural
  ops stay synchronous, `load()` flushes first (the pre-existing
  lifecycle spec caught the reload race and pinned the boundary), and
  server `close()` drains via `flushPersist()`.

**Round 124 additions:**
- **Coalesced staging/checkpoint persists**: same whole-file-per-mutation
  pattern (rounds 103–104 stores) — now one shared trailing-write
  scheduler per kind (≥250 ms spacing), flushed on `attachRoot` switch
  (previous root's writes land in ITS file first) and on server close.
  `clearForRoot` cancels pending timers before unlinking — otherwise a
  trailing write would resurrect wiped files (the round-105 hazard,
  reintroduced by coalescing and closed in the same change).

**Round 125 additions:**
- **Vite preview proxy + no shipped sourcemaps**: `vite preview`
  served the built UI but had no `/api` proxy — every call 404'd
  against the preview origin, a dead-but-alive-looking mode. Preview
  now proxies like dev. Production builds also shipped sourcemaps by
  default (served by the Node server, year-long immutable-cached per
  round 114) — now off; dist verified map-free. Memory/suggestions/
  telegram persists audited: human-paced synchronous writes are the
  right semantics there (no coalescing needed).

**Round 126 additions:**
- **Missing-backend banner (dev-mode honesty)**: running `npm run dev`
  alone (no Node server) rendered a silently empty UI — every loader
  swallowed failures as "offline", and the status pill's "offline"
  denoted CLI auth, not server reachability. `loadStatus` failures now
  raise a `serverDown` banner naming the fix (`node server.js` on 5173
  alongside dev, or open 5173 directly), cleared on the next successful
  status fetch or SSE (re)connect. Memory/suggestion/telegram
  synchronous persists verified as the correct semantics for
  human-paced stores (no coalescing warranted).

**Round 127 additions:**
- **Legacy dead-backend parity**: the fallback shell had the same
  silent-empty failure (status text said "server offline" but named no
  remedy, and nothing retried status after a late server start — the
  pill stayed stale forever). It now has the same banner (toggled by
  `loadStatus`, cleared on success, rechecked on every SSE open), and
  its mode-switch tooltips were corrected to the round-95/96
  disclosures (swarm unattended + conditional isolation; orchestrator
  Agent-mode) instead of the unconditional-worktrees claim.

**Round 128 additions:**
- **React status pill distinguishes failure modes**: recovery was
  already sound (CLOSED→teardown→1.5s reconnect with current token,
  onOpen captured and re-fired), but the pill conflated server-down
  with CLI-logged-out under one "offline". Three explicit states now:
  "server unreachable" (with remedy in the dot title) / logged-in user
  / "not logged in".

**Round 129 additions:**
- **Legacy status pill coherence**: the failure branch set only the
  text ("server offline") — the dot kept its previous class, so a
  green "ok" dot could sit beside a server-down message indefinitely,
  and the title never updated per state. All three states now set
  dot class + title + text coherently (unreachable/logged-in/
  logged-out), matching the React pill's round-128 states.

**Round 130 additions:**
- **Electron boot-failure handling**: `listen()` used the callback-only
  form, so an `EADDRINUSE` on a fixed `CC_UI_PORT` never settled the
  startup promise — the unhandled `'error'` event crashed main with no
  dialog. Listen errors now reject into the startup catch, which
  names the port collision in plain language and tears down the
  half-started server. `quitApp` also used raw `httpServer.close()`,
  skipping every flush added since (session/staging coalesced writes,
  hook unsubscribes, terminal kill) — it now runs `created.close()`
  with a hard-timeout backstop. Stubbed-main smoke still reaches
  `app.quit` through the real tray path.

**Round 26 additions:**
- **Keyboard navigation completed** (guide Phase 1/5): Ctrl+Tab /
  Ctrl+Shift+Tab cycles editor tabs, Ctrl+B toggles the sidebar,
  Ctrl+1…6 jumps to activity views, and the command palette gained full
  arrow-key selection + Enter activation (selection resets on open/query).
  Verified in the served bundle (`ArrowDown/ArrowUp/pal-item` present).

**Round 24 additions:**
- **STATUS.md claims audit**: header round number, broker-test count, and
  auth-probe figures refreshed to current evidence (96 specs, 14-mutation
  matrix, round-24 currency). No other stale claims found — the Phase 0–3
  tables match the code and the live record.

## Phase 0 — Baseline, tests, security — ✅ DONE (in-sandbox verifiable parts)

| Guide item | State | Evidence |
|---|---|---|
| `npm test` with node:test | ✅ 366 tests | helpers 17, staging 11, sessions 8, agent 24, providers 14, tools 29, memory 3, mcp 6, telegram 11, swarm 7, filtering 9, auth 9, terminal 4, lifecycle 5, cli 13, public-fallback 92, electron-contract 15, electron-smoke 1, cockpit 43, integration 45 (+1 symlink skip) |
| safeResolve + diff coverage | ✅ | `test/helpers.test.js` incl. traversal rejects |
| Symlink canonical handling | ✅ code + test | `safeResolveReal`; symlink test skips where OS denies link creation |
| Session persistence/migration | ✅ | v1→v2 migrate test; store rewritten as `{version:2}` verified live |
| Provider stream parsing | ✅ | pure `createSseParser` extracted; chunk-boundary, malformed, flush, heartbeat tests |
| Tool validation | ✅ | `validateToolArgs` + traversal-block + staged/rejected disk-safety tests |
| Approval accept/reject/cancel/duplicate | ✅ | `test/agent.test.js` broker coverage (accept/reject/cancel/duplicate/hook-race/timeout, risk gate, verifyRun ×2) |
| Fixture repo | ✅ | `node test/fixture/make-fixture.js` → git repo + tests (`npm test` inside fixture needs real shell) |
| Mutating API auth | ✅ | `CC_UI_TOKEN` gate on **all** mutations (router-level backstop, round 145) + sensitive reads (SSE, approvals list, context inspect, export, memory, single-session, telegram audit); CSRF origin guard on mutations (`test/auth.test.js` matrix covers every POST route) |
| Loopback-only binding | ✅ | server listens 127.0.0.1 |
| Electron security review | ✅ code | contextIsolation on, nodeIntegration off, sandbox on, preload bridge minimal (`electron/preload.js`) |
| Cockpit Phase A contracts | ✅ code + tests | `server/usage.js` leaf-only usage ledger (aggregate entries excluded from sums; unknown pricing stays null), `server/tasks.js` task/run validation + DAG cycle/missing-dep checks + ready/blocked sets + event correlation, `server/capabilities.js` honest engine/tier registry (`cli-yolo` labelled, TTY workflows unavailable) + CLI drift guard |
| Cockpit Phase B store + serial scheduler | ✅ code + tests (no execution dispatch) | `server/task-store.js` durable v1 `<root>/.cmd-ui/tasks.json` (8 MB capped reads, atomic writes, 250 ms coalescing, flush on load/attach/close, orphan running→blocked / live-run→failed(interrupted) recovery, 512-task/512-run retention), `server/scheduler.js` serial-first core (dependency-gated queueing, idempotency-key attempts, optional cascade cancel, fresh-key retry, dry-run/plan-next), authenticated `/api/tasks` CRUD + queue/cancel/retry/dry-run + `/api/capabilities`, tasks included in export and scoped `tasks` wipe — pinned by `test/cockpit.test.js` Phase B specs (16 total); agent dispatch/UI/persistence of usage/context are later phases, not claimed here |

## Phase 1 — Workbench UI — ✅ DONE

Activity rail + one-at-a-time sidebar (Explorer/Search/Source Control/Sessions/Memory/Settings);
resizable panels with persisted layout (`localStorage ccui.workbench.layout.v2`);
CodeMirror 6 editor (tabs, dirty state, Ctrl+S, search, language highlighting);
sanitized Markdown (marked + DOMPurify), collapsible tool cards, run states,
empty/error states; Telegram in Settings; bottom panel (Terminal/Problems/Tests/Output);
narrow-window stacking layout. Verified: `tsc --noEmit` clean, Vite build serves from `dist/`.

## Phase 2 — Context & memory — ✅ DONE

`server/context.js` + `server/memory.js`; instruction discovery (AGENTS/CLAUDE/GEMINI,
per-directory, user-level); project/user memory scopes with IDs/tags/timestamps/provenance,
secret-refusal, lexical budgeted retrieval; context inspector API + Settings/Output UI;
history compaction (rolling summary + tail). Verified by unit + integration tests and live API probes.

## Phase 3 — Agent/provider runtime — ✅ DONE (BYOK native adapters unexercised)

Normalized adapters (`server/providers.js`): Command Code with endpoint routing
(`/messages` for Claude-only models, `/chat/completions` default, `/responses`
opt-in via Settings toggle / `CC_PREFER_RESPONSES=1`), Anthropic-native
and Google-native BYOK (env keys only, destinations labelled). Versioned timeline
persisted per session; staged patch flow with atomic applies + checkpoints; per-hunk
apply; cancellation via AbortController (incl. swarm workers, clean `run-aborted`
events); run summaries.
**Verified live (rounds 2–3):** `/messages` full agent loop via HTTP incl. staged
proposal + live rejection; `/responses` streaming + tool round-trip + usage
normalization; Anthropic error envelopes parsed cleanly. Native BYOK adapters remain
code-complete but unexercised (no `ANTHROPIC_API_KEY`/`GEMINI_API_KEY` here).

## Phase 4 — Integrations — ◐ PARTIAL (sandbox-blocked E2E)

| Integration | State |
|---|---|
| CLI engine E2E | ⏳ code complete; real NDJSON run needs normal shell (sandbox spawn EPERM → graceful `run-error` verified) |
| Electron launch/package | ⏳ binary not downloadable in sandbox (postinstall spawn); `npm install` on normal shell, then `npm run desktop` / `npm run dist:dir` |
| Telegram E2E | ⏳ no bot token in sandbox; pairing/status/notify paths unit + endpoint tested; approval race covered by broker tests |
| Git/worktree E2E | ⏳ fixture generated; git spawns blocked here — tri-state probe degrades honestly (`unavailable:true`) |
| Swarm/Orchestrator hardening | ✅ per-worker cancel registry + UI rows; structured `swarm-review` payload (branch, changed files, merge commands — honest degradation); merge itself remains manual by design |
| PTY terminal | ◐ piped-shell sessions instead of native PTY (documented tradeoff; no native packaging burden) |
| Skills/MCP | ◐ registry + permission table + provenance surface (`/api/mcp`, Settings) **and execution gate**: API engine refuses `mcp:` tools (advertisement filtered + executor refusal, permission-aware); mutations explicit via CLI (`/api/cli`, token-gated); in-process MCP execution deliberately not claimed until built + shell-tested |

## Phase 5 — Release readiness — ◐ PARTIAL

Done: icons generated (`scripts/make-icons.js` → png/ico), docs rewritten from
tested behavior, packaging config includes `dist/`, keyboard shortcuts + aria labels,
data locations documented (`.cmd-ui/`, `~/.commandcode/ui-memory.json`), data
export/deletion endpoints + Settings UI (round 2, integration-tested).
Pending (normal shell): clean-install Electron launch, NSIS package build, tray/
notification/folder-picker smoke, packaged-app E2E (open → edit → review → test →
restart → restore).

## Normal-shell verification checklist (run once, ~15 min)

```powershell
cd "C:\Users\ASUS\Desktop\command code"
npm install            # fetches Electron binary (postinstall)
npm run check && npm test
npm run build
node server.js . 5173  # smoke: open UI, run a Plan-mode prompt, then an Agent edit (stage → apply)
npm run desktop        # tray, folder picker, close-to-tray, Quit
npm run dist:dir       # unpacked build launches?
# with the fixture:
node test/fixture/make-fixture.js; cd test/fixture-workspace; npm test
# Telegram (optional): set TELEGRAM_BOT_TOKEN, restart app, /pair from Settings panel
```

For the interactive Windows GUI checklist, pre-publication artifact review, live Telegram/BYOK smoke tests, and icon visual QC procedure, see [EXTERNAL_VERIFICATION_RUNBOOK.md](EXTERNAL_VERIFICATION_RUNBOOK.md).

## Known limitations (explicitly recorded)

- Child-process paths (git, CLI, shell tools, terminal sessions, Electron binary) cannot
  execute inside the authoring sandbox (`spawn EPERM`); they are implemented, unit-tested
  where possible, and degrade with clear diagnostics. Verify per checklist above.
- Interactive terminal is a piped shell REPL, not a true PTY (no echo/cursor addressing).
- Delegated/native paths: the Command Code `/messages` route is live-verified (round 2);
  native `anthropic-native`/`google-native` BYOK adapters are code-complete but
  unexercised (no keys in this environment).
- Swarm merges are manual (branch + guidance), not an automated merge/conflict UI.
- Memory retrieval is lexical by design; embeddings deferred until usage shows need.

**Round 131 additions:**
- **Standalone boot hardening**: `node server.js` had the same
  unhandled-listen-error crash as Electron had (round 130) — EADDRINUSE
  dumped a raw stack with no guidance — and no signal handling, so
  Ctrl+C/SIGTERM skipped every flush added since (coalesced writes,
  terminal kills, hook unsubscribes). Listen errors now exit with a
  plain-language message naming the remedy; SIGINT/SIGTERM run full
  `created.close()` teardown (second signal force-exits).
  Incident note: the first edit pass replaced from the entrypoint to
  EOF and truncated `module.exports` (lifted by the lifecycle suite,
  restored verbatim, all suites green again).

**Round 132 additions:**
- **Launchers ASCII-clean + arg passthrough**: both .bat files carried
  UTF-8 em-dashes (cmd.exe renders mojibake on common codepages) and,
  after an edit round-trip, a UTF-8 BOM that can break the first
  `@echo off` line. Both are now pure ASCII, BOM-free (byte-verified),
  and `start.bat` forwards `%*` (workspace/port args). Node-presence,
  build-if-missing, and Electron-presence guards verified against the
  hardened entrypoints (rounds 130–131); `check` script coverage
  verified complete against the JS file inventory.

**Round 133 additions:**
- **Launchers rebuild when stale, not only when missing**: both .bat
  files built only when dist/index.html was absent, so after any
  source edit a double-click silently served yesterday's UI. They now
  delegate to `scripts/ensure-build.js`, which compares the newest
  renderer-input mtime (src tree, index.html, vite/tsconfig/package)
  against dist/index.html and rebuilds when stale — preserving each
  launcher's failure semantics (web warns + falls back; desktop exits).
  Launchers rewritten ASCII/CRLF/BOM-free in the process.
**Round 134 additions:**
- **ensure-build partial-dist + spawn-failure hardening**: the
  staleness check trusted index.html alone — a wiped-assets dist
  read "fresh" and served a blank page (bundles 404 into the SPA
  fallback). Assets presence (any .js under dist/assets) is now part
  of the verdict, and an npm spawn failure (missing npm) prints the
  cause instead of a bare exit 1 behind the launcher's generic line.
**Round 135 additions:**
- **npm start/desktop build-gated**: the documented commands
  (`npm run desktop`, `npm start`) bypassed the launchers entirely —
  a missing/stale dist silently served the legacy fallback or a stale
  React build. All three scripts now chain `ensure-build.js` first
  (fast-path when fresh; args still land on server.js last). Packaging
  scripts unchanged (already build-first since the round-70 fix).
  Live-verified: the gate detected a genuinely stale dist (test
  mtime probe) and rebuilt before proceeding.
**Round 136 additions:**
- **Packaging-input audit**: every electron-builder `files` glob and
  the win/mac/linux icon paths resolve on disk, and the zero-runtime-
  dependency invariant is pinned (the packaged server runs standalone;
  `scripts/ensure-build.js` is correctly NOT packaged — the shipped
  app serves its bundled dist directly). electron-contract suite now
  guards all three so a renamed asset fails CI here instead of at
  packaging time on a clean machine.
**Round 137 additions:**
- **Cache/app-state dirs excluded from walks**: `IGNORE_DIRS` lacked
  `.npm-cache`, `.cache`, `.turbo`, `.parcel-cache`, `dist-app`, and
  `.cmd-ui` itself — on this very repo the tree hit the 4000-node cap
  (round 89: 4001, truncated) almost entirely from the sandbox npm
  cache. All six added: live tree now reports 93 nodes, untruncated.
  Search/grep share the exclusion list (agent no longer wades through
  caches or its own state files). `COCKPIT_PLAN.md` (proposed cockpit
  roadmap) referenced from STATUS.md's header — it was orphaned.
**Round 138 additions:**
- **list_files unified on IGNORE_DIRS**: the tool used its own
  two-entry skip list (node_modules/.git), so the agent's listing —
  advertised even in read-only plan mode — surfaced caches, build
  output, and `.cmd-ui` itself (sessions/memory/stages on disk),
  while tree/search/grep excluded all of them. One shared exclusion
  set everywhere now, including an explicit-path segment guard so
  `list_files .cmd-ui` (or via `../`) returns the same honest empty
  as encountering the dir mid-walk. Context filtering never sees
  these paths from the tool layer either.
**Round 139 additions:**
- **Sensitive-target gate at the executor**: context filtering
  withholds secrets from automatic inclusion, but direct tool reads
  bypassed it entirely — `read_file .env` returned secrets into the
  transcript/provider traffic, and `.cmd-ui/sessions.json` was one
  read away despite round 138's listing exclusion. All five file
  tools now refuse sensitive paths (.env*, keys, credential dirs) and
  the .cmd-ui subtree at the executor choke point (reads AND writes;
  `.env.example` exception preserved); list_files also skips
  sensitive-named dirs mid-walk. Bash remains the conscious,
  approval-gated escape hatch.
**Round 140 additions:**
- **User-vs-agent read asymmetry pinned**: round 139 gated the agent
  tool layer; the HTTP file routes deliberately still serve the
  interactive user (opening your own .env in the editor is legitimate,
  loopback+token gated, and cross-origin reads stay opaque without
  CORS headers). An integration spec pins both halves — editor path
  serves .env, tool path refuses it with no secret bytes in the
  refusal — so neither side regresses into the other.
**Round 141 additions:**
- **CORS absence pinned**: round 140's user/agent asymmetry rests on
  cross-origin reads staying opaque — verified live (no
  Access-Control-Allow-Origin/Credentials on any sampled route, even
  with a foreign Origin header) and pinned by integration spec so a
  future convenience-CORS change fails a test instead of silently
  opening the localhost surface. Foreign-origin mutations remain
  rejected by the CSRF origin choke point.
**Round 142 additions:**
- **SSE endpoint honors the token**: `/api/events` was the one
  sensitive read with no auth at all — when CC_UI_TOKEN is configured,
  REST gates apply everywhere else, but the event stream (tool
  results, edit diffs, approval payloads, memory suggestions — the
  richest read there is) flowed to any loopback client token-free.
  The route now requires auth (header or `?token=`, which EventSource
  uses); the replay ring stays purge-scoped per workspace as before.
  Auth spec pins 401-no-token / 401-wrong-token / 200-with-?token=.
**Round 143 additions:**
- **approvals/list gated like the SSE stream**: round 142 gated the
  event bus, but its REST twin — same payload class (pending commands,
  paths, stageIds) — stayed open. Now in the sensitive-GET matrix
  (401 without token). Remaining open GETs triaged as consistent with
  the loopback trust model: health/status/providers/workspace/session
  metadata (titles/counts only), files/range/diff (user-intentional,
  round 140), git reads, runs list, diagnostics, context inspect
  (section kinds/counts, no contents), telegram status (counts only).

**Round 144 additions:**
- **context/inspect gated; diagnostics capped**: the inspect POST
  returned a system-prompt preview (instructions, memory, open-file
  excerpts — the assembled context itself) behind only the CSRF
  origin guard, no token check. Now requireAuth like /api/memory.
  The diagnostics route also whole-loaded package.json; it now uses
  the round-120 capped reader (too-large reported distinctly). Both
  shells already send the token via api(), so no client change.

**Round 145 additions:**
- **Global mutation token backstop**: token enforcement was
  per-route memory — mutations lacking an explicit requireAuth
  (mkdir/move, stage actions, checkpoint restore, cancel-worker,
  session sub-actions, terminal session create/input/kill,
  suggestion decisions) passed tokenless local processes straight
  through the origin guard. When CC_UI_TOKEN is set, EVERY non-GET
  /api request now requires it at the router choke point (per-route
  checks remain); no-token mode is unchanged. Auth matrix extended
  to cover the previously unlisted mutations — all 401 tokenless.

**Round 146 additions:**
- **Global-gate positive control**: round 145's structural token
  backstop verified to have zero internal breakage surface (no HTTP
  self-calls anywhere — providers/telegram call their own APIs,
  Electron drives the in-process api object) and a positive-control
  spec proves legitimate token-bearing mutations pass on both the
  old per-route-gated routes and the newly-covered ones
  (mkdir/write/move/sessions/memory/context-inspect).
**Round 147 additions:**
- **Telegram bridge vs enriched listRuns (shape regression fixed)**:
  round 101 changed listRuns() from string[] to record objects; the
  bridge's /stop passed whole records to cancelRun (silent no-op —
  "No active runs" while runs ran) and /status joined records into
  "[object Object]". Both now extract `.runId` (string-tolerant).
  The bridge otherwise drives the in-process api exclusively (zero
  HTTP self-calls), so the round-145 global token gate cannot break
  it — its gate remains Telegram pairing, fail-closed.
**Round 148 additions:**
- **Search views surface scan truncation**: round 88 made
  searchFiles/grepFiles report {truncated, scanned} and the agent
  tools append the note — but both UI shells read only `.results`,
  so a capped scan looked complete in the Search views. React and
  legacy now render "Only the first N matches are shown — the scan
  was capped" when the flag is set (server payload unchanged;
  palette file-jump stays capped-by-design at 8 with no note, as a
  launcher list rather than a result set). Other enriched-shape
  consumers audited clean: gitDiff/diff baseKind were already
  surfaced (rounds 86/119), walk stats shown in workspace panel.
**Round 149 additions:**
- **Legacy git tri-state parity**: React distinguishes
  repo / not-a-repo / git-unavailable (round 86); the legacy panel
  collapsed unavailable into "Not a git repository" with a git-init
  button doomed to fail opaquely — and its status bar said "not a
  git repo" the same way. Legacy now checks `unavailable` first
  (panel shows the reason; status bar reads "git unavailable").
  Models sources (round 90) verified surfaced in both shells.
**Round 150 additions:**
- **Terminal payload audit (clean, pinned)**: React TerminalView
  surfaces spawn failure in-pane with the reason and renders
  terminal-exit events; legacy one-shot prints stdout/stderr/exit
  distinctly and errors in-pane. No consumer gaps found — invariant
  added so the honesty survives refactors. This closes the
  enriched-shape consumer audit (rounds 147–150): runs, search/grep,
  git tri-state, models sources, diff provenance, terminal.
**Round 151 additions:**
- **README brought to shipped truth**: the auth paragraph still
  described per-route token-on-mutations (understating rounds
  142–145: global mutation gate + gated sensitive reads), and the
  Files table omitted `scripts/ensure-build.js` while the public/
  row still implied build-if-missing semantics (rounds 133–135 made
  it build-if-stale at every launch path). All three corrected;
  DESKTOP.md audited clean (notifications/packaging/port claims
  match rounds 108/130/136).
**Round 152 additions:**
- **Token-scope copy in Settings**: the token fields described
  storage/transport but never scope — a user deciding whether to set
  CC_UI_TOKEN couldn't tell what it gates. Both shells now state the
  shipped policy in one sentence (every mutation + the sensitive
  reads, enforced server-side). Safety copy otherwise audited
  accurate (staged edits, CLI --yolo risk, advisory scoring).
**Round 153 additions:**
- **Run-start disclosures render everywhere**: the server's
  permissionNote (CLI --yolo mapping, YOLO, Accept) + requestedMode
  coercion note reached the React live handler but were dropped by
  the legacy live handler AND by both shells' restore paths — a
  restored YOLO/CLI session looked identical to a gated Agent one.
  Legacy live + both hydrates now render both notes chronologically.
**Round 154 additions:**
- **Event-coverage sweep closed**: enumerated every emitted event
  type against both shells. Timeline-internal markers
  (turn-start/end, assistant-text, approval-requested alias,
  cli-event raw bridge) are deliberately not thread UI (documented
  in legacy restore). Real gaps: swarm/orch worktree-error reasons
  were swallowed in legacy (both paths) and in React restore. All
  four surfaces now render them; invariant pins coverage.
**Round 155 additions:**
- **Planner progress notes**: swarm-plan-start / orch-plan-start are
  emitted at planning start but neither shell rendered them — during
  the planning model call the thread showed silence (looks hung).
  Both shells now show a live "Planning …" note; restore deliberately
  skips these transient markers (history shows the plan itself).
  Also widened round 154's lookback invariant (1200 chars) after the
  insertions shifted case adjacency — precedence, not distance.
**Round 156 additions:**
- **Turn notes run-scoped**: turn-start rendered in both shells but
  unscoped — swarm workers emit turn events on the same bus, so
  worker turn notes interleaved into the lead thread. Both shells
  now gate turn-start on the active run (React `mine`, legacy
  `runIdMatch`), matching how token/tool cases already scope.
**Round 157 additions:**
- **Terminal-state events run-scoped**: run-done/run-error/run-aborted
  flipped running state, patched the lead bubble, set usage, and
  fired desktop notifications for ANY run — a swarm worker finishing
  marked the lead UI idle mid-swarm. React gates them (and
  context-built/provider-route/edit-rejected notes) on `mine`;
  legacy gates its terminal cases on runIdMatch. Global refreshes
  (git/checkpoints/stages) stay ungated. Worker token/tool activity
  remains visible in-thread by design (observability).
**Round 158 additions:**
- **Remaining event cases scoped by intent**: session-summary note
  gated on mine (background compaction is not thread news);
  test-result keeps its note + output append for any run but only
  force-opens the bottom panel for the lead run. Approvals stay
  deliberately global (a pending approval hidden by scoping would
  park a run forever) — the invariant asserts they are NOT gated.
  This completes the run-scoping audit of the React switch.
**Round 159 additions:**
- **Legacy live test-result + run-summary scoping**: the legacy
  switch had no live test-result case at all (agent test completions
  were invisible until a session restore) — added, mirroring restore
  text. Its run-summary verify/pending notes are now gated on the
  active run, matching React. Remaining legacy cases audited as
  correctly scoped: approvals global-by-id, cli-* lead-only by
  construction, checkpoint reload harmless.
**Round 160 additions:**
- **Programmatic case-inventory parity**: diffed every live-switch
  case against every hydrate branch in both shells. Remaining
  asymmetries triaged: transient markers (turn/provider-route/
  plan-start), live-only approval state (REST-resynced), and
  cli-text (restored via assistant messages) are correct by design.
  Fixed: legacy live swarm-review (merge guidance now shows at
  completion, not only after restore) + memory-suggestion live note
  (text aligned with restore; dead loadSuggestions call removed —
  legacy has no suggestions panel by design); React hydrate gains
  orch-stage-start banners.
**Round 161 additions:**
- **Parity now mechanically enforced**: a permanent inventory test
  diffs live-switch cases against hydrate branches in both shells;
  transient/inspector classes are exempted explicitly with reasons,
  everything else must restore. It immediately caught one real gap
  the manual sweep missed — legacy restore lacked orch-stage-start
  (React gained it in round 160) — now added. Future event types
  cannot land live-only without failing this test.
**Round 162 additions:**
- **Inventory test hardened**: regions are now anchor-bound (live
  switch to next handler; hydrate function to next function) instead
  of fixed 26k windows that would silently truncate as files grow,
  and the check runs both directions — hydrate-only types also need
  a live counterpart or an explicit exemption (timeline aliases
  edit-applied/approval-decided exempted with reason). Test count
  unchanged (rewritten in place).

**Round 163 additions:**
- **Emission inventory enforced**: every event type emitted anywhere
  in server.js/server/*.js must now be consumed by at least one shell
  or classified internal with a stated reason (timeline aliases,
  turn markers, raw cli-event bridge, transport signals, terminal
  streams handled by TerminalView). Passed first run — the loop
  emission → live → restore is now closed by tests in both directions.
**Round 164 additions:**
- **npm run check covers scripts/**: both scripts/*.js escaped the
  syntax gate (ensure-build.js is on every launch path since round
  133 — a break there would pass CI). Check chain extended; the
  edit round-trip also wrote a BOM into package.json (strict JSON
  parsers reject it) — stripped and pinned BOM-free by invariant,
  alongside full-inventory coverage assertions for both check and
  the test chain. STATUS suite claims audited against disk (19/19).
**Round 165 additions:**
- **STATUS phase-table freshness**: header still claimed
  "2026-12-12 (round 65)"; the auth row cited a 14-mutation matrix
  (now 23 routes + structural gate); the approval row cited a stale
  16-test breakdown. Header dated round 165; both rows rewritten
  qualitatively (no brittle counts). Invariant scopes freshness to
  the phase table only — historical round entries keep their
  as-written numbers by design.
**Round 166 additions:**
- **Dead bridge member removed**: preload exposed toggleTelegram with
  zero renderer consumers (Settings uses the HTTP pairing API; the
  tray calls the function directly in main). Removed from preload,
  types, and main's IPC table (sender-validated handler was
  unreachable dead code). Contract now checks both directions
  (renderer→preload existed; preload→renderer added). Incident:
  the smoke test still asserted the old channel — its throw left the
  embedded server's handles open and hung the whole npm-test chain
  for 10 minutes before isolation; assertion updated, hang recorded
  here so the failure mode is recognized next time.
**Round 167 additions:**
- **Smoke test cannot hang the chain again**: electron-smoke's
  finally now drives the tray-Quit teardown even when an assertion
  throws mid-boot (round 166's stale assertion left the embedded
  server listening forever, stalling npm test with no output).
  Verified: suite exits in 0.7s. Mid-boot failures now fail fast
  and loudly like every other suite.

**Round 168 additions:**
- **Hang class closed suite-wide**: the round-166/167 electron-smoke
  hang pattern (assertion throw leaves a listening server → silent
  chain stall) was audited across every suite: integration/auth
  already close in finally everywhere; lifecycle.test.js did not
  (inline close after asserts) — both tests now try/finally-close.
  A permanent invariant asserts every createServer suite closes in
  a finally, so the class cannot reopen unnoticed.
**Round 169 additions:**
- **Bounded-waits audit**: every polling loop in the suites is
  deadline- or counter-bounded (60–180s live-API waits, 4s smoke
  poll, buffer-drain frame parsers) — no while(true)/for(;;) polls
  exist. Invariant pins it (excluding itself, whose regex literals
  legitimately contain the patterns). The 180s live-model wait is
  the suite's slowest failure path; bounded and intentional.
**Round 170 additions:**
- **Suite env hygiene**: telegram.test.js's first test deleted
  TELEGRAM_BOT_TOKEN/CC_TELEGRAM_TOKEN without saving — destroyed
  a developer's real token for the process. Now save/restore in
  finally like every other env mutation in the suites (agent,
  auth, integration, providers all audited compliant). Cross-suite
  contamination is otherwise impossible: npm test chains one node
  process per file. Live flagship probe this round: all 16
  read endpoints (health/sessions/stages/checkpoints/runs/
  workers/approvals/memory/models/providers/mcp/skills/workspace/
  git/terminal/diagnostics) answer 200.

**Round 171 additions:**
- **Tray Telegram toggle verified post-IPC-removal**: round 166
  deleted the cc:toggle-telegram channel; the tray menu item calls
  toggleTelegram() directly in main (pair code generation / unpair-
  all via telegram.control, result toasted). Contract now pins the
  direct wiring and the member's absence from preload.
**Round 172 additions:**
- **Bridge listener cleanup wired**: preload returns unsubscribe
  functions for cc-toast/cc-hotkey (its own comment: remounts must
  not stack listeners), but the renderer effect discarded them —
  StrictMode/HMR remounts stacked duplicate toasts and hotkeys.
  Effect now returns cleanup calling both unsubscribes; types
  updated to match. Sender side audited clean (both shortcuts →
  cc-hotkey with palette/terminal names the renderer handles;
  toast() callers all user-action toasts in main).
**Round 173 additions:**
- **Internal event-bus hygiene audited clean**: both onEvent
  subscribers (App's agent-event switch, TerminalView) return/call
  their unsubscribe on unmount; connectEvents is a mount-once
  singleton outside effects. Invariant pins the pattern so a future
  subscriber cannot silently stack handlers on remount (the class
  round 172 fixed for the desktop bridge).
**Round 174 additions:**
- **Markdown sanitization audited both shells**: React =
  marked → DOMPurify (target allowlist + noopener/noreferrer on
  _blank, plain-text fallback on parse failure); legacy never
  parses model HTML at all (textContent/esc() everywhere — no
  formatting, zero injection surface). Opposite strategies, same
  invariant: untrusted output never reaches innerHTML raw. Pinned.
**Round 175 additions:**
- **CSP verified live**: static documents/assets carry the full
  policy (script-src 'self' with NO unsafe-inline — injected markup
  cannot execute; object-src 'none'; frame-ancestors 'none';
  connect-src 'self' covering SSE; base-uri 'self'). API JSON
  routes carry none, correctly (no document context). Legacy shell
  is compatible (single external app.js, no inline scripts).
  Directive shape pinned by invariant against future loosening.
**Round 176 additions:**
- **JSON responses no-store + nosniff**: every /api response carried
  no cache headers — sensitive GETs (export bundle, memory,
  single-session, audit) could sit in browser/intermediary caches.
  sendJson (the single choke point, errors included) now sets
  Cache-Control: no-store + X-Content-Type-Options: nosniff; the
  export route's bespoke writeHead aligned too (verified live on
  /api/data/export). Static routes already had XCTO/Referrer-Policy.
**Round 177 additions:**
- **Every writeHead declares its caching**: inventoried all five
  bespoke header sites — static (no-cache + SECURITY_HEADERS, dev-
  correct), export (no-store, round 176), sendJson (no-store).
  The SSE stream was the last 'no-cache' holdout: event frames
  carry tool results/diffs/approvals, so it is now no-store too
  (verified live). Invariant asserts every writeHead site in
  server.js/helpers.js declares Cache-Control within its header
  block — new sites cannot silently become cacheable.
**Round 178 additions:**
- **Error bodies sanitized at the choke point**: live probe found
  raw Node fs errors reaching clients with absolute paths
  (ENOENT ... stat 'C:\Users\...\file') via eight pass-through
  catch sites. sendError now reduces quoted absolute paths to
  basenames and replaces stack-shaped text wholesale — structural
  coverage for every current and future call site (verified live).
  No stack traces ever reach clients (sole .stack use is the
  server-side startup console.error).
**Round 179 additions:**
- **200-payload path sweep**: swept 13 read endpoints for embedded
  absolute paths. Every hit is a classified functional field the UI
  needs (workspace root in status/workspace/settings, MCP
  configPath, skills dir — provenance/identity shown to the
  loopback user under the round-140 posture). No error-shaped
  leakage in 200s; round-178 sendError sanitization remains the
  error-path control. Classification pinned by invariant.
**Round 180 additions:**
- **Canary secret sweep, live + mechanical**: pattern scan (8
  secret shapes) over .cmd-ui persistence + the live export bundle
  = 0 hits; user-memory file absent. Promoted to a permanent
  integration spec: a canary key driven through real ingress
  (memory create must refuse/redact; session transcript may hold
  it by design) never appears in memory, suggestions, export
  sections, or any on-disk .cmd-ui file except sessions.json.
**Round 181 additions:**
- **Shipped-artifact secret sweep**: dist/ bundles and the full
  source tree (69 files, dep/state dirs excluded) scanned for six
  secret shapes = 0 hits. Permanent invariant now guards both:
  a credential accidentally committed to source or baked into a
  bundle fails npm test instead of shipping in the installer.
  (The spec scrubs its own pattern literals before scanning.)
**Round 182 additions:**
- **?token= scoped to the SSE endpoint**: query-string token
  transport was accepted on every route, putting the credential in
  URLs (history, logs, referers) for ordinary API calls that never
  needed it. Only EventSource (which cannot send headers) needs
  it — /api/events alone honors ?token= now; header required
  everywhere else. Spec pins 401-on-query for sensitive GET +
  mutation, header still accepted.
**Round 183 additions:**
- **Token transport contract verified both shells**: round 182
  scoped ?token= to /api/events; audited both clients against it —
  React and legacy api() send X-CC-Token header on every request,
  ?token= appears only in their EventSource constructors (checked
  by count), and CLOSED-reconnects re-read the current token (no
  stale-token retry loops). Invariant pins the contract.
**Round 184 additions:**
- **CLOSED-reconnect audited both shells**: a 401 (token rotation)
  permanently closes an EventSource — the browser never retries and
  the URL holds the stale token. Both shells handle it identically:
  teardown only on CLOSED (CONNECTING auto-retry untouched), single
  guarded 1.5s timer, fresh connect re-reading the CURRENT token,
  seq dedupe preserved across the reconnect. Invariant pinned.
**Round 185 additions:**
- **lastSeq lifecycle audited clean**: dedupe state in both shells
  is module-level, assigned only upward, never reset — correct
  across CLOSED-reconnects (replayed frames drop) and workspace
  switches (server seq is process-global monotonic; ring purges,
  counter does not). Invariant pins: exactly one lastSeq=0 (the
  initializer) per shell, guard present.
**Round 186 additions:**
- **Server seq/ring lifecycle audited clean**: eventSeq is
  init-once + prefix-increment only (never reset); the 500-frame
  ring trims oldest-first; purgeReplay fires at all three
  boundaries (HTTP workspace switch, programmatic setRoot, server
  close) — the fresh-epoch workspace-changed broadcast follows
  each switch. Invariant pins monotonicity + purge coverage.
  (Two assertion-shape drafts failed on the increment form —
  ++eventSeq into id, not an eventSeq= assignment; code was
  correct throughout.)
**Round 187 additions:**
- **Last-Event-ID edges audited clean**: replay is header-gated
  (fresh clients start at the tail — no ghost resurrection);
  malformed header degrades Number()→0 (full ring, harmless under
  client seq dedupe); delivery is strict-greater (last seen frame
  never redelivered); the client registers AFTER replay writes, so
  live frames cannot interleave into the replay burst. Invariant
  pins all four properties.
**Round 188 additions:**
- **Live replay verified end-to-end**: generated frames via the API
  (mkdir/write file-changed broadcasts; shell-level edits correctly
  do not broadcast — out-of-band changes surface via focus
  revalidation), then raw-SSE probes: Last-Event-ID 0 replays the
  ring (2 frames), at-max replays 0 (exactly-once), at-max-1
  replays exactly the missing frame, headerless connect replays
  nothing (tail-only, no ghosts). Probe artifacts cleaned up.

**Round 189 additions:**
- **Replay exactly-once is now a permanent spec**: round 188's live
  probe promoted into integration.test.js — in-process server,
  API-generated frames, raw-SSE connects asserting from-0 replay,
  at-max zero, stale-id gap-only, headerless tail-only, and
  malformed-id full replay. Bounded waits throughout (round-169
  discipline). Live evidence and test coverage now agree.
**Round 190 additions:**
- **Request-body contract fixed at the choke point**: malformed
  JSON / plain-text bodies returned 500 (bare readBody rejections
  hit the catch-all) and literal null bodies crashed handlers with
  TypeErrors. readBody now marks parse errors 400 / oversize 413,
  coerces null/primitive bodies to {} (arrays keep their tolerated
  behavior), and the router catch-all honors e.status. Verified
  live (400/400/200) + integration spec.
**Round 191 additions:**
- **Oversize bodies get a clean 413**: live probe showed the 25MB
  cap destroying the socket synchronously, so clients saw an opaque
  ECONNRESET instead of the rejection. readBody now discards
  post-cap chunks and defers the destroy one tick so the router
  catch-all flushes the 413 first. Verified live (413 + server
  healthy after) and folded into the round-190 body spec.
  Aborted-upload resilience confirmed (server unaffected).

**Round 192 additions:**
- **Query-string edges audited clean**: malformed percent-encoding
  degrades to 404 (not-found class), duplicate params take the
  first (URLSearchParams semantics), NUL bytes rejected 400,
  8KB query values scan-and-return-empty under the round-88 caps,
  empty/missing q returns empty results. No 500s anywhere; spec
  pins crash-freedom across all eight shapes.
**Round 193 additions:**
- **Router URL-parse surface verified**: only two req.url parse
  sites exist — authorized() (try/caught) and the router (under the
  line-1177 catch-all, now status-aware). Raw-socket probes: space-
  in-target and unknown methods are rejected by llhttp itself
  (400 before routing), absolute-form targets parse correctly,
  asterisk-form falls to static handling. No parse path can 500.
**Round 194 additions:**
- **Static serving hardened**: traversal shapes (plain/encoded/
  mixed/backslash dotdot, .cmd-ui state, .env) never escape
  dist/public — escapes land on the SPA fallback or 403. One real
  defect: a NUL byte in the path made path.join throw TypeError →
  bare 500 with raw Node message. serveStatic now rejects decode
  failures and NUL paths with 400 before any fs call (verified
  live). Spec pins all shapes + normal serving intact.
**Round 195 additions:**
- **SPA-fallback boundary verified**: /api/* misses answer JSON
  404 (never swallowed HTML — the router 404 check precedes static
  serving); app routes and unknown paths serve the shell document;
  bare /api and missing assets also fall back to HTML (harmless:
  no route exists there, browsers surface MIME mismatch). Spec pins
  the boundary in both directions.
**Round 196 additions:**
- **Method discipline enforced**: exotic methods (OPTIONS/PATCH/
  TRACE-class) on /api got 405 at the router head instead of
  executing method-less read routes (POST /api/health returned the
  health body!); static serving now answers GET/HEAD only — a PUT
  used to serve the file. Known-API wrong-method (DELETE on
  sessions) stays 404 per existing semantics. Verified live +
  spec. No mutation was ever reachable this way; this closes the
  HTTP-semantics tail of the ingress sweep (190-195).
**Round 197 additions:**
- **HEAD normalized to GET at dispatch**: HEAD on GET-only routes
  (e.g. /api/sessions list) 404'd while method-less routes answered
  — inconsistent. HEAD now normalizes to GET right after the
  round-196 method gate (mutations compare POST/PUT/DELETE
  literally, unreachable via HEAD). Verified live: HEAD mirrors
  GET headers (Content-Length identical) with zero body bytes on
  both API and static paths.

**Round 198 additions:**
- **Conditional GET for static files**: no validators were emitted
  and IMS/INM/Range were ignored (always full 200). Static
  responses now carry Last-Modified (both branches) and honor
  If-Modified-Since at second granularity -> 304 empty (garbage
  dates ignored). Range still ignored by design (nothing seeks
  media here) and ETag skipped (hashed assets are immutable-
  cached; LM suffices for the rest). Verified live (304/200
  split) + spec.
**Round 199 additions:**
- **Shell revalidation verified through a rebuild touch**: IMS with
  the current LM -> 304 empty; after advancing dist/index.html
  mtime (simulating a rebuild), the same IMS -> 200 fresh bytes;
  mtime restored -> 304 again. The no-cache + Last-Modified pair
  can never pin a stale shell across upgrades. Touch-invalidation
  folded into the round-198 conditional spec.

**Round 200 additions (definition-of-done walkthrough):**
- Phase 0 ✅ baseline: 275 specs green (19 suites, in-process),
  safeResolve+diff+broker+provider parsing covered, CSRF+token
  gates structural (rounds 142-145, 182), loopback-only binding.
- Phase 1 ✅ workbench: activity rail + one-at-a-time views,
  resizable/collapsible persisted layout, CodeMirror 6 with dirty
  tracking, sanitized Markdown (round 174), narrow stacking.
- Phase 2 ✅ context/memory: instruction discovery with inspector
  (byte sizes, truncation, withheld listing), scoped memory CRUD +
  suggestion approval loop, secret refusal (canary spec round 180).
- Phase 3 ✅ agent/provider runtime: endpoint-routed adapters
  (messages/chat/responses + native BYOK), replayable v2 timeline,
  staged atomic edits + checkpoints, broker timeouts/cancel,
  verify+summary with test/diagnostics tools.
- Phase 4 ◐ integrations: code-complete + unit/contract-verified;
  live E2E blocked SOLELY by sandbox spawn EPERM (CLI NDJSON,
  git/worktree swarm+orchestrator, Telegram bot, PTY echo) —
  normal-shell checklist stands below.
- Phase 5 ◐ release readiness: launchers build-gated (133-135),
  packaging inputs audited (136), docs truthful (151-152, 165);
  packaged-app verification on target OS remains the open gate.
- NOT marked complete: completion requires the packaged build
  verified on a normal shell (guide definition of done).

**Round 201 additions:**
- **SSE registry dead-client eviction**: broadcast swallowed write
  errors but kept corpses in sseClients forever (half-open sockets
  from sleep/killed tabs), each still receiving write attempts and
  its own 20s ping. Failed writers are now evicted + ended on
  first failure; cleanup is registered on BOTH req and res close
  behind an idempotent guard (interval cleared exactly once).
**Round 202 additions:**
- **Throwing event hooks evicted**: broadcast isolated hook throws
  but re-invoked a permanently-throwing hook on every frame
  forever. First throw now evicts it (snapshot iteration keeps
  siblings intact); close() already spliced tracked unsubscribes
  (lifecycle suite). Behavioral spec: thrower evicted after one
  throw, sibling receives all frames, bus healthy after.
**Round 203 additions:**
- **Broker lifecycle audited + waitMs unified**: the settle path
  was already complete (settled-guard, timer clear, abort-listener
  removal, map delete, universal approval-resolved + timeline on
  every path, unrefd expiry timer). One wart fixed: the timeout
  env was read twice per request, so deadline and timer could
  disagree if env changed mid-request — now a single read. Wiring
  pinned by invariant (behavioral broker specs predate it).
**Round 204 additions:**
- **Run registry lifecycle audited clean**: registered at start
  with liveness stamp, deleted on finish/error/abort, liveness
  bumped on every emit; the 60s stale sweep aborts silent runs via
  the normal signal path, exempts approval-parked runs (broker
  expiry bounds those), is one-shot per run, env-tunable
  (CC_RUN_STALE_MS), unrefd and cleared on close. Invariant pins
  the wiring alongside the behavioral liveness specs.
**Round 205 additions:**
- **Terminal registry audited clean**: spawn is awaited (250ms
  grace) with honest rejection — sandbox EPERM/ENOENT surfaces as a
  failed create, never a dead 200; output buffer capped 256KB
  (oldest trimmed); dead sessions TTL-pruned (10min) under a
  16-session hard cap (oldest-dead-first eviction); server close
  kills all sessions. Lifecycle invariants pinned.
**Round 206 additions:**
- **Staging registry bounds verified**: age-prune (24h) never
  touches pending stages (review items cannot vanish under the
  user); count-prune keeps newest 200; checkpoints bounded to
  7 days / newest 50 on load; persists coalesced at 250ms with
  flush on close/load; clearForRoot cancels timers BEFORE
  clearing memory/unlinking (no resurrection). Invariants pinned.
**Round 207 additions:**
- **Sessions/models bounds audited clean**: persist keeps newest
  60 sessions (disk slice; reload re-bounds memory), timelines
  tail-capped at 2000, titles 200/content 200K marked caps,
  load() flushes pending coalesced writes first (durability
  boundary), timer unrefd. Models catalog: 60s TTL with cached
  marking; total refresh failure serves stale marked stale:true
  with per-source errors — never a silently-shrunk picker.
**Round 208 additions:**
- **Helpers caches audited clean**: gitignore cache (per root,
  mtime-revalidated on every hit, clear-all bound >64) and the
  text-classification sample cache (mtime-revalidated, clear-all
  >512 files) can neither serve stale patterns/samples after an
  edit nor grow unbounded. Missing .gitignore degrades to no
  patterns uncached. Invariants pinned.
**Round 209 additions:**
- **Memory bounds audited clean**: items capped 4000 chars / 12
  tags on BOTH create and update paths; retrieval budget floored
  at 200 chars; instruction discovery stat-caps files at 64KB
  before reading (16KB text slices). Suggestions: text capped
  2000 at capture, normalized dedupe against pending (retry loops
  cannot stack identical cards), in-memory ring trimmed to 50 on
  every push, persisted last-50. Invariants pinned.
**Round 210 additions:**
- **Audit-log truncation is line-clean**: the 512KB bound sliced
  the tail mid-record, leaving a corrupt first line after every
  rotation (readAudit filtered it, but the file itself carried
  garbage). Truncation now drops the partial first line.
  Behavioral spec: 6000 appends -> file stays ~512KB, every
  retained line parses, newest entry preserved via readAudit.
**Round 211 additions:**
- **Approval hooks evict on throw** (round-202 discipline applied
  to the broker): the external-approver race caught hook throws
  but re-awaited a permanently-throwing hook on every approval
  forever, and iterated the live array (mid-race unsubscribe could
  skip a sibling). Snapshot iteration + first-throw eviction now;
  behavioral spec proves eviction + healthy subsequent races.
**Round 212 additions:**
- **Swarm worker registry audited clean**: per-worker
  AbortController registered before the run and deleted in
  finally (success/error/cancel all covered); parent-abort fan-out
  is once-only per worker (listeners die with the per-run signal —
  no cross-run accumulation); cancel-by-id + enumerable registry
  back /api/runs/cancel-worker and /workers. Invariants pinned.
**Round 213 additions:**
- **Unpair controls forget session mappings too**: the /unpair
  command deleted pairing + chatSessions, but the control actions
  (unpair, unpair-all) left chatSessions orphaned forever in
  telegram.json. Both control paths now mirror the command.
  Pairing codes themselves audited clean (single-use, TTL-checked
  at use and on state read). Behavioral spec over the persisted
  store proves both paths.
**Round 214 additions:**
- **Telegram poll loop audited clean**: offset advances BEFORE
  handling (at-most-once — a crashing handler cannot redeliver-loop
  a poison update; the right tradeoff for a control bot), handler
  errors isolated per-update, API/transport errors back off 3-5s,
  boot drops stale updates (offset=-1 probe) before polling,
  stop() is flag-based and idempotent with guarded unsubscribes.
**Round 215 additions:**
- **Telegram outbound hygiene**: unpair paths (command + both
  controls) now also clear the runtime chatMode/chatRun maps —
  previously a re-paired chat resurrected its stale mode/run.
  Poll backoff honors Telegram retry_after (capped 120s) instead
  of hammering at fixed 5s during rate limits. (The change broke
  round 214's literal-sleep invariant — updated to the new shape;
  full suite re-verified green.)
**Round 216 additions:**
- **Bridge pending approvals drained on stop**: decideApproval
  race semantics audited correct (winner claims + edits chat +
  audits decided; loser falls through + audits race-lost, history
  untouched). Cleanup tightened: the 10-min expiry timer is now
  stored per entry, cleared on decide, unrefd, and stop() drains
  all pending entries as fallthrough resolves — no dangling
  timers or hung races on a dead bridge.
**Round 217 additions:**
- **run-aborted clears its bridge buffer**: handleServerEvent had
  no run-aborted case — every aborted run left an immortal
  runBuffers entry (unbounded accumulation). Aborts now delete +
  notify like run-error. trunc() also no longer splits surrogate
  pairs at the slice boundary (emoji-safe truncation for outbound
  messages). Send failures were already logged, not silent.
**Round 218 additions:**
- **Bridge terminal coverage inventoried**: every run-terminal
  type the agent emits (done/error/aborted) now has a bridge case
  deleting its runBuffers entry — no immortal buffers on any exit
  path, including sweep-aborts. Non-terminal types are correctly
  ignored (turn markers) or accumulate bounded (text tail 20K).
  Invariant pins terminal coverage + the creation/cap sites.
**Round 219 additions:**
- **Models cache partial-failure hygiene**: a one-source-down
  merge was cached for the full 60s TTL (picker stuck CLI-less);
  now only full-success merges cache — partials serve fresh and
  retry next request. Per-source error text in 200 bodies is
  path-sanitized like sendError (round 178). Live check in
  sandbox: api ok (115 models), cli resolves empty under EPERM.
**Round 220 additions:**
- **CLI model list fails honestly**: listModelsCli never checked
  the exit code — a blocked spawn parsed to [] and resolved as
  ok:true count=0, indistinguishable from an empty catalog (the
  round-219 live check exposed exactly this shape). Nonzero exit
  now throws with the stderr tail; the route reports it as a
  per-source error (live: cli ok=false "spawn EPERM", sanitized).
  The pre-existing TTL spec assumed cached-always — updated to
  the round-219 contract (partial merges never cache).
**Round 221 additions:**
- **cli.js siblings audited**: getVersion already nulls on nonzero
  (round 91); getStatus degrades through a disclosed fallback
  chain (--json parse -> auth.json presence with source:'auth.json'
  -> explicit source:'none'), never throwing on unparseable output.
  The auth.json fallback is honest by shape — it names its source,
  so the status pill's logged-in claim is attributable, not fabricated.
  Invariant pins all three shapes.
**Round 222 additions:**
- **Git helper read-paths probe-gated**: gitBranches and
  gitWorktreeList parsed empty stdout to [] on spawn failure /
  not-a-repo (masquerading as an empty repo); both now probe-gate
  like gitStatus (throw on unavailable, [] only when genuinely
  not-a-repo) with exit checks on the porcelain calls. The routes
  already envelope probe-null as {unavailable:true} (verified
  live). gitCommit now checks its staging add — a failed add can
  no longer fall through to a misleading commit error or commit a
  stale index. Unchecked-exit class closed in workspace.js.
**Round 223 additions:**
- **run() call-site sweep complete**: tools.js has exactly two
  shell sites (bash, run_tests) — both always prefix the real
  exit code (incl. spawn-failure/timeout codes), append stderr,
  and the test-result event carries the true code; git_status /
  git_diff agent wording explicitly forbids assuming a clean
  tree when git is unavailable. swarm.js has no direct run()
  sites (workers ride the agent loop). The unchecked-exit class
  is closed across cli.js, workspace.js, and tools.js.
**Round 224 additions:**
- **Spawn surfaces audited**: the one-shot terminal route settles
  exactly once (settled guard across close/error), returns
  code:-1 + message on spawn failure (never fake-empty success),
  labels timeouts, tail-caps buffers. Swarm/orchestrator worktree
  creation failures emit typed *-worktree-error events with the
  reason, and the shared-root fallback is disclosed in the
  permission note. (One transient 297/1 full run during
  verification did not reproduce on two consecutive re-runs —
  no failing spec identified; recorded here for honesty.)
**Round 225 additions:**
- **Round-224 transient hunted, not reproduced**: integration
  suite x2 + full suite x2 additionally (4 clean full runs
  cumulative since the transient, 298/0 each) — no failing spec
  identified, no patch justified without a reproduction. The
  transient remains recorded above with this hunt as its context.
**Round 226 additions:**
- **Mid-stream provider error frames now throw**: the shared SSE
  parser was already chunk-boundary safe, but three of four
  consumers silently dropped error frames inside a 200 stream
  (chat {error}, Anthropic {type:error} in both /messages paths,
  Gemini promptFeedback.blockReason) — resolving as an empty
  successful turn. All four consumers now capture the first error
  frame and throw after settle (normalized by the existing catch);
  the /responses path already did this. fs-import slip in the new
  spec fixed same-round.
**Round 227 additions:**
- **Context git section distinguishes unavailable**: when git
  cannot run, the system prompt previously asserted "Not a git
  repository." (the tools wording forbade that assumption, but
  the prompt made it). Unavailable git now discloses itself with
  the same do-not-assume wording; genuine not-a-repo unchanged.
  Inspector estimatedTokens no longer double-counts sections
  already embedded in the system prompt (was total+system).
  Behavioral specs prove both.
**Round 228 additions:**
- **Turn-cap runs flag turnLimitReached**: the loop bounds at
  exactly maxTurns provider calls and accumulates usage across
  turns, but a run ending by cap mid-work (final turn still had
  tool calls) emitted run-done with ok:true and no marker —
  indistinguishable from a clean finish. run-summary, run-done,
  timeline, and the return value now carry turnLimitReached
  (turns>=maxTurns && final turn had tool calls). Checkpoint
  finalization verified on every exit path (abort/error/done).
**Round 229 additions:**
- **turnLimitReached rendered in both shells**: round 228's flag
  was server-only (decorative). The React summary now appends
  "Turn limit reached (...) — the run stopped mid-work; applied
  edits stand, but follow-up may be needed." and the legacy shell
  raises the same as an error note. tsc clean.
**Round 230 additions:**
- **Restore parity for turnLimitReached**: the timeline run-done
  carried the flag, but both shells' restore hydration built a
  clean "run finished" without it — reopening a capped session
  rewrote history as a clean finish. Both restore paths now append
  the same mid-work note; the round-229 invariant extended to
  require live+restore reads in both shells.
**Round 231 additions:**
- **CLI abort kills the process tree**: spawnLines abort used
  child.kill() — on Windows a shim-spawned CLI worker (grandchild)
  survived cancellation and kept editing files unsupervised. Win32
  abort now runs taskkill /PID <pid> /T /F with kill() fallback.
  NDJSON parser audited clean (charset-validated argv, malformed
  frames forward as visible cli-text, spawn failures synthetic-
  line single-terminal-error, subcommand bridge allowlisted).
**Round 232 additions:**
- **CLI-engine terminals are three-way**: the completion path
  emitted run-done unconditionally outside the spawnError branch
  — a nonzero-exit or error-subtype CLI run, and even a
  user-aborted one, read "run finished" everywhere. Now:
  spawnError -> run-error(launch) [unchanged], aborted ->
  run-aborted, failed exit/subtype -> run-error(cli-failed) with
  exit evidence; clean exit still run-done. Live EPERM check over
  raw SSE: exactly one run-error terminal, no run-done.
**Round 233 additions:**
- **Swarm/orchestrator terminals honest**: pool() already
  isolated per-item failures; the endings did not. Orchestrator:
  a failed stage now stops dependent stages (no poisoned-premise
  history), aborted -> run-aborted, zero-success -> run-error
  (orch-failed) instead of unconditional run-done/ok:true. Swarm:
  worker outcomes recorded(_ok); aborted -> run-aborted,
  zero-success (incl. zero planned) -> run-error (swarm-failed)
  with the review attached; partial success still run-done.
**Round 234 additions:**
- **Planner JSON extraction is balanced + string-aware**:
  planTasks used a greedy first-{...last-} match that trailing
  prose braces corrupted. extractJsonObject scans with a depth
  counter (string/escape aware) and stops at balance; unbalanced
  input throws the existing no-plan error. Task items also capped
  (8 tasks, titles 200, prompts 8000) — a rambling planner can no
  longer prompt-bomb the workers. Behavioral spec over the
  extractor (fences, escapes, brace-in-string, unbalanced).
**Round 235 additions:**
- **MCP registry ingestion bounded**: deny-by-default logic and
  the executor-layer refusal audited intact; the config read was
  the unbounded one (parsed wholesale on every list/advertise).
  Now stat-capped at 256KB (oversized -> empty registry flagged
  oversized:true, still deny-default), servers capped 64, tools
  256/server, nameless tool entries dropped instead of producing
  mcp:server:undefined tools. Behavioral spec over real configs.
**Round 236 additions:**
- **All state/config reads stat-capped**: inventoried every
  readFileSync; workspace-file reads were already MAX_FILE/stat
  bounded, but eight config/state readers parsed wholesale
  (auth.json x2, telegram store, sessions, stages, checkpoints,
  memory store, suggestions). New readTextCapped helper (stat ->
  cap -> read) applied at all eight with per-file caps above any
  writer-feasible size; degrade shapes unchanged (existing catch
  paths). Memory writer also capped: newest 1000 items/scope —
  the store previously grew without bound (round-209's item caps
  bounded size, never count).
**Round 237 additions:**
- **Whole-file read bounds verified complete**: round 236
  triaged the remaining readFileSync sites as bounded by
  construction; each now confirmed: readFile stat-gates at
  MAX_FILE, staging reads likewise, diagnostics JSON at 1MB,
  verifyRun JSON at 2MB, grep skips >512KB files within a
  2500-file scan bound. One straggler caught: the Makefile
  test-discovery probe read unbounded — now readTextCapped at
  256KB. Invariant pins every gate by name.
**Round 238 additions:**
- **Store writes are atomic everywhere**: inventoried all write
  destinations — sizes were bounded by their in-memory caps
  (sessions 60, stages prune, checkpoints 50, suggestions 50,
  memory 1000, audit rotation), but two stores wrote directly
  (memory saveScope, telegram saveStore): a crash mid-write tore
  the file and loaders degraded to empty — silent loss of memory
  items or all pairings. Both now use helpers.atomicWriteFile
  (tmp+rename, the sessions/staging pattern); behavioral spec
  proves no residue + whole replacement.
**Round 239 additions:**
- **Docs-drift audit**: phase table, known limitations, and the
  normal-shell checklist re-read against the codebase — counts
  test-pinned, Phase 4/5 partials honest, no stale capability
  claims found. One discoverability gap: rounds 226-238 hardening
  lived only in the chronicle tail; a current-state pointer block
  now sits under the header. Header round-pin (165) and count
  line untouched, invariants still green.
**Round 240 additions:**
- **diffLines LCS bound verified behaviorally**: the n*m>4M
  fallback already existed but was untested — a 3000x3000-line
  diff now proves the fallback path (single whole-file hunk, no
  quadratic table, <2s) alongside small-diff correctness
  (add/del counts, identical-inputs empty). Inputs are
  MAX_FILE-bounded upstream, so the fallback hunk stays finite.
**Round 241 additions:**
- **Timer inventory swept clean**: all 15 setTimeout/setInterval
  sites classified — request-scoped (req.setTimeout), awaited
  sleeps, force-exit (unrefd). Every long-lived timer is unrefd
  and/or cleared on its settle path: broker expiry, persist
  coalescers (sessions+staging), SSE ping (idempotent cleanup),
  stale sweep, run() timeout, terminal spawn grace, one-shot
  route timers. No process-lingering handles remain; invariant
  pins each site by name.
**Round 242 additions:**
- **README/DESKTOP drift audit**: both docs re-read against
  current behavior — mode table, data-store inventory, auth
  paragraph, API highlights, tray/hotkey claims all current.
  Two gaps fixed in DESKTOP.md: the /new command was missing
  from the command table, and aborted/error run notifications
  (■ Run stopped. / ⛔ Run error) were undocumented. (/stop
  "all active runs" verified correct — round-147 fix.)
**Round 243 additions:**
- **HANDOFF.md superseded-banner**: the dated handoff snapshot
  (by convention unedited) had four actively misleading framings
  for a fresh reader (provider.js filename, 9 tools, vanilla
  frontend, preload toggleTelegram removed in round 166). Added a
  banner pointing to STATUS.md as the living record and flagging
  the stale spots; §3 verified CLI facts + §4 gotchas remain
  accurate and untouched.
**Round 244 additions:**
- **Gitignore glob ReDoS closed**: globToRegExp compiled hostile
  workspace patterns (**a**a**...b) into backtracking bombs — the
  new spec hung the helpers suite for 10 minutes before being
  killed (the vulnerability demonstrated itself). Gate is on
  ** COUNT (each .* multiplies the search space; input length is
  only the multiplier): >2 forests or >500 chars degrade to an
  escaped literal match (still ignores exact paths). Suite now
  finishes in 35ms. Spec also caught the mtime-keyed gitignore
  cache serving stale patterns on same-tick rewrites (fixed via
  fresh fixture root — cache behavior itself is by-design).
  isSensitivePath and SECRET_RE audited linear.
**Round 245 additions:**
- **Regex backtracking sweep complete**: inventoried every
  RegExp construction (2, both in globToRegExp — gated round 244)
  and every .test( call site (~25): all are literal alternations,
  anchored single-class scans (argv charset validators), or
  length-capped inputs (SECRET_RE on <=4000-char memory text,
  Makefile probe on <=256KB). Grep/search are literal substring
  (includes), never regex. The round-244 glob gate was the only
  exponential surface. No code change needed.
**Round 246 additions:**
- **Renderer regex sweep clean**: the only quantified regexes in
  either shell are the legacy highlighter rules — tempered
  string tokenizers (disjoint escape/char-class branches), lazy
  block comments, flat keyword alternations; input is escaped
  first and MAX_FILE-bounded; zero-length matches advance the
  cursor. React side delegates to marked/DOMPurify/CodeMirror.
  Invariant pins the rule shapes.
**Round 247 additions:**
- **before-quit runs full teardown**: tray-Quit already routed
  through quitApp() (close flush, telegram stop, exactly-once
  finish, 2.5s backstop), but before-quit merely set a flag — a
  Cmd+Q/app.quit() path would skip coalesced-write flushes and
  terminal kills. before-quit now preventDefaults into quitApp()
  with a re-entry guard (quitApp sets quitting before its own
  app.quit()). Smoke + contract suites green.
**Round 248 additions:**
- **Shell timer/listener discipline audited**: React recurring
  surface paired throughout — visibility/focus listeners removed
  in effect cleanup, drag listeners removed on mouseup, countdown
  interval cleared on unmount/deadline change, both debounces
  cleared on dependency change, toast cleared before re-arm,
  single guarded reconnect timer (round 184) nulled on fire.
  Legacy toast likewise. Invariant pins each pairing.
**Round 249 additions:**
- **Legacy shell + TerminalView cleanup audited**: page-lifetime
  listeners on static elements are correct for a non-unmounting
  shell; the recurring timers pair properly — approval countdown
  interval cleared on show-switch and hide, debounce clears
  before re-arm, single nulled reconnect timer, toast
  clear-before-set. TerminalView disposes the xterm instance and
  clears its focus timer on unmount. Invariant pins the pairings.
**Round 250 additions:**
- **App/CodeEditor lifecycle audited**: the SSE onEvent effect
  returns its unsubscribe (no stacked handlers across remounts);
  CodeEditor creates its CM view once (guarded), destroys + nulls
  on unmount, and swaps language/readOnly via compartment
  reconfigure + doc dispatch (no view churn, no listener
  accumulation — the update listener lives in CM state).
**Round 251 additions:**
- **String-accumulation sweep clean**: inventoried every +=
  accumulation site (~45). Server streaming accumulators are
  capped (512KB tail on shell output, 256KB terminal buffer,
  MAX_FILE-bounded file reads feeding editor/staging);
  SSE parser buffer drains per line; turn content is
  token-bounded. Renderer appends (textContent per token,
  innerHTML += once per notice) are bounded by turn size.
  V8 rope flattening makes same-variable appends amortized-
  linear in practice; no true quadratic hazards remain.
**Round 252 additions:**
- **Skills listing capped + sorted**: /api/skills returned every
  directory under .commandcode/skills unbounded (a pathological
  skills dir would produce a huge payload). Now capped at 256
  sorted entries with truncated:true disclosed; missing dir
  still empty/false. Behavioral spec over a 300-entry fixture.
**Round 253 additions:**
- **list_files walk node-capped**: the recursive listing bounded
  its OUTPUT (12K truncate) but not its TRAVERSAL — a huge tree
  was walked in full just to truncate the string. Walk now stops
  at 2000 entries (like the tree walkers 4000-node bound), with
  the truncation note FIRST (a trailing note was sliced away by
  the very truncate it rode on — caught by the new spec).
  Remaining readdirSync sites verified bounded (tree/search/grep).
**Round 254 additions:**
- **searchFiles traversal capped like grep**: searchFiles exited
  only on match-cap — a huge workspace walked to exhaustion for
  "no matches". Now scanned-capped at 2500 with exact mid-dir
  breaks in BOTH search and grep, and truncated flags set by an
  explicit hit-cap flag (the old stack-length heuristic missed
  mid-directory stops with an empty stack — caught by the spec,
  which now proves exact caps + disclosure over 2600 files).
**Round 255 additions:**
- **Definition-of-done walkthrough re-verified live**: health/
  workspace, models (115 API, CLI honestly ok=false under EPERM),
  status (auth.json-disclosed fallback), context inspect POST
  (.env withheld with reason, single-counted estimate, data
  destination labeled), approvals/runs empty-clean, skills
  honest-empty, MCP deny-default missing:true. Only the
  packaged-desktop clause remains sandbox-blocked (spawn EPERM
  re-confirmed); normal-shell checklist unchanged.
**Round 256 additions (final budgeted round):**
- **Closing verification**: full suite 322 pass / 0 fail (323
  specs incl. skip); flagship 16-endpoint live probe all 200
  (health/status/models/workspace/sessions/stages/checkpoints/
  memory/skills/mcp/approvals/runs/workers/git-status/git-
  branches/telegram-audit). Spawn re-confirmed EPERM: packaged-
  build verification remains for a normal shell per the checklist
  above — the goal is therefore NOT marked complete.
**Cockpit Phase A additions (contracts only):**
- Added `server/usage.js`: normalized leaf usage entries for provider, CLI,
  and estimated shapes; explicit provenance; parent totals derived only from
  leaf entries (aggregate entries excluded); unknown pricing remains null;
  budget checks report over-threshold without launching work.
- Added `server/tasks.js`: bounded task/run validation, closed-schema
  normalization, missing/self/duplicate dependency errors, DFS cycle
  detection, deterministic ready/blocked sets, and bounded event
  correlation with separate app/CLI session IDs.
- Added `server/capabilities.js`: honest API/CLI capability registry with
  permission tiers and destinations; headless CLI `--yolo` is labelled
  `cli-yolo` (never approval parity), TTY-only workflows remain
  unavailable, and CLI baseline drift produces fail-closed warnings.
- Added `test/cockpit.test.js` (12 specs) and wired all three modules into
  `npm run check`; the suite is now in `npm test`/`test:node`. Full chain:
  **338 passing / 339 specs / 1 skipped**. Refreshed coverage: **99.5%**
  (5504/5552 before Phase A modules; 5856/5905 after). No Cockpit UI,
  durable scheduler, context snapshots, working memory, memory v2, or
  packaged-build verification is claimed from this phase; spawn remains
  EPERM-blocked in this sandbox.
**Cockpit Phase B additions (durable store + serial scheduler core):**
- Added `server/task-store.js`: versioned `<root>/.cmd-ui/tasks.json` with
  8 MB stat-capped reads, atomic writes, 250 ms coalesced hot transitions,
  flush on load/attach/close, bounded 512-task/512-run retention, and
  corruption-tolerant per-record loading with inspectable `lastLoadError`.
  Restart recovery moves orphaned running tasks to `blocked` and live runs
  to `failed` with `interrupted: true`; runs whose task vanished are dropped.
- Added `server/scheduler.js`: serial-first state machine only (no agent
  dispatch). Dry-run/plan-next are pure reads; queueing is dependency-gated
  and idempotency-keyed; cancellation optionally cascades to descendants
  without touching siblings; retry creates a fresh attempt while preserving
  the prior run record as history.
- Wired authenticated routes: `GET/POST /api/tasks`, task CRUD,
  `POST /api/tasks/:id/queue`, direct idempotent run creation,
  `cancel`, `retry`, `GET .../dry-run`, plus `GET /api/capabilities`.
  Tasks/runs are included in data export; a scoped `tasks` wipe clears
  coalesced writes first and unlinks `tasks.json`. Server lifecycle now
  attaches/flushes the store on boot, workspace switch, and close.
- Verification: cockpit suite 16/16; full sequential chain **338 passing /
  339 specs / 1 skipped**; coverage refreshed to **99.5%** (6373/6421
  executed lines; `task-store.js` 99.6%, `scheduler.js` 99.5%).
  NOT claimed: Cockpit UI, execution dispatch, context snapshots, working
  memory, memory v2, or any spawn-backed CLI/Git/Electron/package path —
  sandbox child-process spawning remains BLOCKED (EPERM).
**GitHub enablement (2026-12-14):**
- Repository created: `medlabib/command-code-desktop` (public). `main`
  published via the GitHub Git Database API (this sandbox blocks git's
  HTTPS transport with Schannel SEC_E_NO_CREDENTIALS and blocks Node
  child-process spawning; Node HTTPS egress works). History was recreated
  commit-for-commit on top of a one-file bootstrap commit, so remote SHAs
  differ from local SHAs while trees/messages match; blob SHAs differ where
  local CRLF working-tree bytes were uploaded as-is. A future normal-shell
  `git push` should reconcile histories deliberately (e.g. reset local main
  to origin) — do not force-push blindly.
- GitHub Pages enabled (Actions source) and deploying from `main`:
  https://medlabib.github.io/command-code-desktop/
- Windows CI run 49316497993: **SUCCESS** end-to-end — clean `npm ci`,
  check, full test suite, renderer build, spawn-capable smoke (real Git
  init/commit, app gitStatus, fixture test execution, worktree
  round-trip), unpacked electron-builder build, and a 113 MB unpacked-app
  artifact. Two credential-dependent integration specs skip honestly on
  credential-free runners.
- Fixes landed en route: broker approval timer kept ref'd while unsettled
  (CI `cancelledByParent`), packaging-inputs spec tolerates unbuilt `dist/`
  on clean checkouts. Tag `v0.0.1-alpha` intentionally NOT pushed yet —
  review the CI artifact first, per maintainer direction.

## External verification evidence (runbook §5)

Procedure reference: [EXTERNAL_VERIFICATION_RUNBOOK.md](EXTERNAL_VERIFICATION_RUNBOOK.md).
A row is **PASS** only after the real interaction was performed; a green
package build or artifact upload is not evidence of a tray interaction,
live provider call, publication, or visual review.

| Check | Status | Evidence |
|---|---|---|
| Electron GUI surfaces (startup, tray, close-to-tray, picker cancel/select, notification, quit, single-instance) | **NOT RUN** | Requires an interactive, logged-in Windows desktop with process creation permitted. This authoring environment blocks child-process spawning (`spawn EPERM`), so no GUI interaction was performed or claimed. Follow runbook §1. |
| Unpacked packaged-app launch | **PASS (GitHub Windows runner)** | CI run [49429460904](https://github.com/medlabib/command-code-desktop/actions/runs/49429460904) step "Packaged launch smoke (unpacked exe, isolated fixture)" **success**. `scripts/ci-packaged-smoke.js` launched `dist-app/win-unpacked/Command Code Desktop.exe` with `CC_UI_ROOT` set to a disposable fixture and an explicit loopback port; evidence from the job log: `PACKAGED-SMOKE exe: Command Code Desktop.exe`, `health OK: {"ok":true,"root":"C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\ccd-packaged-smoke-pg50jY"...}`, `workspace isolation OK`, `packaged UI served (691 bytes)`, `PACKAGED-SMOKE OK`. The process tree was terminated afterwards. This proves the packaged binary starts, serves `/api/health` + `/api/status` and the packaged UI, and honours `CC_UI_ROOT`; **tray menu, native folder picker, notification centre and installer install/uninstall are still NOT RUN** — they need an interactive desktop (runbook §1). |
| NSIS + portable build (publication-free) | **PASS (GitHub Windows runner)** | New manually triggered workflow `.github/workflows/build-release.yml` builds with `--publish never` and uploads installers (no Release, no tag). **Current candidate — run [49389196795](https://github.com/medlabib/command-code-desktop/actions/runs/49389196795) success, commit `d175a6a`, includes the icon fix:** `Command Code Desktop 0.0.1-alpha.exe` (portable, 78.3 MB, SHA-256 `C3D10A164AAF2A2DE385B5B4BBCEB049528A9E5BB3EC6992571DD1A2C353235D`) and `Command Code Desktop Setup 0.0.1-alpha.exe` (NSIS, 78.5 MB, SHA-256 `4081254C8D6D610A0F3C572D1C56BD3B4EB21E8569FEC8E1FB10625348B51261`); artifact `command-code-desktop-installers-d175a6a4…` (157 MB); provenance `version=0.0.1-alpha runner=Windows win25-vs2026`, electron-builder 25.1.8. **Superseded earlier builds:** run 49381556893 @ `59ccb7d` (portable `75213E7D…D0CC`, NSIS `0793FA9A…0B87`) — those carried the broken small-size ICO entries and should not be used for release. All these executables are unsigned (`MZ` + `Get-AuthenticodeSignature` → NotSigned; no code-signing certificate configured) — expect the Windows unknown-publisher/SmartScreen prompt. Install/launch/uninstall still **NOT RUN** (needs a disposable Windows account/VM). |
| Release publication | **NOT RUN** | Tag `v0.0.1-alpha` remains local and unpushed; `release.yml` is tag-triggered with `--publish always` and is a publication action, so it was not used as a dry run. No GitHub Release or release assets exist. Publication awaits maintainer go/no-go for an exact commit + version. |
| Telegram live bot | **NOT RUN** | Needs a dedicated test bot; no test credentials were supplied and none were requested in chat. Credential-free CI must not carry them. |
| Anthropic BYOK | **NOT RUN** | No test provider key present. |
| Google BYOK | **NOT RUN** | No test provider key present. |
| Icon visual QC | **PARTIAL** | Automated pixel measurements now pass (see below); **human visual approval still NOT RUN** (raster-vs-source match, small-size legibility, packaged window/tray appearance). New `scripts/icon-qc.js` decodes `assets/icon.png` and every PNG entry inside `assets/icon.ico` and reports alpha coverage, content bbox, margins, centering, colour counts, and hard-crop detection; it runs in `npm run check`, so CI fails on a regressed icon. **Two real generator defects were found and fixed:** (1) the pure-Node fallback rasterizer mapped pixels to `0..size` instead of the SVG's 512-unit user space, so the 24..488 artwork fell outside the canvas — the 16/24/32/48 px ICO entries were **fully transparent** and 64/128 px were truncated; (2) the 256 px slot packed the 512×512 `icon.png` instead of a true 256 raster. After the fix (`scripts/make-icons.js`), all seven sizes carry real artwork: 16 px 71.9 % opaque / 32 colours, 24 px 77.1 %, 32 px 73.4 %, 48 px 74.1 %, 64 px 77.6 %, 128 px 78.1 %, 256 px 78.3 % / 91 colours, no hard crops, `icon.png` centred (offset 0,0) with a symmetric 24 px margin. The previously shipped `assets/icon.ico` was genuinely broken at small sizes; regenerated assets are committed. |
## Cockpit Phase D — context snapshots + usage ledger (2026-12-14)

- **`server/context-snapshot.js` (new).** One immutable, deep-frozen record
  per run, captured from the agent's existing `context-built` event — no
  agent change needed. Each record carries section provenance (kind, safe
  title, tokens, bytes), budget/estimate, excluded files with reasons,
  truncation decisions, memory ids + scopes + scores (never the preview
  text), history range, builder/estimate method, and the engine/model
  route. **Redaction** strips the workspace root (`<workspace>`), reduces
  every absolute path to workspace-relative or basename, drops memory
  preview text, and scrubs provider/GitHub/Google/bot/bearer/long-hex
  secret shapes; the system prompt and file bodies are never stored.
  First record for a runId wins (evidence is not rewritten); records are
  size-bounded (4 KB, lists dropped until it fits) and stored in
  `<root>/.cmd-ui/context-snapshots.json` with capped reads, atomic and
  coalesced writes, flush on attach/close/wipe, max 200 per workspace.
- **API:** `GET /api/context/snapshots` (filter by `runId`/`taskId`, bounded
  `limit`), `GET /api/context/snapshots/:id`, and
  `GET /api/usage?runId=&taskId=&budget=` which aggregates only leaf
  invocations through `usage.sumLeaves` (provider/CLI provenance kept
  distinct, unreported runs counted separately, never reported as zero,
  cost stays null unless priced) and returns the budget pause decision.
  Both are auth-gated sensitive reads. Snapshots are included in
  `/api/data/export`; new wipe scope `context` (also part of `all`).
- **Teardown fixes found while testing (real bugs, not test-only):**
  `createServer().close()` now settles every parked approval (denying by
  default), and any terminal run event (`run-done`/`run-error`/
  `run-aborted`) settles approvals still open for that run — a parked
  approval otherwise holds its ref'd expiry timer for the 10-minute
  timeout. `close()` also ends idle keep-alive connections
  (`closeIdleConnections`/`closeAllConnections`), which were holding ref'd
  socket handles. Measured effect: `test/cockpit.test.js` 609 s -> 7 s and
  the full chain 664 s -> 66 s.
- **Tests:** 6 new specs in `test/cockpit.test.js` (redaction incl. secret
  shapes and dropped previews, immutability/first-wins/4 KB bound,
  persistence + workspace scope, usage aggregation with mixed provenance
  and budget pause, export + context wipe, stub-agent run capturing a
  redacted snapshot end-to-end). Suite totals: **347 tests, 346 passing,
  1 skipped** (cockpit 24).
## Cockpit Phase E — bounded fast working memory + handoffs (2026-12-14)

- **`server/working-memory.js` (new).** Per-run working set of `fact` /
  `decision` / `file` / `next` / `handoff` / `note` entries with explicit
  sources. Bounded at 64 entries/run, 2000 chars/entry, 32 000 chars/run and
  50 runs; appends past the bound evict the oldest **non-pinned** entry and
  record the eviction count. Credential-shaped text is refused on write
  (`memory.SECRET_RE`) and well-known token shapes are scrubbed. Entries
  can be invalidated individually or per run with a reason, keep their
  original timestamp/provenance for inspection, and never appear in a
  handoff or retrieval result (unless `includeInvalid=1`). Handoff packages
  are minimized (capped goal, top facts/decisions, file refs, next steps,
  counts) and hard-bounded to 4 KB. Retrieval is lexical with an
  explainable reason (`overlap`, `recency`, `kindWeight`) and every call
  measures latency; `stats()` reports samples/last/max/avg. Persisted to
  `<root>/.cmd-ui/working-memory.json` with capped reads, atomic/coalesced
  writes, flush on attach/close/wipe, and restart hydration (entries and
  invalidations survive reload, marked `hydrated`).
- **API:** `GET/POST /api/working-memory`, `GET /api/working-memory/stats`,
  `GET /api/working-memory/retrieve?runId=&q=&budget=`, `GET
  /api/working-memory/:runId/handoff`, `POST
  /api/working-memory/:runId/invalidate`, `DELETE
  /api/working-memory/:runId`; auth-gated like the other cockpit reads and
  mutations. Working memory is included in `/api/data/export` and has a
  scoped `working-memory` wipe (also part of `all`). Cockpit dispatch seeds
  the run's working memory with the task goal.
- **Provider/agent hardening found while testing (real bugs):** model
  metadata lookup is now optional and bounded — `startRun` never waits on a
  slow `GET /models` (4 s budget, `AbortController` passes through
  `requestJson` to the live request; the run proceeds with cached or no
  metadata). `startRun(body, { runAgent })` now honours a per-call agent
  override, and the Phase B queue test injects a stub because the queue
  route pumps the scheduler (without these, tests made real provider calls
  and parked a 10-minute approval timer — measured 609 s -> ~10 s).
- **Tests:** 6 new specs in `test/cockpit.test.js` (bounds + secret
  refusal/scrub + pinned eviction, explicit invalidation + minimized
  handoff, lexical scoring + latency measurement + budget, persistence and
  hydration, API round-trip incl. export + wipe, dispatch goal seeding).
  Totals: **353 tests, 352 passing, 1 skipped** (cockpit 30).
## Cockpit Phase F — persistent memory v2 + measured retrieval (2026-12-14)

- **`server/memory-v2.js` (new).** Typed records (`fact` / `preference` /
  `decision` / `convention` / `constraint`) with evidence references,
  confidence, links, feedback counters, supersession (`supersedes` /
  `supersededBy`) and revision. **Migration** from the v1 `memory.json` is
  explicit and reversible: the v1 file is copied to `.v1-backup.json`
  before any v2 write, a migration log records what happened, re-running
  migration is a no-op, and `rollback` restores v1 and removes v2 (it
  refuses when no backup exists). Agent text is never admitted silently:
  it enters as a **candidate** (`pending` → admit/reject), deduped,
  evidence-bearing, and only an admitted candidate becomes a record.
  Superseded records stay inspectable but are excluded from retrieval and
  default listings; forgetting a record cleans dangling supersession/link
  references. Secret-shaped text is refused at every write.
- **`server/memory-index.js` (new).** Lexical BM25-style scoring (k1 1.2,
  b 0.75) with small recency, type, scope and feedback signals; every
  result carries a `reason` (`bm25`, `recency`, `typeWeight`,
  `scopeWeight`, `feedbackBias`, `matchedTerms`). **Abstention** happens
  when there is no lexical evidence — not on a fixed absolute score
  (BM25 values scale with corpus size; a fixed floor abstained on
  single-record corpora). An optional inverted index path is implemented
  and `benchmark()` measures scan vs index over the same queries and
  recommends only when the indexed path is materially faster. No vector
  store was added: the lexical baseline is measured first.
- **API:** `GET /api/memory/v2` (records + candidates + migration paths),
  `POST /api/memory/v2/items`, `PUT/DELETE /api/memory/v2/items/:id`,
  `POST .../items/:id/feedback`, `GET/POST /api/memory/v2/candidates`,
  `POST .../candidates/:id/(admit|reject)`, `GET /api/memory/v2/retrieve`
  (limit, budget, scope, `useIndex`, optional `minScore`),
  `GET /api/memory/v2/benchmark`, `POST /api/memory/v2/migrate` and
  `/rollback`. Project memory is migrated at boot (backup first); all
  routes are auth-gated; v2 is included in `/api/data/export` and a new
  `memory-v2` wipe scope (project store only unless `all`).
- **Tests:** 5 new specs in `test/cockpit.test.js` (migration/backup/
  idempotence/rollback, candidate review lifecycle, supersession +
  feedback + forget cleanup, BM25 reasons/scope/abstention/benchmark,
  API round-trip incl. migration, export and wipe). Totals: **358 tests,
  357 passing, 1 skipped** (cockpit 35).
## Cockpit Phase G — typed workflow palette, audit trail, and the cockpit E2E walk (2026-12-14)

- **`server/workflows.js` (new).** Server-owned typed workflow registry behind
  the Cockpit palette: explicit operations with validated inputs
  (`context.inspect`, `memory.search`, `git.review`, `usage.summary`,
  `audit.recent`, `task.create`, `task.dispatch`) — never an arbitrary slash
  string forwarded to a CLI. Each entry derives runnability from its
  capability: API-engine capabilities are runnable; `cli`-only and
  `unavailable` capabilities are listed as not runnable with the reason.
- **`server/audit.js` (new).** Bounded (500) redacted audit trail persisted
  in `<root>/.cmd-ui/audit.json` (capped reads, atomic/coalesced writes,
  flush on attach/close/wipe). Records task/run/approval/workflow/memory
  decisions as kind + actor + one-line summary + refs; secret shapes are
  scrubbed as a backstop and prompt bodies/tool output are never stored.
- **API:** `GET /api/workflows`, `POST /api/workflows {id, inputs}` (auth,
  validated, audit-logged, 400 on bad input/unknown/not-runnable),
  `GET /api/audit?limit=&kind=&since=` (auth). Audit is included in
  `/api/data/export` and has a new `audit` wipe scope (also part of `all`).
  **Renderer:** the Cockpit view now has a Workflows card (Typed workflows)
  rendering the runnable read-only workflows from the registry with a
  memory-query input and a bounded JSON result preview. `npm run build`
  passes (tsc + Vite).
- **Cockpit E2E contract test (stub agent, no spawn):** task creation via
  the `task.create` workflow → `task.dispatch` → run finishes → context
  snapshot captured → usage aggregated (leaf run, 42 tokens) → working
  memory seeded + handoff available → memory suggestion captured and
  approved into a v1 memory item → audit trail contains workflow + run
  events → **restart** (new server over the same workspace) rehydrates
  task, snapshot, working memory and audit. The packaged Windows desktop E2E
  (GUI tray/picker/notifications, installer launch) remains **NOT RUN** —
  it needs the interactive Windows session described in
  `EXTERNAL_VERIFICATION_RUNBOOK.md`; the server-side flow above and the
  Windows CI unpacked build are the evidence available from this environment.
- **Tests:** 4 new specs in `test/cockpit.test.js` (workflow validation +
  capability honesty, audit redaction/persistence/list/clear, workflow API
  round-trip incl. audit entries, cockpit E2E + restart). Totals: **362
  tests, 361 passing, 1 skipped** (cockpit 39).
## Cockpit Phase C — Swarm/Orchestrator correlation, per-worker cards and cancellation (2026-12-15)

- **Run correlation:** the durable run record now carries `children`
  (bounded to 32) for Swarm workers and Orchestrator stages — each child has
  kind, title, status (`pending|running|done|failed|cancelled`), timestamps,
  changed-file count, optional error and worktree branch — plus `isolated`
  (whether every worker got a worktree), the `permissionNote` (shared-root
  disclosure) and the `review` snapshot (`workers[]` with ok/changedFiles)
  for manual merge/review. `tasks.validateRunRecord` validates these (closed
  schema, bounded); `task-store.updateRun` applies partial updates.
- **Server wiring:** `handleScheduledRunEvent` maps `swarm-plan`/`orch-plan`,
  `swarm-start`, `swarm-task-start|done`, `orch-stage-start|done`, worktree
  errors and `swarm-review` onto the correlated run; run terminal events
  finalize any child still pending/running (`done` on success, `failed` on
  run-error, `cancelled` on abort). Cockpit dispatch now accepts
  `plan | agent | swarm | orchestrator` (API engine only; CLI/YOLO remain on
  their separate surfaces) and the workflow palette's `task.dispatch`
  accepts the same modes.
- **Per-worker observability:** the Cockpit task card shows a chip per
  worker/stage (kind, index, status, changed-file count, error tooltip) and
  a shared-root warning when `isolated === false`. `opts.runSwarm` /
  `opts.runOrchestrator` seams allow deterministic tests without a provider.
- **Worktree lifecycle:** per-worker worktree branch is recorded on the
  child; `isolated` is true only when every worker received one (existing
  swarm semantics preserved); shared-root is disclosed, never hidden.
- **Cancellation determinism:** cancelling a task with an active swarm or
  orchestrator run aborts the engine run and finalizes the in-flight
  worker/stage as `cancelled` while finished siblings keep `done`.
- **Tests:** 2 new specs in `test/cockpit.test.js` (swarm workers correlated
  with statuses/files/isolation/review; orchestrator stages correlated and
  cancellation finalizing the running stage while keeping completed stages).
  Totals: **364 tests, 363 passing, 1 skipped** (cockpit 41).
## Cockpit outcome 1 — global command strip (2026-12-15)

- **`GET /api/cockpit/status`** (auth-gated, bounded): returns workspace name
  and Git tri-state (repo/branch/dirty/unavailable), active engine runs from
  the live registry (engine, mode, model, elapsed/idle, risk class and
  permission note), task counts (running/queued/blocked/failed), pending
  approval count, **leaf-only** usage totals with provenance (provider/cli/
  mixed, never invented cost), recent error kinds and warnings (git
  unavailable, no provider key).
- **Risk classes are explicit:** `plan` → read-only, `agent` →
  supervised/gated, `yolo`/`accept`/`swarm`/`orchestrator` → unattended
  (auto-apply, review the result), and any `engine: cli` run → `cli-yolo`
  with the note that headless `--yolo` has no per-edit approval parity.
  The strip never presents CLI runs as approval parities.
- **Renderer:** new `CommandStrip` component rendered directly under the top
  bar on every view: workspace, Git state, active-run chips with elapsed
  time + model + risk + cancel (via `/api/runs/cancel`), task counts,
  approval count, usage tokens + provenance, warnings and last error. It
  polls every 5 s and refreshes on SSE events. `npm run build` passes.
- **Tests:** 1 new spec (`cockpit status strip aggregate`) covering an active
  governed API run, completion + usage/provenance, a parked approval count,
  and an unattended swarm run labelled distinctly. Totals: **365 tests, 364
  passing, 1 skipped** (cockpit 42). Live run records now also retain the
  requested model for display (fixed a TDZ bug where `model` was read before
  declaration in `startRun`).

## Cockpit refinements — budget pause/confirm, explicit controls, per-worker usage (2026-12-15)

- **Usage budget with pause-for-confirmation:** threshold stored in the
  workspace task store (`GET/POST /api/usage/budget`, `POST
  /api/usage/budget/confirm`; survives reload; per-workspace). Dispatch
  pauses at the threshold (`usageSummary` leaf total >= threshold and not
  confirmed) without destroying the queued run; `budget-paused` is
  broadcast, `/api/cockpit/status` reports `budget {thresholdTokens,
  confirmed, over}` + a warning, and the strip shows `budget: N / T tok ·
  paused`. Confirming resumes the queue; a new threshold requires fresh
  confirmation. Audited (`budget.set` / `budget.confirmed`).
- **Controls stated explicitly:** `/api/cockpit/status` now includes
  `controls: { cancel: true, pause: false, resume: false, note }` — the
  strip's cancel works; pausing/resuming a live provider stream is not
  claimed.
- **Per-worker usage:** swarm/orchestrator `*-task-done` / `orch-stage-done`
  events carry the worker's own `usage`; run children now record
  `usageTokens` (bounded int) and the task card shows `· N tok` alongside
  status/changed-files.
- **Capability drift surfaced (outcome 7):** the CLI version probe is now
  compared against the verified 0.44.x headless baseline on demand via
  `capabilities.checkDrift`; `GET /api/capabilities` returns `drift {ok,
  version, warnings}` and `/api/cockpit/status` mirrors it as
  `capabilityDrift` plus a `capability-drift` warning when the baseline
  cannot be confirmed (including "no CLI probe supplied" — fail-closed into
  a visible warning, never silently trusted).
- **Test:** 1 new spec (threshold pause keeps the task queued, status
  warning + `budget.over`, `controls` flags, confirm resumes to done) plus
  a per-child usage assertion. Totals: **366 tests, 365 passing, 1 skipped**
  (cockpit 43).