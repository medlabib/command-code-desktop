'use strict';
/* Telegram remote control for Command Code Desktop.
 *
 * Zero-dependency Bot API client (https, long polling).
 *
 * SECURITY MODEL — read this:
 *  - Fail-closed: nothing works until a chat sends a one-time pairing code
 *    shown in the desktop UI / tray / server log. Only paired chat IDs can
 *    drive the agent. Pairing codes expire (default 10 min) and are single-use.
 *  - The bot token never leaves this machine (no webhook exposure needed —
 *    long polling initiated by us).
 *  - Remote runs default to mode=agent (edits/shell ask for approval, which
 *    can be answered from Telegram with inline buttons). mode=yolo is only
 *    honoured if TELEGRAM_ALLOW_YOLO=1.
 *
 * Commands:
 *   /start            pairing instructions
 *   /pair <code>      pair this chat
 *   /run <prompt>     start a remote agent run (current mode)
 *   /plan <prompt>    plan-mode run
 *   /yolo <prompt>    yolo run (if allowed)
 *   /stop             stop all active runs
 *   /status           workspace, mode, runs, pending approvals
 *   /sessions         list UI sessions
 *   /mode <m>         set default remote mode
 *   /unpair           forget this chat
 * Inline buttons: Approve / Reject for pending approvals.
 *
 * Config (env): TELEGRAM_BOT_TOKEN (required), TELEGRAM_ALLOW_YOLO=1,
 * TELEGRAM_PAIR_TTL_MIN (default 10), CC_TELEGRAM_NOTIFY=0 to mute push
 * notifications for locally-started runs.
 *
 * State persisted to <workspace>/.cmd-ui/telegram.json (paired chats only —
 * never the token; token comes from env).
 */

const fs = require('fs');
const path = require('path');
const https = require('https');
const crypto = require('crypto');

const API = 'https://api.telegram.org/bot';

function tgCall(token, method, body, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const req = https.request(API + token + '/' + method, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(data ? { 'Content-Length': Buffer.byteLength(data) } : {}) },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        try {
          const j = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          resolve({ status: res.statusCode, body: j });
        } catch (e) { reject(new Error('telegram non-JSON HTTP ' + res.statusCode)); }
      });
    });
    req.setTimeout(timeoutMs, () => { try { req.destroy(new Error('telegram timeout')); } catch (_) {} });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

function storePath(root) { return path.join(root, '.cmd-ui', 'telegram.json'); }
function loadStore(root) {
  try { const raw = require('./helpers').readTextCapped(storePath(root), 1024 * 1024); if (!raw) return { paired: {}, chatSessions: {} }; const s = JSON.parse(raw); s.chatSessions = s.chatSessions || {}; return s; } catch (_) { return { paired: {}, chatSessions: {} }; }
}
function saveStore(root, store) {
  try {
    require('./helpers').atomicWriteFile(storePath(root), JSON.stringify(store, null, 2));
  } catch (_) {}
}

function genPairingCode() {
  return crypto.randomBytes(3).toString('hex').toUpperCase(); // 6 chars, single-use
}

function escMd(s) {
  return String(s == null ? '' : s).replace(/([_*\[\]()~`>#+\-=|{}.!\\])/g, '\\$1');
}
function trunc(s, n) {
  s = String(s == null ? '' : s);
  if (s.length <= n) return s;
  let cut = n;
  const c = s.charCodeAt(cut - 1);
  if (c >= 0xd800 && c <= 0xdbff) cut--; // don't split a surrogate pair (emoji) at the boundary
  return s.slice(0, cut) + '…';
}

/*
 * startTelegram({api, server, log}) — api is createServer().api, server is the
 * createServer() return value. Returns {state, control, stop} or a disabled stub.
 */
function startTelegram({ api, server, log = () => {} }) {
  const token = process.env.TELEGRAM_BOT_TOKEN || process.env.CC_TELEGRAM_TOKEN || null;
  const root = api.getRoot();
  if (!token) {
    log('no TELEGRAM_BOT_TOKEN — remote control disabled (set the env var to enable)');
    return disabledStub(() => ({ enabled: false, paired: false, chats: 0, note: 'set TELEGRAM_BOT_TOKEN to enable' }));
  }
  const allowYolo = process.env.TELEGRAM_ALLOW_YOLO === '1';
  const notifyLocal = process.env.CC_TELEGRAM_NOTIFY !== '0';
  const pairTtlMs = Math.max(1, Number(process.env.TELEGRAM_PAIR_TTL_MIN || 10)) * 60 * 1000;

  let store = loadStore(root);
  let pairing = { code: null, expires: 0 };
  let botInfo = null;
  let stopped = false;
  let offset = 0;

  // Per-chat runtime state
  const chatMode = new Map(); // chatId -> mode
  const chatRun = new Map(); // chatId -> current runId

  /* Per-chat persistent session: Telegram runs land in a real session
   * (visible + restorable in the desktop UI, with full timeline incl.
   * approval decisions made from chat). Stored chatId -> sessionId in the
   * telegram store so it survives restarts; /new rotates it. */
  function chatSessionId(chatId, mode) {
    const key = String(chatId);
    const existing = store.chatSessions && store.chatSessions[key];
    if (existing && api.sessions.get(existing)) {
      if (mode) { const s = api.sessions.get(existing); if (s && s.mode !== mode) { s.mode = mode; } }
      return existing;
    }
    const s = api.sessions.newSession(api.getRoot(), { title: 'Telegram', mode: mode || chatMode.get(chatId) || 'agent' });
    store.chatSessions[key] = s.id;
    saveStore(api.getRoot(), store);
    return s.id;
  }

  function pairedChats() { return Object.keys(store.paired || {}); }
  function isPaired(chatId) { return !!(store.paired && store.paired[String(chatId)]); }

  function newPairing() {
    pairing = { code: genPairingCode(), expires: Date.now() + pairTtlMs };
    log('new pairing code ' + pairing.code + ' (expires in ' + Math.round(pairTtlMs / 60000) + ' min)');
    return { code: pairing.code, expiresInMin: Math.round(pairTtlMs / 60000) };
  }
  // First code generated at boot so the log/UI can show it immediately.
  newPairing();

  async function send(chatId, text, opts = {}) {
    if (!chatId || String(chatId) === 'undefined') return;
    try {
      const r = await tgCall(token, 'sendMessage', {
        chat_id: chatId,
        text: String(text).slice(0, 4000),
        parse_mode: opts.parseMode || undefined,
        reply_markup: opts.replyMarkup || undefined,
        disable_web_page_preview: true,
      });
      if (!r.body || !r.body.ok) log('sendMessage failed:', JSON.stringify(r.body).slice(0, 300));
      return r.body && r.body.result;
    } catch (e) { log('sendMessage error:', e && e.message || e); }
  }
  async function editMessage(chatId, messageId, text, opts = {}) {
    try {
      await tgCall(token, 'editMessageText', {
        chat_id: chatId, message_id: messageId, text: String(text).slice(0, 4000),
        parse_mode: opts.parseMode || undefined, reply_markup: opts.replyMarkup || undefined,
        disable_web_page_preview: true,
      });
    } catch (_) {}
  }

  async function answerCallback(id, text) {
    try { await tgCall(token, 'answerCallbackQuery', { callback_query_id: id, text: text || '' }); } catch (_) {}
  }

  /* ----- run tracking + push notifications (via server event bus) ----- */
  const runBuffers = new Map(); // runId -> {chatId?, remote:bool, text:'', tools:0, edits:[]}
  let offEvent = null;
  let offApproval = null;
  try {
    const main = require('../server.js');
    offEvent = main.onEvent((msg) => {
      try { handleServerEvent(msg); } catch (_) {}
    });
  } catch (_) {}

  function handleServerEvent(msg) {
    if (!msg || msg.type !== 'agent-event') return;
    const e = msg;
    const chats = pairedChats();
    if (!chats.length) return;
    switch (e.type) {
      case 'run-start': {
        runBuffers.set(e.runId, { remote: e.source === 'telegram', text: '', tools: 0, edits: [], chatId: null, mode: e.mode });
        break;
      }
      case 'token': {
        const b = runBuffers.get(e.runId);
        if (b) b.text = (b.text + (e.text || '')).slice(-20000);
        break;
      }
      case 'tool-start': {
        const b = runBuffers.get(e.runId);
        if (b) b.tools++;
        break;
      }
      case 'edit': {
        const b = runBuffers.get(e.runId);
        if (b) b.edits.push(e.path);
        // Push edits live to paired chats
        const line = '✎ edited `' + trunc(e.path, 90) + '` (+' + (e.add || 0) + ' −' + (e.del || 0) + ')';
        for (const c of chats) send(c, line);
        break;
      }
      case 'run-done': {
        const b = runBuffers.get(e.runId);
        runBuffers.delete(e.runId);
        const targets = b && b.remote && b.chatId ? [b.chatId] : (notifyLocal ? chats : []);
        if (!targets.length) break;
        const head = '✅ Run finished' + (e.usage ? ' · ' + (e.usage.total_tokens || 0) + ' tok' : '') + (b ? '\ntools: ' + b.tools + (b.edits.length ? ' · edits: ' + b.edits.join(', ') : '') : '');
        const bodyText = b && b.text ? '\n\n' + trunc(b.text, 1500) : '';
        for (const c of targets) send(c, head + bodyText);
        break;
      }
      case 'run-error': {
        const b = runBuffers.get(e.runId);
        runBuffers.delete(e.runId);
        const targets = b && b.remote && b.chatId ? [b.chatId] : chats;
        for (const c of targets) send(c, '⛔ Run error: ' + trunc(e.error, 500));
        break;
      }
      case 'run-aborted': {
        const b = runBuffers.get(e.runId);
        runBuffers.delete(e.runId);
        const targets = b && b.remote && b.chatId ? [b.chatId] : (notifyLocal ? chats : []);
        for (const c of targets) send(c, '■ Run stopped.');
        break;
      }
      default: break;
    }
  }

  /* ----- approval forwarding to Telegram ----- */
  try {
    const agent = require('./agent');
    offApproval = agent.onApprovalRequest(async (payload) => {
      const chats = pairedChats();
      if (!chats.length) return undefined; // fall through to desktop UI
      const kind = payload.kind === 'bash' ? 'shell command' : 'file edit';
      const detail = payload.kind === 'bash'
        ? '\n```\n' + trunc(payload.command, 500) + '\n```'
        : '\n`' + trunc(payload.path, 120) + '`';
      const text = '⚠️ Approval needed (' + kind + ')' + detail + '\n\nApprove from Telegram or the desktop app.';
      const markup = {
        inline_keyboard: [[
          { text: '✅ Approve', callback_data: 'appr:1:' + payload.id },
          { text: '⛔ Reject', callback_data: 'appr:0:' + payload.id },
        ]],
      };
      const sent = [];
      await Promise.all(chats.map(async (c) => {
        const m = await send(c, text, { replyMarkup: markup });
        if (m) sent.push({ chatId: c, messageId: m.message_id });
      }));
      // Wait for the Telegram decision; resolve via callback handler storing resolver
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          const p = pendingTgApprovals.get(payload.id);
          if (p) { pendingTgApprovals.delete(payload.id); p.resolve(undefined); }
        }, 10 * 60 * 1000);
        if (timer.unref) timer.unref();
        pendingTgApprovals.set(payload.id, { resolve, sent, deadline: Date.now() + 10 * 60 * 1000, timer });
      });
    });
  } catch (_) {}
  const pendingTgApprovals = new Map();

  async function decideApproval(id, approved, chatId) {
    const ok = api.resolveApproval(id, approved);
    const p = pendingTgApprovals.get(id);
    if (p) {
      pendingTgApprovals.delete(id);
      if (p.timer) clearTimeout(p.timer);
      // Only claim the decision when this Telegram tap actually won the race.
      // If the desktop resolved first, the broker already settled (ok=false
      // from a second resolve) — don't rewrite history in the chat.
      if (ok) {
        p.resolve(approved ? true : false);
        for (const s of p.sent) {
          editMessage(s.chatId, s.messageId, (approved ? '✅ Approved' : '⛔ Rejected') + ' (via Telegram)');
        }
        audit('approval-decided', { id, approved: !!approved, chatId: String(chatId || '') });
      } else {
        p.resolve(undefined); // fall through — desktop decision stands
        audit('approval-race-lost', { id, attempted: !!approved, chatId: String(chatId || '') });
      }
    }
    return ok;
  }

  /* Append-only audit trail (bounded): pairing, remote runs, approvals. */
  function audit(event, detail = {}) {
    try {
      const dir = path.join(api.getRoot(), '.cmd-ui');
      fs.mkdirSync(dir, { recursive: true });
      const line = JSON.stringify({ ts: Date.now(), event, ...detail }) + '\n';
      const p = path.join(dir, 'telegram-audit.jsonl');
      fs.appendFileSync(p, line, 'utf8');
      // Bound the log: keep last ~512KB
      try {
        const st = fs.statSync(p);
        if (st.size > 512 * 1024) {
          let tail = fs.readFileSync(p, 'utf8').slice(-256 * 1024);
          const nl = tail.indexOf('\n');
          if (nl >= 0) tail = tail.slice(nl + 1); // drop any partial first line (JSONL integrity)
          fs.writeFileSync(p, tail, 'utf8');
        }
      } catch (_) {}
    } catch (_) {}
  }
  function readAudit(limit = 50) {
    try {
      const raw = fs.readFileSync(path.join(api.getRoot(), '.cmd-ui', 'telegram-audit.jsonl'), 'utf8');
      const lines = raw.trim().split('\n').filter(Boolean).slice(-limit);
      return lines.map((l) => { try { return JSON.parse(l); } catch (_) { return null; } }).filter(Boolean);
    } catch (_) { return []; }
  }

  /* ----- commands ----- */
  async function handleMessage(msg) {
    const chatId = msg.chat && msg.chat.id;
    const text = String(msg.text || '').trim();
    if (!chatId || !text) return;
    const [cmdRaw, ...rest] = text.split(/\s+/);
    const cmd = cmdRaw.split('@')[0].toLowerCase();
    const arg = rest.join(' ').trim();

    if (cmd === '/start') {
      await send(chatId, isPaired(chatId)
        ? '✅ Paired. Send me a task, or /run <prompt>. /help for commands.'
        : '👋 Command Code remote. To pair: open the desktop app and copy its pairing code, then send:\n/pair <code>');
      return;
    }
    if (cmd === '/pair') {
      const code = (arg || '').toUpperCase();
      if (!pairing.code || Date.now() > pairing.expires) {
        await send(chatId, '⛔ No active pairing code. Generate a new one in the desktop app (or restart it).');
        return;
      }
      if (code !== pairing.code) { await send(chatId, '⛔ Wrong code.'); return; }
      pairing.code = null; pairing.expires = 0;
      store.paired = store.paired || {};
      store.paired[String(chatId)] = { at: Date.now(), name: (msg.from && (msg.from.first_name || msg.from.username)) || '' };
      saveStore(api.getRoot(), store);
      audit('paired', { chatId: String(chatId), name: store.paired[String(chatId)].name });
      await send(chatId, '✅ Paired! You can now drive Command Code remotely.\n/run <prompt> — start a task\n/plan <prompt> — plan only\n/status — overview\n/help — all commands');
      // notify other paired chats
      for (const c of pairedChats()) if (String(c) !== String(chatId)) send(c, '🔗 A new device paired (' + trunc(store.paired[String(chatId)].name || chatId, 60) + ')');
      return;
    }
    if (!isPaired(chatId)) {
      await send(chatId, '🔒 Not paired. Send /pair <code> with the code from the desktop app.');
      return;
    }
    switch (cmd) {
      case '/help': {
        await send(chatId,
          'Command Code remote\n\n' +
          '/run <prompt> — start task (current mode)\n' +
          '/plan <prompt> — plan-mode run\n' +
          '/yolo <prompt> — yolo run' + (allowYolo ? '' : ' (disabled)') + '\n' +
          '/stop — stop active runs\n' +
          '/status — workspace/mode/runs\n' +
          '/sessions — list sessions\n' +
          '/mode <plan|agent|yolo|swarm|orchestrator> — default mode\n' +
          '/new — start a fresh Telegram session (history kept in desktop)\n' +
          '/unpair — forget this chat\n\n' +
          'Plain text (no slash) also starts a run.');
        return;
      }
      case '/unpair': {
        delete store.paired[String(chatId)];
        if (store.chatSessions) delete store.chatSessions[String(chatId)];
        chatMode.delete(chatId); chatRun.delete(chatId);
        saveStore(api.getRoot(), store);
        audit('unpaired', { chatId: String(chatId) });
        await send(chatId, '👋 Unpaired. Bye!');
        return;
      }
      case '/status': {
        const st = await api.getStatus().catch(() => ({}));
        const runs = api.listRuns ? api.listRuns() : [];
        await send(chatId,
          '📊 Status\n' +
          'workspace: ' + trunc(api.getRoot(), 120) + '\n' +
          'cli: ' + (st.cli && st.cli.authenticated ? '✅ ' + (st.cli.user || '') : '⛔ not logged in') + '\n' +
          'default mode: ' + (chatMode.get(chatId) || 'agent') + '\n' +
          'active runs: ' + runs.length + (runs.length ? ' (' + runs.map((r) => (typeof r === 'string' ? r : (r && r.runId) || '?')).join(', ') + ')' : '') + '\n' +
          'paired chats: ' + pairedChats().length);
        return;
      }
      case '/sessions': {
        try {
          const list = api.sessions.list(api.getRoot()).slice(0, 10);
          await send(chatId, list.length ? 'Sessions:\n' + list.map((s) => '• ' + trunc(s.title, 50) + ' (' + s.msgCount + ' msgs)').join('\n') : 'No sessions yet.');
        } catch (e) { await send(chatId, 'error: ' + (e && e.message || e)); }
        return;
      }
      case '/new': {
        delete store.chatSessions[String(chatId)];
        saveStore(api.getRoot(), store);
        await send(chatId, '🆕 Fresh Telegram session — next prompt starts clean. Previous history stays in the desktop Sessions list.');
        return;
      }
      case '/mode': {
        const m = (arg || '').toLowerCase();
        if (!['plan', 'agent', 'yolo', 'swarm', 'orchestrator'].includes(m)) { await send(chatId, 'Usage: /mode <plan|agent|yolo|swarm|orchestrator>'); return; }
        if (m === 'yolo' && !allowYolo) { await send(chatId, '⛔ YOLO disabled. Set TELEGRAM_ALLOW_YOLO=1 on the host to allow.'); return; }
        chatMode.set(chatId, m);
        await send(chatId, 'Default mode → ' + m);
        return;
      }
      case '/stop': {
        const runs = api.listRuns ? api.listRuns() : [];
        let n = 0;
        // listRuns entries are {runId,...} records (round 101) — cancel by id.
        for (const r of runs) { const id = typeof r === 'string' ? r : r && r.runId; if (id && api.cancelRun(id)) n++; }
        await send(chatId, n ? '■ Stopped ' + n + ' run(s).' : 'No active runs.');
        return;
      }
      case '/run':
      case '/plan':
      case '/yolo': {
        if (!arg) { await send(chatId, 'Usage: ' + cmd + ' <prompt>'); return; }
        let mode = cmd === '/plan' ? 'plan' : cmd === '/yolo' ? 'yolo' : (chatMode.get(chatId) || 'agent');
        if (mode === 'yolo' && !allowYolo) { await send(chatId, '⛔ YOLO disabled (TELEGRAM_ALLOW_YOLO=1 required). Running in agent mode instead.'); mode = 'agent'; }
        const st = await api.getStatus().catch(() => ({}));
        const r = await api.startRun({
          engine: 'api', mode, prompt: arg,
          model: undefined, source: 'telegram', sessionId: chatSessionId(chatId, mode),
        });
        chatRun.set(chatId, r.runId);
        audit('run-started', { runId: r.runId, mode, via: cmd, chatId: String(chatId) });
        const b = runBuffers.get(r.runId);
        if (b) b.chatId = chatId;
        await send(chatId, '▶ Started (' + mode + ') ' + r.runId + '\n' + trunc(arg, 200) + '\n\nI\'ll report edits, ask for approvals here, and send the result when done.');
        return;
      }
      default: {
        // Plain text = run
        if (text.startsWith('/')) { await send(chatId, 'Unknown command. /help'); return; }
        const mode = chatMode.get(chatId) || 'agent';
        const r = await api.startRun({ engine: 'api', mode, prompt: text, source: 'telegram', sessionId: chatSessionId(chatId, mode) });
        chatRun.set(chatId, r.runId);
        audit('run-started', { runId: r.runId, mode, via: 'text', chatId: String(chatId) });
        const b = runBuffers.get(r.runId);
        if (b) b.chatId = chatId;
        await send(chatId, '▶ Started (' + mode + ') ' + r.runId + '\nI\'ll report progress here.');
      }
    }
  }

  async function handleCallback(cq) {
    const data = String(cq.data || '');
    const chatId = cq.message && cq.message.chat && cq.message.chat.id;
    if (!isPaired(chatId)) { await answerCallback(cq.id, '🔒 Not paired'); return; }
    const m = data.match(/^appr:([01]):(.+)$/);
    if (!m) { await answerCallback(cq.id, ''); return; }
    const approved = m[1] === '1';
    const id = m[2];
    await answerCallback(cq.id, approved ? 'Approved' : 'Rejected');
    const via = decideApproval(id, approved, chatId);
    const ok = await via;
    if (!ok && !pendingTgApprovals.has(id)) {
      // already resolved by desktop UI
      try { await tgCall(token, 'editMessageText', { chat_id: chatId, message_id: cq.message.message_id, text: 'ℹ️ Already decided in the desktop app.' }); } catch (_) {}
    }
  }

  /* ----- polling loop ----- */
  async function poll() {
    while (!stopped) {
      try {
        const params = new URLSearchParams({ timeout: '25', offset: String(offset), limit: '50', allowed_updates: '["message","callback_query"]' });
        const res = await tgCall(token, 'getUpdates?' + params.toString(), null, 40000);
        if (!res.body || !res.body.ok) {
          log('getUpdates not ok:', JSON.stringify(res.body).slice(0, 200));
          const retryAfter = res.body && res.body.parameters && Number(res.body.parameters.retry_after);
          await sleep(Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter * 1000, 120000) : 5000);
          continue;
        }
        const updates = res.body.result || [];
        for (const u of updates) {
          offset = u.update_id + 1;
          try {
            if (u.message) await handleMessage(u.message);
            else if (u.callback_query) await handleCallback(u.callback_query);
          } catch (e) { log('update handler error:', e && e.message || e); }
        }
      } catch (e) {
        if (stopped) break;
        log('poll error:', e && e.message || e);
        await sleep(3000);
      }
    }
  }
  function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

  // boot: identify bot, drop stale updates
  (async () => {
    try {
      const me = await tgCall(token, 'getMe');
      if (me.body && me.body.ok) { botInfo = me.body.result; log('bot @' + botInfo.username + ' ready, paired chats: ' + pairedChats().length); }
      else log('getMe failed:', JSON.stringify(me.body).slice(0, 200));
      const upd = await tgCall(token, 'getUpdates?offset=-1&limit=1');
      const results = (upd.body && upd.body.result) || [];
      if (results.length) offset = results[results.length - 1].update_id + 1;
    } catch (e) { log('boot check failed:', e && e.message || e); }
    poll();
  })();

  function state() {
    return {
      enabled: true,
      bot: botInfo ? botInfo.username : null,
      paired: pairedChats().length > 0,
      chats: pairedChats().length,
      pairingActive: !!(pairing.code && Date.now() < pairing.expires),
      pairingExpiresInMin: pairing.code ? Math.max(0, Math.round((pairing.expires - Date.now()) / 60000)) : 0,
      allowYolo,
      pendingApprovals: pendingTgApprovals.size,
      activeRuns: api.listRuns ? api.listRuns().length : 0,
    };
  }
  function control(body = {}) {
    switch (body.action) {
      case 'new-pairing': return { ok: true, ...newPairing() };
      case 'revoke-pairing': pairing.code = null; pairing.expires = 0; return { ok: true };
      case 'unpair-all': store.paired = {}; if (store.chatSessions) store.chatSessions = {}; chatMode.clear(); chatRun.clear(); saveStore(api.getRoot(), store); return { ok: true };
      case 'unpair': delete (store.paired || {})[String(body.chatId)]; if (store.chatSessions) delete store.chatSessions[String(body.chatId)]; chatMode.delete(Number(body.chatId)); chatRun.delete(Number(body.chatId)); saveStore(api.getRoot(), store); return { ok: true };
      case 'notify': {
        const chats = pairedChats();
        for (const c of chats) send(c, body.text || '🔔 Command Code Desktop');
        return { ok: true, sent: chats.length };
      }
      default: return { ok: false, error: 'unknown action' };
    }
  }
  function stop() {
    stopped = true;
    // Drain bridge-side pending approvals: resolve as fallthrough so no
    // broker race hangs on a dead bridge (and no 10-min timers linger).
    try {
      for (const p of pendingTgApprovals.values()) { if (p.timer) clearTimeout(p.timer); try { p.resolve(undefined); } catch (_) {} }
      pendingTgApprovals.clear();
    } catch (_) {}
    if (offEvent) try { offEvent(); } catch (_) {}
    if (offApproval) try { offApproval(); } catch (_) {}
  }
  return { state, control, stop, decideApproval, readAudit, audit, _handleMessage: handleMessage, _chatSessionId: chatSessionId };
}

function disabledStub(stateFn) {
  return {
    state: stateFn,
    control: () => ({ ok: false, error: 'TELEGRAM_BOT_TOKEN not set' }),
    stop: () => {},
    decideApproval: async () => false,
    readAudit: () => [],
    audit: () => {},
    _handleMessage: async () => {},
    _chatSessionId: () => null,
  };
}

module.exports = { startTelegram, tgCall };
