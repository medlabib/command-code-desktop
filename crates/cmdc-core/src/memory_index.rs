//! Measured lexical retrieval (Cockpit Phase F): BM25-style scores with
//! explainable reasons, abstention on no lexical evidence, an optional
//! inverted index, and a scan-vs-index benchmark. No embeddings.

use crate::jsutil::{js_len, round4};
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::time::Instant;

pub const K1: f64 = 1.2;
pub const B: f64 = 0.75;
pub const DEFAULT_MIN_SCORE: f64 = 0.0;

/// Lowercase, split to ASCII alphanumeric/underscore runs of length >= 2,
/// dedupe preserving first-appearance order (JS `[...new Set(match)]`).
pub fn terms(s: &str) -> Vec<String> {
    let lower = s.to_lowercase();
    let mut out: Vec<String> = Vec::new();
    let mut cur = String::new();
    let push = |cur: &mut String, out: &mut Vec<String>| {
        if cur.len() >= 2 && !out.iter().any(|x| x == cur) {
            out.push(cur.clone());
        }
        cur.clear();
    };
    for ch in lower.chars() {
        if ch.is_ascii_alphanumeric() || ch == '_' {
            cur.push(ch);
        } else {
            push(&mut cur, &mut out);
        }
    }
    push(&mut cur, &mut out);
    out
}

fn type_weight(t: &str) -> f64 {
    match t {
        "constraint" => 1.15,
        "decision" => 1.1,
        "preference" => 1.05,
        "convention" => 1.0,
        "fact" => 1.0,
        _ => 1.0,
    }
}

#[derive(Debug, Clone)]
pub struct MemoryDoc {
    pub id: String,
    pub text: String,
    pub scope: String,
    pub doc_type: String,
    pub tags: Vec<String>,
    pub created_at: i64,
    pub updated_at: i64,
    pub confidence: f64,
    pub feedback_up: i64,
    pub feedback_down: i64,
    pub superseded_by: Option<String>,
}

impl MemoryDoc {
    /// Build from a JSON memory record (camelCase fields as stored on disk).
    pub fn from_json(v: &Value) -> Option<MemoryDoc> {
        let obj = v.as_object()?;
        let id = match obj.get("id") {
            Some(Value::String(s)) if !s.is_empty() => s.clone(),
            _ => return None,
        };
        let text = obj
            .get("text")
            .map(|v| crate::jsutil::js_string(Some(v)))
            .unwrap_or_default();
        let scope = obj
            .get("scope")
            .map(|v| crate::jsutil::js_string(Some(v)))
            .unwrap_or_default();
        let doc_type = obj
            .get("type")
            .map(|v| crate::jsutil::js_string(Some(v)))
            .unwrap_or_default();
        let tags = obj
            .get("tags")
            .and_then(|t| t.as_array())
            .map(|a| {
                a.iter()
                    .filter_map(|x| x.as_str().map(|s| s.to_string()))
                    .collect()
            })
            .unwrap_or_default();
        let created_at = obj.get("createdAt").and_then(|x| x.as_i64()).unwrap_or(0);
        let updated_at = obj.get("updatedAt").and_then(|x| x.as_i64()).unwrap_or(0);
        let confidence = match obj.get("confidence") {
            None => 0.5,
            Some(v) => {
                let n = crate::jsutil::js_num(Some(v));
                if n.is_finite() {
                    n
                } else {
                    0.5
                }
            }
        };
        let (up, down) = match obj.get("feedback") {
            Some(Value::Object(f)) => (
                crate::jsutil::js_num(f.get("up")) as i64,
                crate::jsutil::js_num(f.get("down")) as i64,
            ),
            _ => (0, 0),
        };
        let superseded_by = obj
            .get("supersededBy")
            .and_then(|x| x.as_str())
            .map(|s| s.to_string());
        Some(MemoryDoc {
            id,
            text,
            scope,
            doc_type,
            tags,
            created_at,
            updated_at,
            confidence,
            feedback_up: up,
            feedback_down: down,
            superseded_by,
        })
    }

    fn effective_updated(&self, now: i64) -> i64 {
        if self.updated_at != 0 {
            self.updated_at
        } else if self.created_at != 0 {
            self.created_at
        } else {
            now
        }
    }

    fn doc_text(&self) -> String {
        format!("{} {} {}", self.text, self.tags.join(" "), self.doc_type).to_lowercase()
    }

    fn doc_terms(&self) -> Vec<String> {
        terms(&self.doc_text())
    }

    /// JSON view of the record (used in ranking results).
    pub fn base_json(&self) -> Map<String, Value> {
        let mut o = Map::new();
        o.insert("id".into(), json!(self.id));
        o.insert("text".into(), json!(self.text));
        o.insert("scope".into(), json!(self.scope));
        o.insert("type".into(), json!(self.doc_type));
        o.insert("tags".into(), json!(self.tags));
        o.insert("createdAt".into(), json!(self.created_at));
        o.insert("updatedAt".into(), json!(self.updated_at));
        o.insert("confidence".into(), json!(self.confidence));
        o.insert(
            "feedback".into(),
            json!({ "up": self.feedback_up, "down": self.feedback_down }),
        );
        if let Some(sup) = &self.superseded_by {
            o.insert("supersededBy".into(), json!(sup));
        }
        o
    }

    fn rank_factors(&self, now: i64, scope: Option<&str>) -> (f64, f64, f64, f64) {
        let hours = ((now - self.effective_updated(now)) as f64 / 3_600_000.0).max(0.0);
        let recency = 1.0 / (1.0 + hours / 72.0);
        let tw = type_weight(&self.doc_type);
        let sw = match scope {
            Some(s) if self.scope == s => 1.15,
            _ => 1.0,
        };
        let fb = 1.0 + (((self.feedback_up - self.feedback_down) as f64) * 0.05).min(0.15);
        let conf = 0.85 + 0.15 * self.confidence;
        (recency, tw, sw, fb * conf)
    }

    #[allow(clippy::too_many_arguments)]
    fn result_json(
        &self,
        total: f64,
        bm25: f64,
        recency: f64,
        tw: f64,
        sw: f64,
        fb: f64,
        matched: &[String],
    ) -> Value {
        let mut o = self.base_json();
        o.insert("score".into(), json!(round4(total)));
        o.insert(
            "reason".into(),
            json!({
                "bm25": round4(bm25),
                "recency": round4(recency),
                "typeWeight": tw,
                "scopeWeight": sw,
                "feedbackBias": round4(fb),
                "matchedTerms": matched,
            }),
        );
        Value::Object(o)
    }
}

/// BM25 score of one doc given matched terms and corpus stats.
fn bm25_for(matched: &[(String, f64, usize)], n: usize, dl: f64, avgdl: f64) -> f64 {
    let mut bm25 = 0.0;
    for (_term, tf, df) in matched {
        let idf = (1.0 + (n as f64 - *df as f64 + 0.5) / (*df as f64 + 0.5)).ln();
        bm25 += idf * (tf * (K1 + 1.0)) / (tf + K1 * (1.0 - B + B * dl / avgdl));
    }
    bm25
}

/// Lexical scan over the corpus. Deterministic for fixed `now`.
pub fn score_corpus(items: &[MemoryDoc], query: &str, now: i64, scope: Option<&str>) -> Vec<Value> {
    let q = terms(query);
    if q.is_empty() {
        return Vec::new();
    }
    let n = if items.is_empty() { 1 } else { items.len() };
    let docs: Vec<(usize, Vec<String>)> = items
        .iter()
        .enumerate()
        .map(|(i, it)| (i, it.doc_terms()))
        .collect();
    let avgdl = {
        let sum: usize = docs.iter().map(|(_, t)| t.len()).sum();
        let v = sum as f64 / n as f64;
        if v == 0.0 {
            1.0
        } else {
            v
        }
    };
    let mut df: HashMap<&str, usize> = HashMap::new();
    for (_, toks) in &docs {
        let mut seen: HashSet<&str> = HashSet::new();
        for t in toks {
            if seen.insert(t.as_str()) {
                *df.entry(t.as_str()).or_insert(0) += 1;
            }
        }
    }
    let qset: HashSet<&str> = q.iter().map(|s| s.as_str()).collect();
    let mut out: Vec<(Value, f64, i64)> = Vec::new();
    for (idx, toks) in &docs {
        let mut matched: Vec<(String, f64, usize)> = Vec::new();
        let mut seen_here: HashSet<&str> = HashSet::new();
        let mut tf_counts: HashMap<&str, f64> = HashMap::new();
        for t in toks {
            if qset.contains(t.as_str()) && seen_here.insert(t.as_str()) {
                tf_counts.insert(t.as_str(), 0.0);
            }
        }
        // count occurrences (terms() dedupes per doc, so tf is 1; keep general)
        for t in toks {
            if let Some(c) = tf_counts.get_mut(t.as_str()) {
                *c += 1.0;
            }
        }
        for t in toks {
            if seen_here.remove(t.as_str()) {
                if let Some(c) = tf_counts.get(t.as_str()) {
                    matched.push((t.clone(), *c, *df.get(t.as_str()).unwrap_or(&0)));
                }
            }
        }
        if matched.is_empty() {
            continue;
        }
        let it = &items[*idx];
        let bm25 = bm25_for(&matched, n, toks.len() as f64, avgdl);
        let (recency, tw, sw, bias_conf) = it.rank_factors(now, scope);
        let total = bm25 * tw * sw * bias_conf + 0.05 * recency;
        let terms_matched: Vec<String> = matched.iter().map(|(t, _, _)| t.clone()).collect();
        let fb = 1.0 + (((it.feedback_up - it.feedback_down) as f64) * 0.05).min(0.15);
        let v = it.result_json(total, bm25, recency, tw, sw, fb, &terms_matched);
        out.push((v, round4(total), it.effective_updated(now)));
    }
    out.sort_by(|a, b| {
        b.1.partial_cmp(&a.1)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then(b.2.cmp(&a.2))
    });
    out.into_iter().map(|(v, _, _)| v).collect()
}

/// Optional inverted index (built from the live corpus).
#[derive(Debug, Clone, Default)]
pub struct MemoryIndex {
    postings: HashMap<String, Vec<(String, f64)>>,
    lengths: HashMap<String, usize>,
    docs: HashMap<String, Value>,
    size: usize,
}

pub fn build_index(items: &[MemoryDoc]) -> MemoryIndex {
    let mut idx = MemoryIndex {
        size: items.len(),
        ..Default::default()
    };
    for it in items {
        let toks = it.doc_terms();
        idx.lengths.insert(it.id.clone(), toks.len());
        idx.docs
            .insert(it.id.clone(), Value::Object(it.base_json()));
        let mut counts: HashMap<&str, f64> = HashMap::new();
        for t in &toks {
            *counts.entry(t.as_str()).or_insert(0.0) += 1.0;
        }
        let mut seen: HashSet<&str> = HashSet::new();
        for t in &toks {
            if seen.insert(t.as_str()) {
                idx.postings
                    .entry(t.clone())
                    .or_default()
                    .push((it.id.clone(), *counts.get(t.as_str()).unwrap_or(&1.0)));
            }
        }
    }
    idx
}

/// Indexed retrieval (same scoring formula; candidates reached via postings).
pub fn score_indexed(
    index: &MemoryIndex,
    query: &str,
    now: i64,
    scope: Option<&str>,
) -> Vec<Value> {
    let q = terms(query);
    if q.is_empty() {
        return Vec::new();
    }
    let n = if index.size == 0 { 1 } else { index.size };
    let total_len: usize = index.lengths.values().sum();
    let avgdl = {
        let v = total_len as f64 / n as f64;
        if v == 0.0 {
            1.0
        } else {
            v
        }
    };
    // candidates: id -> matches in query-term order (posting order inside a term)
    let mut order: Vec<String> = Vec::new();
    let mut matches: HashMap<String, Vec<(String, f64, usize)>> = HashMap::new();
    for t in &q {
        if let Some(post) = index.postings.get(t) {
            let df = post.len();
            for (id, tf) in post {
                if !matches.contains_key(id) {
                    order.push(id.clone());
                }
                matches
                    .entry(id.clone())
                    .or_default()
                    .push((t.clone(), *tf, df));
            }
        }
    }
    let mut out: Vec<(Value, f64, i64)> = Vec::new();
    for id in order {
        let m = &matches[&id];
        let dl = *index.lengths.get(&id).unwrap_or(&1) as f64;
        let bm25 = bm25_for(m, n, dl, avgdl);
        let doc_val = &index.docs[&id];
        let doc = MemoryDoc::from_json(doc_val).unwrap_or(MemoryDoc {
            id: id.clone(),
            text: String::new(),
            scope: String::new(),
            doc_type: String::new(),
            tags: vec![],
            created_at: 0,
            updated_at: 0,
            confidence: 0.5,
            feedback_up: 0,
            feedback_down: 0,
            superseded_by: None,
        });
        let (recency, tw, sw, bias_conf) = doc.rank_factors(now, scope);
        let total = bm25 * tw * sw * bias_conf + 0.05 * recency;
        let terms_matched: Vec<String> = m.iter().map(|(t, _, _)| t.clone()).collect();
        let fb = 1.0 + (((doc.feedback_up - doc.feedback_down) as f64) * 0.05).min(0.15);
        let v = doc.result_json(total, bm25, recency, tw, sw, fb, &terms_matched);
        out.push((v, round4(total), doc.effective_updated(now)));
    }
    out.sort_by(|a, b| {
        b.1.partial_cmp(&a.1)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then(b.2.cmp(&a.2))
    });
    out.into_iter().map(|(v, _, _)| v).collect()
}

#[derive(Debug, Clone)]
pub struct RetrieveOpts<'a> {
    pub limit: usize,
    pub budget_chars: usize,
    pub min_score: f64,
    pub scope: Option<&'a str>,
    pub use_index: bool,
    pub now: i64,
}

impl<'a> Default for RetrieveOpts<'a> {
    fn default() -> Self {
        RetrieveOpts {
            limit: 8,
            budget_chars: 4000,
            min_score: DEFAULT_MIN_SCORE,
            scope: None,
            use_index: false,
            now: crate::jsutil::now_ms(),
        }
    }
}

/// Retrieve with budget + abstention. Abstains when there is no lexical
/// evidence, or when an explicit `min_score > 0` floor is not met.
pub fn retrieve(items: &[MemoryDoc], query: &str, opts: RetrieveOpts<'_>) -> Value {
    let start = Instant::now();
    let live: Vec<MemoryDoc> = items
        .iter()
        .filter(|it| it.superseded_by.is_none())
        .cloned()
        .collect();
    let ranked = if opts.use_index {
        let idx = build_index(&live);
        score_indexed(&idx, query, opts.now, opts.scope)
    } else {
        score_corpus(&live, query, opts.now, opts.scope)
    };
    let best = ranked
        .first()
        .and_then(|v| v.get("score"))
        .and_then(|s| s.as_f64())
        .unwrap_or(0.0);
    let abstained = ranked.is_empty() || (opts.min_score > 0.0 && best < opts.min_score);
    let mut kept: Vec<Value> = Vec::new();
    let mut used = 0usize;
    if !abstained {
        for it in &ranked {
            if kept.len() >= opts.limit {
                break;
            }
            let text = it.get("text").and_then(|t| t.as_str()).unwrap_or("");
            let cost = js_len(text) + 32;
            if used + cost > opts.budget_chars && !kept.is_empty() {
                break;
            }
            used += cost;
            kept.push(it.clone());
        }
    }
    let ms = start.elapsed().as_secs_f64() * 1000.0;
    json!({
        "items": kept,
        "abstained": abstained,
        "bestScore": round4(best),
        "minScore": opts.min_score,
        "latencyMs": (ms * 1000.0).round() / 1000.0,
        "path": if opts.use_index { "index" } else { "scan" },
    })
}

/// Measured comparison of lexical scan vs optional index.
pub fn benchmark(
    items: &[MemoryDoc],
    queries: &[String],
    iterations: usize,
    now: i64,
    scope: Option<&str>,
) -> Value {
    let live: Vec<MemoryDoc> = items
        .iter()
        .filter(|it| it.superseded_by.is_none())
        .cloned()
        .collect();
    if live.is_empty() || queries.is_empty() {
        return json!({ "ran": false, "reason": "no items or queries" });
    }
    let idx = build_index(&live);
    for q in queries {
        let _ = score_corpus(&live, q, now, scope);
        let _ = score_indexed(&idx, q, now, scope);
    }
    let iters = iterations.max(1);
    let t0 = Instant::now();
    for _ in 0..iters {
        for q in queries {
            let _ = retrieve(
                &live,
                q,
                RetrieveOpts {
                    use_index: false,
                    now,
                    scope,
                    ..Default::default()
                },
            );
        }
    }
    let scan_ms = t0.elapsed().as_secs_f64() * 1000.0;
    let t1 = Instant::now();
    for _ in 0..iters {
        for q in queries {
            let _ = score_indexed(&idx, q, now, scope);
        }
    }
    let index_ms = t1.elapsed().as_secs_f64() * 1000.0;
    let speedup = if index_ms > 0.0 {
        Some(scan_ms / index_ms)
    } else {
        None
    };
    let recommend = if speedup.map(|s| s >= 1.3).unwrap_or(false) {
        "index"
    } else {
        "scan"
    };
    json!({
        "ran": true,
        "items": live.len(),
        "queries": queries.len(),
        "iterations": iters,
        "scanMs": scan_ms,
        "indexMs": index_ms,
        "speedup": speedup,
        "recommend": recommend,
        "note": "Lexical baseline measured first; an optional local index is justified only when the indexed path is materially faster on this data size.",
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tokenizer_dedupes_and_drops_short() {
        assert_eq!(
            terms("CLI frames CLI, a b x_y"),
            vec!["cli", "frames", "x_y"]
        );
    }

    #[test]
    fn abstains_without_lexical_evidence() {
        let docs = vec![MemoryDoc {
            id: "a".into(),
            text: "build with npm test".into(),
            scope: "project".into(),
            doc_type: "fact".into(),
            tags: vec![],
            created_at: 1,
            updated_at: 1,
            confidence: 0.5,
            feedback_up: 0,
            feedback_down: 0,
            superseded_by: None,
        }];
        let r = retrieve(&docs, "quantum chromodynamics", RetrieveOpts::default());
        assert_eq!(r["abstained"], json!(true));
        let r2 = retrieve(&docs, "npm test", RetrieveOpts::default());
        assert_eq!(r2["abstained"], json!(false));
    }
}
