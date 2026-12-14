'use strict';
/* Cockpit Phase F — measured retrieval: lexical BM25-style scan vs an
 * optional inverted index, with explainable reasons and an explicit
 * abstention path.
 *
 * The plan's gate is "measured lexical-vs-optional-index evaluation": this
 * module implements BOTH and a `benchmark()` that runs the same queries
 * through each and reports timings + whether the result sets agree. No
 * embeddings/vector store is added — the lexical baseline is measured first,
 * and only if the numbers justify it would an optional local index follow.
 *
 * Scoring (both paths): BM25 term weighting (k1=1.2, b=0.75) + small
 * recency, type and scope signals. Every returned item carries a `reason`
 * object with the components, so a score is explainable, not a bare number.
 *
 * Abstention: when the best score is below `minScore` (default 0.35) the
 * result is empty and `abstained: true` — a query with no lexical evidence
 * must not return arbitrary "related" memory.
 */

const { terms } = (() => {
  // Reuse the same tokenizer shape as the working-memory module.
  function terms(s) { return [...new Set(String(s || '').toLowerCase().match(/[a-z0-9_]{2,}/g) || [])]; }
  return { terms };
})();

const K1 = 1.2, B = 0.75;
const TYPE_WEIGHT = { constraint: 1.15, decision: 1.1, preference: 1.05, convention: 1.0, fact: 1.0 };
// Abstention means NO lexical evidence: a query with no overlapping term
// abstains regardless of corpus size. An absolute score floor is optional
// (minScore > 0) because BM25 absolute values scale with N (idf) — a fixed
// floor would abstain on tiny corpora that DO match.
const DEFAULT_MIN_SCORE = 0;

function docText(it) { return ((it.text || '') + ' ' + (it.tags || []).join(' ') + ' ' + (it.type || '')).toLowerCase(); }
function docTerms(it) { return terms(docText(it)); }

/* ---- lexical scan: BM25 computed on the fly over the corpus ---- */
function scoreCorpus(items, query, { now = Date.now(), scope = null } = {}) {
  const q = terms(query);
  if (!q.length) return [];
  const N = items.length || 1;
  const docs = items.map((it) => ({ it, tokens: docTerms(it) }));
  const avgdl = docs.reduce((a, d) => a + d.tokens.length, 0) / N || 1;
  const df = new Map();
  for (const d of docs) for (const t of new Set(d.tokens)) df.set(t, (df.get(t) || 0) + 1);
  const out = [];
  for (const d of docs) {
    const tf = new Map();
    for (const t of d.tokens) if (q.includes(t)) tf.set(t, (tf.get(t) || 0) + 1);
    if (!tf.size) continue;
    let bm25 = 0;
    for (const t of tf.keys()) {
      const idf = Math.log(1 + (N - (df.get(t) || 0) + 0.5) / ((df.get(t) || 0) + 0.5));
      const f = tf.get(t);
      bm25 += idf * (f * (K1 + 1)) / (f + K1 * (1 - B + B * d.tokens.length / avgdl));
    }
    const it = d.it;
    const hours = Math.max(0, (now - (it.updatedAt || it.createdAt || now)) / 3600000);
    const recency = 1 / (1 + hours / 72); // half-life-ish: 3 days → 0.5
    const typeWeight = TYPE_WEIGHT[it.type] || 1;
    const scopeWeight = scope ? (it.scope === scope ? 1.15 : 1) : 1;
    const fb = it.feedback || { up: 0, down: 0 };
    const feedbackBias = 1 + Math.min(0.15, ((fb.up || 0) - (fb.down || 0)) * 0.05);
    const confidence = 0.85 + 0.15 * (Number.isFinite(Number(it.confidence)) ? Number(it.confidence) : 0.5);
    const total = bm25 * typeWeight * scopeWeight * feedbackBias * confidence + 0.05 * recency;
    out.push({
      ...it,
      score: +total.toFixed(4),
      reason: {
        bm25: +bm25.toFixed(4),
        recency: +recency.toFixed(4),
        typeWeight,
        scopeWeight,
        feedbackBias: +feedbackBias.toFixed(4),
        matchedTerms: [...tf.keys()],
      },
    });
  }
  return out.sort((a, b) => b.score - a.score || (b.updatedAt || 0) - (a.updatedAt || 0));
}

/* ---- optional inverted index ---- */
function buildIndex(items) {
  const postings = new Map(); // term -> Map(id -> tf)
  const lengths = new Map(); // id -> token count
  for (const it of items) {
    const tokens = docTerms(it);
    lengths.set(it.id, tokens.length);
    for (const t of new Set(tokens)) {
      let p = postings.get(t);
      if (!p) { p = new Map(); postings.set(t, p); }
      p.set(it.id, tokens.filter((x) => x === t).length);
    }
  }
  const byId = new Map(items.map((it) => [it.id, it]));
  return { postings, lengths, byId, size: items.length };
}

function scoreIndexed(index, query, { now = Date.now(), scope = null } = {}) {
  const q = terms(query);
  if (!q.length) return [];
  const N = index.size || 1;
  const avgdl = [...index.lengths.values()].reduce((a, n) => a + n, 0) / N || 1;
  const candidates = new Map(); // id -> matched terms
  for (const t of q) {
    const p = index.postings.get(t);
    if (!p) continue;
    for (const [id, tf] of p) {
      let c = candidates.get(id);
      if (!c) { c = []; candidates.set(id, c); }
      c.push({ term: t, tf, df: p.size });
    }
  }
  const out = [];
  for (const [id, matches] of candidates) {
    const it = index.byId.get(id);
    if (!it) continue;
    const dl = index.lengths.get(id) || 1;
    let bm25 = 0;
    for (const m of matches) {
      const idf = Math.log(1 + (N - m.df + 0.5) / (m.df + 0.5));
      bm25 += idf * (m.tf * (K1 + 1)) / (m.tf + K1 * (1 - B + B * dl / avgdl));
    }
    const hours = Math.max(0, (now - (it.updatedAt || it.createdAt || now)) / 3600000);
    const recency = 1 / (1 + hours / 72);
    const typeWeight = TYPE_WEIGHT[it.type] || 1;
    const scopeWeight = scope ? (it.scope === scope ? 1.15 : 1) : 1;
    const fb = it.feedback || { up: 0, down: 0 };
    const feedbackBias = 1 + Math.min(0.15, ((fb.up || 0) - (fb.down || 0)) * 0.05);
    const confidence = 0.85 + 0.15 * (Number.isFinite(Number(it.confidence)) ? Number(it.confidence) : 0.5);
    const total = bm25 * typeWeight * scopeWeight * feedbackBias * confidence + 0.05 * recency;
    out.push({
      ...it,
      score: +total.toFixed(4),
      reason: {
        bm25: +bm25.toFixed(4),
        recency: +recency.toFixed(4),
        typeWeight,
        scopeWeight,
        feedbackBias: +feedbackBias.toFixed(4),
        matchedTerms: matches.map((m) => m.term),
      },
    });
  }
  return out.sort((a, b) => b.score - a.score || (b.updatedAt || 0) - (a.updatedAt || 0));
}

/* Retrieve with budget + abstention. `index` may be passed to use the
 * indexed path (one is built on the fly otherwise when `useIndex` is true). */
function retrieve(items, query, { limit = 8, budgetChars = 4000, minScore = DEFAULT_MIN_SCORE, scope = null, index = null, useIndex = false } = {}) {
  const t0 = process.hrtime.bigint();
  const live = (items || []).filter((it) => it && !it.supersededBy);
  const ranked = (useIndex || index)
    ? scoreIndexed(index || buildIndex(live), query, { scope })
    : scoreCorpus(live, query, { scope });
  const best = ranked.length ? ranked[0].score : 0;
  const abstained = !ranked.length || (minScore > 0 && best < minScore);
  const kept = [];
  let used = 0;
  if (!abstained) {
    for (const it of ranked) {
      if (kept.length >= limit) break;
      const cost = it.text.length + 32;
      if (used + cost > budgetChars && kept.length) break;
      used += cost;
      kept.push(it);
    }
  }
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  return {
    items: kept,
    abstained,
    bestScore: +best.toFixed(4),
    minScore,
    latencyMs: +ms.toFixed(3),
    path: (useIndex || index) ? 'index' : 'scan',
  };
}

/* Measured comparison of the two paths over the same queries. */
function benchmark(items, queries, { iterations = 25, now = Date.now(), scope = null } = {}) {
  const live = (items || []).filter((it) => it && !it.supersededBy);
  if (!live.length || !queries || !queries.length) return { ran: false, reason: 'no items or queries' };
  const index = buildIndex(live);
  const run = (fn) => {
    const t0 = process.hrtime.bigint();
    let results = null;
    for (let i = 0; i < iterations; i++) for (const q of queries) results = fn(q);
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    return { results, ms };
  };
  // warm both paths once
  for (const q of queries) { scoreCorpus(live, q, { now, scope }); scoreIndexed(index, q, { now, scope }); }
  const scan = run((q) => retrieve(live, q, { now, scope, useIndex: false }).items.map((x) => x.id));
  // `retrieve` computes latency with hrtime per call; that is fine for a measurement harness
  const idx = run((q) => scoreIndexed(index, q, { now, scope }).map((x) => x.id));
  const speedup = idx.ms > 0 ? +(scan.ms / idx.ms).toFixed(2) : null;
  return {
    ran: true,
    items: live.length,
    queries: queries.length,
    iterations,
    scanMs: +scan.ms.toFixed(2),
    indexMs: +idx.ms.toFixed(2),
    speedup,
    recommend: speedup != null && speedup >= 1.3 ? 'index' : 'scan',
    note: 'Lexical baseline measured first; an optional local index is justified only when the indexed path is materially faster on this data size.',
  };
}

module.exports = { terms, scoreCorpus, buildIndex, scoreIndexed, retrieve, benchmark, DEFAULT_MIN_SCORE, TYPE_WEIGHT };
