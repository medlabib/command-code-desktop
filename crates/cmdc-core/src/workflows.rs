//! Typed workflow registry (Cockpit Phase G): explicit, validated operations
//! behind the Cockpit palette — never an arbitrary slash-string passthrough.

use crate::capabilities::capability_for;
use crate::jsutil::{js_len, njson};
use serde_json::{json, Map, Value};

#[derive(Debug, Clone, Copy)]
pub enum InputSpec {
    Str {
        required: bool,
        max: usize,
        enum_vals: Option<&'static [&'static str]>,
    },
    Num {
        required: bool,
    },
    Arr {
        required: bool,
        max: usize,
        of_string: bool,
    },
}

#[derive(Debug, Clone, Copy)]
pub struct WorkflowDef {
    pub id: &'static str,
    pub label: &'static str,
    pub description: &'static str,
    pub capability: &'static str,
    pub mutates: bool,
    pub inputs: &'static [(&'static str, InputSpec)],
}

const RUNNABLE_ENGINES: [&str; 1] = ["api"];

pub const WORKFLOWS: &[WorkflowDef] = &[
    WorkflowDef {
        id: "context.inspect",
        label: "Inspect next context",
        description: "Shows exactly what a run would send: sections, withheld files, memory ids, history range.",
        capability: "context.inspect",
        mutates: false,
        inputs: &[
            ("prompt", InputSpec::Str { required: false, max: 8000, enum_vals: None }),
            ("file", InputSpec::Str { required: false, max: 400, enum_vals: None }),
        ],
    },
    WorkflowDef {
        id: "memory.search",
        label: "Search memory",
        description: "Lexical memory v2 retrieval with explainable scores and abstention.",
        capability: "memory.manage",
        mutates: false,
        inputs: &[
            ("q", InputSpec::Str { required: true, max: 500, enum_vals: None }),
            ("limit", InputSpec::Num { required: false }),
        ],
    },
    WorkflowDef {
        id: "git.review",
        label: "Review working tree",
        description: "Git status/diff tri-state: unavailable git is disclosed, never shown as clean.",
        capability: "git.review",
        mutates: false,
        inputs: &[],
    },
    WorkflowDef {
        id: "usage.summary",
        label: "Summarize usage",
        description: "Leaf-only usage totals with provenance and budget pause decision.",
        capability: "usage.summary",
        mutates: false,
        inputs: &[
            ("taskId", InputSpec::Str { required: false, max: 128, enum_vals: None }),
            ("runId", InputSpec::Str { required: false, max: 128, enum_vals: None }),
        ],
    },
    WorkflowDef {
        id: "audit.recent",
        label: "Recent audit",
        description: "Bounded recent cockpit actions and outcomes.",
        capability: "audit.inspect",
        mutates: false,
        inputs: &[
            ("limit", InputSpec::Num { required: false }),
            ("kind", InputSpec::Str { required: false, max: 60, enum_vals: None }),
        ],
    },
    WorkflowDef {
        id: "task.create",
        label: "Create task",
        description: "Create one durable task record (no model call).",
        capability: "workflow.task",
        mutates: true,
        inputs: &[
            ("goal", InputSpec::Str { required: true, max: 8000, enum_vals: None }),
            ("title", InputSpec::Str { required: false, max: 200, enum_vals: None }),
        ],
    },
    WorkflowDef {
        id: "task.dispatch",
        label: "Dispatch queued tasks",
        description: "Queue tasks for serial supervised API dispatch (Plan/Agent/Swarm/Orchestrator; approvals and staged edits still apply).",
        capability: "workflow.dispatch",
        mutates: true,
        inputs: &[
            ("taskIds", InputSpec::Arr { required: true, max: 64, of_string: true }),
            ("mode", InputSpec::Str { required: false, max: 1000, enum_vals: Some(&["plan", "agent", "swarm", "orchestrator"]) }),
        ],
    },
];

pub fn get_workflow(id: &str) -> Option<&'static WorkflowDef> {
    WORKFLOWS.iter().find(|w| w.id == id)
}

fn is_missing(v: Option<&Value>) -> bool {
    match v {
        None | Some(Value::Null) => true,
        Some(Value::String(s)) if s.is_empty() => true,
        _ => false,
    }
}

/// Validate and normalize workflow inputs. Errors name the workflow/input.
pub fn validate_inputs(wf: &WorkflowDef, raw: &Value) -> Result<Value, String> {
    let empty = Map::new();
    let input = raw.as_object().unwrap_or(&empty);
    let mut out = Map::new();
    for (name, spec) in wf.inputs {
        let v = input.get(*name);
        if is_missing(v) {
            if spec_required(spec) {
                return Err(format!(
                    "workflow {}: input \"{}\" is required",
                    wf.id, name
                ));
            }
            continue;
        }
        let v = v.expect("non-missing");
        match spec {
            InputSpec::Str { max, enum_vals, .. } => {
                let Value::String(s) = v else {
                    return Err(format!(
                        "workflow {}: input \"{}\" must be a string",
                        wf.id, name
                    ));
                };
                if let Some(vals) = enum_vals {
                    if !vals.contains(&s.as_str()) {
                        return Err(format!(
                            "workflow {}: input \"{}\" must be one of {}",
                            wf.id,
                            name,
                            vals.join(", ")
                        ));
                    }
                }
                let limit = if *max == 0 { 1000 } else { *max };
                if js_len(s) > limit {
                    return Err(format!(
                        "workflow {}: input \"{}\" exceeds {} chars",
                        wf.id, name, limit
                    ));
                }
                out.insert((*name).to_string(), v.clone());
            }
            InputSpec::Num { .. } => {
                let n = crate::jsutil::js_num(Some(v));
                if !n.is_finite() {
                    return Err(format!(
                        "workflow {}: input \"{}\" must be a number",
                        wf.id, name
                    ));
                }
                out.insert((*name).to_string(), njson(n));
            }
            InputSpec::Arr { max, of_string, .. } => {
                let Value::Array(items) = v else {
                    return Err(format!(
                        "workflow {}: input \"{}\" must be an array",
                        wf.id, name
                    ));
                };
                let limit = if *max == 0 { 64 } else { *max };
                if items.len() > limit {
                    return Err(format!(
                        "workflow {}: input \"{}\" exceeds {} items",
                        wf.id, name, limit
                    ));
                }
                if *of_string
                    && items.iter().any(|x| match x {
                        Value::String(s) => s.is_empty() || s.len() > 200,
                        _ => true,
                    })
                {
                    return Err(format!(
                        "workflow {}: input \"{}\" items must be short strings",
                        wf.id, name
                    ));
                }
                out.insert((*name).to_string(), v.clone());
            }
        }
    }
    Ok(Value::Object(out))
}

fn spec_required(spec: &InputSpec) -> bool {
    match spec {
        InputSpec::Str { required, .. }
        | InputSpec::Num { required }
        | InputSpec::Arr { required, .. } => *required,
    }
}

fn inputs_to_json(wf: &WorkflowDef) -> Value {
    let mut map = Map::new();
    for (name, spec) in wf.inputs {
        let v = match spec {
            InputSpec::Str {
                required,
                max,
                enum_vals,
            } => {
                let mut o = Map::new();
                o.insert("type".into(), json!("string"));
                o.insert("required".into(), json!(required));
                o.insert("max".into(), json!(max));
                if let Some(vals) = enum_vals {
                    o.insert("enum".into(), json!(vals));
                }
                Value::Object(o)
            }
            InputSpec::Num { required } => {
                json!({ "type": "number", "required": required })
            }
            InputSpec::Arr {
                required,
                max,
                of_string,
            } => {
                let mut o = Map::new();
                o.insert("type".into(), json!("array"));
                o.insert("required".into(), json!(required));
                o.insert("max".into(), json!(max));
                if *of_string {
                    o.insert("of".into(), json!("string"));
                }
                Value::Object(o)
            }
        };
        map.insert((*name).to_string(), v);
    }
    Value::Object(map)
}

/// Honest description of a workflow derived from the capability registry.
pub fn describe(wf: &WorkflowDef) -> Value {
    let cap = capability_for(wf.capability);
    let engine = cap.as_ref().map(|c| c.engine).unwrap_or("unavailable");
    let tier = cap.as_ref().map(|c| c.tier).unwrap_or("read");
    let destination = cap.as_ref().map(|c| c.destination).unwrap_or("—");
    let runnable = cap.is_some() && RUNNABLE_ENGINES.contains(&engine);
    let reason: Value = if runnable {
        Value::Null
    } else if let Some(c) = &cap {
        if c.engine == "unavailable" {
            json!("capability is unavailable in this build (interactive/TTY workflows need ACP/PTY verification)")
        } else {
            json!(format!(
                "capability runs only through the {} surface",
                c.engine
            ))
        }
    } else {
        json!("capability missing from the registry")
    };
    json!({
        "id": wf.id,
        "label": wf.label,
        "description": wf.description,
        "capability": wf.capability,
        "capabilityLabel": cap.as_ref().map(|c| c.label).unwrap_or(wf.capability),
        "engine": engine,
        "tier": tier,
        "destination": destination,
        "mutates": wf.mutates,
        "runnable": runnable,
        "reason": reason,
        "inputs": inputs_to_json(wf),
    })
}

pub fn list_workflows() -> Vec<Value> {
    WORKFLOWS.iter().map(describe).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validation_and_runnability() {
        let wf = get_workflow("task.create").unwrap();
        assert!(validate_inputs(wf, &json!({})).is_err());
        assert!(validate_inputs(wf, &json!({ "goal": "g" })).is_ok());
        let wf = get_workflow("task.dispatch").unwrap();
        assert!(validate_inputs(wf, &json!({ "taskIds": "a" })).is_err());
        assert!(validate_inputs(wf, &json!({ "taskIds": ["a"], "mode": "yolo" })).is_err());
        assert!(validate_inputs(wf, &json!({ "taskIds": ["a"], "mode": "swarm" })).is_ok());
    }

    #[test]
    fn workflow_list_is_honest() {
        let list = list_workflows();
        assert_eq!(list.len(), 7);
        for w in &list {
            assert_eq!(w["engine"], json!("api"));
            assert_eq!(w["runnable"], json!(true));
        }
    }
}
