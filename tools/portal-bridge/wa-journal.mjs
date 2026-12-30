// Sarwa Chronic – the WhatsApp sender's two small notebooks on the Chronic PC (23b, 26 Dec 2026).
// Why: (1) WhatsApp took a message, the internet dropped for 20 s, "sent" could not be reported, the job was reported as failed and the
// same message went out again; (2) a member's message was only written to the log when Sarwa Chronic could not be reached.
//   1. wa-sent.json – one line per job: job id, time, state, WhatsApp's id of the sent message. Written BEFORE a send ("start") and
//      right after it ("sent"). A job that is "sent" is only reported again, never sent again; a job left at "start" (a crash in the
//      middle) is not sent again either: the chat is looked at, and without proof a person is told ("maybe").
//   2. wa-in.json   – incoming messages / poll answers Sarwa Chronic has not confirmed yet: only their ids, in order. The message
//      itself is read again from WhatsApp. Also the files Sarwa Chronic could not save ('file').
// Never a message text. WhatsApp's ids contain the phone number, so they are encrypted (AES-256-GCM, key from the bridge token, which
// is itself kept encrypted by Windows). Written to a temporary file first and then renamed; a damaged file is put aside (.bad) and a
// new one begins; lines older than 7 days are dropped, with a line in the log. Nothing here sends or reads a message.
import { readFileSync, writeFileSync, existsSync, renameSync, openSync, fsyncSync, closeSync } from 'node:fs';
import { createHash, createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

export const WJ = { keepMs: 7 * 864e5, max: 5000, freshMs: 30 * 60000, waitMs: 15 * 60000, liveMs: 5 * 60000, tries: 5 };
// starts with "no answer from the PC" on purpose: the database (dlv_watch) sends a failed message once more by itself, except one with these words
export const MAYBE = 'no answer from the PC – the message may have been sent: check the chat before you send it again';
export const PDF_MAYBE = 'the message went, the approval PDF may not have gone – check the chat';

export function sealer(token) {
  const key = createHash('sha256').update('wa-journal:' + String(token || '')).digest();
  return {
    seal(s) { if (!s) return ''; const iv = randomBytes(12), c = createCipheriv('aes-256-gcm', key, iv), b = Buffer.concat([c.update(String(s), 'utf8'), c.final()]); return Buffer.concat([iv, c.getAuthTag(), b]).toString('base64'); },
    open(s) { try { const b = Buffer.from(String(s || ''), 'base64'), d = createDecipheriv('aes-256-gcm', key, b.subarray(0, 12)); d.setAuthTag(b.subarray(12, 28)); return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8'); } catch { return ''; } },   // another token: unreadable
  };
}
const nap = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
// on the disk before it returns (a battery that runs out must not lose it); the antivirus may hold the file for a moment → 5 tries
export function writeSafe(file, o) {
  for (let n = 0; ; n++) {
    try { writeFileSync(file + '.tmp', JSON.stringify(o)); const fd = openSync(file + '.tmp', 'r+'); try { fsyncSync(fd); } finally { closeSync(fd); } renameSync(file + '.tmp', file); return; }
    catch (e) { if (n >= 4) throw e; nap(60); }
  }
}
function readSafe(file, good, log) {
  if (!existsSync(file)) return null;
  try { const o = JSON.parse(readFileSync(file, 'utf8')); if (good(o)) return o; throw new Error('not the expected content'); }
  catch (e) { log(`${file.replace(/^.*[\\/]/, '')} was damaged (${String(e.message || e).slice(0, 80)}) – put aside, a new one begins`); try { renameSync(file, file + '.bad'); } catch { } return null; }
}
const isObj = (o) => !!o && typeof o === 'object' && !Array.isArray(o);

// 1. the jobs: { since, jobs: { <job id>: { s: 'start' | 'sent' | 'maybe', at, m: WhatsApp's id (encrypted), w: warning, r: 1 = reported, n, nx } } }
export function openJobs(file, o = {}) {
  const log = o.log || (() => { }), now = o.now || Date.now, box = sealer(o.token);
  const d = readSafe(file, (x) => isObj(x) && isObj(x.jobs) && Object.values(x.jobs).every(isObj) && +x.since > 0, log) || { since: now(), jobs: {} };
  const J = d.jobs;
  const write = () => {
    const old = Object.keys(J).filter((k) => !(now() - J[k].at < WJ.keepMs)), over = Object.keys(J).filter((k) => !old.includes(k) && J[k].r).sort((a, b) => J[a].at - J[b].at).slice(0, Math.max(0, Object.keys(J).length - old.length - WJ.max));
    const lost = old.filter((k) => !J[k].r).length; for (const k of [...old, ...over]) delete J[k];
    if (lost) log(`${lost} send report(s) older than 7 days were never taken by Sarwa Chronic – dropped`);
    writeSafe(file, d);
  };
  const soft = () => { try { write(); } catch (e) { log('wa-sent.json could not be written:', String(e.message || e).slice(0, 120)); } };   // still kept in memory; the disk says "start" = never sent again
  return {
    get: (id) => { const e = J[id]; return e ? { s: e.s, at: e.at, warn: e.w || '', msg: box.open(e.m), reported: !!e.r } : null; },
    // no notebook existed until a moment ago (first start, damaged file): a job may have been sent without a line here
    fresh: () => now() - d.since < WJ.freshMs,
    start(id) { J[id] = { s: 'start', at: now() }; try { write(); } catch (e) { delete J[id]; throw new Error('the send journal could not be written (' + String(e.message || e).slice(0, 80) + ') – nothing was sent'); } },
    sent(id, msg, warn = '') { J[id] = { s: 'sent', at: (J[id] && J[id].at) || now(), m: box.seal(msg), ...(warn ? { w: String(warn).slice(0, 250) } : {}) }; soft(); },
    maybe(id) { J[id] = { s: 'maybe', at: (J[id] && J[id].at) || now() }; soft(); },
    drop(id) { delete J[id]; soft(); },
    reported(id) { if (J[id]) { J[id].r = 1; delete J[id].nx; soft(); } },
    later(id) { const e = J[id]; if (e) { e.n = (e.n || 0) + 1; e.nx = now() + Math.min(10 * 60000, 30000 * 2 ** Math.min(e.n, 6)); } },   // refused by the server: tried again later, the other reports go on
    stuck: () => Object.keys(J).filter((k) => J[k].s === 'start' && now() - J[k].at > WJ.waitMs),
    owed: () => Object.values(J).some((e) => !e.r),   // a job Sarwa Chronic does not know the end of yet (being sent, or its report still waits)
    due: () => Object.keys(J).filter((k) => J[k].s !== 'start' && !J[k].r && !(J[k].nx > now())),
    size: () => Object.keys(J).length,
  };
}

// 2. what came in: { list: [ { k: 'msg' | 'group' | 'vote' | 'file', x: { id, chat } (encrypted), at, n: failures, b: failures because of its file } ] } in the order it came
export function openInbox(file, o = {}) {
  const log = o.log || (() => { }), now = o.now || Date.now, box = sealer(o.token); let list = [], bad = 0;
  for (const e of (readSafe(file, (x) => isObj(x) && Array.isArray(x.list) && x.list.every(isObj), log) || { list: [] }).list) {
    let x = null; try { x = JSON.parse(box.open(e.x)); } catch { }
    if (x && x.id) list.push({ k: String(e.k), id: String(x.id), chat: String(x.chat || ''), at: +e.at || now(), n: +e.n || 0, b: +e.b || 0, nx: 0 }); else bad++;
  }
  if (bad) log(`${bad} waiting incoming message(s) could not be read from wa-in.json (the bridge token changed?) – dropped`);
  const save = () => {
    const keep = list.filter((e) => now() - e.at < WJ.keepMs).slice(-WJ.max); if (keep.length < list.length) log(`${list.length - keep.length} incoming message(s) could not be delivered in 7 days – dropped; look at the chats on the team phone`);
    list = keep;
    try { writeSafe(file, { list: list.map((e) => ({ k: e.k, x: box.seal(JSON.stringify({ id: e.id, chat: e.chat })), at: e.at, n: e.n, ...(e.b ? { b: e.b } : {}) })) }); } catch (e) { log('wa-in.json could not be written:', String(e.message || e).slice(0, 120)); }
  };
  const find = (k, id) => list.find((e) => e.k === k && e.id === id);
  const holds = (e) => e.n < WJ.tries;   // one that keeps failing while the server answers no longer holds up the rest of its chat
  return {
    has: (k, id) => !!find(k, id), size: () => list.length,
    heavy: (k, id) => (find(k, id) || {}).b || 0,   // how often only its file was the problem
    add(k, id, chat, live = WJ.liveMs) { if (!id || find(k, id)) return; list.push({ k, id, chat: String(chat || ''), at: now(), n: 0, nx: now() + live }); save(); },   // live: the first try is running now
    waits(k, id) { const i = list.findIndex((e) => e.k === k && e.id === id); if (i < 0) return false; const w = list.slice(0, i).some((e) => e.chat === list[i].chat && holds(e)); if (w) list[i].nx = 0; return w; },   // an older one of the same chat goes first
    done(k, id) { const i = list.findIndex((e) => e.k === k && e.id === id); if (i >= 0) { list.splice(i, 1); save(); } for (const e of list) if (e.down) { e.down = 0; e.nx = 0; } },   // the server answers again: the others now
    fail(k, id, chat, down, big) { if (!id) return; let e = find(k, id); if (!e) { e = { k, id, chat: String(chat || ''), at: now(), n: 0, t: 0 }; list.push(e); } if (!down) e.n++; if (big) e.b = (e.b || 0) + 1; e.down = down ? 1 : 0; e.t = (e.t || 0) + 1; e.nx = now() + Math.min((down ? 5 : 60) * 60000, 15000 * 2 ** Math.min(e.t - 1, 8)); save(); },
    due() { const seen = new Set(), out = []; for (const e of list) { if (seen.has(e.chat)) continue; if (holds(e)) seen.add(e.chat); if (!(e.nx > now())) out.push({ k: e.k, id: e.id, chat: e.chat, at: e.at, n: e.n }); } return out; },   // the oldest of each chat
    owes: () => list.some((e) => e.k === 'msg' && holds(e)),   // a member's message is still to be passed on, now or at its next try
    prune() { if (list.some((e) => !(now() - e.at < WJ.keepMs))) save(); },
  };
}
