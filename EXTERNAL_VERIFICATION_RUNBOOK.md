# External Verification Runbook

This runbook closes the remaining checks that cannot be established by unit tests or a hosted, non-interactive build. It is specific to the current Windows Electron packaging and GitHub Actions setup.

## What is already automated

`.github/workflows/ci.yml` runs on `windows-latest`. It installs dependencies, runs `npm run check`, `npm test`, `npm run build`, and `node scripts/ci-smoke.js`, then builds an unpacked Windows app with `--publish never` and uploads `dist-app/win-unpacked` as an artifact named `command-code-desktop-unpacked-<commit-sha>`.

That is useful evidence for the build and spawn-capable smoke tests, but it does **not** exercise a person's interactive Windows notification area, desktop notification settings, or native folder picker. The release workflow is different: `.github/workflows/release.yml` runs on a pushed `v*` tag and invokes electron-builder with `--publish always`. **Pushing a matching tag is a publication action, not a dry run.**

## 0. Prepare a safe test environment

1. Use a normal, supported Windows desktop session with process creation permitted. For tray and notification checks, the session must be logged in and interactive; a GitHub-hosted workflow log is not a substitute for seeing the Windows desktop.
2. Use a disposable test workspace, not a personal project. From the repository root, create the fixture workspace:

   ```powershell
   node test/fixture/make-fixture.js
   $env:CC_UI_ROOT = (Resolve-Path .\test\fixture-workspace).Path
   ```

   The fixture generator writes small files and attempts to initialize a local Git repository. Confirm the output names `test/fixture-workspace` before using it. Do not point the desktop app at a workspace with sensitive files for these checks.
3. Keep app data isolated. Use a Windows VM/test account when possible. Do not copy production `~/.commandcode/auth.json`, project contents, Telegram pairing data, or user memory into a test environment.
4. Record the tested commit SHA, workflow run URL (if using Actions), OS version, app artifact/build version, and test date. Do not include tokens, provider keys, chat IDs, or private workspace paths in the evidence.
5. Do not work around a machine or organization policy that blocks process creation. Move the test to a runner/desktop where execution is authorized.

## 1. Electron GUI: tray, picker, close-to-tray, and notifications

### Obtain the exact unpacked build

1. Open the successful CI run for the commit under test.
2. Confirm the run is for the expected repository, branch, and full commit SHA. Confirm every job step passed, especially `node scripts/ci-smoke.js` and `Build unpacked Windows app (no publish)`.
3. Download the artifact named `command-code-desktop-unpacked-<commit-sha>` from that run. Do not use an artifact from an unknown fork, branch, or older commit.
4. Extract the complete artifact to a short, writable path, for example `%TEMP%\\ccui-smoke\\`. Keep all files together; the executable depends on neighboring packaged files. Artifact extraction may put the unpacked files at the extraction root, so locate the executable rather than assuming a particular nested directory.
5. Before launching an unsigned artifact, verify its source workflow and commit. From the extracted artifact directory, record file hashes:

   ```powershell
   Get-ChildItem . -File -Recurse | Get-FileHash -Algorithm SHA256
   ```

   For a locally built artifact, run `Get-ChildItem .\\dist-app\\win-unpacked -File -Recurse | Get-FileHash -Algorithm SHA256` from the repository root. The current alpha may be unsigned; do not describe it as signed. If Windows blocks an artifact and its origin cannot be verified, stop and use a locally built artifact or a disposable VM rather than blindly overriding the warning.

6. Quit any existing Command Code instance fully from the tray so single-instance behavior cannot route this launch into an older process. In PowerShell, from the extracted artifact directory, locate and launch the packaged executable:

   ```powershell
   $exe = Get-ChildItem . -Filter 'Command Code Desktop.exe' -File -Recurse | Select-Object -First 1
   if (-not $exe) { throw 'Command Code Desktop.exe not found in extracted artifact' }
   Start-Process -FilePath $exe.FullName
   ```

   `CC_UI_ROOT` must already be set to the fixture path in this PowerShell process. The UI and server should load without a blank/error screen. Confirm the app is using the fixture workspace before continuing.

### Manual GUI checklist

Record **Pass / Fail / Not run** and a short observation for each row.

| Surface | Steps | Pass condition |
|---|---|---|
| Startup | Launch the unpacked app from its extracted directory. | One window opens, title is Command Code, workspace is the fixture, and there is no startup error dialog or failed-load screen. |
| Tray creation | Look in the Windows notification area and overflow panel. | A Command Code tray icon exists and has the expected tooltip. If the icon is absent, record Windows notification-area settings and app output before classifying it as a product failure. |
| Tray show | Hide/minimize the window, then click the tray icon and choose **Open Command Code**. | The existing window is restored/focused; a duplicate app window is not created. |
| Close-to-tray | Close the main window with its close button. | The window hides while the app remains alive in the tray. Reopen it from the tray. Do not use Task Manager as the normal quit path. |
| Native folder picker: cancel | Use the toolbar's folder action or tray **Open folder…**, then cancel the dialog. | The dialog closes and the selected workspace remains unchanged. |
| Native folder picker: select | Open the picker again and select `test/fixture-workspace`. | The app switches to that directory and shows the workspace-change toast. No other directory is selected. |
| Native notification | The successful folder switch calls the app toast path, which requests a Windows notification. Check the Windows notification center immediately. | A Command Code notification is visible. If Windows Focus Assist/Do Not Disturb or per-app notifications suppress it, record that condition and repeat after enabling notifications; do not infer the API failed from a suppressed toast. |
| Quit | Use tray **Quit**. | The process exits and the tray icon disappears. Relaunch once and verify single-instance behavior by launching a second time; the existing window should focus. Quit again from the tray. |

The folder-switch path gives a live notification check without a model key. If you also want to verify the run-completion notification path, configure an approved test provider key using section 3, run a harmless Plan prompt against the fixture, and verify the completion notification. That extra check is optional and may incur provider usage.

### Packaged installer test (separate from the unpacked GUI test)

The CI artifact above is an unpacked app, not the NSIS installer or portable executable. To test the installer before release, use a normal Windows shell and run from the exact candidate source checkout:

```powershell
npm ci
npm run check
npm test
npm run build
npx electron-builder --win --x64 --publish never
```

Inspect the resulting `.exe` files under `dist-app/`. Confirm both configured targets were produced (NSIS and portable), note their names/sizes/SHA-256 hashes, scan them with the host's normal security tooling, and test each in a disposable Windows account or VM. For the installer: install, launch, close to tray, quit, and uninstall. For the portable build: launch from a writable test directory and repeat the GUI checklist. Never test an unreviewed candidate by installing over a production copy or pointing it at a real workspace.

## 2. Release build and tag: review first, publish only after approval

### Important current workflow behavior

The current release workflow triggers on `push` tags matching `v*`, builds NSIS and portable Windows executables, and uses `--publish always` with `GITHUB_TOKEN`. It does not provide a pre-publication `workflow_dispatch` dry-run. Therefore:

- The successful CI unpacked artifact is **not** the release installer artifact.
- A tag push can create/update a GitHub Release and upload binaries.
- Do not push `v0.0.1-alpha` or any other `v*` tag merely to see whether the workflow works.

### Review the candidate before tagging

1. Confirm the canonical `origin` URL and that it points to the intended repository. Never infer it from README badges or placeholder package metadata.
2. Confirm the candidate source is committed and the working tree is clean. Record the full commit SHA. Check the version in `package.json` and the matching `CHANGELOG.md` heading.
3. Inspect the existing tag before using it. The repository already records a local `v0.0.1-alpha` tag; verify what it points to:

   ```powershell
   git status --short
   git remote -v
   git show -s --format="%H %s" v0.0.1-alpha
   git log -1 --oneline
   ```

   Do not move, delete, or force-push an existing tag to make it point at newer work. If its commit is not the reviewed candidate, prepare a correctly versioned new release only after the release changes are committed and approved.
4. Build both release targets locally without publication using the commands in section 1. Review the actual files in `dist-app/`; verify installer and portable launch; retain hashes and test notes. If no authorized Windows desktop is available, ask for a maintainer to add a separate manually triggered **build-only** workflow that uses `--publish never` and uploads the resulting installer artifacts. The current tag workflow is not that dry-run workflow.
5. Review the unpacked CI artifact and installer separately. Check startup, fixture workspace selection, app version, expected assets, and whether the build is unsigned. Current code-signing certificates are not configured, so report the expected Windows unknown-publisher/SmartScreen warning accurately.
6. Make an explicit go/no-go decision for the exact commit, version, and repository. Publication requires an authorized repository owner/maintainer; do not create commits, tags, releases, or pushes on their behalf without that authorization.

### Publish after approval

After the exact artifact and destination are approved:

1. Confirm the tag points to the reviewed commit and the release workflow has permission to write contents. The workflow defines `contents: write` and publishes with `GITHUB_TOKEN`.
2. Push only the approved tag through the owner's authenticated GitHub account. Do not paste or store a personal access token in chat, a script, or the repository.
3. Watch the tag-triggered **Release** workflow to completion. A green build job alone is not enough: confirm the GitHub Release page exists and contains both expected Windows assets.
4. Download the published assets and compare their SHA-256 hashes with the approved workflow artifacts where available. Install/run them in a clean test environment. Record the release URL, tag, commit SHA, asset names, hashes, and final result.
5. If the workflow fails because of a transient runner/service error, inspect and rerun that workflow only if it is safe for the same tag. If the source must change, prepare a new reviewed version/tag; never silently move an already-published tag.

## 3. Live Telegram and BYOK checks

These are intentionally **not** part of credential-free PR CI. Use a dedicated test bot, test provider keys, a disposable fixture workspace, and a manually controlled local run. API calls can incur cost and transmit prompt/context to the configured provider; use only non-sensitive test text.

### Secret handling rules

- Do not paste secrets into chat, issues, source files, `.env` files committed to Git, test output, screenshots, or artifacts.
- Prefer a temporary PowerShell process environment. The following prompts for a secret without echoing it or embedding it in the command history; run the app from that same PowerShell session so it inherits the variable:

  ```powershell
  $secret = Read-Host "Enter the test secret" -AsSecureString
  $env:TELEGRAM_BOT_TOKEN = [System.Net.NetworkCredential]::new("", $secret).Password
  Remove-Variable secret
  ```

  For a provider key, replace `TELEGRAM_BOT_TOKEN` with `ANTHROPIC_API_KEY` or `GEMINI_API_KEY`. Use one provider key at a time. The environment variable exists in the launching process and its children while they run; remove it after testing. Do not leave a production desktop app running with a test token, and do not start a second process that polls the same Telegram bot.
- Before starting a run that needs a new variable, quit the existing app fully from the tray, set the variable, and relaunch. Merely closing the window leaves the app resident in the tray with its original environment.

### Telegram test-bot procedure

1. Create or select a **dedicated test bot** with BotFather. Do not use a production bot or a group with other users. Keep `TELEGRAM_ALLOW_YOLO` unset; do not test YOLO for this runbook.
2. Start the app with `TELEGRAM_BOT_TOKEN` set in the temporary process environment. Confirm Settings reports Telegram enabled. If it reports disabled, stop and check the launching process environment; do not print the token to diagnose it.
3. In Settings, generate a new pairing code. In a private chat with the test bot, send `/pair <code>`. Confirm the UI shows the chat as paired and the audit view records the pairing without recording the token.
4. Send `/status` and `/sessions`; confirm workspace/status and session listing are useful and bounded.
5. Send a harmless `/plan` prompt referring only to the fixture. Confirm a run starts and ends, and no file is changed.
6. To test approval flow, use a simple, reversible Agent-mode request that proposes a fixture-file edit. Confirm the approval appears in the desktop and Telegram, reject it once, and verify the file remains unchanged. Repeat only if desired and approve the second proposal; verify the staged change is visible and reviewable. Do not use YOLO or a real project.
7. If testing cancellation, start a bounded harmless run and send `/stop`; verify the run becomes terminal and the desktop session reflects it. Test `/new` only if session rotation is in scope.
8. Send `/unpair` (or use **Unpair all** in Settings). Verify subsequent commands from that chat are refused until paired again. Stop the app using tray **Quit**.
9. Inspect `.cmd-ui/telegram-audit.jsonl` in the fixture workspace for the expected pairing/run/approval events. Confirm the bot token is absent from the audit, app logs, session exports, and Git working tree. Remove the process environment variable and revoke/delete the test bot if no longer needed.

**Pass condition:** the dedicated bot pairs, executes the intended low-risk command, surfaces approval/cancellation correctly, and unpairing blocks further control. Record the bot as a test integration only; do not include its token or chat identity in the evidence.

### Anthropic and Google BYOK procedure

Run each provider separately, with a valid test key created in that provider's console. Confirm the key's account, model/data destination, quota/budget, and retention policy before sending a prompt.

For each provider:

1. Quit the app fully. Start a new PowerShell process, set only the relevant key (`ANTHROPIC_API_KEY` or `GEMINI_API_KEY`) using the secure prompt above, then launch the desktop app.
2. Open Settings/provider status and the model picker. Confirm the provider is reported available and select a model actually advertised by the running catalog; do not guess model IDs.
3. Run one short **Plan**-mode prompt using only the fixture, for example: “Summarize the functions in `src/math.js`; do not edit files.” Confirm a real response, provider route, and usage evidence if the adapter reports it. Do not include source code or secrets from another project.
4. Confirm no key appears in the UI, logs, session transcript, exported data, screenshot, or Git diff. The transcript may contain the harmless prompt/response; keep it local and clear it if required by the test policy.
5. Quit the app, remove the environment variable, and repeat for the other provider only if its key is available. A missing key means **NOT RUN**, not a failed adapter. Never put live keys in GitHub Actions PR secrets or expose them to forked workflows.

**Pass condition:** each provider tested independently is discovered, routes a harmless request to the intended provider, returns a response, and does not persist or disclose the secret. Record provider, model ID, approximate timestamp, outcome, and any usage field—never the key.

## 4. Icon visual quality control

Structure checks (PNG signature/dimensions and ICO directory entries) do not establish that the artwork looks correct. A person or image-capable reviewer must inspect the generated assets.

1. Open the source `assets/cmdc.svg` beside `assets/icon.png` and `assets/icon-1024.png`. Confirm the raster matches the source artwork: intended colors/gradient, shape, spacing, transparency, no clipped edges, no unexpected solid background, no rendering artifacts.
2. Open `assets/icon.ico` in Windows Explorer's preview or a trusted image viewer. Inspect its available sizes, especially 16, 24/32, 48, 128, and 256 px where present. At small sizes, the mark must remain recognizable and centered; no important stroke or detail should disappear into aliasing.
3. Check the **actual app surfaces**, not just image files: taskbar/window icon, notification-area tray icon, and NSIS/portable executable icon. The tray uses a 32 px resize of `assets/icon.png`; Windows packaging uses `assets/icon.ico`.
4. If visual defects exist, make the source SVG the change point, regenerate with `node scripts/make-icons.js` on the normal build machine, and rerun the structure checks and Windows build. Review the regenerated files and packaged app again. Do not patch generated PNG/ICO files by hand unless the generation process is intentionally being changed.
5. Capture a screenshot of the app/tray or a contact sheet at the inspected sizes. Redact usernames, workspace paths, provider names/account details, and notification text that could contain private data before attaching it to a review.

**Pass condition:** a named reviewer records approval for source, PNG, ICO small-size legibility, and packaged window/tray appearance. Until then keep icon QC **NOT RUN** or **PARTIAL**; structure validation alone is not visual approval.

## 5. Evidence and status update template

Keep evidence factual and limited to what was exercised. Add a row per result to the project status record after running the checks:

| Check | Status | Evidence to record |
|---|---|---|
| Electron GUI surfaces | PASS / FAIL / PARTIAL | OS/session type, commit SHA, artifact/workflow run, tray, picker cancel/select, notification, close-to-tray, quit, single-instance outcomes. |
| Unpacked packaged-app launch | PASS / FAIL | Artifact name, commit SHA, executable path relative to extracted artifact, startup result. |
| NSIS + portable build | PASS / FAIL / NOT RUN | Builder command, output filenames, sizes, SHA-256 values, install/launch/uninstall result. |
| Release publication | PASS / NOT RUN | Exact tag, commit SHA, workflow run URL, release URL, asset names/hashes. Do not label a build-only artifact as published. |
| Telegram live bot | PASS / FAIL / NOT RUN | Dedicated test bot only, pairing/run/approval/unpair outcomes; no token/chat ID. |
| Anthropic BYOK | PASS / FAIL / NOT RUN | Model ID, route/result/usage presence; no key. |
| Google BYOK | PASS / FAIL / NOT RUN | Model ID, route/result/usage presence; no key. |
| Icon visual QC | PASS / FAIL / NOT RUN | Reviewer, asset sizes/surfaces inspected, screenshot location if safe. |

A check is **PASS** only after the corresponding real interaction completed. A mocked test, successful Windows package build, or CI artifact upload is not evidence that a tray interaction, live provider call, Telegram pairing, release publication, or visual review occurred.
