import React, { useCallback, useEffect, useState } from 'react';
import { api, onEvent } from '../api';

interface StripRun {
  runId: string;
  engine: string;
  mode: string;
  model: string | null;
  ageMs: number;
  risk: string;
  permissionNote?: string | null;
}

interface StripStatus {
  workspace: { name: string | null; git: { repo: boolean; branch: string | null; dirty: number; unavailable: boolean } };
  activeRuns: StripRun[];
  approvals: { pending: number };
  tasks: { running: number; queued: number; blocked: number; failed: number };
  usage: { totalTokens: number; provenance: string | null; leaves: number };
  budget?: { thresholdTokens: number | null; confirmed: boolean; over: boolean };
  controls?: { cancel: boolean; pause: boolean; resume: boolean; note?: string };
  recentErrors: { ts: number; kind: string; summary: string }[];
  warnings: { kind: string; message: string }[];
}

const RISK_LABEL: Record<string, string> = {
  read: 'read-only',
  supervised: 'gated',
  unattended: 'unattended · auto-apply',
  'cli-yolo': 'CLI headless · no per-edit approval',
};

/* Global command strip (Cockpit outcome 1): always-visible compact state —
 * workspace/Git, active run (engine/mode/model/elapsed/risk), cancel, task
 * counts, approval count, leaf usage with provenance, warnings and errors.
 * CLI headless runs are labelled distinctly from staged API approvals. */
export function CommandStrip() {
  const [s, setS] = useState<StripStatus | null>(null);
  const [err, setErr] = useState('');

  const refresh = useCallback(async () => {
    try {
      setS(await api<StripStatus>('/api/cockpit/status'));
      setErr('');
    } catch (e) { setErr((e as Error).message); }
  }, []);

  useEffect(() => {
    void refresh();
    const off = onEvent(() => { void refresh(); });
    const timer = window.setInterval(() => { void refresh(); }, 5000);
    return () => { off(); window.clearInterval(timer); };
  }, [refresh]);

  const cancel = async (runId: string) => {
    try {
      await api('/api/runs/cancel', { method: 'POST', body: JSON.stringify({ runId }) });
      void refresh();
    } catch (e) { setErr((e as Error).message); }
  };

  if (err && !s) return <div className="cmdstrip error" role="status">Cockpit status unavailable: {err}</div>;
  if (!s) return null;
  const g = s.workspace.git;
  return (
    <div className="cmdstrip" role="status" aria-label="Cockpit command strip">
      <span className="cs-item cs-ws" title="Workspace">◈ {s.workspace.name || 'workspace'}</span>
      <span className="cs-item" title="Git state">
        Git: {g.unavailable ? 'unavailable' : g.repo ? (g.branch || '?') + (g.dirty ? ' · ' + g.dirty + ' changed' : ' · clean') : 'not a repo'}
      </span>
      {s.activeRuns.length === 0
        ? <span className="cs-item cs-idle">idle</span>
        : s.activeRuns.map((r) => (
          <span key={r.runId} className={'cs-item cs-run risk-' + r.risk} title={r.permissionNote || r.runId}>
            <span className="cs-dot" />
            {r.engine.toUpperCase()} / {r.mode} · {Math.round(r.ageMs / 1000)}s · {r.model || 'default model'} · {RISK_LABEL[r.risk] || r.risk}
            <button className="cs-cancel" onClick={() => void cancel(r.runId)} title="Cancel this run">cancel</button>
          </span>
        ))}
      <span className="cs-item" title="Task counts">tasks: {s.tasks.running} running · {s.tasks.queued} queued{(s.tasks.blocked || s.tasks.failed) ? ' · ' + s.tasks.blocked + ' blocked · ' + s.tasks.failed + ' failed' : ''}</span>
      <span className={'cs-item' + (s.approvals.pending > 0 ? ' cs-warn' : '')} title="Pending approvals">approvals: {s.approvals.pending}</span>
      <span className="cs-item" title="Leaf usage across durable runs">{s.usage.totalTokens.toLocaleString()} tok{s.usage.provenance ? ' · ' + s.usage.provenance : ''}</span>
      {s.budget && s.budget.thresholdTokens ? (
        <span className={'cs-item' + (s.budget.over && !s.budget.confirmed ? ' cs-warn' : '')} title={s.controls?.note || 'Usage budget'}>
          budget: {s.usage.totalTokens.toLocaleString()} / {s.budget.thresholdTokens.toLocaleString()} tok{s.budget.over && !s.budget.confirmed ? ' · paused' : ''}
        </span>
      ) : null}
      {s.warnings.map((w) => <span key={w.kind} className="cs-item cs-warn" title={w.message}>⚠ {w.kind}</span>)}
      {s.recentErrors.length > 0 && (
        <span className="cs-item cs-warn" title={s.recentErrors.map((e) => e.summary).join('\n')}>last error: {s.recentErrors[0].kind}</span>
      )}
      {err && <span className="cs-item cs-warn" title={err}>status stale</span>}
    </div>
  );
}
