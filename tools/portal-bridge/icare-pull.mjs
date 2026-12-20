// Sarwa Chronic – i-CARE approval pull, PILOT (20 Dec 2026, release 21a). Loaded by icare-bridge.mjs on the Chronic PC.
// The flow the team does by hand (docs/ICARE-ASSISTED-PULL.md): Enter Claim → Provider search → card → Next → "already
// prepared" → Yes → Posted Prescription → Submit → Medicines (Dispensed Qty) → ✓ → EOB.
// SAFETY
//   * ✓ is pressed ONLY when Sarwa Chronic says the agent pressed ✓ on THIS screen (same rows = same fingerprint), or when
//     the server says "auto" (after the 20-pull pilot AND the Admin switch). Once ✓ is pressed the pull is reported "done"
//     whatever happens next – it is never tried again (never a second approval).
//   * DRY RUN (the default): goes to the medicines screen, takes the pictures, presses ✗. Nothing is approved.
//   * Before anything: the member's Snapshot. An approval since the first day of the period (any pharmacy) = pull nothing
//     (partly dispensed members: the agent sees what is left instead).
//   * Anything unexpected before ✓ → the page is left (nothing stays in i-CARE before ✓, confirmed 20 Dec) and the pull fails
//     with the reason and the picture of the screen.
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();
export const OK_RE = /approve|accept|confirm|check|tick|\bok\b|save|valid/i;
export const NO_RE = /cancel|reject|close|delete|undo|back|remove/i;

// the fingerprint of the medicines screen (pure; tested): names + quantities, in order
export function rowsFp(rows) {
  let h = 0; for (const ch of JSON.stringify((rows || []).map((r) => [norm(r.name).toLowerCase(), +r.presc || 0, +r.claimed || 0, +r.qty || 0]))) h = (h * 31 + ch.codePointAt(0)) >>> 0;
  return 'r' + (rows || []).length + '-' + h.toString(36);
}
// already approved in this period? (pure; tested) – Snapshot meds with a date on/after the period's first day
export function approvedSince(meds, since) {
  const s = String(since || '').slice(0, 10); if (!s) return [];
  const iso = (d) => { const m = String(d || '').match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/); return m ? `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}` : String(d || '').slice(0, 10); };
  return (meds || []).filter((m) => iso(m.date) >= s);
}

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
// click the first visible element matching a test on its text / value / alt / title / src / onclick
async function clickBy(page, want, avoid) {
  const hit = await findIn(page, ({ w, a }) => {
    const W = new RegExp(w, 'i'), A = a ? new RegExp(a, 'i') : null;
    const els = [...document.querySelectorAll('button,input[type=button],input[type=submit],input[type=image],img[onclick],a,span[onclick],div[onclick],td[onclick]')].filter((e) => e.offsetParent !== null);
    for (const e of els) {
      const s = [e.innerText, e.value, e.alt, e.title, e.getAttribute('src'), e.getAttribute('onclick'), e.id, e.name].filter(Boolean).join(' ');
      if (W.test(s) && !(A && A.test(s))) { e.setAttribute('data-sc-click', '1'); return true; }
    }
    return false;
  }, { w: want.source, a: avoid ? avoid.source : '' });
  if (!hit) return false;
  await hit.f.click('[data-sc-click="1"]', { timeout: 10000 }); await hit.f.evaluate(() => document.querySelectorAll('[data-sc-click]').forEach((e) => e.removeAttribute('data-sc-click'))).catch(() => { });
  return true;
}
async function waitText(page, re, ms) { for (let t = 0; t < ms; t += 700) { const s = await textOf(page); if (re.test(s)) return s; await sleep(700); } return ''; }

// the medicines screen: the rows that have a quantity box (Dispensed Qty)
async function readRows(page) {
  const hit = await findIn(page, () => {
    const inputs = [...document.querySelectorAll('input[type=text],input:not([type])')].filter((e) => e.offsetParent !== null && /disp|qty|quant/i.test((e.name || '') + ' ' + (e.id || '')));
    if (!inputs.length) return null;
    return inputs.map((e, k) => {
      e.setAttribute('data-sc-row', String(k));
      const tr = e.closest('tr'); const cells = tr ? [...tr.children].map((td) => (td.innerText || '').replace(/\s+/g, ' ').trim()) : [];
      const name = cells.filter((c) => /[a-z]{3}/i.test(c)).sort((a, b) => b.length - a.length)[0] || '';
      const nums = cells.filter((c) => /^\d+(\.\d+)?$/.test(c)).map(Number);
      return { name: name.slice(0, 120), presc: nums[0] || 0, claimed: nums[1] || 0, qty: +e.value || 0 };
    });
  });
  return hit ? { f: hit.f, rows: hit.r } : null;
}

export async function runPull(page, job, h) {
  const { call, search, readSnapshot, snapshotRows, ICARE, alive, log } = h;
  const shot = async (step, extra = {}) => {
    alive();
    let pic = ''; try { pic = (await page.screenshot({ fullPage: true, type: 'png' })).toString('base64'); } catch { }
    let pg = null; for (const f of frames(page)) { const l = await layout(f); if (l && (l.buttons.length || l.fields.length)) { pg = l; if (f !== page.mainFrame()) break; } }
    return call('icare_pull_step', { id: job.id, step, pic, page: pg, ...extra });
  };
  const leave = async () => { await page.goto(ICARE + '/', { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => { }); };
  const result = (status, x = {}) => call('icare_pull_result', { id: job.id, status, ...x });
  let pressed = false;
  try {
    // 0. the Snapshot: approved already in this period?
    const html = await search(page, job.member);
    const m = html && typeof html === 'string' ? html.match(/AdministrativeInfo\.cfm\?indnbr=(\d+)&(?:amp;)?contnbr=(\d+)/i) : null;
    if (!m || m[1] !== job.member) { await shot('member not found'); await leave(); return result('failed', { error: 'the card was not found in i-CARE Patient Information' }); }
    const sn = await readSnapshot(page, job.member, m[2]);
    if (sn.error || sn.signedOut) { await leave(); return result('failed', { error: 'Snapshot not read: ' + String(sn.error || 'signed out').slice(0, 120) }); }
    const done = approvedSince(snapshotRows(sn.rows), job.since);
    if (done.length && job.mtype !== 'partial') { await leave(); return result('skipped', { error: 'i-CARE already has an approval in this period (' + done.length + ' medicine(s), since ' + job.since + ') – nothing pulled' }); }

    // 1. Enter Claim: provider (search by its i-CARE code), now, the reason, the card → Next
    await page.evaluate(() => window.ColdFusion.navigate('../Eligibility/Index.cfm?src=FC', 'WorkArea'));
    const f1 = await (async () => { for (let i = 0; i < 40; i++) { const x = await findIn(page, () => !!document.getElementById('IndNbr') && !!document.getElementById('txtProvider')); if (x) return x.f; await sleep(700); } return null; })();
    if (!f1) { await shot('enter claim did not open'); await leave(); return result('failed', { error: 'Enter Claim did not open' }); }
    await f1.click('img[alt="Search providers"]', { timeout: 15000 });
    const fs = await (async () => { for (let i = 0; i < 30; i++) { const x = await findIn(page, () => { const w = [...document.querySelectorAll('input[type=text]')].filter((e) => e.offsetParent !== null && /prov|code|name/i.test(e.name + e.id) && !/^(txtProvider|IndNbr|txtOTPCode|txtIQAMA|txtClmseq|MCN|PrescKey|txtFreshDeskID|TrxDate)$/i.test(e.id)); return w.length ? true : null; }); if (x) return x.f; await sleep(700); } return null; })();
    if (!fs) { await shot('provider search did not open'); await leave(); return result('failed', { error: 'Provider search did not open' }); }
    await fs.evaluate((code) => {
      const box = [...document.querySelectorAll('input[type=text]')].filter((e) => e.offsetParent !== null && /code/i.test(e.name + e.id) && !/^(txtProvider|IndNbr|txtOTPCode|txtIQAMA|txtClmseq|MCN|PrescKey|txtFreshDeskID|TrxDate)$/i.test(e.id))[0]
        || [...document.querySelectorAll('input[type=text]')].filter((e) => e.offsetParent !== null && /prov/i.test(e.name + e.id) && !/^(txtProvider|IndNbr|txtOTPCode|txtIQAMA|txtClmseq|MCN|PrescKey|txtFreshDeskID|TrxDate)$/i.test(e.id))[0];
      box.value = code; box.dispatchEvent(new Event('change', { bubbles: true }));
    }, job.code);
    await clickBy(page, /search|find|go\b/, /search providers|search\.gif|close/);
    // the result row with the code: its link sets the provider on Enter Claim
    let picked = false;
    for (let i = 0; i < 20 && !picked; i++) {
      await sleep(800);
      picked = !!(await findIn(page, (code) => {
        const rows = [...document.querySelectorAll('tr')].filter((tr) => tr.offsetParent !== null && new RegExp('\\b' + code.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\b', 'i').test(tr.innerText));
        if (rows.length !== 1) return null;
        const a = rows[0].querySelector('a,[onclick]') || rows[0]; a.click(); return true;
      }, job.code));
    }
    if (!picked) { await shot('provider not picked'); await leave(); return result('failed', { error: 'the pharmacy code ' + job.code + ' was not found (exactly once) in Provider search' }); }
    for (let i = 0; i < 10; i++) { const v = await f1.evaluate(() => document.getElementById('txtProviderId').value).catch(() => ''); if (v) break; await sleep(500); }
    const ok1 = await f1.evaluate(({ member }) => {
      const pid = document.getElementById('txtProviderId').value; if (!pid) return 'no provider';
      const now = new Date(), sel = (n, v) => { const s = document.querySelector('select[name=' + n + ']'); if (s) { s.value = String(v); s.dispatchEvent(new Event('change', { bubbles: true })); } };
      sel('hours', now.getHours()); sel('minutes', now.getMinutes());
      const r = document.querySelector('select[name=ddlReason]'); const o = r && [...r.options].find((x) => /prior\s*approval/i.test(x.text));
      if (!o) return 'no reason type "Prior Approval Reason"'; r.value = o.value; r.dispatchEvent(new Event('change', { bubbles: true }));
      const ind = document.getElementById('IndNbr'); ind.value = member; return '';
    }, { member: job.member });
    if (ok1) { await shot('enter claim'); await leave(); return result('failed', { error: 'Enter Claim: ' + ok1 }); }
    // the Reasons list fills from the server after the Reason Type
    let ok2 = 'no reason "IN Patient – Prior Approval"';
    for (let i = 0; i < 15 && ok2; i++) { await sleep(700); ok2 = await f1.evaluate(() => { const s = document.getElementById('getReasons'); const o = s && [...s.options].find((x) => /prior\s*approval/i.test(x.text)); if (!o) return 'no reason "IN Patient – Prior Approval"'; s.value = o.value; s.dispatchEvent(new Event('change', { bubbles: true })); return ''; }); }
    if (ok2) { await shot('enter claim'); await leave(); return result('failed', { error: 'Enter Claim: ' + ok2 }); }
    await shot('1 enter claim');
    let popMsg = '';
    page.once('dialog', async (d) => { popMsg = d.message().replace(/\d{6,}/g, '#').slice(0, 200); /already\s+prepared|dispense\s+it\s+now/i.test(d.message()) ? d.accept() : d.dismiss(); });
    await f1.click('#Submit', { timeout: 15000 });   // Next

    // 2. the "already prepared" pop-up (a browser box – answered above – or a window with Yes)
    const t2 = await waitText(page, /already\s+prepared|dispense\s+it\s+now|posted\s+prescription|dispensed\s+qty|not\s+eligible|error/i, 30000);
    if (/already\s+prepared|dispense\s+it\s+now/i.test(t2)) { await shot('2 pop-up'); await clickBy(page, /^\s*yes\s*$|\byes\b/, /no\b/); }
    else if (popMsg) await shot('2 pop-up answered: ' + popMsg.slice(0, 30));
    if (popMsg && !/already\s+prepared|dispense\s+it\s+now/i.test(popMsg)) { await leave(); return result('failed', { error: 'i-CARE said: ' + popMsg }); }
    if (/not\s+eligible/i.test(t2)) { await shot('not eligible'); await leave(); return result('failed', { error: 'i-CARE: the member is not eligible' }); }

    // 3. Posted Prescription → Submit
    const t3 = await waitText(page, /posted\s+prescription|dispensed\s+qty/i, 30000);
    if (!t3) { await shot('no posted prescription'); await leave(); return result('failed', { error: 'no Posted Prescription screen (nothing posted for this card?)' }); }
    if (/posted\s+prescription/i.test(t3) && !/dispensed\s+qty/i.test(t3)) { await shot('3 posted prescription'); await clickBy(page, /submit/, NO_RE); }

    // 4. the medicines: read the rows, show them to the agent
    let R = null; for (let i = 0; i < 40 && !(R && R.rows.length); i++) { await sleep(700); R = await readRows(page); }
    if (!R || !R.rows.length) { await shot('no medicines'); await leave(); return result('failed', { error: 'the medicines screen (Dispensed Qty) did not open' }); }
    const fp = rowsFp(R.rows);
    await shot('4 medicines', { rows: R.rows, fp });
    if (job.dry) {   // DRY RUN: ✗, never ✓
      const x = await clickBy(page, NO_RE, OK_RE); await sleep(1500); await shot('5 dry run – ✗ pressed'); await leave();
      return result('skipped', { error: 'dry run – ' + (x ? '✗ pressed' : 'left the screen') + ', nothing approved' });
    }
    let qty = R.rows.map((r) => r.qty);
    if (!job.auto) {   // wait for the agent's ✓ / cancel in Sarwa Chronic
      let st = 'waiting', ans = null;
      for (let t = 0; t < (job.waitMin + 1) * 60000 && st === 'waiting'; t += 3000) { alive(); await sleep(3000); ans = await call('icare_pull_poll', { id: job.id }).catch(() => ({ status: 'waiting' })); st = ans.status; }
      if (st !== 'approved' || !ans || ans.fp !== fp || !Array.isArray(ans.qty) || ans.qty.length !== R.rows.length) {
        await clickBy(page, NO_RE, OK_RE); await sleep(1000); await shot('5 ✗ pressed'); await leave();
        return result('cancelled', { error: st === 'approved' ? 'the screen changed – nothing approved' : st === 'cancel' ? 'cancelled by the agent / no answer in time – ✗ pressed' : 'no answer – ✗ pressed' });
      }
      qty = ans.qty;
      const again = await readRows(page); if (!again || rowsFp(again.rows) !== fp) { await clickBy(page, NO_RE, OK_RE); await leave(); return result('cancelled', { error: 'the i-CARE screen changed while waiting – ✗ pressed' }); }
      R = again;
    }
    await R.f.evaluate((q) => { q.forEach((v, k) => { const e = document.querySelector('[data-sc-row="' + k + '"]'); if (e) { e.value = String(v); e.dispatchEvent(new Event('change', { bubbles: true })); e.dispatchEvent(new Event('blur', { bubbles: true })); } }); }, qty);
    await shot('5 quantities set');
    // ✓ – once. From here the pull is "done" whatever happens (never a second approval)
    const popup = page.context().waitForEvent('page', { timeout: 60000 }).catch(() => null);
    pressed = await clickBy(page, OK_RE, NO_RE);
    if (!pressed) { await shot('no ✓ button'); await leave(); return result('failed', { error: 'the ✓ button was not found – nothing approved' }); }
    log('pull', job.id, '✓ pressed');
    // 5. the EOB: a new window (PDF) or the screen itself; the approval number
    let eob = '', ssnbr = '';
    const t5 = await waitText(page, /ssnbr|explanation\s+of\s+benefits/i, 45000);
    ssnbr = ((t5.match(/SSNBR\D{0,20}(\d{4,})/i) || t5.match(/approval\s*(?:no|number|#)\D{0,10}(\d{4,})/i) || [])[1]) || '';
    const pp = await popup;
    if (pp) {
      await pp.waitForLoadState('load', { timeout: 60000 }).catch(() => { });
      eob = await pp.evaluate(async () => { try { const b = new Uint8Array(await (await fetch(location.href, { credentials: 'include' })).arrayBuffer()); let s = ''; for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000)); return s.startsWith('%PDF') ? btoa(s) : ''; } catch { return ''; } }).catch(() => '');
      if (!ssnbr) ssnbr = ((norm(await pp.evaluate(() => document.body ? document.body.innerText : '').catch(() => '')).match(/SSNBR\D{0,20}(\d{4,})/i) || [])[1]) || '';
      await pp.close().catch(() => { });
    }
    await shot('6 approved');
    await leave();
    return result('done', { ssnbr, eob, error: eob ? '' : 'approved in i-CARE – the EOB PDF was not saved, attach it by hand' });
  } catch (e) {
    const msg = String(e && e.message || e).replace(/\d{6,}/g, '#').slice(0, 200);
    await shot('error').catch(() => { }); await leave();
    return pressed ? result('done', { error: '✓ was pressed, then: ' + msg + ' – check i-CARE and attach the EOB by hand' }) : result('failed', { error: msg });
  }
}
