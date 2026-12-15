# Command Code Desktop

<p align="center">
  <img src="assets/cmdc.svg" alt="Command Code Desktop icon" width="112" />
</p>

<p align="center">
  <strong>An editor-first, supervisable coding-agent workspace for <a href="https://commandcode.ai">Command Code</a>.</strong><br />
  Electron desktop app and browser UI, backed by a local Node server.
</p>

<p align="center">
  <img alt="Version 0.0.1-alpha" src="https://img.shields.io/badge/version-0.0.1--alpha-blue" />
  <img alt="License MIT" src="https://img.shields.io/badge/license-MIT-green" />
  <img alt="Node.js 18 or newer" src="https://img.shields.io/badge/Node.js-%E2%89%A518-339933?logo=node.js&logoColor=white" />
  <img alt="TypeScript" src="https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&logoColor=white" />
  <img alt="React" src="https://img.shields.io/badge/React-20232A?logo=react&logoColor=61DAFB" />
  <img alt="Electron" src="https://img.shields.io/badge/Electron-47848F?logo=electron&logoColor=white" />
  <img alt="366 specs · 365 passing · 1 skipped" src="https://img.shields.io/badge/tests-365%20passing-brightgreen" />
  <img alt="Application line coverage 99.5 percent" src="https://img.shields.io/badge/coverage-99.5%25-brightgreen" />
  <img alt="CI" src="https://github.com/command-code/command-code-desktop/actions/workflows/ci.yml/badge.svg" />
  <img alt="Windows release" src="https://github.com/command-code/command-code-desktop/actions/workflows/release.yml/badge.svg" />
</p>

Command Code Desktop combines a real CodeMirror 6 editor with an agent thread,
staged-diff review, context inspection, inspectable memory, Git, an interactive
terminal, and Telegram remote control. Nothing touches disk in Agent mode until
you approve it. The app-owned API engine is the safe gated default; the real
Command Code CLI is available as an explicitly labelled, more powerful engine.

> **Status: alpha.** The core workbench and agent pipeline are implemented;
> Electron/package smoke, real CLI/Git/worktree flows, and Telegram live-bot
> E2E still require verification in a normal shell. See
> [STATUS.md](STATUS.md) for the evidence-backed state and checklist.

## Quick start

Requirements: **Node.js 18+**. Command Code CLI is optional for the API engine;
install/log in to Command Code for models and the CLI engine.

```bash
npm ci
npm run build
npm start        # web UI at http://127.0.0.1:5173
npm run desktop  # Electron desktop app
npm test         # 338 passing tests (1 platform-specific skip)
npm run coverage # reproduce the coverage figure below
```

On Windows, `start.bat` (web) and `start-desktop.bat` (desktop) build the
renderer only when it is stale, then launch the same entry points.

## Download the Windows app

Tagged releases (`v*`) are built by GitHub Actions and publish:

- `Command Code Desktop Setup <version>.exe` — NSIS installer (x64)
- `Command Code Desktop <version>.exe` — portable executable (x64)

Download them from the repository's **Releases** page once a release tag has
been published. Locally, the same artifacts are produced with:

```bash
npm run dist       # build renderer + Windows installer and portable exe
npm run dist:dir   # unpacked build for smoke-testing
```

## Documentation

- **Website / full documentation:** `docs/` — a static HTML site intended for
  GitHub Pages. It documents the workbench, every server module, APIs, data
  stores, security model, deployment, development, testing, and release flow.
- [DESKTOP.md](DESKTOP.md) — Electron app and Telegram setup.
- [CONTRIBUTING.md](CONTRIBUTING.md) — setup, testing, PR expectations.
- [SECURITY.md](SECURITY.md) — security model and private reporting.
- [CHANGELOG.md](CHANGELOG.md) — release history and versioning policy.
- [STATUS.md](STATUS.md) — implementation evidence, known limitations, and the
  normal-shell verification checklist.
- [COCKPIT_PLAN.md](COCKPIT_PLAN.md) — Cockpit roadmap: task graph,
  per-worker context/usage observability, and faster persistent memory.
  Phase A contracts and the Phase B durable store/serial scheduler core are
  implemented; the Cockpit UI and execution dispatch are later phases.

## The workbench

| Surface | What it does |
|---|---|
| **Top bar** | Workspace, branch, run status, model picker, compact Plan/Agent/YOLO selector, Swarm/Orchestrator/engine menu, auth status |
| **Command strip** | Always-visible: workspace/Git state, active run (engine/mode/model/elapsed/risk) with cancel, task counts, approval count, leaf usage with provenance, budget threshold + pause/confirm, warnings/errors — CLI headless runs are labelled separately from staged API approvals |
| **Activity rail + sidebar** | Explorer · Search · Source Control · Sessions · Memory · Settings; one view at a time, resizable/hideable, layout persisted |
| **Center** | CodeMirror 6 editor tabs with dirty state and save, per-hunk diff review, status bar |
| **Agent pane** | Markdown thread, collapsible tool cards, staged-edit cards, approval bar, run summary, file/selection attachments, per-worker Swarm status and cancel |
| **Bottom panel** | Interactive xterm terminal, Problems/diagnostics, Tests output, context Output |
| **Settings** | Providers and data destinations, Telegram pairing, Skills/MCP, context inspector, safety and data controls |

Keyboard: `Ctrl+K` palette · `Ctrl+P` files · `Ctrl+S` save · ``Ctrl+` ``
terminal · `Ctrl+B` sidebar · `Ctrl+Tab` cycle tabs · `Ctrl+1–6` activity views.
In Electron, `Ctrl+Shift+K` opens the palette and `Ctrl+Alt+T` toggles the
terminal globally.

## Agent pipeline and modes

Every API-engine run follows the same supervised pipeline:

**build context → provider stream → validate tools → execute → verify &
summarize**

| Mode | Behaviour |
|---|---|
| **Plan** | Read-only tools only; produces a stepwise plan. |
| **Agent** | Edits are staged: propose → preview diff → approve (atomic apply), reject, or keep staged. Shell commands ask first. |
| **Accept** | Auto-applies edits and shell like YOLO; execution-equivalent and disclosed at run start. |
| **YOLO** | Auto-approves and applies; explicitly labelled high-risk. |
| **Swarm** | Planner splits the goal; parallel workers run unattended (YOLO), in Git worktrees when available or in the shared workspace root (disclosed). Manual merge review; per-worker cancel. |
| **Orchestrator** | Sequential Agent-mode stages with approvals; optional worktree; reviewer summary. |

Terminals are honest across engines: mid-stream provider errors, CLI launch
failures, aborted runs, failed exits, all-failed Swarm/Orchestrator runs, and
turn-cap exhaustion are surfaced as errors/aborts/flags rather than clean
successes.

### Engines

- **`api` (default)** — the app-owned gated agent loop. Approval policy is
  enforced server-side.
- **`cli`** — the real headless `cmdc -p --output-format json` NDJSON engine.
  Headless edits/shell require `--yolo`; the UI labels that capability instead
  of pretending it is equivalent to per-edit approval.

Checkpoints capture first-touch file states per run. Sessions persist a
replayable v2 timeline (tool calls, edits, approvals, outcomes), with v1
auto-migration.

## Providers and models

`server/providers.js` exposes one normalized interface (`listModels`,
`capabilities`, `stream`) across:

- **Command Code** — endpoint routing from `supported_endpoints`:
  `/messages` for Anthropic-only models, `/chat/completions` by default,
  `/responses` when opted in.
- **Anthropic native** — BYOK through `ANTHROPIC_API_KEY`.
- **Google native** — BYOK through `GEMINI_API_KEY` or `GOOGLE_API_KEY`.
- **Command Code CLI** — real `cmdc` models/status/subcommands and NDJSON runs.

The model catalog is cached for 60 seconds only after a full-success merge.
Partial source failures are disclosed per source; total refresh failure serves
marked-stale data rather than a silently shrunken picker.

Credentials come from environment variables or
`~/.commandcode/auth.json` at runtime. They are never written to sessions,
prompts, memory, exports, or logs by this app.

## Context and memory

- **Instructions** are discovered from `AGENTS.md`, `CLAUDE.md`, and
  `GEMINI.md` at the workspace root and per-directory down to the open file,
  plus `~/.commandcode/AGENTS.md`.
- **Context inspection** shows the exact sections and token estimates sent to
  the next run, including excluded secret/ignored files, truncation markers,
  retrieved memory IDs, history drops, and whether a rolling summary was used.
- **Project memory** lives in `<workspace>/.cmd-ui/memory.json`; **user
  memory** lives in `~/.commandcode/ui-memory.json`. Items have stable IDs,
  tags, timestamps, and provenance; secret-looking content is refused.
- The agent may **suggest** memory. Suggestions appear for review and are
  never saved silently. Approved items can be inspected, edited, or forgotten.
- History compaction folds a rolling summary into the system prompt and keeps
  a bounded tail; nothing is dropped without inspector accounting.

## Safety model

- Loopback-only server binding.
- Optional `CC_UI_TOKEN`: when set, **every** mutation requires it
  (`X-CC-Token`) at the router, as do sensitive reads (event stream, approvals,
  context inspection, export, memory, single-session fetch, Telegram audit).
  The SSE exception may use `?token=` because `EventSource` cannot set headers.
- CSRF origin guard on mutations, hardened response headers, sanitized error
  messages, and method discipline.
- Lexical **and** symlink-aware workspace confinement.
- Sensitive-file and `.gitignore` filtering for search, grep, and automatic
  context inclusion; withheld files remain visible in the inspector.
- Atomic staged applies with disk-content preconditions; checkpoints for
  revert.
- Fail-closed Telegram pairing and exactly-once desktop/Telegram approval races.
- Deny-by-default MCP registry; API-engine MCP execution is refused loudly
  until an in-process client is built and tested.
- Hardened Electron shell: `contextIsolation`, no renderer Node integration,
  sandboxed preload, navigation lockdown, sender-validated IPC.
- All configuration/state reads are size-capped; store writes are atomic.

Spawn failures (missing Git/shell/CLI, sandboxed shells) degrade to explicit
`unavailable`/error diagnostics — never silent wrong answers.

## Server API highlights

`GET /api/status · /api/models · /api/providers · /api/settings ·
/api/workspace · /api/files (+range/delete) · /api/git/* ·
/api/sessions (+timeline/summary/pin) · /api/stages (+apply/reject/apply-hunks)
· /api/checkpoints (+restore) · /api/memory (+search/suggestions) ·
/api/instructions · POST /api/context/inspect · /api/terminal/sessions
(+input/kill) · /api/diagnostics · /api/tests/run · /api/skills · /api/mcp ·
/api/approvals/list · /api/runs/list · /api/runs/workers ·
/api/data/export · /api/telegram/audit`

`POST /api/runs` accepts `{engine, mode, prompt, model, sessionId, snapshot,
preferResponses, maxTurns}` and streams typed events over `GET /api/events`
(SSE, with replay/dedupe and REST resync).

Key environment variables: `CC_UI_PORT`, `CC_UI_ROOT`, `CC_UI_MODEL`,
`CC_UI_TOKEN`, `CC_RISK_SCORING=1`, `CC_PREFER_RESPONSES=1`,
`COMMAND_CODE_API_KEY`/`CMD_API_KEY`, `ANTHROPIC_API_KEY`,
`GEMINI_API_KEY`/`GOOGLE_API_KEY`, `TELEGRAM_BOT_TOKEN`,
`TELEGRAM_ALLOW_YOLO=1`, `TELEGRAM_PAIR_TTL_MIN`, `CC_TELEGRAM_NOTIFY`.

## Privacy and local data

| Store | Contents | Location |
|---|---|---|
| Sessions | Messages, timelines, summaries | `<workspace>/.cmd-ui/sessions.json` |
| Project memory | Approved facts | `<workspace>/.cmd-ui/memory.json` |
| Memory suggestions | Agent-proposed facts awaiting review | `<workspace>/.cmd-ui/memory-suggestions.json` |
| Staged edits | Proposed before/after diffs | `<workspace>/.cmd-ui/stages.json` |
| Checkpoints | First-touch snapshots for revert | `<workspace>/.cmd-ui/checkpoints.json` |
| Telegram pairing | Paired chat IDs and session mapping | `<workspace>/.cmd-ui/telegram.json` |
| Telegram audit | Pairing/run/approval events (no message bodies) | `<workspace>/.cmd-ui/telegram-audit.jsonl` |
| User memory | Cross-workspace preferences | `~/.commandcode/ui-memory.json` |
| Browser state | Layout, last file, preferences, optional token | `localStorage` (`ccui.*`) |

Only selected provider calls leave the machine. With `CC_RISK_SCORING=1`,
approval summaries are sent to typesafe/jev for advisory scoring; scores never
decide approvals. Telegram polling is outbound-only.

Export with `GET /api/data/export`; wipe scoped app data with
`POST /api/data/wipe` (`WIPE` confirmation plus token when configured).
Deleting `<workspace>/.cmd-ui/` and `~/.commandcode/ui-memory.json` removes
local app state.

## Technology

| Layer | Technology |
|---|---|
| Desktop | Electron 33, electron-builder (NSIS + portable `.exe`, macOS DMG, Linux AppImage targets) |
| Renderer | React 19, TypeScript, Vite, CodeMirror 6, xterm.js, marked + DOMPurify |
| Server | Node.js 18+ CommonJS, **zero runtime dependencies**, `node:test` |
| Providers | Command Code Provider API, Anthropic Messages, OpenAI-compatible Chat/Responses, Google Gemini, Command Code CLI NDJSON |
| Integrations | Git worktrees, MCP registry, Telegram Bot API long polling |
| Tests | 20 suites · 339 specs · 338 passing · 1 skip |
| Coverage | 99.5% executed lines across `server.js`, `server/`, and `electron/` (Node V8 coverage; run `npm run coverage`) |

### Coverage note

The 99.5% figure is an executed-line measurement from the normal in-process
test chain (`npm test` with `NODE_V8_COVERAGE`), reproduced by
`node scripts/coverage.js`. Renderer and legacy-browser code are excluded
because they are not executed by the Node suites. `electron/preload.js`
accounts for most uncovered lines because the stubbed smoke test supplies its
own bridge.

## Repository map

| Path | Role |
|---|---|
| `server.js` | HTTP server, REST/SSE router, run orchestration, auth gate |
| `server/helpers.js` | Path safety, spawning, capped/atomic file helpers, LCS diff |
| `server/workspace.js` | Tree, file CRUD/range, search/grep, Git, worktrees |
| `server/cli.js` | Real Command Code CLI status/models/NDJSON/subcommands |
| `server/providers.js` | Provider adapters, routing, normalized usage/errors, risk scoring |
| `server/agent.js` | Agent pipeline, approval broker, mode policy, verification |
| `server/tools.js` | Tool schemas, validation, policy gates, executors |
| `server/staging.js` | Staged edits, atomic/per-hunk apply, checkpoints |
| `server/context.js` | Deterministic context builder + inspector |
| `server/memory.js` | Scoped memory, instructions, lexical retrieval |
| `server/terminal.js` | Piped-shell terminal sessions with buffered replay |
| `server/swarm.js` | Swarm workers, cancellation registry, review payload, Orchestrator |
| `server/sessions.js` | Versioned sessions, timelines, summaries, compaction |
| `server/telegram.js` | Telegram pairing, commands, approvals, audit log |
| `server/mcp.js` | Deny-by-default MCP registry and permission gate |
| `server/usage.js` | Cockpit Phase A normalized usage ledger (leaf-only sums, explicit provenance, no invented pricing) |
| `server/tasks.js` | Cockpit Phase A task/run contracts, DAG validation, ready/blocked sets, event correlation |
| `server/capabilities.js` | Cockpit Phase A honest capability registry (engine/tier/destination) + CLI drift guard — surfaced via `/api/capabilities` and the command strip |
| `server/task-store.js` | Cockpit Phase B durable v1 task/run store (capped reads, atomic/coalesced writes, orphan recovery) + Phase C per-worker/stage children, isolation disclosure and review snapshot on runs |
| `server/scheduler.js` | Cockpit Phase B serial-first scheduler core (dependency gates, idempotent attempts, cascade cancel, retry) + serial supervised API dispatch |
| `server/context-snapshot.js` | Cockpit Phase D immutable, redacted context snapshots (section provenance, memory ids/scores, history range; secrets and absolute paths stripped) + usage ledger aggregation |
| `server/working-memory.js` | Cockpit Phase E bounded per-run working set: invalidation, minimized handoff packages, lexical retrieval with explainable scores + measured latency, restart hydration |
| `server/memory-v2.js` | Cockpit Phase F typed, evidence-backed persistent memory: v1 migration with backup/rollback, candidate review, supersession, feedback, export/wipe |
| `server/memory-index.js` | Cockpit Phase F measured retrieval: BM25-style lexical scoring with explainable reasons + abstention, optional inverted index, benchmark comparing both paths |
| `server/workflows.js` | Cockpit Phase G typed workflow registry (validated inputs, capability honesty) powering the Cockpit palette |
| `server/audit.js` | Cockpit Phase G bounded, secret-scrubbed audit log of cockpit actions/outcomes (export/wipe) |
| `renderer/` | Product React workbench (`renderer/` → `dist/`) |
| `public/` | Safety-complete no-build fallback shell |
| `electron/` | Desktop shell: tray, dialogs, hotkeys, single-instance, teardown |
| `docs/` | Static GitHub Pages documentation |
| `test/` | 20 Node test suites and fixture generator |
| `scripts/ensure-build.js` | Build-if-stale gate for launchers and npm scripts |
| `scripts/make-icons.js` | Regenerates PNG/ICO icons from `assets/cmdc.svg` |
| `scripts/coverage.js` | Reproduces the application line-coverage badge figure |

## Development

```bash
npm ci
npm run check    # syntax-check every authored JS file + tsc --noEmit
npm test         # full suite (20 suites, sequential in-process files)
npm run build    # TypeScript + Vite production bundle
npm run coverage # V8 line coverage for server.js/server/electron
```

See [CONTRIBUTING.md](CONTRIBUTING.md) for contribution and testing guidance
and [SECURITY.md](SECURITY.md) for the security model and reporting process.

## Credits and acknowledgements

Command Code Desktop is an independent open-source UI for
[Command Code](https://commandcode.ai). It is not a fork of a proprietary
Claude, Gemini, or other vendor desktop product; it builds its own interface
around documented APIs and the Command Code CLI.

Built with [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)
and [Command Code](https://commandcode.ai). Model providers remain responsible
for the models and APIs they operate; users must comply with each provider's
terms and configure only credentials they are authorized to use.

## License

MIT — see [LICENSE](LICENSE).
