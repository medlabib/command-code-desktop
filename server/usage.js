'use strict';
/* Cockpit Phase A — normalized usage ledger.
 *
 * One ledger entry per MODEL INVOCATION (leaf call). Parent totals are
 * DERIVED by summing leaves, never by adding a parent-reported aggregate
 * on top of its children (the double-count class). Provenance is explicit:
 * 'provider' (API adapter reported), 'cli' (CLI result frame reported),
 * 'estimated' (local chars/4 estimate — never presented as measured), and
 * 'mixed' only for a derived sum over leaves of differing provenance.
 *
 * Pricing: this module NEVER invents a price. `cost` stays null unless a
 * caller supplies a priced entry with source + asOf; unknown pricing reads
 * as "cost unavailable" in every consumer.
 *
 * Pure + dependency-free so the contract is testable without network/spawn.
 */

const PROVENANCES = new Set(['provider', 'cli', 'estimated', 'mixed']);

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/* Accepts every usage shape the adapters already produce:
 * - {prompt_tokens, completion_tokens, total_tokens}
 * - Responses {input_tokens, output_tokens, total_tokens, input_tokens_details:{cached_tokens}, output_tokens_details:{reasoning_tokens}}
 * - CLI frames via normalizeCliUsage (already the first shape)
 * - Google {promptTokenCount, candidatesTokenCount, totalTokenCount} (defensive)
 * Returns a normalized leaf entry (without provenance — caller stamps it). */
function normalizeUsage(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const inputTokens = num(raw.inputTokens ?? raw.prompt_tokens ?? raw.input_tokens ?? raw.promptTokenCount);
  const outputTokens = num(raw.outputTokens ?? raw.completion_tokens ?? raw.output_tokens ?? raw.candidatesTokenCount);
  const cached = num(
    raw.cachedInputTokens ??
    (raw.input_tokens_details && raw.input_tokens_details.cached_tokens) ??
    (raw.prompt_tokens_details && raw.prompt_tokens_details.cached_tokens) ??
    raw.cached_tokens ?? 0
  );
  const reasoning = num(
    raw.reasoningTokens ??
    (raw.output_tokens_details && raw.output_tokens_details.reasoning_tokens) ??
    raw.reasoning_tokens ?? 0
  );
  const declaredTotal = num(raw.totalTokens ?? raw.total_tokens ?? raw.totalTokenCount);
  // A usage object with no positive field at all is "not reported", not zero.
  if (!inputTokens && !outputTokens && !declaredTotal && !cached && !reasoning) return null;
  return {
    inputTokens,
    outputTokens,
    cachedInputTokens: cached,
    reasoningTokens: reasoning,
    totalTokens: declaredTotal || inputTokens + outputTokens,
  };
}

function makeEntry(rawUsage, { provenance, durationMs = null, toolCalls = 0, testRuns = 0, cost = null } = {}) {
  const base = normalizeUsage(rawUsage);
  if (!base) return null;
  if (!PROVENANCES.has(provenance) || provenance === 'mixed') {
    throw new Error('usage entry requires a leaf provenance (provider|cli|estimated), got: ' + provenance);
  }
  const entry = {
    ...base,
    durationMs: durationMs == null ? null : num(durationMs),
    toolCalls: Math.floor(num(toolCalls)),
    testRuns: Math.floor(num(testRuns)),
    provenance,
    cost: null,
  };
  if (cost && typeof cost === 'object' && Number.isFinite(Number(cost.amount)) && cost.currency && cost.source) {
    entry.cost = { amount: Number(cost.amount), currency: String(cost.currency), source: String(cost.source), asOf: Number(cost.asOf) || Date.now() };
  }
  return entry;
}

/* Sum LEAF entries only. Entries flagged `aggregate: true` (a parent's own
 * already-summed total) are excluded — that is the double-count guard. */
function sumLeaves(entries) {
  const list = (Array.isArray(entries) ? entries : []).filter((e) => e && e.aggregate !== true);
  const out = {
    inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, reasoningTokens: 0, totalTokens: 0,
    durationMs: 0, toolCalls: 0, testRuns: 0, cost: null, provenance: null, leaves: list.length,
  };
  const provs = new Set();
  let durSeen = false;
  for (const e of list) {
    out.inputTokens += num(e.inputTokens);
    out.outputTokens += num(e.outputTokens);
    out.cachedInputTokens += num(e.cachedInputTokens);
    out.reasoningTokens += num(e.reasoningTokens);
    out.totalTokens += num(e.totalTokens) || (num(e.inputTokens) + num(e.outputTokens));
    if (e.durationMs != null) { out.durationMs += num(e.durationMs); durSeen = true; }
    out.toolCalls += num(e.toolCalls);
    out.testRuns += num(e.testRuns);
    if (e.provenance) provs.add(e.provenance);
    if (e.cost && !out.cost) out.cost = e.cost; // first priced leaf wins; mixed pricing is not summed blindly
  }
  if (!durSeen) out.durationMs = null;
  out.provenance = provs.size === 0 ? null : provs.size === 1 ? [...provs][0] : 'mixed';
  return out;
}

/* Budget check against a derived total. `thresholdTokens` null/0 = no budget.
 * Returns {over, totalTokens, thresholdTokens} — callers pause for confirmation
 * rather than launching more work when over is true. */
function checkBudget(total, thresholdTokens) {
  const t = total && Number.isFinite(Number(total.totalTokens)) ? Number(total.totalTokens) : 0;
  const limit = Number(thresholdTokens);
  if (!Number.isFinite(limit) || limit <= 0) return { over: false, totalTokens: t, thresholdTokens: null };
  return { over: t > limit, totalTokens: t, thresholdTokens: limit };
}

module.exports = { normalizeUsage, makeEntry, sumLeaves, checkBudget, PROVENANCES };
