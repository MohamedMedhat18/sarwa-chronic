// (22a, 21 Dec 2026) Which rows of the i-CARE medicines screen did the member agree to? Pure, no imports – the ONE copy: the server decides
// with it, the tests run it. The PC only does what comes back.
//   agreed  the row is one of the agreed items (same i-CARE code, or the same name with the same numbers) → its quantity
//   other   not agreed → 0, and the database refuses anything above 0
//   check   not sure (two rows alike, a different strength, an agreed item nobody can place) → 0 until a person looks; never automatic
const WORD: Record<string, string> = { TABS: 'TAB', TABLET: 'TAB', TABLETS: 'TAB', CAPS: 'CAP', CAPSULE: 'CAP', CAPSULES: 'CAP', AMPS: 'AMP', AMPOULE: 'AMP', AMPOULES: 'AMP', VIALS: 'VIAL', SACHETS: 'SACHET', STRIPS: 'STRIP', BOXES: 'BOX', BOTTLES: 'BOTTLE', PENS: 'PEN', MGM: 'MG', MGS: 'MG', PCS: 'PIECE', PIECES: 'PIECE' };
export function medTokens(name: unknown) {
  const s = String(name ?? '').toUpperCase().replace(/(\d),(?=\d{3}\b)/g, '$1').replace(/I\.\s?U\.?/g, 'IU').replace(/(\d)\.(\d)/g, '$1_$2')
    .replace(/[^A-Z0-9_\u0600-\u06FF]+/g, ' ').replace(/(\d)([A-Z])/g, '$1 $2').replace(/([A-Z])(\d)/g, '$1 $2').trim();
  const t = s ? s.split(/\s+/).map((x) => WORD[x] || x) : [];
  return { nums: t.filter((x) => /^\d/.test(x)).map((x) => String(+x.replace('_', '.'))).sort(), words: t.filter((x) => !/^\d/.test(x)), brand: t.find((x) => /^[A-Z\u0600-\u06FF]{3,}/.test(x)) || '' };
}
const unitOf = (u: unknown) => { const x = String(u ?? '').toUpperCase().replace(/[^A-Z]/g, ''); return WORD[x] || x; };
// 3 = the same medicine · 1 = alike (a person looks) · 0 = different
export function medSame(aName: unknown, aCode: unknown, bName: unknown, bCode: unknown): number {
  const ca = String(aCode ?? '').trim().toUpperCase(), cb = String(bCode ?? '').trim().toUpperCase();
  if (ca && cb && ca === cb) return 3;
  const a = medTokens(aName), b = medTokens(bName); if (!a.brand || !b.brand) return 0;
  const sub = (x: string[], y: string[]) => x.every((w) => y.includes(w));
  if (a.brand === b.brand && a.nums.join() === b.nums.join() && (sub(a.words, b.words) || sub(b.words, a.words))) return 3;
  return a.brand === b.brand ? 1 : 0;
}
type Item = { n: number; medicine?: string; med_code?: string | null; qty?: unknown; qty_type?: string | null };
export function pullMatch(items: Item[], others: Item[], rows: any[]) {
  const R = rows.map((r) => {
    const best = (L: Item[]) => { const s = L.map((i) => ({ i, s: medSame(i.medicine, i.med_code, r.name, r.code) })); return { same: s.filter((x) => x.s === 3).map((x) => x.i), alike: s.filter((x) => x.s === 1).map((x) => x.i) }; };
    return { r, a: best(items), o: best(others) };
  });
  const used = new Map<number, number>(); for (const x of R) if (x.a.same.length === 1) used.set(x.a.same[0].n, (used.get(x.a.same[0].n) || 0) + 1);
  const placed = new Set([...used].filter(([, k]) => k === 1).map(([n]) => n));
  const loose = items.some((i) => !placed.has(i.n));   // an agreed item without its own row
  const out = R.map(({ r, a, o }) => {
    const base = { name: r.name, code: r.code || '', signa: r.signa || '', presc: +r.presc || 0, unit: r.unit || '', claimed: +r.claimed || 0, qty: +r.qty || 0, max: +r.max || 0 };
    const as = (m: string, n: number | null, want: number, why = '') => ({ ...base, m, n, want, why });
    if (a.same.length === 1 && !o.same.length) {
      const i = a.same[0];
      if (!placed.has(i.n)) return as('check', i.n, 0, 'two rows for the same medicine');
      const top = base.max || base.presc, q = Number(i.qty), same = !!unitOf(i.qty_type) && unitOf(i.qty_type) === unitOf(r.unit);
      const want = same && Number.isInteger(q) && q > 0 ? Math.min(q, top) : Math.min(base.qty, top);
      return want > 0 && Number.isInteger(want) ? as('agreed', i.n, want) : as('check', i.n, 0, 'i-CARE gives no quantity');
    }
    if (o.same.length && !a.same.length) return as('other', null, 0, 'the member did not agree to it');
    if (a.same.length) return as('check', null, 0, 'more than one medicine of the case fits');
    if (a.alike.some((i) => !placed.has(i.n))) return as('check', null, 0, 'alike, but not the same strength / pack');
    if (loose && !o.alike.length) return as('check', null, 0, 'not in the case – is it an agreed medicine under another name?');
    return as('other', null, 0, 'not in the member’s agreed items');
  });
  return { rows: out, want: out.map((x) => x.want), check: out.some((x) => x.m === 'check'), none: !out.some((x) => x.want > 0 || x.m === 'check') };
}
// the agreed items the Snapshot already shows approved in this period. meds: [{ code, item, prov, qty, date }] · here: the rows of OUR pharmacy
export function pullHave(items: Item[], meds: any[], here: any[]) {
  const code = (x: any) => String(x.code || (String(x.item || '').match(/^([A-Z0-9]{2,15})-/) || [])[1] || ''), name = (x: any) => String(x.item || '').replace(/^[A-Z0-9]{2,15}-/, '').replace(/\([^)]*\)\s*$/, '');
  return items.flatMap((i) => {
    const hit = (L: any[]) => (L || []).filter((x) => medSame(i.medicine, i.med_code, name(x), code(x)) === 3);
    const H = hit(here), M = hit(meds); if (!H.length && !M.length) return [];
    const got = Math.max(H.reduce((s, x) => s + (+x.qty || 0), 0), M.reduce((s, x) => s + (+x.qty || 0), 0)), ask = Number(i.qty);
    return [{ n: i.n, here: H.length > 0, prov: String((M[0] || {}).prov || '').slice(0, 80), qty: got, date: String((M[0] || H[0] || {}).date || (H[0] || {}).when || '').slice(0, 10), ssnbr: String((H[0] || {}).ssnbr || ''), part: Number.isFinite(ask) && ask > 0 && got > 0 && got < ask }];
  });
}
