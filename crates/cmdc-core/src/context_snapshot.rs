//! Immutable, redacted context snapshot projection (Cockpit Phase D).
//! Only provenance/sizes/ids are kept — never prompt bodies, memory previews
//! or absolute workspace paths; token shapes are scrubbed.

use crate::jsutil::{cap_str, js_string, njson, opt_num};
use crate::secrets::scrub_secrets;
use serde_json::{json, Map, Value};

fn nonneg(v: Option<&Value>) -> f64 {
    let n = opt_num(v);
    if n.is_finite() && n >= 0.0 {
        n
    } else {
        0.0
    }
}

fn posix_basename(s: &str) -> &str {
    match s.rfind('/') {
        Some(i) => &s[i + 1..],
        None => s,
    }
}

/// Reduce a path to workspace-relative / basename; never leaks absolute roots.
pub fn safe_path(root: Option<&str>, p: Option<&Value>) -> Option<String> {
    let p = p?;
    if p.is_null() {
        return None;
    }
    let raw = js_string(Some(p));
    if raw.is_empty() {
        return None;
    }
    let norm = raw.replace('\\', "/");
    let Some(root) = root else {
        return Some(scrub_secrets(posix_basename(&norm)));
    };
    if root.is_empty() {
        return Some(scrub_secrets(posix_basename(&norm)));
    }
    let root_norm = root.replace('\\', "/").trim_end_matches('/').to_string();
    if norm == root_norm {
        return Some("<workspace>".into());
    }
    if norm.starts_with(&(root_norm.clone() + "/")) {
        return Some(scrub_secrets(&norm[root_norm.len() + 1..]));
    }
    Some(scrub_secrets(posix_basename(&norm)))
}

/// Deterministic, redacted projection of a context-build inspect payload.
pub fn redact_inspect(inspect: &Value, root: Option<&str>) -> Value {
    let empty = Map::new();
    let src = inspect.as_object().unwrap_or(&empty);
    let sections: Vec<Value> = match src.get("sections").and_then(|s| s.as_array()) {
        Some(arr) => arr
            .iter()
            .take(64)
            .map(|s| {
                let so = s.as_object();
                let get = |k: &str| so.and_then(|m| m.get(k));
                let kind = cap_str(&js_string(get("kind")), 40);
                let title_val = get("title");
                let title: Value = match safe_path(root, title_val) {
                    Some(sp) if !sp.is_empty() => Value::String(sp),
                    _ => {
                        let t = cap_str(&js_string(title_val), 120);
                        if t.is_empty() {
                            Value::Null
                        } else {
                            Value::String(t)
                        }
                    }
                };
                let items_count = get("items")
                    .and_then(|i| i.as_array())
                    .map(|a| a.len())
                    .unwrap_or(0);
                json!({
                    "kind": kind,
                    "title": title,
                    "tokens": njson(nonneg(get("tokens"))),
                    "bytes": njson(nonneg(get("bytes"))),
                    "itemsCount": items_count,
                })
            })
            .collect(),
        None => vec![],
    };
    let excluded: Vec<Value> = match src.get("excluded").and_then(|e| e.as_array()) {
        Some(arr) => arr
            .iter()
            .take(40)
            .map(|e| {
                let eo = e.as_object();
                let get = |k: &str| eo.and_then(|m| m.get(k));
                let path: Value = match safe_path(root, get("path")) {
                    Some(p) => Value::String(p),
                    None => Value::Null,
                };
                json!({ "path": path, "reason": cap_str(&js_string(get("reason")), 200) })
            })
            .collect(),
        None => vec![],
    };
    let truncated: Vec<Value> = match src.get("truncated").and_then(|t| t.as_array()) {
        Some(arr) => arr
            .iter()
            .take(40)
            .map(|t| match safe_path(root, Some(t)) {
                Some(sp) => Value::String(sp),
                None => Value::String(cap_str(&js_string(Some(t)), 200)),
            })
            .collect(),
        None => vec![],
    };
    let instructions: Vec<Value> = match src.get("instructions").and_then(|i| i.as_array()) {
        Some(arr) => arr
            .iter()
            .take(40)
            .map(|i| match safe_path(root, Some(i)) {
                Some(sp) => Value::String(sp),
                None => Value::Null,
            })
            .collect(),
        None => vec![],
    };
    let memory_items: Vec<Value> = match src.get("memoryItems").and_then(|m| m.as_array()) {
        Some(arr) => arr
            .iter()
            .take(40)
            .map(|m| {
                let mo = m.as_object();
                let get = |k: &str| mo.and_then(|x| x.get(k));
                let score: Value = {
                    let n = opt_num(get("score"));
                    if n.is_finite() {
                        njson(n)
                    } else {
                        Value::Null
                    }
                };
                json!({
                    "id": cap_str(&js_string(get("id")), 120),
                    "scope": cap_str(&js_string(get("scope")), 20),
                    "score": score,
                })
            })
            .collect(),
        None => vec![],
    };
    let hist = src.get("historyMessages");
    let history = json!({
        "messages": njson(nonneg(hist)),
        "dropped": njson(nonneg(src.get("historyDropped"))),
        "summaryIncluded": src.get("historySummaryIncluded").and_then(|b| b.as_bool()).unwrap_or(false),
    });
    json!({
        "budgetTokens": njson(nonneg(src.get("budgetTokens"))),
        "estimatedTokens": njson(nonneg(src.get("estimatedTokens"))),
        "overBudget": src.get("overBudget").and_then(|b| b.as_bool()).unwrap_or(false),
        "sections": sections,
        "excluded": excluded,
        "truncated": truncated,
        "instructions": instructions,
        "memoryItems": memory_items,
        "history": history,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redacts_paths_and_previews() {
        let inspect = json!({
            "budgetTokens": 100, "estimatedTokens": 10, "overBudget": false,
            "sections": [{ "kind": "open-file", "title": "C:/ws/demo/src/app.js", "tokens": 5, "bytes": 20 }],
            "excluded": [{ "path": "C:/ws/demo/.env", "reason": "sensitive" }],
            "memoryItems": [{ "id": "m1", "scope": "project", "score": 2, "preview": "sk-abcdefghijklmnopqrstuvwx" }],
        });
        let out = redact_inspect(&inspect, Some("C:/ws/demo"));
        let s = serde_json::to_string(&out).unwrap();
        assert!(
            !s.contains("C:/ws/demo"),
            "absolute root never stored: {}",
            s
        );
        assert!(s.contains("src/app.js"));
        assert_eq!(out["sections"][0]["title"], json!("src/app.js"));
        assert_eq!(out["excluded"][0]["path"], json!(".env"));
        assert_eq!(out["memoryItems"][0].as_object().unwrap().len(), 3);
    }
}
