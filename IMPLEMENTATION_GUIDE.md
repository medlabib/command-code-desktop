# Command Code UI — Assessment and Implementation Guide

**Purpose:** Give the next implementer an accurate status assessment and an ordered path from the current prototype to a dependable coding-agent desktop workspace.

**Evidence note:** This assessment is based on source inspection of `public/`, `server.js`, `server/`, `electron/`, `package.json`, `README.md`, and `HANDOFF.md`. The test results below are attributed to the handoff; they were not rerun while writing this guide. Treat Electron, CLI, Telegram, and Git end-to-end status as pending until tested in a normal shell.

## Executive assessment

There is substantial product and backend groundwork here. This is not a blank project and should not be discarded or rewritten wholesale. It already has a local Node server, workspace browsing and file operations, an API-based agent loop, nine API-engine tools, approval requests, streaming events, sessions, a CLI engine, model discovery, Git helpers, Swarm/Orchestrator paths, Telegram integration, and an Electron shell.

However, the current app is best described as a **functional prototype with an ambitious feature surface**, not a finished Zed/Antigravity/Claude-style coding workspace. The most important gap is not another agent mode: it is the quality and reliability of the core loop—workspace context, conversation, reviewable edits, test feedback, and session restoration—presented in a focused UI.

The handoff calls v1.1.0 “feature-complete,” but its own test table leaves Electron, CLI runs, Telegram E2E, and several Git/worktree flows unverified. Read “feature-complete” as a breadth-of-features claim, not a production-readiness claim.

## What is already built

| Area | Current implementation | Assessment / next action |
|---|---|---|
| Desktop and web entry points | Node HTTP server; Electron main/preload; folder picker and desktop bridge are described in the handoff. | Keep both modes. Verify Electron launch and packaging on a normal Windows shell before calling desktop delivery complete. |
| Workspace | Tree, text-file reads/writes, path search, grep, workspace-root switching, Git status/diff/branches/worktrees. | Useful foundation. Add tests for path boundaries and symlinks; search is a bounded recursive scan, not a project index. |
| API agent | Provider API streaming loop; read-only Plan policy; Agent approvals for writes and shell; automatic YOLO policy. | Retain the app-owned loop as the safe primary engine. Make permissions explicit in the UI and test every decision path. |
| Tool set | `read_file`, `list_files`, `search_files`, `grep`, `edit_file`, `write_file`, `bash`, `git_status`, `git_diff`. | Core is present, but there is no diagnostics/test-runner tool contract, memory tool, or language-server integration. |
| Provider | Model list and streaming `/chat/completions`; model records include endpoint metadata. | `chatStream()` is hardcoded to `/chat/completions`; add endpoint/capability routing before claiming broad Claude/Gemini compatibility. |
| CLI engine | Headless Command Code NDJSON integration and model/status/subcommand support. | Handoff reports real runs were blocked by sandbox `EPERM`; run E2E in a normal shell. The handoff says headless edits require `--yolo`, so do not present this as equivalent to the gated API engine. |
| Sessions | Per-workspace JSON persistence and history-only/worktree fork support. | Current UI restores user/assistant messages. The server stores the final assistant text, not a durable replay of the full tool/event timeline. Add versioning and migration before changing the schema. |
| Git / orchestration | Git helpers, Swarm workers, Orchestrator stages, and worktree flows exist in source. | Keep, but prioritize real-shell tests and conflict/review UX after the single-agent workflow is dependable. |
| Telegram | Pairing and remote run/approval bridge exist in source. | Handoff reports status-path checks but no real bot E2E. Keep remote access optional and test pairing, approval races, and auditability. |
| UI / editor | Static three-column layout; project tree and sessions at left, editor at center, agent plus Git and Telegram at right. Editor is a textarea with regex highlighting. | This is the most visible product gap. Replace the layout and editor incrementally; do not add more panels to the existing crowded right column. |
| Chat | SSE updates render streamed text with `textContent`; tool and edit cards exist. | Plain text is safe but limited. Add sanitized Markdown/code rendering, grouped tool activity, context display, and complete session restoration. |
| Memory / instructions | No project/user memory layer or instruction-file loading was found in the inspected app code. | Design this explicitly; do not conflate saved chat transcripts with durable project memory. |
| Terminal | `/api/terminal/run` starts a command and returns buffered output. | This is a one-shot command runner, not a persistent interactive terminal. Add a PTY only when ready to own its Electron/Windows packaging and lifecycle. |
| Tests | No test script or test suite appears in `package.json`. | Add `node:test` first; tests are a prerequisite for changing security, persistence, and the run protocol safely. |
| Local API security | Server is intended to bind to loopback, but the handoff notes there is no local API authentication. | Treat this as a release blocker for desktop use. Protect mutating endpoints and review Electron origin/preload boundaries. |

### UI observations from source

- `public/styles.css` fixes the sidebar at 248px and agent panel at 412px. At the narrow breakpoint the sidebar is hidden rather than providing an alternate navigation layout.
- `public/index.html` places the mode selector, engine toggle, model picker, and status into the title bar, while Git and Telegram occupy sections beneath the agent composer.
- `public/app.js` appends streamed text as plain text and reconstructs saved sessions from only user/assistant messages.
- These choices make a useful demo shell, but they leave little room for a readable agent conversation and do not create the focused, adjustable workbench users expect.

## Product and architecture decisions

1. **Do not fork a proprietary Claude or Gemini desktop product.** Build Command Code’s own UI and use model APIs/adapters. Reuse interaction patterns, not proprietary source, branding, or assets.
2. **Keep the Node server and working integration seams.** Preserve `createServer()`, the programmatic API, the approval broker, and the SSE event flow while the renderer evolves.
3. **Use the API engine as the safe default.** Keep CLI as an explicit engine with its permission/capability differences shown. Never silently switch a user into unattended execution.
4. **Replace the renderer in a controlled migration.** Recommended direction: React + TypeScript + Vite for maintainable UI composition and CodeMirror 6 for editing. This adds frontend dependencies but leaves the CommonJS backend intact. If zero dependencies is a hard product requirement, modularize the vanilla renderer instead; do not mix both approaches indefinitely.
5. **Treat an edit as a reviewable change.** The target flow is propose diff → user reviews/approves → apply → run checks → summarize. Preserve before/after data and provide a recoverable checkpoint.
6. **Make context visible.** Show which instructions, files, selections, Git data, summaries, and memory are included in a model request. Apply ignore rules and avoid sending unrelated or secret-bearing files.

## Memory and project context requirements

Implement memory as a user-controlled feature with distinct scopes:

- **Instructions:** discover supported project instruction files (start with `AGENTS.md`; optionally support `CLAUDE.md` and `GEMINI.md`). Load relevant instructions for the workspace and files involved, and show their source in a context inspector.
- **Session summary:** summarize older conversation turns to control context size. This is derived session state, not long-term memory.
- **Project memory:** approved repo-specific facts such as architecture decisions, commands, and conventions.
- **User memory:** preferences that apply across projects, stored separately from workspace data.

For the first implementation, use transparent, editable local storage and lexical retrieval; add embeddings only if real usage demonstrates a need. Give every item a stable ID, scope, text, tags, timestamps, and provenance. Provide UI to inspect, add, edit, and forget items. The agent may propose a memory, but must not silently retain arbitrary conversation content. Never store credentials or secrets in memory.

Suggested initial modules: `server/context.js` for instruction/context assembly and budgeting; `server/memory.js` for persistence, search, and CRUD; corresponding APIs and a Memory/Context view in the renderer. Keep project memory separate from user preferences and existing session storage. Version the data format and preserve old `sessions.json` data during migration.

## Recommended implementation order

### Phase 0 — Baseline, tests, and security

- Add `npm test` using `node:test`.
- Cover `safeResolve`, diff generation, session persistence/migration, provider stream parsing, tool validation, approval accept/reject/cancel, and duplicate approval resolution.
- Add a temporary fixture repository for integration tests.
- Protect local mutating API routes with an appropriate per-instance capability/CSRF strategy; retain loopback-only binding. Review Electron `contextIsolation`, `nodeIntegration`, navigation, and preload exposure.
- Test canonical path handling, including symlinks, and ensure untrusted model output cannot escape the workspace through filesystem tools.

**Exit gate:** baseline tests pass; safe/default permission behavior and storage migration are documented.

### Phase 1 — Make the workbench usable

- Build an activity rail and one-at-a-time sidebar views for Explorer, Search, Source Control, Sessions, Skills/MCP, and Settings.
- Make side panels resizable/collapsible and persist layout per user/workspace.
- Keep the editor and agent as primary work surfaces; move Telegram to Settings/status and put terminal/problems/test output in a bottom panel.
- Replace the textarea with CodeMirror 6; add dirty-state handling, keyboard navigation, and language-aware highlighting.
- Add safe Markdown/code rendering, collapsible tool results, visible run state, and useful empty/error states.

**Exit gate:** at a normal desktop window size, the user can read the conversation, inspect/edit a file, review a diff, and access terminal/output without hidden or overlapping primary controls.

### Phase 2 — Context and memory

- Discover instruction files and assemble bounded context from the current task, open selection, relevant files, Git state, and session summary.
- Implement project/user memory with explicit review, edit, delete, provenance, and lexical retrieval.
- Add a context inspector that displays what will be sent and why; redact or exclude secrets and ignored paths.

**Exit gate:** memory and instructions are visible, scoped, editable, and retrievable; users can verify and remove context.

### Phase 3 — Reliable agent and provider runtime

- Define normalized provider adapters for model listing, capabilities, streamed text/tool calls, usage, errors, and cancellation.
- Route models by endpoint metadata; add Anthropic/Gemini adapters only with verified request/stream/tool-call behavior and clear credential handling.
- Persist a versioned run event timeline so sessions restore tool calls, approvals, edits, and outcomes—not just final text.
- Add a staged patch review flow, atomic writes, checkpoints, reliable cancellation, retry/resume, and a final verification summary.
- Add tools for test/diagnostics and explicit Git actions. Keep shell approval visible and command-specific.

**Exit gate:** a user can ask for a change, inspect and reject or approve it, run relevant checks, cancel a run, and reopen the session with its meaningful history intact.

### Phase 4 — Integrations and advanced modes

- Verify the real CLI engine, Electron, Telegram, and Git/worktree paths in a normal shell.
- Improve Swarm/Orchestrator status, worker cancellation, review, and merge-conflict handling.
- Add optional MCP and Skills support with per-tool permissions and server/tool provenance.
- Add a persistent PTY terminal only after its lifecycle, Windows native packaging, process cleanup, and approval boundaries are tested.

**Exit gate:** advanced integrations are optional, observable, cancellable, and cannot bypass the core permission policy.

### Phase 5 — Release readiness

- Run Windows Electron launch/package tests from a clean install; verify folder picking, notifications, tray behavior, and update/close paths.
- Run an end-to-end fixture project workflow from open-folder through edit, review, test, restart, and session restore.
- Review keyboard accessibility, error reporting, data export/deletion, secret handling, and privacy disclosures.
- Update README/DESKTOP docs from tested behavior, not intended behavior; generate required platform icons.

**Exit gate:** clean install and packaged app both pass the documented end-to-end workflow, with known limitations explicitly recorded.

## Working rules for the next implementer

- Start by running the existing syntax check, then add focused tests before broad refactors. `npm run check` is not a substitute for behavioral tests.
- Preserve the current REST/SSE contract or add a versioned compatibility layer; current event consumers ignore unknown events, but new event shapes still need tests.
- Do not implement more modes before the single-agent edit/review/test loop is trustworthy.
- Never make YOLO, CLI `--yolo`, shell execution, or MCP tools the invisible default. Approval policy must be enforced server-side, not only by renderer buttons.
- Keep API keys and bot tokens out of responses, logs, prompts, project files, and exported session data.
- If a sandbox blocks child-process spawning with `EPERM`, do not claim CLI/Git/Electron paths passed. Record the limitation and leave a normal-shell verification step.
- Do not delete existing `.cmd-ui` session state during migrations. Back up or migrate it and test reopening old sessions.
- Avoid unrelated cleanup while rebuilding the renderer; keep changes small enough to review and bisect.

## Overall definition of done

A new user can open a workspace, understand the active model and permission mode, ask the agent to make a change, see the relevant context and proposed diff, approve or reject the change, run a test, inspect the result, and later restore the conversation. Memory is visible and controllable. The app remains responsive, survives cancellation/restart, protects workspace boundaries and credentials, and the packaged desktop build is verified on the target OS.
