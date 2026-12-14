import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { ApprovalRequest, DiffHunk, Stage, TimelineEntry } from '../types';
import { Markdown } from './Markdown';
import { DiffView } from './DiffView';

/** Live countdown to an approval deadline (epoch ms). Renders nothing when
 *  no deadline is set (expiry disabled). mm:ss under an hour, else H:MM:SS;
 *  turns urgent in the last 30s. Server remains the enforcer — this is
 *  display only. */
function ApprovalCountdown({ deadline }: { deadline?: number | null }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!deadline) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [deadline]);
  if (!deadline) return null;
  const msLeft = Math.max(0, deadline - now);
  const totalSec = Math.floor(msLeft / 1000);
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  const label = h > 0
    ? h + ':' + String(m).padStart(2, '0') + ':' + String(s).padStart(2, '0')
    : String(m).padStart(2, '0') + ':' + String(s).padStart(2, '0');
  const urgent = totalSec <= 30;
  return (
    <div className={'countdown-line' + (urgent ? ' urgent' : '')} title="The server expires this approval at the deadline if undecided (nothing applies)">
      ⏱ expires in <b>{label}</b>{urgent ? ' — decide soon or it times out' : ''}
    </div>
  );
}

export interface ThreadItem {
  kind: 'user' | 'assistant' | 'tool' | 'edit-proposed' | 'edit' | 'note' | 'plan' | 'summary' | 'mem-suggest' | 'swarm-worker';
  id: string;
  text?: string;
  name?: string;
  summary?: string;
  args?: Record<string, unknown>;
  resultPreview?: string;
  status?: 'running' | 'ok' | 'err' | 'denied';
  runId?: string;
  mode?: string;
  stageId?: string;
  path?: string;
  hunks?: DiffHunk[];
  before?: string;
  after?: string;
  add?: number;
  del?: number;
  tool?: string;
  workerIndex?: number;
  workerTitle?: string;
  workerRunId?: string;
  cancelled?: boolean;
  stageStatus?: 'pending' | 'applied' | 'rejected' | 'partial';
}

interface Props {
  items: ThreadItem[];
  approval: (ApprovalRequest & { detail?: string }) | null;
  onApprove: (mode: 'now' | 'stage' | 'reject') => void;
  onOpenStage: (stage: Stage) => void;
  onOpenFile: (path: string) => void;
  onCancelWorker?: (workerRunId: string) => void;
  stages: Map<string, Stage>;
  running: boolean;
}

function ToolCard({ item }: { item: ThreadItem }) {
  const [open, setOpen] = useState(false);
  const stat = item.status === 'running' ? <span className="tstat run">running…</span>
    : item.status === 'err' ? <span className="tstat err">failed</span>
    : item.status === 'denied' ? <span className="tstat err">denied</span>
    : <span className="tstat ok">done</span>;
  return (
    <div className="tool-card">
      <div className="tsum">
        <button className="tool-toggle" onClick={() => setOpen(!open)} aria-label={open ? 'Collapse' : 'Expand'}>{open ? '▾' : '▸'}</button>
        <span className="tool-name">{item.summary || item.name}</span>
        {stat}
      </div>
      {open && item.resultPreview && <div className="tres">{item.resultPreview}</div>}
      {open && !item.resultPreview && item.status === 'running' && <div className="tres dim">running…</div>}
    </div>
  );
}

function EditCard({ item, stage, onOpenStage, onOpenFile }: { item: ThreadItem; stage?: Stage; onOpenStage: (s: Stage) => void; onOpenFile: (p: string) => void }) {
  const isProposed = item.kind === 'edit-proposed';
  // Live cards read status from the server stage map; restored cards carry
  // the status synthesized during hydration (item.stageStatus).
  const status = stage?.status || item.stageStatus;
  return (
    <div className={'edit-card' + (isProposed ? ' proposed' : '')}>
      <div className="eh">
        <span>{isProposed ? '✎ proposed' : '✎'}</span>
        <button className="path-link" onClick={() => onOpenFile(item.path || '')}>{item.path}</button>
        <span className="plus">+{item.add || 0}</span>
        <span className="minus">−{item.del || 0}</span>
        {status && <span className={'stage-badge st-' + status}>{status}</span>}
        <span className="spacer" />
        {stage && <button className="mini-btn" onClick={() => onOpenStage(stage)}>Review diff</button>}
        {item.hunks && !stage && <button className="mini-btn" onClick={() => onOpenFile(item.path || '')}>Open</button>}
      </div>
      {item.hunks && <DiffView path={item.path || ''} hunks={item.hunks} compact />}
    </div>
  );
}

export function AgentThread({ items, approval, onApprove, onOpenStage, onOpenFile, onCancelWorker, stages, running }: Props) {
  const scrollRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [items.length, approval]);

  return (
    <div className="thread-wrap">
      <div ref={scrollRef} className="thread" aria-live="polite">
        {items.length === 0 && (
          <div className="thread-empty">
            <div className="empty-logo">&gt;_</div>
            <p><strong>Start a task</strong></p>
            <p className="dim">Describe a change, attach a file or selection, and review the agent’s proposed diff before anything touches disk.</p>
            <p className="dim small">Plan is read-only · Agent stages edits for your review · YOLO applies automatically</p>
          </div>
        )}
        {items.map((it) => {
          const stage = it.stageId ? stages.get(it.stageId) : undefined;
          switch (it.kind) {
            case 'user':
              return (
                <div key={it.id} className="msg user">
                  <div className="mhead"><span>YOU</span>{it.mode && <span className="dim">{it.mode}</span>}</div>
                  <div className="mbody" style={{ whiteSpace: 'pre-wrap' }}>{it.text}</div>
                </div>
              );
            case 'assistant':
              return (
                <div key={it.id} className="msg assistant">
                  <div className="mhead"><span>COMMAND CODE</span>{running && it.status === 'running' && <span className="spinner" aria-label="running" />}</div>
                  <Markdown text={it.text || ''} />
                </div>
              );
            case 'tool':
              return <ToolCard key={it.id} item={it} />;
            case 'edit-proposed':
            case 'edit':
              return <EditCard key={it.id} item={it} stage={stage} onOpenStage={onOpenStage} onOpenFile={onOpenFile} />;
            case 'plan':
              return (
                <div key={it.id} className="plan-card">
                  <div className="mhead">PLAN</div>
                  <Markdown text={it.text || ''} />
                </div>
              );
            case 'summary':
              return (
                <div key={it.id} className="summary-card">
                  <div className="mhead">RUN SUMMARY</div>
                  <Markdown text={it.text || ''} />
                </div>
              );
            case 'mem-suggest':
              return <div key={it.id} className="sys-note">💡 Memory suggested (review in Memory panel): “{it.text}”</div>;
            case 'swarm-worker': {
              const statTxt = it.status === 'running' ? 'running…' : it.cancelled ? 'cancelled' : it.status === 'ok' ? 'done' : 'failed';
              return (
                <div key={it.id} className="tool-card swarm-row">
                  <div className="tsum">
                    <span>🐝 worker {it.workerIndex}</span>
                    <span className="tool-name">{it.workerTitle}</span>
                    <span className={'tstat ' + (it.status === 'running' ? 'run' : it.status === 'ok' ? 'ok' : 'err')}>{statTxt}</span>
                    {it.status === 'running' && it.workerRunId && onCancelWorker && (
                      <button className="mini-btn danger" onClick={() => onCancelWorker(it.workerRunId!)}>■ worker</button>
                    )}
                  </div>
                  {it.text && <div className="tres">{it.text}</div>}
                </div>
              );
            }
            default:
              return <div key={it.id} className={'sys-note' + (it.status === 'err' ? ' err' : it.status === 'ok' ? ' ok' : '')}>{it.text}</div>;
          }
        })}
        {running && <div className="sys-note"><span className="spinner" /> working…</div>}
      </div>

      {approval && (
        <div className="approval-bar" role="alertdialog" aria-label="Approval needed">
          <div id="approvalText">
            <strong>Approval needed</strong> <span className="dim">({approval.kind === 'bash' ? 'shell command' : 'file edit'})</span>
            <div className="mono">{approval.detail || (approval.kind === 'bash' ? approval.command : approval.path)}</div>
            <ApprovalCountdown deadline={approval.deadline} />
            {approval.risk && (
              <div className="risk-line" title="Advisory only — typesafe/jev probabilities. You decide.">
                ⚠ Risk score (advisory): <b>{Math.round((approval.risk.risk ?? 0) * 100)}%</b>
                {approval.risk.recommended ? ' · suggested: ' + approval.risk.recommended : ''}
                {approval.risk.severityLabel ? ' · severity: ' + approval.risk.severityLabel : ''}
                <span className="dim"> — advisory only, you decide</span>
              </div>
            )}
          </div>
          <div className="approval-actions">
            <button className="mini-btn primary" onClick={() => onApprove('now')}>Approve &amp; apply</button>
            {approval.kind === 'edit' && <button className="mini-btn" onClick={() => onApprove('stage')}>Stage for review</button>}
            <button className="mini-btn danger" onClick={() => onApprove('reject')}>Reject</button>
          </div>
        </div>
      )}
    </div>
  );
}
