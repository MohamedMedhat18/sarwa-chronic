// (22e, 21 Dec 2026) the approval PDF of a withdrawal that came out without it, attached by itself.
// GlobeMed's firewall refuses the PDF page to this PC's automatic browser. That is GlobeMed's decision and nothing here goes around it:
// a person presses Print in i-CARE's Snapshot in their own Chrome and downloads the PDF. This part only finds that file in this PC's
// Downloads folder, checks it, and sends it to its case.
//   - only names that are an approval number (900000001.pdf, 900000001 (1).pdf) or the report's own name (rwservlet.pdf), last 3 days
//   - sent only when the PDF is an EOB that carries BOTH the approval number and the card of a case that waits for it; anything else stays here
//   - the file in Downloads is never changed, moved or deleted; the log names the case only
import { readdirSync, statSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pdfItems, pdfLines } from './icare-parse.mjs';

const MAX = 6 * 1024 * 1024, DAYS3 = 3 * 86400000, ASK_MS = 5 * 60000;
export const eobName = (f) => /^(\d{9}(?!\d)|rwservlet)[^/\\]*\.pdf$/i.test(f);
// the numbers of an EOB (null = not an EOB); kept in memory only
export function eobNumbers(buf) {
  const t = pdfLines(pdfItems(buf)).join('\n');
  return /Explanation of Benefits/i.test(t) ? new Set(t.match(/\d+/g) || []) : null;
}
export const eobFor = (nums, waits) => (nums ? waits.find((w) => String(w.ssnbr).split(' ').some((n) => n && nums.has(n)) && nums.has(String(w.card))) || null : null);
export const eobNo = (nums, w) => String(w.ssnbr).split(' ').find((n) => n && nums.has(n)) || '';

export function pdfWatch({ call, dir, log = () => { }, now = Date.now }) {
  const seen = new Map();   // file + size + time → its numbers, or null (not an EOB / already used)
  let askedAt = 0, busy = false;
  return async function tick() {
    if (busy) return 0; busy = true; let sent = 0;
    try {
      let names = []; try { names = readdirSync(dir).filter(eobName); } catch { return 0; }
      const live = new Set(); let fresh = false;
      for (const f of names) {
        let s; try { s = statSync(join(dir, f)); } catch { continue; }
        if (!s.isFile() || s.size < 100 || s.size > MAX || now() - s.mtimeMs > DAYS3) continue;
        const k = f + '|' + s.size + '|' + s.mtimeMs; live.add(k); if (seen.has(k)) continue;
        try { seen.set(k, eobNumbers(readFileSync(join(dir, f)))); fresh = true; }
        catch { if (now() - s.mtimeMs > 120000) seen.set(k, null); }   // still being written: looked at again; unreadable: left alone
      }
      for (const k of [...seen.keys()]) if (!live.has(k)) seen.delete(k);
      const have = [...seen].filter(([, n]) => n); if (!have.length || (!fresh && now() - askedAt < ASK_MS)) return 0;
      let waits = (await call('icare_pdf_wait')).waits || []; askedAt = now();
      for (const [k, nums] of have) {
        const w = eobFor(nums, waits); if (!w) continue;
        try {   // one refused file never holds back the next one
        const buf = readFileSync(join(dir, k.split('|')[0]));
        const r = await call('icare_pdf_attach', { pull: w.pull, ssnbr: eobNo(nums, w), card: String(w.card), pdf: buf.toString('base64') });
        seen.set(k, null); waits = waits.filter((x) => x.pull !== w.pull); sent++; log('approval PDF attached to case', w.case, r.group ? '– group: ' + r.group : '');
        } catch (e) { log('approval PDF of case', w.case, 'not attached:', String(e.message || e).replace(/\d{6,}/g, '#').slice(0, 200)); }
      }
    } catch (e) { log('approval PDF:', String(e.message || e).replace(/\d{6,}/g, '#').slice(0, 200)); }
    finally { busy = false; }
    return sent;
  };
}
