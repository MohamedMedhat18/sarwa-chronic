// Sarwa Chronic – start guard of the WhatsApp linked device (7 Dec 2026).
// Seen on 7 Dec 2026: 5 of 8 starts signed in ("linked") and then never became ready – for hours, with nothing in the log.
// WhatsApp Web itself was connected and synced; the library (whatsapp-web.js) had stopped halfway through its own listener
// set-up (attachEventListeners: 5 or 13 of its 17 page hooks in place) on an error it keeps to itself, and it never tries again.
// Running that set-up once more finished it in 0.1 s. So:
//   1. retryAttach – the listener set-up is run again when it stops with an error (it skips what is already in place), and the
//      error is written to the log;
//   2. watchStart  – a start that shows no QR and no sign-in, or signs in and is not ready in time, is reported and restarted;
//   3. the pause before the next start grows when starts keep failing (wa-start.json next to the session), so WhatsApp Web is
//      not reloaded every minute all night.
// Nothing here sends, reads or stores a message.
import { readFileSync, writeFileSync } from 'node:fs';

export const START = {
  attachGapsMs: [2000, 5000, 10000, 20000],   // pauses before tries 2…5 of the listener set-up
  firstMs: 150000,                            // start → a QR or a sign-in
  readyMs: 90000,                             // sign-in → ready
  backoffS: [0, 0, 120, 300, 900],            // extra pause before a start after 0, 1, 2, 3, 4+ failed starts in a row
  staleMs: 6 * 3600000,                       // an older count of failed starts is forgotten
};
const text = (e) => String((e && e.message) || e || '').replace(/\d{6,}/g, '#').replace(/\s+/g, ' ').slice(0, 300);

// 1. the library's listener set-up, run again when it stops with an error. Not run again when its last step had started (that step
//    hooks WhatsApp Web's own lists – a second run would hook them twice and every reply would arrive twice), nor when the
//    browser says a hook "already exists" (it is half in place – only a fresh page helps). Then the error goes on to the library,
//    no "ready" comes, and watchStart restarts the link.
export function retryAttach(client, o = {}) {
  const log = o.log || (() => { }), sleep = o.sleep || ((ms) => new Promise((r) => setTimeout(r, ms))), gaps = o.gapsMs || START.attachGapsMs;
  const attach = client.attachEventListeners.bind(client);
  client.attachEventListeners = async (...args) => {
    for (let n = 1; ; n++) {
      const page = client.pupPage, own = !!page && Object.prototype.hasOwnProperty.call(page, 'evaluate'), ev = page && page.evaluate;
      let last = false;
      // the last step is the only page call of the set-up without an argument (each hook check passes the hook's name)
      if (ev) page.evaluate = function (fn, ...rest) { if (!rest.length) last = true; return ev.call(this, fn, ...rest); };
      try { const r = await attach(...args); if (n > 1) log(`listener set-up finished on try ${n}`); return r; }
      catch (e) {
        const m = text(e), again = !last && n <= gaps.length && !/already exists/i.test(m);
        log(`listener set-up stopped (try ${n}${again ? '' : ', not tried again'}): ${m}`);
        if (!again) throw e;
        await sleep(gaps[n - 1]);
      }
      finally { if (ev) { if (own) page.evaluate = ev; else delete page.evaluate; } }
    }
  };
  return client;
}

// 2. a start that does not get anywhere. A QR on the screen waits for a person and has no limit.
export function watchStart(client, o = {}) {
  const firstMs = o.firstMs || START.firstMs, readyMs = o.readyMs || START.readyMs, set = o.setTimer || setTimeout, clear = o.clearTimer || clearTimeout;
  let t = null, over = false;
  const arm = (ms, why) => { if (t) clear(t); t = null; if (!over && ms) t = set(() => { t = null; if (!over) { over = true; o.onStuck(why); } }, ms); };
  arm(firstMs, 'no QR and no sign-in');
  client.on('qr', () => arm(0));
  client.on('code', () => arm(0));   // (22q) a link code waits for a person too
  client.on('authenticated', () => arm(readyMs, 'signed in, but not ready'));
  client.on('ready', () => { over = true; arm(0); });
  return { stop: () => { over = true; arm(0); } };
}

// 3. how many starts in a row did not finish, and how long to wait before the next one
export function readStuck(file, now = Date.now()) {
  try { const j = JSON.parse(readFileSync(file, 'utf8')); const n = Math.floor(+j.stuck) || 0; return n > 0 && now - Date.parse(j.at) < START.staleMs ? Math.min(n, 99) : 0; }
  catch { return 0; }
}
export function writeStuck(file, n, now = Date.now()) {
  try { writeFileSync(file, JSON.stringify({ stuck: Math.max(0, Math.floor(n) || 0), at: new Date(now).toISOString() })); return true; } catch { return false; }
}
// 4. after a start: the votes on one of our polls, oldest first, each with the option chosen – at most the last 5 (a vote that was
//    taken back has no option and is left out). The server decides which of them the register does not have yet.
export function votesToSend(votes) {
  return (Array.isArray(votes) ? votes : []).map((v) => ({ voter: v && v.voter, option: String(((((v && v.selectedOptions) || [])[0]) || {}).name || '').trim(), ts: +(v && v.interractedAtTs) || 0 }))
    .filter((v) => v.option && v.ts > 0).sort((a, b) => a.ts - b.ts).slice(-5).map((v) => ({ voter: v.voter, option: v.option, at: new Date(v.ts).toISOString() }));
}
export const backoffSeconds =(n) => START.backoffS[Math.max(0, Math.min(Math.floor(+n) || 0, START.backoffS.length - 1))];
