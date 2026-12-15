//! Server-owned capability registry (Cockpit Phase A/G).
//! Values mirror the original registry and are verified against recorded cases.

use serde_json::{json, Value};

#[derive(Debug, Clone)]
pub struct Capability {
    pub id: &'static str,
    pub label: &'static str,
    pub engine: &'static str,
    pub tier: &'static str,
    pub destination: &'static str,
    pub note: &'static str,
}

impl Capability {
    pub fn to_json(&self) -> Value {
        json!({
            "id": self.id, "label": self.label, "engine": self.engine,
            "tier": self.tier, "destination": self.destination, "note": self.note
        })
    }
}

pub const TIERS: [&str; 4] = ["read", "supervised", "unattended", "cli-yolo"];
pub const ENGINES: [&str; 3] = ["api", "cli", "unavailable"];

pub const KNOWN_CLI_BASELINE_VERSION: &str = "0.44.x";
pub const KNOWN_CLI_OUTPUT_FORMATS: [&str; 1] = ["json"];
pub const KNOWN_CLI_PERMISSION_FLAGS: [&str; 4] = [
    "--plan",
    "--yolo",
    "--dangerously-skip-permissions",
    "--permission-mode",
];

pub const REGISTRY: &[Capability] = &[
    Capability { id: "agent.run", label: "Run agent task", engine: "api", tier: "supervised", destination: "selected provider", note: "App-owned loop: context → staged edits → approvals → verify." },
    Capability { id: "agent.plan", label: "Plan (read-only)", engine: "api", tier: "read", destination: "selected provider", note: "Plan mode: read/list/search/grep only, enforced at every layer." },
    Capability { id: "agent.swarm", label: "Swarm workers", engine: "api", tier: "unattended", destination: "selected provider", note: "Parallel YOLO workers; worktree isolation when available, shared-root disclosed otherwise. Manual merge." },
    Capability { id: "agent.orchestrator", label: "Orchestrator stages", engine: "api", tier: "supervised", destination: "selected provider", note: "Sequential Agent-mode stages; a failed stage stops the pipeline." },
    Capability { id: "context.inspect", label: "Inspect next context", engine: "api", tier: "read", destination: "local only", note: "Shows exactly what the next run sends, incl. withheld files." },
    Capability { id: "memory.manage", label: "Manage memory", engine: "api", tier: "read", destination: "local only", note: "Project/user memory CRUD; agent suggestions need human approval." },
    Capability { id: "git.review", label: "Git status & diff", engine: "api", tier: "read", destination: "local only", note: "Tri-state: unavailable git is disclosed, never read as clean." },
    Capability { id: "tests.run", label: "Run tests/diagnostics", engine: "api", tier: "supervised", destination: "local shell (approved)", note: "Discovered test command, approval-gated like bash in Agent mode." },
    Capability { id: "cli.run", label: "Headless CLI run", engine: "cli", tier: "cli-yolo", destination: "Command Code API via CLI", note: "Real cmdc NDJSON. Headless writes/shell require --yolo — not per-edit approval parity. Session resume/fork supported." },
    Capability { id: "cli.plan", label: "CLI plan run", engine: "cli", tier: "read", destination: "Command Code API via CLI", note: "Prefer for read-only planning through the CLI (--plan flags)." },
    Capability { id: "cli.status", label: "CLI status/models", engine: "cli", tier: "read", destination: "local only", note: "Allowlisted read-only subcommands (status/info/whoami/… + --json)." },
    Capability { id: "cli.mcp", label: "MCP via CLI", engine: "cli", tier: "cli-yolo", destination: "configured MCP servers", note: "The CLI (cmdc) speaks MCP natively; the API engine refuses mcp: tools (deny-by-default registry)." },
    Capability { id: "cli.skills", label: "Skills via CLI", engine: "cli", tier: "cli-yolo", destination: "local CLI state", note: "Mutations go through explicit CLI (cmdc) skills commands, never silent UI installs." },
    Capability { id: "usage.summary", label: "Usage summary", engine: "api", tier: "read", destination: "local only", note: "Leaf-only usage totals with provenance and budget pause decision." },
    Capability { id: "audit.inspect", label: "Audit inspection", engine: "api", tier: "read", destination: "local only", note: "Bounded recent cockpit actions/outcomes; never carries prompt bodies, tool output or secrets." },
    Capability { id: "workflow.task", label: "Create task record", engine: "api", tier: "supervised", destination: "local store", note: "Durable task record only — no model call, no execution." },
    Capability { id: "workflow.dispatch", label: "Dispatch queued tasks", engine: "api", tier: "supervised", destination: "selected provider", note: "Serial supervised API dispatch (Plan/Agent only). Approvals and staged edits still apply per run." },
    Capability { id: "cli.goal-loop", label: "CLI /goal and /loop workflows", engine: "unavailable", tier: "read", destination: "—", note: "Interactive CLI workflows; not verified as headless actions. Needs ACP/PTY verification before exposure." },
    Capability { id: "cli.tty-slash", label: "Interactive slash commands", engine: "unavailable", tier: "read", destination: "—", note: "TTY-only surface. No PTY is shipped until Windows lifecycle + security are tested." },
];

pub fn list_capabilities() -> Vec<Capability> {
    REGISTRY.to_vec()
}

pub fn capability_for(id: &str) -> Option<Capability> {
    REGISTRY.iter().find(|c| c.id == id).cloned()
}

pub fn is_known_engine(e: &str) -> bool {
    ENGINES.contains(&e)
}

pub fn is_known_tier(t: &str) -> bool {
    TIERS.contains(&t)
}

/// Compare a CLI probe (version / outputFormats) with the verified baseline.
/// No probe => cannot assess (warnings, ok=false), never silently trusted.
pub fn check_drift(probed: Option<&Value>) -> Value {
    let warnings: Vec<String> = Vec::new();
    let Some(probe) = probed else {
        return json!({ "ok": false, "warnings": ["no CLI probe supplied — capability drift cannot be assessed"] });
    };
    if probe.is_null() || !(probe.is_object() || probe.is_array()) {
        return json!({ "ok": false, "warnings": ["no CLI probe supplied — capability drift cannot be assessed"] });
    }
    let mut warnings = warnings;
    let check_warnings = |warnings: &mut Vec<String>| {
        if let Some(Value::String(version)) = probe.get("version") {
            if !version.is_empty() && !version.starts_with("0.44.") {
                warnings.push(format!("CLI version {} differs from the verified 0.44.x baseline — re-verify headless flags/events", version));
            }
        }
        if let Some(Value::Array(formats)) = probe.get("outputFormats") {
            for f in formats {
                if let Value::String(fs) = f {
                    if !KNOWN_CLI_OUTPUT_FORMATS.contains(&fs.as_str()) {
                        warnings.push(format!("unverified CLI output format: {}", fs));
                    }
                }
            }
        }
    };
    check_warnings(&mut warnings);
    json!({ "ok": warnings.is_empty(), "warnings": warnings })
}
