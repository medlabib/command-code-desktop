//! Usage ledger (Cockpit Phase A): one entry per model invocation (leaf),
//! parent totals derived by summing leaves only (aggregate entries excluded),
//! explicit provenance, never invented pricing, budget check helper.

use crate::jsutil::{js_num, njson, now_ms};
use serde_json::{json, Map, Value};

pub const PROVENANCES: [&str; 4] = ["provider", "cli", "estimated", "mixed"];

#[derive(Debug, Clone, PartialEq)]
pub struct Tokens {
    pub input_tokens: f64,
    pub output_tokens: f64,
    pub cached_input_tokens: f64,
    pub reasoning_tokens: f64,
    pub total_tokens: f64,
}

impl Tokens {
    pub fn to_json(&self) -> Value {
        json!({
            "inputTokens": njson(self.input_tokens),
            "outputTokens": njson(self.output_tokens),
            "cachedInputTokens": njson(self.cached_input_tokens),
            "reasoningTokens": njson(self.reasoning_tokens),
            "totalTokens": njson(self.total_tokens),
        })
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct Cost {
    pub amount: f64,
    pub currency: String,
    pub source: String,
    pub as_of: i64,
}

impl Cost {
    pub fn to_json(&self) -> Value {
        json!({
            "amount": njson(self.amount),
            "currency": self.currency,
            "source": self.source,
            "asOf": self.as_of,
        })
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct UsageEntry {
    pub tokens: Tokens,
    pub duration_ms: Option<f64>,
    pub tool_calls: f64,
    pub test_runs: f64,
    pub provenance: String,
    pub cost: Option<Cost>,
}

impl UsageEntry {
    pub fn to_json(&self) -> Value {
        let mut base = self.tokens.to_json();
        if let Some(obj) = base.as_object_mut() {
            obj.insert(
                "durationMs".into(),
                match self.duration_ms {
                    Some(d) => njson(d),
                    None => Value::Null,
                },
            );
            obj.insert("toolCalls".into(), njson(self.tool_calls));
            obj.insert("testRuns".into(), njson(self.test_runs));
            obj.insert("provenance".into(), Value::String(self.provenance.clone()));
            obj.insert(
                "cost".into(),
                match &self.cost {
                    Some(c) => c.to_json(),
                    None => Value::Null,
                },
            );
        }
        base
    }
}

fn num(v: Option<&Value>) -> f64 {
    let n = js_num(v);
    if n.is_finite() && n > 0.0 {
        n
    } else {
        0.0
    }
}

fn pick(cands: Vec<Option<&Value>>) -> Option<&Value> {
    cands.into_iter().flatten().find(|v| !v.is_null())
}

fn nested<'a>(map: &'a Map<String, Value>, outer: &str, inner: &str) -> Option<&'a Value> {
    map.get(outer)
        .and_then(|v| v.as_object())
        .and_then(|m| m.get(inner))
}

/// Accepts every adapter usage shape and returns a normalized leaf token
/// summary; `None` means "not reported" (never zero).
pub fn normalize_usage(raw: Option<&Value>) -> Option<Tokens> {
    let raw = raw?;
    let map = raw.as_object()?;
    let input_tokens = pick(vec![
        map.get("inputTokens"),
        map.get("prompt_tokens"),
        map.get("input_tokens"),
        map.get("promptTokenCount"),
    ])
    .map(|v| num(Some(v)))
    .unwrap_or(0.0);
    let output_tokens = pick(vec![
        map.get("outputTokens"),
        map.get("completion_tokens"),
        map.get("output_tokens"),
        map.get("candidatesTokenCount"),
    ])
    .map(|v| num(Some(v)))
    .unwrap_or(0.0);
    let cached_input_tokens = pick(vec![
        map.get("cachedInputTokens"),
        nested(map, "input_tokens_details", "cached_tokens"),
        nested(map, "prompt_tokens_details", "cached_tokens"),
        map.get("cached_tokens"),
    ])
    .map(|v| num(Some(v)))
    .unwrap_or(0.0);
    let reasoning_tokens = pick(vec![
        map.get("reasoningTokens"),
        nested(map, "output_tokens_details", "reasoning_tokens"),
        map.get("reasoning_tokens"),
    ])
    .map(|v| num(Some(v)))
    .unwrap_or(0.0);
    let declared_total = pick(vec![
        map.get("totalTokens"),
        map.get("total_tokens"),
        map.get("totalTokenCount"),
    ])
    .map(|v| num(Some(v)))
    .unwrap_or(0.0);
    if input_tokens == 0.0
        && output_tokens == 0.0
        && declared_total == 0.0
        && cached_input_tokens == 0.0
        && reasoning_tokens == 0.0
    {
        return None;
    }
    let total_tokens = if declared_total > 0.0 {
        declared_total
    } else {
        input_tokens + output_tokens
    };
    Some(Tokens {
        input_tokens,
        output_tokens,
        cached_input_tokens,
        reasoning_tokens,
        total_tokens,
    })
}

#[derive(Debug, Clone, Default)]
pub struct MakeEntryOpts<'a> {
    pub provenance: Option<&'a str>,
    pub duration_ms: Option<f64>,
    pub tool_calls: f64,
    pub test_runs: f64,
    pub cost: Option<&'a Value>,
}

/// Stamp a normalized leaf entry. `Ok(None)` = no usage reported; `Err` for a
/// missing/mixed provenance (mixed is a derived sum, never a leaf).
pub fn make_entry(
    raw: Option<&Value>,
    opts: MakeEntryOpts<'_>,
) -> Result<Option<UsageEntry>, String> {
    let Some(tokens) = normalize_usage(raw) else {
        return Ok(None);
    };
    let prov = opts.provenance;
    let allowed = matches!(prov, Some("provider" | "cli" | "estimated"));
    if !allowed || prov == Some("mixed") {
        return Err(format!(
            "usage entry requires a leaf provenance (provider|cli|estimated), got: {}",
            prov.unwrap_or("undefined")
        ));
    }
    let cost = match opts.cost {
        Some(Value::Object(c)) => {
            let amount = js_num(c.get("amount"));
            let currency = c
                .get("currency")
                .map(|v| crate::jsutil::js_string(Some(v)))
                .unwrap_or_default();
            let source = c
                .get("source")
                .map(|v| crate::jsutil::js_string(Some(v)))
                .unwrap_or_default();
            if amount.is_finite() && !currency.is_empty() && !source.is_empty() {
                let as_of = {
                    let n = js_num(c.get("asOf"));
                    if n.is_finite() && n != 0.0 {
                        n as i64
                    } else {
                        now_ms()
                    }
                };
                Some(Cost {
                    amount,
                    currency,
                    source,
                    as_of,
                })
            } else {
                None
            }
        }
        _ => None,
    };
    Ok(Some(UsageEntry {
        tokens,
        duration_ms: opts.duration_ms.map(|d| num(Some(&json!(d)))),
        tool_calls: num(Some(&json!(opts.tool_calls))).floor(),
        test_runs: num(Some(&json!(opts.test_runs))).floor(),
        provenance: prov.unwrap_or("provider").to_string(),
        cost,
    }))
}

/// Sum leaf entries; entries flagged `aggregate: true` are excluded.
pub fn sum_leaves(entries: &[Value]) -> Value {
    let leaves: Vec<&Value> = entries
        .iter()
        .filter(|e| e.get("aggregate") != Some(&Value::Bool(true)))
        .collect();
    let mut input = 0.0;
    let mut output = 0.0;
    let mut cached = 0.0;
    let mut reasoning = 0.0;
    let mut total = 0.0;
    let mut duration = 0.0;
    let mut dur_seen = false;
    let mut tool_calls = 0.0;
    let mut test_runs = 0.0;
    let mut cost: Option<&Value> = None;
    let mut provs: Vec<String> = Vec::new();
    for e in &leaves {
        let n_in = num(e.get("inputTokens"));
        let n_out = num(e.get("outputTokens"));
        input += n_in;
        output += n_out;
        cached += num(e.get("cachedInputTokens"));
        reasoning += num(e.get("reasoningTokens"));
        let nn = num(e.get("totalTokens"));
        total += if nn != 0.0 { nn } else { n_in + n_out };
        if let Some(d) = e.get("durationMs") {
            if !d.is_null() {
                duration += num(Some(d));
                dur_seen = true;
            }
        }
        tool_calls += num(e.get("toolCalls"));
        test_runs += num(e.get("testRuns"));
        if let Some(p) = e.get("provenance") {
            if let Some(s) = p.as_str() {
                if !s.is_empty() && !provs.iter().any(|x| x == s) {
                    provs.push(s.to_string());
                }
            }
        }
        if cost.is_none() {
            if let Some(c) = e.get("cost") {
                if c.is_object() {
                    cost = Some(c);
                }
            }
        }
    }
    let provenance = match provs.len() {
        0 => Value::Null,
        1 => Value::String(provs[0].clone()),
        _ => Value::String("mixed".into()),
    };
    json!({
        "inputTokens": njson(input),
        "outputTokens": njson(output),
        "cachedInputTokens": njson(cached),
        "reasoningTokens": njson(reasoning),
        "totalTokens": njson(total),
        "durationMs": if dur_seen { njson(duration) } else { Value::Null },
        "toolCalls": njson(tool_calls),
        "testRuns": njson(test_runs),
        "cost": cost.cloned().unwrap_or(Value::Null),
        "provenance": provenance,
        "leaves": leaves.len(),
    })
}

/// Budget check against a total token count. A missing/non-positive threshold
/// never blocks; over true means "pause for confirmation".
pub fn check_budget(total_tokens: f64, threshold_tokens: Option<f64>) -> Value {
    let t = if total_tokens.is_finite() {
        total_tokens
    } else {
        0.0
    };
    match threshold_tokens {
        Some(l) if l.is_finite() && l > 0.0 => json!({
            "over": t > l,
            "totalTokens": njson(t),
            "thresholdTokens": njson(l),
        }),
        _ => json!({
            "over": false,
            "totalTokens": njson(t),
            "thresholdTokens": Value::Null,
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn aggregate_never_double_counts() {
        let a = make_entry(
            Some(&json!({ "prompt_tokens": 10, "completion_tokens": 5 })),
            MakeEntryOpts {
                provenance: Some("provider"),
                duration_ms: Some(100.0),
                ..Default::default()
            },
        )
        .unwrap()
        .unwrap();
        let b = make_entry(
            Some(&json!({ "input_tokens": 20, "output_tokens": 5 })),
            MakeEntryOpts {
                provenance: Some("cli"),
                duration_ms: Some(200.0),
                ..Default::default()
            },
        )
        .unwrap()
        .unwrap();
        let leaves = vec![a.to_json(), b.to_json()];
        let agg = sum_leaves(&leaves);
        let mut agg_entry = agg.as_object().cloned().unwrap();
        agg_entry.insert("aggregate".into(), Value::Bool(true));
        let with_agg = sum_leaves(&[a.to_json(), b.to_json(), Value::Object(agg_entry)]);
        assert_eq!(with_agg["totalTokens"], json!(40));
        assert_eq!(with_agg["provenance"], json!("mixed"));
        assert_eq!(with_agg["leaves"], json!(2));
    }

    #[test]
    fn unknown_pricing_stays_null_and_mixed_is_not_a_leaf() {
        let e = make_entry(
            Some(&json!({ "prompt_tokens": 1 })),
            MakeEntryOpts {
                provenance: Some("cli"),
                ..Default::default()
            },
        )
        .unwrap()
        .unwrap();
        assert_eq!(e.cost, None);
        assert!(make_entry(
            Some(&json!({ "prompt_tokens": 1 })),
            MakeEntryOpts {
                provenance: Some("mixed"),
                ..Default::default()
            }
        )
        .is_err());
        assert!(normalize_usage(Some(&json!({}))).is_none());
    }
}
