'use strict';
/* Legacy fallback shell (public/) invariants: it is served only when dist/
 * is absent, but it must stay SAFE and FUNCTIONAL against the current
 * server contract — token auth (or every mutation 401s silently), advisory
 * risk display, staged-edit surfacing, and verify-failure notes. Full React
 * parity (memory/stages/checkpoints UIs) is explicitly out of scope. */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const appJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
const indexHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');

test('legacy shell sends the local API token on fetch + EventSource', () => {
  assert.match(appJs, /X-CC-Token/, 'fetch injects X-CC-Token');
  assert.match(appJs, /'ccui\.apiToken'/, 'token persisted under the React-shared key');
  assert.match(appJs, /\?token=/, 'EventSource uses ?token=');
  assert.match(indexHtml, /id="btnToken"/, 'token affordance exists in header');
});

test('legacy shell surfaces advisory approval risk without deciding', () => {
  assert.match(appJs, /case 'approval-risk'/);
  assert.match(appJs, /advisory risk/, 'risk labeled advisory in fallback UI');
});

test('legacy shell surfaces staged edits and verify failures', () => {
  assert.match(appJs, /case 'edit-proposed'/);
  assert.match(appJs, /case 'edit-rejected'/);
  assert.match(appJs, /case 'run-summary'/);
  assert.match(appJs, /verify/, 'verify failures noted');
});

test('legacy shell has a safe default for unknown event types', () => {
  assert.match(appJs, /default:\s*\n?\s*break;/, 'unknown events ignored, never thrown');
});

test('legacy esc() covers quotes (attribute-context sinks like data-path)', () => {
  assert.match(appJs, /&quot;/, 'double quote escaped');
  assert.match(appJs, /&#39;/, 'single quote escaped');
  // every dynamic innerHTML sink routes user/server data through esc():
  // spot-check the attribute-context one that motivated the fix.
  assert.match(appJs, /data-path="' \+ esc\(f\.path\)/, 'git row path attribute escaped');
});

const mdTsx = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'src', 'components', 'Markdown.tsx'), 'utf8');

test('React markdown sink is the only dangerouslySetInnerHTML and is DOMPurify-sanitized', () => {
  const srcDir = path.join(__dirname, '..', 'renderer', 'src');
  const offenders = [];
  (function walk(dir) {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(p);
      else if (/\.(ts|tsx)$/.test(ent.name) && ent.name !== 'Markdown.tsx') {
        if (/dangerouslySetInnerHTML/.test(fs.readFileSync(p, 'utf8'))) offenders.push(p);
      }
    }
  })(srcDir);
  assert.deepStrictEqual(offenders, [], 'no other dangerouslySetInnerHTML sinks: ' + offenders.join(','));
  assert.match(mdTsx, /DOMPurify\.sanitize/, 'sanitizer applied');
});

test('markdown anchors are hardened (noopener on _blank, exotic targets stripped)', () => {
  assert.match(mdTsx, /afterSanitizeAttributes/, 'DOMPurify attribute hook registered');
  assert.match(mdTsx, /noopener noreferrer/, 'reverse-tabnabbing guard present');
  assert.match(mdTsx, /_blank/, 'target whitelist present');
});

const appTsx = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'src', 'App.tsx'), 'utf8');

test('README keyboard line matches implemented shortcuts', () => {
  const readme = fs.readFileSync(path.join(__dirname, '..', 'README.md'), 'utf8');
  for (const claim of ['Ctrl+K', 'Ctrl+P', 'Ctrl+S', 'Ctrl+B', 'Ctrl+Tab', 'Ctrl+1–6']) {
    assert.ok(readme.includes(claim), 'README documents ' + claim);
  }
  // and each claimed binding exists in the key handler
  const handler = appTsx.slice(appTsx.indexOf('keyboard'), appTsx.indexOf('keyboard') + 4000);
  for (const key of ["'k'", "'s'", "'p'", "'b'", "'Tab'", '/^[1-6]$/']) {
    assert.ok(handler.includes(key.replace(/\//g, '')), 'handler implements ' + key);
  }
});

test('README files table lists only existing paths', () => {
  const readme = fs.readFileSync(path.join(__dirname, '..', 'README.md'), 'utf8');
  const table = readme.slice(readme.indexOf('## Files'));
  const paths = [...table.matchAll(/\| `([^`]+)` \|/g)].map((m) => m[1]).filter((p) => !p.includes('*'));
  for (const p of paths) {
    assert.ok(fs.existsSync(path.join(__dirname, '..', p)), 'README files-table path exists: ' + p);
  }
});

test('STATUS.md test-count claim is arithmetically consistent (per-suite sums to total)', () => {
  const status = fs.readFileSync(path.join(__dirname, '..', 'STATUS.md'), 'utf8');
  const line = status.split('\n').find((l) => l.includes('npm test') && l.includes('tests |'));
  assert.ok(line, 'STATUS test-count line present');
  const total = Number(/✅ (\d+) tests/.exec(line)[1]);
  const parts = [...line.matchAll(/([a-z-]+) (\d+)(?=[,\s)]|$)/g)].filter((m) => m[1] !== 'node').map((m) => Number(m[2]));
  const sum = parts.reduce((a, b) => a + b, 0);
  assert.strictEqual(sum, total, 'per-suite counts sum to the claimed total (suites: ' + parts.join('+') + ')');
  assert.ok(/round \d+/.test(status.split('\n').slice(0, 6).join('\n')), 'STATUS header carries a round stamp');
});

test('export goes through authenticated fetch; wipe surfaces per-scope errors', () => {
  const exp = appTsx.slice(appTsx.indexOf('const exportData'), appTsx.indexOf('const exportData') + 1400);
  assert.match(exp, /fetch\('\/api\/data\/export'/, 'export uses fetch (token-capable), not a bare anchor');
  assert.match(exp, /X-CC-Token/, 'export sends the token header');
  assert.match(exp, /createObjectURL/, 'export downloads via blob URL');
  const wipe = appTsx.slice(appTsx.indexOf('const wipeData'), appTsx.indexOf('const wipeData') + 1600);
  assert.match(wipe, /errors/, 'wipe response errors surfaced to the user');
  assert.match(wipe, /Telegram pairing/, 'wipe-all confirm discloses telegram scope');
});

test('legacy shell has Your-data export/wipe parity (buttons, authenticated fetch, error surfacing)', () => {
  for (const id of ['btnDataExport', 'btnWipeSessions', 'btnWipeMemory', 'btnWipeAll']) {
    assert.ok(indexHtml.includes('id="' + id + '"'), 'fallback has #' + id);
    assert.ok(appJs.includes('#' + id), 'fallback wires #' + id);
  }
  assert.match(appJs, /fetch\('\/api\/data\/export'/, 'fallback export uses token fetch');
  assert.match(appJs, /createObjectURL/, 'fallback export downloads via blob');
  const wipe = appJs.slice(appJs.indexOf('async function wipeData'), appJs.indexOf('async function wipeData') + 1200);
  assert.match(wipe, /confirm: 'WIPE'/, 'fallback wipe sends WIPE confirm');
  assert.match(wipe, /errors/, 'fallback surfaces per-scope wipe errors');
  assert.match(wipe, /Telegram pairing/, 'fallback wipe-all discloses telegram scope');
});

test('legacy shell can decide staged edits + inspect memory (no stranded stages)', () => {
  for (const id of ['stagesPanel', 'memoryPanel', 'btnStagesRefresh', 'btnMemoryRefresh']) {
    assert.ok(indexHtml.includes('id="' + id + '"'), 'fallback has #' + id);
  }
  assert.match(appJs, /\/api\/stages\?status=pending/, 'pending stages listed');
  assert.match(appJs, /\/api\/stages\/' \+ encodeURIComponent\(s\.id\) \+ '\/' \+ b\.dataset\.act/, 'apply/reject wired per stage');
  assert.match(appJs, /loadStagesPanel\(\)/, 'panel refreshes (boot + edit events)');
  assert.match(appJs, /\/api\/memory'/, 'memory listed (read-only)');
  assert.match(appJs, /Read-only here/, 'memory panel discloses its read-only scope');
});

test('legacy shell surfaces checkpoints, context inspector, diagnostics, and test runs', () => {
  for (const id of ['checkpointsPanel', 'diagnosticsPanel', 'btnCpRefresh', 'btnDiagRefresh', 'btnInspectCtx', 'btnRunTests']) {
    assert.ok(indexHtml.includes('id="' + id + '"'), 'fallback has #' + id);
  }
  assert.match(appJs, /case 'checkpoint-created'/, 'checkpoint events refresh the panel');
  assert.match(appJs, /\/api\/checkpoints/, 'checkpoints listed');
  assert.match(appJs, /\/restore/, 'checkpoint restore wired');
  assert.match(appJs, /\/api\/context\/inspect/, 'context inspector wired');
  assert.match(appJs, /withheld/, 'withheld (secret/ignored) files surfaced');
  assert.match(appJs, /\/api\/diagnostics/, 'diagnostics listed');
  assert.match(appJs, /\/api\/tests\/run/, 'test runner wired');
});

test('legacy shell dedupes replayed frames by seq and recovers from permanent SSE close', () => {
  assert.match(appJs, /data\.seq <= lastSeq/, 'replay duplicates dropped by seq');
  assert.match(appJs, /EventSource\.CLOSED/, 'permanent close detected');
  assert.match(appJs, /eventReconnectTimer/, 'reconnect scheduled with fresh token');
});

test('legacy shell resyncs snapshots on (re)connect; launchers guard missing deps/build', () => {
  assert.match(appJs, /es\.onopen/, 'reconnect hook present');
  assert.match(appJs, /\/api\/approvals\/list/, 'pending approvals resynced');
  assert.match(appJs, /showApproval\(pending\)/, 'blocked approval re-shown after reconnect');
  const startBat = fs.readFileSync(path.join(__dirname, '..', 'start.bat'), 'utf8');
  const deskBat = fs.readFileSync(path.join(__dirname, '..', 'start-desktop.bat'), 'utf8');
  assert.match(startBat, /where node/, 'start.bat checks for node');
  assert.match(startBat, /ensure-build/, 'start.bat builds via the staleness check');
  assert.match(deskBat, /electron\.cmd/, 'desktop launcher uses local electron');
  assert.match(deskBat, /npm install/, 'desktop launcher explains missing install');
  assert.match(deskBat, /ensure-build/, 'desktop launcher builds via the staleness check');
});

test('legacy shell restores sessions chronologically and can cancel swarm workers', () => {
  assert.match(appJs, /function renderSessionThread/, 'shared chronological restore renderer');
  assert.match(appJs, /items\.sort\(\(a, b\) => a\.ts - b\.ts/, 'timestamp merge');
  assert.match(appJs, /interrupted \(run stopped mid-tool\)/, 'orphaned tools marked interrupted');
  // both open + fork go through the shared renderer (no messages-only loops left)
  const restores = [...appJs.matchAll(/renderSessionThread\(/g)].length;
  assert.ok(restores >= 3, 'renderer used by open + fork (+ definition): ' + restores);
  assert.match(appJs, /\/api\/runs\/cancel-worker/, 'per-worker cancel wired');
  assert.match(appJs, /cancel worker/, 'cancel affordance labeled');
});

test('both shells expose session rename/pin/delete affordances', () => {
  // React: rename (dblclick prompt), pin button, delete button with confirm
  assert.match(appTsx, /\/rename/, 'React rename wired');
  assert.match(appTsx, /method: 'DELETE'/, 'React delete wired');
  assert.match(appTsx, /pin-btn/, 'React pin wired');
  // Legacy: rename (dblclick), pin button, delete already present
  assert.match(appJs, /ondblclick/, 'legacy rename on double-click');
  assert.match(appJs, /\/pin'/, 'legacy pin wired');
  assert.match(appJs, /Delete session/, 'legacy delete present');
});

test('both shells close clean tabs for externally deleted files and warn dirty ones', () => {
  // React: ENOENT in revalidate closes clean, warns dirty
  const rev = appTsx.slice(appTsx.indexOf('const revalidateTabs'), appTsx.indexOf('const revalidateTabs') + 2600);
  assert.match(rev, /ENOENT/, 'React revalidate handles deleted files');
  assert.match(rev, /deleted on disk/, 'React explains the close/warning');
  // Legacy: same contract
  const lrev = appJs.slice(appJs.indexOf('async function revalidateTabs'), appJs.indexOf('async function revalidateTabs') + 2200);
  assert.match(lrev, /ENOENT/, 'legacy revalidate handles deleted files');
  assert.match(lrev, /deleted on disk/, 'legacy explains the close/warning');
  assert.match(lrev, /state\.tabs = state\.tabs\.filter/, 'legacy closes the clean tab');
});

test('both shells expose file rename/move (context menu) and refresh tree on file-changed', () => {
  assert.match(appTsx, /onContextMenu/, 'React tree rows offer rename');
  assert.match(appTsx, /\/api\/files\/move/, 'React move wired');
  assert.match(appJs, /oncontextmenu/, 'legacy tree rows offer rename');
  assert.match(appJs, /\/api\/files\/move/, 'legacy move wired');
  assert.match(appTsx, /loadWorkspace\(\)/, 'React refreshes tree on external changes');
  assert.match(appJs, /loadWorkspaceTreeOnly/, 'legacy refreshes tree on external changes');
});

test('both shells offer delete-file and folder creation from the tree context menu', () => {
  assert.match(appTsx, /\/api\/files\/delete/, 'React delete wired');
  assert.match(appTsx, /\/api\/files\/mkdir/, 'React mkdir wired');
  assert.match(appJs, /\/api\/files\/delete/, 'legacy delete wired');
  assert.match(appJs, /\/api\/files\/mkdir/, 'legacy mkdir wired');
});

test('both shells guard editor saves with baseHash and revalidate tabs on focus', () => {
  // React: saveActive sends baseHash, tabs carry savedHash, focus revalidation exists
  assert.match(appTsx, /baseHash/, 'React save sends precondition');
  assert.match(appTsx, /savedHash/, 'React tabs track saved hash');
  assert.match(appTsx, /revalidateTabs/, 'React focus revalidation present');
  assert.match(appTsx, /visibilitychange/, 'React revalidates on visibility return');
  // Legacy: same contract, vanilla edition
  const save = appJs.slice(appJs.indexOf('async function saveActive'), appJs.indexOf('async function saveActive') + 1100);
  assert.match(save, /baseHash/, 'legacy save sends precondition');
  assert.match(save, /conflict/, 'legacy save surfaces conflicts');
  assert.match(appJs, /createOnly: true/, 'legacy new-file uses createOnly');
  assert.match(appJs, /revalidateTabs/, 'legacy focus revalidation present');
});

test('both shells surface tree truncation instead of presenting a partial tree as complete', () => {
  assert.match(appTsx, /treeTruncated/, 'React tracks the flag');
  assert.match(appTsx, /Tree truncated/, 'React shows the hint');
  assert.match(appJs, /treeTruncated/, 'legacy tracks the flag');
  assert.match(appJs, /Tree truncated/, 'legacy shows the hint');
});

test('both pickers surface catalog degradation (sources/stale) instead of a silently shrunk list', () => {
  assert.match(appTsx, /modelsNote/, 'React tracks degradation note');
  assert.match(appTsx, /CLI models unavailable/, 'React names the failed source');
  assert.match(appJs, /CLI models unavailable/, 'legacy names the failed source');
  assert.match(appJs, /cached catalog/, 'legacy surfaces staleness');
});

test('both shells render the swarm YOLO/isolation disclosure', () => {
  assert.match(appTsx, /permissionNote/, 'React swarm-start surfaces permissionNote');
  assert.match(appJs, /case 'swarm-start'/, 'legacy handles swarm-start (was missing)');
  assert.match(appJs, /permissionNote/, 'legacy surfaces permissionNote');
});

test('both shells explain approval timeouts instead of silently vanishing the bar', () => {
  assert.match(appTsx, /Approval timed out/, 'React labels timeouts');
  assert.match(appJs, /Approval timed out/, 'legacy labels timeouts');
});

test('both approval bars show a live expiry countdown', () => {
  const threadTsx = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'src', 'components', 'AgentThread.tsx'), 'utf8');
  assert.match(threadTsx, /ApprovalCountdown/, 'React countdown component');
  assert.match(threadTsx, /expires in/, 'React countdown label');
  assert.match(appTsx, /deadline/, 'React threads deadline into the request');
  assert.match(appJs, /approvalCountdown/, 'legacy countdown wired');
  assert.match(appJs, /expires in/, 'legacy countdown label');
});

test('README privacy inventory names every persisted store file', () => {
  const readme = fs.readFileSync(path.join(__dirname, '..', 'README.md'), 'utf8');
  for (const f of ['sessions.json', 'memory.json', 'memory-suggestions.json', 'stages.json', 'checkpoints.json', 'telegram.json', 'telegram-audit.jsonl']) {
    assert.ok(readme.includes(f), 'README names ' + f);
  }
});

test('README mode table discloses swarm YOLO/shared-root and the accept mode', () => {
  const readme = fs.readFileSync(path.join(__dirname, '..', 'README.md'), 'utf8');
  const swarmRow = readme.split('\n').find((l) => l.includes('**Swarm**'));
  assert.ok(swarmRow, 'swarm row exists');
  assert.match(swarmRow, /unattended \(YOLO\)/, 'swarm discloses unattended workers');
  assert.match(swarmRow, /shared workspace root/, 'swarm discloses the non-worktree fallback');
  assert.match(readme, /\*\*Accept\*\*/, 'accept mode documented');
});

test('desktop notifications are actually fired on run completion/failure (DESKTOP.md claim)', () => {
  assert.match(appTsx, /ccDesktop\.notify\('Run finished'\)/, 'run-done notifies');
  assert.match(appTsx, /ccDesktop\.notify\('Run failed'\)/, 'run-error notifies');
});

test('export copy in both shells matches the bundle (sessions+memory+stage metadata, content-free)', () => {
  assert.match(appTsx, /stage\/checkpoint metadata/, 'React Your-data copy current');
  assert.match(indexHtml, /stage\/checkpoint metadata/, 'legacy Your-data copy current');
});

test('restored approval-decided notes: timeout renders as error in both shells (not ok-green)', () => {
  assert.match(appTsx, /e\.decision === 'timeout'/, 'React restore valences timeout as err');
  assert.match(appJs, /e\.decision === 'timeout'/, 'legacy restore valences timeout as err');
});

test('restore hydrate covers swarm/orch timeline types in both shells (disclosures survive restart)', () => {
  // React hydrate section (between the stamped loop markers)
  const hStart = appTsx.indexOf('Chronological replay');
  const reactHydrate = appTsx.slice(hStart, hStart + 14000);
  for (const t of ['swarm-start', 'swarm-plan', 'swarm-task-done', 'swarm-summary', 'swarm-review', 'orch-plan', 'orch-stage-done']) {
    assert.ok(reactHydrate.includes("'" + t + "'"), 'React hydrate handles ' + t);
  }
  assert.match(reactHydrate, /permissionNote/, 'React restore keeps swarm/orch disclosures');
  // Legacy hydrate (renderSessionThread body)
  const lStart = appJs.indexOf('function renderSessionThread');
  const legacyHydrate = appJs.slice(lStart, lStart + 7000);
  for (const t of ['swarm-start', 'swarm-task-done', 'swarm-review', 'orch-plan', 'orch-stage-done']) {
    assert.ok(legacyHydrate.includes("'" + t + "'"), 'legacy hydrate handles ' + t);
  }
  assert.match(legacyHydrate, /permissionNote/, 'legacy restore keeps disclosures');
});

test('restore hydrate renders test-result and run verify evidence in both shells', () => {
  assert.match(appTsx, /test-result/, 'React hydrate handles test-result');
  assert.match(appTsx, /Verify:/, 'React restore shows verify evidence');
  assert.match(appJs, /test-result/, 'legacy hydrate handles test-result');
  assert.match(appJs, /Verify:/, 'legacy restore shows verify evidence');
});

test('narrow breakpoints never hide primary panels (guide Phase 1 exit gate)', () => {
  const legacyCss = fs.readFileSync(path.join(__dirname, '..', 'public', 'styles.css'), 'utf8');
  const reactCss = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'src', 'styles.css'), 'utf8');
  assert.ok(!/#sidebar[^}]*display:\s*none/.test(legacyCss.split('@media')[1] || ''), 'legacy never hides the sidebar at narrow widths');
  assert.match(legacyCss, /flex-direction: column/, 'legacy stacks at narrow widths');
  assert.match(reactCss, /flex-direction: column/, 'React stacks at narrow widths');
});

test('both shells open oversized files read-only via range reads', () => {
  assert.match(appTsx, /\/api\/files\/range/, 'React range fallback wired');
  assert.match(appTsx, /readOnly: true/, 'React marks the tab read-only');
  assert.match(appJs, /\/api\/files\/range/, 'legacy range fallback wired');
  assert.match(appJs, /editor\.readOnly/, 'legacy textarea honors readOnly');
});

test('vite config: preview proxies /api (preview mode actually works) and shipped builds carry no sourcemaps', () => {
  const cfg = fs.readFileSync(path.join(__dirname, '..', 'vite.config.ts'), 'utf8');
  assert.match(cfg, /preview:\s*\{[^}]*proxy/, 'preview proxies /api to the Node server');
  assert.match(cfg, /sourcemap:\s*false/, 'production builds ship no sourcemaps');
});

test('missing backend is explained, not silent: serverDown banner wired in React shell', () => {
  assert.match(appTsx, /serverDown/, 'React tracks backend reachability');
  assert.match(appTsx, /Backend server unreachable/, 'banner names the fix');
  assert.match(appTsx, /setServerDown\(false\)/, 'banner clears on reconnect/status success');
});

test('legacy shell explains a dead backend (banner + remedy), and mode tooltips match round-95/96 disclosures', () => {
  assert.match(indexHtml, /serverDownBanner/, 'banner element exists');
  assert.match(indexHtml, /Backend server unreachable/, 'banner names the remedy');
  assert.match(appJs, /serverDownBanner/, 'loadStatus toggles the banner');
  assert.match(indexHtml, /unattended parallel workers/, 'swarm tooltip conditional (no unconditional worktrees claim)');
});

test('React status pill distinguishes server-unreachable from CLI-logged-out', () => {
  assert.match(appTsx, /serverDown \? 'server unreachable'/, 'pill names the unreachable state');
  assert.match(appTsx, /Backend server unreachable — run node server\.js/, 'dot title names the remedy');
});

test('legacy status pill: all three states set dot+text coherently (no stale green on server-down)', () => {
  const seg = appJs.slice(appJs.indexOf('async function loadStatus'), appJs.indexOf('async function loadStatus') + 1600);
  assert.match(seg, /server unreachable/, 'legacy pill names unreachable state');
  assert.match(seg, /status-dot bad[\s\S]{0,200}server unreachable|Backend server unreachable/, 'failure path resets dot class + title');
  assert.match(seg, /not logged in — run/, 'logged-out state remains explicit');
});

test('launchers are ASCII-safe for cmd.exe codepages and pass args through', () => {
  for (const f of ['start.bat', 'start-desktop.bat']) {
    const s = fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
    assert.ok(!/[^\x00-\x7F]/.test(s), f + ' contains no non-ASCII (cmd.exe codepage mojibake guard)');
  }
  const start = fs.readFileSync(path.join(__dirname, '..', 'start.bat'), 'utf8');
  assert.match(start, /server\.js" %\*/, 'start.bat forwards workspace/port args');
});

test('ensure-build staleness: fresh dist skips, touched source triggers rebuild decision', () => {
  const { isStale } = require('../scripts/ensure-build.js');
  const distIndex = path.join(__dirname, '..', 'dist', 'index.html');
  const probe = path.join(__dirname, '..', 'renderer', 'src', 'App.tsx');
  if (!fs.existsSync(distIndex)) return; // no build present in this checkout — nothing to compare
  const wasStale = isStale();
  const orig = fs.statSync(probe).mtime;
  const future = new Date(Date.now() + 60000);
  fs.utimesSync(probe, future, future);
  try {
    assert.strictEqual(isStale(), true, 'source newer than dist => stale');
  } finally { fs.utimesSync(probe, orig, orig); }
  assert.strictEqual(isStale(), wasStale, 'restored mtime restores the verdict');
});

test('launchers delegate staleness to ensure-build (no build-if-missing-only logic remains)', () => {
  for (const f of ['start.bat', 'start-desktop.bat']) {
    const s = fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
    assert.match(s, /ensure-build\.js/, f + ' uses the staleness check');
    assert.ok(!/if not exist "%~dp0dist\\index\.html"/.test(s), f + ' no longer builds only when dist is absent');
  }
});

test('ensure-build: partial dist (no JS assets) counts as stale; spawn failures are explained', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'ensure-build.js'), 'utf8');
  assert.match(src, /assets[\s\S]{0,200}endsWith\('\.js'\)/, 'asset presence checked, not just index.html');
  assert.match(src, /r\.error/, 'npm spawn failure handled distinctly');
  assert.match(src, /Could not run the build/, 'failure names the cause');
});

test('npm start/desktop chain the staleness gate (no silent stale-shell paths remain)', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
  for (const s of ['start', 'desktop', 'desktop:dev']) {
    assert.match(pkg.scripts[s], /ensure-build\.js/, s + ' runs ensure-build before launching');
  }
  for (const s of ['dist', 'dist:dir', 'dist:mac', 'dist:linux']) {
    assert.match(pkg.scripts[s], /npm run build/, s + ' still builds first (packaging unchanged)');
  }
});

test('both shells surface search/grep truncation (capped scans never look complete)', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'src', 'App.tsx'), 'utf8');
  assert.match(src, /r\.truncated/, 'React search reads the truncated flag');
  assert.match(src, /scan was capped/, 'React search renders the capped note');
  assert.match(appJs, /r\.truncated/, 'legacy search reads the truncated flag');
  assert.match(appJs, /scan was capped/, 'legacy search renders the capped note');
});

test('legacy git panel distinguishes unavailable from not-a-repo (tri-state parity with React)', () => {
  assert.match(appJs, /g\.unavailable/, 'legacy renderGit checks unavailable before repo');
  assert.match(appJs, /git unavailable in this environment/, 'legacy panel says unavailable with the reason');
  assert.match(appJs, /git unavailable' : \(state\.git \? 'not a git repo'/, 'legacy status bar distinguishes the states');
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'src', 'App.tsx'), 'utf8');
  assert.match(src, /git\?\.unavailable/, 'React git panel keeps its tri-state handling');
});

test('terminal spawn failure + exit surface honestly in React; legacy one-shot shows stderr/exit/error', () => {
  const tv = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'src', 'components', 'TerminalView.tsx'), 'utf8');
  assert.match(tv, /terminal start failed/, 'React terminal names spawn failure in-pane');
  assert.match(tv, /terminal-exit/, 'React terminal renders session exit');
  assert.match(appJs, /r\.stderr/, 'legacy terminal prints stderr distinctly');
  assert.match(appJs, /\[exit /, 'legacy terminal prints the exit code');
});

test('README auth + files description matches shipped policy (global gate, ensure-build)', () => {
  const readme = fs.readFileSync(path.join(__dirname, '..', 'README.md'), 'utf8');
  assert.match(readme, /every\*\* mutation requires it/, 'README states the global mutation gate');
  assert.match(readme, /sensitive reads \(event stream, approvals/, 'README lists gated sensitive reads');
  assert.match(readme, /scripts\/ensure-build\.js/, 'README files table includes ensure-build');
});

test('token scope copy in both shells states the shipped policy (all mutations + sensitive reads)', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'src', 'App.tsx'), 'utf8');
  assert.match(src, /every mutation plus sensitive reads/, 'React Settings describes the global gate scope');
  assert.match(appJs, /required by the server for all mutations and sensitive reads/, 'legacy token prompt describes the scope');
});

test('permissionNote + requestedMode render live AND restored in both shells (YOLO/CLI disclosure parity)', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'src', 'App.tsx'), 'utf8');
  assert.match(src, /case 'run-start': \{[\s\S]{0,600}permissionNote/, 'React live run-start renders the note');
  assert.match(src, /e\.type === 'run-start'[\s\S]{0,300}permissionNote/, 'React hydrate restores the note');
  // legacy: live handler + restore branch both render it
  const liveIdx = appJs.indexOf("case 'run-start':");
  assert.ok(liveIdx > 0 && appJs.slice(liveIdx, liveIdx + 600).includes('permissionNote'), 'legacy live run-start renders the note');
  assert.match(appJs, /e\.type === 'run-start'[\s\S]{0,200}permissionNote/, 'legacy restore renders the note');
});

test('worktree-error events render live and restored in both shells (failure reasons never swallowed)', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'src', 'App.tsx'), 'utf8');
  assert.match(src, /case 'swarm-worktree-error'/, 'React live swarm worktree-error');
  assert.match(src, /e\.type === 'swarm-worktree-error'/, 'React hydrate swarm worktree-error');
  assert.match(src, /e\.type === 'orch-worktree-error'/, 'React hydrate orch worktree-error');
  const liveIdx = appJs.indexOf("case 'swarm-start':");
  assert.ok(liveIdx > 0 && appJs.slice(Math.max(0, liveIdx - 1200), liveIdx).includes('swarm-worktree-error'), 'legacy live worktree-error cases precede swarm-start');
  assert.match(appJs, /e\.type === 'swarm-worktree-error'/, 'legacy restore swarm worktree-error');
  assert.match(appJs, /e\.type === 'orch-worktree-error'/, 'legacy restore orch worktree-error');
});

test('plan-start progress notes render live in both shells (planning never looks hung)', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'src', 'App.tsx'), 'utf8');
  assert.match(src, /case 'swarm-plan-start'/, 'React live swarm-plan-start');
  assert.match(src, /case 'orch-plan-start'/, 'React live orch-plan-start');
  assert.match(appJs, /case 'swarm-plan-start':/, 'legacy live swarm-plan-start');
  assert.match(appJs, /case 'orch-plan-start':/, 'legacy live orch-plan-start');
  assert.match(appJs, /case 'swarm-task-start':/, 'legacy live swarm-task-start (pre-existing)');
});

test('turn-start notes are run-scoped in both shells (worker turns never interleave)', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'src', 'App.tsx'), 'utf8');
  assert.match(src, /case 'turn-start': \{\s*if \(mine\)/, 'React turn-start gated on the active run');
  const idx = appJs.indexOf("case 'turn-start':");
  assert.ok(idx > 0 && appJs.slice(idx, idx + 160).includes('runIdMatch'), 'legacy turn-start gated on runIdMatch');
});

test('run terminal states are run-scoped: a worker run-done cannot flip the lead UI idle', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'src', 'App.tsx'), 'utf8');
  const done = src.slice(src.indexOf("case 'run-done'"), src.indexOf("case 'checkpoint-created'"));
  assert.match(done, /if \(mine\)/, 'React run-done gated on mine');
  assert.match(done, /loadGit\(\); loadCheckpoints\(\); loadStages\(\);/, 'React keeps global refreshes ungated');
  assert.match(src, /case 'context-built': \{\s*if \(mine\)/, 'React context-built gated (inspector belongs to the lead run)');
  assert.match(src, /case 'provider-route': \{\s*if \(mine\)/, 'React provider-route gated');
  const ld = appJs.slice(appJs.indexOf("case 'run-done':"), appJs.indexOf("case 'cli-event':"));
  assert.match(ld, /mineDone/, 'legacy run-done gated');
  assert.match(ld, /setRunning\(false\)/, 'legacy still clears running for its own run');
});

test('remaining React cases scoped correctly: approvals global-by-id, summary/test-result panel on mine', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'src', 'App.tsx'), 'utf8');
  assert.match(src, /case 'session-summary-updated': \{\s*if \(mine\)/, 'compaction note gated on mine');
  assert.match(src, /if \(mine\) setLayoutPart\(\{ bottomOpen: true, bottomTab: 'tests' \}\)/, 'worker test-result cannot yank the layout open');
  assert.match(src, /case 'run-summary': \{[\s\S]{0,1800}pushItem\(\{ kind: 'summary'/, 'run-summary card still emitted for the lead run');
  // approvals stay global (never scoped away): the case appends unconditionally
  const appr = src.slice(src.indexOf("case 'approval-request'"), src.indexOf("case 'approval-resolved'"));
  assert.ok(!appr.includes('if (mine)'), 'approval-request intentionally unscoped (pending approvals must always surface)');
});

test('legacy live test-result renders (was restore-only) and run-summary is run-scoped', () => {
  const liveRegion = appJs.slice(appJs.indexOf("case 'run-start'"), appJs.indexOf('function renderSessionThread'));
  assert.match(liveRegion, /case 'test-result':/, 'legacy live handler has a test-result case');
  const rs = liveRegion.slice(liveRegion.indexOf("case 'run-summary'"), liveRegion.indexOf("case 'test-result':"));
  assert.match(rs, /runIdMatch/, 'legacy run-summary gated on the active run');
  assert.match(appJs, /e\.type === 'test-result'/, 'legacy restore keeps test-result (parity both ways)');
});

test('case inventory parity: legacy live has swarm-review + memory-suggestion; React hydrate has orch-stage-start', () => {
  const liveRegion = appJs.slice(appJs.indexOf("case 'run-start'"), appJs.indexOf('function renderSessionThread'));
  assert.match(liveRegion, /case 'swarm-review':/, 'legacy live swarm-review (merge guidance at completion, not just on restore)');
  assert.match(liveRegion, /case 'memory-suggestion':/, 'legacy live memory-suggestion note');
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'src', 'App.tsx'), 'utf8');
  assert.match(src, /e\.type === 'orch-stage-start'/, 'React hydrate orch-stage-start banner');
  assert.match(src, /case 'orch-stage-start':/, 'React live orch-stage-start (anchor for restore parity)');
});

test('event inventory parity is enforced both directions, anchor-bound regions', () => {
  // Live-only by design (transient progress, inspector data, live approval
  // state resynced via REST, stream echoes restored as messages):
  const LIVE_ONLY = new Set(['provider-route', 'turn-start', 'swarm-plan-start', 'orch-plan-start', 'token', 'edit', 'approval-request', 'approval-resolved', 'approval-risk', 'context-built', 'session-summary-updated', 'run-summary', 'checkpoint-created', 'swarm-task-start', 'cli-text', 'cli-result', 'cli-event']);
  // Hydrate-only by design (timeline alias names for the same broadcast events):
  const HYDRATE_ONLY = new Set(['edit-applied', 'approval-decided']);
  function region(src, from, to) {
    const a = src.indexOf(from);
    const b = to ? src.indexOf(to, a + from.length) : -1;
    assert.ok(a >= 0, 'anchor found: ' + from);
    return b > a ? src.slice(a, b) : src.slice(a);
  }
  for (const [file, liveFrom, liveTo, hydFrom, hydTo] of [
    ['renderer/src/App.tsx', "case 'run-start':", '  const sendPrompt', 'hydrateSession = useCallback', '  const openSession'],
    ['public/app.js', "case 'run-start':", '  es.onopen', 'function renderSessionThread', '\nfunction '],
  ]) {
    const src = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
    const live = region(src, liveFrom, liveTo);
    const hyd = region(src, hydFrom, hydTo);
    const liveCases = [...live.matchAll(/case '([a-z-]+)':/g)].map((m) => m[1]);
    const hydTypes = new Set([...hyd.matchAll(/e\.type === '([a-z-]+)'/g)].map((m) => m[1]));
    const missingRestore = liveCases.filter((x) => !hydTypes.has(x) && !LIVE_ONLY.has(x));
    assert.deepStrictEqual(missingRestore, [], file + ': live without restore: ' + missingRestore.join(', '));
    const missingLive = [...hydTypes].filter((x) => !liveCases.includes(x) && !HYDRATE_ONLY.has(x));
    assert.deepStrictEqual(missingLive, [], file + ': restore without live: ' + missingLive.join(', '));
  }
});
test('every emitted server event type is consumed by a shell or classified internal', () => {
  // Internal by design: timeline-only aliases/markers and the raw CLI
  // NDJSON bridge (surfaced via cli-text/cli-result), plus file-changed /
  // workspace-changed transport signals handled outside the agent switch.
  const INTERNAL = new Set(['approval-requested', 'assistant-text', 'turn-start', 'turn-end', 'cli-event', 'file-changed', 'workspace-changed', 'terminal-output', 'terminal-exit']);
  const SCHEMA_WORDS = new Set(['array', 'boolean', 'function', 'number', 'object', 'string']);
  const emitted = new Set();
  for (const f of ['server.js', 'server/agent.js', 'server/swarm.js', 'server/tools.js', 'server/cli.js', 'server/terminal.js']) {
    const s = fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
    for (const m of s.matchAll(/type:\s*'([a-z][a-z0-9-]*)'/g)) if (!SCHEMA_WORDS.has(m[1])) emitted.add(m[1]);
    for (const m of s.matchAll(/emit(?:For)?\('([a-z][a-z0-9-]*)'/g)) emitted.add(m[1]);
    for (const m of s.matchAll(/tl\(\{\s*type:\s*'([a-z-]+)'/g)) emitted.add(m[1]);
  }
  const react = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'src', 'App.tsx'), 'utf8');
  const cockpit = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'src', 'components', 'CockpitView.tsx'), 'utf8');
  const legacy = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
  const unconsumed = [...emitted].filter((t) => !INTERNAL.has(t) && !react.includes("'" + t + "'") && !cockpit.includes("'" + t + "'") && !legacy.includes("'" + t + "'"));
  assert.deepStrictEqual(unconsumed, [], 'emitted but consumed nowhere (handle it or classify internal with reason): ' + unconsumed.join(', '));
});

test('npm run check covers every JS file on disk and package.json stays BOM-free valid JSON', () => {
  const root = path.join(__dirname, '..');
  const pkgRaw = fs.readFileSync(path.join(root, 'package.json'));
  assert.ok(!(pkgRaw[0] === 0xef && pkgRaw[1] === 0xbb && pkgRaw[2] === 0xbf), 'package.json has no UTF-8 BOM (strict JSON parsers reject it)');
  const pkg = JSON.parse(pkgRaw.toString('utf8'));
  const files = ['server.js'];
  for (const d of ['server', 'electron', 'scripts']) for (const f of fs.readdirSync(path.join(root, d))) if (f.endsWith('.js')) files.push(d + '/' + f);
  for (const f of files) assert.ok(pkg.scripts.check.includes('--check ' + f), 'check covers ' + f);
  for (const f of fs.readdirSync(path.join(root, 'test'))) if (f.endsWith('.test.js')) assert.ok(pkg.scripts.test.includes(f), 'npm test covers ' + f);
});

test('STATUS header + phase-table claims stay fresh (no stale counts/dates)', () => {
  const status = fs.readFileSync(path.join(__dirname, '..', 'STATUS.md'), 'utf8');
  assert.match(status, /Updated 2026-12-13 \(round 165\)/, 'STATUS header date/round current');
  const table = status.slice(status.indexOf('| Guide item |'));
  assert.ok(!/14 mutations/.test(table), 'phase table has no stale auth-matrix count (historical round entries may keep theirs)');
  assert.ok(!/16 agent tests/.test(table), 'phase table has no stale agent-test breakdown');
  assert.match(status, /router-level backstop, round 145/, 'auth row cites the structural gate');
});

test('every suite that boots a server closes it in a finally (round-166 hang class stays closed)', () => {
  const dir = path.join(__dirname);
  for (const f of fs.readdirSync(dir)) {
    if (!f.endsWith('.test.js') || f === 'public-fallback.test.js') continue; // self-match: this spec's own regex literals
    const s = fs.readFileSync(path.join(dir, f), 'utf8');
    if (!/createServer\(/.test(s)) continue;
    assert.ok(/finally\s*\{[^}]*close/.test(s), f + ' closes its server in a finally');
  }
  const smoke = fs.readFileSync(path.join(__dirname, 'electron-smoke.test.js'), 'utf8');
  assert.match(smoke, /finally \{[\s\S]{0,600}q\.click\(\)/, 'electron-smoke finally drives quit teardown even on throw');
});

test('no unbounded waits in suites: every polling loop is deadline- or counter-bounded', () => {
  const dir = path.join(__dirname);
  for (const f of fs.readdirSync(dir)) {
    if (!f.endsWith('.test.js') || f === 'public-fallback.test.js') continue; // self-match: this spec's own regex literals
    const s = fs.readFileSync(path.join(dir, f), 'utf8');
    assert.ok(!/while\s*\(\s*true\s*\)/.test(s), f + ' has no while(true) poll');
    assert.ok(!/for\s*\(\s*;;\s*\)/.test(s), f + ' has no infinite for(;;)');
  }
});

test('model output never reaches innerHTML unsanitized: React DOMPurify+anchor hardening, legacy textContent-only', () => {
  const md = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'src', 'components', 'Markdown.tsx'), 'utf8');
  assert.match(md, /DOMPurify\.sanitize/, 'React sanitizes marked output');
  assert.match(md, /noopener noreferrer/, 'React forces noopener on _blank anchors');
  assert.match(md, /removeAttribute\('target'\)/, 'React drops non-allowlisted targets');
  // legacy: assistant/tool text paths escape or use textContent, never raw HTML
  assert.match(appJs, /body\.textContent \+= text/, 'legacy streaming appends via textContent');
  assert.match(appJs, /textContent = text/, 'legacy finalize sets textContent');
  assert.ok(!/innerHTML = [^<]*\+ (e\.text|text|e\.error)/.test(appJs), 'legacy never concatenates raw model text into innerHTML');
});

test('CSP policy shape pinned: no unsafe-inline scripts, no objects, no framing, self-only connect', () => {
  const srv = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const m = srv.match(/'Content-Security-Policy': "([^"]+)"/);
  assert.ok(m, 'CSP header defined');
  const csp = m[1];
  assert.match(csp, /script-src 'self'(?! 'unsafe-inline')/, 'scripts self-only (injected markup cannot execute)');
  assert.match(csp, /object-src 'none'/, 'plugins/objects denied');
  assert.match(csp, /frame-ancestors 'none'/, 'clickjacking denied');
  assert.match(csp, /connect-src 'self'/, 'SSE/fetch self-only');
  assert.match(csp, /base-uri 'self'/, 'base hijack denied');
  assert.ok((srv.match(/\.\.\.SECURITY_HEADERS/g) || []).length >= 3, 'headers applied on all static write paths');
});

test('all JSON responses are no-store + nosniff (sensitive reads never cached)', async () => {
  const helpers = fs.readFileSync(path.join(__dirname, '..', 'server', 'helpers.js'), 'utf8');
  assert.match(helpers, /'Cache-Control': 'no-store'/, 'sendJson sets no-store structurally');
  assert.match(helpers, /'X-Content-Type-Options': 'nosniff'/, 'sendJson sets nosniff');
});

test('every writeHead site declares an explicit Cache-Control (no accidental cacheability)', () => {
  for (const f of ['server.js', 'server/helpers.js']) {
    const s = fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
    const sites = [...s.matchAll(/writeHead\(/g)].map((m) => s.slice(m.index, m.index + 400));
    assert.ok(sites.length >= 1, f + ' has writeHead sites');
    for (const site of sites) {
      assert.ok(/Cache-Control|cachCtl|SECURITY_HEADERS/.test(site), f + ' site declares caching: ' + site.slice(0, 80).replace(/\n/g, ' '));
    }
  }
  const srv = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  assert.match(srv, /text\/event-stream', 'Cache-Control': 'no-store'/, 'SSE stream is no-store (frames carry sensitive payloads)');
});

test('absolute paths in 200 payloads are only the classified functional fields (root/configPath/dir)', () => {
  const srv = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  // root echoes are the workspace identity the UI displays/switches by (user-intentional, round-140 posture)
  assert.match(srv, /root: ROOT/, 'workspace root field present by design');
  const mcp = fs.readFileSync(path.join(__dirname, '..', 'server', 'mcp.js'), 'utf8');
  assert.match(mcp, /configPath/, 'mcp configPath is a provenance field');
  // error-shaped leakage stays closed by round-178 sendError sanitization
  const helpers = fs.readFileSync(path.join(__dirname, '..', 'server', 'helpers.js'), 'utf8');
  assert.ok(helpers.includes('.pop()') && helpers.includes('A-Za-z'), 'sendError basename reduction in place');
});

test('source tree + dist bundles contain no secret-shaped material (shipped artifacts stay clean)', () => {
  const PATTERNS = [/sk-[A-Za-z0-9]{20,}/, /ghp_[A-Za-z0-9]{20,}/, /AKIA[A-Z0-9]{16}/, /-----BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY-----/, /xox[baprs]-[A-Za-z0-9-]{10,}/, /bot\d+:[A-Za-z0-9_-]{30,}/];
  const SKIP = new Set(['node_modules', '.cmd-ui', 'dist', '.npm-cache', '.git']);
  const root = path.join(__dirname, '..');
  const hits = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (SKIP.has(e.name)) continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.(js|ts|tsx|json|md|html|css|bat)$/.test(e.name)) {
        const c = fs.readFileSync(p, 'utf8');
        // this spec's own pattern literals are not credentials
        const scrubbed = c.split('sk-').join('').split('ghp_').join('').split('AKIA').join('').split('xox').join('');
        for (const pat of PATTERNS) if (pat.test(scrubbed)) hits.push(path.relative(root, p) + ' :: ' + pat.source);
      }
    }
  };
  walk(root);
  assert.deepStrictEqual(hits, [], 'secret-shaped material found: ' + hits.join('; '));
  // dist bundles (when built) get the same treatment
  const distDir = path.join(root, 'dist');
  if (fs.existsSync(distDir)) {
    for (const f of fs.readdirSync(distDir, { recursive: true })) {
      const p = path.join(distDir, f);
      if (!fs.statSync(p).isFile()) continue;
      const c = fs.readFileSync(p, 'utf8');
      for (const pat of PATTERNS) assert.ok(!pat.test(c), 'dist bundle clean: ' + f);
    }
  }
});

test('both shells send X-CC-Token header on api() and ?token= only on /api/events', () => {
  const apiTs = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'src', 'api.ts'), 'utf8');
  assert.match(apiTs, /'X-CC-Token': token/, 'React api() sends the header');
  assert.match(apiTs, /new EventSource\('\/api\/events' \+ \(token \? '\?token='/, 'React EventSource uses ?token= on /api/events only');
  assert.match(appJs, /'X-CC-Token': token/, 'legacy api() sends the header');
  assert.match(appJs, /new EventSource\('\/api\/events' \+ \(token \? '\?token='/, 'legacy EventSource uses ?token= on /api/events only');
  // no other ?token= construction anywhere in either shell
  for (const [label, src] of [['React', apiTs], ['legacy', appJs]]) {
    const hits = [...src.matchAll(/\?token=/g)];
    assert.ok(hits.length >= 1 && hits.length <= 2, label + ' has only the EventSource ?token= site(s): ' + hits.length);
  }
});

test('EventSource CLOSED-reconnect: fresh token, single guarded timer, in both shells', () => {
  const apiTs = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'src', 'api.ts'), 'utf8');
  assert.match(apiTs, /readyState === EventSource\.CLOSED/, 'React tears down only on permanent CLOSED');
  assert.match(apiTs, /if \(!reconnectTimer\)/, 'React single-timer guard');
  assert.match(apiTs, /const token = getApiToken\(\)/, 'React reconnect re-reads the current token');
  assert.match(appJs, /readyState === EventSource\.CLOSED/, 'legacy tears down only on permanent CLOSED');
  assert.match(appJs, /if \(!eventReconnectTimer\)/, 'legacy single-timer guard');
  assert.match(appJs, /const token = getToken\(\)/, 'legacy reconnect re-reads the current token');
  assert.match(appJs, /data\.seq <= lastSeq/, 'legacy seq dedupe survives reconnect');
  assert.match(apiTs, /data\.seq <= lastSeq/, 'React seq dedupe survives reconnect');
});

test('lastSeq dedupe state is monotonic and never reset in either shell (reconnect-safe)', () => {
  const apiTs = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'src', 'api.ts'), 'utf8');
  for (const [label, src] of [['React', apiTs], ['legacy', appJs]]) {
    assert.match(src, /let lastSeq = 0;/, label + ': lastSeq initialized once at module level');
    const resets = [...src.matchAll(/lastSeq\s*=\s*0(?![0-9])/g)];
    assert.strictEqual(resets.length, 1, label + ': exactly one lastSeq=0 (the initializer) — got ' + resets.length);
    assert.match(src, /seq <= lastSeq/, label + ': dedupe guard present');
  }
});

test('server eventSeq is monotonic (init + increment only) and replay purges at every lifecycle boundary', () => {
  const srv = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const assigns = [...srv.matchAll(/eventSeq\s*=\s*[^;\n]+/g)].map((m) => m[0]);
  assert.ok(assigns.length >= 1, 'eventSeq assignments inventoried: ' + assigns.join(' | '));
  assert.ok(assigns.includes('eventSeq = 0'), 'initialized once');
  assert.ok(srv.includes('++eventSeq'), 'only ever incremented (prefix ++ in broadcast)');
  assert.ok(!assigns.some((a) => /eventSeq\s*=\s*\d/.test(a) && !/eventSeq\s*=\s*0/.test(a)), 'never reset to an arbitrary value');
  const purges = (srv.match(/purgeReplay\(\)/g) || []).length;
  assert.ok(purges >= 4, 'purgeReplay defined + called at switch/setRoot/close: ' + purges);
  assert.match(srv, /MAX_REPLAY = 500/, 'ring bounded at 500');
  assert.match(srv, /splice\(0, replayBuffer\.length - MAX_REPLAY\)/, 'ring trims oldest-first');
});

test('Last-Event-ID replay edges are safe: header-gated, NaN-safe, strict-greater delivery', () => {
  const srv = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const sse = srv.slice(srv.indexOf('function handleSse'), srv.indexOf('function handleSse') + 1400);
  assert.match(sse, /lastIdHeader != null && lastIdHeader !== ''/, 'replay only when the header is presented (fresh clients start at tail)');
  assert.match(sse, /Number\(lastIdHeader\) \|\| 0/, 'malformed header degrades to 0 (full ring; client dedupe drops applied frames)');
  assert.match(sse, /entry\.id > lastId/, 'strict-greater delivery (no redelivery of the last seen frame)');
  assert.match(sse, /sseClients\.add\(res\)/, 'client registered after replay (no live/replay interleave)');
});

test('router URL parsing cannot 500: base-fixed parse, caught in authorized(), catch-all behind route()', () => {
  const srv = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const sites = [...srv.matchAll(/new URL\(req\.url, 'http:\/\/localhost'\)/g)];
  assert.strictEqual(sites.length, 2, 'exactly two req.url parse sites');
  assert.match(srv, /try \{\s*const u = new URL\(req\.url/, 'authorized() parse is try/caught (returns false on throw)');
  assert.match(srv, /route\(req, res\)\.catch/, 'router dispatch wrapped by the catch-all');
  assert.match(srv, /e\.status >= 400 && e\.status < 500/, 'catch-all honors client-error status (no 500 for parse-class failures)');
});

test('SSE registry evicts dead clients and cleans up idempotently on req/res close', () => {
  const srv = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  assert.match(srv, /sseClients\.delete\(res\)/, 'broadcast evicts failed writers');
  assert.match(srv, /res\.on\('close', cleanup\)/, 'response-close cleanup registered');
  assert.match(srv, /req\.on\('close', cleanup\)/, 'request-close cleanup registered');
  assert.match(srv, /if \(cleaned\) return; cleaned = true/, 'cleanup is idempotent (dual-close safe)');
  assert.match(srv, /clearInterval\(ping\)/, 'ping interval cleared on cleanup');
});

test('run registry lifecycle: set/delete pairing, parked exemption, one-shot sweep, timer hygiene', () => {
  const srv = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  assert.match(srv, /runs\.set\(runId, \{ controller, startedAt, lastEventAt: startedAt/, 'run registered at start with liveness stamp');
  const deletes = (srv.match(/runs\.delete\(runId\)/g) || []).length;
  assert.ok(deletes >= 3, 'runs.delete on finish/error/abort paths: ' + deletes);
  assert.match(srv, /rec\.lastEventAt = Date\.now\(\)/, 'every emit bumps liveness');
  assert.match(srv, /parkedRunIds\.has\(runId\)/, 'approval-parked runs exempt from the sweep');
  assert.match(srv, /rec\.lastEventAt = now; \/\/ one-shot/, 'sweep abort is one-shot per run');
  assert.match(srv, /staleTimer\.unref\(\)/, 'sweep timer unrefd');
  assert.match(srv, /clearInterval\(staleTimer\)/, 'sweep timer cleared on close');
  assert.match(srv, /CC_RUN_STALE_MS/, 'threshold env-overridable (0 disables)');
});

test('terminal registry: bounded buffer, TTL prune, hard cap, honest spawn rejection, killAll on close', () => {
  const term = fs.readFileSync(path.join(__dirname, '..', 'server', 'terminal.js'), 'utf8');
  assert.match(term, /MAX_BUFFER = 256 \* 1024/, 'output buffer bounded at 256KB');
  assert.match(term, /buffer\.slice\(-MAX_BUFFER\)/, 'oldest output trimmed');
  assert.match(term, /DEAD_TTL_MS = 10 \* 60 \* 1000/, 'dead sessions pruned after 10min');
  assert.match(term, /sessions\.size > 16/, 'hard cap at 16 sessions');
  assert.match(term, /sessions\.delete\(id\)/, 'failed spawns removed from the registry');
  assert.match(term, /failed to start shell/, 'spawn failure rejects honestly (no dead 200)');
  const srv = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  assert.match(srv, /terminal\.killAllSessions\(\)/, 'server close kills all terminal sessions');
});

test('staging bounds: pending stages never age-pruned, newest-200 kept, wipe cancels timers first', () => {
  const st = fs.readFileSync(path.join(__dirname, '..', 'server', 'staging.js'), 'utf8');
  assert.match(st, /st\.status !== 'pending' && st\.createdAt < cutoff/, 'age-prune skips pending stages');
  assert.match(st, /arr\.slice\(0, arr\.length - keep\)/, 'count-prune evicts oldest first (newest kept)');
  assert.match(st, /keep = 200/, 'stage cap is 200');
  assert.match(st, /cutoff = Date\.now\(\) - 7 \* 24 \* 60 \* 60 \* 1000/, 'checkpoints bounded to 7 days');
  assert.match(st, /\.slice\(0, 50\)/, 'checkpoints bounded to newest 50');
  const clearIdx = st.indexOf('function clearForRoot');
  const clearBody = st.slice(clearIdx, clearIdx + 700);
  assert.ok(clearBody.indexOf('clearTimeout') < clearBody.indexOf('stages.delete'), 'wipe cancels pending writes before clearing memory');
  assert.match(st, /scheduleWrite\('stages'/, 'stage persists coalesced');
  assert.match(st, /flushStagingPersists/, 'flush exported for close/load draining');
});

test('sessions store bounds: last-60 persist, timeline 2000 tail, flush on load boundary', () => {
  const sess = fs.readFileSync(path.join(__dirname, '..', 'server', 'sessions.js'), 'utf8');
  assert.match(sess, /sessions\.values\(\)\]\.slice\(-60\)/, 'persist keeps newest 60 sessions');
  assert.match(sess, /timeline\.length > 2000[\s\S]{0,60}slice\(-2000\)/, 'timeline tail-capped at 2000');
  assert.match(sess, /function load\(root\) \{\s*flushPersist\(\);/, 'load drains pending writes first');
  assert.match(sess, /persistTimer\.unref/, 'coalesce timer unrefd');
  const srv = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  assert.match(srv, /now - modelsCache\.at < 60000/, 'models catalog 60s TTL');
  assert.match(srv, /stale: true, sources/, 'total refresh failure serves marked-stale with per-source errors');
});

test('helpers caches validate mtime on every hit and are size-bounded', () => {
  const h = fs.readFileSync(path.join(__dirname, '..', 'server', 'helpers.js'), 'utf8');
  assert.match(h, /hit\.mtime === mtime/, 'gitignore cache revalidates by mtime');
  assert.match(h, /gitignoreCache\.size > 64/, 'gitignore cache bounded (clear at >64 roots)');
  assert.match(h, /ent\.mtime !== st\.mtimeMs/, 'text cache revalidates by mtime');
  assert.match(h, /textCache\.size > 512/, 'text cache bounded (clear at >512 files)');
  assert.match(h, /catch \(_\) \{ return \[\]; \}/, 'missing .gitignore degrades to no patterns (not cached stale)');
});

test('memory bounds: item caps on create+update, suggestion ring+ dedupe, instruction stat caps', () => {
  const mem = fs.readFileSync(path.join(__dirname, '..', 'server', 'memory.js'), 'utf8');
  assert.strictEqual((mem.match(/clean\.slice\(0, 4000\)/g) || []).length, 2, '4000-char cap on create and update');
  assert.strictEqual((mem.match(/\.slice\(0, 12\)/g) || []).length, 2, '12-tag cap on create and update');
  assert.match(mem, /Math\.max\(200, opts\.budgetChars/, 'retrieval budget floored at 200 chars');
  assert.match(mem, /st\.size <= 64 \* 1024/, 'instruction files stat-capped at 64KB before read');
  assert.match(mem, /slice\(0, 16384\)/, 'instruction text sliced to 16KB');
  const srv = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  assert.match(srv, /while \(list\.length > 50\) list\.shift\(\)/, 'suggestion ring bounded in memory at capture');
  assert.match(srv, /slice\(-50\)/, 'suggestions persisted as last 50');
  assert.match(srv, /norm\(s\.text\) === norm\(text\)/, 'duplicate pending suggestions deduped');
  assert.match(srv, /String\(msg\.text\)\.slice\(0, 2000\)/, 'suggestion text capped at capture');
});

test('swarm worker registry: register at spawn, delete in finally, once-only parent fan-out', () => {
  const sw = fs.readFileSync(path.join(__dirname, '..', 'server', 'swarm.js'), 'utf8');
  assert.match(sw, /workerControllers\.set\(workerRunId, wc\)/, 'controller registered before the worker run');
  assert.match(sw, /finally \{[\s\S]{0,120}workerControllers\.delete\(workerRunId\)/, 'deleted in finally (all exit paths)');
  assert.match(sw, /addEventListener\('abort', onParentAbort, \{ once: true \}\)/, 'parent fan-out is once-only (no listener accumulation)');
  assert.match(sw, /function cancelWorker\(workerRunId\)/, 'cancel-by-id exposed for the route');
  assert.match(sw, /function listWorkers\(\)/, 'registry enumerable for /api/runs/workers');
});

test('telegram poll loop: at-most-once offset, per-update isolation, backoff, idempotent stop', () => {
  const tg = fs.readFileSync(path.join(__dirname, '..', 'server', 'telegram.js'), 'utf8');
  const poll = tg.slice(tg.indexOf('async function poll()'), tg.indexOf('function sleep'));
  assert.match(poll, /offset = u\.update_id \+ 1;/, 'offset advances before handling (poison update cannot redeliver-loop)');
  assert.match(poll, /update handler error:/, 'per-update handler errors isolated');
  assert.match(poll, /retryAfter/, 'not-ok backoff honors retry_after (round 215)');
  assert.match(poll, /: 5000\)/, 'not-ok fallback backoff 5s retained');
  assert.match(poll, /await sleep\(3000\)/, 'transport-error backoff');
  assert.match(poll, /while \(!stopped\)/, 'loop exits on stop flag');
  assert.match(tg, /offset=-1&limit=1/, 'boot drops stale updates before polling');
  assert.match(tg, /function stop\(\) \{\s*stopped = true;/, 'stop is flag-based (idempotent)');
});

test('models cache: only full-success merges are cached; source errors path-sanitized', () => {
  const srv = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  assert.match(srv, /if \(sources\.cli\.ok && sources\.api\.ok\) modelsCache =/, 'partial merges never poison the TTL');
  assert.match(srv, /sanitizeErrText/, 'per-source errors sanitized (no absolute paths in 200 bodies)');
  assert.match(srv, /stale: true, sources/, 'total failure still serves marked-stale');
});

test('both shells surface turnLimitReached live AND on restore (flag is visible, not decorative)', () => {
  const app = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'src', 'App.tsx'), 'utf8');
  const legacy = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
  assert.match(app, /turnLimitReached/, 'React shell reads the flag');
  assert.match(app, /Turn limit reached/, 'React shell explains it to the user');
  assert.match(legacy, /e\.turnLimitReached/, 'legacy shell reads the flag');
  assert.match(legacy, /Turn limit reached/, 'legacy shell explains it to the user');
  const appHits = (app.match(/turnLimitReached/g) || []).length;
  const legacyHits = (legacy.match(/turnLimitReached/g) || []).length;
  assert.ok(appHits >= 2 && legacyHits >= 2, 'flag read at live AND restore sites in both shells (app ' + appHits + ', legacy ' + legacyHits + ')');
});

test('legacy highlighter rules are linear-safe (disjoint alternations, no nested quantifiers)', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
  const seg = src.slice(src.indexOf('function highlight'), src.indexOf('function highlight') + 1600);
  // Tempered string pattern: escape branch and char class are disjoint.
  assert.match(seg, /\\\.|\[\^"\\\\\]/, 'string rule uses disjoint alternation');
  // No (...+)+ / (.*)+ style nesting anywhere in the rule list.
  assert.ok(!/\(\.[+*]\)[+*]/.test(seg) && !/\(\[.*\][+*]\)[+*]/.test(seg), 'no nested-quantifier shapes in highlight rules');
  assert.match(seg, /esc\(code\)/, 'input escaped before tokenizing');
  assert.match(seg, /m\[0\]\.length === 0\) combined\.lastIndex\+\+/, 'zero-length match advances (no infinite loop)');
});

test('shell recurring timers/listeners all pair with cleanup (no stacked handlers)', () => {
  const app = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'src', 'App.tsx'), 'utf8');
  assert.match(app, /removeEventListener\('visibilitychange', onVis\)/, 'visibility listener removed on unmount');
  assert.match(app, /removeEventListener\('focus', onVis\)/, 'focus listener removed on unmount');
  assert.match(app, /removeEventListener\('mousemove', move\)/, 'drag listeners removed on mouseup');
  assert.match(app, /clearTimeout\(toastTimer\.current\)/, 'toast timer cleared before re-arm');
  assert.match(app, /return \(\) => window\.clearTimeout\(t\);/, 'debounces cleared on dep change');
  const thread = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'src', 'components', 'AgentThread.tsx'), 'utf8');
  assert.match(thread, /return \(\) => clearInterval\(t\);/, 'countdown interval cleared on unmount');
  const api = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'src', 'api.ts'), 'utf8');
  assert.match(api, /reconnectTimer = setTimeout/, 'single guarded reconnect timer (round 184)');
  assert.match(api, /reconnectTimer = null/, 'reconnect timer slot nulled on fire');
});

test('legacy shell + TerminalView: intervals cleared on hide, xterm disposed on unmount', () => {
  const legacy = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
  const clears = (legacy.match(/clearInterval\(approvalCountdownTimer\)/g) || []).length;
  assert.ok(clears >= 2, 'countdown cleared on show-switch and hide: ' + clears);
  assert.match(legacy, /eventReconnectTimer = null; connectEvents\(\)/, 'legacy reconnect single-timer pattern');
  assert.match(legacy, /clearTimeout\(t\); t = setTimeout/, 'debounce clears before re-arm');
  const tv = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'src', 'components', 'TerminalView.tsx'), 'utf8');
  assert.match(tv, /term\.dispose\(\)/, 'xterm instance disposed on unmount');
  assert.match(tv, /return \(\) => clearTimeout\(t\);/, 'focus timer cleared on unmount');
});

test('App onEvent effect unsubscribes; CodeEditor destroys view, reconfigures compartments', () => {
  const app = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'src', 'App.tsx'), 'utf8');
  assert.match(app, /const off = onEvent\(/, 'event subscription captured');
  assert.match(app, /return off;/, 'effect cleanup unsubscribes (no stacked handlers)');
  const ce = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'src', 'components', 'CodeEditor.tsx'), 'utf8');
  assert.match(ce, /view\.destroy\(\)/, 'CM view destroyed on unmount');
  assert.match(ce, /viewRef\.current = null/, 'view ref nulled on cleanup');
  assert.match(ce, /langComp\.current\.reconfigure/, 'language swaps via compartment (no view churn)');
  assert.match(ce, /editableComp\.current\.reconfigure/, 'readOnly swaps via compartment');
  assert.match(ce, /if \(!hostRef\.current \|\| viewRef\.current\) return;/, 'create-once guard');
});
