'use strict';
/* Cockpit Phase G — typed workflow registry (the palette's server-owned
 * source of truth).
 *
 * A workflow is an EXPLICIT, typed operation — never an arbitrary slash
 * string forwarded to a CLI. Each entry declares its capability (from
 * server/capabilities.js), the inputs it accepts and how they are validated,
 * whether it needs the model/engine at all, and whether the server can run
 * it in this build. The server validates inputs and executes the handler;
 * the renderer only renders what is listed here.
 *
 * Drift/honesty rules:
 *  - a workflow whose capability is engine 'unavailable' is listed but NOT
 *    runnable (run() refuses with the reason);
 *  - a workflow with capability engine 'cli' is not runnable through the
 *    typed API path (the explicit /api/cli route remains the CLI surface);
 *  - every invocation is written to the audit log by the caller.
 */

const caps = require('./capabilities');

const RUNNABLE_ENGINES = new Set(['api']);

const WORKFLOWS = [
  {
    id: 'context.inspect', label: 'Inspect next context', capability: 'context.inspect',
    description: 'Shows exactly what a run would send: sections, withheld files, memory ids, history range.',
    inputs: { prompt: { type: 'string', required: false, max: 8000 }, file: { type: 'string', required: false, max: 400 } },
    mutates: false,
  },
  {
    id: 'memory.search', label: 'Search memory', capability: 'memory.manage',
    description: 'Lexical memory v2 retrieval with explainable scores and abstention.',
    inputs: { q: { type: 'string', required: true, max: 500 }, limit: { type: 'number', required: false } },
    mutates: false,
  },
  {
    id: 'git.review', label: 'Review working tree', capability: 'git.review',
    description: 'Git status/diff tri-state: unavailable git is disclosed, never shown as clean.',
    inputs: {},
    mutates: false,
  },
  {
    id: 'usage.summary', label: 'Summarize usage', capability: 'usage.summary',
    description: 'Leaf-only usage totals with provenance and budget pause decision.',
    inputs: { taskId: { type: 'string', required: false, max: 128 }, runId: { type: 'string', required: false, max: 128 } },
    mutates: false,
  },
  {
    id: 'audit.recent', label: 'Recent audit', capability: 'audit.inspect',
    description: 'Bounded recent cockpit actions and outcomes.',
    inputs: { limit: { type: 'number', required: false }, kind: { type: 'string', required: false, max: 60 } },
    mutates: false,
  },
  {
    id: 'task.create', label: 'Create task', capability: 'workflow.task',
    description: 'Create one durable task record (no model call).',
    inputs: { goal: { type: 'string', required: true, max: 8000 }, title: { type: 'string', required: false, max: 200 } },
    mutates: true,
  },
  {
    id: 'task.dispatch', label: 'Dispatch queued tasks', capability: 'workflow.dispatch',
    description: 'Queue tasks for serial supervised API dispatch (gated, Plan/Agent only).',
    inputs: { taskIds: { type: 'array', required: true, max: 64, of: 'string' }, mode: { type: 'string', required: false, enum: ['plan', 'agent', 'swarm', 'orchestrator'] } },
    mutates: true,
  },
];

function validateInputs(wf, raw) {
  const input = raw && typeof raw === 'object' ? raw : {};
  const out = {};
  for (const [name, spec] of Object.entries(wf.inputs || {})) {
    const v = input[name];
    if (v == null || v === '') {
      if (spec.required) throw new Error('workflow ' + wf.id + ': input "' + name + '" is required');
      continue;
    }
    if (spec.type === 'string') {
      if (typeof v !== 'string') throw new Error('workflow ' + wf.id + ': input "' + name + '" must be a string');
      if (spec.enum && !spec.enum.includes(v)) throw new Error('workflow ' + wf.id + ': input "' + name + '" must be one of ' + spec.enum.join(', '));
      if (v.length > (spec.max || 1000)) throw new Error('workflow ' + wf.id + ': input "' + name + '" exceeds ' + (spec.max || 1000) + ' chars');
      out[name] = v;
    } else if (spec.type === 'number') {
      const n = Number(v);
      if (!Number.isFinite(n)) throw new Error('workflow ' + wf.id + ': input "' + name + '" must be a number');
      out[name] = n;
    } else if (spec.type === 'array') {
      if (!Array.isArray(v)) throw new Error('workflow ' + wf.id + ': input "' + name + '" must be an array');
      if (v.length > (spec.max || 64)) throw new Error('workflow ' + wf.id + ': input "' + name + '" exceeds ' + (spec.max || 64) + ' items');
      if (spec.of === 'string' && v.some((x) => typeof x !== 'string' || !x || x.length > 200)) throw new Error('workflow ' + wf.id + ': input "' + name + '" items must be short strings');
      out[name] = v;
    }
  }
  return out;
}

function describe(wf) {
  const cap = caps.capabilityFor(wf.capability);
  return {
    id: wf.id,
    label: wf.label,
    description: wf.description,
    capability: wf.capability,
    capabilityLabel: cap ? cap.label : wf.capability,
    engine: cap ? cap.engine : 'unavailable',
    tier: cap ? cap.tier : 'read',
    destination: cap ? cap.destination : '—',
    mutates: !!wf.mutates,
    runnable: !!cap && RUNNABLE_ENGINES.has(cap.engine),
    reason: cap ? (RUNNABLE_ENGINES.has(cap.engine) ? null : (cap.engine === 'unavailable' ? 'capability is unavailable in this build (interactive/TTY workflows need ACP/PTY verification)' : 'capability runs only through the ' + cap.engine + ' surface')) : 'capability missing from the registry',
    inputs: wf.inputs || {},
  };
}

function listWorkflows() { return WORKFLOWS.map(describe); }

function getWorkflow(id) {
  const wf = WORKFLOWS.find((w) => w.id === id);
  return wf ? { def: wf, described: describe(wf) } : null;
}

module.exports = { WORKFLOWS, validateInputs, describe, listWorkflows, getWorkflow };
