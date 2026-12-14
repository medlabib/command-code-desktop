# Changelog

All notable changes to **Command Code Desktop** are documented here.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and the project aims to follow [Semantic Versioning](https://semver.org/)
(pre-1.0: `0.x.y` — minor bumps may break APIs).

Releases are published as GitHub Releases with a Windows NSIS installer
(`.exe`) and portable executable; see `.github/workflows/release.yml`.

## [0.0.1-alpha] — unreleased (in progress)

First public alpha. Command Code Desktop is an editor-first coding-agent
workspace (Electron desktop app + local Node server) for
[Command Code](https://commandcode.ai), built with
[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness).

### Added

- React + TypeScript + Vite workbench: activity rail, resizable panels,
  CodeMirror 6 editor with tabs/dirty state/save, diff-review tab with
  per-hunk apply, bottom panel (terminal, problems, tests, output).
- Agent modes: **plan** (read-only), **agent** (staged edits + approvals),
  **accept** (auto-accept all, disclosed), **yolo** (labelled high-risk),
  **swarm** (parallel worktree workers, manual merge review),
  **orchestrator** (sequential Agent-mode stages).
- Two engines: app-owned **API** agent loop (safe gated default) and the
  real **CLI** engine via headless `cmdc` NDJSON (explicitly labelled —
  headless writes require `--yolo`).
- Provider adapters with endpoint routing (`/messages`,
  `/chat/completions`, `/responses`), Anthropic-native and Google-native
  BYOK adapters, normalized usage/errors, opt-in advisory risk scoring.
- Context builder + inspector: instructions discovery, git state,
  open-file/selection, memory, rolling session summary; secret/gitignore
  exclusion always disclosed.
- Inspectable project/user **memory** with human-approved suggestions,
  secret refusal, lexical retrieval.
- Staged edits with checkpoints and byte-exact revert; sessions v2 with
  replayable timelines (v1 auto-migration).
- MCP registry (deny-by-default, provenance) — execution via the CLI
  engine; the API engine refuses `mcp:` tools loudly.
- Telegram remote control: fail-closed pairing, `/run /plan /yolo /mode
  /new /stop /status /sessions /unpair`, inline approvals, audit log.
- Interactive terminal sessions (piped-shell REPL, buffered replay).
- Local API security: loopback-only, `CC_UI_TOKEN` gate on every mutation
  and sensitive reads, CSRF origin guard, hardened Electron shell
  (context isolation, navigation lockdown, sender-validated IPC).
- No-build legacy fallback shell mirroring the safety model.

### Known limitations (alpha)

- Electron binary launch/package smoke, real CLI/git/worktree flows and
  Telegram bot E2E require verification on a normal (non-sandbox) shell —
  see the checklist in `STATUS.md`.
- Swarm merges are manual by design.
- Terminal is a piped-shell REPL, not a PTY.
- Memory retrieval is lexical (embeddings deferred pending measurement).

[0.0.1-alpha]: https://github.com/command-code/command-code-desktop/releases/tag/v0.0.1-alpha
