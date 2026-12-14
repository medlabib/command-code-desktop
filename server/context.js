'use strict';
/* Context builder: assembles exactly what goes to the model and reports it
 * (context inspector). Pipeline order is deterministic and budgeted:
 *   instructions → git state → open file/selection → memory → history summary
 * Token accounting is approximate (chars/4) — labelled as estimate in UI.
 */

const fs = require('fs');
const { discoverInstructions, retrieve } = require('./memory');
const ws = require('./workspace');
const { isExcludedFromContext, isSensitivePath } = require('./helpers');

function estTokens(text) { return Math.ceil(String(text || '').length / 4); }

async function buildContext({ root, prompt, snapshot, history, git, budgetTokens = 32000 }) {
  const sections = [];
  const push = (kind, title, text, meta = {}) => {
    if (text == null || String(text).trim() === '') return;
    sections.push({ kind, title, text: String(text), tokens: estTokens(text), ...meta });
  };

  // 1. Workspace instructions (files + provenance)
  const instructions = discoverInstructions(root, snapshot && snapshot.filePath);
  for (const ins of instructions) push('instruction', ins.rel, ins.text, { bytes: ins.bytes });

  // 2. Git state (branch + dirty count)
  if (git) {
    if (git.unavailable) push('git', 'Git state', 'Git is unavailable in this environment (' + (git.error || 'failed to run') + '). Do not assume the workspace is or is not a repository, and do not assume there are no uncommitted changes.');
    else if (git.repo) push('git', 'Git state', 'Branch: ' + git.branch + '\nChanged files (' + git.files.length + '):\n' + git.files.slice(0, 30).map((f) => f.code + ' ' + f.path).join('\n'));
    else push('git', 'Git state', 'Not a git repository.');
  }

  // 3. Open file + selection (bounded). Sensitive/ignored files are withheld
  // from automatic inclusion and reported in the inspector (guide decision 6:
  // avoid sending unrelated or secret-bearing files; keep it visible).
  const truncatedEarly = [];
  const excluded = [];
  if (snapshot && snapshot.filePath && snapshot.content != null) {
    if (isExcludedFromContext(root, snapshot.filePath, false)) {
      excluded.push({ path: snapshot.filePath, reason: isSensitivePath(snapshot.filePath) ? 'sensitive file (possible secret)' : 'matched .gitignore' });
    } else {
      // Bounded inclusion — truncation is MARKED in the text the model sees
      // (and listed in inspect.truncated), never silent: a partial file must
      // not be mistaken for the whole file.
      const openText = String(snapshot.content);
      if (openText.length > 12000) {
        push('open-file', snapshot.filePath, openText.slice(0, 12000) + '\n[…truncated ' + (openText.length - 12000) + ' chars — file is larger than the inclusion bound…]', {});
        truncatedEarly.push(snapshot.filePath + ' (open file)');
      } else {
        push('open-file', snapshot.filePath, openText, {});
      }
      if (snapshot.selection) {
        const selText = String(snapshot.selection);
        if (selText.length > 4000) {
          push('selection', 'Selection in ' + snapshot.filePath, selText.slice(0, 4000) + '\n[…truncated ' + (selText.length - 4000) + ' chars…]', {});
          truncatedEarly.push('selection (open file)');
        } else {
          push('selection', 'Selection in ' + snapshot.filePath, selText, {});
        }
      }
    }
  }

  // 4. Memory (lexical, budgeted, user-approved only)
  const memItems = retrieve(root, prompt + ' ' + (snapshot && snapshot.filePath || ''), { budgetChars: 4000, limit: 8 });
  if (memItems.length) {
    push('memory', 'Memory (' + memItems.length + ' items)', memItems.map((m) => '- [' + m.scope + (m.tags && m.tags.length ? ' · ' + m.tags.join(', ') : '') + '] ' + m.text).join('\n'), { items: memItems.map((m) => m.id) });
  }

  // 5. History: rolling summary if provided by session, else raw tail.
  // The compacted-history summary arrives as a leading {role:'system'}
  // entry ("Summary of earlier conversation:…"). It is folded into the
  // SYSTEM prompt below (as its own section), NOT left in history: every
  // provider adapter drops system-role history entries expecting them in
  // the separate system param — leaving it in history would silently lose
  // it on Anthropic/Responses/Google routes. Only the exact marker prefix
  // is honored (arbitrary client system entries are never promoted).
  let historyForModel = [];
  const rawHist = history || [];
  const summaryEntry = rawHist.find((h) => h && h.role === 'system' && String(h.content || '').startsWith('Summary of earlier conversation:'));
  const hist = rawHist.filter((h) => h && (h.role === 'user' || h.role === 'assistant'));
  let droppedHistory = 0;
  if (hist.length) {
    const tail = hist.slice(-16);
    droppedHistory = hist.length - tail.length;
    historyForModel = tail.map((h) => {
      const c = String(h.content || '');
      return { role: h.role, content: c.length > 6000 ? c.slice(0, 6000) + '\n[…truncated ' + (c.length - 6000) + ' chars…]' : c };
    });
  }

  // Budget enforcement: drop instruction bodies from the end first (keep provenance list)
  let total = sections.reduce((a, s) => a + s.tokens, 0) + historyForModel.reduce((a, h) => a + estTokens(h.content), 0);
  const truncated = [...truncatedEarly];
  for (let i = sections.length - 1; i >= 0 && total > budgetTokens; i--) {
    const s = sections[i];
    if (s.kind === 'instruction') {
      truncated.push(s.title);
      total -= s.tokens;
      s.text = '[omitted: over context budget — open the file to include it]';
      s.tokens = estTokens(s.text);
    }
  }

  const systemParts = [
    'You are Command Code, an expert autonomous coding agent working inside a user workspace.',
    'Workspace root: ' + root,
    '',
    'Rules:',
    '- Use tools to read/edit files. Prefer edit_file with exact strings over rewriting whole files.',
    '- Edits are staged for review: propose them, the user applies or rejects.',
    '- After edits are applied, run the relevant build/test command with bash to verify (when obvious).',
    '- Be concise. Explain what you changed and why. Include file paths.',
    '- Never invent file contents; read first.',
  ];
  for (const s of sections) {
    if (s.kind === 'instruction') systemParts.push('', '## Instructions from ' + s.title + '\n' + s.text);
    else if (s.kind === 'git') systemParts.push('', '## ' + s.title + '\n' + s.text);
    else if (s.kind === 'memory') systemParts.push('', '## ' + s.title + '\n' + s.text);
  }
  if (summaryEntry) {
    systemParts.push('', '## Earlier conversation (rolling summary)\n' + String(summaryEntry.content || '').slice(0, 8000));
  }
  // open-file goes into the user message (so it doesn't dominate system prompt)
  const openFileSection = sections.find((s) => s.kind === 'open-file');
  const selectionSection = sections.find((s) => s.kind === 'selection');

  return {
    system: systemParts.join('\n'),
    history: historyForModel,
    openFile: openFileSection ? { path: openFileSection.title, content: openFileSection.text } : null,
    selection: selectionSection ? selectionSection.text : null,
    inspect: {
      budgetTokens,
      // No double-count: systemParts already embeds instruction/git/memory
      // sections + summary; history and open-file/selection ride separately.
      estimatedTokens: estTokens(systemParts.join('\n')) + historyForModel.reduce((a, h) => a + estTokens(h.content), 0) + sections.filter((s) => s.kind === 'open-file' || s.kind === 'selection').reduce((a, s) => a + s.tokens, 0),
      sections: [
        ...sections.map((s) => ({ kind: s.kind, title: s.title, tokens: s.tokens, bytes: s.bytes || s.text.length, items: s.items || undefined })),
        ...(summaryEntry ? [{ kind: 'history-summary', title: 'Rolling summary', tokens: estTokens(String(summaryEntry.content || '')), bytes: String(summaryEntry.content || '').length }] : []),
      ],
      excluded,
      truncated,
      instructions: instructions.map((i) => i.rel),
      memoryItems: memItems.map((m) => ({ id: m.id, scope: m.scope, score: m.score, preview: m.text.slice(0, 120) })),
      historyMessages: historyForModel.length,
      historyDropped: droppedHistory,
      historySummaryIncluded: !!summaryEntry,
      overBudget: total > budgetTokens,
    },
  };
}

module.exports = { buildContext, estTokens };
