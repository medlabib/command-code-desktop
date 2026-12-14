# Command Code Desktop — Desktop App + Telegram Remote Control

## Desktop app (Electron)

Run it as a native desktop app (tray, native folder picker, notifications, single-instance, close-to-tray):

```bash
npm install          # installs Electron + electron-builder (dev deps)
npm run desktop      # launches the desktop app
```

The Electron main process (`electron/main.js`) hosts the same zero-dependency server (`server.js` → `createServer()`) in-process on `127.0.0.1` (ephemeral port by default, or `CC_UI_PORT`), opens it in a `BrowserWindow` with a context-isolated preload bridge (`electron/preload.js` → `window.ccDesktop`).

Features:

- **Tray icon** — show window, open folder, toggle Telegram pairing, quit. Closing the window hides it to the tray (use tray → Quit to exit fully).
- **Native Open-folder dialog** (`window.ccDesktop.pickFolder()`) — the toolbar button uses it automatically in the desktop app; the browser build falls back to a prompt.
- **Global hotkeys** — `Ctrl+Shift+K` opens the command palette, `Ctrl+Alt+T` toggles the terminal.
- **Native notifications** for edits/runs (`ccDesktop.notify`), toasts mirrored from the main process.
- **Single instance** — launching again focuses the existing window.

### Build an installer / portable app

```bash
npm run dist         # Windows NSIS installer (.exe) + portable, in dist-app/
npm run dist:dir     # unpacked build (no installer) — handy for testing
npm run dist:mac     # macOS dmg (build on macOS; signing/notarization is your cert)
npm run dist:linux   # Linux AppImage
```

All `dist*` scripts run `npm run build` first — `dist/` (the React UI) is gitignored, so packaging without building would silently ship only the legacy fallback shell. Packaging config lives in `package.json` → `build` (electron-builder). The packaged app includes `electron/`, `server.js`, `server/`, `dist/` (React UI), `public/` (no-build fallback), and `assets/`. Windows icon: `assets/icon.ico`; macOS: `assets/icon-1024.png`; Linux: `assets/icon.png`. All are generated from `assets/cmdc.svg` by `node scripts/make-icons.js` (browser rasterization when available, with a pure-Node fallback for this icon's primitives) — replace the drawing in that SVG for branded art and re-run.

### Environment

| Var | Purpose |
|---|---|
| `CC_UI_PORT` | Desktop: server port (default ephemeral). Web: default 5173. |
| `CC_UI_ROOT` | Initial workspace folder for the desktop app (default: app folder). |
| `CC_UI_MODEL` | Default model (default `deepseek/deepseek-v4-flash`, as before). |

---

## Telegram remote control

Drive Command Code from your phone: start runs, watch edits happen live, and approve/reject agent actions from Telegram — all while the desktop app (or web server) runs on your machine.

### 1. Create the bot (once)

1. Open Telegram → search **@BotFather** → `/newbot` → pick a name + username ending in `bot`.
2. Copy the token it gives you (looks like `123456789:AAE…`).

### 2. Start the app with the token

```powershell
# PowerShell
$env:TELEGRAM_BOT_TOKEN = "123456789:AAE…"
npm run desktop        # or: npm start  (web mode also works)
```

```bash
# macOS/Linux
export TELEGRAM_BOT_TOKEN="123456789:AAE…"
npm run desktop
```

See `telegram.example.env` for all optional variables.

### 3. Pair your chat (one-time, fail-closed)

1. Open **Settings** (gear icon in the activity rail) → **Telegram remote control** — it shows a 6-character pairing code (also printed in the server log / tray menu), plus a recent-activity audit list.
2. In Telegram, open your bot and send `/pair <CODE>`.
3. ✅ You're paired. Only paired chat IDs can drive the agent — everyone else gets "🔒 Not paired".

Codes are single-use and expire after 10 minutes (`TELEGRAM_PAIR_TTL_MIN`). Generate a fresh one anytime from Settings ("New pairing code") or the tray menu. **Unpair all** in Settings revokes every device instantly. Every pairing, remote run, and approval decision is written to the audit log (`.cmd-ui/telegram-audit.jsonl`, shown under Recent activity).

### Commands

| Command | What it does |
|---|---|
| `/run <prompt>` | Start a task in your default mode (agent) |
| `/plan <prompt>` | Read-only plan run |
| `/yolo <prompt>` | YOLO run — only if `TELEGRAM_ALLOW_YOLO=1` |
| *(plain text)* | Same as `/run` |
| `/mode <plan\|agent\|yolo\|swarm\|orchestrator>` | Set default mode for this chat |
| `/stop` | Stop all active runs |
| `/new` | Fresh Telegram session (history stays in the desktop Sessions list) |
| `/status` | Workspace, CLI auth, active runs |
| `/sessions` | List UI sessions |
| `/unpair` | Forget this chat |
| `/help` | This list |

While a run is active you get live Telegram messages:

- `✎ edited 'path' (+N −M)` for every file edit the agent makes;
- `⚠️ Approval needed` with **✅ Approve / ⛔ Reject inline buttons** whenever the agent mode wants to edit a file or run a shell command (answer in Telegram *or* in the desktop app — first answer wins);
- `✅ Run finished · N tok · tools: … · edits: …` plus the final answer text when done;
- `■ Run stopped.` when a run is cancelled (from either side), and `⛔ Run error: …` on failure.

Runs started in the desktop UI also push completion notifications to paired chats (disable with `CC_TELEGRAM_NOTIFY=0`).

### Security notes

- **Fail-closed**: no pairing = no control. Responses to unpaired chats reveal nothing beyond "not paired".
- The bot token is **never written to disk** by the app — it comes from the environment. Only paired chat IDs are persisted (`<workspace>/.cmd-ui/telegram.json`).
- Communication is outbound-only long polling (`getUpdates`) — no inbound ports, no webhook to expose.
- Approvals requested by agent-mode runs **always** require an explicit human tap (desktop or Telegram). YOLO from Telegram requires `TELEGRAM_ALLOW_YOLO=1` on the host.
- Review the diffs in the desktop app after remote edits — the Git panel (`REVIEW · GIT`) shows exactly what changed.

### Troubleshooting

| Symptom | Fix |
|---|---|
| Panel says "Remote control is off" | `TELEGRAM_BOT_TOKEN` not set in the launching environment — set it and restart. |
| `/pair` says "Wrong code" / "No active pairing code" | Codes expire in 10 min and are single-use — generate a new one in the panel. |
| Bot doesn't reply at all | Check the token (BotFather → `/token`), and that no other process polls the same bot. |
| Approvals never arrive in Telegram | Pair first, then check the panel shows ≥1 paired chat. Approvals also show in the desktop app. |
