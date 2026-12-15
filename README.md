# Command Code Desktop

A native, **pure-Rust** coding-agent workspace: read, plan, edit and test a project with an AI agent inside a desktop GUI. This is a from-scratch rewrite of the original Command Code Desktop (JavaScript/Electron). **No HTML, CSS, JavaScript or WebView is used by the product** — UI, agent loop, providers, tools and storage are all Rust.

## Inspiration & credits

- **Command Code Desktop** (this repository's original JS/Electron app, now in git history) — the behavior source that was ported.
- **rust-anything** — porting methodology: *record original behavior → port → replay and gate*. Golden cases recorded against the original modules live in `crates/cmdc-core/tests/fixtures/recorded.json` and are replayed by `crates/cmdc-core/tests/recorded.rs`.
- **egui / eframe** — immediate-mode, pure-Rust GUI framework (`eframe 0.38`).
- **rfd** — native file/folder dialogs.
- **reqwest** (native-tls) — HTTP + SSE streaming for providers.
- **serde / serde_json / regex / image** — serialization, secrets detection, icon decoding.

## Architecture

Cargo workspace, three crates:

| Crate | Role |
| --- | --- |
| `crates/cmdc-core` | Pure logic + JSON stores: sessions (+history compaction), memory v2 (migration/backup/rollback, review candidates, supersession, feedback), BM25 memory retrieval, tasks/runs/scheduler, usage ledger & budget, context builder + redacted snapshots, staged-edit diff/apply, workspace/file/git helpers, audit, working memory, workflows, capability registry, secret detection/scrubbing. |
| `crates/cmdc-agent` | Provider adapters (Command Code Provider API via OpenAI-compatible SSE, native Anthropic, native Google Gemini, plus a scripted stub for tests), 15 tools, approval broker, agent loop, staged edits, usage accounting, Plan/Agent/YOLO modes. |
| `crates/cmdc-gui` | Binary `command-code-desktop` (eframe/egui): top bar, command strip, activity rail, Explorer / Search / Git / Sessions / Memory / Settings / Cockpit views, editor tabs, staged-diff review cards, agent chat + approval cards, terminal panel, task queue + serial dispatch, budget pause/confirm, workflow registry, context snapshots, audit trail. |

Ported contracts are verified against the original JavaScript behavior: usage ledger, tasks/runs validation, scheduler ordering, memory scoring, context redaction, secret regexes, capability registry, workflow validation.

## Requirements

- Rust stable (tested with 1.100.1, `x86_64-pc-windows-msvc`)
- Windows 10/11 for the `.exe` (Linux/macOS should build from the same sources; not tested here)
- `git` optional (status/diff views disclose when git is unavailable; never assumed clean)
- No Node.js, npm or browser runtime is needed

## Build & test

```powershell
cargo build --release            # -> target\release\command-code-desktop.exe
cargo test --workspace           # 22 core unit + 7 recorded-replay + 4 agent-flow tests
cargo clippy --workspace --all-targets -- -D warnings
cargo fmt --all -- --check
```

## Run

```powershell
target\release\command-code-desktop.exe                       # opens the current folder
target\release\command-code-desktop.exe --workspace <dir>     # open a workspace
target\release\command-code-desktop.exe --model <id> --mode plan|agent|yolo
target\release\command-code-desktop.exe --selftest            # headless end-to-end check (24 checks, no network/keys)
target\release\command-code-desktop.exe --version
```

### Providers & keys

Keys are read from the environment or `~/.commandcode/auth.json` and are never stored or displayed by the app:

- Command Code Provider API (default): `COMMAND_CODE_API_KEY` or `CMD_API_KEY`, or `~/.commandcode/auth.json` (`cmdc login`)
- Anthropic (native, BYOK): `ANTHROPIC_API_KEY` — used for `claude*` model ids
- Google Gemini (native, BYOK): `GEMINI_API_KEY` or `GOOGLE_API_KEY` — used for `gemini*` model ids

Model ids can be typed directly or loaded from the Command Code API in **Settings**. Usage is tracked per turn and aggregated in **Cockpit**.

## Using the app

- **Modes** — `Plan` is read-only; `Agent` asks for approval before edits and shell commands; `YOLO` auto-approves edits/shell (higher risk, shown in amber).
- **Edits are staged** — the agent proposes a change, the diff is shown in the chat approval card or in the editor's review cards. Nothing touches disk until *Apply* / *Approve*; *Reject* / *Deny* discards the stage. A stage is refused if the file changed since it was proposed.
- **Explorer / Search / Git** — bounded tree (4000 nodes), file-name and content search (literal grep, ignores `.gitignore`-style sensitive files), git status/diff/commits; git unavailability is shown explicitly.
- **Cockpit** — add tasks, `Queue` + `Run ready` (serial scheduler with dependency gating, idempotent attempts, cancel/cascade, retry with a fresh attempt key, blocked-dependant propagation), runs & usage totals, budget threshold (dispatch pauses at the threshold until confirmed), workflow registry, context snapshots, audit trail.
- **Memory** — approved records only reach the model. Candidates are suggested (by you or `memory_suggest`) and need Admit/Reject. Feedback (👍/👎), search, forget, automatic v1→v2 migration with a backup and rollback support.
- **Sessions** — persisted per workspace; auto-compacted history for the model with an explicit rolling-summary marker.
- **Terminal** — command runner panel (PowerShell on Windows, bash elsewhere); each command runs in the workspace shell with bounded output.
- **Ctrl+S** saves the open editor tab; **Ctrl+Enter** sends a chat message.

## Data & privacy

Everything lives under `<workspace>/.cmd-ui/`: `sessions.json`, `tasks.json`, `memory-v2.json` (+ legacy `memory.json`, backup and migration log), `stages.json`, `context-snapshots.json`, `working-memory.json`, `audit.json`, `gui-settings.json`. Writes are atomic (temp + rename), reads are size-capped, retention is bounded, corrupt stores degrade safely. Secret-shaped text is refused or scrubbed in memory/audit/working-memory; snapshots store only provenance/sizes/ids, never prompt bodies, file contents, memory previews or absolute workspace paths. The project memory store lives in the workspace; the optional user memory store lives in `~/.commandcode/` and is only wiped when you explicitly choose to.

## Scope & honest limitations

- **Swarm / Orchestrator** multi-worker execution from the old app is not implemented in this build (the task engine runs serially in Plan/Agent/YOLO). Their capability/workflow registry entries are ported and visible; the queue is single-agent.
- **CLI engine** (`cmdc` subprocess engine toggle from the old app) is not included; providers are the Command Code API and BYOK Anthropic/Google.
- **Terminal** is a command runner, not a persistent PTY/xterm emulator.
- **Editor** is a monospace text editor with tabs/dirty/save; no syntax highlighting or tree-sitter.
- **Selection capture** in the editor is not wired to context snapshots (open-file content is).
- The GUI was verified by compile, headless `--selftest`, unit/integration tests and the release build; **it has not been visually inspected interactively** in this environment.
- No installer, auto-update or code signing.

## License

MIT — see [LICENSE](LICENSE).
