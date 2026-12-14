# Contributing to Command Code Desktop

Thanks for helping improve Command Code Desktop. This project is an
editor-first coding-agent workspace built around Command Code, with an
Electron desktop shell and a local Node server. It was built with
[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) and
[Command Code](https://commandcode.ai).

Please be kind and constructive. Harassment or discriminatory behavior is not
acceptable; see [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).

## Project layout

| Path | What lives there |
|---|---|
| `server.js`, `server/` | Zero-runtime-dependency CommonJS Node server: REST/SSE API, agent loop, providers, tools, staging, sessions, memory, context, Telegram, terminal, Swarm/Orchestrator, CLI and MCP registry. |
| `renderer/` | React + TypeScript + Vite workbench built to `dist/`. |
| `public/` | Dependency-free fallback UI used only when `dist/` is unavailable. |
| `electron/` | Hardened Electron main/preload shell, tray, hotkeys and native dialogs. |
| `scripts/` | Build-if-stale gate and icon generation. |
| `test/` | Node test suites (19 suites). |
| `docs/` | Static GitHub Pages documentation source. |
| `assets/` | `cmdc.svg` icon source and generated PNG/ICO files. |

## Development setup

Requirements: Node.js 18 or newer and npm.

```bash
npm ci
npm run build
npm start
```

`npm start` opens the web UI at `http://127.0.0.1:5173`. For the desktop
shell:

```bash
npm run desktop
```

During renderer development, Vite is available on its configured dev port:

```bash
npm run dev
```

## Checks

Run the checks that match your change:

```bash
npm run check   # node --check on every authored JS file + tsc --noEmit
npm test        # full Node test chain (19 suites)
npm run build   # type-check + production renderer build
```

The normal test script runs each suite in its own Node process. That is the
canonical path used by CI. Some sandboxed shells block process spawning; in
that case the in-process runner `node test/run-all.js` covers a subset, but
treat `npm test` in CI or a normal shell as authoritative.

## Testing guidance

- Add a focused regression test beside the affected suite for behavior
  changes, especially around security boundaries, persistence, approvals,
  event delivery, and failure paths.
- Do not weaken an invariant merely to make a change pass. If an invariant
  encodes an obsolete contract, update the code, test, and docs together.
- Sandbox limits are real: if you cannot execute Electron, the Command Code
  CLI, Git, or a shell tool, say so explicitly in the PR. Static/in-process
  coverage is useful, but do not claim an end-to-end path passed unless it
  was actually run.
- Browser-only renderer behavior without a DOM harness should be pinned by
  targeted source/contract tests, matching the existing suite style.

## Security-sensitive areas

Please treat these as high-care surfaces:

- workspace/path confinement and symlink handling;
- approval brokerage and server-side permission enforcement;
- API-token and CSRF checks;
- secret/sensitive-file exclusion;
- staging applies and checkpoints;
- Electron IPC, navigation, preload, and sender validation;
- Telegram pairing and approval races.

Never commit API keys, bot tokens, `.env` files, session exports containing
credentials, or private workspace data. The app reads credentials from
environment variables or `~/.commandcode/auth.json` at runtime; it must not
persist them.

## Pull requests

1. Fork the repository and create a topic branch.
2. Keep changes focused; avoid unrelated cleanup mixed with behavior changes.
3. Update `README.md`, `DESKTOP.md`, `CHANGELOG.md`, or `docs/` when behavior,
   setup, APIs, or user-visible workflows change.
4. Run `npm run check`, the relevant tests (ideally `npm test`), and
   `npm run build`.
5. Describe what changed, how it was verified, and any paths that remain
   unverified because of sandbox/platform limits.
6. Use conventional, descriptive commit messages where practical.

For versioned releases, update `CHANGELOG.md` under `Unreleased` or the
appropriate version heading. Tags use `vMAJOR.MINOR.PATCH[-alpha]` (for
example, `v0.0.1-alpha`); pushing a `v*` tag triggers the Windows release
workflow.

## Reporting bugs and security issues

Use GitHub Issues for bugs and feature requests. Do **not** put exploitable
security details in a public issue — follow [SECURITY.md](SECURITY.md).

When reporting a bug, include: OS, Node/Electron versions, exact steps,
expected vs actual behavior, relevant sanitized logs, and whether the issue
reproduces in the web UI, desktop app, or both. Never paste tokens, keys, or
private workspace contents.
