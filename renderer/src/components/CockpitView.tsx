import React, { useCallback, useEffect, useState } from 'react';
import { api, onEvent } from '../api';
import type { CockpitRun, CockpitTask } from '../types';

type DraftTask = Pick<CockpitTask, 'id' | 'title' | 'goal' | 'acceptanceCriteria' | 'dependencies' | 'priority'>;
type PlannerKind = 'swarm' | 'orchestrator';

interface Props { model: string | null; }

interface WorkflowInfo {
  id: string;
  label: string;
  description: string;
  engine: string;
  tier: string;
  runnable: boolean;
  mutates: boolean;
}

function draftId(): string {
  return 'draft-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 7);
}

function statusLabel(status: string): string {
  return status.replace('-', ' ');
}

export function CockpitView({ model }: Props) {
  const [tasks, setTasks] = useState<CockpitTask[]>([]);
  const [runs, setRuns] = useState<CockpitRun[]>([]);
  const [drafts, setDrafts] = useState<DraftTask[]>([]);
  const [goal, setGoal] = useState('');
  const [plannerKind, setPlannerKind] = useState<PlannerKind>('orchestrator');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [wfList, setWfList] = useState<WorkflowInfo[]>([]);
  const [wfQuery, setWfQuery] = useState('');
  const [wfResult, setWfResult] = useState('');

  useEffect(() => {
    void api<{ workflows: WorkflowInfo[] }>('/api/workflows')
      .then((r) => setWfList(r.workflows || []))
      .catch(() => {});
  }, []);

  const runWorkflow = async (id: string) => {
    if (busy) return;
    setBusy(true); setError(''); setNotice('');
    try {
      const inputs = id === 'memory.search' ? { q: wfQuery.trim() || 'fixture' } : {};
      const r = await api<{ result: unknown }>('/api/workflows', { method: 'POST', body: JSON.stringify({ id, inputs }) });
      setWfResult(JSON.stringify(r.result, null, 2).slice(0, 4000));
      setNotice('Workflow ' + id + ' completed.');
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  };

  const refresh = useCallback(async () => {
    try {
      const r = await api<{ tasks: CockpitTask[]; runs: CockpitRun[] }>('/api/tasks');
      setTasks(r.tasks || []);
      setRuns(r.runs || []);
      setError('');
    } catch (e) { setError((e as Error).message); }
  }, []);

  useEffect(() => {
    void refresh();
    const unsubscribe = onEvent((event) => {
      if (['task-created', 'task-updated', 'run-start', 'run-done', 'run-error', 'run-aborted', 'budget-paused'].includes(event.type)) void refresh();
    });
    const timer = window.setInterval(() => { void refresh(); }, 5000);
    return () => { unsubscribe(); window.clearInterval(timer); };
  }, [refresh]);

  const updateDraft = (id: string, patch: Partial<DraftTask>) => {
    setDrafts((prev) => prev.map((task) => task.id === id ? { ...task, ...patch } : task));
  };

  const addManualTask = () => {
    const text = goal.trim();
    if (!text) { setError('Enter a goal before adding a task.'); return; }
    setDrafts((prev) => [...prev, {
      id: draftId(), title: text.slice(0, 120), goal: text,
      acceptanceCriteria: [], dependencies: [], priority: prev.length,
    }]);
    setGoal(''); setError(''); setNotice('Task added to the plan editor.');
  };

  const decompose = async () => {
    const text = goal.trim();
    if (!text || busy) return;
    setBusy(true); setError(''); setNotice('Asking the planner for an editable proposal…');
    try {
      const r = await api<{ draft: DraftTask[]; kind: PlannerKind }>('/api/tasks/decompose', {
        method: 'POST', body: JSON.stringify({ goal: text, kind: plannerKind, model }),
      });
      setDrafts(r.draft || []);
      setGoal(text);
      setNotice('Planner proposal loaded. Review task prompts and dependencies before saving or running it.');
    } catch (e) { setError((e as Error).message); setNotice(''); }
    finally { setBusy(false); }
  };

  const savePlan = async (): Promise<CockpitTask[]> => {
    if (!drafts.length) throw new Error('Add at least one task to the plan.');
    const r = await api<{ tasks: CockpitTask[] }>('/api/tasks', {
      method: 'POST', body: JSON.stringify({ tasks: drafts.map(({ id, title, goal: taskGoal, acceptanceCriteria, dependencies, priority }) => ({ id, title, goal: taskGoal, acceptanceCriteria, dependencies, priority })) }),
    });
    setDrafts([]);
    await refresh();
    return r.tasks || [];
  };

  const saveOnly = async () => {
    if (busy) return;
    setBusy(true); setError('');
    try {
      const saved = await savePlan();
      setNotice('Saved ' + saved.length + ' task(s). Queue them when you are ready.');
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  };

  const runPlan = async () => {
    if (busy) return;
    setBusy(true); setError('');
    try {
      const saved = await savePlan();
      const r = await api<{ queued: { taskId: string }[] }>('/api/tasks/dispatch', {
        method: 'POST', body: JSON.stringify({ taskIds: saved.map((task) => task.id), engine: 'api', mode: 'agent', model }),
      });
      setNotice('Queued ' + (r.queued || []).length + ' task(s) in serial order. Agents use the supervised API engine.');
      await refresh();
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  };

  const runAction = async (task: CockpitTask) => {
    setBusy(true); setError('');
    try {
      if (['failed', 'blocked', 'cancelled'].includes(task.status)) {
        await api('/api/tasks/' + encodeURIComponent(task.id) + '/retry', { method: 'POST', body: JSON.stringify({ engine: 'api', mode: 'agent', model }) });
      } else {
        await api('/api/tasks/' + encodeURIComponent(task.id) + '/queue', { method: 'POST', body: JSON.stringify({ engine: 'api', mode: 'agent', model }) });
      }
      setNotice('Task submitted to the serial scheduler.');
      await refresh();
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  };

  const cancelTask = async (task: CockpitTask) => {
    setBusy(true); setError('');
    try {
      await api('/api/tasks/' + encodeURIComponent(task.id) + '/cancel', { method: 'POST', body: JSON.stringify({ cascade: false }) });
      setNotice('Task cancellation requested.');
      await refresh();
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  };

  const titleFor = (taskId: string) => tasks.find((task) => task.id === taskId)?.title || taskId;
  const latestRun = (taskId: string) => runs.filter((run) => run.taskId === taskId).sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0))[0];
  const runnableDraft = drafts.length > 0 && drafts.every((task) => task.title.trim() && task.goal.trim());

  return (
    <div className="cockpit-view">
      <header className="cockpit-header">
        <div>
          <div className="cockpit-eyebrow">TASK OPERATIONS</div>
          <h1>Cockpit</h1>
          <p>Draft a task graph, inspect the plan, then dispatch through the supervised API agent.</p>
        </div>
        <div className="cockpit-summary" aria-label="Task summary">
          <span><strong>{tasks.length}</strong> tasks</span>
          <span><strong>{runs.filter((run) => ['running', 'starting'].includes(run.status)).length}</strong> active</span>
          <span><strong>{runs.filter((run) => run.status === 'queued').length}</strong> queued</span>
        </div>
      </header>

      {error && <div className="cockpit-alert error" role="alert">{error}</div>}
      {notice && <div className="cockpit-alert" role="status">{notice}</div>}

      <div className="cockpit-grid">
        <section className="cockpit-card cockpit-authoring" aria-labelledby="task-authoring-title">
          <div className="cockpit-card-head">
            <div><div className="cockpit-eyebrow">AUTHOR</div><h2 id="task-authoring-title">New task plan</h2></div>
            <span className="cockpit-engine">API · Agent · {model || 'default model'}</span>
          </div>
          <label className="cockpit-label" htmlFor="cockpit-goal">Goal</label>
          <textarea id="cockpit-goal" value={goal} onChange={(e) => setGoal(e.target.value)} rows={4} placeholder="Describe the outcome and constraints…" />
          <div className="cockpit-actions">
            <label className="cockpit-inline-label">Planner shape
              <select value={plannerKind} onChange={(e) => setPlannerKind(e.target.value as PlannerKind)}>
                <option value="orchestrator">Ordered stages</option>
                <option value="swarm">Independent tasks</option>
              </select>
            </label>
            <button className="mini-btn" onClick={() => void decompose()} disabled={busy || !goal.trim()}>{busy ? 'Working…' : 'Draft with AI'}</button>
            <button className="mini-btn" onClick={addManualTask} disabled={busy || !goal.trim()}>Add task</button>
          </div>

          {drafts.length > 0 && (
            <div className="cockpit-plan-editor">
              <div className="cockpit-plan-head"><strong>Plan editor</strong><span>{drafts.length} proposed tasks · edits stay local until saved</span></div>
              {drafts.map((task, index) => (
                <article className="cockpit-draft" key={task.id}>
                  <div className="cockpit-draft-title">
                    <span className="cockpit-index">{String(index + 1).padStart(2, '0')}</span>
                    <input value={task.title} onChange={(e) => updateDraft(task.id, { title: e.target.value })} aria-label={'Task ' + (index + 1) + ' title'} placeholder="Task title" />
                    <button className="mini-btn danger" onClick={() => setDrafts((prev) => prev.filter((item) => item.id !== task.id).map((item) => ({ ...item, dependencies: item.dependencies.filter((dep) => dep !== task.id) })))} aria-label={'Remove task ' + (index + 1)}>Remove</button>
                  </div>
                  <textarea value={task.goal} onChange={(e) => updateDraft(task.id, { goal: e.target.value })} rows={3} aria-label={'Task ' + (index + 1) + ' prompt'} placeholder="Self-contained task instructions" />
                  <label className="cockpit-label">Depends on
                    <select multiple value={task.dependencies} onChange={(e) => updateDraft(task.id, { dependencies: Array.from(e.currentTarget.selectedOptions, (option) => option.value) })} aria-label={'Task ' + (index + 1) + ' dependencies'}>
                      {drafts.filter((other) => other.id !== task.id).map((other) => <option key={other.id} value={other.id}>{other.title || other.id}</option>)}
                    </select>
                  </label>
                  <label className="cockpit-label">Acceptance checks <span className="dim">one per line</span>
                    <textarea value={task.acceptanceCriteria.join('\n')} onChange={(e) => updateDraft(task.id, { acceptanceCriteria: e.target.value.split('\n').map((x) => x.trim()).filter(Boolean) })} rows={2} placeholder="Relevant tests pass" />
                  </label>
                </article>
              ))}
              <div className="cockpit-actions sticky-actions">
                <button className="mini-btn" onClick={() => setDrafts((prev) => [...prev, { id: draftId(), title: 'New task', goal: '', acceptanceCriteria: [], dependencies: [], priority: prev.length }])}>Add another task</button>
                <span className="spacer" />
                <button className="mini-btn" onClick={() => void saveOnly()} disabled={busy || !runnableDraft}>Save plan</button>
                <button className="mini-btn primary" onClick={() => void runPlan()} disabled={busy || !runnableDraft}>Save &amp; run plan</button>
              </div>
            </div>
          )}
        </section>

        <section className="cockpit-card cockpit-board" aria-labelledby="task-board-title">
          <div className="cockpit-card-head">
            <div><div className="cockpit-eyebrow">QUEUE</div><h2 id="task-board-title">Workspace tasks</h2></div>
            <button className="mini-btn" onClick={() => void refresh()}>Refresh</button>
          </div>
          {!tasks.length && <div className="cockpit-empty">No saved tasks yet. Add one manually or draft a plan with the planner.</div>}
          <div className="cockpit-task-list">
            {tasks.map((task) => {
              const run = latestRun(task.id);
              const active = ['running', 'starting', 'queued'].includes(task.status);
              const canRetry = ['failed', 'blocked', 'cancelled'].includes(task.status);
              return (
                <article className="cockpit-task" key={task.id}>
                  <div className="cockpit-task-main">
                    <div className="cockpit-task-title"><span className={'cockpit-status status-' + task.status}>{statusLabel(task.status)}</span><strong>{task.title || task.goal}</strong></div>
                    <p>{task.goal}</p>
                    <div className="cockpit-meta">
                      <span>{task.dependencies.length ? 'After: ' + task.dependencies.map(titleFor).join(', ') : 'No dependencies'}</span>
                      {run && <span>Attempt {run.id} · {run.engine.toUpperCase()} / {run.mode.toUpperCase()}</span>}
                      {run?.usage?.totalTokens != null && <span>{run.usage.totalTokens.toLocaleString()} tokens</span>}
                      {run?.failureReason && <span className="cockpit-failure">{run.failureReason}</span>}
                    </div>
                    {run && Array.isArray(run.children) && run.children.length > 0 && (
                      <div className="cockpit-workers" aria-label="Run workers">
                        {run.children.map((c) => (
                          <span key={c.kind + c.index} className={'cockpit-worker status-' + c.status} title={c.error || c.title}>
                            {c.kind === 'stage' ? 'Stage' : 'Worker'} {c.index + 1} · {c.status}{c.changedFiles ? ' · ' + c.changedFiles + ' file' + (c.changedFiles === 1 ? '' : 's') : ''}{c.usageTokens != null ? ' · ' + c.usageTokens.toLocaleString() + ' tok' : ''}
                          </span>
                        ))}
                      </div>
                    )}
                    {run?.isolated === false && (
                      <div className="cockpit-footer-note">Shared workspace root — concurrent workers may race (no worktree isolation).</div>
                    )}
                  </div>
                  <div className="cockpit-task-actions">
                    {active
                      ? <button className="mini-btn danger" disabled={busy} onClick={() => void cancelTask(task)}>Cancel</button>
                      : <button className={'mini-btn' + (canRetry ? ' primary' : '')} disabled={busy || task.status === 'done'} onClick={() => void runAction(task)}>{canRetry ? 'Retry' : 'Queue'}</button>}
                  </div>
                </article>
              );
            })}
          </div>
          <div className="cockpit-footer-note">Queue execution is serial (one active task), uses the app-managed API engine, and keeps Agent edits approval-gated. CLI/YOLO dispatch is intentionally unavailable here.</div>
        </section>

        <section className="cockpit-card" aria-labelledby="workflow-palette-title">
          <div className="cockpit-card-head">
            <div><div className="cockpit-eyebrow">WORKFLOWS</div><h2 id="workflow-palette-title">Typed workflows</h2></div>
            <span className="cockpit-engine">server-owned · validated</span>
          </div>
          <p className="dim">Explicit, typed operations from the capability registry. CLI/TTY-only actions are not listed here because they are not runnable in this build.</p>
          <div className="cockpit-actions">
            {wfList.filter((w) => w.runnable && !w.mutates).map((w) => (
              <button key={w.id} className="mini-btn" disabled={busy} title={w.description} onClick={() => void runWorkflow(w.id)}>
                {w.label}
              </button>
            ))}
          </div>
          <label className="cockpit-label" htmlFor="wf-query">Memory query (used by Search memory)</label>
          <input id="wf-query" className="cockpit-input" value={wfQuery} onChange={(e) => setWfQuery(e.target.value)} placeholder="e.g. build command" />
          {wfResult && <pre className="cockpit-wf-result" aria-live="polite">{wfResult}</pre>}
        </section>
      </div>
    </div>
  );
}
