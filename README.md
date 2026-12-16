# Command Code Desktop

A native, **pure-Rust** agentic IDE: read, plan, edit, test, browse and delegate to AI agents inside a desktop workspace. From-scratch rewrite of the original JavaScript/Electron app, extended with an Antigravity-class agent surface. **No HTML, CSS, JavaScript or WebView is used by the product** — UI, agent loop, providers, tools, browser automation, extensions and storage are all Rust.

## Inspiration & research

- **Google Antigravity** — Agent Manager, Artifacts (plans/walkthroughs reviewed outside the chat), custom subagents, command palette/search, `/`-commands, `@`-mentions, reviewable changes, browser use, themes. Docs: [IDE](https://antigravity.google/product/antigravity-ide/), [Artifacts](https://antigravity.google/docs/artifacts/), [Artifact review](https://antigravity.google/docs/artifact-review/), [Subagents](https://antigravity.google/docs/subagents/), [Search & palette](https://antigravity.google/docs/search/), [Review changes](https://antigravity.google/docs/review-changes/), [Browser](https://antigravity.google/docs/browser/).
- **Multi-agent research** — [Why Do Multi-Agent LLM Systems Fail? (MAST, arXiv:2503.13657)](https://arxiv.org/abs/2503.13657): verification and coordination failures dominate; addressed here with read-only workers, an explicit coordinator/synthesizer, and a final auditor. [Anthropic: How we built our multi-agent research system](https://www.anthropic.com/research/multi-agent-research-system): orchestrator–worker, parallel subagents, detailed task prompts, token accounting. [SWE-agent (arXiv:2405.15793)](https://arxiv.org/abs/2405.15793): simple, guarded agent–computer interfaces and concise feedback.
- **Protocols & extension formats** — [MCP stdio transport/lifecycle](https://modelcontextprotocol.io/specification/2025-06-18/basic/transports/stdio) (newline-delimited JSON-RPC, `initialize`/`tools/list`/`tools/call`), [LSP](https://microsoft.github.io/language-server-protocol/) (`Content-Length` framing, diagnostics, completion), [Claude Code hooks](https://code.claude.com/docs/en/hooks-guide) (PreToolUse/PostToolUse/UserPromptSubmit/SessionStart/Stop, exit-2 block semantics), [skills](https://code.claude.com/docs/en/skills), [plugins](https://code.claude.com/docs/en/plugins/overview).
- **rust-anything** — record original behavior → port → replay/gate. Golden cases in `crates/cmdc-core/tests/fixtures/recorded.json`, replayed by `tests/recorded.rs`.
- **egui/eframe**, **rfd**, **reqwest**, **tungstenite**, **rust-analyzer** — the Rust building blocks.

## Architecture

Cargo workspace, six crates:

| Crate | Role |
| --- | --- |
| `cmdc-core` | Pure logic + JSON stores: sessions (fork, compaction), memory v2 (migration/backup/rollback, candidates, supersession, BM25), tasks/runs/scheduler, usage ledger & budget, context builder (+attachments, redacted snapshots), staged diff/apply (+per-hunk), checkpoints, artifacts, subagent definitions, inline review comments, workspace/file/git, audit, working memory, workflows, capabilities, secrets. |
| `cmdc-agent` | Provider adapters (Command Code API SSE, Anthropic, Google, scripted stub), 20+ tools, approval broker, agent loop, **MCP/skills/hooks wiring**, **browser tools**, **subagents (single + parallel + deep)**, and **Swarm/Boost/Teamwork orchestrators**. |
| `cmdc-browser` | Pure-Rust Chrome DevTools Protocol client (tungstenite + hand-rolled HTTP discovery): launch headless Chrome/Edge, open/eval/snapshot/click/type/screenshot/console capture. |
| `cmdc-lsp` | Synchronous JSON-RPC/LSP stdio client: `Content-Length` framing, `initialize`, `didOpen/didChange`, push diagnostics cache, completion, server-request replies, timeouts, Drop cleanup. Mock server + real rust-analyzer smoke test. |
| `cmdc-ext` | Extensions: MCP client + `.mcp.json` registry (`mcp__<server>__<tool>`), `SKILL.md` discovery + `use_skill`, plugins (manifests/commands/agents), lifecycle hooks. |
| `cmdc-gui` | Native eframe/egui app `command-code-desktop`: all views, editor + LSP diagnostics/completion, themes, palette, slash commands, approvals, terminal, **Remote Control HTTP API**, `--screenshot`/`--demo`, `--selftest`, `--live`. |

## Agentic features

- **Orchestrators** — `/swarm <task>`: up to 4 parallel read-only research workers (distinct lenses) + a coordinator that implements and verifies; `/boost <task>`: solve → challenge → improve → implement; `/teamwork <task>`: scope milestones, implement sequentially with verification, then an independent read-only audit. Worker reports and plans are saved as **Artifacts**; token usage merges into the run.
- **Subagents** — `invoke_subagent` (clean context; built-in read-only `research`, custom `.agents/agents/*.md` personas, general fallback), `invoke_subagents` (up to 4 parallel read-only workers). Deep nesting is allowed up to depth 10 with a per-run delegation budget; parallel workers are read-only and cannot delegate further.
- **Browser tools** — `browser_open`, `browser_snapshot`, `browser_click`, `browser_type`, `browser_screenshot`, `browser_close` over headless Chrome/Edge. Click/type are supervised write-class tools (approval in Agent mode, blocked in Plan); open/snapshot/screenshot are read-only. Console errors and exceptions are captured into the snapshot.
- **MCP, skills, plugins, hooks** — MCP servers from `.mcp.json`, `.cmd-ui/mcp.json`, `~/.commandcode/mcp.json` (stdio JSON-RPC; Windows `.cmd` shim fallback); skills from `.commandcode/skills`, `.agents/skills`, user dirs and plugins, loaded via `use_skill`; plugin manifests/commands/agents under `.commandcode/plugins/*`; hooks for `SessionStart`, `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `Stop` with matcher regex, stdin JSON, additional-context output and exit-2/`decision:block` denial.
- **Review loop** — staged edits with whole-stage or per-hunk approval; **inline `+` comments on diff lines** are collected and attached to the next message (`Review comments to address:`); checkpoints restore pre-edit content (drift-protected; create/delete handled).
- **Artifacts** — plans/walkthroughs/notes/reviews in their own view; `write_artifact` tool (allowed in Plan mode); every finished run records a walkthrough summary.
- **Agents manager** — session cards (mode/model/messages/age), running marker, pin, **Fork**, in-place compaction with a preserved rolling summary.
- **Command palette & mentions** — `Ctrl+K` commands+files+sessions, `Ctrl+P` files, `Ctrl+Shift+P` commands, `Ctrl+Shift+K` conversations, `>` command mode; `@path` mentions and Attach-file chips; slash commands `/plan /agent /yolo /mode /theme /model /compact /clear /artifacts /agents /cockpit /swarm /boost /teamwork /help`.
- **Editor & themes** — 9 themes (Midnight, Obsidian, Nord, Gruvbox, Dracula, Tokyo Night, Solarized Light, GitHub Light, Matrix), live switching, persisted; syntax highlighting (Rust/JS/TS/Python/JSON/TOML/YAML/shell), tabs/dirty/save, **LSP diagnostics panel** and **Ctrl+Space completion popup** (rust-analyzer verified; TS/Py servers auto-detected when installed).
- **Remote Control API** — `--remote <port> [--headless]`: loopback-only HTTP server with a bearer token written to `.cmd-ui/remote.json`; `GET /status`, `POST /run` (read-only Plan-mode headless runs; writes/shell are denied). This is a local control surface, **not** a cloud remote-agent service.
- **Tasks, memory, context, privacy** — serial scheduler with idempotent attempts/cascade/retry, usage budget pause/confirm, BM25 memory v2 with candidates/migration, redacted context snapshots, atomic capped JSON stores, secret scrubbing/refusal.

## Build, test, run

```powershell
cargo build --release
cargo test --workspace
cargo clippy --workspace --all-targets -- -D warnings
cargo fmt --all -- --check
target\release\command-code-desktop.exe --selftest     # 40 headless checks, no network
target\release\command-code-desktop.exe --live         # real provider smoke (uses stored key; SKIP without one)
target\release\command-code-desktop.exe --screenshot shot.png --demo --view cockpit --theme midnight
target\release\command-code-desktop.exe --remote 9123 --headless
```

Installer: `installer/build.ps1` compiles `installer/command-code-desktop.iss` with Inno Setup (per-user, no admin) → `dist/CommandCodeDesktop-Setup-0.0.1.exe`; CI builds and uploads both the exe and the setup.

Providers: Command Code API (`COMMAND_CODE_API_KEY`/`CMD_API_KEY` or `~/.commandcode/auth.json`), Anthropic (`ANTHROPIC_API_KEY`), Gemini (`GEMINI_API_KEY`/`GOOGLE_API_KEY`). Verified live: a real Command Code run returned `PONG` (2211 tokens).

## Honest limitations

- **No cloud remote agents** — the Remote Control API is local loopback, token-gated, Plan-only; no hosted/remote compute.
- **Browser** — no JS dialog auto-dismiss; headless only (viewport screenshots); Edge may need the built-in `--no-sandbox` retry (~20–30 s first launch); no browser profile/extensions.
- **LSP** — full-text sync, push diagnostics, flattened completion items (no text-edit ranges/additional edits); rust-analyzer verified end-to-end; TypeScript/Python `.cmd` shims are implemented but not live-tested here; no LSP code actions/hover.
- **Extensions** — MCP tools are fetched once per server (no list-changed); no MCP sampling/roots; minimal skill/plugin frontmatter; hook timeouts fixed at 30 s.
- **Orchestrators** — parallel workers are read-only (no concurrent edits/worktree isolation); Swarm/Boost/Teamwork run inside one app process; no cross-machine agents.
- **Visual QA** — `--screenshot` captures and exits (verified: 1440×920 PNG, exit 0), but the text-only model in this environment could not pixel-inspect them; layouts were verified structurally and via compile/tests, not human eyes.
- Installer is unsigned; no auto-update. GUI was not interactively clicked through by the agent; behavior is covered by headless selftest (40 checks), unit/integration tests and the live provider call.

## License

MIT — see [LICENSE](LICENSE).
