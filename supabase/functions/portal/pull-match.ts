// (22a, 21 Dec 2026) Which rows of the i-CARE medicines screen did the member agree to? Pure, no imports – the ONE copy: the server decides
// with it, the tests run it. The PC only does what comes back.
//   agreed  the row is one of the agreed items: the SAME i-CARE code on both sides (26 Dec 2026: never by a name that looks like it) → its quantity
//   other   not agreed → 0, and the database refuses anything above 0
//   check   not sure (another code or no code, one code with two names, two rows alike, an agreed item nobody can place) → 0 until a person looks; never automatic
// Names are read only to WARN a person ("this looks like …"); a name alone never gives a quantity and never counts as "approved already".
const WORD: Record<string, string> = { TABS: 'TAB', TABLET: 'TAB', TABLETS: 'TAB', CAPS: 'CAP', CAPSULE: 'CAP', CAPSULES: 'CAP', AMPS: 'AMP', AMPOULE: 'AMP', AMPOULES: 'AMP', VIALS: 'VIAL', SACHETS: 'SACHET', STRIPS: 'STRIP', BOXES: 'BOX', BOTTLES: 'BOTTLE', PENS: 'PEN', MGM: 'MG', MGS: 'MG', PCS: 'PIECE', PIECES: 'PIECE' };
export function medTokens(name: unknown) {
  const s = String(name ?? '').toUpperCase().replace(/(\d),(?=\d{3}\b)/g, '$1').replace(/I\.\s?U\.?/g, 'IU').replace(/(\d)\.(\d)/g, '$1_$2')
    .replace(/[^A-Z0-9_\u0600-\u06FF]+/g, ' ').replace(/(\d)([A-Z])/g, '$1 $2').replace(/([A-Z])(\d)/g, '$1 $2').trim();
  const t = s ? s.split(/\s+/).map((x) => WORD[x] || x) : [];
  return { nums: t.filter((x) => /^\d/.test(x)).map((x) => String(+x.replace('_', '.'))).sort(), words: t.filter((x) => !/^\d/.test(x)), brand: t.find((x) => /^[A-Z\u0600-\u06FF]{3,}/.test(x)) || '' };
}
const unitOf = (u: unknown) => { const x = String(u ?? '').toUpperCase().replace(/[^A-Z]/g, ''); return WORD[x] || x; };
// 3 = the same medicine (the same code) · 2 = the same code but the names say another strength / pack / product · 1 = only the name is alike · 0 = different
const codeOf = (c: unknown) => String(c ?? '').trim().toUpperCase();
export function medSame(aName: unknown, aCode: unknown, bName: unknown, bCode: unknown): number {
  const ca = codeOf(aCode), cb = codeOf(bCode), a = medTokens(aName), b = medTokens(bName);
  if (ca && ca === cb) return (a.brand && b.brand && a.brand !== b.brand) || (a.nums.length && b.nums.length && a.nums.join() !== b.nums.join()) ? 2 : 3;
  return a.brand && a.brand === b.brand ? 1 : 0;
}
type Item = { n: number; medicine?: string; med_code?: string | null; qty?: unknown; qty_type?: string | null; taken?: string };   // taken (in others): an agreed item that is not in this withdrawal, and why
// parts: what pullHave said about an earlier approval ({ n, part, alike }) – it is always told to the person, on the row of its item or, without one, on every row to check; with no row to check the agreed rows become one (a person reads it before any ✓)
export function pullMatch(items: Item[], others: Item[], rows: any[], parts: any[] = []) {
  const R = rows.map((r) => {
    const best = (L: Item[]) => { const s = L.map((i) => ({ i, s: medSame(i.medicine, i.med_code, r.name, r.code) })), at = (k: number) => s.filter((x) => x.s === k).map((x) => x.i); return { same: at(3), clash: at(2), alike: at(1) }; };
    return { r, a: best(items), o: best(others) };
  });
  const once = (side: 'a' | 'o') => { const used = new Map<number, number>(); for (const x of R) if (x[side].same.length === 1) used.set(x[side].same[0].n, (used.get(x[side].same[0].n) || 0) + 1); return new Set([...used].filter(([, k]) => k === 1).map(([n]) => n)); };
  const placed = once('a'), placedO = once('o');
  const loose = items.some((i) => !placed.has(i.n));   // an agreed item without its own row
  const said = (i: Item) => '“' + String(i.medicine || '').slice(0, 60) + '” (' + (codeOf(i.med_code) || 'no code') + ')';
  // (28 Dec 2026) a row that no code places: a person says which agreed item it is, or none. can = the agreed items without their own row; nothing is
  // filled in from the name (LIMITLESS ALLZYME was kept as the agreed LIMITLESS OMEGA 3, only because the first word is the same)
  const can = items.filter((i) => !placed.has(i.n)).map((i) => i.n);
  const out = R.map(({ r, a, o }) => {
    const base = { name: r.name, code: r.code || '', signa: r.signa || '', presc: +r.presc || 0, unit: r.unit || '', claimed: +r.claimed || 0, qty: +r.qty || 0, max: +r.max || 0 };
    const as = (m: string, n: number | null, want: number, why = '') => ({ ...base, m, n, want, why });
    const mine = [...a.same, ...a.clash], refused = o.same.length + o.clash.length > 0;   // the same code
    if (refused && !mine.length) return as('other', null, 0, [...o.same, ...o.clash].map((i) => i.taken || '').find(Boolean) || 'the member did not agree to it');
    if (refused || mine.length > 1) return { ...as('check', null, 0, 'more than one medicine of the case fits'), can: [...new Set([...can, ...mine.map((i) => i.n)])] };
    if (a.clash.length) return as('check', a.clash[0].n, 0, 'the same code, but another strength / pack in the name than the agreed ' + said(a.clash[0]));
    if (a.same.length) {
      const i = a.same[0];
      if (!placed.has(i.n)) return as('check', i.n, 0, 'two rows for the same medicine');
      // the quantity (26 Dec 2026): typed only when i-CARE's screen has the same number of the same unit as was agreed. Nothing is converted
      // (3 strips are not 3 boxes) and i-CARE's own prefilled number is never taken over: any difference is said, and a person decides.
      const q = Number(i.qty), u = unitOf(i.qty_type), whole = Number.isInteger(q) && q > 0;
      if (whole && u && u === unitOf(r.unit) && q === base.presc && (!base.max || q <= base.max)) return as('agreed', i.n, q);
      return as('check', i.n, 0, 'the quantity is not the same: agreed ' + (whole ? q : 'no number') + ' ' + (String(i.qty_type || '').trim() || '(no unit)') + ', i-CARE says ' + (base.presc || 'no number') + ' ' + (String(r.unit || '').trim() || '(no unit)') + (base.max && base.max !== base.presc ? ', at most ' + base.max : ''));
    }
    // no code of the case: the name only tells the person what to look at
    const near = a.alike.filter((i) => !placed.has(i.n)), no = o.alike.filter((i) => !i.taken && !placedO.has(i.n)), was = o.alike.filter((i) => i.taken && !placedO.has(i.n));
    if (near.length) return { ...as('check', null, 0, (was.length ? 'it looks like ' + was.map((i) => said(i) + ': ' + i.taken).join(' / ') + ' · ' : '') + (no.length ? 'it looks like ' + no.map(said).join(' / ') + ', which the member did NOT agree to · ' : '') + 'another code in i-CARE (' + (codeOf(r.code) || 'no code') + ') than the agreed ' + near.map(said).join(' / ')), can };
    if (loose && !o.alike.length) return { ...as('check', null, 0, 'not in the case – is it an agreed medicine under another name?'), can };
    return as('other', null, 0, 'not in the member’s agreed items');
  });
  const P = new Map<number, string>((parts || []).map((h) => [+h.n, [h.alike || (!h.refused ? 'part of it was approved before' : +h.qty > 0 ? 'part of it was approved before: ' + +h.qty : ''), h.refused].filter(Boolean).join(' · ').slice(0, 900)])), told = new Set<number>();
  for (const x of out) if (x.n !== null && x.m !== 'other' && P.has(+x.n)) { told.add(+x.n); x.m = 'check'; x.want = 0; x.why = [P.get(+x.n), x.why].filter(Boolean).join(' · '); }
  const rest = [...P].filter(([n]) => !told.has(n)).map(([, t]) => t);
  const some = out.some((x) => x.m === 'check');
  if (rest.length) for (const x of out) if (x.m === 'check' || (!some && x.m === 'agreed')) { x.m = 'check'; x.want = 0; x.why = [...rest, x.why].filter(Boolean).join(' · '); }
  return { rows: out, want: out.map((x) => x.want), check: out.some((x) => x.m === 'check'), none: !out.some((x) => x.want > 0 || x.m === 'check') };
}
// (27 Dec 2026) after ✓: is what i-CARE approved the same as what was asked? By the exact code and the exact number; nothing is guessed or converted.
// rows / asked: the medicines screen and the quantities of ✓ · seen: the Snapshot lines of the new approval ({ item: "CODE-NAME", qty, st }).
// diff: every difference in words (empty = the same) · qty: per row, what i-CARE approved (a row without a code cannot be compared: as asked, and said)
export function pullSeen(rows: any[], asked: any[], seen: any[]) {
  const nm = (x: unknown) => String(x ?? '').replace(/\s+/g, ' ').trim().slice(0, 60), real = new Map<string, { q: number; item: string }>(), diff: string[] = [];
  for (const s of seen || []) {
    const item = String(s.item || ''), c = codeOf((item.match(/^([A-Za-z0-9]{2,15})-/) || [])[1]), q = /approved/i.test(String(s.st || '')) ? +s.qty || 0 : 0;
    if (!c) { if (q > 0) diff.push('“' + nm(item) + '” × ' + q + ' is in the approval with no code – it cannot be compared'); continue; }
    const o = real.get(c) || { q: 0, item: nm(item.slice(c.length + 1)) }; o.q += q; real.set(c, o);
  }
  const want = new Map<string, { q: number; name: string; at: number[] }>(), qty = (rows || []).map((_: any, k: number) => +(asked || [])[k] || 0);
  (rows || []).forEach((r: any, k: number) => { if (!(qty[k] > 0)) return; const c = codeOf(r.code);
    if (!c) { diff.push('“' + nm(r.name) + '” has no code on the i-CARE screen – it cannot be compared (asked ' + qty[k] + ')'); return; }
    const o = want.get(c) || { q: 0, name: nm(r.name), at: [] }; o.q += qty[k]; o.at.push(k); want.set(c, o); });
  for (const [c, w] of want) {
    const got = real.get(c)?.q || 0; if (got === w.q) continue;
    diff.push('“' + w.name + '” (' + c + '): asked ' + w.q + ', ' + (got > 0 ? 'approved ' + got : 'not in the approval'));
    let left = got; w.at.forEach((k, i) => { const v = i === w.at.length - 1 ? left : Math.min(left, qty[k]); qty[k] = v; left -= v; });
  }
  for (const [c, s] of real) if (s.q > 0 && !want.has(c)) {
    diff.push('“' + s.item + '” (' + c + ') × ' + s.q + ' is approved, but it was not asked');
    // one of the case's agreed items that was left at 0: it has an approval now, so it is never told as "no approval"
    const k = (rows || []).findIndex((r: any) => codeOf(r.code) === c && r.n != null && r.m !== 'other'); if (k >= 0) qty[k] = s.q;
  }
  return { diff, qty };
}
// the agreed items the Snapshot already shows approved in this period, by their code. meds: [{ code, item, prov, qty, date }] · here: the rows of OUR
// pharmacy · others: the case's other medicines (an approval of theirs is no question). Only alike (another code / no code / another strength in the
// name): part + alike = why – it is not skipped in silence and not asked a second time in silence: a person looks.
// (28 Dec 2026) a row of OUR pharmacy is an approval only when i-CARE says approved with a quantity above 0: one claim can be approved while a medicine in it is
// refused. Such a medicine (refused = why) is not “approved already”: it stays in the withdrawal and a person looks at it first.
// Quantities are compared as numbers only: the “(Strip)” / “(Box)” at the end of a Snapshot name describes the medicine, not the quantity
// (live data, 26 Dec 2026: 23,056 of 23,837 lines “3 Box” in GlobeMed are the same 3 with “(Strip)” in the Snapshot, and are packs).
export function pullHave(items: Item[], meds: any[], here: any[], others: Item[] = []) {
  const code = (x: any) => codeOf(x.code || (String(x.item || '').match(/^([A-Z0-9]{2,15})-/) || [])[1]), name = (x: any) => String(x.item || '').replace(/^[A-Z0-9]{2,15}-/, '').replace(/\([^)]*\)\s*$/, '');
  const known = new Set([...items, ...others].map((i) => codeOf(i.med_code)).filter(Boolean));
  const day = (m: any, h: any) => String((m || {}).date || (h || {}).date || (h || {}).when || '').slice(0, 10);
  const yes = (x: any) => /approved/i.test(String(x.st || '')) && !/\bnot\b|reject|refus/i.test(String(x.st || '')) && +x.qty > 0, all = here || []; here = all.filter(yes);
  return items.flatMap((i) => {
    const score = (x: any) => medSame(i.medicine, i.med_code, name(x), code(x));
    const hit = (L: any[]) => (L || []).filter((x) => score(x) === 3);
    const H = hit(here), M = hit(meds);
    // every approval that is only alike, said once each (our own pharmacy's rows are in both lists)
    const near = [...(meds || []), ...(here || [])].filter((y) => { const s = score(y); return s === 2 || (s === 1 && !known.has(code(y))); });
    const say = [...new Set(near.filter((x, k) => near.findIndex((y) => code(y) === code(x) && name(y).trim() === name(x).trim() && day(y, y) === day(x, x)) === k).map((x) => '“' + name(x).trim().slice(0, 60) + '” (' + (code(x) ? (score(x) === 2 ? 'the same code, another strength / pack in the name' : 'another code: ' + code(x)) : 'no code') + ')' + (day(x, x) ? ' on ' + day(x, x) : '') + (x.prov ? ' at ' + String(x.prov).slice(0, 60) : '')))];
    const alike = say.length ? 'already approved in this period: ' + say.join(' + ') + ' – is it the agreed “' + String(i.medicine || '').slice(0, 60) + '” (' + (codeOf(i.med_code) || 'no code') + ')?' : '';
    const no = all.filter((x) => !yes(x) && score(x) >= 2), refused = !no.length ? '' : 'NOT approved by i-CARE on this pharmacy before: ' + [...new Set(no.map((x) => '“' + name(x).trim().slice(0, 60) + '”' + (day(x, x) ? ' on ' + day(x, x) : '') + ' – ' + (String(x.st || '').trim().slice(0, 30) || 'no status') + ', quantity ' + (+x.qty || 0)))].join(' + ') + ' – look why before ✓';
    if (!H.length && !M.length) {
      const x = near[0]; if (!x && !refused) return [];
      return [{ n: i.n, here: false, prov: String((x || {}).prov || '').slice(0, 80), qty: +(x || {}).qty || 0, date: day(x, x), ssnbr: '', part: true, alike, refused }];
    }
    const got = Math.max(H.reduce((s, x) => s + (+x.qty || 0), 0), M.reduce((s, x) => s + (+x.qty || 0), 0)), ask = Number(i.qty), part = Number.isFinite(ask) && ask > 0 && got > 0 && got < ask;
    return [{ n: i.n, here: H.length > 0, prov: String((M[0] || {}).prov || '').slice(0, 80), qty: got, date: day(M[0], H[0]), ssnbr: String((H[0] || {}).ssnbr || ''), part, alike: part && alike ? 'part of it was approved before · ' + alike : '', refused: part ? refused : '' }];
  });
}
