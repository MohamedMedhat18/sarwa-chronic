// Sarwa Chronic – WhatsApp linked device (5 Dec 2026). Runs on the Chronic PC next to the portal bridge and the i-CARE reader,
// in its OWN Chrome profile and process. The team number (Admin › WhatsApp & SMS) is linked ONCE by scanning a QR code with that phone
// (WhatsApp › Linked devices › Link a device) – the QR is shown in this PC's window and in Sarwa Chronic (Admin › WhatsApp & SMS).
// What it does:
//   - SENDS only what Sarwa Chronic queued after its checks (an agent pressed "Send to the group" on a PSP approval, or an admin
//     sent a test to a listed test number) – one message at a time, at least 8–20 s apart, hourly / daily limits on the server
//   - READS provider-group messages only to find "تم التواصل PSP-000123" (or a quote-reply to our message with "تم"): only such
//     messages leave this PC; everything else in the groups is ignored and never stored
//   - reports its state every minute (ready / QR needed / error) and the list of groups (names only) so an admin can link
//     each provider to its group
// It never sends to a member, never sends on its own, and stops sending when the admin switches WhatsApp off.
// The session (WhatsApp's own login of this linked device) stays in %LOCALAPPDATA%\ChronicPortalBridge\wa-session on this PC.
import pkg from 'whatsapp-web.js';
import { join, dirname } from 'node:path';
import { existsSync, readdirSync } from 'node:fs';

const { Client, LocalAuth } = pkg;
const env = process.env;
const SB = (env.SUPABASE_URL || '').replace(/\/$/, '');
const TOKEN = env.PORTAL_TOKEN || '';
const DATA = env.BRIDGE_DIR || join(env.LOCALAPPDATA || '.', 'ChronicPortalBridge');
const HEADLESS = env.HEADLESS !== '0';
const PC = env.COMPUTERNAME || '';
const CHROME = [env.CHROME_PATH, 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', 'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe', join(env.LOCALAPPDATA || '', 'Google\\Chrome\\Application\\chrome.exe')].find((p) => p && existsSync(p));
const POLL_MS = 5000, BEAT_MS = 60000, GROUPS_MS = 10 * 60000;
const log = (...a) => console.log(new Date().toISOString(), ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const safe = (s) => String(s || '').replace(/\d{6,}/g, '#').slice(0, 200);   // no numbers in the log
const gap = () => 8000 + Math.floor(Math.random() * 12000);                    // 8–20 s between two messages
const CONFIRM = /تم|تمام|done|contacted|✅|✔/i, CODE = /PSP-?\s?\d{1,7}|\b\d{7,12}\b/i;

async function call(action, body = {}) {
  for (let i = 0; ; i++) {
    let r;
    try { r = await fetch(SB + '/functions/v1/portal', { method: 'POST', headers: { 'content-type': 'application/json', 'x-portal-token': TOKEN }, body: JSON.stringify({ action, pc: PC, ...body }), signal: AbortSignal.timeout(60000) }); }
    catch (e) { if (i < 3) { await sleep([2000, 5000, 10000][i]); continue; } throw new Error(`${action}: ${e.message || e} (Sarwa Chronic not reachable)`); }
    if (r.status >= 500 && i < 3) { await sleep([2000, 5000, 10000][i]); continue; }
    const j = await r.json().catch(() => ({}));
    if (!r.ok || j.error) throw new Error(`${action}: ${j.error || r.status}`);
    return j;
  }
}

if (!SB || !TOKEN) { log('SUPABASE_URL / PORTAL_TOKEN missing – start it with Start-WaBridge.ps1'); process.exit(10); }
if (!CHROME) { log('Google Chrome not found on this PC'); process.exit(10); }

const S = { state: 'starting', phone: '', name: '', detail: '', groups: [], qr: '', lastSend: 0, sending: false, groupsAt: 0 };
async function report(extra = {}) {
  try { const r = await call('wa_state', { state: S.state, phone: S.phone, name: S.name, detail: S.detail, groups: S.groups, qr: S.state === 'qr' ? S.qr : '', ...extra }); S.on = r.on === true; }
  catch (e) { log('state report failed:', safe(e.message)); }
}

// The library's default user agent says "Chrome 101" – WhatsApp Web (2026) logs such a browser out before the QR / right after
// linking (seen 5 Dec 2026: "disconnected LOGOUT"). Tell the truth: the installed Chrome's own version.
const CHROME_MAJOR = (() => { try { return readdirSync(dirname(CHROME)).map((d) => (/^(\d+)\.\d+\.\d+\.\d+$/.exec(d) || [])[1]).filter(Boolean).map(Number).sort((a, b) => b - a)[0] || 0; } catch { return 0; } })();
const UA = `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${CHROME_MAJOR || 140}.0.0.0 Safari/537.36`;
const client = new Client({
  authStrategy: new LocalAuth({ clientId: 'team', dataPath: join(DATA, 'wa-session') }),
  userAgent: UA,
  puppeteer: { executablePath: CHROME, headless: HEADLESS, args: ['--no-first-run', '--no-default-browser-check', '--disable-gpu'] },
});

client.on('qr', async (qr) => {
  S.state = 'qr'; S.qr = qr; S.detail = 'Scan the QR with the team phone: WhatsApp › Linked devices › Link a device';
  log('QR code ready – scan it with the team phone (this window, or Sarwa Chronic › Admin › WhatsApp & SMS)'); await report();
});
client.on('authenticated', () => { S.detail = 'linked – loading chats'; log('linked'); });
client.on('auth_failure', async (m) => { S.state = 'error'; S.detail = 'WhatsApp refused the saved link (' + safe(m) + ') – scan a new QR'; log(S.detail); await report(); });
client.on('ready', async () => {
  const w = client.info && client.info.wid ? client.info.wid.user : ''; S.phone = /^20\d{10}$/.test(w) ? '0' + w.slice(2) : w; S.name = (client.info && client.info.pushname) || '';
  S.state = 'ready'; S.qr = ''; S.detail = ''; log('ready as the team number ending ' + String(S.phone).slice(-3));
  await refreshGroups(); await report();
});
client.on('disconnected', async (reason) => { S.state = 'stopped'; S.detail = 'WhatsApp disconnected this device (' + safe(reason) + ')'; log(S.detail); await report(); process.exit(5); });

async function refreshGroups() {
  try { const chats = await client.getChats(); S.groups = chats.filter((c) => c.isGroup).map((c) => ({ id: c.id._serialized, name: c.name || '' })); S.groupsAt = Date.now(); }
  catch (e) { log('could not list groups:', safe(e.message)); }
}

// provider replies: only messages naming a PSP code / approval number (directly or in the message they answer) leave this PC
client.on('message', async (msg) => {
  try {
    if (!String(msg.from || '').endsWith('@g.us') || msg.fromMe) return;
    const text = String(msg.body || ''); if (!CONFIRM.test(text)) return;
    let quoted = ''; if (msg.hasQuotedMsg) { try { const q = await msg.getQuotedMessage(); if (q && q.fromMe) quoted = String(q.body || ''); } catch { } }
    if (!CODE.test(text) && !CODE.test(quoted)) return;
    let from = ''; try { const c = await msg.getContact(); from = c.pushname || c.name || ''; } catch { }
    const r = await call('wa_inbound', { chat_id: msg.from, text: text.slice(0, 1000), quoted: quoted.slice(0, 2000), from, at: new Date((msg.timestamp || Date.now() / 1000) * 1000).toISOString() });
    if (r.matched) log('provider confirmation read in a group:', r.matched, 'approval(s)');
  } catch (e) { log('reading a group message failed:', safe(e.message)); }
});

async function sendOne(job) {
  try {
    let chatId = job.chat_id;
    if (chatId.endsWith('@c.us')) { const n = await client.getNumberId(chatId.replace('@c.us', '')); if (!n) return call('wa_result', { id: job.id, ok: false, retry: false, error: 'this number is not on WhatsApp' }); chatId = n._serialized; }
    else { try { await client.getChatById(chatId); } catch { return call('wa_result', { id: job.id, ok: false, retry: false, error: 'the team number is not in this group (or the group was removed)' }); } }
    const wait = S.lastSend + gap() - Date.now(); if (wait > 0) await sleep(wait);
    try { const chat = await client.getChatById(chatId); await chat.sendStateTyping(); await sleep(1500 + Math.floor(Math.random() * 2500)); } catch { }
    const m = await client.sendMessage(chatId, job.text);
    S.lastSend = Date.now();
    await call('wa_result', { id: job.id, ok: true, msg_id: m && m.id ? m.id._serialized : '' });
    log('sent message', job.id);
  } catch (e) {
    log('send failed', job.id, safe(e.message));
    await call('wa_result', { id: job.id, ok: false, retry: true, error: safe(e.message) }).catch(() => { });
  }
}

async function loop() {
  for (;;) {
    try {
      if (S.state === 'ready' && !S.sending) {
        if (Date.now() - S.groupsAt > GROUPS_MS) await refreshGroups();
        const r = await call('wa_next'); S.on = !r.off;
        for (const job of r.jobs || []) { S.sending = true; try { await sendOne(job); } finally { S.sending = false; } }
      }
    } catch (e) { log('queue:', safe(e.message)); }
    await sleep(POLL_MS);
  }
}
setInterval(() => { report(); }, BEAT_MS);

log('starting WhatsApp (team number) with Chrome', HEADLESS ? '(hidden)' : '(window)');
await report();
client.initialize().catch(async (e) => { S.state = 'error'; S.detail = 'could not start WhatsApp Web: ' + safe(e.message); log(S.detail); await report(); process.exit(5); });
loop();
