'use strict';
/* Agent tool definitions (OpenAI function-calling shape) + executors.
 * Edits are STAGED: executors create a stage record + checkpoint and emit
 * `edit-proposed`; nothing touches disk until apply. In yolo mode the
 * approval callback auto-approves and the executor applies immediately
 * (legacy-compatible `edit` event). Validation runs before any approval:
 * schema-ish required-field checks + path guards.
 */

const fs = require('fs');
const path = require('path');
const { run, shellFor, safeResolve, safeResolveReal, relOf, diffLines, countChanges, IGNORE_DIRS, isSensitivePath } = require('./helpers');
const ws = require('./workspace');
const staging = require('./staging');

function fn(name, description, properties, required) {
  return {
    type: 'function',
    function: {
      name, description,
      parameters: { type: 'object', properties, required: required || [], additionalProperties: true },
    },
  };
}

const TOOLS = [
  fn('read_file', 'Read a text file from the workspace and return its contents with line numbers.', {
    path: { type: 'string', description: 'Relative path inside the workspace.' },
  }, ['path']),
  fn('read_range', 'Read a line range of a file (1-based, inclusive).', {
    path: { type: 'string' },
    start_line: { type: 'number' },
    end_line: { type: 'number' },
  }, ['path']),
  fn('list_files', 'List files in a workspace directory (recursive when recursive=true).', {
    path: { type: 'string', description: 'Directory relative path; "" for root.' },
    recursive: { type: 'boolean' },
  }),
  fn('search_files', 'Search the workspace for files whose path contains a query.', {
    query: { type: 'string' },
  }, ['query']),
  fn('grep', 'Search file contents for a literal string. Returns matching lines.', {
    query: { type: 'string' },
    path: { type: 'string', description: 'Optional sub-directory to scope the search.' },
  }, ['query']),
  fn('edit_file', 'Propose replacing an exact string in a file (must match exactly once unless replace_all). Staged for review.', {
    path: { type: 'string' },
    old_string: { type: 'string', description: 'Exact text to replace.' },
    new_string: { type: 'string', description: 'Replacement text.' },
    replace_all: { type: 'boolean' },
  }, ['path', 'old_string', 'new_string']),
  fn('write_file', 'Propose creating or overwriting a whole file (staged for review).', {
    path: { type: 'string' },
    content: { type: 'string' },
  }, ['path', 'content']),
  fn('delete_file', 'Propose deleting a file (staged for review).', {
    path: { type: 'string' },
  }, ['path']),
  fn('bash', 'Run a shell command in the workspace (PowerShell on Windows). Use for builds, tests, git, etc. Output is truncated.', {
    command: { type: 'string' },
    timeout_ms: { type: 'number', description: 'Timeout in milliseconds (default 120000).' },
  }, ['command']),
  fn('run_tests', 'Discover and run the project test command (package.json test script, Makefile, pytest, or go test). Requires approval like bash; returns exit code and bounded output.', {
    timeout_ms: { type: 'number', description: 'Timeout in milliseconds (default 300000).' },
  }),
  fn('diagnostics', 'Read-only workspace diagnostics: package scripts, JSON validity of project config files, and pending staged edits. No shell.', {}),
  fn('git_status', 'Show git branch, changed files (porcelain) and recent commits.', {}),
  fn('git_diff', 'Show the git diff for a path (default: whole workspace).', {
    path: { type: 'string' },
  }),
  fn('memory_search', 'Search approved project/user memory for relevant facts.', {
    query: { type: 'string' },
  }, ['query']),
  fn('memory_suggest', 'Suggest a memory for the user to approve (does NOT save it directly).', {
    text: { type: 'string' },
    tags: { type: 'array', items: { type: 'string' } },
  }, ['text']),
];

const WRITE_TOOLS = new Set(['edit_file', 'write_file', 'delete_file', 'bash', 'run_tests']);

function truncate(s, max = 30000) {
  s = String(s == null ? '' : s);
  return s.length > max ? s.slice(0, max) + '\n…[truncated ' + (s.length - max) + ' chars]' : s;
}

function validateToolArgs(name, args) {
  const need = {
    read_file: ['path'], read_range: ['path'], search_files: ['query'], grep: ['query'],
    edit_file: ['path', 'old_string', 'new_string'], write_file: ['path', 'content'],
    delete_file: ['path'], bash: ['command'], memory_search: ['query'], memory_suggest: ['text'],
  }[name] || [];
  for (const k of need) {
    if (args[k] == null || args[k] === '') return 'missing required argument: ' + k;
  }
  return null;
}

/*
 * Execute one tool call.
 * ctx: { root, mode, approve(kind,payload)->Promise<boolean|'stage'>, emit, signal, runId, staged:boolean }
 * Staging contract:
 *  - mode agent/plan-gated: edit/write/delete create a stage, emit edit-proposed, ask approve('edit',...)
 *    -> approve returns true (apply now) / false (reject) / 'stage' (leave staged for UI review)
 *  - mode yolo (autoApprove): approve returns true immediately; stage applied atomically + `edit` event (compat)
 */
async function executeTool(name, args, ctx) {
  const root = ctx.root;
  args = args || {};
  // MCP gate (guide Phase 4 exit gate): namespaced MCP tools NEVER execute
  // in the API engine — the in-process MCP client is not built yet, and the
  // registry permission table is deny-by-default. Refuse loudly (with the
  // policy reason) instead of silently ignoring, so a model/tool-list bug
  // can never bypass the permission model.
  if (String(name).startsWith('mcp:')) {
    let policyNote = 'deny-by-default';
    try {
      const mcp = require('./mcp');
      policyNote = mcp.permissionFor(mcp.loadMcpConfig(root).permissions, String(name));
      mcp.assertMcpAllowed(root, String(name)); // throws unless explicitly allowed
      policyNote = 'allowed by policy but no in-process MCP client is built yet — use the CLI engine (cmdc speaks MCP natively)';
    } catch (e) {
      policyNote = String(e && e.message || e);
    }
    return '[mcp blocked] Tool "' + name + '" refused by the API engine (' + policyNote + '). MCP execution runs through the CLI engine.';
  }
  // Read-only gate (defense in depth): the agent loop already withholds
  // WRITE_TOOLS in plan mode and refuses them at execution, but the executor
  // must not trust any single caller's ctx — a plan-mode ctx (or one flagged
  // readOnly) refuses writes/shell here even if its approve() would agree.
  // Swarm/orchestrator workers run yolo contexts by design and are unaffected.
  if ((ctx.mode === 'plan' || ctx.readOnly === true) && WRITE_TOOLS.has(name)) {
    return '[plan blocked] Tool "' + name + '" is not available in read-only (plan) mode.';
  }
  const invalid = validateToolArgs(name, args);
  if (invalid) return '[' + name + ' invalid] ' + invalid + '.';
  // Pre-flight path guard for write targets (lexical + symlink-aware where it exists).
  if (['edit_file', 'write_file', 'delete_file'].includes(name) && args.path) {
    const p = String(args.path);
    try { safeResolveReal(root, p); }
    catch (e) { return { error: 'Blocked: ' + (e && e.message || e) + ' ("' + p + '"). Use a workspace-relative path.' }; }
  }
  // Sensitive-target gate (all file tools): the context builder withholds
  // secrets/gitignored paths from automatic inclusion, but direct tool reads
  // bypassed that entirely — `read_file .env` returned the secrets into the
  // transcript. Refuse sensitive paths (.env, keys, credential dirs) and the
  // app-state subtree (.cmd-ui) at the executor, for reads AND writes alike.
  // Bash remains the conscious escape hatch (per-command human approval).
  if (['read_file', 'read_range', 'edit_file', 'write_file', 'delete_file'].includes(name) && args.path) {
    const p = String(args.path).replace(/\\/g, '/');
    const segs = p.split('/').filter(Boolean);
    if (isSensitivePath(p) || segs.includes('.cmd-ui')) {
      return { error: 'Blocked: "' + p + '" is a sensitive or app-state path and cannot be accessed by file tools. Use bash (with approval) if you truly need it.' };
    }
  }
  try {
    switch (name) {
      case 'read_file': {
        let f;
        try { f = ws.readFile(root, args.path); }
        catch (e) {
          if (/too large/i.test(String(e && e.message || e))) {
            // Oversized: serve the first window via the streaming range reader
            // instead of failing the turn — with the cap stated up front.
            const r = ws.readRange(root, args.path, 1, 2000);
            if (r.binary) return 'Binary file: ' + r.path;
            const total = r.totalLines != null ? r.totalLines + ' lines total' : 'scan truncated (huge file)';
            return truncate('[file exceeds the 2 MB whole-read cap — showing lines 1-' + r.endLine + ' of ' + total + '; use read_range for other windows]\n' + r.content);
          }
          throw e;
        }
        if (f.binary) return 'Binary file (' + f.size + ' bytes): ' + f.path;
        const lines = f.content.split('\n');
        const numbered = lines.slice(0, 2000).map((l, i) => String(i + 1).padStart(4, ' ') + '  ' + l).join('\n');
        return truncate(numbered);
      }
      case 'read_range': {
        const r = ws.readRange(root, args.path, args.start_line, args.end_line);
        if (r.binary) return 'Binary file: ' + r.path;
        const total = r.totalLines != null ? String(r.totalLines) : 'unknown (scan truncated)';
        const note = r.truncated ? ' [scan truncated — totalLines unknown]' : '';
        return truncate(r.path + ' lines ' + r.startLine + '-' + r.endLine + ' of ' + total + note + '\n' + r.content);
      }
      case 'list_files': {
        const rel = args.path || '';
        // Explicit listings into excluded dirs (caches, app state) return the
        // same nothing as encountering them mid-walk — no side door.
        const relSegs = String(rel).split(/[\\/]/).filter(Boolean);
        if (relSegs.some((s) => IGNORE_DIRS.has(s))) return '(excluded directory — caches and app state are not listed)';
        const abs = safeResolve(root, rel);
        const lines = [];
        let listTruncated = false;
        const walk = (dir, prefix, depth) => {
          if (listTruncated) return;
          for (const e of fs.readdirSync(safeResolve(root, dir), { withFileTypes: true })) {
            if (lines.length >= 2000) { listTruncated = true; return; }
            // Same exclusion set as tree/search/grep (shared IGNORE_DIRS):
            // caches, build output, and app state (.cmd-ui) stay out of the
            // agent's listing — and therefore out of its read path entirely.
            // Sensitive dirs (.ssh, .aws, ...) are skipped on the same grounds.
            if (e.isDirectory() && (IGNORE_DIRS.has(e.name) || isSensitivePath(prefix ? prefix + '/' + e.name : e.name))) continue;
            const p = prefix ? prefix + '/' + e.name : e.name;
            lines.push(p + (e.isDirectory() ? '/' : ''));
            if (e.isDirectory() && depth > 0) walk(path.join(dir, e.name), p, depth - 1);
          }
        };
        walk(rel, '', args.recursive ? 4 : 0);
        // Note FIRST: the 12K truncate below keeps the head, so a trailing
        // note on a full listing would be silently sliced away.
        const note = listTruncated ? '[…listing truncated at 2000 entries — narrow the path…]\n' : '';
        return truncate(note + lines.join('\n'), 12000);
      }
      case 'search_files': {
        const r = ws.searchFiles(root, args.query);
        const suffix = r.truncated ? '\n[…truncated at ' + r.results.length + ' matches (' + r.scanned + ' files scanned) — narrow the query for completeness…]' : '';
        return truncate((r.results.join('\n') || '(no matches)') + suffix);
      }
      case 'grep': {
        const sub = args.path ? safeResolve(root, args.path) : root;
        const subRel = relOf(root, sub);
        const r = ws.grepFiles(root, args.query, subRel ? { onlyUnder: subRel } : {});
        const suffix = r.truncated ? '\n[…truncated at ' + r.results.length + ' hits (' + r.scanned + ' files scanned) — narrow the query/path for completeness…]' : '';
        return truncate((r.results.map((h) => h.path + ':' + h.line + ': ' + h.text).join('\n') || '(no matches)') + suffix);
      }
      case 'edit_file':
      case 'write_file':
      case 'delete_file': {
        return await proposeEdit(name, args, ctx);
      }
      case 'bash': {
        const cmd = String(args.command || '');
        const ok = await ctx.approve('bash', { command: cmd, tool: name });
        if (ok === 'timeout') return 'Approval timed out — shell command NOT run.';
        if (!ok) return 'User rejected shell command.';
        const sh = shellFor();
        const r = await run(sh.cmd, sh.argsFor(cmd),
          { cwd: root, timeoutMs: args.timeout_ms || 120000, maxOut: 512 * 1024 });
        return truncate('[exit ' + r.code + ']\n' + r.stdout + (r.stderr ? '\n[stderr]\n' + r.stderr : ''));
      }
      case 'run_tests': {
        const discovered = discoverTestCommand(root);
        if (!discovered) return 'No test command discovered (looked for package.json "test" script, Makefile test target, pytest config, go.mod). Use bash with an explicit command instead.';
        const ok = await ctx.approve('bash', { command: discovered.display, tool: name });
        if (ok === 'timeout') return 'Approval timed out — test command NOT run.';
        if (!ok) return 'User rejected test command: ' + discovered.display;
        const sh = shellFor();
        const r = await run(sh.cmd, sh.argsFor(discovered.display),
          { cwd: root, timeoutMs: args.timeout_ms || 300000, maxOut: 512 * 1024 });
        ctx.emit({ type: 'test-result', runId: ctx.runId, code: r.code, command: discovered.display, source: discovered.source });
        return truncate('[test:' + discovered.source + '] exit ' + r.code + '\n$ ' + discovered.display + '\n' + r.stdout + (r.stderr ? '\n[stderr]\n' + r.stderr : ''));
      }
      case 'diagnostics': {
        return truncate(formatDiagnostics(root), 12000);
      }
      case 'git_status': {
        const s = await ws.gitStatus(root);
        if (s.unavailable) return 'Git is unavailable in this environment (' + (s.error || 'failed to run') + '). Do not assume the workspace is or is not a repository.';
        if (!s.repo) return 'Not a git repository.';
        return truncate('branch: ' + s.branch + '\n' + s.files.map((f) => f.code + ' ' + f.path).join('\n') + '\n\nrecent:\n' + s.log.map((l) => l.hash + ' ' + l.message).join('\n'));
      }
      case 'git_diff': {
        const d = await ws.gitDiff(root, args.path);
        if (d.unavailable) return 'Git diff unavailable (' + (d.error || 'failed to run') + '). Do not assume there are no changes.';
        if (!d.repo) return 'Not a git repository.';
        return truncate(d.diff || '(no changes)', 30000);
      }
      case 'memory_search': {
        const mem = require('./memory');
        const items = mem.retrieve(root, args.query, { budgetChars: 4000, limit: 8 });
        return items.length ? items.map((m) => '- [' + m.scope + '] ' + m.text).join('\n') : '(no relevant memory)';
      }
      case 'memory_suggest': {
        const mem = require('./memory');
        if (mem.SECRET_RE.test(String(args.text || ''))) return 'Refused: suggested memory looks like a secret.';
        ctx.emit({ type: 'memory-suggestion', runId: ctx.runId, text: String(args.text).slice(0, 2000), tags: args.tags || [], source: 'agent-suggestion' });
        return 'Suggestion recorded for user review (not saved). The user can approve it in the Memory panel.';
      }
      default:
        return 'Unknown tool: ' + name;
    }
  } catch (e) {
    return 'Tool error (' + name + '): ' + (e && e.message || e);
  }
}

async function proposeEdit(name, args, ctx) {
  const root = ctx.root;
  const rel = String(args.path);
  const abs = safeResolveReal(root, rel);
  const existed = fs.existsSync(abs);
  // Staging holds before+after+hunks in memory and persists them on every
  // mutation — bound it to the same whole-file cap as the editor (2 MB).
  // Oversized targets fail pre-flight with an actionable message instead
  // of ballooning memory/disk (LCS diff is also quadratic in lines).
  if (existed) {
    const st = fs.statSync(abs);
    if (st.size > ws.MAX_FILE) {
      throw new Error('file too large to stage (' + (st.size / 1024).toFixed(0) + ' KB > 2 MB cap): ' + rel + '. Use read_range to inspect windows, bash for bulk transforms, or split the file.');
    }
  }
  if (name === 'write_file' && String(args.content == null ? '' : args.content).length > ws.MAX_FILE) {
    throw new Error('content too large to stage (> 2 MB cap): ' + rel + '. Write it in chunks via bash or split the file.');
  }
  const before = existed ? fs.readFileSync(abs, 'utf8') : '';
  let after;
  if (name === 'edit_file') {
    if (!existed) throw new Error('file not found: ' + rel);
    const count = before.split(args.old_string).length - 1;
    if (count === 0) throw new Error('old_string not found in ' + rel);
    if (count > 1 && !args.replace_all) throw new Error('old_string occurs ' + count + ' times in ' + rel + '; include more context or set replace_all');
    after = args.replace_all ? before.split(args.old_string).join(args.new_string) : before.replace(args.old_string, args.new_string);
  } else if (name === 'write_file') {
    after = String(args.content == null ? '' : args.content);
  } else if (name === 'delete_file') {
    if (!existed) throw new Error('file not found: ' + rel);
    after = null; // deletion marker
  }
  const stage = staging.createStage(root, { runId: ctx.runId, sessionId: ctx.sessionId || null, path: rel, tool: name, before, after: after == null ? '' : after });
  if (name === 'delete_file') stage.delete = true;
  // checkpoint first touch of this file in this run
  if (ctx.checkpointFiles && !ctx.checkpointFiles.has(rel)) {
    ctx.checkpointFiles.set(rel, { path: relOf(root, abs), before, existed });
  }
  const hunks = stage.hunks;
  const ch = countChanges(hunks);
  ctx.emit({ type: 'edit-proposed', runId: ctx.runId, stageId: stage.id, path: relOf(root, abs), tool: name, delete: !!stage.delete, before, after: after == null ? '' : after, hunks, add: ch.add, del: ch.del });

  const decision = await ctx.approve('edit', { path: relOf(root, abs), before, after: after == null ? '' : after, tool: name, stageId: stage.id, delete: !!stage.delete });
  if (decision === 'stage') {
    return 'Proposed ' + (stage.delete ? 'deletion' : 'edit') + ' to ' + relOf(root, abs) + ' — staged for review (stage ' + stage.id + ', +' + ch.add + ' −' + ch.del + '). It has NOT been applied.';
  }
  if (decision === 'timeout') {
    staging.rejectStage(stage.id);
    return 'Approval timed out — ' + (name === 'delete_file' ? 'deletion' : 'edit') + ' to ' + relOf(root, abs) + ' NOT applied (stage ' + stage.id + ' discarded).';
  }
  if (!decision) {
    staging.rejectStage(stage.id);
    return 'User rejected ' + (name === 'delete_file' ? 'deletion' : 'edit') + ' to ' + relOf(root, abs) + ' (stage ' + stage.id + ').';
  }
  // approved: apply now
  if (stage.delete) {
    ws.deleteFile(root, relOf(root, abs));
    staging.rejectStage(stage.id); // mark resolved (status reused: use applied semantics below)
    stage.status = 'applied'; stage.decidedAt = Date.now();
  } else {
    staging.applyStage(root, stage.id);
  }
  ctx.emit({ type: 'edit', runId: ctx.runId, stageId: stage.id, path: relOf(root, abs), before, after: after == null ? '' : after, hunks, add: ch.add, del: ch.del, tool: name });
  return (stage.delete ? 'Deleted ' : 'Edited ') + relOf(root, abs) + ' (+' + ch.add + ' −' + ch.del + ' lines, applied).';
}

function normalizeToolResult(r, name) {
  if (r && typeof r === 'object' && r.error) return '[' + name + ' blocked] ' + r.error;
  return String(r == null ? '' : r);
}

/* Bounded JSON read for config inspection: stat-capped so a pathological
 * multi-MB "package.json" is reported, not whole-loaded. Returns
 * {ok:true, value} | {ok:false, problem} — problem distinguishes too-large
 * from invalid so diagnostics stay truthful. */
const JSON_INSPECT_CAP = 1024 * 1024;
function readJsonCapped(abs) {
  try {
    const st = fs.statSync(abs);
    if (st.size > JSON_INSPECT_CAP) return { ok: false, problem: 'too large to inspect (' + (st.size / 1024).toFixed(0) + ' KB > 1 MB cap)' };
    return { ok: true, value: JSON.parse(fs.readFileSync(abs, 'utf8')) };
  } catch (e) { return { ok: false, problem: String(e && e.message || e) }; }
}
/* Discover the project's test command without running anything. */
function discoverTestCommand(root) {
  try {
    const pkgPath = path.join(root, 'package.json');
    if (fs.existsSync(pkgPath)) {
      const r = readJsonCapped(pkgPath);
      const pkg = r.ok ? r.value : null;
      if (pkg && pkg.scripts && pkg.scripts.test) return { display: 'npm test', source: 'package.json scripts.test' };
    }
  } catch (_) {}
  try {
    const mk = path.join(root, 'Makefile');
    const mkText = require('./helpers').readTextCapped(mk, 256 * 1024);
    if (mkText && /^test\s*:/m.test(mkText)) return { display: 'make test', source: 'Makefile test target' };
  } catch (_) {}
  if (fs.existsSync(path.join(root, 'pytest.ini')) || fs.existsSync(path.join(root, 'pyproject.toml')) || fs.existsSync(path.join(root, 'setup.cfg'))) {
    return { display: 'python -m pytest -q', source: 'pytest config' };
  }
  if (fs.existsSync(path.join(root, 'go.mod'))) return { display: 'go test ./...', source: 'go.mod' };
  return null;
}

/* Pure-fs diagnostics (no spawn): package scripts, JSON validity of common
 * config files, pending stage count. Safe in Plan mode & sandboxes. */
function formatDiagnostics(root) {
  const lines = [];
  lines.push('Workspace: ' + root);
  try {
    const pkgPath = path.join(root, 'package.json');
    if (fs.existsSync(pkgPath)) {
      const r = readJsonCapped(pkgPath);
      if (!r.ok) lines.push('package.json: cannot inspect — ' + r.problem);
      else {
        const pkg = r.value;
        lines.push('package.json: name=' + (pkg.name || '(unnamed)') + ' scripts=' + Object.keys(pkg.scripts || {}).join(', '));
        if (pkg.scripts && pkg.scripts.test) lines.push('  test command: npm test');
      }
    } else lines.push('package.json: (none)');
  } catch (e) { lines.push('package.json: INVALID JSON — ' + (e && e.message || e)); }
  for (const rel of ['tsconfig.json', '.commandcode/mcp.json', 'jsconfig.json']) {
    const abs = path.join(root, rel);
    if (!fs.existsSync(abs)) continue;
    const r = readJsonCapped(abs);
    if (r.ok) lines.push(rel + ': valid JSON');
    else lines.push(rel + ': cannot inspect — ' + r.problem);
  }
  try {
    const pending = staging.listStages({ status: 'pending' });
    lines.push('pending staged edits: ' + pending.length + (pending.length ? ' (' + pending.map((s) => s.path).join(', ') + ')' : ''));
  } catch (_) {}
  const tc = discoverTestCommand(root);
  lines.push('discovered test command: ' + (tc ? tc.display + ' [' + tc.source + ']' : '(none)'));
  return lines.join('\n');
}

function toolSummary(name, args) {
  try {
    switch (name) {
      case 'read_file': return 'Read ' + args.path;
      case 'read_range': return 'Read ' + args.path + ':' + (args.start_line || 1) + '-' + (args.end_line || '');
      case 'list_files': return 'List ' + (args.path || '.');
      case 'search_files': return 'Find files: ' + args.query;
      case 'grep': return 'Grep "' + args.query + '"';
      case 'edit_file': return 'Edit ' + args.path;
      case 'write_file': return 'Write ' + args.path;
      case 'delete_file': return 'Delete ' + args.path;
      case 'bash': return 'Run: ' + String(args.command || '').slice(0, 120);
      case 'run_tests': return 'Run tests';
      case 'diagnostics': return 'Diagnostics';
      case 'git_status': return 'Git status';
      case 'git_diff': return 'Git diff ' + (args.path || '');
      case 'memory_search': return 'Memory: ' + args.query;
      case 'memory_suggest': return 'Suggest memory';
      default: return name;
    }
  } catch (_) { return name; }
}

module.exports = { TOOLS, WRITE_TOOLS, executeTool, normalizeToolResult, toolSummary, validateToolArgs, discoverTestCommand, formatDiagnostics, readJsonCapped };
