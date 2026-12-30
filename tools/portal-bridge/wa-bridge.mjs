// Sarwa Chronic – WhatsApp linked device (5 Dec 2026). Runs on the Chronic PC next to the portal bridge and the i-CARE reader,
// in its OWN Chrome profile and process. The team number (Admin › WhatsApp & SMS) is linked ONCE by scanning a QR code with that phone
// (WhatsApp › Linked devices › Link a device) – the QR is shown in this PC's window and in Sarwa Chronic (Admin › WhatsApp & SMS).
// What it does:
//   - SENDS only what Sarwa Chronic queued after its checks (an agent pressed "Send to the group" on a PSP approval – the message,
//     the approval PDF and a poll with the provider's choices; the server's follow-up after 24 h without an answer; the member
//     messages an admin switched on; a test to a listed test number) – one message at a time, at least 8–20 s apart, hourly /
//     daily limits on the server
//   - READS only: votes on OUR polls (the provider's choice / the member's rating), and provider-group messages that name a PSP code
//     or quote our message with a status word ("تم التواصل" / "تم التوصيل" / "لا يرد" …): only those leave this PC; everything
//     else in the groups and chats is ignored and never stored
//   - reports its state every minute (ready / QR needed / error) and the list of groups (names only) so an admin can link
//     each provider to its group – a group the team number is added to shows within seconds (and on ↻ Refresh in Sarwa Chronic)
// It sends nothing of its own: every message comes from the server's queue, and it stops sending when the admin switches WhatsApp off.
// The session (WhatsApp's own login of this linked device) stays in %LOCALAPPDATA%\ChronicPortalBridge\wa-session on this PC.
// 6 Dec 2026: when WhatsApp Web reloads itself the old page is dead ("detached Frame") – every send then failed. Now the bridge
// notices it (on a send, the group list or the minute check), puts the message back in the queue and restarts itself (exit 6 –
// Start-WaBridge.ps1 starts it again with the saved link, no new QR). Messages to members carry the Sarwa Life picture card
// (cards\*.png next to this file) with the message as its caption; the approval PDF follows as a document.
// 26 Dec 2026 (23b): what was sent and what came in is noted on this PC until Sarwa Chronic has confirmed it (wa-journal.mjs) – a lost
// connection no longer sends a message twice and no longer loses a member's message.
// It also joins a provider's WhatsApp group from an invite link an admin pasted in Sarwa Chronic (the group is then linked).
import pkg from 'whatsapp-web.js';
import { join, dirname } from 'node:path';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { retryAttach, watchStart, readStuck, writeStuck, backoffSeconds, votesToSend } from './wa-start.mjs';
import { execFile } from 'node:child_process';
import { POWER_PS, parsePower, powerLow, powerBack, keepCopy, restoreCopy, readJson, writeJson, dropFile, keepDue, keepRestoreDue, pairNumber, pairActive, PAIR, WI, isMemberChat, wiFetch, wiPhone, wiCatch } from './wa-keep.mjs';
import { openJobs, openInbox, WJ, MAYBE, PDF_MAYBE } from './wa-journal.mjs';

const { Client, LocalAuth, MessageMedia, Poll } = pkg;
const env = process.env;
const SB = (env.SUPABASE_URL || '').replace(/\/$/, '');
const TOKEN = env.PORTAL_TOKEN || '';
const DATA = env.BRIDGE_DIR || join(env.LOCALAPPDATA || '.', 'ChronicPortalBridge');
const HEADLESS = env.HEADLESS !== '0';
const PC = env.COMPUTERNAME || '';
const CHROME = [env.CHROME_PATH, 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', 'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe', join(env.LOCALAPPDATA || '', 'Google\\Chrome\\Application\\chrome.exe')].find((p) => p && existsSync(p));
const POLL_MS = 5000, BEAT_MS = 60000, GROUPS_MS = 2 * 60000, GROUPS_SOON_MS = 15000;
const log = (...a) => console.log(new Date().toISOString(), ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const safe = (s) => String(s || '').replace(/\d{6,}/g, '#').slice(0, 200);   // no numbers in the log
const gap = () => 8000 + Math.floor(Math.random() * 12000);                    // 8–20 s between two messages
// the page of WhatsApp Web is gone (it reloaded / Chrome closed it) – only a restart helps
const DEAD = /detached Frame|Execution context was destroyed|Session closed|Target closed|Protocol error|page has been closed|Cannot find context|browser has disconnected/i;
// (23b) the page is loading again or hangs (23 Dec, message 804): WhatsApp cannot take anything now
const AWAY = /reading '(getChat|sendChatstate)'|WWebJS|window\.require|timed out/i;
const CARDS = (() => { const dir = join(dirname(fileURLToPath(import.meta.url)), 'cards'), o = {};
  for (const k of ['approval', 'contacted', 'delivered', 'general']) { try { const f = join(dir, k + '.png'); if (existsSync(f)) o[k] = readFileSync(f).toString('base64'); } catch { } }
  return o; })();
const CAPTION_MAX = 1024;
const CONFIRM = /تم|تمام|done|contacted|delivered|✅|✔|وصل|استلم|اتسلم|يرد|متوفر|رفض|تأجيل|تاجيل|مقفول|مغلق|نتمكن/i, CODE = /PSP-?\s?\d{1,7}|\b\d{7,12}\b/i;

async function call(action, body = {}) {
  for (let i = 0; ; i++) {
    let r;
    try { r = await fetch(SB + '/functions/v1/portal', { method: 'POST', headers: { 'content-type': 'application/json', 'x-portal-token': TOKEN }, body: JSON.stringify({ action, pc: PC, ...body }), signal: AbortSignal.timeout(60000) }); }
    catch (e) { if (i < 3) { await sleep([2000, 5000, 10000][i]); continue; } throw Object.assign(new Error(`${action}: ${e.message || e} (Sarwa Chronic not reachable)`), { down: true }); }
    if (r.status >= 500 && i < 3) { await sleep([2000, 5000, 10000][i]); continue; }
    const j = await r.json().catch(() => ({}));
    if (!r.ok || j.error) throw Object.assign(new Error(`${action}: ${j.error || r.status}`), { down: [502, 503, 504].includes(r.status) });
    if (j.ok === true) S.lastOk = Date.now(); return j;
  }
}
// (23b) an answer that counts as "taken": a page of a proxy or the antivirus is not one
const taken = (r) => { if (!r || r.ok !== true) throw Object.assign(new Error('no clear answer from Sarwa Chronic'), { down: true }); return r; };

if (!SB || !TOKEN) { log('SUPABASE_URL / PORTAL_TOKEN missing – start it with Start-WaBridge.ps1'); process.exit(10); }
if (!CHROME) { log('Google Chrome not found on this PC'); process.exit(10); }

const S = { state: 'starting', phone: '', name: '', detail: '', groups: [], qr: '', code: '', lastSend: 0, sending: false, groupsAt: 0, power: null, readyAt: 0, startedAt: Date.now() };
// (23b) no answer for one incoming message, while Sarwa Chronic answered another call since t0: it is this message, not an outage – it is
// counted, so that it does not hold up the rest of its chat for days
const isDown = (e, t0) => { if (e.down && S.lastOk > t0) e.down = false; return !!e.down; };
// (23b) what was sent and what came in, until Sarwa Chronic has confirmed it – see wa-journal.mjs
const J = openJobs(join(DATA, 'wa-sent.json'), { token: TOKEN, log }), IN = openInbox(join(DATA, 'wa-in.json'), { token: TOKEN, log });
if (IN.size()) log(`${IN.size()} incoming message(s) still to be passed on from before this start`);
async function report(extra = {}) {
  try { const r = await call('wa_state', { state: S.state, phone: S.phone, name: S.name, detail: S.detail, groups: S.groups, groupsAt: S.groupsAt ? new Date(S.groupsAt).toISOString() : '', qr: S.state === 'qr' ? S.qr : '', code: S.state === 'qr' ? S.code : '', power: S.power, ...extra }); S.on = r.on === true;
    if (r.pair) askedCode(r.pair); }
  catch (e) { log('state report failed:', safe(e.message)); }
}

// (22q) the saved link, its kept copy, and a link code asked by an admin – see wa-keep.mjs
const SESSION = join(DATA, 'wa-session', 'session-team'), KEPT = join(DATA, 'wa-session', 'kept-team');
const KEEP_FILE = join(DATA, 'wa-keep.json'), PAIR_FILE = join(DATA, 'wa-pair.json');
const keep = readJson(KEEP_FILE);
if (keep.restore) {   // the last start was logged out at once: the kept copy of the link comes back (once)
  try { const o = restoreCopy(KEPT, SESSION); Object.assign(keep, { restore: false, tried: keep.at, restoredAt: new Date().toISOString() }); writeJson(KEEP_FILE, keep);
    log(o ? `the kept copy of the link (from ${keep.at}) was put back – ${o.files} file(s); trying it once` : 'no kept copy of the link to put back'); S.restored = !!o; }
  catch (e) { keep.restore = false; keep.tried = keep.at; writeJson(KEEP_FILE, keep); log('could not put the kept copy back:', safe(e.message)); }
}
const pair = readJson(PAIR_FILE); const PAIRING = pairActive(pair) ? pair.phone : '';
if (!PAIRING && pair.phone) dropFile(PAIR_FILE);
function askedCode(phone) {   // an admin asked for a link code: start again in code mode (only while no link is there)
  const p = pairNumber(phone); if (!p || PAIRING || S.state === 'ready' || restarting) return;
  writeJson(PAIR_FILE, { phone: p, until: Date.now() + PAIR.forMs }); stopAndStart('a link code was asked in Sarwa Chronic – starting again in code mode', 9);
}
const readPower = () => new Promise((res) => execFile('powershell', ['-NoProfile', '-NonInteractive', '-Command', POWER_PS], { timeout: 20000, windowsHide: true }, (e, out) => res(e ? null : parsePower(out))));

// The library's default user agent says "Chrome 101" – WhatsApp Web (2026) logs such a browser out before the QR / right after
// linking (seen 5 Dec 2026: "disconnected LOGOUT"). Tell the truth: the installed Chrome's own version.
const CHROME_MAJOR = (() => { try { return readdirSync(dirname(CHROME)).map((d) => (/^(\d+)\.\d+\.\d+\.\d+$/.exec(d) || [])[1]).filter(Boolean).map(Number).sort((a, b) => b - a)[0] || 0; } catch { return 0; } })();
const UA = `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${CHROME_MAJOR || 140}.0.0.0 Safari/537.36`;
const client = new Client({
  authStrategy: new LocalAuth({ clientId: 'team', dataPath: join(DATA, 'wa-session') }),
  userAgent: UA,
  puppeteer: { executablePath: CHROME, headless: HEADLESS, args: ['--no-first-run', '--no-default-browser-check', '--disable-gpu'] },
  ...(PAIRING ? { pairWithPhoneNumber: { phoneNumber: PAIRING, showNotification: true, intervalMs: 180000 } } : {}),
});
client.on('code', async (code) => {   // (22q) the link code for the team phone (code mode, asked by an admin)
  S.state = 'qr'; S.qr = ''; S.code = String(code || ''); S.detail = 'Type the code on the team phone: WhatsApp › Linked devices › Link a device › Link with phone number instead';
  log('link code ready – shown in Sarwa Chronic › Admin › WhatsApp & SMS'); await report();
});

client.on('qr', async (qr) => {
  S.state = 'qr'; S.qr = qr; S.code = ''; S.detail = 'Scan the QR with the team phone: WhatsApp › Linked devices › Link a device';
  log('QR code ready – scan it with the team phone (this window, or Sarwa Chronic › Admin › WhatsApp & SMS)'); await report();
});
client.on('authenticated', () => { S.detail = 'linked – loading chats'; log('linked'); });
client.on('auth_failure', async (m) => { S.state = 'error'; S.detail = 'WhatsApp refused the saved link (' + safe(m) + ') – scan a new QR'; log(S.detail); await report(); });
client.on('ready', async () => {
  const w = client.info && client.info.wid ? client.info.wid.user : ''; S.phone = /^20\d{10}$/.test(w) ? '0' + w.slice(2) : w; S.name = (client.info && client.info.pushname) || '';
  CAUGHT.at = Date.now(); CAUGHT.read = false; ACK.looked = 0; ACK.askAt = 0;
  S.state = 'ready'; S.qr = ''; S.code = ''; S.detail = S.restored ? 'the link came back from its kept copy – no new QR was needed' : ''; S.readyAt = Date.now(); log('ready as the team number ending ' + String(S.phone).slice(-3) + (S.restored ? ' (the kept copy of the link worked)' : '')); writeStuck(STUCK_FILE, 0);
  if (PAIRING) dropFile(PAIR_FILE);
  await refreshGroups(); await report(); catchUpPolls(); catchUpMembers().finally(() => { CAUGHT.read = true; });
});
// (22x, 24 Dec 2026) a member's private message to the team number → Sarwa Chronic, which makes / continues the member's ticket.
// Read only: nothing is sent and the chat is not marked as read (the team phone still shows it unread). A picture, voice note or
// file up to 5 MB goes with it; a bigger one is named only. The server keeps each message id once (no double ticket line).
const WI_USER = new Set(['chat', 'image', 'video', 'ptt', 'audio', 'document', 'sticker', 'location', 'vcard', 'multi_vcard']);
const wiQueue = new Map();   // chat → the promise of its last message: one at a time per chat, in order
function memberIn(msg, catchup = false) {
  if (!WI_USER.has(String(msg.type || 'chat'))) return Promise.resolve();   // WhatsApp's own notices (security code, encryption, calls) are not member messages
  if (isMemberChat(msg.from) && !msg.fromMe && !msg.isStatus) IN.add('msg', (msg.id && msg.id._serialized) || '', msg.from);   // (23b) noted first: kept until the server has it
  const k = String(msg.from), p = (wiQueue.get(k) || Promise.resolve()).then(() => memberIn1(msg, catchup), () => memberIn1(msg, catchup));
  wiQueue.set(k, p); p.finally(() => { if (wiQueue.get(k) === p) wiQueue.delete(k); }).catch(() => {}); return p;
}
async function memberIn1(msg, catchup = false) {
  if (!isMemberChat(msg.from) || msg.fromMe || msg.isStatus) return;
  const mid = (msg.id && msg.id._serialized) || ''; if (IN.waits('msg', mid)) return;   // (23b) an older message of this chat is still waiting: passed on in order
  let phone = '', from = ''; try { const c = await msg.getContact(); phone = wiPhone(c.number, msg.from); from = c.pushname || c.name || ''; } catch { phone = wiPhone('', msg.from); }
  // 24 Dec 2026 (live test): WhatsApp now shows many chats under a private id (…@lid) without the number – WhatsApp Web's own
  // lid → phone lookup gives the real number, so the member is found and can be answered
  if (!phone && /@lid$/.test(String(msg.from))) { try { const [x] = await client.getContactLidAndPhone([msg.from]); phone = wiPhone('', x && x.pn); } catch { } }
  // (30b) which of our messages this one answers (its id only), and a location as a map link (its "text" is a picture)
  const qid = String((msg._data && msg._data.quotedStanzaID) || ''), loc = msg.type === 'location' && msg.location && isFinite(msg.location.latitude) && isFinite(msg.location.longitude) ? 'https://maps.google.com/?q=' + (+msg.location.latitude).toFixed(6) + ',' + (+msg.location.longitude).toFixed(6) : '';
  let media = null;
  if (msg.hasMedia && IN.heavy('msg', mid) >= 2) media = { name: (msg._data && msg._data.filename) || msg.type, why: 'could not be uploaded' };   // (23b) twice only its file was the problem: the ticket is made without it and says so
  else if (msg.hasMedia) {
    const name = (msg._data && msg._data.filename) || '', size = +((msg._data && msg._data.size) || 0);
    if (wiFetch(msg.type) && (!size || size <= WI.mediaMax)) { try { const md = await msg.downloadMedia(); if (md && md.data && md.data.length * 0.75 <= WI.mediaMax) media = { name: md.filename || name || msg.type, mime: md.mimetype || '', data: md.data }; else media = { name: name || msg.type, why: 'larger than 5 MB' }; } catch { media = { name: name || msg.type, why: 'could not be downloaded' }; } }
    else media = { name: name || msg.type, why: size > WI.mediaMax ? 'larger than 5 MB' : 'not downloaded' };
  }
  const t0 = Date.now(), r = await call('wa_member_in', { msg_id: mid, chat_id: msg.from, phone, from, type: msg.type, text: loc || (msg.type === 'location' ? '' : String(msg.body || '').slice(0, 4000)), ...(/^[0-9A-Za-z]{12,60}$/.test(qid) ? { quoted: 'q_' + qid } : {}), media, at: new Date((msg.timestamp || Date.now() / 1000) * 1000).toISOString(), catchup: !!catchup, ...(catchup ? { late: true } : {}) })   // late: also when read after a start – the bot does not answer an old one
    .then(taken).catch((e) => { const was = e.down, down = isDown(e, t0); IN.fail('msg', mid, msg.from, down, !!(media && media.data) && ((was && !down) || /: (413|546)$/.test(e.message))); throw e; });
  IN.done('msg', mid);
  // (23b) not awaited: the next messages do not wait. One at a time per file; noted as well, so it goes on after a restart or later (30 min: these tries are over)
  if (r.media === 'again') { if (IN.has('file', mid)) r.media = 'on its way'; else if (media && media.data) IN.add('file', mid, 'file:' + msg.from, 30 * 60000); }
  if (r.media === 'again' && media && media.data) memberMediaAgain(mid, media).then((ok) => { if (ok) IN.done('file', mid); });
  if (r.ticket && !r.already) log('member message → ticket ' + r.ticket + (r.created ? ' (new)' : '') + (r.problem ? ' – a problem word' : '') + (catchup === 'late' ? ' – passed on later' : catchup ? ' – read after the start' : ''));
}
// (23b) Sarwa Chronic could not save the picture / voice note: only the file is sent again (after 30 s, 2 min and 10 min) – never the message
async function memberMediaAgain(msgId, media, waits = [30000, 120000, 600000]) {
  for (const w of waits) {
    await sleep(w);
    try { const r = await call('wa_member_media', { msg_id: msgId, media }); if (r.saved) { if (r.ticket) log('member file saved on the second try → ticket ' + r.ticket); return true; } }
    catch (e) { log('sending a member file again did not work:', safe(e.message)); }
  }
  log('a member file could not be saved – the ticket shows it as missing'); return false;
}
// messages that came while the link was down: the unread private chats of the last 3 days are read again (the server keeps new ones only)
async function catchUpMembers() {
  try {
    let n = 0; const chats = (await client.getChats()).filter((c) => !c.isGroup && c.unreadCount > 0 && isMemberChat(c.id && c.id._serialized)).slice(0, 40);
    for (const c of chats) { const ms = await c.fetchMessages({ limit: Math.min(c.unreadCount, WI.catchPerChat) }); for (const m of ms) if (wiCatch(m)) { await memberIn(m, true).catch((e) => log('a member message after the start not read:', safe(e.message))); n++; } await sleep(300); }
    if (chats.length) log(`member messages read again after the start: ${chats.length} chat(s), ${n} message(s)`);
  } catch (e) { log('reading member messages again did not work:', safe((e && e.message) || e)); }
}
// (23b) the server knows a poll only after its "sent" report: while one is owed, "not one of our polls" is not an answer yet
const early = (r, owed) => owed && r.ignored === 'not one of our polls';
async function sendVotes(id, votes, o = {}) {   // the votes of one poll, oldest first; how many the register did not have
  let fresh = 0;
  for (const v of votesToSend(votes)) {
    let from = ''; if (/@g\.us/.test(id)) { try { const c = await client.getContactById(v.voter); from = c.pushname || c.name || ''; } catch { } }
    const owed = J.owed(), x = taken(await call('wa_vote', { poll_id: id, option: v.option, from, at: v.at, catchup: true })); if (x.matched) fresh++; if (early(x, owed)) o.early = true;
  }
  return fresh;
}
// (23b) what Sarwa Chronic has not confirmed (it could not be reached): read again from WhatsApp by its id and passed on, oldest first per
// chat, read or unread, also after a restart. Its own loop – sending is not held up. Reading only; the server knows ids it already has.
async function passOn(e) {
  if (e.k === 'vote') { const votes = await client.getPollVotes(e.id); if (!votes || !votes.length) throw new Error('the poll answer is not readable yet'); const o = {}; await sendVotes(e.id, votes, o); if (o.early) IN.fail('vote', e.id, e.id, true); else IN.done('vote', e.id); return; }
  const chat = e.chat.replace(/^file:/, ''); let m = null; try { m = await client.getMessageById(e.id); } catch (x) { if (DEAD.test((x && x.message) || '')) throw x; }
  if (!m && chat) m = (await (await client.getChatById(chat)).fetchMessages({ limit: 50 })).find((x) => x.id && x.id._serialized === e.id);
  if (!m) throw new Error('the message is not readable in WhatsApp yet');
  if (e.k === 'file') {   // only the file; the message itself is on the ticket
    if (!m.hasMedia) { IN.done('file', e.id); return; }   // deleted by its sender
    const md = await m.downloadMedia(); if (!md || !md.data) throw new Error('the file could not be downloaded');
    const r = taken(await call('wa_member_media', { msg_id: e.id, media: { name: md.filename || (m._data && m._data.filename) || m.type, mime: md.mimetype || '', data: md.data } })); if (!r.saved) throw new Error('the file could not be saved'); IN.done('file', e.id); return;
  }
  if (e.k === 'msg') { if (!WI_USER.has(String(m.type || 'chat'))) { IN.done('msg', e.id); log('a waiting member message was deleted by its sender – not passed on'); } else await memberIn(m, 'late'); }
  else await groupIn(m, true);
}
async function passOnDue() {
  IN.prune(); if (S.state !== 'ready' || restarting) return;
  for (const e of IN.due()) {
    if (!IN.has(e.k, e.id)) continue;
    if (e.k === 'file' && e.n >= WJ.tries) { IN.done('file', e.id); log('a member file is given up – the ticket shows it as missing'); continue; }
    const t0 = Date.now();
    try { await passOn(e); if (!IN.has(e.k, e.id)) log('a waiting', e.k === 'vote' ? 'poll answer' : e.k === 'group' ? 'group message' : e.k === 'file' ? 'member file' : 'member message', 'was passed on – came', Math.round((Date.now() - e.at) / 60000), 'min ago,', IN.size(), 'still waiting'); }
    catch (x) { const m = (x && x.message) || String(x || ''); if (!/^wa_|no clear answer/.test(m)) IN.fail(e.k, e.id, e.chat, DEAD.test(m)); else if (e.k === 'vote' || e.k === 'file') IN.fail(e.k, e.id, e.chat, isDown(x, t0)); log('a waiting incoming message was not passed on yet:', safe(m)); if ((x && x.down) || DEAD.test(m)) return; }
  }
}
async function passOnLoop() { for (;;) { await sleep(POLL_MS); try { await passOnDue(); } catch (e) { log('waiting messages:', safe((e && e.message) || e)); } } }
// 7 Dec 2026: answers given while the link was down or starting were never recorded. After every start the votes on our recent,
// still open polls (the server's list) are read again from WhatsApp Web's own list and passed on marked "catchup" – the server
// keeps only what the register does not have yet. It reads our own polls only and sends nothing to WhatsApp.
async function catchUpPolls() {
  try {
    const r = await call('wa_polls'); let polls = 0, fresh = 0;
    for (const id of r.polls || []) {
      let votes = []; try { votes = await client.getPollVotes(id); } catch (e) { if (DEAD.test((e && e.message) || '')) throw e; continue; }
      polls++;
      fresh += await sendVotes(id, votes);
      await sleep(400);
    }
    log(`poll answers read again after the start: ${polls} poll(s), ${fresh} answer(s) the register did not have`);
  } catch (e) { log('reading the poll answers again did not work:', safe((e && e.message) || e)); }
}
client.on('disconnected', async (reason) => {
  // (22q) logged out in the first minutes of a start (23 Dec 2026: after the PC woke up) – the kept copy of the link is tried once
  const k = readJson(KEEP_FILE), again = keepRestoreDue(k, reason, Date.now() - S.startedAt);
  if (again) writeJson(KEEP_FILE, { ...k, restore: true });
  S.state = 'stopped'; S.detail = 'WhatsApp disconnected this device (' + safe(reason) + ')' + (again ? ' right after the start – the kept copy of the link (from ' + k.at + ') is tried once before a new QR' : ''); log(S.detail); await report(); process.exit(5);
});

// the list of groups the team number is in; true when it changed (a group added / left / renamed)
async function refreshGroups() {
  try {
    const chats = await client.getChats(); const was = JSON.stringify(S.groups);
    S.groups = chats.filter((c) => c.isGroup).map((c) => ({ id: c.id._serialized, name: c.name || '' })); S.groupsAt = Date.now(); S.groupsSoon = false;
    const changed = JSON.stringify(S.groups) !== was; if (changed) log('group list changed:', S.groups.length, 'group(s)'); return changed;
  }
  catch (e) { log('could not list groups:', safe(e.message)); if (DEAD.test(e.message || '')) await restart('the group list'); return false; }
}
// the team number was added to a group (or a group changed): read the list again in a few seconds and tell Sarwa Chronic
const groupsSoon = () => { S.groupsSoon = true; };
client.on('group_join', groupsSoon); client.on('group_leave', groupsSoon); client.on('group_update', groupsSoon);
// WhatsApp Web's page died: tell Sarwa Chronic, close Chrome cleanly, exit 6 – the launcher starts a fresh one (same saved link)
let restarting = false;
// 7 Dec 2026: a start that signs in and never gets ready (5 of 8 starts that day – see wa-start.mjs). The library's listener set-up
// is tried again when it stops with an error; a start that still does not finish is reported, counted (wa-start.json) and
// started afresh (exit 7) – with a longer pause each time, so WhatsApp Web is not reloaded every minute.
const STUCK_FILE = join(DATA, 'wa-start.json');
const cairo = (ms) => new Date(ms).toLocaleTimeString('en-GB', { timeZone: 'Africa/Cairo', hour: '2-digit', minute: '2-digit' });
async function stuckStart(why) {
  if (restarting) return; restarting = true;
  const n = readStuck(STUCK_FILE) + 1; writeStuck(STUCK_FILE, n);
  S.state = 'error'; S.detail = `WhatsApp Web did not finish starting (${why}) – restarting the link` + (n > 1 ? ` (${n} starts in a row)` : ''); log(S.detail); await report();
  await Promise.race([client.destroy().catch(() => { }), sleep(15000)]);
  process.exit(7);
}
retryAttach(client, { log, sleep });
async function restart(where) {
  if (restarting) return; restarting = true;
  S.state = 'error'; S.detail = 'WhatsApp Web reloaded (' + where + ') – restarting the link'; log(S.detail); await report();
  await Promise.race([client.destroy().catch(() => { }), sleep(15000)]);
  process.exit(6);
}
// (22q) close the link cleanly and let Start-WaBridge.ps1 start it again (the saved link stays)
async function stopAndStart(detail, code) {
  if (restarting) return; restarting = true;
  S.state = 'error'; S.detail = detail; log(detail); await report();
  await Promise.race([client.destroy().catch(() => { }), sleep(15000)]);
  process.exit(code);
}
// (22q) the PC on battery at 10 % or less: the link is closed cleanly (Chrome is not cut off by a sleep), and it starts again when
// the charger is back or the battery is at 20 % – before the start (started false) nothing is opened until then
async function lowPowerHold(started) {
  if (S.low) return; S.low = true; restarting = true;
  S.state = 'error'; S.detail = `the Chronic PC battery is at ${S.power.pct} % without the charger – WhatsApp was closed safely to keep the link; it starts again when the charger is in`; log(S.detail); await report();
  if (started) await Promise.race([client.destroy().catch(() => { }), sleep(15000)]);
  for (;;) { await sleep(60000); S.power = (await readPower()) || S.power; await report(); if (powerBack(S.power)) break; }
  log('the charger is back (or the battery is at 20 %) – starting WhatsApp again'); if (started) process.exit(8); S.low = false; restarting = false; S.state = 'starting'; S.detail = '';
}

// provider replies: only messages naming a PSP code / approval number (directly or in the message they answer) leave this PC
client.on('message', async (msg) => {
  try {
    if (isMemberChat(msg.from)) { if (!msg.fromMe) await memberIn(msg); return; }   // (22x) a member writing to the team number
    if (String(msg.from || '').endsWith('@g.us') && !S.groups.some((g) => g.id === msg.from)) groupsSoon();   // a group not in the list yet
    await groupIn(msg);
  } catch (e) { log(isMemberChat(msg.from) ? 'a member message was not passed on yet (kept, tried again):' : 'reading a group message failed:', safe(e.message)); }
});
async function groupIn(msg, late = false) {
    const mid = (msg.id && msg.id._serialized) || '', no = () => { if (IN.has('group', mid)) IN.done('group', mid); };
    if (!String(msg.from || '').endsWith('@g.us') || msg.fromMe) return no();
    const text = String(msg.body || ''); if (!CONFIRM.test(text)) return no();
    let quoted = '', unread = false; if (msg.hasQuotedMsg) { try { const q = await msg.getQuotedMessage(); unread = !q; if (q && q.fromMe) quoted = String(q.body || ''); } catch { unread = true; } }
    if (unread && !CODE.test(text)) { IN.add('group', mid, msg.from, 30000); throw new Error('the message it answers could not be read yet'); }   // (23b) the code may be in there: kept and read again (passOnDue), not dropped
    if (!CODE.test(text) && !CODE.test(quoted)) return no();
    IN.add('group', mid, msg.from); if (IN.waits('group', mid)) return;   // (23b) kept until the server has it, in order
    let from = ''; try { const c = await msg.getContact(); from = c.pushname || c.name || ''; } catch { }
    const t0 = Date.now(), r = await call('wa_inbound', { chat_id: msg.from, text: text.slice(0, 1000), quoted: quoted.slice(0, 2000), from, at: new Date((msg.timestamp || Date.now() / 1000) * 1000).toISOString(), ...(late ? { catchup: true } : {}) })
      .then(taken).catch((e) => { IN.fail('group', mid, msg.from, isDown(e, t0)); throw e; });
    IN.done('group', mid);
    if (r.matched) log('provider answer read in a group:', r.status || '', r.matched, 'approval(s)');
}
// a vote on one of OUR polls (the server ignores any other poll): the provider's choice in its group, or the member's rating
client.on('vote_update', async (vote) => {
  try {
    const pm = vote.parentMessage; const pollId = (pm && pm.id && pm.id._serialized) || (vote.parentMsgKey && vote.parentMsgKey._serialized) || '';
    if (!pollId || !(pm && pm.fromMe !== false)) return;
    IN.add('vote', pollId, pollId);   // (23b) kept until the server has it; read again from the poll itself
    const opt = (vote.selectedOptions || [])[0]; let option = (opt && opt.name) || '';
    if (opt && !option && pm && Array.isArray(pm.pollOptions)) option = (pm.pollOptions.find((o) => o.localId === opt.localId) || {}).name || '';
    const inGroup = /@g\.us/.test(pollId); let from = '';
    if (inGroup) { try { const c = await client.getContactById(vote.voter); from = c.pushname || c.name || ''; } catch { } }
    const t0 = Date.now(), owed = J.owed(), r = await call('wa_vote', { poll_id: pollId, option, from, at: new Date(vote.interractedAtTs || Date.now()).toISOString() })
      .then(taken).catch((e) => { IN.fail('vote', pollId, pollId, isDown(e, t0)); throw e; });
    if (early(r, owed)) { IN.fail('vote', pollId, pollId, true); return; }   // asked again once the poll's own report is taken
    IN.done('vote', pollId);
    if (r.matched) log('poll answer recorded:', inGroup ? 'provider ' + (r.status || '') : 'member rating');
  } catch (e) { log('reading a poll vote failed:', safe(e.message)); }
});

// an A4 PDF from the page the server made (Arabic shapes correctly in Chrome): a new tab of the same Chrome, scripts off, closed after
async function htmlToPdf(html) {
  if (!html || html.length > 300000) throw new Error('the offer PDF page is empty or too large');
  const page = await client.pupBrowser.newPage();
  try {
    await page.setJavaScriptEnabled(false);
    await page.setContent(html, { waitUntil: 'networkidle0', timeout: 30000 });
    const buf = Buffer.from(await page.pdf({ format: 'A4', printBackground: true, preferCSSPageSize: true }));
    if (!buf.length || buf.length > 15e6) throw new Error('the offer PDF is empty or too large');
    return buf;
  } finally { await page.close().catch(() => { }); }
}
// (23b) did this job's message go out? Our own messages in the chat with the same text, from the start of the send. { id } = WhatsApp has it ·
// { hit } = there, not taken yet · { none } = surely not there · {} = not known. Never decides "not sent" when the chat could not be read far enough back.
// (30b, 29 Dec 2026) the ticks of our own private messages (1 sent, 2 on the phone, 3 read) → Sarwa Chronic keeps them for the offers and
// reminders only. Ids and ticks, no text. Collected and passed on every 30 s; an id the server does not know yet (its "sent" report is on
// the way) is said again 3 times. Every 30 min and after a start: the offers without "read" are looked up in WhatsApp. Reading only.
const ACK = { m: new Map(), askAt: 0, warned: false, looked: 0 };   // looked: after a start, 1 = the open offers were looked up, still to be told; 2 = told
// the members' messages and the ticks of the time the PC was off are read and passed on: before that no reminder is asked for (10 minutes at most)
const CAUGHT = { at: 0, read: false };
const caughtUp = () => CAUGHT.at > 0 && (Date.now() - CAUGHT.at > 10 * 60000 || (CAUGHT.read && ACK.looked === 2 && !IN.owes()));
function ackNote(id, ack, at = Date.now(), seen = false) {   // seen: read from the message itself, not only heard
  if (!id || !(ack >= 1)) return; const was = ACK.m.get(id); if (was && was.ack >= ack) { if (seen) was.seen = true; return; }
  ACK.m.set(id, { id, ack: Math.min(4, ack), at: new Date(at).toISOString(), n: 0, seen: seen || !!(was && was.seen) }); while (ACK.m.size > 2000) ACK.m.delete(ACK.m.keys().next().value);
}
client.on('message_ack', (m, ack) => { try { if (m && m.fromMe && /@(c\.us|lid)$/.test(String((m.id && m.id.remote && (m.id.remote._serialized || m.id.remote)) || m.to || ''))) ackNote(m.id && m.id._serialized, +ack); } catch { } });
async function ackFlush() {
  if (S.state !== 'ready' || restarting) return; const want = Date.now() >= ACK.askAt; if (!ACK.m.size && !want && ACK.looked !== 1) return;
  const L = [...ACK.m.values()].slice(0, 200), all = ACK.looked === 1 && ACK.m.size <= 200, r = taken(await call('wa_ack', { list: L.map(({ id, ack, at, seen }) => ({ id, ack, at, ...(seen ? { seen: true } : {}) })), want })), un = new Set(r.unknown || []);
  for (const x of L) if (ACK.m.get(x.id) === x) { if (un.has(x.id) && ++x.n < 3) continue; ACK.m.delete(x.id); }
  if (all) ACK.looked = 2;
  if (!want) return; ACK.askAt = Date.now() + 30 * 60000;
  for (const id of r.read || []) { try { const m = await client.getMessageById(id); if (m) ackNote(id, +m.ack, Date.now(), true); } catch (e) { if (DEAD.test((e && e.message) || '')) return; } await sleep(200); }
  ACK.looked = 1;
}
async function ackLoop() { for (;;) { await sleep(ACK.looked === 2 ? 30000 : 10000); try { await ackFlush(); ACK.warned = false; } catch (e) { ACK.askAt = Math.max(ACK.askAt, Date.now() + 5 * 60000); if (!ACK.warned) log('message ticks not passed on yet:', safe((e && e.message) || e)); ACK.warned = true; } } }
client.on('message_create', (m) => { if (m && m.fromMe) S.ownAt = Date.now(); });
const flat = (s) => String(s || '').replace(/\s+/g, ' ').trim();
async function lookSent(chatId, job, since) {
  const want = flat(job.poll && Array.isArray(job.poll.options) && job.poll.options.length >= 2 ? String(job.poll.q).slice(0, 250) : job.text), LIM = 50, from = since - 5000;
  for (let n = 0; ; n++) {
    const all = await Promise.race([(async () => (await client.getChatById(chatId)).fetchMessages({ limit: LIM }))(), sleep(30000).then(() => { throw new Error('the chat could not be read'); })]);
    const own = all.filter((m) => m.fromMe), at = (m) => (+m.timestamp || 0) * 1000, hits = want ? own.filter((m) => flat(m.body) === want && at(m) >= from) : [];
    const ok = hits.find((m) => +m.ack >= 1); if (ok) return { id: (ok.id && ok.id._serialized) || '' };
    if (hits.length && n < 2) { await sleep(3000); continue; }   // in the chat with the clock sign: a moment
    if (hits.length) return { hit: true };
    const seen = all.length < LIM || all.some((m) => at(m) < from);
    return { none: !!want && seen && !own.some((m) => at(m) >= from || (flat(m.body) === want && at(m) >= since - 600000)) };
  }
}
// tell Sarwa Chronic how a job ended, from the journal; not reached = said again later (flushSent), never sent again
async function tell(id) {
  const { s, msg, warn, at } = J.get(id);
  try { taken(await call('wa_result', s === 'sent' ? { id: +id, ok: true, msg_id: msg, ...(at ? { at: new Date(at).toISOString() } : {}), ...(warn ? { warn } : {}) } : { id: +id, ok: false, retry: false, error: MAYBE })); J.reported(id); return true; }
  catch (e) { log('the result of message', id, 'was not taken yet – said again later:', safe(e.message)); if (/Unknown job/.test(e.message)) J.reported(id); else if (!e.down) J.later(id); return e.down ? 'down' : false; }
}
async function flushSent() {   // before new jobs are asked for: the results that are still owed
  for (const id of J.stuck()) { J.maybe(id); log('message', id, 'was being sent when the link stopped – not known if it went; marked for a person'); }
  for (const id of J.due()) if (await tell(id) === 'down') throw new Error('Sarwa Chronic not reachable – ' + J.due().length + ' result(s) wait');
}
async function sendOne(job) {
  const was = J.get(job.id); if (was && was.s !== 'start') { log('message', job.id, 'was handed out again – already', was.s === 'sent' ? 'sent' : 'marked for a person', '– not sent again'); return tell(job.id); }
  let out = 0, where = job.chat_id;   // out: when the message was given to WhatsApp: from here on it is never simply "try again"
  try {
    let chatId = job.chat_id;
    if (chatId.endsWith('@c.us')) { const n = await client.getNumberId(chatId.replace('@c.us', '')); if (!n) return call('wa_result', { id: job.id, ok: false, retry: false, error: 'this number is not on WhatsApp' }); chatId = n._serialized; }
    else { try { await client.getChatById(chatId); } catch (e) { if (DEAD.test((e && e.message) || '')) throw e; return call('wa_result', { id: job.id, ok: false, retry: false, error: 'the team number is not in this group (or the group was removed)' }); } }
    // (23b) a send that was cut off, or no journal yet (first start / damaged file): the chat is looked at first
    if (was || J.fresh()) {
      let f; try { f = await lookSent(chatId, job, was ? was.at : Date.now() - 30 * 60000); } catch (e) { if (DEAD.test((e && e.message) || '')) { if (!was) throw e; return await restart('a send'); } if (!was) throw e; f = {}; }
      if (was && f.id) { J.sent(job.id, f.id, job.media && job.card ? PDF_MAYBE : ''); log('message', job.id, 'had gone out before the link stopped – found in the chat'); return tell(job.id); }
      if (was || f.id != null || f.hit) { J.maybe(job.id); log('message', job.id, 'may have been sent already – marked for a person'); return tell(job.id); }
    }
    const wait = S.lastSend + gap() - Date.now(); if (wait > 0) await sleep(wait);
    // the content: a poll (the provider's choices / the member's rating), the approval PDF with the message as its caption, or text
    let content = job.text, opts = {}, pdf = null, warn = '';
    const card = !job.poll && job.card && CARDS[job.card] && String(job.text || '').length <= CAPTION_MAX ? new MessageMedia('image/png', CARDS[job.card], 'Sarwa-Life.png') : null;
    if (job.media && job.media.url) {   // download first: nothing is sent when the PDF cannot be read
      const r = await fetch(job.media.url, { signal: AbortSignal.timeout(60000) }); if (!r.ok) throw new Error('the approval PDF could not be downloaded (' + r.status + ')');
      const buf = Buffer.from(await r.arrayBuffer()); if (!buf.length || buf.length > 15e6) throw new Error('the approval PDF is empty or too large');
      pdf = new MessageMedia(job.media.mime || 'application/pdf', buf.toString('base64'), String(job.media.name || 'approval.pdf').replace(/[^\w.\- ]+/g, '_'));
    } else if (job.media && job.media.html) {   // the branded delivery-offer PDF (15 Dec 2026): made here first – nothing is sent when it fails
      pdf = new MessageMedia('application/pdf', (await htmlToPdf(String(job.media.html))).toString('base64'), String(job.media.name || 'Sarwa-Life.pdf').replace(/[^\w.\- ]+/g, '_'));
    }
    if (job.poll && Array.isArray(job.poll.options) && job.poll.options.length >= 2) content = new Poll(String(job.poll.q).slice(0, 250), job.poll.options.slice(0, 12).map((o) => String(o).slice(0, 100)), { allowMultipleAnswers: false });
    else if (card) { content = card; opts = { caption: job.text }; }                       // the Sarwa Life card with the message
    else if (pdf) { content = pdf; opts = { caption: job.text, sendMediaAsDocument: true }; pdf = null; }
    try { const chat = await client.getChatById(chatId); await chat.sendStateTyping(); await sleep(1500 + Math.floor(Math.random() * 2500)); }
    catch (e) { const m = (e && e.message) || ''; if (DEAD.test(m) || AWAY.test(m)) throw e; }   // (23b) the page is gone and nothing was given to WhatsApp yet: tried again, not "may have been sent"
    J.start(job.id); out = Date.now(); where = chatId;   // (23b) noted on the disk before and after the send
    const m = await client.sendMessage(chatId, content, opts);
    S.lastSend = Date.now(); const mid = m && m.id ? m.id._serialized : ''; J.sent(job.id, mid, pdf ? PDF_MAYBE : '');
    if (pdf) {   // the message went with the card: the approval PDF follows; a failure here is a warning, never a second message
      try { await sleep(2000 + Math.floor(Math.random() * 2000)); await client.sendMessage(chatId, pdf, { sendMediaAsDocument: true }); }
      catch (e) { warn = 'the message went, the approval PDF did not (' + safe(e.message) + ')'; log('pdf after the card failed', job.id, safe(e.message)); }
      J.sent(job.id, mid, warn);
    }
    await tell(job.id);
    log('sent message', job.id, card ? '(with the Sarwa Life card)' : '');
    if (warn && DEAD.test(warn)) await restart('after a send');
  } catch (e) {
    log('send failed', job.id, safe(e.message));
    if (out) {   // (23b) WhatsApp had it already: only a proof from the chat makes it "sent" or "not sent"
      if (DEAD.test((e && e.message) || '')) return await restart('a send');   // looked up after the restart
      if ((J.get(job.id) || {}).s === 'sent') return tell(job.id);
      const f = await lookSent(where, job, out).catch(() => ({}));
      if (f.id) { J.sent(job.id, f.id, job.media && job.card ? PDF_MAYBE : ''); return tell(job.id); }
      if (!f.none || S.ownAt >= out || /timed? ?out/i.test((e && e.message) || '')) { J.maybe(job.id); return tell(job.id); }
      J.drop(job.id);   // nothing new in the chat and WhatsApp made no message: it did not go
    }
    if (was && !out) { if (DEAD.test((e && e.message) || '')) await restart('a send'); return; }   // an earlier cut-off send: no "try again" – looked up again, or marked for a person
    await call('wa_result', { id: job.id, ok: false, retry: true, error: safe(e.message) }).catch(() => { });
    if (DEAD.test((e && e.message) || '')) await restart('a send');
  }
}

// an admin pasted a provider group's invite link (PSP › Providers & groups): join it with the team number; Sarwa Chronic links it
async function joinOne(j) {
  try {
    const r = await client.acceptInvite(j.code); const gid = typeof r === 'string' ? r : (r && (r._serialized || (r.gid && r.gid._serialized))) || '';
    let name = ''; if (gid) { try { const c = await client.getChatById(gid); name = c.name || ''; } catch { } }
    await call('wa_joined', { code: j.code, ok: !!gid, id: gid, name, error: gid ? '' : 'WhatsApp did not return the group (the group may need an admin to approve the request)' });
    log(gid ? 'joined a provider group by invite link' : 'invite link: no group returned'); await refreshGroups(); await report();
  } catch (e) {
    const m = (e && e.message) || String(e || ''); log('joining a group failed:', safe(m));
    await call('wa_joined', { code: j.code, ok: false, retry: DEAD.test(m), error: DEAD.test(m) ? 'WhatsApp Web reloaded – trying again' : /not-authorized|401|403|404|410|revoked|gone|invalid|expired/i.test(m) ? 'the invite link is invalid or was reset – ask the provider for a new link' : /Cannot read prop|of undefined/i.test(m) ? 'the group needs its admin to approve the team number – ask the provider to approve it or add the number' : safe(m) }).catch(() => { });
    if (DEAD.test(m)) await restart('joining a group');
  }
}

async function loop() {
  for (;;) {
    try {
      await flushSent();
      if (S.state === 'ready' && !S.sending) {
        const age = Date.now() - S.groupsAt;
        if (age > GROUPS_MS || (S.groupsSoon && age > GROUPS_SOON_MS)) { if (await refreshGroups()) await report(); }
        const r = await call('wa_next', caughtUp() ? {} : { caught: false }); S.on = !r.off;
        if (r.refreshGroups) { await refreshGroups(); await report(); }   // someone pressed ↻ Refresh in PSP › Providers & groups
        for (const j of r.joins || []) await joinOne(j);
        for (const job of r.jobs || []) { S.sending = true; try { await sendOne(job); } finally { S.sending = false; } }
      }
    } catch (e) { log('queue:', safe(e.message)); }
    await sleep(POLL_MS);
  }
}
// every minute: is WhatsApp Web's page still alive? (a dead page answers with an error, or not at all 3 times in a row)
S.probeFails = 0;
setInterval(async () => {
  if (S.low) return;
  S.power = (await readPower()) || S.power;
  if (powerLow(S.power)) return lowPowerHold(true);
  if (PAIRING && S.state !== 'ready' && !pairActive(readJson(PAIR_FILE))) { dropFile(PAIR_FILE); return stopAndStart('the link code was not used in 10 minutes – back to the QR', 9); }
  if (S.state === 'ready' && !S.sending && keepDue(readJson(KEEP_FILE), S.readyAt)) {   // (22q) the kept copy of a working link
    try { const o = keepCopy(SESSION, KEPT); writeJson(KEEP_FILE, { at: new Date().toISOString(), files: o.files, mb: Math.round(o.bytes / 1048576), skipped: o.skipped }); log(`kept a copy of the working link (${o.files} file(s), ${Math.round(o.bytes / 1048576)} MB)`); }
    catch (e) { log('could not keep a copy of the link:', safe(e.message)); }
  }
  if (S.state === 'ready' && !S.sending) {
    try { await Promise.race([client.getState(), sleep(30000).then(() => { throw new Error('no answer from WhatsApp Web'); })]); S.probeFails = 0; }
    catch (e) { const msg = (e && e.message) || ''; S.probeFails++; log('check:', safe(msg)); if (DEAD.test(msg) || S.probeFails >= 3) return restart('the minute check'); }
  }
  report();
}, BEAT_MS);

const failedStarts = readStuck(STUCK_FILE), pauseS = backoffSeconds(failedStarts);
if (pauseS) {
  S.state = 'error'; S.detail = `WhatsApp Web did not finish starting ${failedStarts} times in a row – next try at ${cairo(Date.now() + pauseS * 1000)} (Cairo time)`; log(S.detail); await report();
  await sleep(pauseS * 1000); S.state = 'starting'; S.detail = '';
}
S.power = await readPower();
if (powerLow(S.power)) await lowPowerHold(false);
watchStart(client, { onStuck: stuckStart });
log('starting WhatsApp (team number) with Chrome', HEADLESS ? '(hidden)' : '(window)', PAIRING ? '– code mode (asked by an admin)' : '');
await report();
client.initialize().catch(async (e) => { S.state = 'error'; S.detail = 'could not start WhatsApp Web: ' + safe(e.message); log(S.detail); await report(); process.exit(5); });
loop(); passOnLoop(); ackLoop();
