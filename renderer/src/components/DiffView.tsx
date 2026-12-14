import React from 'react';
import type { DiffHunk } from '../types';

interface Props {
  path: string;
  hunks: DiffHunk[];
  selected?: Set<number>;
  onToggleHunk?: (index: number) => void;
  compact?: boolean;
}

export function DiffView({ path, hunks, selected, onToggleHunk, compact }: Props) {
  return (
    <div className="diff-view-panel">
      <div className="diff-file-head">{path}</div>
      {hunks.map((h, hi) => {
        const isSel = !selected || selected.has(hi);
        return (
          <div key={hi} className={'diff-hunk' + (isSel ? '' : ' hunk-off')}>
            <div className="diff-hunk-head">
              {onToggleHunk && (
                <label className="hunk-check">
                  <input type="checkbox" checked={isSel} onChange={() => onToggleHunk(hi)} aria-label={'Apply hunk ' + (hi + 1)} />
                </label>
              )}
              <span>@@ −{h.oldStart} +{h.newStart} @@</span>
            </div>
            {(compact ? h.lines.slice(0, 24) : h.lines).map((l, li) => {
              const cls = l.t === '+' ? 'add' : l.t === '-' ? 'del' : 'ctx';
              return (
                <div key={li} className={'dl ' + cls}>
                  <span className="ln">{l.oldLn ?? ''}</span>
                  <span className="ln">{l.newLn ?? ''}</span>
                  <span className="sign">{l.t === ' ' ? ' ' : l.t}</span>
                  <span className="dtext">{l.text}</span>
                </div>
              );
            })}
          </div>
        );
      })}
      {compact && hunks.some((h) => h.lines.length > 24) && <div className="dim small" style={{ padding: '4px 14px' }}>… truncated preview</div>}
    </div>
  );
}
