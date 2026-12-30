// Sarwa Chronic – i-CARE approval pull, PILOT (20 Dec 2026, release 21a). Loaded by icare-bridge.mjs on the Chronic PC.
// The flow the team does by hand (docs/ICARE-ASSISTED-PULL.md): Enter Claim → Provider search → card → Next → "already
// prepared" → Yes → Posted Prescription → Submit → Medicines (Dispensed Qty) → ✓ → EOB.
// 21b (20 Dec 2026): rebuilt on the REAL screens, walked through live with the team on the test card (docs/ICARE-ASSISTED-PULL.md).
// SAFETY
//   * ✓ is pressed ONLY when Sarwa Chronic says the agent pressed ✓ on THIS screen (same rows = same fingerprint), or when
//     the server says "auto" (after the 20-pull pilot AND the Admin switch). Once ✓ is pressed the pull is reported "done"
//     whatever happens next – it is never tried again (never a second approval).
//   * DRY RUN (the default): goes to the medicines screen, takes the pictures, presses ✗. Nothing is approved.
//   * Before anything: the member's Snapshot, item by item (22a). All agreed items approved already = pull nothing (on our pharmacy: that
//     approval is attached; elsewhere: the agent and the pharmacy are told). Some = only the others are pulled.
//   * ONLY the agreed items (22a): the server marks every row and gives the quantities; the PC never decides one. Just before ✓ the server is
//     asked once more (case, pharmacy, items, switch, screen).
//   * Every end has a code: the server decides if it is tried again (i-CARE down, not posted yet) or goes to a person.
//   * Anything unexpected before ✓ → the page is left (nothing stays in i-CARE before ✓, confirmed 20 Dec) and the pull fails
//     with the reason and the picture of the screen.
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();
export const OK_RE = /approve|accept|confirm|check|tick|\bok\b|save|valid/i;
export const NO_RE = /cancel|reject|close|delete|undo|back|remove/i;

// the fingerprint of the medicines screen (pure; tested): names, codes, units and quantities, in order
export function rowsFp(rows) {
  let h = 0; for (const ch of JSON.stringify((rows || []).map((r) => [norm(r.name).toLowerCase(), norm(r.code).toUpperCase(), norm(r.unit).toLowerCase(), +r.presc || 0, +r.claimed || 0, +r.qty || 0, +r.max || 0]))) h = (h * 31 + ch.codePointAt(0)) >>> 0;
  return 'r' + (rows || []).length + '-' + h.toString(36);
}
// (22b) the medicines screen after typing (pure; tested): '' = the same medicines in the same order, each with the quantity asked
export function typedWrong(before, now, qty) {
  if (!Array.isArray(now) || now.length !== (before || []).length) return 'the medicines screen changed after typing';
  for (let k = 0; k < now.length; k++) {
    if (norm(now[k].name).toLowerCase() !== norm(before[k].name).toLowerCase()) return 'the medicines screen changed after typing';
    if (now[k].qty !== +qty[k]) return '"' + now[k].name.slice(0, 40) + '" shows ' + now[k].qty + ' instead of ' + qty[k];
  }
  return '';
}
// already approved in this period? (pure; tested) – Snapshot meds with a date on/after the period's first day
export function approvedSince(meds, since) {
  const s = String(since || '').slice(0, 10); if (!s) return [];
  const iso = (d) => { const m = String(d || '').match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/); return m ? `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}` : String(d || '').slice(0, 10); };
  return (meds || []).filter((m) => iso(m.date) >= s);
}

// the approvals i-CARE's Snapshot lists for this pharmacy since a moment (pure; tested) – seen live 20 Dec 2026:
// aaData row: 0 service · 1 provider · 3 item · 5 qty approved · 6 claim status · 9 "2026-12-20 12:31:44.0" · 10 SSNBR ·
// 13 Print = printReceiptOnFinish1("<reports url>","<key>","<user>","<SSNBR>","<country>","<discount>","<provider code>","<db>","<user>","<lang>","<MCN>")
export function pulledRows(aaData, code, since) {
  const out = [];
  for (const r of Array.isArray(aaData) ? aaData : []) {
    if (!Array.isArray(r) || r.length < 14) continue;
    const a = [...String(r[13]).matchAll(/"([^"]*)"/g)].map((m) => m[1]);
    const when = String(r[9] || '').slice(0, 19), ssnbr = String(r[10] || '').replace(/\D/g, '');
    if (a.length < 11 || (code && a[6] !== code) || !ssnbr || when < since || /reject/i.test(String(r[6]))) continue;
    out.push({ ssnbr, when, item: String(r[3] || '').replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim().slice(0, 120), qty: +String(r[5]).replace(/<[^>]*>/g, '') || 0, st: String(r[7] || '').split('<')[0].trim().slice(0, 30),
      print: { network: a[0], key: a[1], user: a[2], country: a[4], discount: a[5], npcod: a[6], db: a[7], lang: a[9] } });
  }
  return out;
}
// (28 Dec 2026) approvals in the second Snapshot that were not in the first (pure; tested): somebody approved something while the agent was looking
export function newApprovals(before, now) {
  const t = (x) => String(x ?? '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim(), of = (rows) => (Array.isArray(rows) ? rows : []).filter((r) => Array.isArray(r) && r.length > 10
    && /approved/i.test(t(String(r[7] ?? '').split('<')[0])) && !/\bnot\b/i.test(t(String(r[7] ?? '').split('<')[0])) && !/reject/i.test(t(r[6])) && +t(r[5]) > 0).map((r) => ({ key: [t(r[10]), t(r[3]), +t(r[5])].join('|'), item: t(r[3]).slice(0, 80), prov: t(r[1]).slice(0, 60) }));
  const had = new Map(); for (const x of of(before)) had.set(x.key, (had.get(x.key) || 0) + 1);
  return of(now).filter((x) => { const n = had.get(x.key) || 0; if (n) had.set(x.key, n - 1); return !n; });
}
const localStamp = (d) => d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0') + ' ' + [d.getHours(), d.getMinutes(), d.getSeconds()].map((x) => String(x).padStart(2, '0')).join(':');
// the EOB PDF the way i-CARE's own "Print" does it: openEOB.cfm (with the SSNBR) gives a report number → the reports server PDF
// (22c) what came back instead of a PDF, in plain words (pure; tested). Seen live 21 Dec 2026: GlobeMed's own firewall answers "Web Page
// Blocked!" (500) to the report window AND to i-CARE's Print. That is their security control: it is reported, never worked around.
export function eobWhy(status, body) {
  if (body.slice(0, 4).toString() === '%PDF') return '';
  return /web page blocked|has been blocked/i.test(body.toString('latin1')) ? 'blocked' : 'the reports server answered ' + status + ' without a PDF';
}
const eobNote = (ssnbr, why) => 'approved in i-CARE (SSNBR ' + ssnbr + ') – the approval is right, only the PDF is missing: ' + (why === 'blocked' ? 'GlobeMed’s firewall blocked the PDF page for this PC. Open Print in the Snapshot yourself and add the PDF to the case' : why || 'no PDF window opened');
async function eobByPrint(page, p, ssnbr) {
  const url = await page.evaluate(async ({ p, ssnbr }) => {
    const u = '/common/openEOB.cfm?&dbname=' + p.db + '&user_code=' + p.user + '&comp_country=' + p.country + '&lang=' + p.lang + '&SSNBR=' + ssnbr + '&npcod=' + p.npcod + '&discount=' + p.discount + '&network=' + p.network + '&authenticate=' + p.key + '&mcn=&numSeq=' + (Math.floor(Math.random() * 90000) + 10000);
    const d = await (await fetch(u, { credentials: 'same-origin' })).json();
    return p.network + '?cmdkey=' + p.key + '&report=eob.rdf&paramform=no&desformat=pdf&destype=cache&P_AR=0&P_REP_SEQ=' + d;
  }, { p, ssnbr });
  return eobGet(page, url);
}
async function eobGet(page, url) {
  const r = await page.context().request.get(url, { timeout: 60000 }), b = await r.body(), why = eobWhy(r.status(), b);
  return { pdf: why ? '' : b.toString('base64'), why };
}
const noEob = () => ({ pdf: '', why: 'the PDF page did not answer' });

// the page's layout for the team (labels, buttons, fields – no values)
async function layout(fr) {
  return fr.evaluate(() => {
    const t = (e) => (e.innerText || e.value || e.alt || e.title || '').replace(/\s+/g, ' ').trim().slice(0, 60);
    const q = (s) => [...document.querySelectorAll(s)].filter((e) => e.offsetParent !== null || e.type === 'hidden');
    return { url: location.pathname, title: document.title,
      buttons: q('button,input[type=button],input[type=submit],input[type=image],img[onclick],a[onclick]').slice(0, 40).map((e) => ({ tag: e.tagName.toLowerCase(), id: e.id, name: e.name || '', text: t(e), src: (e.getAttribute('src') || '').split('/').pop(), on: (e.getAttribute('onclick') || '').slice(0, 120) })),
      fields: q('input:not([type=hidden]),select,textarea').slice(0, 60).map((e) => ({ tag: e.tagName.toLowerCase(), id: e.id, name: e.name || '', type: e.type || '' })),
      text: (document.body ? document.body.innerText : '').replace(/\d{6,}/g, '#').replace(/\s+/g, ' ').slice(0, 1500) };
  }).catch(() => null);
}
// every frame of the page (i-CARE puts screens in ColdFusion windows / divs; sometimes frames)
const frames = (page) => page.frames();
async function findIn(page, fn, arg) { for (const f of frames(page)) { try { const r = await f.evaluate(fn, arg); if (r) return { f, r }; } catch { } } return null; }
async function textOf(page) { let s = ''; for (const f of frames(page)) { try { s += ' ' + await f.evaluate(() => document.body ? document.body.innerText : ''); } catch { } } return norm(s); }
// the visible in-page message box (i-CARE uses jQuery Impromptu: buttons #jqi_state0_buttonYes / …No / …Ok)
async function jqi(page) {
  const x = await findIn(page, () => {
    const b = [...document.querySelectorAll('[id^=jqi_state0_button]')].filter((e) => e.offsetParent !== null);
    if (!b.length) return null;
    const box = b[0].closest('.jqi') || b[0].parentElement.parentElement;
    const m = box.querySelector('.jqimessage') || box;
    return { msg: (m.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 300), buttons: b.map((e) => e.id) };
  });
  return x ? { f: x.f, ...x.r } : null;
}
// (29 Dec 2026) i-CARE puts an information window over the screen for some members ("This is a Platinum insured member …", one Close button).
// It has nothing to answer, but it covers the question under it: pull 137 waited for a "Yes" nobody could press. Only this known window is closed;
// any other window stays and a person is told what it says.
const NOTICE = 'platinum\\s+insured\\s+member';
export async function closeNotices(page) {
  const said = [];
  for (let n = 0; n < 3; n++) {
    const x = await findIn(page, (src) => {
      const re = new RegExp(src, 'i'), t = (e) => (e.innerText || e.value || '').replace(/\s+/g, ' ').trim();
      document.querySelectorAll('[data-sc-note]').forEach((e) => e.removeAttribute('data-sc-note'));
      for (const b of document.querySelectorAll('button,input[type=button]')) {
        if (b.offsetParent === null || !/^close$/i.test(t(b))) continue;
        for (let p = b.parentElement, k = 0; p && k < 6; p = p.parentElement, k++) {
          const s = t(p); if (s.length > 400 || p.querySelector('[id^=jqi_state0_button]')) break;   // never the whole page, never a window with a question
          if (re.test(s)) { b.setAttribute('data-sc-note', '1'); return s.slice(0, 160); }
        }
      }
      return null;
    }, NOTICE);
    if (!x) break;
    if (!await x.f.click('[data-sc-note]', { timeout: 4000 }).then(() => true, () => false)) break;
    said.push(x.r); await sleep(400);
  }
  return said;
}
// what lies over a button, in its own words ('' = nothing, it can be pressed)
async function coveredBy(f, sel) {
  return f.evaluate((sel) => {
    const e = [...document.querySelectorAll(sel)].find((x) => x.offsetParent !== null); if (!e) return '';
    e.scrollIntoView({ block: 'center' }); const r = e.getBoundingClientRect(), top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    if (!top || e.contains(top) || top.contains(e)) return '';
    let p = top; while (p.parentElement && p.parentElement !== document.body && !p.parentElement.contains(e)) p = p.parentElement;
    return (p.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 120) || 'a window without text';
  }, sel).catch(() => '');
}
// the words for the team: no program text, no colour codes. The technical text is kept with the step ("Details")
export const cleanErr = (e) => String(e && e.message || e).replace(/\u001b?\[\d+(;\d+)*m/g, '').replace(/\d{6,}/g, '#').trim();
export const isNetErr = (msg) => /Sarwa Chronic not reachable|^icare_pull_\w+: .*(fetch failed|timeout|aborted)/i.test(msg);
const isPageErr = (msg) => /Call log|Timeout \d+ms|^(page|frame|locator|elementHandle)\.|Target .*closed|Execution context|net::ERR/i.test(msg);
// (30 Dec 2026) i-CARE's home page fills itself AFTER it opened (its dashboard, slow after a sign-in) and then replaces whatever is on the screen.
// settle: wait until the page has stopped loading (at most ms – a page that never stops is no reason to stand still). onHome: that dashboard is what shows now
export const settle = (page, ms = 15000) => page.waitForLoadState('networkidle', { timeout: ms }).then(() => true, () => false);
const onHome = async (page) => !!(await findIn(page, () => { const w = document.getElementById('WorkArea'); return !!w && /last visited at|refresh notifications|requests? awaiting approval/i.test(w.innerText || ''); }));
async function waitText(page, re, ms) { for (let t = 0; t < ms; t += 700) { const s = await textOf(page); if (re.test(s)) return s; await sleep(700); } return ''; }

// the medicines screen (seen live 20 Dec 2026): table#tblChronic – Medicine | Signa | Prescribed Qty "3 (Strip)" |
// Total Claimed (amount, EGP: txtapprovedAmt_N) | Dispensed Qty (txtQtyDispensed); hidden txtqtycl = the most allowed
async function readRows(page) {
  const hit = await findIn(page, () => {
    const inputs = [...document.querySelectorAll('input[name=txtQtyDispensed]')].filter((e) => e.offsetParent !== null);
    if (!inputs.length) return null;
    return inputs.map((e, k) => {
      e.setAttribute('data-sc-row', String(k));
      const tr = e.closest('tr'); const c = tr ? [...tr.children].map((td) => (td.innerText || '').replace(/\s+/g, ' ').trim()) : [];
      const pm = String(c[2] || '').match(/(\d+)\s*(?:\(([^)]*)\))?/) || [];
      const amt = tr && tr.querySelector('input[name=txtapprovedAmt]'); const mx = tr && tr.querySelector('input[name=txtqtycl]');
      const cd = tr && tr.querySelector('input[name=txtCode]');
      return { name: String(c[0] || '').slice(0, 120), code: cd ? String(cd.value || '').slice(0, 20) : '', signa: String(c[1] || '').slice(0, 60), presc: +pm[1] || 0, unit: pm[2] || '',
        claimed: amt ? +amt.value || 0 : 0, qty: +e.value || 0, max: mx ? +mx.value || 0 : 0 };
    });
  });
  return hit ? { f: hit.f, rows: hit.r } : null;
}

// (22b) type the quantities, then read them back from the screen: '' = every box shows exactly what was asked, else what is wrong
async function typeQty(page, R, qty) {
  await R.f.evaluate((q) => { q.forEach((v, k) => { const e = document.querySelector('[data-sc-row="' + k + '"]'); if (e) { e.value = String(v); e.dispatchEvent(new Event('change', { bubbles: true })); e.dispatchEvent(new Event('blur', { bubbles: true })); } }); }, qty);
  await sleep(600);   // i-CARE's own scripts may answer the change
  const now = await readRows(page).catch(() => null);
  return typedWrong(R.rows, now && now.rows, qty);
}

export async function runPull(page, job, h) {
  const { call, search, readSnapshot, snapshotRows, ICARE, alive, log } = h;
  // (22n) a step's picture is proof, not a reason to stop: when Sarwa Chronic cannot be reached it is kept and sent with the next step.
  // Only the medicines screen (rows: Sarwa Chronic answers which medicines were agreed) must get through – with longer waits.
  const WAITS = [2000, 5000, 10000, 20000, 30000, 30000], late = [];
  const send = (x) => call('icare_pull_step', x, { waits: WAITS });
  const flush = async () => { while (late.length) { try { await send(late[0]); late.shift(); } catch { return; } } };
  const shot = async (step, extra = {}) => {
    alive();
    let pic = ''; try { pic = (await page.screenshot({ fullPage: true, type: 'png' })).toString('base64'); } catch { }
    if (pic.length > 2_500_000) { try { pic = (await page.screenshot({ type: 'png' })).toString('base64'); } catch { pic = ''; } }   // a very long page: the visible part only
    let pg = null; for (const f of frames(page)) { const l = await layout(f); if (l && (l.buttons.length || l.fields.length)) { pg = l; if (f !== page.mainFrame()) break; } }
    const { raw, ...rest } = extra; if (raw) pg = { ...(pg || {}), raw };
    const x = { id: job.id, step, pic, page: pg, ...rest };
    if (extra.rows) { await flush(); return send(x); }   // must arrive: an error stops the pull before ✓ (code net – asked again by itself)
    await flush();
    try { return await send(x); } catch (e) { late.push(x); log('pull', job.id, 'step picture kept for later:', String(e && e.message || e).slice(0, 80)); return {}; }
  };
  const leave = async () => { await page.goto(ICARE + '/', { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => { }); };
  let have = [], part = [];
  const result = async (status, x = {}) => { await flush(); return call('icare_pull_result', { id: job.id, status, have, ...x }, { waits: WAITS }); };
  let pressed = false, onDialog = () => { };
  try {
    // 0. the Snapshot: approved already in this period?
    await settle(page);
    let html = await search(page, job.member);
    if (!html && await onHome(page)) { await settle(page); html = await search(page, job.member); if (!html && await onHome(page)) { await shot('the home page came back'); await leave(); return result('failed', { code: 'icare_down', error: 'i-CARE showed its home page instead of Patient Information' }); } }
    const m = html && typeof html === 'string' ? html.match(/AdministrativeInfo\.cfm\?indnbr=(\d+)&(?:amp;)?contnbr=(\d+)/i) : null;
    if (!m || m[1] !== job.member) { await shot('member not found'); await leave(); return result('failed', { code: 'no_member', error: 'the card was not found in i-CARE Patient Information' }); }
    const sn = await readSnapshot(page, job.member, m[2]);
    if (sn.error || sn.signedOut) { await leave(); return result('failed', { code: 'icare_down', error: 'Snapshot not read: ' + String(sn.error || 'signed out').slice(0, 120) }); }
    const chk = await call('icare_pull_check', { id: job.id, meds: approvedSince(snapshotRows(sn.rows), job.since), here: pulledRows(sn.rows, job.code, job.since) });
    if (!chk || chk.error) { await leave(); return result('failed', { code: 'icare_down', error: 'the Snapshot could not be checked: ' + String(chk && chk.error || 'no answer').slice(0, 120) }); }
    have = chk.have || []; part = chk.part || [];
    if (have.length && !chk.left) {   // nothing left to pull
      await shot('0 already approved');
      const mine0 = chk.here ? pulledRows(sn.rows, job.code, job.since).filter((x) => have.some((v) => v.here && v.ssnbr === x.ssnbr)) : [];
      const eob0 = mine0.length && !job.dry ? await eobByPrint(page, mine0[0].print, mine0[0].ssnbr).catch(noEob) : { pdf: '', why: '' };
      await leave();
      return mine0.length ? result('skipped', { code: 'here', ssnbr: [...new Set(mine0.map((x) => x.ssnbr))].join(' '), eob: eob0.pdf, error: 'the approval was already on this pharmacy' + (eob0.why ? ' – ' + eobNote(mine0[0].ssnbr, eob0.why) : '') })
        : result('skipped', { code: 'elsewhere', error: 'i-CARE already has these items approved' + (have[0].prov ? ' at ' + have[0].prov : '') + (have[0].date ? ' on ' + have[0].date : '') });
    }

    // 1. Enter Claim (seen live 20 Dec 2026): Provider search by the i-CARE code, the card, Reason Type/Reasons → Next
    // (30 Dec 2026) pull 137: right after the sign-in i-CARE's own home page came late and replaced Enter Claim under the open search window; it was
    // reported as "code not found". The form is watched now: gone → the home page is opened again, waited for, and the form filled again (3 tries,
    // all before Next: nothing has been sent to i-CARE yet). A code is "not found" only when i-CARE itself says so.
    const claim = async () => {
      await page.evaluate(() => window.ColdFusion.navigate('../Eligibility/Index.cfm?src=FC', 'WorkArea'));
      const f1 = await (async () => { for (let i = 0; i < 40; i++) { const x = await findIn(page, () => !!document.getElementById('IndNbr') && !!document.getElementById('txtProviderId')); if (x) return x.f; await sleep(700); } return null; })();
      if (!f1) return (await onHome(page)) ? { gone: 1 } : { step: 'enter claim did not open', code: 'icare_down', error: 'Enter Claim did not open' };
      const here = () => f1.evaluate(() => !!document.getElementById('IndNbr') && !!document.getElementById('txtProviderId')).catch(() => false);
      try { await f1.click('img[alt="Search providers"]', { timeout: 15000 }); } catch (e) { if (!(await here())) return { gone: 1 }; throw e; }
      // the Provider Search window: div#ProviderSearch_body – txtnpcod (code), ddlprvType (P = Pharmacy), an image button
      let ps = null; for (let i = 0; i < 30 && !ps; i++) { await sleep(500); ps = await findIn(page, () => !!document.querySelector('#ProviderSearch_body input[name=txtnpcod]') || null); }
      if (!ps) return (await here()) ? { step: 'provider search did not open', code: 'icare_down', error: 'Provider search did not open' } : { gone: 1 };
      await ps.f.evaluate((code) => {
        const b = document.getElementById('ProviderSearch_body'); b.querySelector('input[name=txtnpcod]').value = code;
        const t = b.querySelector('select[name=ddlprvType]'); if (t) t.value = 'P';
      }, job.code);
      await ps.f.click('#ProviderSearch_body input[type=image]', { timeout: 10000 });
      // one match → i-CARE picks it by itself; a list → the one active row whose link is setProvider(…,'CODE') (no "Enddate")
      let picked = '', others = 0;   // others = rounds in which i-CARE listed pharmacies, none with this code: that is an answer too
      for (let i = 0; i < 30 && !picked; i++) {
        await sleep(700);
        picked = await f1.evaluate((code) => {
          const id = document.getElementById('txtProviderId'); if (!id) return 'gone';
          if (id.value) return 'auto';
          const b = document.getElementById('ProviderSearch_body'); if (!b) return '';
          const links = [...b.querySelectorAll('a[onclick]')].filter((a) => (a.getAttribute('onclick') || '').includes("'" + code + "'"));
          if (!links.length) return /no\s+(record|provider)|not\s+found/i.test(b.innerText) ? 'none' : [...b.querySelectorAll('a[onclick]')].some((a) => /setProvider\s*\(/.test(a.getAttribute('onclick') || '')) ? 'other' : '';
          const live = links.filter((a) => !/end\s*date/i.test((a.closest('tr') || a.parentElement).innerText));
          if (live.length !== 1) return 'many';
          live[0].click(); return 'list';
        }, job.code).catch(() => '');
        if (picked === 'other' && ++others < 6) picked = '';   // about 4 s: the list may still be filling
      }
      if (!(await here())) return { gone: 1 };
      const pid = await f1.evaluate(() => (document.getElementById('txtProviderId') || {}).value || '').catch(() => '');
      if (!picked || (!pid && picked === 'auto')) return { step: 'provider search did not answer', code: 'icare_down', error: 'Provider search did not answer for the pharmacy code ' + job.code };
      if (!pid || (pid !== job.code && /^[A-Z]\d+$/i.test(pid))) return { step: 'provider not picked', code: 'no_code', error: picked === 'many' ? 'the pharmacy code ' + job.code + ' matches more than one active pharmacy in Provider search' : 'the pharmacy code ' + job.code + ' was not found (exactly once, active) in Provider search' };
      // (28 Dec 2026) the name i-CARE shows for this code: Sarwa Chronic compares it with the name a person confirmed. Another name is never automatic
      const prov = norm(await f1.evaluate(() => (document.getElementById('txtProvider') || {}).value || '').catch(() => '')).slice(0, 120);
      const ok1 = await f1.evaluate(({ member }) => {
        const now = new Date(), sel = (n, v) => { const s = document.querySelector('select[name=' + n + ']'); if (s && s.value !== String(v)) { s.value = String(v); s.dispatchEvent(new Event('change', { bubbles: true })); } };
        const ind = document.getElementById('IndNbr'); if (!ind) return 'gone';
        sel('hours', now.getHours()); sel('minutes', now.getMinutes());
        const r = document.querySelector('select[name=ddlReason]'); const o = r && [...r.options].find((x) => /prior\s*approval\s*reason/i.test(x.text));
        if (!o) return 'no reason type "Prior Approval Reason"';
        if (r.value !== o.value) { r.value = o.value; r.dispatchEvent(new Event('change', { bubbles: true })); }
        ind.value = member; ind.dispatchEvent(new Event('blur', { bubbles: true })); return '';
      }, { member: job.member });
      if (ok1) return (await here()) ? { step: 'enter claim', code: 'icare_layout', error: 'Enter Claim: ' + ok1 } : { gone: 1 };
      // Reasons (filled by i-CARE after the Reason Type): "IN Patient- Prior Approval" – the team's choice (20 Dec)
      let ok2 = 'no reason "IN Patient- Prior Approval"';
      for (let i = 0; i < 15 && ok2; i++) { ok2 = await f1.evaluate(() => { const s = document.getElementById('getReasons'); const o = s && [...s.options].find((x) => /in\s*patient/i.test(x.text) && /prior\s*approval/i.test(x.text)); if (!o) return 'no reason "IN Patient- Prior Approval"'; if (s.value !== o.value) { s.value = o.value; s.dispatchEvent(new Event('change', { bubbles: true })); } return ''; }); if (ok2) await sleep(700); }
      if (ok2) return (await here()) ? { step: 'enter claim', code: 'icare_layout', error: 'Enter Claim: ' + ok2 } : { gone: 1 };
      await shot('1 enter claim');
      // the last look before Next: still this form, this pharmacy and this card
      const same = await f1.evaluate(() => [(document.getElementById('txtProviderId') || {}).value || '', (document.getElementById('IndNbr') || {}).value || '']).catch(() => ['', '']);
      return same[0] === pid && same[1] === job.member ? { f1, prov } : { gone: 1 };
    };
    let C = null;
    for (let k = 1; k <= 3 && !(C && !C.gone); k++) {
      if (C) { log('pull', job.id, 'i-CARE left the Enter Claim screen – try', k); await leave(); await settle(page); }
      alive(); C = await claim();
    }
    if (C.gone) C = { step: 'enter claim was replaced', code: 'icare_down', error: 'i-CARE left the Enter Claim screen 3 times – nothing approved' };
    if (!C.f1) { await shot(C.step); await leave(); return result('failed', { code: C.code, error: C.error }); }
    const { f1, prov } = C;
    let popMsg = '';
    onDialog = async (d) => { popMsg = d.message().replace(/\d{6,}/g, '#').slice(0, 200); await d.dismiss().catch(() => { }); };
    page.on('dialog', onDialog);
    await f1.click('#Submit', { timeout: 15000 });   // Next

    // 2. "Chronic prescription is already prepared for this month…" – an in-page box (jQuery Impromptu) with Yes / No
    let J = null; for (let i = 0; i < 40 && !(J && /already\s+prepared|dispense\s+it\s+now/i.test(J.msg)); i++) { await sleep(700); J = await jqi(page); if (popMsg || (i > 8 && !J && /prescribing\s+doctor/i.test(await textOf(page)))) break; }
    if (!J || !/already\s+prepared|dispense\s+it\s+now/i.test(J.msg)) {
      const bodyText = await textOf(page), said = popMsg || (J ? J.msg : ''), why = /not\s+eligible/i.test(said + ' ' + bodyText) ? 'not_eligible' : said ? 'icare_said' : 'not_posted';
      await shot('no posted prescription'); page.off('dialog', onDialog); await leave();
      return result('failed', { code: why, error: popMsg ? 'i-CARE said: ' + popMsg : J ? 'i-CARE said: ' + J.msg.slice(0, 160) : /not\s+eligible/i.test(bodyText) ? 'i-CARE: the member is not eligible' : 'no posted chronic prescription for this card this month (no "already prepared" box)' });
    }
    await shot('2 already prepared');
    // "Yes" is not ✓: it only opens the prescription, so it may be pressed again. Three tries, each after closing the known information window
    const YES = '[id^=jqi_state0_buttonYes]'; let yes = false, over = '', rawYes = '';
    for (let i = 0; i < 3 && !yes; i++) {
      alive(); const note = await closeNotices(page); if (note.length) log('pull', job.id, 'closed an information window of i-CARE');
      const q = await jqi(page); if (!q || !/already\s+prepared|dispense\s+it\s+now/i.test(q.msg)) { yes = true; break; }   // answered: the last press did go through
      over = await coveredBy(q.f, YES);
      yes = await q.f.click(YES, { timeout: 6000 }).then(() => true, (e) => { rawYes = cleanErr(e).slice(0, 1500); return false; });
      if (!yes) await sleep(1500 * (i + 1));
    }
    if (!yes) {
      await shot('Yes could not be pressed', { raw: rawYes }); page.off('dialog', onDialog); await leave();
      return result('failed', over ? { code: 'icare_layout', error: 'i-CARE shows another window over the question: “' + over.replace(/\d{6,}/g, '#') + '” – nothing approved. Close it in i-CARE or call support' }
        : { code: 'icare_down', error: 'i-CARE did not take the answer “Yes” – nothing approved' });
    }

    // 3. Posted Prescription (Invoice Number may stay empty) → Submit (an image link to chronic/med_check0.cfm)
    let f3 = null; for (let i = 0; i < 40 && !f3; i++) { await sleep(700); const x = await findIn(page, () => !!document.getElementById('invoice_number') || null); if (x) f3 = x.f; }
    if (!f3) { await shot('no posted prescription screen'); page.off('dialog', onDialog); await leave(); return result('failed', { code: 'icare_down', error: 'the Posted Prescription screen did not open' }); }
    await shot('3 posted prescription'); await closeNotices(page);
    await f3.click('a[onclick*="med_check0"]', { timeout: 10000 });

    // 4. the medicines (table#tblChronic): read the rows, show them to the agent
    let R = null; for (let i = 0; i < 40 && !(R && R.rows.length); i++) { await sleep(700); R = await readRows(page); }
    if (!R || !R.rows.length) { await shot('no medicines'); page.off('dialog', onDialog); await leave(); return result('failed', { code: 'icare_down', error: 'the medicines screen (Dispensed Qty) did not open' }); }
    const fp = rowsFp(R.rows);
    const S4 = await shot('4 medicines', { rows: R.rows, fp, have, part, prov });
    const plan = S4 && S4.plan;
    const cross = async () => { await closeNotices(page).catch(() => { }); const x = await R.f.click('a:has(img[src*="X-icon"])', { timeout: 8000 }).then(() => true, () => false); await sleep(1200); return x; };
    if (job.dry) {   // DRY RUN: ✗, never ✓ (22b: the quantities are typed and read back first)
      const want = plan && Array.isArray(plan.want) && plan.want.length === R.rows.length && !plan.none ? plan.want.map((v) => +v) : null;
      const wrong = want ? await typeQty(page, R, want) : ''; if (want) await shot('5 quantities typed');
      const x = await cross(); await shot('6 dry run – ✗ pressed'); page.off('dialog', onDialog); await leave();
      const said = !want ? 'no agreed medicine to type' : wrong ? 'typing FAILED: ' + wrong : 'quantities typed and checked (' + want.join(', ') + ')';
      return result('skipped', { error: 'dry run – ' + said + ', ' + (x ? '✗ pressed' : 'left the screen') + ', nothing approved' });
    }
    if (!plan || !Array.isArray(plan.want) || plan.want.length !== R.rows.length) { await cross(); page.off('dialog', onDialog); await leave(); return result('failed', { code: 'icare_down', error: 'Sarwa Chronic did not answer which medicines were agreed – nothing approved' }); }
    if (plan.none) { await cross(); await shot('5 ✗ pressed'); page.off('dialog', onDialog); await leave(); return result('failed', { code: 'not_posted', error: 'none of the agreed medicines is on i-CARE’s screen now – nothing approved' }); }
    let qty = plan.want.map((v) => +v);   // only the agreed items; the others are 0
    if (!(job.auto && plan.auto)) {   // wait for the agent's ✓ / cancel in Sarwa Chronic
      let st = 'waiting', ans = null;
      for (let t = 0; t < (job.waitMin + 1) * 60000 && st === 'waiting'; t += 3000) { alive(); await sleep(3000); ans = await call('icare_pull_poll', { id: job.id }).catch(() => ({ status: 'waiting' })); st = ans.status; }
      if (st !== 'approved' || !ans || ans.fp !== fp || !Array.isArray(ans.qty) || ans.qty.length !== R.rows.length) {
        await cross(); await shot('5 ✗ pressed'); page.off('dialog', onDialog); await leave();
        return result('cancelled', { code: st === 'approved' ? 'changed' : 'no_answer', error: st === 'approved' ? 'the screen changed – nothing approved' : st === 'cancel' ? 'cancelled by the agent / no answer in time – ✗ pressed' : 'no answer – ✗ pressed' });
      }
      qty = ans.qty.map((v) => +v);
      const again = await readRows(page); if (!again || rowsFp(again.rows) !== fp) { await cross(); page.off('dialog', onDialog); await leave(); return result('cancelled', { code: 'changed', error: 'the i-CARE screen changed while waiting (or i-CARE signed out) – nothing approved' }); }
      R = again;
    }
    // (28 Dec 2026) the Snapshot once more: the first one may be 10 minutes old. A new approval = stop; it is asked again and compared from the start
    // At most 45 seconds; an answer without the approvals of the first one is not a good answer
    alive(); let tm = null;
    const snap2 = await Promise.race([readSnapshot(page, job.member, m[2]).catch((e) => ({ error: String(e && e.message || e) })), new Promise((r) => { tm = setTimeout(() => r({ error: 'no answer in 45 s' }), h.snapMs || 45000); })]); clearTimeout(tm); alive();
    if (snap2 && snap2.signedOut) { await cross(); page.off('dialog', onDialog); await leave(); return result('cancelled', { code: 'changed', error: 'i-CARE signed out before ✓ – nothing approved' }); }
    const rows2 = snap2 && Array.isArray(snap2.rows) ? snap2.rows : null;
    if (rows2) {   // also in a short answer a new approval is seen
      const add = newApprovals(sn.rows, rows2);
      if (add.length) { await cross(); await shot('5 ✗ pressed'); page.off('dialog', onDialog); await leave(); return result('cancelled', { code: 'changed', error: 'stopped before ✓: i-CARE has a new approval since we started: ' + add.slice(0, 3).map((x) => x.item + (x.prov ? ' at ' + x.prov : '')).join(' + ') + ' – nothing approved' }); }
    }
    const whole = !!rows2 && !newApprovals(rows2, sn.rows).length;
    if (!whole && job.auto && plan.auto) { await cross(); page.off('dialog', onDialog); await leave(); return result('failed', { code: 'icare_down', error: 'stopped before ✓: the Snapshot could not be read again – nothing approved' }); }
    if (!whole) log('pull', job.id, 'the Snapshot could not be read again before ✓ (the agent checked it)');
    const last = await readRows(page); if (!last || rowsFp(last.rows) !== fp) { await cross(); page.off('dialog', onDialog); await leave(); return result('cancelled', { code: 'changed', error: 'the i-CARE screen changed before ✓ (or i-CARE signed out) – nothing approved' }); }
    R = last;
    // the last question: is it still this case, pharmacy, items – and did the member agree to every row above 0?
    const gate = await call('icare_pull_gate', { id: job.id, fp, qty }, { waits: WAITS }).catch((e) => ({ ok: false, code: 'changed', why: 'Sarwa Chronic did not answer (' + String(e && e.message || e).slice(0, 60) + ')' }));
    if (!gate || gate.ok !== true) { await cross(); await shot('5 ✗ pressed'); page.off('dialog', onDialog); await leave(); return result(gate && gate.code === 'not_agreed' ? 'failed' : 'cancelled', { code: gate && gate.code || 'changed', error: 'stopped before ✓: ' + (gate && (gate.why || gate.error) || 'no answer') + ' – nothing approved' }); }
    // i-CARE's own rules (checkdispensedQty): whole numbers, 0 … prescribed, at least one above 0
    const bad = qty.findIndex((v, k) => !Number.isInteger(v) || v < 0 || v > (R.rows[k].max || R.rows[k].presc));
    if (bad >= 0 || !qty.some((v) => v > 0)) { await cross(); page.off('dialog', onDialog); await leave(); return result('failed', { code: 'qty', error: bad >= 0 ? 'quantity for "' + R.rows[bad].name.slice(0, 40) + '" must be 0 … ' + (R.rows[bad].max || R.rows[bad].presc) + ' – nothing approved' : 'every quantity is 0 – nothing approved' }); }
    const wrongQty = await typeQty(page, R, qty);
    await shot('5 quantities set');
    // (22b) ✓ only when i-CARE's screen shows exactly these quantities
    if (wrongQty) { await cross(); page.off('dialog', onDialog); await leave(); return result('failed', { code: 'qty', error: 'stopped before ✓: ' + wrongQty + ' – nothing approved' }); }
    await closeNotices(page);
    // (29b) a trial first: can ✓ be pressed at all? Nothing is sent by it. After that the press counts as done even when the page gives no answer to it –
    // the Snapshot decides, never “nothing approved” about a ✓ that may have gone through
    const OKB = 'input[type=image][src*="butt1"]', can = await R.f.click(OKB, { trial: true, timeout: 10000 }).then(() => true, () => false);
    if (!can) { const w = await coveredBy(R.f, OKB); await shot('no ✓ button'); page.off('dialog', onDialog); await leave(); return result('failed', { code: 'icare_layout', error: w ? 'i-CARE shows another window over ✓: “' + w.replace(/\d{6,}/g, '#') + '” – nothing approved' : 'the ✓ button was not found – nothing approved' }); }
    alive();
    // ✓ – once. From here the pull is never tried again by itself (never a second approval)
    const pressAt = localStamp(new Date(Date.now() - 2 * 60000));
    const popup = page.context().waitForEvent('page', { timeout: 45000 }).catch(() => null);
    pressed = true; await R.f.click(OKB, { timeout: 10000, noWaitAfter: true }).catch((e) => log('pull', job.id, '✓ gave no answer:', cleanErr(e).split('\n')[0].slice(0, 120)));
    log('pull', job.id, '✓ pressed');
    // 5. the answer: "Posted Prescription" + Ok = saved; the sign-in page = i-CARE had signed out (not saved); a rule message
    let ans5 = '', J5 = null;
    for (let i = 0; i < 60 && !ans5; i++) {
      await sleep(700); J5 = await jqi(page);
      if (J5 && /posted\s+prescription/i.test(J5.msg)) ans5 = 'saved';
      else if (J5 && /qty|quantit|cannot|none of the items|numeric/i.test(J5.msg)) ans5 = 'rule';
      else if (await findIn(page, () => !!document.querySelector('#WorkArea input[type=password]') || null)) ans5 = 'signedout';
    }
    if (ans5 === 'signedout') {
      await shot('6 i-CARE signed out'); page.off('dialog', onDialog); await leave();
      return result('failed', { code: 'unsaved', error: '✓ was pressed but i-CARE had signed out (the sign-in page came back) – NOT saved. Check the Snapshot before asking again.' });
    }
    // the EOB window i-CARE opens by itself (the reports server PDF)
    const pp = ans5 === 'saved' ? await popup : null;
    let eob = { pdf: '', why: '' };
    if (pp) {
      eob = await eobGet(page, pp.url()).catch(noEob);
      await pp.close().catch(() => { });
    }
    await shot(ans5 === 'saved' ? '6 approved' : ans5 === 'rule' ? '6 i-CARE refused' : '6 no answer');
    if (J5) await J5.f.click('[id^=jqi_state0_button]', { timeout: 5000 }).catch(() => { });
    page.off('dialog', onDialog);
    // 6. the truth: i-CARE's Snapshot – this pharmacy's approval since ✓, its SSNBR; the EOB by "Print" if the window failed
    // (27 Dec 2026) never an approval that was there before we started, also when it is only minutes old; every asked medicine gets the time to appear
    const before = new Set(pulledRows(sn.rows, '', '').map((x) => x.ssnbr)), fresh = (rows, code) => pulledRows(rows, code, pressAt).filter((x) => !before.has(x.ssnbr)), wanted = qty.filter((v) => v > 0).length;
    let mine = [];
    for (let i = 0; i < 4 && mine.length < wanted; i++) {
      const sn2 = await readSnapshot(page, job.member, m[2]).catch(() => ({ error: 'x' }));
      if (sn2 && Array.isArray(sn2.rows)) { const f = fresh(sn2.rows, job.code); if (f.length >= mine.length) mine = f; }   // a later, shorter answer never takes away what was seen
      if (mine.length < wanted) await sleep(4000);
    }
    // nothing on our pharmacy: is it on another one? (then a person cancels it in i-CARE and it is asked again)
    let wrong = [];
    if (!mine.length) { const sn3 = await readSnapshot(page, job.member, m[2]).catch(() => null); if (sn3 && Array.isArray(sn3.rows)) { wrong = fresh(sn3.rows, ''); mine = wrong.filter((x) => x.print.npcod === job.code); if (mine.length) wrong = []; } }
    const ssnbr = [...new Set(mine.map((x) => x.ssnbr))].join(' ');
    if (mine.length && !eob.pdf && eob.why !== 'blocked') eob = await eobByPrint(page, mine[0].print, mine[0].ssnbr).catch(noEob);
    await leave();
    if (wrong.length) return result('done', { code: 'wrong_pharmacy', qty, ssnbr: wrong[0].ssnbr, error: 'the approval went to provider ' + wrong[0].print.npcod + ' instead of ' + job.code });
    if (!mine.length && ans5 === 'rule') return result('failed', { code: 'refused', error: '✓ was pressed, i-CARE refused it (' + J5.msg.slice(0, 120) + ') and the Snapshot shows no new approval – nothing approved' });
    if (!mine.length) return result('done', { code: 'unconfirmed', qty, error: '✓ was pressed but the Snapshot shows no new approval for this pharmacy – check i-CARE by hand (never pulled again by itself)' });
    return result('done', { qty, ssnbr, seen: mine.map((x) => ({ item: x.item, qty: x.qty, st: x.st, ssnbr: x.ssnbr })), eob: eob.pdf, error: eob.pdf ? '' : eobNote(ssnbr, eob.why) });
  } catch (e) {
    const full = cleanErr(e), net = isNetErr(full), msg = !net && isPageErr(full) ? 'i-CARE did not answer on the screen' : full.replace(/\s+/g, ' ').slice(0, 200);
    page.off('dialog', onDialog);
    await shot('error', { raw: full.slice(0, 1500) }).catch(() => { }); await leave();
    // (22n) before ✓ and Sarwa Chronic not reachable: nothing was approved in i-CARE – 'net' is asked again by itself (3, 10, 30 min)
    return pressed ? result('done', { code: 'unconfirmed', error: '✓ was pressed, then: ' + msg + ' – check i-CARE and attach the EOB by hand' })
      : result('failed', { code: net ? 'net' : 'icare_down', error: net ? 'stopped before ✓ – nothing approved in i-CARE (Sarwa Chronic not reachable from the PC): ' + msg : msg + ' – nothing approved' });
  }
}
