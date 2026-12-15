'use strict';
/* Cockpit Phase A — server-owned capability registry.
 *
 * Every user-facing workflow declares: engine support, permission tier,
 * data destination, and how it works today. Entries are verified against
 * what the shipped code actually does — anything needing an interactive PTY
 * or ACP is labelled 'unavailable' instead of being dressed up as a button.
 * This registry is the single source the Cockpit palette (Phase G) renders.
 *
 * Permission tiers:
 *  - 'read'        : no writes/shell (safe in Plan)
 *  - 'supervised'  : staged edits / approval-gated shell (API engine)
 *  - 'unattended'  : auto-apply (YOLO/Accept/Swarm workers)
 *  - 'cli-yolo'    : headless CLI --yolo (writes/shell without per-edit
 *                    approval — NEVER presented as approval parity)
 */

const TIERS = new Set(['read', 'supervised', 'unattended', 'cli-yolo']);
const ENGINES = new Set(['api', 'cli', 'unavailable']);

const REGISTRY = [
  // --- API engine (app-owned, supervised) ---
  { id: 'agent.run', label: 'Run agent task', engine: 'api', tier: 'supervised', destination: 'selected provider', note: 'App-owned loop: context → staged edits → approvals → verify.' },
  { id: 'agent.plan', label: 'Plan (read-only)', engine: 'api', tier: 'read', destination: 'selected provider', note: 'Plan mode: read/list/search/grep only, enforced at every layer.' },
  { id: 'agent.swarm', label: 'Swarm workers', engine: 'api', tier: 'unattended', destination: 'selected provider', note: 'Parallel YOLO workers; worktree isolation when available, shared-root disclosed otherwise. Manual merge.' },
  { id: 'agent.orchestrator', label: 'Orchestrator stages', engine: 'api', tier: 'supervised', destination: 'selected provider', note: 'Sequential Agent-mode stages; a failed stage stops the pipeline.' },
  { id: 'context.inspect', label: 'Inspect next context', engine: 'api', tier: 'read', destination: 'local only', note: 'Shows exactly what the next run sends, incl. withheld files.' },
  { id: 'memory.manage', label: 'Manage memory', engine: 'api', tier: 'read', destination: 'local only', note: 'Project/user memory CRUD; agent suggestions need human approval.' },
  { id: 'git.review', label: 'Git status & diff', engine: 'api', tier: 'read', destination: 'local only', note: 'Tri-state: unavailable git is disclosed, never read as clean.' },
  { id: 'tests.run', label: 'Run tests/diagnostics', engine: 'api', tier: 'supervised', destination: 'local shell (approved)', note: 'Discovered test command, approval-gated like bash in Agent mode.' },
  // --- CLI engine (headless cmdc) ---
  { id: 'cli.run', label: 'Headless CLI run', engine: 'cli', tier: 'cli-yolo', destination: 'Command Code API via CLI', note: 'Real cmdc NDJSON. Headless writes/shell require --yolo — not per-edit approval parity. Session resume/fork supported.' },
  { id: 'cli.plan', label: 'CLI plan run', engine: 'cli', tier: 'read', destination: 'Command Code API via CLI', note: 'Prefer for read-only planning through the CLI (--plan flags).' },
  { id: 'cli.status', label: 'CLI status/models', engine: 'cli', tier: 'read', destination: 'local only', note: 'Allowlisted read-only subcommands (status/info/whoami/… + --json).' },
  { id: 'cli.mcp', label: 'MCP via CLI', engine: 'cli', tier: 'cli-yolo', destination: 'configured MCP servers', note: 'The CLI (cmdc) speaks MCP natively; the API engine refuses mcp: tools (deny-by-default registry).' },
  { id: 'cli.skills', label: 'Skills via CLI', engine: 'cli', tier: 'cli-yolo', destination: 'local CLI state', note: 'Mutations go through explicit CLI (cmdc) skills commands, never silent UI installs.' },
  // --- Cockpit workflow capabilities (Phase G) ---
  { id: 'usage.summary', label: 'Usage summary', engine: 'api', tier: 'read', destination: 'local only', note: 'Leaf-only usage totals with provenance and budget pause decision.' },
  { id: 'audit.inspect', label: 'Audit inspection', engine: 'api', tier: 'read', destination: 'local only', note: 'Bounded recent cockpit actions/outcomes; never carries prompt bodies, tool output or secrets.' },
  { id: 'workflow.task', label: 'Create task record', engine: 'api', tier: 'supervised', destination: 'local store', note: 'Durable task record only — no model call, no execution.' },
  { id: 'workflow.dispatch', label: 'Dispatch queued tasks', engine: 'api', tier: 'supervised', destination: 'selected provider', note: 'Serial supervised API dispatch (Plan/Agent only). Approvals and staged edits still apply per run.' },
  // --- Not available yet (honest) ---
  { id: 'cli.goal-loop', label: 'CLI /goal and /loop workflows', engine: 'unavailable', tier: 'read', destination: '—', note: 'Interactive CLI workflows; not verified as headless actions. Needs ACP/PTY verification before exposure.' },
  { id: 'cli.tty-slash', label: 'Interactive slash commands', engine: 'unavailable', tier: 'read', destination: '—', note: 'TTY-only surface. No PTY is shipped until Windows lifecycle + security are tested.' },
];

function validateEntry(e) {
  if (!e || typeof e !== 'object') throw new Error('capability entry must be an object');
  if (!e.id || typeof e.id !== 'string') throw new Error('capability requires an id');
  if (!ENGINES.has(e.engine)) throw new Error('capability ' + e.id + ': unknown engine ' + e.engine);
  if (!TIERS.has(e.tier)) throw new Error('capability ' + e.id + ': unknown tier ' + e.tier);
  return {
    id: e.id,
    label: String(e.label || e.id).slice(0, 120),
    engine: e.engine,
    tier: e.tier,
    destination: String(e.destination || '—').slice(0, 120),
    note: String(e.note || '').slice(0, 400),
  };
}

function listCapabilities() {
  return REGISTRY.map(validateEntry);
}

function capabilityFor(id) {
  const found = REGISTRY.find((e) => e.id === id);
  return found ? validateEntry(found) : null;
}

/* Drift guard: a caller-supplied CLI version/flag set can be compared to the
 * capabilities this build was written against. Mismatch => warn (never trust
 * unknown flags silently). Known baseline is cmdc 0.44.x headless NDJSON. */
const KNOWN_CLI_BASELINE = { outputFormats: ['json'], permissionFlags: ['--plan', '--yolo', '--dangerously-skip-permissions', '--permission-mode'] };
function checkDrift(probed) {
  const warnings = [];
  if (!probed || typeof probed !== 'object') return { ok: false, warnings: ['no CLI probe supplied — capability drift cannot be assessed'] };
  if (probed.version && !/^0\.44\./.test(String(probed.version))) {
    warnings.push('CLI version ' + probed.version + ' differs from the verified 0.44.x baseline — re-verify headless flags/events');
  }
  if (Array.isArray(probed.outputFormats)) {
    for (const f of probed.outputFormats) if (!KNOWN_CLI_BASELINE.outputFormats.includes(f)) warnings.push('unverified CLI output format: ' + f);
  }
  return { ok: warnings.length === 0, warnings };
}

module.exports = { TIERS, ENGINES, REGISTRY, KNOWN_CLI_BASELINE, validateEntry, listCapabilities, capabilityFor, checkDrift };
