# HANDOFF — Command Code UI (desktop app + Telegram remote)

> **Dated snapshot (2026-12-12).** This document is preserved as the
> handoff written at v2.0.0. The living record is **[STATUS.md](STATUS.md)**
> (rounds 2–243). Read this file for the §3 verified CLI/provider facts and
> §4 environment gotchas (still accurate); ignore §1/§2 framing where it
> conflicts with STATUS.md (e.g. `providers.js` not `provider.js`, 16 tools
> not 9, React renderer in `renderer/`→`dist/`, preload bridge has no
> `toggleTelegram`).

**Status (updated 2026-12-12 ~17:45): v2.0.0 workbench rebuild complete.** The
Direction brief was implemented: React+TS+Vite renderer (CodeMirror 6, activity
rail, resizable persisted layout, bottom panel, Telegram in Settings), staged-diff
review with per-hunk apply, replayable session timeline (v2 storage, v1 migrates),
context builder + inspector, scoped memory, provider adapters with endpoint
routing, interactive terminal sessions, swarm per-worker cancel, spawn hardening
(tri-state git probe), and tests. Live-verified: staged edit left disk untouched
until applied (`hello.txt`: "hello from command code ui" → stage-proposed →
approval resolved as `stage` → applied via `/api/stages/:id/apply` →
"staged review works."), memory/context APIs, v2 session persistence round-trip,
new UI serving from `dist/`. Still sandbox-limited (verify on a normal shell):
Electron binary launch, real git/CLI spawns, Telegram E2E.

**For:** the next (more powerful) model continuing this project.
**Workspace:** `C:\Users\ASUS\Desktop\command code` (Windows, Node v24.11.0, npm 11.6.1)
**Status as of 2026-12-12 ~16:54 (Africa/Tunis):** feature-complete v1.1.0, live-tested web/API paths; Electron binary + Telegram E2E pending user-side steps (details §6).

---

## 1. What this is

A Zed-inspired UI for **Command Code** (the `command-code` npm coding-agent CLI, v0.44.0 installed globally, user `medlabib` authenticated). Zero-runtime-dependency Node server + vanilla frontend, wrapped in an Electron desktop shell, with Telegram remote control. Two agent engines, five modes:

- **API engine** — Provider API (`https://api.commandcode.ai/provider/v1/chat/completions`, streaming) agent loop executed server-side: 9 tools, approval gating, live diff events.
- **CLI engine** — real `cmdc -p --output-format json` NDJSON streaming via the package entrypoint run with `node` directly (see §3).
- **Modes:** `plan` (read-only) · `agent` (approve-to-edit) · `yolo` (auto) · `swarm` (parallel workers, git worktrees) · `orchestrator` (staged pipeline).

Run it: `npm start` → http://127.0.0.1:5173 · `npm run desktop` → Electron · `start.bat` / `start-desktop.bat` launchers exist.

## 2. Architecture & file map

```
server.js                  createServer({root,port,host,onEvent}) factory + standalone entry (`require.main`)
                           REST + SSE bus (`broadcast/onEvent` hooks), run orchestration, approvals repr.
                           Exports {createServer, onEvent, broadcast, setTelegramBridge, APP_DIR, DEFAULT_MODEL}
server/
  helpers.js               JSON/body/path-safety, run()/spawnLines() (spawn-error hardened), LCS line diff
  workspace.js             tree walk, file CRUD, search/grep, git status/diff/branches/worktrees
  cli.js                   real CLI: status --json, --list-models, runPrint (NDJSON→normalized SSE), subcommands
  provider.js              Provider API client (streaming chatStream + /models), auth: env or ~/.commandcode/auth.json
  agent.js                 API agent loop, MODE_POLICY, approval broker (pendingApprovals) + approvalHooks (Telegram)
  tools.js                 9 tool defs+executors; writes emit `edit` events w/ hunks; traversal pre-flight guard
  swarm.js                 Swarm (planner→parallel worktree workers→lead summary) + Orchestrator (stages→reviewer)
  sessions.js              UI sessions persisted `<root>/.cmd-ui/sessions.json`; fork (history ± git worktree)
  telegram.js              Bot bridge: long-poll getUpdates, fail-closed pairing, /run /plan /stop …, inline approval buttons
electron/
  main.js                  in-process server host, BrowserWindow, tray, native folder picker, hotkeys, single-instance
  preload.js               contextBridge → window.ccDesktop {pickFolder, notify, toggleTelegram, onToast, onHotkey}
public/                    index.html · styles.css · app.js (vanilla; editor = transparent textarea + regex highlighter)
assets/icon.svg            brand mark (icons .ico/.png for packaging TODO, §6)
DESKTOP.md                 desktop + Telegram setup guide (user-facing)
README.md                  feature/API docs
telegram.example.env       env template
package.json               scripts: start | desktop | dist | dist:dir | check; electron-builder config
```

**Key seams for extension:**
- `createServer().api` = programmatic surface: `startRun, cancelRun, listRuns, resolveApproval, getRoot, setRoot, getStatus, telegramState/Ctl, sessions`.
- `main.onEvent(fn)` (server.js) — every SSE message also goes to hooks. Telegram bridge subscribes here.
- `agent.onApprovalRequest(fn)` — external approvers; returning `true/false` decides, `undefined` falls through to desktop UI. Telegram uses this.
- Runs are tagged `source: 'web'|'telegram'`; events flow: agent/cli → `emit(runId)` → `broadcast('agent-event', …)` → SSE + hooks.
- Workspace `ROOT` is mutable at runtime (`POST /api/workspace` / `api.setRoot`); router closure reads current value. Sessions load per-root.

## 3. Verified facts about Command Code (don't re-probe blindly)

- Installed: `command-code@0.44.0` global; Windows binary `cmdc` (`cmd` is the shell!); entrypoint `…\npm\node_modules\command-code\dist\index.mjs`. **Run via `node dist/index.mjs` directly** — the `.ps1` shim mangles quoted prompts (`too many arguments`).
- `command-code status --json` → `{authenticated:true, user:"medlabib", provider:"command-code", model:"deepseek/deepseek-v4.1-flash", version}`.
- `--list-models` → 40 models (ids like `deepseek/deepseek-v4-flash`, `claude-sonnet-5`, `moonshotai/Kimi-K2.7-Code`).
- Headless: `cmdc -p "<q>" --output-format json` → NDJSON `{"type":"event","event":{…AgentEvent}}` frames + final `{"type":"result", subtype, usage, durationMs, finalText, sessionId?, stopReason?}` (last two optional — handle absence). Exit codes: 0 ok, 1 err, 3 auth, 4 perm, 5 rate, 6 conn, 7 server, 8 max-turns, 9 no-response, 10 credits, 130 interrupted. **Headless blocks edits/shell unless `--yolo`** (`--permission-mode yolo` alone does NOT lift it; docs: permissions page of headless mode).
- Permission modes: `default|plan|accept-edits|yolo|dont-ask` (+ aliases `auto-accept`, `bypass`, legacy `standard`). CLI flags: `--plan`, `--accept-edits`, `--yolo`, `--dangerously-skip-permissions`, `--max-turns`, `-m/--model`, `--effort`, `-r/--resume`, `-c/--continue`, `--fork-session`, `-w/--worktree`, `--add-dir`, `--safe-mode`, `--skip-onboarding`, `--output-format json|text`, subcommands `info|status|whoami|taste|mcp|skills|plugins|mods|config|providers|login|logout|update|feedback|help`.
- Provider API base `https://api.commandcode.ai/provider/v1`: `POST /chat/completions` (OpenAI, streaming SSE), `POST /responses`, `POST /messages` (Anthropic — Claude models + GLM-5.3 Flash/Kimi K3/DeepSeek V4.1 Flash only), `GET /models` (carries `supported_endpoints`), `POST /systemone` (typesafe/jev decision model — **not yet used by this app**, §7). Auth: `Authorization: Bearer` from `COMMAND_CODE_API_KEY`|`CMD_API_KEY` env else `~/.commandcode/auth.json` (`apiKey` field). Docs: https://commandcode.ai/docs/provider and /docs/headless.
- On this machine `provider.listModels()` (API) returned **116** models; CLI list 40; UI merges both with `sources:['cli']|['api']`.
- Default model everywhere: `deepseek/deepseek-v4-flash` (env `CC_UI_MODEL` override).

## 4. Environment gotchas (IMPORTANT — cost hours)

1. **The DSH harness shell in which the previous model ran blocks child-process spawning** (`spawn EPERM` from inside any Node process launched there, including the background server job). Consequence: CLI/git/shell subprocess paths could NOT be executed end-to-end in-session; they degrade gracefully (clear diagnostic) but are only truly verified on a normal shell. Pure-HTTPS paths (Provider API agent loop) and in-process fs work fine there. → **If you inherit the same sandbox, don't burn time re-testing spawns; verify by code inspection + API paths, and note it.**
2. **Harness file policy = workspace-write** at `C:\Users\ASUS\Desktop\command code`. Writes outside it (e.g. `C:\Users\ASUS\Desktop\hello.txt` during early tests) silently fail/EPERM. Keep test artifacts in-workspace (`hello.txt` at repo root is a leftover test file — safe to delete or keep as fixture).
3. **npm install in-sandbox fails at Electron postinstall** (spawns). Workaround used: `npm install --ignore-scripts --cache .\.npm-cache` landed 417 packages but **no `electron.exe`** (`node_modules/electron/dist` empty, `path.txt` missing). User must run plain `npm install` once on a normal shell to fetch the binary. `.npm-cache/` dir in repo root is leftover — safe to delete / gitignore.
4. **PowerShell `Invoke-WebRequest` + SSE**: `$sr.ReadLine()` loop works (used for all SSE tests). Long-running background jobs: `pwsh` tool with `run_in_background` + `job_output(wait:true, timeout_ms)`.
5. Encoding: PowerShell output shows mojibake for `→`/emoji in responses — cosmetic only.
6. **Server truncation incident (fixed):** during the Electron refactor `server.js` briefly had a duplicated dead tail (old `route`/`server.listen(PORT…)` after `module.exports`) that crashed the entrypoint and then lost `serveStatic`. Current file = 350+28 lines ending with exports; `npm run check` passes. Lesson: after big refactors, grep for duplicate top-level defs before running.

## 5. What was actually tested (evidence)

| Path | Result |
|---|---|
| `node --check` all files (`npm run check` + others) | ✅ pass |
| `GET /api/health, /api/status (telegram field), /api/files?path=hello.txt, /api/runs/list, /api/telegram/status` | ✅ |
| Static `/`, `/app.js`, `/styles.css` (200, has `#telegramPanel/#tgBadge/#deskBadge`, `loadTelegram`, `ccDesktop`) | ✅ |
| API agent run, mode=yolo: created `hello.txt` (`hello from command code ui`, 26B), live `edit` event `+1 −1`, 5056 tok / 4 turns | ✅ real |
| API agent run, mode=plan: `read_file` returned numbered text; model quoted file exactly; no edits | ✅ real |
| Sessions create/append/fork (history copy, `parentId` set); fork with worktree **untested E2E** (needs git repo + spawn) | ⚠️ partial |
| CLI engine run (should NDJSON-stream) | ⚠️ sandbox EPERM → graceful `run-error` verified; real run **pending normal shell** |
| Git status (this workspace is NOT a repo → `{repo:false}`; `Desktop` parent IS a repo but was outside writable scope of tests) | ⚠️ |
| Electron launch | ❌ binary not downloaded in-sandbox (§4.3) |
| Telegram: status endpoint (no token → disabled stub) | ✅; real bot pairing/E2E **untested** (no token provided by user) |

Current live server (if still up): `node server.js "C:\Users\ASUS\Desktop\command code" 5173` → http://127.0.0.1:5173, job `pwsh-d9e8ac5227444597` was killed and replaced; last verified running at handoff time.

## 6. Pending / next steps (priority order)

1. **User-side (one normal-shell pass):** `npm install` (fetches Electron binary) → `npm run desktop` smoke test; create BotFather bot → set `TELEGRAM_BOT_TOKEN` → pair → `/run` hello-world → approve an edit from Telegram. **You cannot do these from the sandbox** — ask the user or document clearly.
2. **Icons:** generate `assets/icon.ico` + `assets/icon.png` (512²) from `assets/icon.svg` (e.g. convert via `npm i -D png-to-ico` on a normal shell, or ImageMagick) — electron-builder `win.icon` already points at `assets/icon.ico`; tray uses `icon.png`.
3. **Real-shell E2E:** CLI-engine run (`engine:'cli'`), swarm on a git repo, orchestrator, session fork with worktree, terminal panel. Fix whatever surfaces (likely cli.js event-shape edge cases — handler already tolerates unknown `event.type`).
4. **Electron polish:** verify close-to-tray + tray menu; packaged build via `npm run dist` (NSIS); consider `autoHideMenuBar` already set; test `ccDesktop.pickFolder` round-trip.
5. **Telegram hardening:** add `/newcode` chat command? No — codes must come from desktop (security). Consider: rate-limit pairing attempts, audit-log paired chat actions to `.cmd-ui/telegram.log`, allow recipe per-chat model override.

## 7. Improvement ideas (user asked for "full capabilities" — these are the gaps)

- **Provider API `/responses` + `/messages` endpoints** unused; wire model→endpoint routing via `supported_endpoints` from `/models` (Claude models currently go through `/chat/completions` — docs say Claude answers on `/messages` only; verify by calling `claude-sonnet-5` through chat completions; if it 400s, implement `/messages` adapter: Anthropic shape differs — `system` top-level, `max_tokens` required, tool_result blocks).
- **`/systemone` (typesafe/jev)** — decision model returning probabilities (noul/choice/score, ≤100 questions/call). Untapped: could power auto-approval risk scoring ("should this edit be auto-approved?"), swarm task routing, or mode suggestion. Endpoint: `POST /provider/v1/systemone {model:'typesafe/jev', state, questions}`.
- **CLI slash surface from UI:** `/goal`, `/loop`, `/compact`, `/context`, `/usage`, `/taste`, `/memory`, `/review`, `/pr-comments`, `/init`, `/rewind` (checkpoints), `/share` — only some reachable via headless `-p`; interactive TTY features need the desktop app + a pty (node-pty) or ACP (`/docs/acp`) if pursued.
- **Streaming UX:** token-level rendering is plain text; add markdown/code-fence rendering in thread; collapsible tool outputs (Ctrl+O equivalent); turn-level usage chips.
- **Editor:** real language-aware highlighting (currently regex token highlighter in app.js `highlight()`), bracket matching, minimap/`Ctrl+G` external editor, multi-file diff tabs, "Accept/Revert" per-hunk (currently whole-file pendingEdits).
- **Git panel:** branch switch/create, PR comments (`/pr-comments`), conflict UI for swarm worktree merges (currently merge instructions are text-only in the swarm summary).
- **Sessions:** rename UI exists server-side (`POST …/rename`) but no in-UI rename control; no pinning UI; no search across sessions.
- **Swarm concurrency** is env/option-tunable only (`body.concurrency`); add UI stepper + per-worker cancel.
- **Security review pass:** server binds `127.0.0.1` only — good; but no auth on local API (any local process can POST /api/runs with yolo). If exposing beyond localhost is ever wanted, add token auth first. Telegram `decideApproval` resolves broker + hook promise — audit double-resolve paths.
- **Tests:** no test suite. Suggested: node:test unit tests for `diffLines`, `safeResolve`, telegram pairing logic (mock https), agent approval broker. Add `npm test`.

## 8. Conventions in this codebase

- Zero runtime dependencies (deliberate — Electron devDeps only). CommonJS, `'use strict'`, Node ≥18.
- All file ops confined via `safeResolve(root, rel)` (throws on escape); write-tools double-guard before I/O.
- Event vocabulary (SSE `agent-event`): `run-start|token|tool-start|tool-end|turn-start|turn-end|edit|approval-request|approval-resolved|run-done|run-error|run-aborted|cli-event|cli-text|cli-result|swarm-*|orch-*`. Keep additions backward-compatible (unknown types ignored by UI switch).
- Errors returned to model as strings; errors to user via `run-error` + toast. Never leak API keys/tokens in responses (status endpoint returns booleans only).
- Persistence: sessions `<root>/.cmd-ui/sessions.json` (last 60), telegram `<root>/.cmd-ui/telegram.json` (paired chats only).

## 9. Quick-start state check for the successor

```powershell
cd "C:\Users\ASUS\Desktop\command code"
npm run check                       # syntax gate
node server.js . 5173               # web UI (or: npm run desktop after npm install)
# smoke: GET /api/health · /api/telegram/status · create session · POST /api/runs {engine:'api',mode:'plan',prompt:'read hello.txt back'}
```
