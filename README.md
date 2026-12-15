# Command Code Desktop

A native, **pure-Rust** agentic IDE: read, plan, edit and test a project with an AI agent inside a desktop workspace. This is a from-scratch rewrite of the original Command Code Desktop (JavaScript/Electron), now evolved into an **Antigravity-class agentic IDE** with themes, an Agents manager, reviewable Artifacts, subagents, checkpoints, a command palette, @-mentions and hunk-selective approvals. **No HTML, CSS, JavaScript or WebView is used by the product** — UI, agent loop, providers, tools and storage are all Rust.

## Inspiration & credits

- **Google Antigravity** — feature reference for the agentic-IDE surface: Agent Manager, Artifacts (plans / walkthroughs reviewed outside the chat), custom subagents, command palette & search, `/`-commands, `@`-mentions, reviewable changes, checkpoints, themes. Docs consulted: [Antigravity IDE](https://antigravity.google/product/antigravity-ide/), [Artifacts](https://antigravity.google/docs/artifacts/), [Artifact review](https://antigravity.google/docs/artifact-review/), [Custom subagents](https://antigravity.google/docs/subagents/), [Search and command palette](https://antigravity.google/docs/search/), [Review changes](https://antigravity.google/docs/review-changes/).
- **Command Code Desktop** (this repository's original JS/Electron app, in git history) — the behavior source that was ported.
- **rust-anything** — porting methodology: *record original behavior → port → replay and gate*. Golden cases recorded against the original modules live in `crates/cmdc-core/tests/fixtures/recorded.json` and are replayed by `crates/cmdc-core/tests/recorded.rs`.
- **egui / eframe** — immediate-mode, pure-Rust GUI framework (`eframe 0.38`), with custom themes and a lightweight syntax highlighter.
- **rfd** — native file/folder dialogs. **reqwest** (native-tls) — HTTP + SSE streaming and the `fetch_url` tool. **serde / serde_json / regex / image** — serialization, secrets detection, icon decoding.

## Architecture

Cargo workspace, three crates:

| Crate | Role |
| --- | --- |
| `crates/cmdc-core` | Pure logic + JSON stores: sessions (fork, compaction), memory v2 (migration/backup/rollback, review candidates, supersession, feedback), BM25 retrieval, tasks/runs/scheduler, usage ledger & budget, context builder (+attachments & redacted snapshots), staged-edit diff/apply (+per-hunk), **checkpoints** (restore applied edits), **artifacts** (plans/walkthroughs), **subagent definitions** (`.agents/agents/*.md`), workspace/file/git helpers, audit, working memory, workflows, capability registry, secret detection/scrubbing. |
| `crates/cmdc-agent` | Provider adapters (Command Code Provider API via OpenAI-compatible SSE, native Anthropic, native Google Gemini, scripted stub for tests), 18 tools (`read_file`, `read_range`, `list_files`, `search_files`, `grep`, `edit_file`, `write_file`, `delete_file`, `bash`, `run_tests`, `diagnostics`, `git_status`, `git_diff`, `memory_search`, `memory_suggest`, `invoke_subagent`, `write_artifact`, `fetch_url`), approval broker (whole-stage or per-hunk), agent loop with subagents, usage accounting, Plan/Agent/YOLO. |
| `crates/cmdc-gui` | Binary `command-code-desktop` (eframe/egui): top bar (workspace, git, mode, model, theme, palette), command strip, activity rail, Explorer / Search / Git / **Agents** / Memory / **Artifacts** / Settings / Cockpit views, editor tabs with **syntax highlighting** and save/dirty, staged-diff + hunk review cards, agent chat with approval cards, attachments, terminal panel, task queue + serial dispatch, budget pause/confirm, checkpoints, workflow registry, context snapshots, audit trail. |

## Agentic IDE features

- **Themes** — 9 built-in themes: Midnight (default), Obsidian, Nord, Gruvbox, Dracula, Tokyo Night, Solarized Light, GitHub Light, Matrix. Switch live from the top bar, Settings, `/theme [name]`, or the command palette (`Theme: …`). The palette drives the whole UI, diff colors and the editor's syntax highlighting; the choice is persisted in `.cmd-ui/gui-settings.json`.
- **Editor** — tabs, dirty markers, Ctrl+S save, Reload, and syntax highlighting for Rust, JS/TS, Python, JSON, TOML, YAML, shell (comments, strings, numbers, keywords, function calls, types); Markdown stays plain.
- **Agents manager** — the Agents view lists conversations as cards with mode/model/message count, the running marker, pinning, and **Fork** (branches a conversation into a new session). `/compact` folds older messages into a rolling summary that is preserved in the model view.
- **Artifacts** — reviewable deliverables in their own view (implementation plans, walkthroughs, notes, reviews). The agent saves them with `write_artifact` (allowed in Plan mode), and each finished run automatically records a **Run summary** walkthrough. Copy markdown / delete from the viewer.
- **Subagents** — the agent delegates through `invoke_subagent`: `agent="research"` is a built-in read-only investigator with a clean context; custom agents are discovered from `.agents/agents/<name>.md` and `~/.gemini/config/agents/` (plus `<name>/agent.md`) with YAML frontmatter `name`, `description`, `tools`, `model` and a Markdown prompt body. Subagents start with a clean context, inherit the parent's approvals (permission bubbling), return a concise report, and their token usage merges into the run.
- **Checkpoints** — every applied edit (whole or partial) records the file's previous content. The Cockpit lists checkpoints with **Restore**; restore is refused if the file changed since the edit. Restoring a created file deletes it; restoring a deleted file recreates it.
- **Command palette & search** — `Ctrl+K` searches commands, files and conversations together; `Ctrl+P` opens files; `Ctrl+Shift+P` lists commands; `Ctrl+Shift+K` searches conversations; typing `>` in the palette switches to commands; `↑/↓`, `Enter`, `Esc` work.
- **Slash commands** — `/plan`, `/agent`, `/yolo` (optionally with a prompt), `/mode`, `/theme [name]`, `/model <id>`, `/compact`, `/clear`, `/artifacts`, `/agents`, `/cockpit`, `/help`.
- **Context attachments** — `@path` mentions in a message resolve exact paths (or the first fuzzy filename match) and attach them; the **Attach file…** button opens the palette in attach mode and shows chips. Attachments are bounded like open files, sensitive/`.gitignore`d files are excluded, and they are reported in the context snapshot.
- **Hunk-selective approval** — in Agent mode an edit approval card shows each hunk with a checkbox and diff; **Apply selected** applies only the checked hunks (a partial stage), **Approve all** applies the whole stage, **Deny** rejects it. YOLO applies immediately; Plan mode blocks edits and shell.
- **`fetch_url` tool** — the agent can read public web documentation (http/https only, HTML stripped to text, bounded).
- **Context inspector & snapshots** — every run records a redacted immutable snapshot (sections, excluded files, truncation, memory ids, history summary). The agent's context includes instructions (AGENTS.md/CLAUDE.md/etc.), git state, open file, @-attachments, memory and compacted history.
- **Tasks, usage, audit** — durable task/run store, serial scheduler with dependency gating and idempotent attempts, usage totals and budget pause/confirm, workflow registry, audit trail of task/run/approval/memory/budget/checkpoint events.

## Requirements

- Rust stable (tested with 1.100.1, `x86_64-pc-windows-msvc`)
- Windows 10/11 for the `.exe` (Linux/macOS should build from the same sources; not tested here)
- `git` optional (status/diff views disclose when git is unavailable; never assumed clean)
- No Node.js, npm or browser runtime is needed

## Build & test

```powershell
cargo build --release            # -> target\release\command-code-desktop.exe
cargo test --workspace           # core unit + recorded replay + extras + agent flow/features + tools + themes
cargo clippy --workspace --all-targets -- -D warnings
cargo fmt --all -- --check
```

## Run

```powershell
target\release\command-code-desktop.exe                       # opens the current folder
target\release\command-code-desktop.exe --workspace <dir>     # open a workspace
target\release\command-code-desktop.exe --model <id> --mode plan|agent|yolo
target\release\command-code-desktop.exe --selftest            # headless end-to-end check (40 checks, no network/keys)
target\release\command-code-desktop.exe --version
```

### Providers & keys

Keys are read from the environment or `~/.commandcode/auth.json` and are never stored or displayed by the app:

- Command Code Provider API (default): `COMMAND_CODE_API_KEY` or `CMD_API_KEY`, or `~/.commandcode/auth.json` (`cmdc login`)
- Anthropic (native, BYOK): `ANTHROPIC_API_KEY` — used for `claude*` model ids
- Google Gemini (native, BYOK): `GEMINI_API_KEY` or `GOOGLE_API_KEY` — used for `gemini*` model ids

Model ids can be typed directly or loaded from the Command Code API in **Settings**. Usage is tracked per turn (including subagents) and aggregated in **Cockpit**.

## Usage

- **Modes** — `Plan` is read-only (artifacts allowed); `Agent` asks for approval before edits (per hunk) and shell; `YOLO` auto-approves edits/shell (shown in amber).
- **Edits are staged** — nothing touches disk until Apply/Approve, and a stage is refused if the file changed since it was proposed.
- **Explorer / Search / Git** — bounded tree (4000 nodes), file-name and content search (literal grep, sensitive files skipped), git status/diff/commits; git unavailability is shown explicitly.
- **Cockpit** — add tasks, `Queue` + `Run ready` (serial scheduler, idempotent attempts, cancel/cascade, retry with a fresh key, blocked-dependant propagation), runs & usage totals, budget pause/confirm, workflow registry, context snapshots, checkpoints, audit trail.
- **Memory** — approved records only reach the model; candidates need Admit/Reject; feedback, search, forget, automatic v1→v2 migration with backup/rollback support.
- **Terminal** — command runner panel (PowerShell on Windows, bash elsewhere); Ctrl+T toggles it. Each command runs in the workspace shell with bounded output.
- **Shortcuts** — Ctrl+K search, Ctrl+P files, Ctrl+Shift+P commands, Ctrl+Shift+K conversations, Ctrl+S save, Ctrl+T terminal, Ctrl+Enter send.

## Data & privacy

Everything lives under `<workspace>/.cmd-ui/`: `sessions.json`, `tasks.json`, `memory-v2.json` (+ legacy `memory.json`, backup and migration log), `stages.json`, `checkpoints.json`, `artifacts.json`, `context-snapshots.json`, `working-memory.json`, `audit.json`, `gui-settings.json`. Writes are atomic (temp + rename), reads size-capped, retention bounded, corrupt stores degrade safely. Secret-shaped text is refused or scrubbed in memory/audit/working-memory/artifacts; snapshots store only provenance/sizes/ids — never prompt bodies, file contents, memory previews or absolute workspace paths. Project memory lives in the workspace; the optional user memory store lives in `~/.commandcode/` and is only wiped when explicitly chosen.

## Scope & honest limitations

- **No browser automation / computer use** — Antigravity's built-in Chrome control is not implemented; `fetch_url` reads public pages but does not drive a browser.
- **No MCP, skills, plugins/marketplace, hooks, remote agents, scheduling/voice, or tab completion** in this build.
- **Single-level subagents** — subagents run nested under the top-level agent and cannot delegate further (Antigravity allows deeper nesting and parallel background subagents). Custom-agent tool allow-lists map `run_command`→`bash` and `apply_patch`→`edit_file`; unknown tool names are ignored.
- **No multi-agent orchestrators** (Swarm / Boost / Teamwork) and no CLI engine (`cmdc` subprocess) — providers are the Command Code API and BYOK Anthropic/Google.
- **Terminal** is a command runner, not a persistent PTY/xterm. **Editor** has highlighting but no LSP/completions/tree-sitter; no inline comments on diff lines.
- The GUI was verified by compile, headless `--selftest`, unit/integration tests and the release build; **it has not been visually inspected interactively** in this environment, and provider network calls were not exercised live (adapters compile; tests/selftest use a scripted stub).
- No installer, auto-update or code signing.

## License

MIT — see [LICENSE](LICENSE).
