//! Replay of recorded behavior from the original JavaScript implementation
//! (rust-anything methodology: record first, replay the same inputs against
//! the Rust port). The fixture was produced by `record.js` against the old
//! server modules before they were removed from this workspace.

use cmdc_core::capabilities::{check_drift, list_capabilities};
use cmdc_core::context_snapshot::redact_inspect;
use cmdc_core::memory_index::{build_index, score_corpus, score_indexed, MemoryDoc};
use cmdc_core::memory_index::{retrieve, RetrieveOpts};
use cmdc_core::secrets::{matches_secret, scrub_secrets};
use cmdc_core::tasks::{
    blocked_tasks, correlate, ready_tasks, validate_plan, validate_run_record, validate_task,
};
use cmdc_core::usage::{check_budget, make_entry, normalize_usage, sum_leaves, MakeEntryOpts};
use cmdc_core::workflows::{get_workflow, list_workflows, validate_inputs};
use serde_json::{json, Value};

fn fixture() -> Value {
    serde_json::from_str(include_str!("fixtures/recorded.json")).expect("recorded fixture")
}

fn close(a: &Value, b: &Value, tol: f64) -> bool {
    match (a, b) {
        (Value::Number(x), Value::Number(y)) => {
            let (x, y) = (x.as_f64().unwrap_or(0.0), y.as_f64().unwrap_or(0.0));
            (x - y).abs() <= tol
        }
        (Value::Array(x), Value::Array(y)) => {
            x.len() == y.len() && x.iter().zip(y.iter()).all(|(a, b)| close(a, b, tol))
        }
        (Value::Object(x), Value::Object(y)) => {
            x.len() == y.len()
                && x.iter()
                    .all(|(k, v)| y.get(k).map(|w| close(v, w, tol)).unwrap_or(false))
        }
        _ => a == b,
    }
}

#[track_caller]
fn assert_close(actual: &Value, expected: &Value, label: &str) {
    if !close(actual, expected, 0.001) {
        panic!(
            "{}\n  actual:   {}\n  expected: {}",
            label,
            serde_json::to_string(actual).unwrap(),
            serde_json::to_string(expected).unwrap()
        );
    }
}

fn strip(mut v: Value, key: &str) -> Value {
    if let Some(o) = v.as_object_mut() {
        o.remove(key);
    }
    v
}

#[test]
fn usage_ledger_replays_recorded_cases() {
    let rec = fixture();
    let u = &rec["usage"];

    for (i, case) in u["normalize"].as_array().unwrap().iter().enumerate() {
        let got = normalize_usage(Some(&case["input"]))
            .map(|t| t.to_json())
            .unwrap_or(Value::Null);
        assert_close(&got, &case["expected"], &format!("normalize[{}]", i));
    }
    assert_eq!(normalize_usage(None), None);

    for (i, case) in u["makeEntry"].as_array().unwrap().iter().enumerate() {
        let opts_v = &case["opts"];
        let opts = MakeEntryOpts {
            provenance: opts_v.get("provenance").and_then(|p| p.as_str()),
            duration_ms: opts_v.get("durationMs").and_then(|d| d.as_f64()),
            tool_calls: opts_v
                .get("toolCalls")
                .and_then(|d| d.as_f64())
                .unwrap_or(0.0),
            test_runs: opts_v
                .get("testRuns")
                .and_then(|d| d.as_f64())
                .unwrap_or(0.0),
            cost: opts_v.get("cost"),
        };
        let got = make_entry(Some(&case["input"]), opts)
            .unwrap()
            .expect("entry")
            .to_json();
        assert_close(&got, &case["expected"], &format!("makeEntry[{}]", i));
    }

    for (i, case) in u["makeEntryInvalid"].as_array().unwrap().iter().enumerate() {
        let opts_v = &case["opts"];
        let res = make_entry(
            Some(&case["input"]),
            MakeEntryOpts {
                provenance: opts_v.get("provenance").and_then(|p| p.as_str()),
                ..Default::default()
            },
        );
        assert!(res.is_err(), "makeEntryInvalid[{}] should be an error", i);
    }

    // Rebuild the exact leaves the recorder used, then compare sums.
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
            tool_calls: 2.0,
            ..Default::default()
        },
    )
    .unwrap()
    .unwrap();
    let leaves = vec![a.to_json(), b.to_json()];
    let sum = sum_leaves(&leaves);
    assert_close(&sum, &u["sumLeaves"]["leaves"], "sumLeaves.leaves");
    let mut agg = sum.clone();
    agg.as_object_mut()
        .unwrap()
        .insert("aggregate".into(), Value::Bool(true));
    assert_close(
        &sum_leaves(&[a.to_json(), b.to_json(), agg.clone()]),
        &u["sumLeaves"]["withAggregate"],
        "sumLeaves.withAggregate",
    );
    assert_close(
        &sum_leaves(&[a.to_json()]),
        &u["sumLeaves"]["single"],
        "sumLeaves.single",
    );
    assert_close(
        &sum_leaves(&[]),
        &u["sumLeaves"]["empty"],
        "sumLeaves.empty",
    );
    assert_close(
        &sum_leaves(&[agg]),
        &u["sumLeaves"]["aggregateOnly"],
        "sumLeaves.aggregateOnly",
    );

    for (i, case) in u["checkBudget"].as_array().unwrap().iter().enumerate() {
        let total = case["total"]["totalTokens"].as_f64().unwrap();
        let limit = match &case["limit"] {
            Value::Number(n) => Some(n.as_f64().unwrap()),
            _ => None,
        };
        assert_close(
            &check_budget(total, limit),
            &case["expected"],
            &format!("checkBudget[{}]", i),
        );
    }
}

#[test]
fn task_and_run_contracts_replay_recorded_cases() {
    let rec = fixture();
    let t = &rec["tasks"];

    for (i, case) in t["validateTask"].as_array().unwrap().iter().enumerate() {
        let res = validate_task(&case["input"], None);
        match (res, case["result"]["ok"].as_bool().unwrap()) {
            (Ok(v), true) => {
                let v = strip(strip(v, "updatedAt"), "createdAt");
                let exp = case["result"]["value"].as_object().unwrap();
                let mut exp = exp.clone();
                if !case["input"]
                    .get("createdAt")
                    .map(|c| c.is_number())
                    .unwrap_or(false)
                {
                    exp.remove("createdAt");
                }
                let exp = Value::Object(exp);
                assert_close(&v, &exp, &format!("validateTask[{}]", i));
            }
            (Err(_), false) => {}
            (other, expected_ok) => panic!(
                "validateTask[{}]: expected ok={}, got {:?}",
                i, expected_ok, other
            ),
        }
    }

    for (i, case) in t["validatePlan"].as_array().unwrap().iter().enumerate() {
        let res = validate_plan(&case["input"], None);
        match (res, case["result"]["ok"].as_bool().unwrap()) {
            (Ok(list), true) => {
                let stripped: Vec<Value> =
                    list.into_iter().map(|v| strip(v, "updatedAt")).collect();
                assert_close(
                    &Value::Array(stripped),
                    &case["result"]["value"],
                    &format!("validatePlan[{}]", i),
                );
            }
            (Err(_), false) => {}
            (other, expected_ok) => panic!(
                "validatePlan[{}]: expected ok={}, got {:?}",
                i, expected_ok, other
            ),
        }
    }

    for (i, case) in t["validateRunRecord"]
        .as_array()
        .unwrap()
        .iter()
        .enumerate()
    {
        let res = validate_run_record(&case["input"]);
        match (res, case["result"]["ok"].as_bool().unwrap()) {
            (Ok(v), true) => assert_close(
                &v,
                &case["result"]["value"],
                &format!("validateRunRecord[{}]", i),
            ),
            (Err(_), false) => {}
            (other, expected_ok) => panic!(
                "validateRunRecord[{}]: expected ok={}, got {:?}",
                i, expected_ok, other
            ),
        }
    }

    let rb = &t["readyBlocked"];
    let list = rb["input"].as_array().unwrap();
    assert_eq!(json!(ready_tasks(list)), rb["ready"], "readyTasks order");
    assert_eq!(json!(blocked_tasks(list)), rb["blocked"], "blockedTasks");

    let corr = correlate(
        &t["correlate"]["input"],
        Some("t1"),
        Some("r1"),
        Some("s1"),
        None,
        None,
        None,
    )
    .unwrap();
    assert_eq!(corr["taskId"], json!("t1"));
    assert_eq!(corr["runId"], json!("r1"));
    assert_eq!(corr["sessionId"], json!("s1"));
    assert_eq!(corr["source"], json!("scheduler"));
    assert_eq!(corr["extra"], json!(1));
    assert!(corr["eventId"].as_str().unwrap().starts_with("evt-"));
}

#[test]
fn capability_registry_and_drift_replay_recorded_cases() {
    let rec = fixture();
    let list: Vec<Value> = list_capabilities().iter().map(|c| c.to_json()).collect();
    assert_close(
        &Value::Array(list),
        &rec["capabilities"]["list"],
        "capabilities.list",
    );
    for (i, case) in rec["capabilities"]["drift"]
        .as_array()
        .unwrap()
        .iter()
        .enumerate()
    {
        let probe = if case["probe"].is_null() {
            None
        } else {
            Some(&case["probe"])
        };
        assert_close(
            &check_drift(probe),
            &case["expected"],
            &format!("checkDrift[{}]", i),
        );
    }
}

#[test]
fn workflow_registry_and_validation_replay_recorded_cases() {
    let rec = fixture();
    let w = &rec["workflows"];
    let actual_list: Vec<Value> = list_workflows()
        .into_iter()
        .map(|x| {
            json!({
                "id": x["id"], "runnable": x["runnable"], "engine": x["engine"],
                "tier": x["tier"], "mutates": x["mutates"], "capability": x["capability"]
            })
        })
        .collect();
    assert_close(&Value::Array(actual_list), &w["list"], "workflows.list");
    for (i, case) in w["validate"].as_array().unwrap().iter().enumerate() {
        let id = case["id"].as_str().unwrap();
        let def = get_workflow(id).expect("workflow exists");
        let res = validate_inputs(def, &case["inputs"]);
        match (res, case["result"]["ok"].as_bool().unwrap()) {
            (Ok(v), true) => assert_close(
                &v,
                &case["result"]["value"],
                &format!("workflow validate[{}]", i),
            ),
            (Err(_), false) => {}
            (other, expected_ok) => panic!(
                "workflow validate[{}]: expected ok={}, got {:?}",
                i, expected_ok, other
            ),
        }
    }
}

#[test]
fn memory_retrieval_replays_recorded_cases() {
    let rec = fixture();
    let m = &rec["memoryIndex"];
    let now = m["now"].as_i64().unwrap();
    let docs: Vec<MemoryDoc> = m["items"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(MemoryDoc::from_json)
        .collect();
    let live: Vec<MemoryDoc> = docs
        .iter()
        .filter(|d| d.superseded_by.is_none())
        .cloned()
        .collect();

    for (i, case) in m["scoreCorpus"].as_array().unwrap().iter().enumerate() {
        let q = case["query"].as_str().unwrap();
        let got = score_corpus(&live, q, now, None);
        assert_close(
            &Value::Array(got),
            &case["expected"],
            &format!("scoreCorpus[{}]", i),
        );
    }

    // retrieve() was recorded against items whose updatedAt was pinned to
    // `retrieveNow`; replay with the same timestamps and clock.
    let rnow = m["retrieveNow"].as_i64().unwrap();
    let docs_now: Vec<MemoryDoc> = docs
        .iter()
        .map(|d| {
            let mut x = d.clone();
            x.updated_at = rnow;
            x
        })
        .collect();
    for (i, case) in m["retrieve"].as_array().unwrap().iter().enumerate() {
        let q = case["query"].as_str().unwrap();
        let got = retrieve(
            &docs_now,
            q,
            RetrieveOpts {
                now: rnow,
                limit: 8,
                budget_chars: 4000,
                ..Default::default()
            },
        );
        let exp = &case["expected"];
        assert_eq!(
            got["abstained"], exp["abstained"],
            "retrieve[{}].abstained",
            i
        );
        assert_eq!(got["path"], json!("scan"), "retrieve[{}].path", i);
        let got_ids: Vec<&str> = got["items"]
            .as_array()
            .unwrap()
            .iter()
            .map(|x| x["id"].as_str().unwrap())
            .collect();
        let exp_ids: Vec<&str> = exp["items"]
            .as_array()
            .unwrap()
            .iter()
            .map(|x| x["id"].as_str().unwrap())
            .collect();
        assert_eq!(got_ids, exp_ids, "retrieve[{}] item ids", i);
        assert_close(
            &got["bestScore"],
            &exp["bestScore"],
            &format!("retrieve[{}].bestScore", i),
        );
        for (g, e) in got["items"]
            .as_array()
            .unwrap()
            .iter()
            .zip(exp["items"].as_array().unwrap())
        {
            assert_close(&g["score"], &e["score"], &format!("retrieve[{}].score", i));
            assert_close(
                &g["reason"],
                &e["reason"],
                &format!("retrieve[{}].reason", i),
            );
        }
    }

    let bb = m["retrieveBounded"].as_object().unwrap();
    let q = bb["query"].as_str().unwrap();
    let got = retrieve(
        &docs_now,
        q,
        RetrieveOpts {
            now: rnow,
            limit: 1,
            budget_chars: 10,
            ..Default::default()
        },
    );
    let exp = &bb["expected"];
    assert_eq!(
        got["abstained"], exp["abstained"],
        "retrieveBounded.abstained"
    );
    let got_ids: Vec<&str> = got["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|x| x["id"].as_str().unwrap())
        .collect();
    let exp_ids: Vec<&str> = exp["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|x| x["id"].as_str().unwrap())
        .collect();
    assert_eq!(got_ids, exp_ids, "retrieveBounded item ids");

    let sc = m["scoped"].as_object().unwrap();
    let got = score_corpus(
        &live,
        sc["query"].as_str().unwrap(),
        now,
        sc["scope"].as_str(),
    );
    assert_close(&Value::Array(got), &sc["expected"], "scoreCorpus.scoped");

    let ix = m["indexed"].as_object().unwrap();
    let idx = build_index(&live);
    let got = score_indexed(&idx, ix["query"].as_str().unwrap(), now, None);
    assert_close(&Value::Array(got), &ix["expected"], "scoreIndexed");
}

#[test]
fn context_snapshot_redaction_replays_recorded_case() {
    let rec = fixture();
    let root = rec["contextSnapshot"]["root"].as_str().unwrap();
    let inspect = json!({
        "budgetTokens": 32000, "estimatedTokens": 1234, "overBudget": false,
        "sections": [
            { "kind": "instruction", "title": "C:/ws/demo/AGENTS.md", "tokens": 40, "bytes": 160 },
            { "kind": "git", "title": "Git state", "tokens": 12, "bytes": 48 },
            { "kind": "open-file", "title": "C:/ws/demo/src/secret-app.js", "tokens": 300, "bytes": 1200 },
            { "kind": "memory", "title": "Memory (2 items)", "tokens": 60, "bytes": 240, "items": ["m-1", "m-2"] }
        ],
        "excluded": [{ "path": "C:/ws/demo/.env", "reason": "sensitive file (possible secret)" }],
        "truncated": ["C:/ws/demo/big.js (open file)"],
        "instructions": ["C:/ws/demo/AGENTS.md"],
        "memoryItems": [
            { "id": "m-1", "scope": "project", "score": 9, "preview": "sk-abcdefghijklmnopqrstuvwx leaked preview" },
            { "id": "m-2", "scope": "user", "score": 4, "preview": "chat 123456789:AAHfakeTokenValueForTesting12345" }
        ],
        "historyMessages": 8, "historyDropped": 3, "historySummaryIncluded": true
    });
    let got = redact_inspect(&inspect, Some(root));
    assert_close(
        &got,
        &rec["contextSnapshot"]["redactInspect"],
        "redactInspect",
    );
    let s = serde_json::to_string(&got).unwrap();
    assert!(
        !s.contains("C:/ws/demo"),
        "no absolute root in redacted output"
    );
    assert!(!s.contains("leaked preview"), "memory preview never stored");
}

#[test]
fn secret_detection_and_scrubbing_replay_recorded_cases() {
    let rec = fixture();
    for case in rec["secrets"]["secretRe"].as_array().unwrap() {
        let s = case["s"].as_str().unwrap();
        assert_eq!(
            matches_secret(s),
            case["matches"].as_bool().unwrap(),
            "SECRET_RE({})",
            s
        );
    }
    for case in rec["secrets"]["scrub"].as_array().unwrap() {
        let s = case["s"].as_str().unwrap();
        assert_eq!(
            scrub_secrets(s),
            case["scrubbed"].as_str().unwrap(),
            "scrub({})",
            s
        );
    }
}
