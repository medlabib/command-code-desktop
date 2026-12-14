# Security Policy

## Reporting a vulnerability

Please report suspected vulnerabilities privately through GitHub's
**Report a vulnerability** flow for this repository (Security → Advisories),
or by opening a minimal private security advisory if that flow is enabled.
Do not open a public issue with exploit details, credentials, tokens, or
private workspace data.

If GitHub private reporting is unavailable in your fork, contact a maintainer
through the repository owner profile before disclosing details publicly.

Please include:

- affected component and version/commit;
- impact and preconditions;
- step-by-step reproduction;
- sanitized logs or proof-of-concept;
- suggested remediation, if known.

## Supported versions

Command Code Desktop is currently in alpha (`0.0.x`). Security fixes are
made on the latest alpha release and `main`; older alpha builds should be
upgraded promptly.

## Security model

The local server is designed around these guarantees:

- It binds to loopback (`127.0.0.1`) unless explicitly configured otherwise
  by the host environment.
- When `CC_UI_TOKEN` is set, every mutation and the sensitive reads listed
  in the README require `X-CC-Token` (the SSE stream is the sole exception
  that may use `?token=` because browser `EventSource` cannot set headers).
  A CSRF origin guard also applies to mutations.
- File access is confined to the selected workspace with lexical and
  symlink-aware resolution; agent tools separately refuse sensitive targets
  such as `.env`, key material, and the app's own state directory.
- Agent-mode edits are staged and applied atomically only after approval.
  Approval policy is enforced server-side, never by renderer buttons alone.
- YOLO, Accept, Swarm workers, and headless CLI execution are visibly
  riskier modes. Headless Command Code runs require `--yolo` for writes or
  shell access; this is disclosed, not presented as equivalent to staged
  approval.
- API keys and Telegram bot tokens are read from the environment or
  `~/.commandcode/auth.json` at runtime and are not written to sessions,
  memory, exports, or logs by this application.
- Telegram pairing is fail-closed. Only paired chat IDs can start runs or
  answer approvals, and desktop/Telegram approval races settle exactly once.
- Electron uses context isolation, disabled Node integration in the
  renderer, a sandboxed preload bridge, navigation lockdown, sender-validated
  IPC, and a five-member `ccDesktop` API.
- MCP tools are deny-by-default in the API engine; execution belongs to the
  CLI engine until an in-process client is built and tested.

## Scope notes

A malicious local process already running with the user's privileges, a user
who deliberately enables unattended/YOLO/CLI execution, and content inside a
workspace the user intentionally opens are part of the trusted local threat
model to different degrees. Reports are most useful when they show a boundary
crossing beyond the mode and permissions the user explicitly selected.

Please do not test against systems or accounts you do not own.
