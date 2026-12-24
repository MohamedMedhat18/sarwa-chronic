// Sarwa Chronic – keeping the team WhatsApp link alive on the Chronic PC (22q, 23 Dec 2026).
// Seen on 23 Dec 2026: the laptop ran on battery at night, Windows put it to sleep at 02:59 ("Critical Battery Trigger Met").
// On waking at 06:08 WhatsApp Web's page was dead, the link was restarted, WhatsApp answered LOGOUT six seconds into the start
// and the library (whatsapp-web.js LocalAuth) DELETED the saved link – from then on only a new QR scanned with the team phone
// helped, and nobody was at the PC. So:
//   1. power    – the PC's charger / battery is read every minute and reported (Sarwa Chronic warns everyone to plug it in);
//                 at 10 % or less on battery the link is closed cleanly and started again when the charger is back (or 20 %);
//   2. kept copy – while the link is ready, a copy of the saved link is kept (5 min after it is ready, then every 6 h), without
//                 Chrome's caches. A LOGOUT in the first 5 minutes of a start (after a restart, not by the phone while running)
//                 brings that copy back ONCE before a new QR is asked; a second LOGOUT asks for the QR as before;
//   3. link code – an admin may ask for an 8-character code instead of a QR (typed on the team phone: Linked devices › Link a
//                 device › Link with phone number instead); the link then starts in code mode for 10 minutes.
// Nothing here sends, reads or stores a message; the copy stays on this PC next to the link itself.
import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync, statSync, copyFileSync, rmSync, renameSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';

export const POWER = { lowPct: 10, backPct: 20 };
export const KEEP = { firstMs: 5 * 60000, everyMs: 6 * 3600000, startMs: 5 * 60000 };
export const PAIR = { forMs: 10 * 60000 };

// the answer of the PowerShell line below: "AC=1;PCT=70" → { ac: true, pct: 70 }; a PC without a battery → pct null
export const POWER_PS = "Add-Type -AssemblyName System.Windows.Forms; $p=[System.Windows.Forms.SystemInformation]::PowerStatus; 'AC=' + [int]($p.PowerLineStatus -ne 'Offline') + ';PCT=' + [int]($p.BatteryLifePercent*100)";
export function parsePower(txt) {
  const m = /AC=([01]);PCT=(-?\d+)/.exec(String(txt || '')); if (!m) return null;
  const pct = +m[2]; return { ac: m[1] === '1', pct: pct >= 0 && pct <= 100 ? pct : null };
}
export const powerLow = (p) => !!p && !p.ac && p.pct != null && p.pct <= POWER.lowPct;
export const powerBack = (p) => !p || p.ac || (p.pct != null && p.pct >= POWER.backPct);

// Chrome's caches and lock files are not part of the link – left out of the copy (and a file Chrome holds is skipped)
export const KEEP_SKIP = /^(Cache|Code Cache|GPUCache|GrShaderCache|GraphiteDawnCache|ShaderCache|DawnCache|DawnGraphiteCache|DawnWebGPUCache|CacheStorage|ScriptCache|Crashpad|component_crx_cache|extensions_crx_cache|Safe Browsing|optimization_guide_.*|BrowserMetrics.*|LOCK|lockfile|Singleton.*)$/i;
export function copyDir(src, dst, o = { files: 0, skipped: 0, bytes: 0 }) {
  mkdirSync(dst, { recursive: true });
  for (const n of readdirSync(src)) {
    if (KEEP_SKIP.test(n)) continue;
    const a = join(src, n), b = join(dst, n); let s; try { s = statSync(a); } catch { o.skipped++; continue; }
    if (s.isDirectory()) copyDir(a, b, o);
    else { try { copyFileSync(a, b); o.files++; o.bytes += s.size; } catch { o.skipped++; } }
  }
  return o;
}
// a new copy is made beside the old one and only then takes its place – a copy that fails half way never replaces a good one
export function keepCopy(session, kept) {
  const tmp = kept + '.new'; rmSync(tmp, { recursive: true, force: true });
  const o = copyDir(session, tmp);
  if (!o.files) { rmSync(tmp, { recursive: true, force: true }); throw new Error('nothing to copy'); }
  rmSync(kept, { recursive: true, force: true }); renameSync(tmp, kept); return o;
}
export function restoreCopy(kept, session) {
  if (!existsSync(kept)) return null;
  rmSync(session, { recursive: true, force: true }); return copyDir(kept, session);
}

export function readJson(file) { try { return JSON.parse(readFileSync(file, 'utf8')) || {}; } catch { return {}; } }
export function writeJson(file, o) { try { writeFileSync(file, JSON.stringify(o)); return true; } catch { return false; } }
export function dropFile(file) { try { unlinkSync(file); } catch { } }

// a kept copy is due 5 minutes after "ready", then every 6 hours
export const keepDue = (k, readyAt, now = Date.now()) => !!readyAt && now - readyAt >= KEEP.firstMs && (!k.at || now - Date.parse(k.at) >= KEEP.everyMs || Date.parse(k.at) < readyAt);
// WhatsApp said LOGOUT in the first minutes of a start, a copy exists and it was not tried yet → bring it back once
export const keepRestoreDue = (k, reason, upMs) => String(reason) === 'LOGOUT' && upMs < KEEP.startMs && !!k.at && k.tried !== k.at;

// the link code asked by an admin: "20" + 10 digits, valid for 10 minutes
export const pairNumber = (s) => (/^20(1[0125]\d{8})$/.test(String(s || '')) ? String(s) : '');
export const pairActive = (p, now = Date.now()) => !!pairNumber(p && p.phone) && +p.until > now;

// (22x, 24 Dec 2026) a member writing to the team number: which chats count, which files are fetched, which unread messages
// are read again after a start – pure; tested
export const WI = { mediaMax: 5 * 1024 * 1024, catchDays: 3, catchPerChat: 20 };
export const isMemberChat = (from) => /@(c\.us|lid)$/.test(String(from || '')) && !/^(status|0)@/.test(String(from || ''));
export const wiFetch = (type) => ['image', 'document', 'ptt', 'audio'].includes(String(type || ''));
export const wiPhone = (num, from) => { const d = String(num || (/^(\d+)@c\.us$/.exec(String(from || '')) || [])[1] || '').replace(/\D/g, ''); return /^201[0125]\d{8}$/.test(d) ? '0' + d.slice(2) : ''; };
export const wiCatch = (m, now = Date.now()) => !!m && !m.fromMe && (now - (+m.timestamp || 0) * 1000) < WI.catchDays * 864e5;
