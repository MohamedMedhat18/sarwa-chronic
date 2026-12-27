// Regression tests for real failures (run: node tests/regressions.mjs). No network, no member data: synthetic texts only.
// The functions are taken from the app (index.html) and the bridge (tools/portal-bridge/bridge.mjs) as they are written there.
import fs from 'node:fs'; import crypto from 'node:crypto'; import path from 'node:path'; import { fileURLToPath } from 'node:url';
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const app = fs.readFileSync(path.join(root, 'index.html'), 'utf8'), bridge = fs.readFileSync(path.join(root, 'tools/portal-bridge/bridge.mjs'), 'utf8');
// the source of one top-level declaration: "const X = ...;" (one line) or "function X(...) { ... }" (to its closing brace)
function grab(src, name) {
  let i = src.search(new RegExp('^(?:async )?function ' + name + '\\b', 'm'));
  if (i >= 0) { let p = 0, k = src.indexOf('(', i); for (; k < src.length; k++) { if (src[k] === '(') p++; else if (src[k] === ')' && --p === 0) break; } let d = 0, j = src.indexOf('{', k); for (; j < src.length; j++) { if (src[j] === '{') d++; else if (src[j] === '}' && --d === 0) break; } return src.slice(i, j + 1); }
  i = src.search(new RegExp('^const ' + name + '\\b', 'm')); if (i < 0) throw new Error('not found: ' + name);
  let d = 0, j = i; for (; j < src.length; j++) { const c = src[j]; if ('([{'.includes(c)) d++; else if (')]}'.includes(c)) d--; else if (c === ';' && d === 0) break; } return src.slice(i, j + 1);
}
const load = (src, names, extra = '') => new Function(extra + names.map((n) => grab(src, n)).join('\n') + '\nreturn {' + names.join(',') + '};')();
let pass = 0, fail = 0; const ok = (c, m) => { if (c) pass++; else { fail++; console.log('FAIL ', m); } };

// ---- CHR-000917 / CHR-000850: Call Center Team Comment over 1000 bytes (ORA-12899) ----
const A = load(app, ['MCC_COMMENT_MAX', 'portalBytes', 'MCC_BOILER', 'mccShorten', 'portalFinalConflict', 'confirmOtherTicketNo'], 'let __c = []; const confirm = (m) => { __c.push(m); return false; };\n');
const B = load(bridge, ['MCC_COMMENT_MAX', 'mccCommentBytes']);
// the real case: 903 characters, 13 new lines, 1287 UTF-8 bytes -> the portal counted 1300
const ar = 'دواء ', real = (ar.repeat(176) + 'x'.repeat(11) + '\n'.repeat(13)).slice(0, 903);
const utf8 = Buffer.byteLength(real, 'utf8'), nl = (real.match(/\n/g) || []).length;
ok(A.portalBytes(real) === utf8 + nl, 'app counts a new line as 2 bytes (CRLF)');
ok(B.mccCommentBytes(real) === A.portalBytes(real), 'bridge and app count the same');
ok(A.portalBytes('أ'.repeat(10) + '\n' + 'b') === 23, 'Arabic letter = 2 bytes, new line = 2, ASCII = 1');
ok(A.MCC_COMMENT_MAX === 1000 && B.MCC_COMMENT_MAX === 1000, 'the limit is 1000 bytes in both');
ok(A.portalBytes(real) > 1000, 'a 903-character Arabic comment is over the limit (as on the portal)');
const letter = ['السادة / شريكنا الموقر', 'تحية طيبة وبعد،،،', '',
  'بالإشارة إلى طلب الموافقة على الأدوية الشهرية المقدم للعضو / TEST MEMBER – رقم الكارت 99999999 (رقم التذكرة CHR-000001)، نحيط سيادتكم علماً بأنه بعد المراجعة الطبية تم اتخاذ القرار التالي:',
  '', 'أولاً: الأدوية المعتمدة', 'يمكن صرف الأدوية التالية بدءاً من 01/12/2026 وحتى 30/11/2027 وفقاً للجدول التالي:',
  '1 TESTMED A 10 mg 30 Tabs 1 × 1 يومياً', '2 TESTMED B 20 mg 30 Caps 1 × 1 يومياً', 'ثانياً: الأصناف غير المغطاة تأمينياً', 'TESTMED C: صنف غير مغطى تأمينياً', '', 'وتفضلوا بقبول فائق الاحترام', 'فريق الأدوية المزمنة'].join('\n');
const short = A.mccShorten(letter);
ok(!/السادة|تحية طيبة|بالإشارة|وتفضلوا|فريق الأدوية/.test(short), 'Shorten drops greeting, reference and closing');
ok(/TESTMED A/.test(short) && /TESTMED B/.test(short) && /غير مغطى/.test(short) && /الأدوية المعتمدة/.test(short), 'Shorten keeps the decision and every item');
ok(A.portalBytes(short) < A.portalBytes(letter) && A.portalBytes(short) <= 1000, 'Shorten brings the letter under 1000 bytes (' + A.portalBytes(letter) + ' -> ' + A.portalBytes(short) + ')');
// the bridge refuses before touching the portal
ok(/if \(bytes > MCC_COMMENT_MAX\) return \{ result: 'error'/.test(bridge) && bridge.indexOf('mccCommentBytes(job.message)') < bridge.indexOf("apex.item('P6_COMMENT')"), 'bridge checks the size before filling the Team Status form');

// ---- CHR-000898: a decision on a request already decided on the portal ----
ok(A.portalFinalConflict('the request is already Rejected on the portal'), 'recognises "already Rejected on the portal"');
ok(A.portalFinalConflict('Not posted: request 1 is already Partially approved on the portal – decided by X'), 'recognises the new message');
ok(!A.portalFinalConflict('status changed on the portal to Rejected') && !A.portalFinalConflict('portal refused the request page'), 'other refusals keep Try again');
ok(/if \(decision !== 'Message' && PORTAL_FINAL\.includes\(\+t\.portal\.statusCode\)\)/.test(grab(app, 'queuePortal')), 'the app checks a decided request BEFORE queuing');
const srv = fs.readFileSync(path.join(root, 'supabase/functions/portal/index.ts'), 'utf8');
ok(/async function conflictWhy/.test(srv) && /Try again cannot help/.test(srv), 'the server explains who decided and that Try again cannot help');
ok(/ORA-12899/.test(srv) && /Too long for the portal/.test(srv), 'the server turns ORA-12899 into words');
ok(/one alert per reply/.test(srv), 'one admin alert per failed reply');

// ---- a reply that names another ticket (CHR-000917's text named CHR-000908) ----
const t = { no: 'CHR-000917', mergedFrom: [], mergedInto: '' };
ok(A.confirmOtherTicketNo(t, 'رقم التذكرة CHR-000917') === true, 'own ticket number: no question');
ok(A.confirmOtherTicketNo(t, 'رقم التذكرة CHR-000908') === false, 'another ticket number: asks first (and stops when answered No)');
ok(A.confirmOtherTicketNo({ no: 'CHR-000917', mergedFrom: ['CHR-000908'] }, 'CHR-000908') === true, 'a merged ticket number is fine');

// ---- the same letter twice to the member (Message, then Approved with the same text: 5 times on 26 Nov) ----
const qp = grab(app, 'queuePortal'), cst = grab(app, 'confirmSameText');
ok(/return 'decision-only'/.test(cst) && /decision === 'Approved' && m\.decision === 'Message'/.test(cst), 'same text: "decision only" is offered for Approved after a Message');
ok(/if \(same === 'decision-only'\) text = ''/.test(qp) && qp.indexOf("same === 'decision-only'") < qp.indexOf('const html = textToHtml'), 'decision only posts no text (set before the job is built)');
// ---- 14 minutes of "login page not recognised" with no clue (26 Nov) ----
ok(/login page not recognised – \$\{what\}/.test(bridge) && /document\.title/.test(bridge), 'the bridge says what the portal showed instead of the sign-in form');
ok(/async function healthHtml/.test(srv) && /new_error_kind/.test(srv), 'daily health section + alert for a new kind of error');

// ---- CHR-000917 re-post: "Partially_Approved_Rejected" on the portal vs "Partially Approved Rejected" in the job ----
const K = load(bridge, ['mccStatusKey']);
ok(K.mccStatusKey('Partially_Approved_Rejected') === K.mccStatusKey('Partially Approved Rejected'), 'underscores and spaces are the same team status');
ok(K.mccStatusKey('Approved') !== K.mccStatusKey('Partially Approved Rejected'), 'different statuses stay different');
const sm = grab(bridge, 'submitMcc');
ok(/mccStatusKey\(l\['Team Action Status'\]\) === mccStatusKey\(job\.teamStatus\)/.test(sm), 'the Team Status submit compares statuses with mccStatusKey');
ok(/tl1\.filter\(mine\)\.length > before/.test(sm) && !/known\.has\(mccLineIdOf/.test(sm), 'confirmed by one more matching line (day-only dates make identical lines share an id)');
ok(/mcc_double_team_line/.test(srv), 'the server flags the same team decision twice on a Timeline');

// ---- CHR-001014: the signature phone became the member card; the subject's "-<card no.>" was skipped (28 Nov) ----
// synthetic numbers only (99xxxxxx / 5999xxxx), the shapes of the real cases
const C = load(app, ['normDigits', 'CARD_W', 'CARD_SRC', 'CARD_PHONE_BEFORE', 'CARD_NOT_BEFORE', 'CARD_YES_BEFORE', 'cardIsDate', 'cardCandidates', 'CARD_STATUS', 'sameName', 'memberVerdict', 'monthsSpan']);
const top = (parts, ctx) => (C.cardCandidates(parts, ctx)[0] || {}).no || '';
const sig = 'Regards,\nDr. Test\nMedical Officer\nT +20 2 99110008   Star M +201148555944\nM +201009593048';
ok(top([{ src: 'subject', text: 'NS-TESTCO-SOMEONE-59809478' }, { src: 'body', text: 'Please approve.\n' + sig }]) === '59809478', 'the subject ID after "-" wins over the signature phone');
ok(!C.cardCandidates([{ src: 'body', text: sig }]).some(c => c.no === '99110008'), 'an office phone in a signature is never a candidate');
ok(!C.cardCandidates([{ src: 'body', text: 'Tel: 25778724 / Mobile 01012345678' }]).length, '"Tel:" numbers are dropped');
ok(top([{ src: 'subject', text: 'FW: GR2892 - Test Alley - Chronic List - Policy 10303733' }]) === '', 'a policy number is not taken as the card');
ok(top([{ src: 'subject', text: 'TICKET/377056 #Testco 50048670# Chronic Renewal' }], { notMember: new Set(['50048670']) }) === '', 'a known contract number is never a card');
ok(top([{ src: 'subject', text: 'test delta || -10100144-1-10300140-1 || chronic || TEST NAME CN#59422481' }]) === '59422481', '"CN#" beats a policy-style number');
ok(top([{ src: 'subject', text: 'طلب علاج شهري رقم الكارنيه ٥٩٨٠٩٤٧٨' }]) === '59809478', 'Arabic digits and "رقم الكارنيه" are read');
ok(top([{ src: 'body', text: 'member id 14879295 please' }]) === '14879295', 'an ID that does not start with 5 is still accepted');
ok(top([{ src: 'subject', text: 'RE: Testco approval -59874285 Some Name' }]) === '59874285', '"approval -<card>" is still a card (CHR-000154)');
ok(top([{ src: 'body', text: 'Approval No. 12345678' }]) === '' && top([{ src: 'body', text: 'رقم الطلب 12345678' }]) === '', '"Approval No." / "رقم الطلب" numbers are not cards');
ok(top([{ src: 'body', text: 'date 20261127 and 27112026' }]) === '', 'dates are not cards');
ok(top([{ src: 'body', text: 'total 12345678 EGP' }]) === '', 'amounts are not cards');
const known = new Map([['59809478', { name: 'TEST MEMBER ONE', holder: 'Testco Metal', contract: '59990001' }]]);
const many = C.cardCandidates([{ src: 'body', text: 'card 59811111 or 59809478' }, { src: 'form', text: '59809478' }], { known });
ok(many[0].no === '59809478' && many.length === 2 && many[0].conf === 'high', 'several numbers: the one on the form and in the GlobeMed files ranks first');
ok(!C.cardCandidates([{ src: 'body', text: '59811111' }], { ignore: new Set(['59811111']) }).length, 'a number the team corrected away for this sender is ignored');
// verdicts
const ctx = { known, notMember: new Set(['59990001']) };
const vOf = (card, parts, x) => C.memberVerdict(card, C.cardCandidates(parts, ctx), ctx, x);
ok(vOf('59809478', [{ src: 'subject', text: 'X-59809478' }, { src: 'form', text: '59809478' }]).status === 'verified', 'subject + form + GlobeMed = Verified');
ok(vOf('59809478', [{ src: 'form', text: '59809478' }], { formName: 'Other Person Name' }).status === 'mismatch', 'a different name on the form = Mismatch');
ok(vOf('59809478', [{ src: 'form', text: '59809478' }], { formName: 'Test Member One' }).status === 'verified', 'same name = Verified');
ok(vOf('99110008', [{ src: 'subject', text: 'X-59809478' }, { src: 'body', text: '99110008' }]).status === 'mismatch', 'saved phone number while a known member is in the subject = Mismatch with the better one');
ok(vOf('59990001', []).status === 'mismatch', 'a contract number saved as the card = Mismatch');
ok(vOf('', []).status === 'notfound', 'no number anywhere = Not found');
ok(vOf('59809478', [{ src: 'subject', text: 'X-59809478' }]).status === 'review', 'one source and nothing confirming = Needs review');
ok(vOf('59809478', [{ src: 'subject', text: 'TESTCO METAL-59809478' }], { text: 'TESTCO METAL-59809478' }).status === 'verified', 'the company named in the request = Verified');
ok(vOf('59809478', [], { confirmed: 'Agent' }).status === 'verified', 'a person confirmed it = Verified');
// Till renewal date: whole months
ok(C.monthsSpan('2026-11-01', '2027-03-31') === 5 && C.monthsSpan('2026-11-18', '2027-03-17') === 4 && C.monthsSpan('2026-11-18', '2027-03-31') === 5, 'months until the renewal date');
const cv = grab(app, 'computeValidation');
ok(/till \? V\.renewalTo : addMonths\(from, months\)/.test(cv), '"Till renewal date" ends on the contract expiry');
ok(/if \(!cardOk\(CARD\) && !V\.mismatch\) return toast/.test(grab(app, 'validationDialog')), 'the validation cannot be saved without a verified card');
ok(/cardGate\(t, go\)/.test(grab(app, 'decisionDialog')) && /cardGate\(t, go\)/.test(grab(app, 'portalDecisionDialog')), 'Approved / Partial / Rejected need a verified card (email and Portal)');
ok(/Starting day must be/.test(grab(app, 'validationDialog')), 'a start on another day than the contract day is flagged');

// ---- first monthly treatment in a contract: starting day 01 + edge cases (28 Nov 2026) ----
const S = load(app, ['pad', 'dmy', 'daysIn', 'isoOf', 'cycleStart', 'startSuggest']);
const ex = S.startSuggest({ day: 1, first: true, req: '2026-12-10', exp: '2027-01-05', eff: '2026-01-06' });
ok(ex.start === '2026-12-01' && ex.notes.some(n => /starting day must be 01/.test(n)) && !ex.warns.length, 'your example: expiry 05/01/2027, request 10/12/2026 → 01/12/2026, "starting day must be 01"');
ok(S.startSuggest({ day: 18, req: '2026-11-20', eff: '2026-02-18', exp: '2027-02-18' }).start === '2026-11-18', 'existing standard day 18 → current cycle 18/11');
ok(S.startSuggest({ day: 1, first: true, req: '2026-02-20', eff: '2026-02-18', exp: '2027-02-17' }).start === '2026-03-01', 'contract starts mid-month → the next 1st (never before the contract)');
ok(S.startSuggest({ day: 1, req: '2026-06-20', eff: '2026-01-01', elig: '2026-06-15', exp: '2026-12-31' }).start === '2026-07-01', 'member joined mid-year → the first cycle after the eligibility date');
const last = S.startSuggest({ day: 1, req: '2027-01-02', eff: '2026-01-06', exp: '2027-01-05' });
ok(last.start === '2027-01-01' && last.warns.some(w => /ends 05\/01\/2027/.test(w)), 'last month before expiry → warning, the renewal adds the next cycle');
ok(S.startSuggest({ day: 1, req: '2026-12-10' }).warns.some(w => /not known/.test(w)), 'unknown contract dates → warning, nothing guessed');
ok(S.startSuggest({ day: 1, req: '2027-02-10', exp: '2027-01-05', eff: '2026-01-06' }).warns.some(w => /before this start/.test(w)), 'a start after the expiry → no approval without the renewal');
ok(S.startSuggest({ day: 31, req: '2026-11-30', eff: '2026-01-01', exp: '2027-01-01' }).start === '2026-11-30', 'day 31 in a 30-day month = its last day (30/11)');
const CD = load(app, ['contractDay'], "const DB = { settings: { contractDays: { '1111': 5 } } }; const CARDS = { contracts: new Map([['2222', { start_day: 18, day_share: 0.9, members: 1 }]]) }; const holderDay = h => h === 'Old Holder' ? { day: 10, manual: false } : null;\n");
ok(CD.contractDay('3333', 'New Holder').firstTime && CD.contractDay('3333', 'New Holder').day === 1, 'no monthly treatment in the contract or holder → first one on 01');
ok(CD.contractDay('2222', 'New Holder').day === 18 && !CD.contractDay('2222', '').firstTime, 'one member already on day 18 → 18 for everyone after');
ok(CD.contractDay('3333', 'Old Holder').day === 10, 'new contract number of a holder with earlier treatment (renewal) → the holder day');
ok(CD.contractDay('1111', 'Old Holder').day === 5 && CD.contractDay('1111', '').manual, 'a day set by the team wins');
ok(/Starting day of the monthly dispensing/.test(grab(app, 'decisionEmail')), 'the reply names the starting day');

// ---- i-CARE reader (28 Nov 2026): parsers on synthetic copies of the real layouts (positions real, member data replaced) ----
const P = await import(new URL('../tools/portal-bridge/icare-parse.mjs', import.meta.url));
const covItems = JSON.parse(fs.readFileSync(path.join(root, 'tests/fixtures/icare-coverage-items.json'), 'utf8'));
const cov = P.parseCoverage(covItems);
ok(!cov.problems.length && cov.limits.length === 3, 'coverage report: 3 limit rows, no problem');
const [aml, drc, dv] = cov.limits;
ok(aml.level === 'AML' && aml.limit === 70000 && aml.used === 12345.678 && aml.balance === 57654.322, 'AML: limit, used and balance in the right columns');
ok(drc.level === 'Disease Related Condition' && drc.desc === 'Exception cases - Egypt' && drc.pool === 'Pool DRC' && drc.limit === 150000 && drc.balance === 88500, 'DRC pool row: two-line level, the red "Pool DRC" kept with its own row');
ok(dv.desc === 'Doctors Visit' && dv.perTransaction && dv.limit === 300 && dv.used === null, 'Doctors Visit: per transaction');
ok(cov.cover.beneficiary === '59999999' && cov.cover.effective === '01/04/2026' && cov.cover.expiry === '01/04/2027' && cov.cover.eligibility === '01/04/2026', 'coverage report: beneficiary, contract dates, eligibility');
ok(cov.cover.conditions.includes('Chronic related conditions - Egypt') && cov.cover.benefits.some(b => /copayment/i.test(b)), 'coverage report: disease conditions and restrictions');
// a limits table with many rows (synthetic: the same columns, 12 rows)
const lvl = covItems.find(i => i.s.trim() === 'Level'); const hdr = covItems.filter(i => i.page === lvl.page && Math.abs(i.y - lvl.y) < 3 && ['Level', 'Description', 'Curr', 'Financial Limit', 'Used', 'Balance'].includes(i.s.trim()));
const X = Object.fromEntries(hdr.map(h => [h.s.trim(), h.x])), Y = hdr[0].y, pg = hdr[0].page;
const manyRows = [...hdr]; for (let i = 0; i < 12; i++) { const y = Y - 20 - i * 14; manyRows.push({ page: pg, x: X.Level, y, s: 'Sub Category' }, { page: pg, x: X.Description, y, s: 'Test item ' + i }, { page: pg, x: X.Curr, y, s: 'EGP' }, { page: pg, x: X['Financial Limit'] + 10, y, s: (1000 + i) + '.000' }, { page: pg, x: X.Used + 10, y, s: (100 + i) + '.000' }, { page: pg, x: X.Balance + 10, y, s: (900) + '.000' }); }
manyRows.push({ page: pg, x: 40, y: 200, s: 'COVERAGE DESCRIPTION' }, { page: pg, x: 40, y: 190, s: '- Beneficiary Number: 59999999' });
const mr = P.parseCoverage(manyRows);
ok(mr.limits.length === 12 && mr.limits[11].desc === 'Test item 11' && mr.limits[11].limit === 1011 && mr.limits.every(l => l.balance === 900), 'a limits table with 12 rows: every row, every column');
// a level printed once for a group of rows (first run: "Disease Related Condition" over 3 conditions) – the rows below take it
const grp = [...hdr]; ['Disease Related Condition', '', ''].forEach((lv, i) => { const y = Y - 20 - i * 14; if (lv) grp.push({ page: pg, x: X.Level, y, s: lv }); grp.push({ page: pg, x: X.Description, y, s: 'Condition ' + i }, { page: pg, x: X.Curr, y, s: 'EGP' }, { page: pg, x: X['Financial Limit'] + 10, y, s: '1000.000' }, { page: pg, x: X.Used + 10, y, s: '10.000' }, { page: pg, x: X.Balance + 10, y, s: '990.000' }); });
grp.push({ page: pg, x: 40, y: 200, s: 'COVERAGE DESCRIPTION' });
const gr = P.parseCoverage(grp);
ok(gr.limits.length === 3 && gr.limits.every(l => l.level === 'Disease Related Condition') && !gr.problems.length, 'a level printed once for a group: every row of the group gets it, no "could not be read"');
// first run: a grouped report (two-line group level, a four-line description, pool, per transaction) – limits area only
const gItems = JSON.parse(fs.readFileSync(path.join(root, 'tests/fixtures/icare-limits-grouped.json'), 'utf8')); gItems.push({ page: 1, x: 40, y: 700, s: 'COVERAGE DESCRIPTION' });
const gp = P.parseCoverage(gItems);
ok(!gp.problems.length && gp.limits.length === 8 && gp.limits.filter(l => l.level === 'Disease Related Condition').length === 3, 'grouped report: 8 rows, a two-line group level on all 3 rows of its group');
ok(/Medical \/ Legal abortion \/ Miscarriage$/.test(gp.limits[4].desc) && gp.limits[5].pool === 'Pool DRC' && gp.limits[7].perTransaction && gp.limits[7].curr === 'EGP', 'grouped report: every line of a long description, the pool on its own row, no page number in Curr');
// the table goes on to the next page: rows there are read, the next page's header block (member name) is not
const cont = gItems.map(x => ({ ...x })); for (const x of cont) if (x.y < 140 && x.y > 100) { x.page = 2; x.y += 400; }
cont.push({ page: 2, x: 120, y: 651, s: 'TEST MEMBER NAME' }, { page: 2, x: 52, y: 651, s: 'Beneficiary :' }, { page: 2, x: 120, y: 669, s: 'TESTCO' }, { page: 2, x: 52, y: 669, s: 'Contract:' }, { page: 1, x: 297, y: 65, s: '1 / 2' });
const cp = P.parseCoverage(cont);
ok(cp.limits.length === 8 && cp.limits[7].desc === 'Doctors Visit' && !cp.limits.some(l => /TEST MEMBER|TESTCO/.test(l.desc + l.level)), 'a table that goes on to the next page: its rows are read, the page header (member name) is not');
// "Combined POOL DRC Limitation for: …" is a description, not the pool marker (CHR-001032, first run)
const pl = gItems.map(x => ({ ...x })); const cmb = pl.find(x => x.s.trim() === 'Combined DRC Limitation for:'); cmb.s = 'Combined POOL DRC Limitation';
const plr = P.parseCoverage(pl).limits[4];
ok(/^Combined POOL DRC Limitation • Normal delivery/.test(plr.desc) && plr.pool === '', 'a description with the word POOL stays whole; only the separate "Pool DRC" label is the pool');
// the report that comes back empty (the i-CARE link expired / another session): no table, no beneficiary → nothing saved
const empty = P.parseCoverage([{ page: 1, x: 300, y: 740, s: 'COVERAGE DESCRIPTION' }, { page: 1, x: 40, y: 700, s: 'Contract:' }]);
ok(empty.problems.includes('limits table not found') && empty.cover.beneficiary === '', 'empty report: "limits table not found", no beneficiary');
ok(/C\.cover\.beneficiary !== member/.test(fs.readFileSync(path.join(root, 'tools/portal-bridge/icare-bridge.mjs'), 'utf8')), 'the reader checks the report belongs to the member (else retries / "Not available")');
const adm = P.parseAdmin(JSON.parse(fs.readFileSync(path.join(root, 'tests/fixtures/icare-admin-rows.json'), 'utf8')));
ok(!adm.missing.length && adm.admin.name === 'TEST MEMBER ONE' && adm.admin.individual === '59999999' && adm.admin.contract === '59990001' && adm.admin.expiry === '01/04/2027' && adm.admin.start === '01/04/2026' && adm.admin.gr === 'No', 'Administrative Info: every label ("Contract Expiey Date" spelling included)');
ok(adm.dependants.length === 1 && adm.dependants[0]['Adherent Eligibility Date'] === '01/04/2026 - Active' && adm.exclusions.length === 1 && adm.exclusions[0]['Max per Year'] === '5000' && adm.notes === '', 'Administrative Info: dependants, exclusions, no notes');
ok(P.parseAdmin([['Something else', 'x']]).missing.includes('name'), 'a page without the usual labels → "layout changed", nothing guessed');
const rd = fs.readFileSync(path.join(root, 'tools/portal-bridge/icare-bridge.mjs'), 'utf8');
ok(/SignedOut && k === 0\) \{ log\(job\.ticket, 'signed out – signing in again'\); await signIn\(page\)/.test(rd), 'signed out → signs in again once per job');
ok(rd.includes("throw new Blocked('i-CARE did not accept the sign-in") && /s\.pw && REFUSED_RE\.test/.test(rd) && /process\.exit\(10\)/.test(rd), 'sign-in really refused (form + error message) → stop + health alert (one try per hour, no lockout)');
ok(/AbortSignal\.timeout\(90000\)/.test(rd) && /health\('unreachable'/.test(rd), 'a timeout → "unreachable" health, the job is given out again later');
ok(/const safe = \(s\) => norm\(s\)\.replace\(\/\\d\{6,\}\/g, '#'\)/.test(rd) && !/console\.log\([^)]*admin\.name/.test(rd), 'no member numbers or names in the reader log');
ok(/if \(admin\.individual !== member\) return \{ error: 'the details belong to another member/.test(srv) && /icare_config'\)\)\.off === true/.test(srv), 'server: saves only the asked member; kill switch');

// ---- limits (28 Nov 2026): the chronic limit is ONE combined line for chronic + pre-existing; dental / sight / other DRC lines
// are not chronic; no combined line = up to AML (CHR-001044 / CHR-001063 showed dental / sight lines as "Chronic") ----
const LM = load(app, ['esc', 'limitKind', 'LIMIT_LABEL', 'limitName', 'chronicLimit', 'limitLevel', 'fmtEgp', 'limitStatus', 'limitCoverage', 'limitReplyHtml', 'confirmLimitContradiction'], "let __asked = []; const confirm = m => { __asked.push(m); return false; }; const fmtDate = x => String(x || ''); const __get = () => __asked;\n");
const L = (level, desc, limit, used, balance, perTransaction) => ({ level, desc, limit, used, balance, perTransaction: !!perTransaction });
const ex30 = [L('AML', 'Annual Maximum Limit', 120000, 6717.272, 113282.728), L('Sub Category', 'Dental', 500, 0, 500), L('Disease Related Condition', 'Combined DRC Limitation for: • Chronic related conditions - Egypt • Pre-existing conditions - Egypt', 30000, 5791.912, 24208.088), L('Disease Related Condition', 'Dental related conditions', 500, 0, 500), L('Sub Category', 'Doctors Visit', 300, null, null, true)];
const c30 = LM.chronicLimit(ex30);
ok(c30.kind === 'combined' && c30.limit === 30000 && c30.effective === 24208.088 && LM.limitKind(ex30[3]) === 'dental_drc', 'the 30,000 report: the combined line is the chronic limit (24,208.088 left); "Dental related conditions" is dental');
ok(/^Chronic & Pre-existing limit – • Chronic related conditions/.test(LM.limitName(ex30[2])) && LM.limitName(ex30[3]) === 'Dental – related conditions', 'names: "Chronic & Pre-existing limit – …", "Dental – related conditions"');
const ex125 = [L('AML', 'Annual Maximum Limit', 125000, 88694.1, 36305.9), L('Sub Category', 'Dental', 1500, 0, 1500), L('Sub Category', 'Optical', 950, 0, 950), L('Disease Related Condition', 'Dental related conditions', 1500, 0, 1500), L('Disease Related Condition', 'Sight related conditions', 950, 0, 950), L('Sub Category', 'Doctors Visit', 300, null, null, true)];
const c125 = LM.chronicLimit(ex125), s125 = LM.limitStatus({ limits: ex125 });
ok(c125.kind === 'aml' && c125.effective === 36305.9 && s125.some(([k, x]) => /covered up to AML, balance = AML balance \(36,305\.9\)/.test(x)), 'the 125,000 report (CHR-001044): no combined line → "covered up to AML", balance 36,305.9');
ok(!s125.some(([, x]) => /Chronic.*(almost|used:)|DRC/i.test(x)) && LM.limitName(ex125[4]) === 'Optical – related conditions', 'CHR-001044: no "Chronic (DRC) almost used" for the dental / sight lines any more');
const ex1063 = [L('AML', 'Annual Maximum Limit', 100000, 20000, 80000), L('Disease Related Condition', 'Dental related conditions', 1000, 0, 1000), L('Disease Related Condition', 'Sight related conditions', 400, 92, 308)];
ok(LM.chronicLimit(ex1063).kind === 'aml' && LM.chronicLimit(ex1063).effective === 80000, 'CHR-001063: dental / sight DRC lines are not the chronic limit → up to AML');
ok(LM.limitKind(L('Disease Related Condition', 'Exception cases - Egypt', 1, 0, 1)) === 'exception_drc' && LM.limitKind(L('Disease Related Condition', 'Congenital related conditions', 1, 0, 1)) === 'congenital_drc' && LM.limitKind(L('Disease Related Condition', 'Combined DRC Limitation for: • Normal delivery • Complications of pregnancy', 1, 0, 1)) === 'maternity_drc', 'exception / congenital / maternity lines are named and not chronic');
ok(LM.limitKind(L('Disease Related Condition', 'Combined POOL DRC Limitation for: • Chronic related conditions • Pre-existing conditions', 1, 0, 1)) === 'chronic' && LM.limitKind(L('Disease Related Condition', 'Chronic related conditions - Egypt', 1, 0, 1)) === 'chronic_only' && LM.chronicLimit([L('Disease Related Condition', 'Chronic related conditions - Egypt', 9, 0, 9)]).check, '"Combined POOL DRC … Chronic … Pre-existing" is chronic; a chronic-only line is used with a "check" mark');
ok(LM.limitKind(L('Disease Related Condition', 'Something new', 1, 0, 1)) === 'other_drc' && /needs review/.test(LM.LIMIT_LABEL.other_drc) && LM.limitStatus({ limits: [L('AML', 'Annual Maximum Limit', 10, 0, 10), L('Disease Related Condition', 'Something new', 1, 0, 1)] }).some(([, x]) => /could not be classified/.test(x)), 'an unknown DRC line → "Other DRC line (needs review)", never used for decisions');
const capped = LM.chronicLimit([L('AML', 'Annual Maximum Limit', 100000, 95000, 5000), ex30[2]]);
ok(capped.effective === 5000 && capped.cappedByAml, 'the chronic balance is capped by the AML balance');
// exhausted / thresholds
const amlEx = [L('AML', 'Annual Maximum Limit', 70000, 70000, 0), ex30[2]];
ok(LM.limitStatus({ limits: amlEx }).some(([k, x]) => k === 'bad' && /المخصص المالي السنوي تم استنفاذه/.test(x)) && LM.chronicLimit(amlEx).effective === 0, 'AML exhausted → red note "المخصص المالي السنوي تم استنفاذه", nothing usable for chronic');
const chEx = [L('AML', 'Annual Maximum Limit', 70000, 10000, 60000), L('Disease Related Condition', 'Combined DRC Limitation for: • Chronic related conditions • Pre-existing conditions', 30000, 30000, 0)];
ok(LM.limitStatus({ limits: chEx }).some(([k, x]) => k === 'bad' && /المخصص المالي الخاص بالأمراض المزمنة والسابقة عن التعاقد تم استنفاذه/.test(x)), 'chronic limit exhausted → red note with the team wording');
ok(LM.limitLevel(1000, 150) === 'amber' && LM.limitLevel(1000, 250) === 'ok' && LM.limitLevel(1000, 100) === 'red' && LM.limitLevel(1000, 0) === 'exhausted' && LM.limitLevel(1000, 500) === 'ok', 'levels: 80% used amber, 90% red, 100% exhausted');
ok(LM.limitCoverage({ effective: 1000 }, 400, 3).level === 'partial' && LM.limitCoverage({ effective: 1000 }, 400, 3).months === 2 && LM.limitCoverage({ effective: 300 }, 400, 3).level === 'short' && LM.limitCoverage({ effective: 0 }, 400, 3).level === 'exhausted' && LM.limitCoverage({ effective: 5000 }, 400, 3).level === 'ok', 'partial balance: about 2 of 3 months; less than a month; exhausted; enough');
// replies (the team's own Arabic wording) and the contradiction check
const tk = { no: 'CHR-000001', member: '59999999', memberName: 'TEST MEMBER', icare: { limits: amlEx, fetchedAt: 'x' } };
ok(/المخصص المالي السنوي تم استنفاذه ولذلك نعتذر عن التغطية التأمينية/.test(LM.limitReplyHtml(tk, 'aml', 'AR')) && /annual financial limit has been fully used/.test(LM.limitReplyHtml(tk, 'aml', 'EN')), 'AML exhausted reply: Arabic (exact wording) and English');
ok(/المخصص المالي الخاص بالأمراض المزمنة والسابقة عن التعاقد تم استنفاذه/.test(LM.limitReplyHtml(tk, 'chronic', 'AR')) && /chronic and pre-existing conditions has been fully used/.test(LM.limitReplyHtml(tk, 'chronic', 'EN')) && /من 01\/12\/2026 حتى 28\/02\/2027.*1,500/.test(LM.limitReplyHtml(tk, 'partial', 'AR', { from: '01/12/2026', to: '28/02/2027', amount: 1500 })), 'chronic exhausted and partial replies, with the amount and period filled in');
ok(LM.confirmLimitContradiction(tk, 'يمكن صرف الأدوية التالية', '') === false, 'an approving reply while the limit is exhausted is asked about first');
ok(LM.confirmLimitContradiction(tk, LM.limitReplyHtml(tk, 'aml', 'AR').replace(/<[^>]+>/g, ' '), '') === true && LM.confirmLimitContradiction(tk, 'any text', 'Approved') === false && LM.confirmLimitContradiction({ ...tk, icare: { limits: ex30 } }, 'approved', 'Approved') === true, 'the exhausted reply itself, or a balance left, is not asked about');
// app and server classify the same way
const srvLK = new Function(grab(srv, 'limitKind').replace(/: any/g, '') + '\n' + grab(srv, 'chronicLimit').replace(/: any/g, '') + '\nreturn { limitKind, chronicLimit };')();
const samples = [...ex30, ...ex125, ...ex1063, ...chEx, L('Disease Related Condition', 'Exception cases - Egypt', 1, 0, 1), L('Disease Related Condition', 'Combined POOL DRC Limitation for: • Normal delivery', 1, 0, 1)];
ok(samples.every(s => srvLK.limitKind(s) === LM.limitKind(s)) && srvLK.chronicLimit(ex30).effective === c30.effective && srvLK.chronicLimit(ex125).kind === 'aml', 'the server (monthly report) and the app classify every line the same way');
ok(/if \(!confirmLimitContradiction\(t, msg\.value, d\)\)/.test(app) && /!confirmLimitContradiction\(t, htmlToPlain\(body\)/.test(app), 'the check runs before Email / Info Desk replies and Portal decisions');

// ---- requests without a card number / documents (28 Nov 2026, CHR-001055) – synthetic emails only ----
const IN = load(app, ['RE_FOLLOW', 'RE_ASK', 'RE_REQUEST', 'RE_NOISE', 'intakeOf']);
const img = (name, size, inline, cls) => ({ name, mime: 'image/png', size, inline, cls: cls || (inline && size < 61440 ? 'ignore' : 'readable') });
const base = { subject: 'علاج شهري', own: 'برجاء الموافقة على العلاج الشهري', quoted: '', fromEmail: 'test.sender@example.com', to: 'Chronic <chronic@sarwa.life>', mailbox: 'Chronic@sarwa.life', automated: false, skip: ['noreply'], docs: [], card: false };
const I = x => IN.intakeOf({ ...base, ...x });
ok(I({}).empty === true, 'a clear request with no card and no document is "empty"');
ok(I({ docs: [img('image001.png', 25000, true), img('image002.png', 33000, true), img('logo.png', 9000, false, 'ignore')] }).empty === true, 'only signature logos / icons (CHR-1044 style: known fingerprints, marked at import) count as no documents');
ok(I({ docs: [{ name: '15623.jpg', mime: 'image/jpeg', size: 3377599, inline: true, cls: 'readable' }] }).empty === false, 'big photos pasted into the text (CHR-001055) are documents');
ok(I({ docs: [{ name: 'roshta.pdf', mime: 'application/pdf', size: 90000, cls: 'readable' }] }).empty === false && I({ card: true }).empty === false, 'a PDF or a card number: not empty');
ok(I({ subject: 'Re: علاج شهري' }).empty === false && I({ quoted: 'From: x Sent: y ' + 'z'.repeat(60) }).empty === false, 'a reply / forward of an earlier email is never asked automatically');
ok(I({ own: 'تذكير بالطلب السابق' }).empty === false && I({ subject: 'Urgent Follow-Up – Monthly Medication' }).empty === false && I({ own: 'Kindly note the chronic medication not released yet. Please advise' }).empty === false, 'follow-ups / reminders are left to the team');
ok(I({ own: 'الدواء اترفض ايه السبب' }).empty === false && I({ own: 'محتاج اعرف الشبكه' }).empty === false && I({ own: 'ممكن الموافقة على العلاج؟' }).empty === false, 'questions and complaints are left to the team');
ok(I({ own: '(The email text is stored in RTF – open the email in Outlook to read it.)' }).empty === false, 'unreadable (RTF) text: never automatic');
ok(I({ fromEmail: 'auto_reply_ticket@sarwa.life' }).empty === false && I({ fromEmail: 'no-reply@example.com' }).empty === false && I({ fromEmail: 'chronic@sarwa.life' }).empty === false && I({ automated: true }).empty === false, 'internal, own, no-reply and automatic senders: nothing');
ok(I({ subject: 'Unsubscribe – monthly newsletter', own: 'medical newsletter' }).empty === false && I({ subject: 'شكرا', own: 'شكرا جزيلا' }).empty === false, 'newsletter / thank-you: nothing');
ok(I({ to: 'Someone Else <x@example.com>' }).empty === false, 'Chronic only in copy: nothing');
ok(I({ subject: '(no subject)', own: 'السلام عليكم' }).empty === false, 'a greeting only is not clearly a request');
ok(I({ own: 'x'.repeat(600) + ' علاج' }).empty === false, 'a long message is read by a person');
// the server decision (merge / possible duplicate / request) – pure function from supabase/functions/portal/index.ts
const SV = new Function(['DOCREQ_DEFAULT', 'FREE_MAIL', 'docreqName', 'realDocs', 'ticketBrief', 'docreqBlock', 'docreqDecide'].map(n => grab(srv, n)).join('\n').replace(/: any\[\]/g, '').replace(/: any/g, '').replace(/: string\[\]/g, '').replace(/: string/g, '').replace(/: number/g, '').replace(/: unknown/g, '').replace(/ as string\[\]/g, '') + '\nreturn { ticketBrief, docreqBlock, docreqDecide };')();
const T0 = Date.parse('2026-11-28T10:00:00Z'); let evn = 0;
const ev = (type, ts, d) => ({ id: 'e' + (++evn), ts: new Date(ts).toISOString(), type, d });
const mk = (no, at, from, o = {}) => SV.ticketBrief(no, [
  ev('ticket.create', at, { createdAt: new Date(at).toISOString(), source: o.source || 'email', requester: { email: from, name: o.name || 'Test Sender' }, member: o.member || '', status: 'Open', intake: o.intake === undefined ? { empty: !(o.docs || o.member) } : o.intake, ...(o.portal ? { portal: { requestId: '1' } } : {}) }),
  ev('msg.in', at + 1, { initial: true, fromEmail: from, fromName: o.name || 'Test Sender', date: new Date(at).toISOString(), mid: '<m' + no + '@x>', atts: o.docs ? [{ name: 'roshta.jpg', mime: 'image/jpeg', size: 200000, cls: 'readable' }] : [{ name: 'image001.png', mime: 'image/png', size: 9000, cls: 'ignore', hidden: true }] }),
  ...(o.extra || [])]);
const D = (cand, others, mins) => SV.docreqDecide(cand, others, { now: T0 + mins * 60000, graceMin: 15, mergeMaxH: 24, windowH: 72 });
const me1 = 'test.client@gmail.com';
const emp1 = mk('CHR-900001', T0, me1);
ok(D(emp1, [], 5).action === 'wait', 'inside the grace period: wait');
ok(D(emp1, [], 16).action === 'request', 'empty email, nothing else after 15 min: one request');
ok(D(emp1, [mk('CHR-900002', T0 + 4 * 60000, me1, { docs: true })], 16).action === 'merge' && D(emp1, [mk('CHR-900002', T0 + 4 * 60000, me1, { docs: true })], 16).into === 'CHR-900002', 'empty, then the documents from the same sender within the window: merged into that ticket, nothing sent');
ok(D(emp1, [mk('CHR-900003', T0 - 3 * 3600000, me1, { docs: true })], 16).action === 'merge', 'documents first, then the empty-looking follow-up: merged');
const simi = D(emp1, [mk('CHR-900004', T0 - 3600000, 'other.address@gmail.com', { docs: true })], 16);
ok(simi.action === 'possible' && /same sender name/.test(simi.with[0].why), 'similar sender name, different address: not merged, "Possible duplicate"');
const co = mk('CHR-900005', T0, 'hr@company-test.com', { name: 'HR Team' });
ok(D(co, [mk('CHR-900006', T0 - 3600000, 'hr@company-test.com', { docs: true, member: '59990001', name: 'HR Team' })], 16).action === 'possible', 'a company address: never merged automatically (it may write for several members)');
ok(D(emp1, [mk('CHR-900007', T0 - 3600000, me1, { docs: true }), mk('CHR-900008', T0 - 7200000, me1, { docs: true })], 16).action === 'possible', 'two other requests with documents: the team chooses');
ok(D(emp1, [mk('CHR-900009', T0 - 1800000, me1, { portal: true, source: 'portal', intake: null })], 16).action === 'possible', 'a Portal request from the same sender: no merge, no request');
ok(D(emp1, [mk('CHR-900010', T0 - 30 * 3600000, me1, { docs: true })], 16).action === 'possible', 'documents more than 24 h apart: suggestion only');
const asked1 = mk('CHR-900011', T0 - 3600000, me1, { extra: [ev('docreq', T0 - 1800000, { stage: 'sent' })] });
ok(D(emp1, [asked1], 16).action === 'possible', 'already asked this sender in another ticket: no second request');
ok(D(emp1, [mk('CHR-900012', T0 - 600000, me1)], 16).action === 'possible', 'an earlier empty email of the same sender is open: one request covers both');
const replied = mk('CHR-900013', T0, me1, { extra: [ev('msg.out', T0 + 120000, { outId: 'o1', auto: false })] });
ok(D(replied, [], 16).action === 'skip', 'the team already replied: nothing sent');
const sent = mk('CHR-900014', T0, me1, { extra: [ev('msg.out', T0 + 16 * 60000, { outId: 'out_docreq_CHR900014', auto: true, docreq: true }), ev('update', T0 + 16 * 60000, { status: 'Pending' }), ev('msg.in', T0 + 3600000, { fromEmail: me1, date: new Date(T0 + 3600000).toISOString(), atts: [] })] });
ok(SV.docreqBlock(sent) !== '' && D(sent, [], 120).action === 'skip', 'the client answers after the request: joins the ticket, no second automatic message');
ok(SV.docreqBlock(mk('CHR-900015', T0, me1, { extra: [ev('update', T0 + 60000, { agent: 'Agent A' })] })) === 'assigned to Agent A', 'assigned: nothing sent');
ok(D(mk('CHR-900016', T0, me1, { intake: { empty: false } }), [], 60).action === 'skip', 'not marked empty at import (out of office, newsletter, no-reply…): nothing');
// safety in the code: fixed outbox id per ticket (a restart / two sweeps can never queue it twice), lock, last look, typing, limit, kill switch
const djob = grab(srv, 'docRequestJobs'), sendF = grab(srv, 'docreqSend');
ok(sendF.includes("'out_docreq_' + b.no") && sendF.includes('duplicate key|already exists') && sendF.includes('if (shown) return') && djob.includes('sent, but the run stopped'), 'one fixed outbox id per ticket – a second insert is refused; a restart only completes the ticket');
ok(/cfg\.mode === 'off'\) return 0/.test(djob) && /cfg\.mode !== 'auto'\) hold = 'suggest-only mode'/.test(djob) && /dailyLimit/.test(djob) && /ticket_typing/.test(djob) && /const again = ticketBrief/.test(djob), 'kill switch, suggest-only by default, daily limit, typing check and a last look before sending');
ok(/DOCREQ_DEFAULT = \{ mode: 'suggest'/.test(srv), 'starts in suggest-only mode');
ok(/halfTicket\(row\.path\)/.test(app) && /d\.resumed = true/.test(app), 'a half-done import (ticket without its email) is finished, not skipped');
ok(/docreq: true, fixedId: 'out_docreq_'/.test(app), 'the team\'s Send uses the same fixed id as the automatic send');

// ---- i-CARE reader: a good sign-in called "not accepted" (28 Nov 2026 20:48, after the PC woke up) ----
const icb = fs.readFileSync(path.join(root, 'tools/portal-bridge/icare-bridge.mjs'), 'utf8');
const RD = load(icb, ['norm', 'SIGNED_IN_RE', 'REFUSED_RE', 'signedInText']);
const home = 'Home Contact User Name : Test User Provider : [Log Out] November 28, 2026 20:48:39 Check Eligibility Assistance Prior Approval Submission Medical';
ok(RD.signedInText(home, false) === true, 'the i-CARE home page of the screenshot (User Name, [Log Out], menu) = signed in');
ok(RD.signedInText(home, true) === false && RD.signedInText('User Name Password Login', true) === false, 'a page with a password box is never "signed in"');
ok(RD.signedInText('Log Out', false) === false, '"Log Out" alone (no i-CARE menu / user name) is not enough');
ok(!RD.REFUSED_RE.test(home) && RD.REFUSED_RE.test('Invalid user name or password') && RD.REFUSED_RE.test('Your account is locked') && !RD.REFUSED_RE.test('Your session has expired, please log in'), 'refused only on a real error message (not on "session expired")');
ok(/class SlowLogin/.test(icb) && /process\.exit\(11\)/.test(icb) && /\$code -eq 11/.test(fs.readFileSync(path.join(root, 'tools/portal-bridge/Start-IcareBridge.ps1'), 'utf8')), 'an unfinished sign-in is tried again in 5 minutes, not stopped for an hour');
ok(/searchReady\(page\)/.test(grab(icb, 'login')) && /i < 90/.test(grab(icb, 'login')), 'signed in is proven by Patient Information opening; up to 90 s for a slow i-CARE');
ok(/withTimeout\(readMember\(page, job\.member\), MEMBER_MS\)/.test(icb) && /MEMBER_MS = 3 \* 60000/.test(icb), 'one slow member cannot freeze the run (3 minutes each)');
const IP = new Function(grab(srv, 'icareProblem').replace(/: any/g, '').replace(/: number/g, '').replace(/ as Record<string, string>/g, '') + '\nconst cairo = d => d.toISOString(); return icareProblem;')();
const nowT = Date.parse('2026-11-28T19:00:00Z');
ok(IP({ at: '2026-11-28T18:59:00Z', state: 'ok' }, nowT) === '' && /not reporting/.test(IP({ at: '2026-11-28T18:30:00Z', state: 'ok' }, nowT)) && /refused the sign-in/.test(IP({ at: '2026-11-28T18:59:00Z', state: 'login_failed', detail: 'x' }, nowT)), 'the app / alert reason: silent PC, refused sign-in, or nothing');
ok(/icareAutoEnqueue\(\)/.test(srv) && /p_key: 'icare_auto', p_secs: ICARE_AUTO_MIN \* 60 - 10/.test(srv) && /same member waiting on other tickets/.test(srv), 'the server queues due tickets every 10 minutes (no app needed) and reads each member once');

// ---- closing (29 Nov 2026): a closed ticket comes back only for real new content ----
const RO = load(app, ['SMO_DOMAIN', 'isSmoAddr', 'mccStatusOnly', 'reopenKind']);
const S0 = { settings: { general: { mailbox: 'chronic@sarwa.life' } } }, tC = { status: 'Closed' }, tP = { status: 'Pending' };
const cc = (txt, atts) => ({ mcc: true, text: txt, atts: atts || [] });
ok(RO.reopenKind(cc('Follow-up from the Call Center:\n25/11/2026 – In Progress → Closed (AGENT.X)'), tC, S0) === '', 'the Call Center closing its own request ("In Progress → Closed") never reopens (27 of 34 wrong reopens)');
ok(RO.reopenKind(cc('Follow-up from the Call Center:\n25/11/2026 – Open → Closed (AGENT.X)\n25/11/2026 – In Progress → Closed (AGENT.Y)'), tC, S0) === '' && RO.reopenKind({ mcc: true, noReopen: true, text: 'x' }, tC, S0) === '', 'several status-only lines, or a line the server marked noReopen: no reopen');
ok(RO.reopenKind(cc('Follow-up from the Call Center:\n25/11/2026 – In Progress → Pending Info: تم ارفاق الايكو (AGENT.X)'), tC, S0) === 'callcenter' && RO.reopenKind(cc('Follow-up from the Call Center:\nNew file(s): x.png', [{ name: 'x.png' }]), tC, S0) === 'callcenter', 'a Call Center line with text, or a new file, reopens (real content)');
ok(RO.reopenKind({ fromEmail: 'client@example.com' }, tC, S0) === 'client' && RO.reopenKind({ fromEmail: 'person@sarwa.life' }, tC, S0) === 'colleague' && RO.reopenKind({ fromEmail: 'chronic@sarwa.life' }, tC, S0) === '', 'client reply reopens ("Reopened: client replied"); colleague reopens with its own note; our own mailbox never');
ok(RO.reopenKind({ fromEmail: 'smo@healpath.care' }, tC, S0) === '' && RO.reopenKind({ fromEmail: 'smo@healpath.care' }, tP, S0) === 'smo', 'SMO HealPath: no reopen of an answered / closed ticket (the SMO case shows it); a waiting ticket comes back');
const SV2 = new Function(grab(srv, 'mccRealLine').replace(/: any/g, '') + '\nreturn mccRealLine;')();
ok(!SV2({ 'From Status': 'In Progress', 'To Status': 'Closed', 'Update by': 'X' }) && !SV2({ 'To Status': 'Closed', Reason: 'done' }) && SV2({ 'To Status': 'Pending Info', Reason: 'echo attached' }) && !SV2({ 'To Status': 'In Progress' }), 'server: only a line with text (not the Call Center closing) is new content');
ok(/noReopen: true/.test(srv) && /if \(real && !reopen/.test(srv) && /mcc_status_only/.test(srv), 'the server neither reopens nor lets the app reopen for a status-only line');
// decisions answer; only a Supervisor / Admin closes; the database refuses the rest
const DEC = new Function(grab(app, 'DECISIONS') + '\nreturn DECISIONS;')();
ok(Object.keys(DEC).join() === 'Approved,Partially approved,Pending,Rejected' && DEC.Approved.status === 'Resolved' && DEC['Partially approved'].status === 'Resolved' && DEC.Rejected.status === 'Resolved' && DEC.Pending.status === 'Pending', 'four decisions only; Approved / Partial / Rejected make the ticket Answered (not Closed)');
ok(/const canClose = \(\) => !!ME && \['admin', 'supervisor'\]\.includes\(ME\.role\)/.test(app) && /canClose\(\) \? el\('button', \{ class: 'btn sm', type: 'button', onclick: \(\) => closeTicketDialog\(null, sel\) \}, 'Close'\)/.test(app) && !/apply\('status', 'Closed'\)/.test(app), 'Close (ticket and bulk) only for Supervisor / Admin, with a reason');
const mig = fs.readFileSync(path.join(root, 'supabase/migrations/20261129090000_close_smo_savings.sql'), 'utf8');
ok(/raise exception 'Only a Supervisor or Admin can close a ticket/.test(mig) && /not \(new\.d \? '_autoClosed'\)/.test(mig) && /extract\(dow from g\.day\) not in \(5, 6\)/.test(mig) && /st\.ts >= p_since/.test(mig), 'database guard on manual Closed; auto-close counts Sun–Thu working days, only for tickets answered after the switch-on');
ok(/'supervisor'/.test(fs.readFileSync(path.join(root, 'supabase/functions/team/index.ts'), 'utf8')), 'the team function accepts the Supervisor role');
// SMO
const SH = load(app, ['SMO_BIOLOGIC', 'SMO_DX', 'smoHintOf']);
ok(SH.smoHintOf([{ name: 'COSENTYX 150 MG PEN' }], '').length === 1 && SH.smoHintOf(Array.from({ length: 8 }, (_, i) => ({ name: 'TESTMED ' + i })), '').length === 1 && SH.smoHintOf([{ name: 'TESTMED', final: 'NOT_JUSTIFIED' }], 'Psoriasis').length === 1 && SH.smoHintOf([{ name: 'PARACETAMOL' }], 'Hypertension').length === 0, '"Probably needs SMO": biologic, 8+ medicines, or a not-justified item for a register diagnosis – nothing else');
const AV = new Function(grab(srv, 'smoAvoided').replace(/: any/g, '') + '\nreturn smoAvoided;')();
ok(AV({ outcome: 'Rejected after SMO', amount_requested: 1000, months: 3 }) === 3000 && AV({ outcome: 'Accepted after SMO', amount_requested: 1000, amount_approved: 600, months: 2 }) === 800 && AV({ outcome: 'Accepted after SMO', amount_requested: 1000, amount_approved: 1000, months: 2 }) === 0 && AV({ outcome: 'Member refused SMO', amount_requested: 1000 }) === 0, 'SMO cost avoided: rejected = requested × months; accepted for less = the difference; refused = 0');
ok(/r->>'final' in \('NOT_COVERED', 'NOT_COVERED_DX', 'NOT_JUSTIFIED'\)/.test(mig) && /distinct on \(member, coalesce\(code, lower\(item\)\), extract\(year from decided_at\)\)/.test(mig) && /least\(12, greatest\(1,/.test(mig), 'validation cost avoided: refused items only, once per member + medicine per year, 1–12 months');
ok(app.includes("const past = /^\\d{6,10}$/.test") && app.includes("SMO_DX = /ankylosing|spondyl|psoria|rheumatoid|\\bRA\\b|"), 'SMO regexes keep their backslashes (card number, diagnosis words)');
ok(/newEmail \? '' : lastIn/.test(app) && /exact: true, newEmail: true, fixedId: 'out_smo_'/.test(app) && /if \(!confirm\('Send this case to '/.test(app), 'Send to SMO: a new email (not a reply to the client), fixed id, shown and confirmed before it goes');
ok(/\(f\.parties \|\| \[\]\)\.includes\(SMO_DOMAIN\) && SMO\.byTicket\.has\(t\.no\)/.test(app), 'SMO folder: any email from / to / cc @healpath.care or an SMO case');
ok(/if \(!isSupervisor\(who\)\) return json\(\{ error: 'Supervisor or Admin only' \}, 403\)/.test(srv) && /smo_report_export/.test(srv), 'SMO & savings: Supervisor / Admin only, every view and export logged');

// ---- the automatic SMO register (30 Nov 2026) – synthetic emails in HealPath's own wording ----
const strip = s => s.split('emailDate?: string').join('emailDate').replace(/: any\[\]/g, '').replace(/: any/g, '').replace(/: string/g, '').replace(/: number/g, '').replace(/: unknown/g, '').replace(/: Set<number>/g, '').replace(/: Record<string, number>/g, '').replace(/ as string/g, '');
const SM = new Function('const DAY = 864e5;\n' + ['SMO_DOMAIN', 'SMO_REMIND_DAYS', 'isSmo', 'smoParse', 'smoReportFile', 'smoBanner', 'smoCaseFromEvents', 'smoReminderDue', 'smoMismatch'].map(n => strip(grab(srv, n))).join('\n') + '\nreturn { smoParse, smoReportFile, smoBanner, smoCaseFromEvents, smoReminderDue, smoMismatch };')();
const SP1 = (s, d) => SM.smoParse(s, d || '2026-11-20T10:00:00Z');
ok(SP1('Dear Chronic Sarwa Team, Kindly be informed that Mr. Test was contacted, and an appointment has been successfully scheduled for November 17 at 3 PM.').kind === 'appointment' && SP1('an appointment has been scheduled for November 17 at 3 PM').appointment === '2026-11-17', 'appointment scheduled + its date');
ok(SP1('Kindly be informed that Mr. Test attended his appointment, and the final report is attached.').kind === 'report' && SP1('Mrs. Test was contacted multiple times on the scheduled day with no response.').kind === 'not_reachable' && SP1("Kindly provide further clarification regarding the patient's medical conditions").kind === 'needs_info', 'report / not reachable / needs info – HealPath\'s own sentences');
ok(SP1('appointment booked on 2/11/2026').appointment === '2026-11-02' && SP1('Thank you').kind === 'update', 'd/m/yyyy dates; anything else = update');
ok(SP1('a follow-up appointment has been scheduled for January 3.', '2026-12-20T09:00:00Z').appointment === '2027-01-03' && SP1('appointment has been scheduled for November 17', '2026-11-12T09:00:00Z').appointment === '2026-11-17', 'a date without a year after the email month rolls into next year');
const bannersS = new Set([168960]);
ok(SM.smoBanner({ name: '3.png', mime: 'image/png', size: 168960 }, bannersS) && SM.smoBanner({ name: '7.png', mime: 'image/png', size: 170000 }, new Set()) && SM.smoBanner({ name: 'logo.png', mime: 'image/png', size: 9000 }, new Set()) && !SM.smoBanner({ name: 'Test_Report.jpg', mime: 'image/jpeg', size: 3000000 }, bannersS) && !SM.smoBanner({ name: 'Invoice-1.pdf', mime: 'application/pdf', size: 28000 }, bannersS), 'SMO signature banner (repeated 165 KB "3.png") ignored; report scans and invoices kept');
let sq = 0; const SE = (type, ts, d, actor) => ({ id: 'x' + (++sq), ts, type, actor: actor || 'Agent A', d });
const smo = 'reviewer@healpath.care', T1 = '2026-11-10T09:00:00Z';
const sentS = SE('msg.out', T1, { outId: 'o1', to: smo, cc: '', subject: 'Case validation (TEST)', atts: [{ name: 'roshta.jpg', size: 200000, path: 'p1' }] });
const appt = SE('msg.in', '2026-11-12T09:00:00Z', { fromEmail: smo, text: 'Kindly be informed that Mr. Test was contacted, and an appointment has been scheduled for November 15 at 2 PM.', atts: [{ name: '3.png', mime: 'image/png', size: 168960, path: 'b' }] });
const rep = SE('msg.in', '2026-11-16T09:00:00Z', { fromEmail: smo, text: 'Kindly be informed that Mr. Test attended his appointment, and the final report is attached.', atts: [{ name: 'Test_Report.jpg', mime: 'image/jpeg', size: 3000000, path: 'r1' }, { name: 'Invoice-2026-11-16.pdf', mime: 'application/pdf', size: 28000, path: 'i1' }, { name: '3.png', mime: 'image/png', size: 168960, path: 'b2' }] });
const dec = SE('update', '2026-11-17T09:00:00Z', { decision: 'Rejected', status: 'Resolved', _decisionBy: 'Agent A' });
const ans = SE('msg.out', '2026-11-17T09:05:00Z', { outId: 'o2', to: 'client@example.com', subject: 'RE: request', auto: false, atts: [] }), ansOk = SE('out.status', '2026-11-17T09:06:00Z', { outId: 'o2', status: 'sent' });
let cs = SM.smoCaseFromEvents([sentS], bannersS); ok(cs.status === 'Sent to SMO' && cs.sent_at === T1 && cs.subject === 'Case validation (TEST)' && cs.handler === 'Agent A' && cs.attachments.length === 1 && cs.attachments[0].dir === 'to SMO', 'new SMO thread: Sent to SMO, date, subject, handler, the file we sent');
cs = SM.smoCaseFromEvents([sentS, appt], bannersS); ok(cs.status === 'Waiting for SMO' && cs.sub_status === 'appointment' && cs.appointment_at === '2026-11-15' && cs.attachments.length === 1, 'appointment email: Waiting for SMO + date; the banner is not a file');
cs = SM.smoCaseFromEvents([sentS, appt, rep], bannersS); ok(cs.status === 'SMO replied' && cs.replied_at === '2026-11-16T09:00:00Z' && cs.attachments.filter(a => a.dir === 'from SMO').map(a => a.kind).join() === 'report,invoice', 'report email: SMO replied, report + invoice saved on the case');
cs = SM.smoCaseFromEvents([ans, ansOk, dec, rep, appt, sent], bannersS); ok(cs.status === 'Closed' && cs.our_decision === 'Rejected' && cs.client_replied_at, 'our decision after the report + the reply actually sent = Closed (any event order)');
const queuedOnly = SM.smoCaseFromEvents([sentS, appt, rep, dec, ans], bannersS); ok(queuedOnly.status === 'Decision recorded', 'a client reply not confirmed sent by Outlook does not close the case');
const decBefore = SM.smoCaseFromEvents([sentS, SE('update', '2026-11-11T09:00:00Z', { decision: 'Pending', status: 'Pending' }), appt], bannersS); ok(decBefore.our_decision === '' && decBefore.status === 'Waiting for SMO', 'a decision before the SMO report is not "our decision on the report"');
const oooAfter = SE('msg.in', '2026-11-20T09:00:00Z', { fromEmail: smo, automated: true, text: 'Automatic reply: out of office' });
const ownCopy = SE('msg.out', '2026-11-20T10:00:00Z', { outId: 'o3', outlook: true, to: 'client@example.com', subject: 'RE: request', atts: [] });
cs = SM.smoCaseFromEvents([sentS, appt, rep, dec, ans, ansOk, oooAfter, ownCopy], bannersS); ok(cs.status === 'Closed' && !cs.reopened_at, 'a closed case does not reopen on an automatic reply or our own sent copy');
const newRep = SE('msg.in', '2026-12-20T09:00:00Z', { fromEmail: smo, text: 'Kindly be informed that a follow-up appointment has been scheduled for January 3.', atts: [] });
cs = SM.smoCaseFromEvents([sentS, appt, rep, dec, ans, ansOk, newRep], bannersS); ok(cs.status === 'Waiting for SMO' && cs.reopened_at === '2026-12-20T09:00:00Z' && /SMO/.test(cs.reopen_why), 'a NEW SMO email after closing (a thread over months) reopens the case');
const cli = SE('msg.in', '2026-11-25T09:00:00Z', { fromEmail: 'client@example.com', text: 'why rejected?' });
cs = SM.smoCaseFromEvents([sentS, appt, rep, dec, ans, ansOk, cli], bannersS); ok(cs.status === 'Decision recorded' && cs.reopen_why === 'client replied', 'a real client reply after closing brings it back to "Decision recorded" (needs an answer)');
const ccOnly = SE('msg.in', T1, { fromEmail: 'colleague@sarwa.life', fromName: 'Colleague B', to: 'reviewer@healpath.care', cc: 'chronic@sarwa.life', subject: 'Chronic Validation (TEST)', atts: [{ name: 'report.pdf', size: 90000, path: 'c1' }] });
cs = SM.smoCaseFromEvents([ccOnly], bannersS); ok(cs.status === 'Sent to SMO' && cs.handler === 'Colleague B' && cs.attachments.length === 1, 'a colleague\'s email to SMO with Chronic only in CC: Sent to SMO, handler = that colleague');
const fwd = SE('msg.out', T1, { outId: 'f1', forward: true, to: 'smo@healpath.care', cc: '', subject: 'FW: Case', atts: [{ name: 'scan.pdf', size: 120000, path: 'f' }] });
ok(SM.smoCaseFromEvents([fwd], bannersS).status === 'Sent to SMO', 'a forward to SMO counts as sent');
const nowS = Date.parse('2026-11-20T10:00:00Z');
ok(SM.smoReminderDue({ status: 'Sent to SMO', sent_at: '2026-11-10T09:00:00Z' }, nowS).startsWith('no SMO email for 10') && SM.smoReminderDue({ status: 'Waiting for SMO', sent_at: T1, last_smo_at: '2026-11-18T09:00:00Z' }, nowS) === '' && /appointment 2026-11-15/.test(SM.smoReminderDue({ status: 'Waiting for SMO', sent_at: T1, last_smo_at: '2026-11-14T09:00:00Z', appointment_at: '2026-11-15' }, nowS)) && SM.smoReminderDue({ status: 'SMO replied', sent_at: T1 }, nowS) === '', 'reminder after 7 days without SMO news, or 3 days after the appointment; never once the report is in');
const SA = load(app, ['SMO_REMIND_DAYS', 'smoReminderDue', 'smoMismatch', 'smoAttention']);
const sameS = [{ status: 'Sent to SMO', sent_at: '2026-11-10T09:00:00Z' }, { status: 'Waiting for SMO', sent_at: T1, last_smo_at: '2026-11-14T09:00:00Z', appointment_at: '2026-11-15' }];
ok(sameS.every(x => SA.smoReminderDue(x, nowS) === SM.smoReminderDue(x, nowS)) && SA.smoMismatch({ outcome: 'Rejected after SMO', our_decision: 'Approved' }) === SM.smoMismatch({ outcome: 'Rejected after SMO', our_decision: 'Approved' }), 'app and server use the same reminder and mismatch rules');
ok(SA.smoMismatch({ smo_rec: { recommendation: 'not_justified' }, our_decision: 'Approved' }) && SA.smoMismatch({ outcome: 'Accepted after SMO', our_decision: 'Rejected' }) && !SA.smoMismatch({ outcome: 'Accepted after SMO', our_decision: 'Approved' }) && !SA.smoMismatch({ outcome: 'Rejected after SMO', our_decision: 'Partially approved' }), 'SMO vs our decision: flagged only when they disagree');
ok(/report received – record our decision/.test(SA.smoAttention({ status: 'SMO replied' }, nowS)) && /answer the client/.test(SA.smoAttention({ status: 'Decision recorded' }, nowS)) && SA.smoAttention({ status: 'Closed' }, nowS) === '', '"SMO – needs attention": no decision yet / client not answered / reminders');
const RC = load(app, ['SMO_REG_COLS', 'smoRegisterRow']);
ok(Object.keys(RC.smoRegisterRow({})).slice(0, 15).join('|') === 'Reception Date|Subject mail |ID Number |Tel|Condition|Reason of SMO|Provider referral|Doctor Name|Doctor specialty |Request Status|Member status |Report Date|SMO decision |Acsseror |Notes', 'the Excel register keeps the 15 columns of the old SMO Work Sheet, same names and order');
ok(/if \(!AI\.on\(\)\)/.test(app) && /\.is\('smo_rec', null\)/.test(app) && /confirmed: false/.test(app), 'the SMO report is read by the AI reader once (claimed), stored as "needs review" until a person confirms');
ok(/manual_close_at/.test(srv) && /if \(same\) return \{ no, same: true \}/.test(srv), 'rebuild is idempotent (a restart or second run changes nothing); a case closed by hand stays closed until new content');

// ---- "Send now" for the AML / SMO reports (30 Nov 2026) ----
const MS = new Function(['MANUAL_SENDS_PER_HOUR', 'INTERNAL_RE', 'manualSendCheck'].map(n => grab(srv, n).replace(/: string/g, '').replace(/: number/g, '')).join('\n') + '\nreturn { manualSendCheck };')();
ok(MS.manualSendCheck('A.B@sarwa.life; C.D@sarwa.insurance', 0).list.length === 2 && /internal addresses/.test(MS.manualSendCheck('a@sarwa.life; x@gmail.com', 0).error) && /No recipients saved/.test(MS.manualSendCheck('', 0).error) && /limit of 3 manual sends/.test(MS.manualSendCheck('a@sarwa.life', 3).error), 'Send now: saved internal recipients only, refused with a reason otherwise; at most 3 an hour');
const msF = grab(srv, 'manualSend');
ok(/out_\$\{kind\}now_\$\{rid\}/.test(msF) && /if \(had\) return \{ ok: true, already: true/.test(msF) && /duplicate key/.test(msF) && !/setState\(/.test(msF) && msF.includes('extra = { periodFrom: from, periodTo: to2 }'), 'Send now: one outbox id per confirmation (double click / retry never sends twice) and it changes no saved setting or schedule');
ok(/if \(!count && !body\.allowEmpty\)/.test(msF) && /\(manual send\)/.test(msF) && /Manual send<\/b> by/.test(msF), 'Send now: an empty report needs "send anyway"; subject says manual send, the email says who and when');
ok(/case 'report_send_now': \{[^}]*if \(!isSupervisor\(who\)\) return json/.test(srv) && /canClose\(\) \? el\('button', \{ class: 'btn sm primary', type: 'button', title: 'Send this report now/.test(app) && /if \(e\.target\.disabled\) return; e\.target\.disabled = true;/.test(app), 'Send now: Supervisor / Admin only (button hidden, server refuses); the button disables itself on click');

// ---- pictures (30 Nov 2026, CHR-001212: a pasted screenshot was hidden as a "small inline picture") ----
const PC = load(app, ['extOf', 'READABLE_EXT', 'READABLE_MIME', 'TINY_IMG', 'md5hex', 'isPic', 'picHiddenOf', 'classify'], 'const IMGLIB = new Map();\n');
const nodeMd5 = b => crypto.createHash('md5').update(b).digest('hex');
const rb = n => crypto.randomBytes(n), shot = rb(10749), logo = rb(28206), badge = rb(169175), icon = rb(1200);
ok(['', 'abc'].every(x => PC.md5hex(new TextEncoder().encode(x)) === nodeMd5(x)) && PC.md5hex(new Uint8Array(badge)) === nodeMd5(badge), 'the picture fingerprint (MD5) is the same as the stored file eTag');
const pic = (name, bytes, inline) => ({ name, mime: 'image/png', inline, bytes: new Uint8Array(bytes) });
let k = PC.classify(pic('image004.png', shot, true)); ok(k.cls === 'readable' && /pasted/.test(k.why) && k.fp === nodeMd5(shot), 'a pasted 10.7 KB screenshot (inline, "image004.png", after a signature) is SHOWN');
ok(PC.classify(pic('image001.png', icon, true)).cls === 'ignore', 'a tiny icon / tracking pixel (< 2.5 KB) is hidden');
const PC2 = load(app, ['extOf', 'READABLE_EXT', 'READABLE_MIME', 'TINY_IMG', 'md5hex', 'isPic', 'picHiddenOf', 'classify'], `const IMGLIB = new Map([['${nodeMd5(logo)}', { kind: 'signature', source: 'auto', tickets: 32 }], ['${nodeMd5(badge)}', { kind: 'signature', source: 'auto', tickets: 127 }], ['${nodeMd5(icon)}', { kind: 'content', source: 'manual' }]]);\n`);
ok(PC2.classify(pic('sarwalife_x.bmp'.replace('.bmp', '.png'), logo, true)).cls === 'ignore' && /same picture in 32\+ tickets/.test(PC2.classify(pic('x.png', logo, true)).why), 'a signature logo repeated across tickets (fingerprint) is hidden');
ok(PC2.classify(pic('award2022.png', badge, true)).cls === 'ignore', 'the award badge (169 KB, in 127 tickets) is hidden by its fingerprint – not by size');
ok(PC2.classify(pic('tiny-but-content.png', icon, true)).cls === 'readable', 'a picture a person marked "Content" is never hidden, even if tiny');
ok(PC2.classify(pic('Screenshot 2026-11-30.png', shot, false)).cls === 'readable' && PC2.classify(pic('image003.png', shot, true)).cls === 'readable', 'an email with only a screenshot: the screenshot is a document');
const H = (a, lib) => PC.picHiddenOf(a, lib);
ok(H({ name: 'image004.png', mime: 'image/png', size: 10749, cls: 'ignore', hidden: true, why: 'signature logo / small inline picture' }, null) === false, 'old emails: a picture the old size rule hid is shown again (no data changed)');
ok(H({ name: 'a.png', mime: 'image/png', size: 11853, hidden: true }, { kind: 'signature' }) === true && H({ name: 'b.png', mime: 'image/png', size: 900 }, null) === true && H({ name: 'c.ics', mime: 'text/calendar', size: 900, hidden: true }, null) === true && H({ name: 'd.png', mime: 'image/png', size: 900 }, { kind: 'content' }) === false, 'hidden only: known signature, tiny icon, calendar / signature files; "content" always shown');
const IN2 = load(app, ['RE_FOLLOW', 'RE_ASK', 'RE_REQUEST', 'RE_NOISE', 'intakeOf']);
ok(IN2.intakeOf({ subject: 'علاج شهري', own: 'برجاء الموافقة', fromEmail: 'x@example.com', to: 'Chronic', docs: [{ name: 'image004.png', mime: 'image/png', size: 10749, cls: 'readable' }] }).empty === false, '"missing documents": a content picture counts as a document (no request for something already sent)');
ok(/a\.size < 2500\)\)\.length;/.test(grab(srv, 'realDocs')), 'server documents count: only pictures under 2.5 KB are not documents');
ok(/if \(pics\.length\) parts\.push\(\{ src: 'pic', text: pics\.join/.test(grab(app, 'cardParts')) && /if \(o\.card\) parts\.push\(\{ src: 'form', text: String\(o\.card\) \}\)/.test(grab(app, 'cardParts')) && /Arabic and\/or English/.test(app) && /"card":"an 8-digit member card number/.test(app), 'card detection reads the text found in pictures (Arabic / English) before "not found"');
ok(/loadImgLib\(\)\.catch\(e => console\.warn\('picture library', e\)\);/.test(app) && /count\(distinct t\) >= 3 and count\(distinct who\) >= 3/.test(fs.readFileSync(path.join(root, 'supabase/migrations/20261130120000_picture_library.sql'), 'utf8')), 'the signature library is loaded before import; it learns only pictures repeated in 3+ tickets of 3+ members (a screenshot quoted in one thread never becomes a "signature")');
ok(app.includes("some(a => a.path && !picHidden(a)))) return 'documents arrived'") &&!/\(m\.atts \|\| \[\]\)\.filter\(a => a\.path && !a\.hidden\)/.test(app), 'every place that showed / counted pictures uses the same rule (thread, missing documents, portal files, AI reader)');

// ---- Original view + snapshot (30 Nov 2026) ----
const OV = load(app, ['isPic', 'cidMatch']);
const ia = [{ name: 'image001.png', path: 'p1', inline: true, mime: 'image/png' }, { name: 'image004.png', path: 'p4', inline: true, mime: 'image/png' }, { name: 'photo.jpg', path: 'p9', inline: true, mime: 'image/jpeg', cid: 'ii_abc123' }, { name: 'report.pdf', path: 'pd', mime: 'application/pdf' }];
const mt = OV.cidMatch(['cid:image004.png@01DC0000.AAAA0000', 'cid:ii_abc123', 'cid:image001.png@01DC0000.AAAA0000'], ia);
ok(mt[0].path === 'p4' && mt[1].path === 'p9' && mt[2].path === 'p1', 'pasted pictures go back to their place: by Content-ID, else by name (Outlook "image004.png@…")');
ok(OV.cidMatch(['cid:unknown-1', 'cid:unknown-2'], [{ name: 'a.png', path: 'a', inline: true, mime: 'image/png' }, { name: 'b.png', path: 'b', inline: true, mime: 'image/png' }]).map(x => x.path).join() === 'a,b' && OV.cidMatch(['cid:x'], [{ name: 'r.pdf', path: 'r', mime: 'application/pdf' }])[0] === null, 'no Content-ID / name match: the inline pictures in order; never a PDF');
ok(/const ORIG_SANDBOX = 'allow-same-origin allow-popups allow-popups-to-escape-sandbox'/.test(app) && !/ORIG_SANDBOX = '[^']*allow-scripts/.test(app) && !/ORIG_SANDBOX = '[^']*allow-forms/.test(app), 'the original view runs in a frame with no scripts and no forms');
ok(app.includes(`"default-src 'none'; img-src data:" + (remote ? ' https: http:' : '')`) && /Load ' \+ d\.remoteN \+ ' external picture\(s\)/.test(app), 'outside pictures are not loaded until the person clicks "Load external pictures"');
ok(/doc\.querySelectorAll\('script,noscript,iframe,frame,frameset,object,embed,applet,form,input,button/.test(grab(app, 'cleanEmailHtml')) && /n\.startsWith\('on'\)/.test(grab(app, 'cleanEmailHtml')), 'scripts, frames, plugins, forms and on… handlers are removed before showing');
ok(/#divRplyFwdMsg, #appendonsend, div\.gmail_quote, blockquote\[type="cite"\]/.test(grab(app, 'collapseQuoted')), 'long threads: the quoted history (Outlook / Gmail / Apple) is folded under "Show quoted text"');
const ms2 = grab(app, 'makeSnapshot');
ok(/from\('msg_snap'\)\.insert\(\{ msg: m\.id/.test(ms2) && /neq\('state', 'making'\)/.test(ms2) && /state: 'failed'/.test(ms2) && /\(s\.tries \|\| 0\) >= 3/.test(grab(app, 'autoSnapshots')) && /'CHR-001212'/.test(grab(app, 'autoSnapshots')), 'snapshots: one device per email (claimed), failures kept with the reason and retried up to 3 times, CHR-001212 first, newest first');
ok(/window\.__hdAttach = f => addFiles\(\[\]\.concat\(f\)\)/.test(app) && /ClipboardItem\(\{ 'image\/png'/.test(app), 'snapshot: open, download, copy as image, attach to the reply / forward box');

// ---- 1 Dec 2026: "Send to SMO" fills itself (i-CARE, validation, GlobeMed files, AI reading of the files, picture text) ----
const SF = load(app, ['esc', 'textToHtml', 'SMO_SUBJECTS', 'SMO_REQUIRED', 'smoPrefill', 'smoSubject', 'smoEmailHtml']);
const tk1 = { member: '22334455', memberName: 'TEST NAME', mobile: '', icare: { admin: { individual: '22334455', name: 'TEST ADHERENT', mobile: '+201001234567', holder: 'TEST HOLDER CO', contract: 'C-1' } }, validation: { diagnosis: '', result: [] }, aiRead: { data: { diagnosis: 'IBS and gastritis', items: [{ name: 'TESTMED A 10MG' }, { name: 'TESTMED B' }, { name: 'TESTMED A 10MG' }] } } };
const P1 = SF.smoPrefill(tk1, null, {});
ok(P1.member.v === '22334455' && P1.name.v === 'TEST ADHERENT' && P1.name.src === 'icare' && P1.mobile.v === '01001234567' && P1.holder.v === 'TEST HOLDER CO' && P1.diagnosis.v === 'IBS and gastritis' && P1.diagnosis.src === 'ai' && P1.medicines.v === 'TESTMED A 10MG, TESTMED B', 'SMO form: i-CARE name / mobile (+20 → 0) / holder, diagnosis and medicines from the AI reading, duplicates once');
const P2 = SF.smoPrefill({ member: '', msgs: [], validation: { diagnosis: 'Psoriasis', holder: 'V HOLDER', result: [{ name: 'COSENTYX' }] } }, { member_name: 'H NAME', policy_holder: 'H HOLDER', contract: 'H-9' }, { read: { member: '٢٢٣٣٤٤٥٥', diagnosis: 'X', mobile: '01112223334' }, case: { reason: 'Unjustified procedure' } });
ok(P2.member.v === '22334455' && P2.member.src === 'ai' && P2.name.v === 'H NAME' && P2.holder.v === 'V HOLDER' && P2.holder.src === 'validation' && P2.diagnosis.v === 'Psoriasis' && P2.diagnosis.src === 'validation' && P2.medicines.v === 'COSENTYX' && P2.mobile.v === '01112223334' && P2.reason.v === 'Unjustified procedure' && /procedure/.test(P2.required.v), 'SMO form: the validation wins over the AI reading; card from the files (Arabic digits); reason and "Required" from the case');
const P3 = SF.smoPrefill({ member: '12345678' }, null, { ocr: { card: '', medicines: 'PIC MED 5MG' } });
ok(P3.medicines.v === 'PIC MED 5MG' && P3.medicines.src === 'ocr' && P3.diagnosis.v === '' && P3.reason.v === 'Unjustified protocol' && /followed up chronically/.test(P3.required.v), 'SMO form: picture text as the last source; nothing invented when nothing is found; usual reason text');
ok(SF.smoSubject('Chronic Validation and optimization', '22334455', 'CHR-000999') === 'Chronic Validation and optimization (22334455) [CHR-000999]', 'SMO subject in the usual shape + the ticket number (the SMO reply joins the ticket)');
const H1 = SF.smoEmailHtml({ member: '22334455', name: 'A <b>x</b>', mobile: '01001234567', holder: 'H & Co', diagnosis: 'IBS', medicines: 'M1, M2', required: 'unjustified protocol', note: 'line1\nline2', urgent: true, ref: 'CHR-000999' });
ok(/Kindly arrange the <b>Consultation<\/b> for the below case/.test(H1) && /<b>ID:<\/b> <span dir="auto">22334455/.test(H1) && /Risk Carrier:.*Sarwa Life Insurance/.test(H1) && /A &lt;b&gt;x&lt;\/b&gt;/.test(H1) && /H &amp; Co/.test(H1) && /line1<br>line2/.test(H1) && /URGENT/.test(H1) && !/<b>x<\/b>/.test(H1), 'SMO email: the team\'s format (ID / Diagnosis / Required + the member table), every value escaped');
ok(!/<li><b>Diagnosis/.test(SF.smoEmailHtml({ member: '1', diagnosis: '' })), 'SMO email: an empty line is left out');
const sfo = grab(app, 'smoFilesOf'), ssd = grab(app, 'smoSendDialog');
ok(/isPic\(a\) \? picHidden\(a\) : a\.cls === 'ignore'/.test(sfo) && /\+a\.size < 2500/.test(sfo) && !/inline/.test(sfo.split('picHidden')[0]), 'SMO files: pasted content pictures included, signatures / logos / tiny icons left out');
ok(/files: extra, reuseAtts: files\.filter\(a => pick\.has\(a\.path\)\)/.test(ssd) && /addEventListener\('drop'/.test(ssd) && /removeEventListener\('paste', onPaste\)/.test(ssd) && /if \(!confirm\('Send this case to '/.test(ssd) && /fixedId: 'out_smo_'/.test(ssd), 'Send to SMO: add files (button / drop / paste), the ticket files ticked, confirm before sending, one outbox id (no double send)');
ok(/\(!val\('diagnosis'\) \|\| !val\('medicines'\)\)\) readFiles\(false\)/.test(ssd) && /SMO_READ\.has\(key\)/.test(grab(app, 'smoReadFiles')), 'Send to SMO: reads the files only when the diagnosis or the medicines are missing, once per set of files');

// ---- 1 Dec 2026: one SMO register – HealPath's automatic reply, the report file name, booking / seen dates, stages, saving, paste ----
const ACK = 'Dear, Thank you for reaching out to HealPath. This is an automated response confirming that we have successfully received your request, and our team is currently reviewing it. Service Level Agreement (SLA) Initial Response: Within 24 working hours Appointment Scheduling & Final Report: Within 72 working hours';
ok(SP1(ACK).kind === 'ack', 'HealPath automatic "received" reply is NOT the report (its SLA text says "Final Report")');
const ackE = SE('msg.in', '2026-11-10T09:01:00Z', { fromEmail: smo, subject: 'Re: Chronic Validation and optimization (12345678)', text: ACK, atts: [] });
cs = SM.smoCaseFromEvents([sentS, ackE], bannersS); ok(cs.status === 'Sent to SMO' && !cs.replied_at && !cs.last_smo_at && cs.smo_emails === 0, 'automatic reply: the case stays "Sent", no report date, the reminder clock is not reset');
const repSmall = SE('msg.in', '2026-11-16T09:00:00Z', { fromEmail: smo, text: 'Please accept our apologies for the delay. Kindly be informed that the document is here.', atts: [{ name: '12345678_Test_Name_SMO_report.jpeg', mime: 'image/jpeg', size: 60000, path: 'r9' }] });
cs = SM.smoCaseFromEvents([sentS, appt, repSmall], bannersS); ok(cs.status === 'SMO replied' && cs.replied_at === '2026-11-16T09:00:00Z' && cs.booking_confirmed_at === '2026-11-12' && cs.seen_at === '2026-11-15', 'report recognised by its file name "<card>_<Name>_SMO_report" (even small); booking confirmed on the appointment email; seen = the appointment day');
const repAckBody = SE('msg.in', '2026-11-16T09:00:00Z', { fromEmail: smo, text: ACK, atts: [{ name: '12345678_Test_SMO_report.pdf', mime: 'application/pdf', size: 90000, path: 'r8' }] });
ok(SM.smoCaseFromEvents([sentS, repAckBody], bannersS).status === 'SMO replied', 'an automatic-looking text WITH the report file is still the report');
ok(SM.smoReportFile({ name: '99887766_Test_Name_SMO_Report.jpeg' }) && SM.smoReportFile({ name: 'final report.pdf' }) && !SM.smoReportFile({ name: 'image001.png' }), 'report file names');
const SVR = new Function('const DAY = 864e5;\n' + ['smoStage', 'smoAvoided'].map(n => strip(grab(srv, n))).join('\n') + '\nreturn { smoStage, smoAvoided };')();
const AP = load(app, ['fmtEgp', 'SMO_STAGES', 'SMO_CONFIRM_DAYS', 'SMO_REMIND_DAYS', 'smoStage', 'smoSaving', 'smoSavingText', 'smoReminderDue', 'smoAttention', 'smoParsePaste']);
const cases = [{ status: 'Draft' }, { status: 'Sent to SMO', sent_at: 'x' }, { status: 'Waiting for SMO', sub_status: 'appointment', appointment_at: '2026-11-15' }, { status: 'Waiting for SMO', booking_confirmed_at: '2026-11-12', seen_at: '2026-11-15' }, { status: 'SMO replied', replied_at: 'x' }, { status: 'Decision recorded' }, { status: 'Closed', replied_at: 'x' }];
ok(cases.map(AP.smoStage).join('|') === 'New|Sent to second party|Booking confirmed|Seen by doctor|Report received|Decision recorded|Closed' && cases.every(c => AP.smoStage(c) === SVR.smoStage(c)), 'the 7 stages, the same in the app and on the server');
const money = [{ estimate_amount: 10000, our_decision: 'Rejected' }, { estimate_amount: 10000, our_decision: 'Partially approved', approved_part: 4000 }, { estimate_amount: 10000, our_decision: 'Partially approved' }, { estimate_amount: 10000, our_decision: 'Approved' }, { estimate_amount: 10000, our_decision: 'Pending' }, { estimate_amount: 10000, outcome: 'Rejected after SMO' }, { estimate_amount: 0, our_decision: 'Rejected' }, { amount_requested: 1000, months: 3, outcome: 'Rejected after SMO' }];
ok(money.map(AP.smoSaving).join(',') === '10000,6000,0,0,0,10000,0,3000' && money.every(c => AP.smoSaving(c) === SVR.smoAvoided(c)), 'saving: Rejected = estimate · Partial = estimate − approved part · Approved / Pending = 0 · imported row: SMO outcome · old monthly rule kept – same in app and server');
ok(/10,?000 − 4,?000 = 6,?000/.test(AP.smoSavingText(money[1])) && /enter the approved part/.test(AP.smoSavingText(money[2])) && /No case estimate/.test(AP.smoSavingText({})), 'the saving formula is shown on the case');
const pz = AP.smoParsePaste('Kindly arrange the Consultation for the below case:\n \n* ID: 11223344\n* Diagnosis: IBS and gastritis .\n* Required: unjustified protocol ( protocol is not followed up chronically, need validation whether it is a suitable and medically justified protocol or not)\nMobile 0100 000 0001');
ok(pz.member === '11223344' && pz.conf.member === 'high' && pz.diagnosis === 'IBS and gastritis' && /^unjustified protocol \( protocol is not followed/.test(pz.required) && pz.reason === 'Unjustified protocol' && pz.mobile === '01000000001' && !pz.urgent, 'WhatsApp paste (the team own text): ID, Diagnosis, Required, reason, mobile');
const pa = AP.smoParsePaste('عاجل\nرقم الكارنيه: ٢٢٣٣٤٤٥٥\nالتشخيص: روماتويد\nالمطلوب: تقييم العملية');
ok(pa.member === '22334455' && pa.diagnosis === 'روماتويد' && pa.reason === 'Unjustified procedure' && pa.urgent, 'Arabic paste: card (Arabic digits), diagnosis, required, urgent');
const pb = AP.smoParsePaste('member 12345678 needs review'); ok(pb.member === '12345678' && pb.conf.member === 'review' && AP.smoParsePaste('12345678 and 87654321').member === '', 'a bare number is marked "check"; two numbers – none is guessed');
const nowA = Date.parse('2026-12-01T10:00:00Z');
ok(/booking not confirmed yet – 4 days/.test(AP.smoAttention({ status: 'Sent to SMO', sent_at: '2026-11-27T09:00:00Z' }, nowA)) && AP.smoAttention({ status: 'Sent to SMO', sent_at: '2026-11-30T09:00:00Z' }, nowA) === '' && /not sent to the second party/.test(AP.smoAttention({ status: 'Draft', channel: 'WhatsApp', created_at: '2026-11-25T09:00:00Z' }, nowA)) && AP.smoAttention({ status: 'Draft', channel: 'Email', created_at: '2026-11-25T09:00:00Z' }, nowA) === '', 'needs attention: not confirmed after 3 days; a WhatsApp / phone case not sent after 3 days');
const rbS = grab(srv, 'smoRebuild');
ok(/contains\('linked_tickets', \[no\]\)/.test(rbS) && /SMO_SAME_CASE_DAYS \* DAY/.test(rbS) && /eq\('member', card\)\.not\('ticket', 'is', null\)\.neq\('ticket', no\)/.test(rbS) && /depth/.test(rbS) && /keepIfSet\('booking_confirmed_at'/.test(rbS), 'a separate email of the same member within 60 days joins the existing case (linked), never a second case; dates typed by a person are kept');
ok(/'Client \(NASCO\)' : 'Email'/.test(rbS), 'NASCO "WGA-…" threads that reach SMO are marked Client (NASCO)');
const nd = grab(app, 'smoNewDialog');
ok(/dupBox\.childNodes\.length && !confirm\(/.test(nd) && /source: 'helpdesk'/.test(nd) && /icareAsk\(tk\)/.test(nd) && !/queueReply/.test(nd), 'New SMO case: warns about an open case of the same member, asks i-CARE, sends nothing');
ok(/'1 client files'/.test(grab(app, 'smoZip')) && /emit\('audit'/.test(grab(app, 'smoZip')), 'case folder (zip): client files / sent / SMO report, audit-logged');

// the card used to join a separate email to its case must really match 8 digits (a shell-escaping slip once made it /^d{6,10}$/)
const cardRe = (rbS.match(/const card = (\/\^\\d\{6,10\}\$\/)/) || [])[1], subjRe = (rbS.match(/match\((\/\(\?<!\\d\)\\d\{8\}\(\?!\\d\)\/)\)/) || [])[1];
ok(!!cardRe && !!subjRe && new RegExp(cardRe.slice(1, -1)).test('22334455') && ('RE: Chronic Validation and optimization ( 22334455)'.match(new RegExp(subjRe.slice(1, -1))) || [])[0] === '22334455', 'SMO linking: the card number regexes are intact and match');
ok(!/[\x01-\x08\x0b\x0c\x0e-\x1f]/.test(srv) && !/[\x01-\x08\x0b\x0c\x0e-\x1f]/.test(app), 'no control characters in the app or the server (no broken regex)');

ok(!SM.smoBanner({ name: '33445566_Test_SMO_report.jpeg', mime: 'image/jpeg', size: 70000 }, new Set([70000])) && SM.smoBanner({ name: 'x.jpeg', mime: 'image/jpeg', size: 70000 }, new Set([70000])), 'a file named "..._SMO_report" is never taken for the banner, even when its size repeats');

const CR = new Function(['SMO_REASON_LIST', 'smoCanonReason'].map(n => strip(grab(srv, n))).join('\n') + '\nreturn { smoCanonReason };')();
ok(CR.smoCanonReason('Unjustified Protocol') === 'Unjustified protocol' && CR.smoCanonReason(' unjustified  procedure ') === 'Unjustified procedure' && CR.smoCanonReason('Protocol Simpone') === 'Protocol Simpone' && /channel: 'Register'/.test(srv), 'register import: reasons written the same way (capitals / spaces only), channel "Register"');

const rbA = grab(srv, 'smoRebuild');
ok(/is\('ticket', null\)\.eq\('member', card\)/.test(rbA) && /cur = near\[0\]\[0\]; adopt = true/.test(rbA) && /for \(const k of \['sent_at', 'replied_at'\]\) if \(cur\[k\]\) delete auto\[k\]/.test(rbA) && /auto\.ticket = no/.test(rbA), 'one row per case: an email case adopts the imported register row of the same card (register dates and values kept)');
ok(/await ticketHistorical\(no\) && c\.status !== 'Closed'/.test(rbA) && /d\.historical/.test(grab(srv, 'ticketHistorical')), 'history-import cases (handled in Outlook) are never "needs attention": the register status, else Closed');
ok(/\.is\('import_key', null\)/.test(srv) && /joinsTicketCase: merged/.test(srv) && /\(hit\[k\] == null \|\| hit\[k\] === ''\)/.test(srv), 'register import: a case already on a ticket gets the register values in its EMPTY fields only – no second row');

ok(/t\.status === 'Closed' && !\(t\.historical && meta\.folder === 'Done'\)/.test(grab(app, 'findThread')), 'history import: our first sent email of an old thread may join its (closed) history ticket – same subject and people; live closed tickets still never take an Outlook email');

const rbB = grab(srv, 'smoRebuild'), iAck = rbB.indexOf("!c.acked_at) return { no, skip"), iLink = rbB.indexOf("eq('member', card).not('ticket', 'is', null)"), iOnly = rbB.indexOf("skip: 'only the automatic reply of SMO'"), iAdopt = rbB.indexOf("is('ticket', null).eq('member', card)");
ok(iAck > 0 && iAck < iLink && iLink < iOnly && iOnly < iAdopt, 'a ticket with only the SMO automatic reply joins the member case; it never opens a case or takes a register row');

// ---- 1 Dec 2026: Reply All check – the banner said 2, the view showed 0 (CHR-001370 / 001371) ----
const RA = load(app, ['recipTokens', 'recipText', 'ownMailbox', 'isOwnRecip', 'recipsReadable', 'recipMissing', 'recipMissAt', 'recipFlagged', 'openT'], "const DB = { settings: { general: { mailbox: 'chronic@sarwa.life' } } };\nconst normDigits = s => String(s);\n");
const outR = (recips, extra) => ({ kind: 'out', outId: 'o' + Math.random(), to: 'A Person <a@x.test>', cc: 'B Person <b@x.test>', recips, missing: [], ...(extra || {}) });
const emptyR = [{ name: '', type: 'to', email: '' }], okR = [{ type: 'to', email: 'a@x.test' }, { type: 'cc', email: 'b@x.test' }], shortR = [{ type: 'to', email: 'a@x.test' }];
ok(RA.recipMissing(outR(emptyR)).length === 0 && RA.recipMissing(outR(okR)).length === 0 && RA.recipMissing(outR(shortR)).map(x => x.email).join() === 'b@x.test', 'Reply All check: a Sent copy read before Exchange filled it (one emptyR entry) is NOT "everyone missing"; a real miss is still found');
const tksR = [['Open', {}], ['Resolved', {}], ['Closed', {}], ['Open', { merged: true }], ['Resolved', { reviewed: true }], ['Pending', { fixed: true }], ['Resolved', { unreadable: true }]].map(([status, o], i) => {
  const m = outR(o.unreadable ? emptyR : shortR, { missFixed: o.fixed ? 'x' : undefined, missReviewed: o.reviewed ? 'x' : undefined }); return { no: 'T' + i, status, mergedInto: o.merged ? 'T0' : '', msgs: [m] }; });
// the banner (viewTickets) and the list (viewMatch inside compute) both use VIEW_DEFS.recipmiss.f = recipFlagged; the old view added "open only"
const bannerN = tksR.filter(t => RA.recipFlagged(t)).length, listN = tksR.filter(t => RA.recipFlagged(t) && !t.mergedInto).length, oldView = tksR.filter(t => !t.mergedInto && RA.openT(t) && RA.recipMissAt(t).length > 0).length;
ok(bannerN === 3 && listN === 3 && oldView === 1, 'banner count = view count for open, answered (Resolved) and Closed tickets; merged, reviewed, re-sent and unreadable ones are in neither (the old view showed 1 of 3)');
ok(/recipmiss: \{[^\n]*f: t => recipFlagged\(t\) \}/.test(app) && /missed = viewTickets\('recipmiss'\)/.test(app) && /attMiss = viewTickets\('attmiss'\)/.test(app) && /failed = viewTickets\('notsent'\)/.test(app), 'the banner counts with the views\' own rules (Reply All, attachments, replies not sent)');
const fp = grab(app, 'menuSections');
ok(!/VIEW_DEFS\.[a-z]+\.f\(/.test(fp) && ['unresolved', 'awaiting', 'mine', 'unassigned', 'review', 'custresp', 'needid', 'notsent', 'responded', 'overdue', 'today', 'recipmiss', 'attmiss'].every(k => fp.includes("v('" + k + "'") || fp.includes("some('" + k + "'")) && /viewMatch\(k, VD, t, S\.get\(t\.no\)\)/.test(fp) && /n: vc\(key\)/.test(fp), 'every left-pane counter uses the list rule of its view (one function: viewMatch)');
ok(/if \(!viewMatch\(view, VD, t, s\)\) continue;/.test(app) && /LIST\.allN > LIST\.last\.length/.test(app) && /what: 'Counter mismatch'/.test(app) && /history\.replaceState/.test(app), 'the list: same rule; "N more hidden by your filters" notice; a banner number that the list does not show is recorded (health report)');
ok(/missReviewFor: m\.outId/.test(grab(app, 'recipReviewDialog')) && /if \(!note\.value\.trim\(\)\) return note\.focus\(\)/.test(grab(app, 'recipReviewDialog')) && !/queueReply/.test(grab(app, 'recipReviewDialog')) && /d\.missReviewFor/.test(app), '"Mark as reviewed": a note is required, nothing is sent, the flag clears');
ok(/sendMissingDialog\(t, m, miss\)/.test(grab(app, 'recipMissPanel')) && /Outlook sent it to: /.test(grab(app, 'recipMissPanel')) && /Missing: /.test(grab(app, 'recipMissPanel')), 'the view lists each flagged reply: should reach / Outlook sent it to / missing, with Resend (a person) and Mark as reviewed');
ok(/async function replyAllHealth/.test(srv) && /await replyAllHealth\(now\)/.test(srv) && /'Counter mismatch'/.test(grab(srv, 'replyAllHealth')) && /unreadable\+\+/.test(grab(srv, 'replyAllHealth')), 'daily health report: Reply All check line + any banner / counter that did not match its list');

// ---- 2 Dec 2026: roles, menu, Team workload, queue auto-assign, policy tasks, member card, pictures ----
const RL = (role) => load(app, ['roleOf', 'isMgr', 'MGR_VIEWS', 'canSeeView', 'MGR_PAGES'], 'const ME = ' + JSON.stringify({ role }) + ';\n');
const ag = RL('agent'), sn = RL('senior'), sv = RL('supervisor'), ad = RL('admin'), as = RL('assessor');
ok(!ag.canSeeView('review') && !ag.canSeeView('pendall') && !ag.canSeeView('pr:Missing documents') && !ag.canSeeView('rejected') && !ag.canSeeView('needidold') && ag.canSeeView('mine') && ag.canSeeView('smoall') && ag.canSeeView('needid') && !as.canSeeView('pending') && !ag.isMgr(), 'Agent: no Pending / Decisions / Supervisor review views (typed links refused too); own work, SMO and Needs member ID stay');
ok(sn.canSeeView('review') && sn.canSeeView('pendall') && sv.canSeeView('rejected') && ad.canSeeView('pr:Missing documents') && sn.isMgr() && sv.isMgr() && ad.isMgr() && ag.MGR_PAGES.has('reports') && ag.MGR_PAGES.has('contacts') && ag.MGR_PAGES.has('ignored') && !ag.MGR_PAGES.has('smo'), 'Senior / Supervisor / Admin see the management views; Reports, Contacts, Emails not turned into tickets are management pages; SMO & savings is not');
ok(/const V = MGR_PAGES\.has\(r\.name\) && !isMgr\(\) \? \(\) => noAccessView\(r\.name\)/.test(app) && /if \(!canSeeView\(view\)\) return noAccessView\('view ' \+ view\);/.test(app) && /body:not\(\.is-mgr\) \.rail a\[data-r="reports"\]/.test(app), 'a typed link to a management page / view shows "Not available for your role" (and is audit-logged)');
// the menu's sections and roles: see STEP3-MENU
ok(/title: 'Team queues', open: true, add: canClose\(\)/.test(fp) && /x\.add \? el\('button'/.test(grab(app, 'folderPane')) && /i\.fd && canClose\(\)/.test(grab(app, 'folderPane')), 'menu: only a Supervisor / Admin adds or edits queues');
const mig2 = fs.readFileSync(path.join(root, 'supabase/migrations/20261202090000_roles_senior_guard.sql'), 'utf8');
ok(/role in \('admin', 'supervisor', 'senior', 'assessor', 'agent'\)/.test(mig2) && /sec = 'folders' and r in \('admin', 'supervisor'\)/.test(mig2) && /if r = 'admin' then return new/.test(mig2) && /fromIgnored/.test(mig2) && /auth\.uid\(\) is null then return new/.test(mig2) && /'senior'/.test(fs.readFileSync(path.join(root, 'supabase/functions/team/index.ts'), 'utf8')), 'database: Senior role allowed; settings / queues / tickets from ignored emails refused for a role that may not change them (server and bridges unaffected)');
// Team workload: the number = its list
const AK = load(app, ['BIZ_TZ', 'TZ_OFF', 'tzOff', 'bizParts', 'bizAt', 'bizDay0', 'openT', 'WAIT_ST', 'AGENT_KINDS', 'agentKind'], 'const needsReply = t => !!t.needs;\n');
const now0 = Date.parse('2026-12-02T12:00:00Z');
const tw = [{ agent: 'A', status: 'Open', needs: true }, { agent: 'A', status: 'Open', needs: false }, { agent: 'A', status: 'Pending' }, { agent: 'A', status: 'Resolved', resolvedAt: '2026-12-02T09:00:00Z' }, { agent: 'A', status: 'Closed', resolvedAt: '2026-11-28T09:00:00Z' }, { agent: 'B', status: 'Open' }, { agent: 'A', status: 'Open', mergedInto: 'X' }, { agent: '', status: 'Open' }];
const kc = (k, n, s) => tw.filter(t => AK.agentKind(k, n, t, s || {}, now0)).length;
ok(kc('open', 'A') === 3 && kc('waiting', 'A') === 1 && kc('answered', 'A') === 1 && kc('closedtoday', 'A') === 1 && kc('closedweek', 'A') === 2 && kc('overdue', 'A', { overdue: true }) === 3 && kc('open', 'Unassigned') === 1 && kc('open', 'B') === 1, 'Team workload: open / waiting / answered / closed today / closed 7 days / overdue per agent – one rule for the number and its list (merged never counted)');
ok(/agentKind\(k, n, t, s, now\)/.test(grab(app, 'dashboard')) && /id = 'a:' \+ k \+ ':' \+ n/.test(grab(app, 'dashboard')) && /f: \(t, s\) => agentKind\(kind, name, t, s\)/.test(grab(app, 'viewDef')) && /if \(!all\) rows = rows\.filter\(n => n === me\(\)\)/.test(app) && /startsWith\('a:'\)/.test(grab(app, 'viewDef')), 'Team workload links open exactly the counted tickets; an Agent / Senior sees only his own row');
// queue auto-assign
const QA = load(app, ['BIZ_TZ', 'TZ_OFF', 'tzOff', 'bizParts', 'QA_DEFAULT', 'inWorkHours', 'queueAssignee'], '');
const mkD = (tickets, agents, hours) => ({ settings: { agents, hours: hours || { days: [0, 1, 2, 3, 4, 5, 6], start: 0, end: 24 } }, tickets: new Map(tickets.map((t, i) => ['T' + i, t])) });
const ppl = [{ name: 'A', avail: true }, { name: 'B', avail: true }, { name: 'C', avail: false }, { name: 'F', avail: false }];
const openT3 = n => Array.from({ length: n }, () => ({ agent: 'A', status: 'Open' }));
const fq = a => ({ id: 'q1', name: 'Q', assign: { on: true, members: ['A', 'B', 'C'], ...a } });
ok(QA.queueAssignee(fq({}), mkD(openT3(2), ppl), now0).agent === 'B' && /fewest open/.test(QA.queueAssignee(fq({}), mkD(openT3(2), ppl), now0).why), 'queue: fewest open tickets first; a person with Auto-assign Off is skipped');
ok(QA.queueAssignee(fq({ owner: 'A' }), mkD(openT3(2), ppl), now0).agent === 'A' && QA.queueAssignee(fq({ owner: 'C' }), mkD([], ppl), now0).agent === 'A', 'queue: the default owner gets it while available, else the people');
ok(QA.queueAssignee(fq({ members: ['A'], max: 2 }), mkD(openT3(2), ppl), now0).agent === '' && QA.queueAssignee(fq({ members: ['A'], max: 2, fallback: 'F' }), mkD(openT3(2), ppl), now0).agent === 'F', 'queue: maximum open tickets per person; nobody available → fallback person, or nobody');
const rrD = mkD([{ agent: 'A', status: 'Open', qAssign: { q: 'q1', agent: 'A', at: '2026-12-02T10:00:00Z' } }, { agent: 'B', status: 'Open', qAssign: { q: 'q1', agent: 'B', at: '2026-12-02T11:00:00Z' } }], ppl);
ok(QA.queueAssignee(fq({ mode: 'rr' }), rrD, now0).agent === 'A' && QA.queueAssignee(fq({ hours: true }), mkD([], ppl, { days: [0], start: 9, end: 10 }), Date.parse('2026-12-02T12:00:00')).agent === '' && QA.queueAssignee({ id: 'q', assign: { on: false } }, mkD([], ppl), now0) === null, 'queue: round-robin after the last one; outside working hours nobody (or the fallback); switched off = nothing');
ok(/if \(!out\.agent\) \{ const qa = queueAutoAssign/.test(app) && /if \(!t \|\| t\.agent \|\| !openT\(t\)/.test(grab(app, 'queueAssignAfterMove')) && /Auto-assigned to ' \+ v\.agent \+ ' – queue '/.test(app), 'queue auto-assign never takes a ticket that has an agent; the reason is in the ticket history');
// policy tasks
const PT = load(app, ['TASK_RE', 'TASK_CONTRACT_RE', 'TASK_WHOLE_RE', 'TASK_ONE_RE', 'policyTaskScore'], 'const domainOf = e => (String(e || "").toLowerCase().split("@")[1] || "").trim();\n');
const KD = new Set(['broker.test']);
ok(PT.policyTaskScore('Renewal', 'Kindly renew chronic medications for this active contract 123456 then provide us with the chronic report in a PDF', 'a@broker.test', KD, false).level === 'high'
  && PT.policyTaskScore('Chronic', 'Please renew the chronic medications of the mentioned policy on system: Contract Number: 1234567', 'x@other.test', new Set(), false).level === 'high'
  && PT.policyTaskScore('chronic for Hassan id: 12345678', 'please find the chronic list', 'a@broker.test', KD, false).level === ''
  && PT.policyTaskScore('Medicines', 'please approve my monthly medicines', 'a@broker.test', KD, false).level === '', 'policy task: whole-contract renewal / report = high; one member\'s request (labelled ID) or a normal request = nothing');
ok(/taskRuleOf\(\) === 'auto'/.test(app) && /mode: 'suggest-then-auto', autoFrom: '2026-12-09'/.test(app) && /if \(inTaskQueue\(t\) \|\| policyTaskOf\(t\)\.level === 'high'\) return false;/.test(app), 'Chronic Task: suggest only until 9 Dec, then automatic for high confidence; a policy task is not "Needs member ID"');
// member card: GlobeMed + i-CARE must agree
const BA = load(app, ['sameName', 'bothAgree'], '');
const kn = new Map([['12345678', { name: 'AHMED ALI HASSAN' }]]);
ok(BA.bothAgree({ member: '12345678', icare: { admin: { individual: '12345678', name: 'Ahmed Ali Hassan' } } }, [], kn).no === '12345678' && BA.bothAgree({ member: '', icare: { admin: { individual: '12345678', name: 'X' } } }, [{ no: '12345678' }], kn) !== undefined
  && BA.bothAgree({ member: '12345678', icare: { admin: { individual: '87654321' } } }, [], kn) === null && BA.bothAgree({ member: '87654321', icare: { admin: { individual: '87654321' } } }, [], kn) === null
  && BA.bothAgree({ member: '12345678', icare: { admin: { individual: '12345678', name: 'Mona Samir Fathy' } } }, [], kn) === null, 'member card confirmed automatically ONLY when the GlobeMed files and i-CARE have the number and the names do not disagree');
ok(/src: 'pic', text: pics\.join/.test(grab(app, 'cardParts')) && /src: 'later'/.test(grab(app, 'cardParts')) && /src: 'doc'/.test(grab(app, 'cardParts')) && /\.size <= 3\) docs\.push/.test(grab(app, 'cardParts')) && /src: 'sender'/.test(grab(app, 'cardParts')), 'card search: every later email and note, picture text, PDF / Excel (lists of many members skipped), a private sender\'s confirmed card');
// pictures: Outlook's own list
const OI = load(app, ['outlookInline'], '');
const at3 = [{ name: 'image004.png' }, { name: 'report.pdf' }, { name: 'image004.png' }];
OI.outlookInline(at3, [{ name: 'IMAGE004.png', type: 1, inline: true }, { name: 'report.pdf', type: 1, inline: false }, { name: 'image004.png', type: 1, inline: false }, { name: 'x.msg', type: 5 }]);
ok(at3[0].inline === true && at3[1].inline === false && at3[2].inline === false && OI.outlookInline([{ name: 'a.png', inline: true }], null)[0].inline === true, 'pictures: Outlook\'s own list decides pasted-in-text vs attachment (same names matched in order); no list = unchanged');
ok(/outlookInline\(flat\.atts, \(opts\.meta \|\| \{\}\)\.atts\)/.test(app) && /const origDefault = \(\) => lsGet\('hd-origview2', '1'\) === '1'/.test(app) && /!placed\.has\(a\.path\)/.test(grab(app, 'origDoc')) && /pics\.length && !origOn\(m\)/.test(app), 'import uses Outlook\'s list; Original view is the team default; pasted pictures the email does not place are added; no picture shown twice');

// ---- 3 Dec 2026: CHR-001585 – an email to a Call Center request with no email address ("Reply has no recipient") ----
const NR = load(app, ['hasMailAddr', 'ticketHasEmail', 'replyCovered'], '');
const tInfo = { mcc: { id: 'MCC-1' }, requester: { name: 'Test Member', email: '' }, msgs: [{ kind: 'in', mcc: true, fromEmail: '' }, { kind: 'out', portal: true, state: 'sent', at: '2026-12-02T21:24:58Z', sentAt: '2026-12-02T21:25:24Z', text: 'pharmacy please' }] };
const failed = { kind: 'out', state: 'error', error: 'Reply has no recipient.', to: 'Test Member', cc: '', at: '2026-12-03T07:41:39Z', html: '<p>request documents</p>' };
tInfo.msgs.push(failed);
ok(/no email address on this request – the answer went through the Call Center \(2026-12-02 21:25\)/.test(NR.replyCovered(tInfo, failed)) && !NR.ticketHasEmail(tInfo), 'Info Desk request without email: a failed email is "not emailed – answered through the Call Center", not "not sent"');
const tMail = { requester: { email: 'client@example.test' }, msgs: [{ kind: 'in', fromEmail: 'client@example.test' }] };
const f2 = { kind: 'out', state: 'error', error: 'The operation failed.', to: 'client@example.test', at: '2026-12-02T10:00:00Z', html: '<p>Hello  there</p>' };
tMail.msgs.push(f2);
ok(NR.replyCovered(tMail, f2) === '', 'a real failure (an email address that did not go) stays "not sent"');
tMail.msgs.push({ kind: 'out', state: 'sent', at: '2026-12-02T10:05:00Z', sentAt: '2026-12-02T10:05:10Z', html: '<p>Hello there</p>', to: 'client@example.test' });
ok(/the same text went out 2026-12-02 10:05/.test(NR.replyCovered(tMail, f2)), 'a failed email whose same text went out afterwards is covered (the folder clears)');
ok(NR.hasMailAddr('A <a@b.co>') && !NR.hasMailAddr('Hala Ahmed') && !NR.hasMailAddr(''), 'an email address vs a name only');
ok(/if \(!forward && !hasMailAddr\(\[to, cc, bcc\]\.join\(' '\)\) && !ticketHasEmail\(t\)\) throw/.test(grab(app, 'queueReply')) && /if \(!canMail\) opts = \{ \.\.\.opts, noMail: true \}/.test(grab(app, 'pendingDialog')) && /chMail = !overlap && ticketHasEmail\(t\)/.test(app) && /!t\.mergedInto && !replyCovered\(t, m\)/.test(app), 'prevented: no email is queued to a request without an email address (reply box, Pending dialog, queue); "Replies not sent" ignores covered failures');

// ---- 3 Dec 2026: CHR-001290 – limits read on 30 Nov (10,000 used) shown as current; i-CARE gave back 6,481.60 afterwards ----
const LS = load(app, ['limitKind', 'chronicLimit', 'LIMIT_FRESH_MS', 'icareAgeMs', 'limitsExhausted', 'limitsStale', 'ageText'], '');
const drcX = d => ({ level: 'Disease Related Condition', desc: 'Combined DRC Limitation for: • Chronic related conditions - Egypt • Pre-existing conditions - Egypt', curr: 'EGP', ...d });
const old30X = { at: '2026-11-30T12:50:11Z', limits: [{ level: 'AML', desc: 'Annual Maximum Limit', curr: 'EGP', limit: 100000, used: 10312, balance: 89688 }, drcX({ limit: 10000, used: 10000, balance: 0 })] };
const now3X = Date.parse('2026-12-03T15:30:00Z');
ok(LS.limitsExhausted(old30X) && LS.limitsStale(old30X, now3X) && LS.ageText(LS.icareAgeMs(old30X, now3X)) === '3 days ago', 'the 30 Nov reading of CHR-001290 (exhausted) is OLD on 3 Dec – said so, read again, no "exhausted" reply offered');
const freshX = { at: '2026-12-03T15:00:00Z', limits: [{ level: 'AML', desc: 'Annual Maximum Limit', curr: 'EGP', limit: 100000, used: 3830.4, balance: 96169.6 }, drcX({ limit: 10000, used: 3518.4, balance: 6481.6 })] };
ok(!LS.limitsExhausted(freshX) && !LS.limitsStale(freshX, now3X) && LS.chronicLimit(freshX.limits).effective === 6481.6, 'the new reading: 6,481.60 usable, not exhausted, freshX');
ok(LS.limitsStale({ at: '2026-12-03T08:00:00Z', limits: old30X.limits }, now3X) && !LS.limitsStale({ at: '2026-12-03T08:00:00Z', limits: freshX.limits }, now3X), 'an exhausted reading is old after 6 h, a normal one after 24 h');
ok(/icareRereadIfOld\(t\);/.test(grab(app, 'icarePanel')) && /\(amlEx \|\| chEx\) && !limitsStale\(c\)/.test(grab(app, 'chronicSummary')) && /amlEx && !stale \?/.test(app) && /!stale && !amlEx && cov\.level === 'exhausted'/.test(app) && /limitsStale\(t\.icare\)/.test(grab(app, 'icareAutoAsk')), 'opening a ticket with an old reading reads i-CARE again (any status); exhausted replies need a reading of the last 24 h (6 h when exhausted)');

// ---- 3 Dec 2026: i-CARE asks for a one-time code (OTP) – the reader stops, a person signs in once (never got around) ----
const ib = fs.readFileSync(path.join(root, 'tools/portal-bridge/icare-bridge.mjs'), 'utf8');
const OT = new Function(grab(ib, 'OTP_RE') + '\n' + grab(ib, 'isOtpPage') + '\nreturn { isOtpPage };')();
ok(OT.isOtpPage('OTP Verification Enter OTP: Resend OTP Cancel Secure your account now', '') && OT.isOtpPage('', 'https://x/otpVerification.cfm') && !OT.isOtpPage('User Name : TEST [Log Out] Patient Information', 'https://x/index.cfm'), 'the i-CARE one-time-code page is recognised (text or address)');
ok(/if \(!g\.signIn\) throw new NeedsOtp/.test(grab(ib, 'login')) && (grab(ib, 'login').match(/isOtpPage\(/g) || []).length >= 2 && /process\.exit\(12\)/.test(ib) && !/fill\([^)]*otp/i.test(ib), 'reader: on the code page it stops (exit 12) – before and after the password – and never fills a code itself');
const sib = fs.readFileSync(path.join(root, 'tools/portal-bridge/Start-IcareBridge.ps1'), 'utf8'), sii = fs.readFileSync(path.join(root, 'tools/portal-bridge/Sign-In-Icare.ps1'), 'utf8');
ok(/\$code -eq 12\) \{[^\n]*Start-Sleep -Seconds 3600/.test(sib) && /-Visible -Login/.test(sii) && /Stop-ScheduledTask/.test(sii) && /Start-ScheduledTask/.test(sii) && /\[switch\] \$Login/.test(sib), 'one try an hour while a code is needed (no new code every 5 min); Sign-In-Icare.ps1: reader paused, visible window, the person types the code, reader restarted');

// ---- 4 Dec 2026: the verification code typed in Sarwa Chronic (encrypted for the reader only), the session kept alive ----
// why the session ended (shown in the app, the email and the health report)
const ER = new Function('const hm = (t) => new Date(t).toISOString().slice(11, 16);\n' + grab(ib, 'endReason') + '\nreturn { endReason };')();
const OT0 = Date.parse('2026-12-04T08:00:00Z'), OM = 60000, OS0 = (x) => ({ okAt: OT0, gaps: [], netFailFrom: 0, procStart: OT0 - 3600000, ...x });
ok(ER.endReason({ okAt: 0, gaps: [] }, OT0).code === 'first', 'session end: first sign-in');
ok(ER.endReason(OS0({ gaps: [{ from: OT0 + OM, to: OT0 + 40 * OM, kind: 'off' }] }), OT0 + 41 * OM).code === 'pc_off' && ER.endReason(OS0({ gaps: [{ from: OT0 + OM, to: OT0 + 40 * OM, kind: 'restart' }] }), OT0 + 41 * OM).code === 'pc_restart', 'session end: PC asleep / off, PC restarted (with from–to)');
ok(ER.endReason(OS0({ netFailFrom: OT0 + 2 * OM }), OT0 + 14 * OM).code === 'internet', 'session end: internet down 12 min');
ok(ER.endReason(OS0({}), OT0 + 12 * OM).code === 'idle' && ER.endReason(OS0({ gaps: [{ from: OT0 + OM, to: OT0 + 3 * OM, kind: 'sleep' }] }), OT0 + 12 * OM).code === 'idle', 'session end: idle 12 min (a 2-minute nap is not "PC off")');
ok(ER.endReason(OS0({ procStart: OT0 + 2 * OM }), OT0 + 3 * OM).code === 'reader_restart' && ER.endReason(OS0({}), OT0 + 3 * OM).code === 'icare_policy', 'session end: reader restarted / i-CARE ended a session in use (signed in elsewhere)');
// the app encrypts with the reader's public key; only the reader's private key opens it; the code is not in the ciphertext
const AE = new Function(grab(app, 'otpEncrypt') + '\nreturn { otpEncrypt };')();
const RSA = { name: 'RSA-OAEP', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' };
const kpA = await crypto.webcrypto.subtle.generateKey(RSA, false, ['encrypt', 'decrypt']), kpB = await crypto.webcrypto.subtle.generateKey(RSA, false, ['encrypt', 'decrypt']);
const pjA = await crypto.webcrypto.subtle.exportKey('jwk', kpA.publicKey);
const encA = await AE.otpEncrypt({ id: 'otp_test1', pub: { kty: 'RSA', n: pjA.n, e: pjA.e } }, '482913');
const ptA = JSON.parse(Buffer.from(await crypto.webcrypto.subtle.decrypt({ name: 'RSA-OAEP' }, kpA.privateKey, Buffer.from(encA, 'base64'))).toString('utf8'));
let openedB = true; try { await crypto.webcrypto.subtle.decrypt({ name: 'RSA-OAEP' }, kpB.privateKey, Buffer.from(encA, 'base64')); } catch { openedB = false; }
ok(ptA.c === '482913' && ptA.e === 'otp_test1' && Math.abs(Date.now() - ptA.t) < 10000 && /^[A-Za-z0-9+/=]{300,700}$/.test(encA) && !encA.includes('482913') && !openedB, 'OTP: encrypted in the app for this request only (another key cannot open it); the server’s size check fits');
ok(new RegExp(RSA.name).test(grab(ib, 'otpFlow')) && /modulusLength: 2048/.test(grab(ib, 'otpFlow')) && /\}, false, \['encrypt', 'decrypt'\]\);/.test(grab(ib, 'otpFlow')) && /o\.e === ev\.id && Math\.abs\(Date\.now\(\) - \(\+o\.t \|\| 0\)\) < 10 \* 60000/.test(grab(ib, 'otpFlow')), 'OTP: the reader makes a NEW non-exportable key per request and accepts only a code for THIS request, made in the last 10 minutes');
// the code never reaches a log: in the reader, "code" is only decrypted, checked, typed and wiped
const noStr = (s) => s.replace(/'(?:[^'\\\n]|\\.)*'/g, "''");
const flowCode = (noStr(grab(ib, 'otpFlow')).replace(/\/\/[^\n]*/g, '').match(/(?<![.\w])code\b/g) || []).length;
ok(flowCode === 5 && /const res = await typeOtp\(page, code\); code = '';/.test(grab(ib, 'otpFlow')) && !/log\(/.test(grab(ib, 'typeOtp')) && !/\bcode\b/.test(noStr(grab(ib, 'otpFormInfo'))), 'OTP: the reader never logs or sends the code (only decrypt → check → type → wipe; ' + flowCode + ' uses)');
ok(/action: 'icare_otp_entered', ok: true, actor: by, detail: \{ event: s\.id, attempt: \(s\.tries \|\| 0\) \+ 1 \} \}/.test(srv) && /const \{ enc: _e, \.\.\.rest \} = s; return \{ \.\.\.rest, hasCode: !!s\.enc \}/.test(srv) && /const n = \{ \.\.\.s, status: 'checking', checkingAt: nowIso\(\) \}; delete n\.enc;/.test(grab(srv, 'otpTake')), 'OTP: the server audits WHO entered a code (never the code), never shows the ciphertext, and deletes it when the reader takes it (single use)');
ok(/if \(!isSupervisor\(who\)\) throw/.test(grab(srv, 'otpSubmit')) && /if \(!isSupervisor\(who\)\) throw/.test(grab(srv, 'otpRenew')) && /if \(!isAdmin\(who\)\) throw/.test(grab(srv, 'otpConfigSet')) && /const canOtp = \(\) => !!ME && \['admin', 'supervisor'\]\.includes\(ME\.role\)/.test(app), 'OTP: entering a code / asking for a new one = Supervisor or Admin; settings = Admin');
ok(/otpSwap\(s, n\)/.test(grab(srv, 'otpSubmit')) && /eq\('value->>status'/.test(grab(srv, 'otpSwap')), 'OTP: two people typing at once – one wins (compare-and-set), the other is told to wait');
ok(/n\.status = n\.tries >= \(s\.maxTries \|\| 3\) \? 'failed' : 'waiting'/.test(grab(srv, 'otpResult')) && /const blocked = \(s\.status === 'expired' \|\| s\.status === 'failed'\) && !renewed/.test(grab(srv, 'otpGate')), 'OTP: a wrong code can be retried without a restart, up to the limit; after the limit or the time, NO new code until a person asks');
const lg = grab(ib, 'login');
ok(lg.indexOf("call('icare_otp_gate'") > 0 && lg.indexOf("call('icare_otp_gate'") < lg.indexOf('pw.fill(PASS)') && /if \(!g\.signIn\) throw new NeedsOtp/.test(lg), 'OTP: the reader asks the server BEFORE typing the password (which makes i-CARE send a code) – no hourly code loop');
ok(/const outId = 'out_icareotp_' \+ String\(s\.id\)/.test(grab(srv, 'otpNotify')) && /!personAsked && now - lastMail > 20 \* 60000/.test(grab(srv, 'otpOpen')) && /\.slice\(0, 2\)/.test(grab(srv, 'otpNotify')), 'OTP: one email per code request (fixed outbox id), to the two named people (admins if none), none when a person just asked for it');
ok(/if \(h\.state === 'otp_needed' && now - Date\.parse\(h\.at\) < 20 \* 60000\) return;/.test(grab(srv, 'icareWatch')), 'OTP: the 6-hourly "reader not working" email stays quiet while a code is wanted (one alert only)');
ok(/await keepAlive\(page\); await health\('ok', 'idle'\)/.test(ib) && /if \(Date\.now\(\) - SESS\.okAt < KEEP_MS\) return;/.test(grab(ib, 'keepAlive')) && /if \(r\.status !== 'error'\) \{ markOk\(\); await saveSession\(\); \}/.test(ib), 'keep-alive every 3–5 min while idle; the session saved after every read');
ok(/aes-256-gcm/.test(grab(ib, 'saveSession')) && /setAuthTag/.test(grab(ib, 'restoreSession')) && /12 \* 3600000/.test(grab(ib, 'restoreSession')) && /ConvertFrom-SecureString/.test(sib) && /Env:ICARE_SESSION_KEY/.test(sib), 'the saved session is encrypted (AES-256-GCM, key under Windows DPAPI), at most 12 h old, never in the log');
ok(!/one-time-code/.test(app) && /let code = inp\.value\.replace\(\/\\s\+\/g, ''\); inp\.value = '';/.test(app) && /code = ''; sentAt = Date\.now\(\)/.test(app), 'OTP: the app box is never auto-filled from SMS, is cleared before encrypting, and the code is wiped after');
ok(/if \(SESS\.wantNewCode && HEADLESS\) \{ SESS\.wantNewCode = false; if \(!\(await resendOtp\(page\)\)\) \{ await CTX\.clearCookies\(\); return login\(page\); \} \}/.test(grab(ib, 'login')) && /SESS\.wantNewCode = true; continue;/.test(grab(ib, 'signIn')) && /resend/.test(grab(ib, 'resendOtp')), 'OTP: "Send a new code" really gets a NEW code (i-CARE’s Resend OTP, else a fresh sign-in) – never the expired page again (found by the e2e test)');
ok(/const reason = personAsked \? 'renew' : cleanStr\(b\.reason, 40\);/.test(srv), 'OTP: a request a person asked for says so ("a new code was asked for … by …")');
ok(/ICARE_TEST_URL/.test(ib) && /\^http:\\\/\\\/\(127\\\.0\\\.0\\\.1\|localhost\):\\d\+\$/.test(ib), 'tests point the reader at a simulated i-CARE on this PC only (127.0.0.1 / localhost)');

// ---- CHR-001754 (5 Dec 2026): i-CARE "Adherent not eligible : Specified adherent is restricted to user" = not a Sarwa Life member ----
{
  const NE = new Function(grab(ib, 'NOT_ELIGIBLE') + '\n' + grab(ib, 'NOT_ELIGIBLE_MSG') + '\nreturn { NOT_ELIGIBLE, NOT_ELIGIBLE_MSG };')();
  const page = ' Adherent not eligible : Specified adherent is restricted to user Please enter Individual Number to get your Patient Information: ';
  ok(NE.NOT_ELIGIBLE.test(page) && !NE.NOT_ELIGIBLE.test(' No record found ') && NE.NOT_ELIGIBLE_MSG(page) === 'Adherent not eligible: Specified adherent is restricted to user', 'reader: i-CARE’s "Adherent not eligible – restricted to user" is recognised, with its own words');
  const sr = grab(ib, 'search');
  ok(sr.indexOf('NOT_ELIGIBLE.test(txt)') > 0 && sr.indexOf('NOT_ELIGIBLE.test(txt)') < sr.indexOf('no (record|data'), 'reader: the not-eligible message is checked at once (no 30 s wait, not "not found")');
  ok(/code: 'not_eligible'/.test(grab(ib, 'readMember')), 'reader: the result says not_eligible (status stays "notfound" – no table change)');
  const ir = grab(srv, 'icareResult');
  ok(/b\.code === 'not_eligible' && ticket/.test(ir) && /'icare\.noteligible'/.test(ir) && /prevMember !== member/.test(ir), 'server: written on the ticket once per card (no repeat at every re-read)');
  const NA = load(app, ['esc', 'GM_APPROVALS', 'CO_AR', 'notEligible', 'notEligibleReplyHtml']);
  const tk = { no: 'CHR-000001', member: '99999999', memberName: 'TEST MEMBER', icareNot: { member: '99999999', msg: 'Adherent not eligible', at: '2026-12-05T10:00:00Z' } };
  ok(NA.notEligible(tk) && !NA.notEligible({ ...tk, member: '88888888' }) && !NA.notEligible({ ...tk, icare: { admin: { individual: '99999999' }, at: '2026-12-05T11:00:00Z' } }), 'app: shown only for the same card, and gone after a newer good i-CARE read');
  const ar = NA.notEligibleReplyHtml(tk, 'AR'), en = NA.notEligibleReplyHtml(tk, 'EN');
  ok(/الرجاء التكرم بإعادة إرسال الطلب لشركة التأمين الخاصة بسيادتكم/.test(ar) && /المتابعة مع جلوب ميد/.test(ar) && /approvals@globemedegypt\.com/.test(ar) && /CHR-000001/.test(ar), 'Arabic reply: resend to your insurer, or GlobeMed Approvals by email, with the ticket');
  ok(/resend the request to your insurance company/.test(en) && /GlobeMed Approvals Department &lt;<a href="mailto:approvals@globemedegypt.com">/.test(en), 'English reply too');
  ok(grab(app, 'replySuggestions').includes("title: '★ Not a Sarwa Life member', lang: 'AR'") && app.includes('useNotEligibleReply(t, lg)') && !/notEligibleReplyHtml[^\n]*queueReply/.test(app), 'the reply is first in the reply list and a button puts it in the reply box – never sent by itself');
}

// ---- PSP register (5 Dec 2026): due dates, working days, offers, import, WhatsApp tracking; money only for Senior+ ----
{
  const P = load(app, ['PSP', 'PSP_QTY_TYPES', 'pspKey', 'pspD', 'pspIso', 'pspToday', 'pspAddDays', 'pspWorkday', 'pspMinusWorkdays', 'pspWorkdaysBetween', 'pspCfg', 'pspIssuesOf', 'pspPlanOf', 'pspNext', 'pspProvKey', 'pspItemKey', 'pspLineIs', 'pspPriceFor', 'pspPriceOf', 'pspOffer', 'pspOfferText', 'CO_AR', 'pspWaText', 'pspMatchReplies', 'pspCellDate', 'pspCellDate0', 'pspReadSheet'],
    "const pad = (n, l = 2) => String(n).padStart(l, '0'); const isoOf = (y, m, d) => `${y}-${pad(m + 1)}-${pad(d)}`; const dmy = iso => iso ? iso.split('-').reverse().join('/') : ''; let DB = { settings: { psp: { leadDays: 7, holidays: ['2026-12-10'] } } };\n");
  ok(P.pspMinusWorkdays('2026-12-17', 7) === '2026-12-08', 'ask by = 7 working days before (Sunday–Thursday): due Thu 17/12 → ask Tue 8/12 (Friday / Saturday skipped)');
  ok(P.pspMinusWorkdays('2026-12-17', 7, new Set(['2026-12-10'])) === '2026-12-07', 'a public holiday set in Admin is not a working day');
  ok(P.pspWorkdaysBetween('2026-12-03', '2026-12-08') === 3, 'working days between Thu 3/12 and Tue 8/12 = Sun, Mon, Tue');
  const plan = { id: 1, status: 'active', days_per_issue: 28, start_date: '2026-11-01', end_date: '2027-01-31', rx_until: '2026-12-31', medicine: 'TESTMED PSP 0.5 mg 28 caps', member: '99000001', member_name: 'TEST MEMBER', qty: 1, qty_type: 'Box', provider: 'Test Pharmacy' };
  P.PSP.plans = [plan]; P.PSP.issues = [];
  let N = P.pspNext(plan, '2026-10-22');
  ok(N.due === '2026-11-01' && N.timing === 'due' && N.count === 0, 'no approval yet: due on the start date; inside the 7 working days = "Issue now"');
  P.PSP.issues = [{ id: 7, plan_id: 1, approval_no: '990000007', issue_date: '2026-12-01', months: 1, qty: 1, qty_type: 'Box', provider: 'Test Pharmacy', wa_code: 'PSP-000007' }];
  N = P.pspNext(plan, '2026-12-05');
  ok(N.due === '2026-12-29' && N.askBy === '2026-12-20' && N.timing === 'upcoming', 'after an approval: due = date + days one approval lasts (1/12 + 28 = 29/12), ask by 7 working days before (Sun 20/12)');
  ok(P.pspNext(plan, '2026-12-20').timing === 'due' && P.pspNext(plan, '2026-12-30').timing === 'overdue', 'inside the lead time = Issue now; after the due date = Overdue');
  P.PSP.issues[0].issue_date = '2027-01-10'; N = P.pspNext(plan, '2027-01-30');
  ok(N.flag === 'renew', 'a due date after "Approved until" is flagged (renew / new decision)');
  P.PSP.issues[0].issue_date = '2026-12-10'; N = P.pspNext(plan, '2026-12-20');
  ok(N.due === '2027-01-07' && N.flag === 'newrx', 'a due date after the prescription ends is flagged (a new Rx is needed)');
  P.PSP.issues[0].next_due = '2027-02-15'; ok(P.pspNext(plan, '2026-12-20').due === '2027-02-15', 'a next due date corrected on the approval wins');
  ok(P.pspNext({ ...plan, status: 'paused' }, '2026-12-20').timing === 'paused', 'a paused plan is not asked for');
  const off = P.pspOffer({ unit_price: 1000, offer_kind: 'free_units', buy_qty: 1, free_qty: 1 }, 2), dis = P.pspOffer({ unit_price: 1000, offer_kind: 'discount', discount_pct: 20 }, 3);
  ok(off.original === 2000 && off.afterOffer === 1000 && dis.original === 3000 && dis.afterOffer === 2400, 'offers: buy 1 get 1 (2 boxes → 1 paid), 20% discount');
  P.PSP.prices = [{ id: 1, medicine: 'TESTMED PSP 0.5 mg 28 caps', unit_price: 900, unit: 'Box', offer_kind: 'none', valid_from: '2026-11-01' }, { id: 2, medicine: 'TESTMED  PSP 0.5 mg 28 caps', unit_price: 1000, unit: 'Box', offer_kind: 'discount', discount_pct: 10, valid_from: '2026-12-01' }];
  ok(P.pspPriceOf(plan.medicine, '2026-11-15').unit_price === 900 && P.pspPriceOf(plan.medicine, '2026-12-02').unit_price === 1000, 'the price valid on the approval date is used (monthly price changes keep history)');
  P.PSP.issues[0].next_due = null; const wa = P.pspWaText(P.PSP.issues[0], plan);
  ok(/كود المتابعة: PSP-000007/.test(wa) && /رقم الموافقة: 990000007/.test(wa) && /تم التواصل \/ تم التوصيل PSP-000007/.test(wa) && /الاستطلاع/.test(wa) && !/EGP|سعر|net/i.test(wa), 'WhatsApp message: tracking code, approval no., the reply to send back – and no prices');
  ok(P.pspMatchReplies('[10:21] Test Pharmacy: تم التواصل PSP-000007 ✔').length === 1 && P.pspMatchReplies('تم التواصل مع العميل موافقة 990000007').length === 1 && P.pspMatchReplies('ok').length === 0, 'provider replies pasted from the group are matched by code or approval number');
  ok(P.pspCellDate(new Date(2026, 8, 1)) === '2026-09-01' && P.pspCellDate('30/4/2027') === '2027-04-30' && P.pspCellDate(46303) === '2026-10-08' && P.pspCellDate('02/28/2/2027') === '' && P.pspCellDate('15/7') === '', 'sheet dates: real dates, d/m/yyyy, Excel numbers; broken ones are not guessed');
  const sheet = [['Policy Holder Name', 'Individual NBR', 'Individual Name', 'Medicine Description', 'Disease', 'Start Date', 'End Date', 'Quantity', 'Quantity Type', 'original price', 'Total Claimed', 'NET', 'PSP Approved', 'Provider', 'dispensed', 'TEL'],
    ['TEST HOLDER', 99000002, 'TEST TWO', 'TESTMED B PSP 40 mg 2 amp', 'm06.99', new Date(2026, 10, 1), '30/4/2027', 1, 'BOX', 10000, 8000, 6400, 990000011, 'Test Pharmacy', 'BOX EVERY 2 MONTHS', 1001234567],
    ['TEST HOLDER', 99000002, 'TEST TWO', 'TESTMED B PSP 40 mg 2 amp', 'M06.99', new Date(2026, 11, 1), '', 1, 'Box', 10000, 8000, 121790780, 990000012, 'Test Pharmacy', '', ''],
    ['TEST HOLDER', 99000003, 'TEST THREE', 'TESTMED C', 'G35', '15/7', '', 1, 'box', 5000, 5000, 4000, 'El Test Pharmacies', 'Test Pharmacy', '', '']];
  const R = P.pspReadSheet(sheet, 'Log PSP'); const p2 = R.plans.get('99000002|testmed b psp 40 mg 2 amp');
  ok(R.plans.size === 2 && p2 && p2.disease === 'M06.99' && p2.qty_type === 'Box' && p2.mobile === '01001234567' && p2.start_date === '2026-11-01' && p2.end_date === '2027-04-30' && /EVERY 2 MONTHS/.test(p2.note), 'import: one plan per member + medicine; ICD upper-case, quantity type, mobile with 0, dates, the dispensing note');
  ok(R.issues.length === 2 && R.issues[0].money.net === 6400 && R.issues[1].money === null && R.problems.some(x => /row 3: NET looks wrong/.test(x)) && R.problems.some(x => /row 4: "PSP Approved" is not an approval number/.test(x)), 'import: approvals with amounts; an impossible NET is left empty and listed; a provider name in the approval column is listed, not imported');
  ok(!R.problems.join(' ').match(/TEST TWO|TEST THREE|9900000[23]/), 'import problems name the sheet and row only – no member names or cards');
  const mig = fs.readFileSync(path.join(root, 'supabase/migrations/20261205090000_psp_register.sql'), 'utf8');
  ok(/role in \('admin', 'supervisor', 'senior'\)/.test(mig) && /"mgr read psp money" +on public\.psp_issue_money for select using \(public\.is_psp_mgr\(\)\)/.test(mig) && /"mgr read psp_price" +on public\.psp_price for select using \(public\.is_psp_mgr\(\)\)/.test(mig) && !/for delete/.test(mig), 'database: prices, offers, amounts and saving readable only by Senior / Supervisor / Admin; nothing can be deleted');
  ok(/saving +numeric generated always as \(original_price - net\) stored/.test(mig) && /psp_audit_fn/.test(mig) && /after insert or update on public\.psp_issue_money/.test(mig), 'saving = original − net (computed by the database); every change audited');
  ok(/if \(pspMoneyOk\(\)\) \{ const \[m, p\]/.test(grab(app, 'pspLoad')) && !/psp_issue_money|psp_price/.test(grab(app, 'pspWaText')), 'the app asks for money only as Senior+; the WhatsApp text never has it');
}

// ---- 5 Dec 2026: the company's Arabic name is "ثروة لايف للتأمين" – a transliteration of "Sarwa" (ساروا …) went out in a reply once ----
{
  const bad = /ساروا|سروا|صاروا|ساروة|سارو ا/;
  const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => e.name === 'node_modules' || e.name === '.git' ? [] : e.isDirectory() ? walk(path.join(d, e.name)) : /\.(html|mjs|js|cjs|ts|md|sql|json|txt)$/i.test(e.name) ? [path.join(d, e.name)] : []);
  const hits = walk(root).filter((f) => !/regressions\.mjs$/.test(f) && bad.test(fs.readFileSync(f, 'utf8')));
  ok(!hits.length, 'no file writes the company name as a transliteration of "Sarwa" (use CO_AR = ثروة لايف للتأمين): ' + hits.map((f) => path.relative(root, f)).join(', '));
  ok(/const CO_AR = 'ثروة لايف للتأمين', CO_EN = 'Sarwa Life Insurance';/.test(app) && /CO_AR/.test(grab(app, 'notEligibleReplyHtml')), 'the not-eligible reply takes the company name from CO_AR / CO_EN');
  ok(/CO_AR/.test(grab(app, 'pspWaText')) && /CO_AR|ثروة لايف للتأمين/.test(grab(app, 'waLinkBox')), 'the WhatsApp approval and the test message use the company name constant');
}

// ---- 5 Dec 2026: ICD-10 → disease name, New PSP plan from the card, PSP items in a validation, monthly cycle, WhatsApp ----
{
  const pre = "const pad = (n, l = 2) => String(n).padStart(l, '0'); const isoOf = (y, m, d) => `${y}-${pad(m + 1)}-${pad(d)}`; const dmy = iso => iso ? iso.split('-').reverse().join('/') : ''; let DB = { settings: { psp: { leadDays: 7, brands: ['TESTBRANDX'], notBrands: ['HULIO'] } }, tickets: new Map() }; globalThis.__DB5 = DB; const isMgr = () => true;\n";
  const Q = load(app, ['normDigits', 'esc', 'fmtDate', 'fmtDay', 'phoneLocal', 'medNorm', 'PSP', 'PSP_QTY_TYPES', 'pspKey', 'pspD', 'pspIso', 'pspToday', 'pspAddDays', 'pspWorkday', 'pspMinusWorkdays', 'pspWorkdaysBetween', 'pspCfg', 'pspIssuesOf', 'pspPlanOf', 'pspNext',
    'ICD', 'icdNorm', 'icdOf', 'icdTitle', 'icdText', 'icdSearch', 'pspMergeInfo', 'PSP_BRANDS_SEED', 'pspBrand', 'pspBrandSet', 'pspIsMed', 'pspMonths', 'pspReplySection', 'pspCycles', 'pspDispensedRows', 'isPSP', 'MEDCOST', 'pspCostMin', 'pspItemMonthly', 'PSP_REFUSED', 'pspLikely', 'pspTicketItems'], pre);
  const map = new Map([['E14', { code: 'E14', list_name: 'Diabetes', ar: 'مرض السكري', who: 'Unspecified diabetes mellitus', chronic: true }], ['E14.9', { code: 'E14.9', list_name: 'Diabetes', ar: 'مرض السكري', who: 'Unspecified diabetes mellitus without complications', chronic: true }],
    ['G58.7', { code: 'G58.7', list_name: 'MS', who: 'Mononeuritis multiplex', chronic: true, note: 'ICD-10 code for MS is G35' }], ['G35', { code: 'G35', who: 'Multiple sclerosis', ar: 'التصلب المتعدد', chronic: false, members: 3 }], ['I10', { code: 'I10', list_name: 'Hypertension', ar: 'ضغط الدم', chronic: true }]]);
  Q.ICD.map = map;
  ok(Q.icdNorm(' e14.9 ') === 'E14.9' && Q.icdNorm('E149') === 'E14.9' && Q.icdNorm('i10') === 'I10' && Q.icdNorm('E١٤.٩') === 'E14.9' && Q.icdNorm('diabetes') === '', 'ICD codes: case, missing dot, Arabic digits; a word is not a code');
  ok(Q.icdText('E14.9') === 'Diabetes – مرض السكري' && Q.icdOf('E14.99').exact === false && Q.icdOf('E14.99').code === 'E14' && Q.icdOf('Z99') === null, 'E14.9 → "Diabetes – مرض السكري"; an unknown sub-code falls back to its category; an unknown code gives nothing');
  ok(Q.icdOf('G58.7').note && Q.icdSearch('sclerosis').some(r => r.code === 'G35') && Q.icdSearch('سكر')[0].code.startsWith('E14') && Q.icdSearch('e1')[0].code.startsWith('E1'), 'search by code start, English or Arabic name; the GlobeMed/ICD-10 mismatch carries a note');
  const meds = [{ member_name: 'TEST MEMBER', policy_holder: 'TEST HOLDER', diseases: [{ code: 'g35' }], med_desc: 'TESTMED A 10 mg', qty: 1, qty_type: 'box', provider: 'Pharmacy A', last_dist: '2026-10-01', status: 'Active' },
    { member_name: 'TEST MEMBER', policy_holder: 'TEST HOLDER', diseases: [{ code: 'E14.9' }], med_desc: 'XOLAIR 150 mg vial', qty: 2, qty_type: 'Vial', provider: 'Pharmacy B', last_dist: '2026-11-01', status: 'Active' },
    { member_name: 'TEST MEMBER', policy_holder: 'TEST HOLDER', diseases: [{ code: 'E14.9' }], med_desc: 'XOLAIR 150 mg vial', qty: 2, qty_type: 'Vial', provider: 'Pharmacy B', last_dist: '2026-09-01', status: 'Active' }];
  const info = Q.pspMergeInfo('99000001', meds, null, { read_at: '2026-12-01T08:00:00Z', d: { admin: { name: 'TEST MEMBER ICARE', holder: 'TEST HOLDER IC', expiry: '2027-06-30' } } }, [{ no: 'CHR-000002', mobile: '+201001234567', updated: '2026-12-01', validation: { result: [{ name: 'TESTMED A 10 mg', final: 'APPROVED' }] } }, { no: 'CHR-000001', mobile: '+201001234567', updated: '2026-11-30', validation: { result: [{ name: 'XOLAIR 150 mg vial', final: 'APPROVED' }] } }], []);
  ok(info.member_name === 'TEST MEMBER ICARE' && info.holder === 'TEST HOLDER IC' && info.mobile === '01001234567' && info.end_date === '2027-06-30' && info.ticket === 'CHR-000001', 'New PSP plan from the card: i-CARE name / holder / cover end first, mobile from the ticket; the request ticket is the one WITH a PSP item (not just the latest)');
  // 6 Dec: which items of a ticket are PSP items – a known PSP brand / “PSP” in the name, or more than the Admin threshold a month (5,000 EGP)
  Q.MEDCOST.set('70001', 7200); Q.MEDCOST.set('70002', 900);
  ok(!!Q.pspLikely({ name: 'COSENTYX 150 MG PEN' }) && Q.pspLikely({ name: 'TESTMED Z 5 mg', code: '70001' }).why === 'cost' && Q.pspLikely({ name: 'TESTMED Y', code: '70002' }) === null && Q.pspLikely({ name: 'TESTMED X' }) === null, 'a PSP item: a PSP brand by name, or over 5,000 EGP a month by the GlobeMed cost; a cheap or unknown item is not');
  globalThis.__DB5.settings.psp.costMin = 10000; ok(Q.pspLikely({ name: 'TESTMED Z 5 mg', code: '70001' }) === null, 'the cost threshold comes from Admin › PSP'); globalThis.__DB5.settings.psp.costMin = 5000;
  const tk = { no: 'CHR-000009', tags: [], validation: { result: [{ name: 'XOLAIR 150 mg vial', final: 'APPROVED', finalQty: 2 }, { name: 'COSENTYX 150 MG PEN', final: 'NOT_COVERED' }, { name: 'TESTMED Z 5 mg', code: '70001', final: 'APPROVED' }, { name: 'TESTMED Y', code: '70002', final: 'APPROVED' }, { name: 'xolair  150 mg vial', final: 'APPROVED' }] },
    eobs: [{ approval: '990000099', items: [{ item: 'TESTMED W 1 mg / click here to fill posology', totalApproved: 6000, qtyApproved: 1 }, { item: 'TESTMED V', totalApproved: 300 }] }] };
  const its = Q.pspTicketItems(tk);
  ok(its.map(x => x.name).join('|') === 'XOLAIR 150 mg vial|TESTMED Z 5 mg|TESTMED W 1 mg' && its[0].qty === 2 && its[2].src === 'EOB 990000099', 'the PSP items of a ticket: from the validation (refused items skipped, no doubles), then the EOB items over the threshold; cheap items left out');
  ok(Q.pspTicketItems({ no: 'X', aiRead: { data: { items: [{ name: 'TESTMED PSP 1 mg' }, { name: 'TESTMED Q' }] } } }).length === 1 && Q.pspTicketItems({ no: 'X' }).length === 0, 'without a validation the AI reading is used; a ticket with nothing gives nothing');
  ok(info.disease === 'E14.9' && info.diseases.join() === 'E14.9,G35' && info.medicines.length === 2 && info.medicines[0].psp && info.medicines[0].provider === 'Pharmacy B' && info.provider === 'Pharmacy B' && info.sources.length === 3, 'diagnosis = the chronic-list code; medicines once each, PSP first; provider from the PSP medicine; sources listed');
  ok(Q.pspMergeInfo('99000002', meds.slice(0, 1), { policy_holder: 'H2' }, null, [], [{ id: 3, member_name: 'PLAN NAME', mobile: '01011111111', provider: 'P3', wa_group: 'G3' }]).member_name === 'TEST MEMBER' && Q.pspMergeInfo('99000002', [], null, null, [], [{ id: 3, member_name: 'PLAN NAME', mobile: '01011111111', provider: 'P3', wa_group: 'G3' }]).wa_group === 'G3', 'without i-CARE: the claim files, then an earlier plan');
  ok(Q.pspIsMed('XOLAIR 150 MG') && Q.pspIsMed('TESTBRANDX 5 mg') && Q.pspIsMed('ANYTHING PSP 40 mg') && !Q.pspIsMed('HULIO 40 mg') && !Q.pspIsMed('PANADOL 500 mg') && !Q.pspIsMed(''), 'PSP medicines: the seed list, brands added in Admin, "PSP" in the name; "Not PSP" in Admin wins');
  ok(Q.pspMonths('2026-12-01', '2027-05-31') === 6 && Q.pspMonths('2026-12-01', '2026-12-31') === 1 && Q.pspMonths('', '') === 1, 'months between from and to');
  const items = [{ name: 'XOLAIR 150 mg <vial>', finalQty: 2, from: '2026-12-01', to: '2027-05-31' }];
  const ar = Q.pspReplySection(items, true), en = Q.pspReplySection(items, false);
  ok(/برنامج رعاية المرضى/.test(ar) && /شهراً بشهر/.test(ar) && /مقدم الخدمة/.test(ar) && /من شهر 12\/2026 حتى شهر 05\/2027 \(6 شهور\)/.test(ar) && /&lt;vial&gt;/.test(ar), 'the PSP reply (Arabic): programme, month by month, the provider will contact, from – to month and how many months; names escaped');
  ok(/Patient Support Program/.test(en) && /month by month/.test(en) && /from 12\/2026 to 05\/2027 \(6 months\)/.test(en) && Q.pspReplySection([], true) === '', 'the PSP reply (English); nothing when there is no PSP item');
  ok(!/EGP|price|سعر/i.test(ar + en), 'the PSP reply never shows prices');
  const plan = { id: 1, status: 'active', days_per_issue: 30, start_date: '2026-11-01', end_date: '2027-04-30', medicine: 'XOLAIR 150 mg', member: '99000001', member_name: 'TEST MEMBER', holder: 'TEST HOLDER', disease: 'E14.9', qty: 1, qty_type: 'Box', provider: 'Pharmacy B', note: 'monthly' };
  Q.PSP.plans = [plan]; Q.PSP.issues = [{ id: 9, plan_id: 1, approval_no: '990000009', issue_date: '2026-11-03', qty: 1, qty_type: 'Box', provider: 'Pharmacy B', wa_code: 'PSP-000009' }]; Q.PSP.money = new Map([[9, { original_price: 1000, total_claimed: 900, net: 700, saving: 300 }]]);
  const nov = Q.pspCycles('2026-11', '2026-12-05'), dec = Q.pspCycles('2026-12', '2026-12-05'), feb = Q.pspCycles('2027-02', '2026-12-05');
  ok(nov.length === 1 && nov[0].kind === 'closed' && nov[0].issue.approval_no === '990000009', 'monthly cycle: November is closed by its approval number');
  ok(dec.length === 1 && dec[0].kind === 'open' && dec[0].date === '2026-12-03', 'December is open (due 3/12 = 3/11 + 30 days) until its approval is entered');
  ok(feb.length === 1 && feb[0].kind === 'planned' && feb[0].date === '2027-02-01' && Q.pspCycles('2027-06', '2026-12-05').length === 0, 'later months show the planned cycle; nothing after the plan ends');
  const rows = Q.pspDispensedRows('2026-11', true), rowsAgent = Q.pspDispensedRows('2026-11', false);
  const cols = ['Issue Data', 'Policy Holder Name', 'Individual NBR', 'Individual Name', 'Medicine Description', 'Disease', 'Quantity', 'Quantity Type', 'original price ', 'Total Claimed', 'NET', 'PSP Approved', 'Provider', 'dispensed'];
  ok(rows.length === 1 && cols.every((c, i) => Object.keys(rows[0])[i] === c) && rows[0]['PSP Approved'] === '990000009' && rows[0].NET === 700 && rows[0]['Disease name'] === 'Diabetes', '"PSP Dispensed" of a month: the sheet\'s own columns in order, the approval number, the amounts, the disease name');
  ok(!('NET' in rowsAgent[0]) && !('original price ' in rowsAgent[0]) && !('Saving' in rowsAgent[0]), 'an agent\'s "PSP Dispensed" has no money columns');
  // validation → PSP items: reply section + register
  const de = grab(app, 'decisionEmail'), vd = grab(app, 'validationDialog');
  ok(/x\.final === 'APPROVED' && !x\.psp/.test(de) && /pspReplySection\(pspAppr, AR\)/.test(de), 'decision email: approved PSP items get the PSP section, not the normal approved list');
  ok(/pspValBanner\(V, draw\)/.test(vd) && /x\.psp = !!\(it && it\.psp !== false && pspLikely\(\{ name: x\.name, code: x\.code \|\| it\.code \}\)\)/.test(vd) && /pspFromValidation\(/.test(vd), 'validation: PSP banner, the psp flag per item, the plan is added to the register on save');
  const fv = grab(app, 'pspFromValidation');
  ok(/p\.member === member && \['active', 'paused'\]\.includes\(p\.status\) && pspKey\(p\.medicine\) === pspKey\(x\.name\)/.test(fv) && !/\.delete\(/.test(fv), 'from the validation: an open plan for the same medicine is extended, never doubled; nothing is deleted');
  // WhatsApp: the server decides; the app and the PC only ask
  const srv = fs.readFileSync(path.join(root, 'supabase/functions/portal/index.ts'), 'utf8'), wb = fs.readFileSync(path.join(root, 'tools/portal-bridge/wa-bridge.mjs'), 'utf8');
  const waCodes = new Function(grab(srv, 'waCodes').replace('(text: string)', '(text)') + '\nreturn waCodes;')();
  const c1 = waCodes('تم التواصل PSP-000123 و PSP 45 موافقة 990000123 تليفون 01001234567');
  ok(c1.ids.join() === '123,45' && c1.nos.includes('990000123'), 'provider replies: PSP codes and approval numbers are read');
  const wa = srv.slice(srv.indexOf('async function waAction'), srv.indexOf('function waHealthLine'));
  ok(/wa_send/.test(wa) && /groupMap/.test(wa) && /testNumbers/.test(wa) && /perHour/.test(wa) && /perDay/.test(wa) && /again/.test(wa) && /wa_code/.test(wa) && /approval_no/.test(wa), 'wa_send checks: allowed groups, test numbers, hourly / daily limits, one open send, the code and the approval number in the text');
  ok(/wa_sent_at: /.test(wa.slice(wa.indexOf("'wa_result'"))) && !/wa_sent_at: /.test(wa.slice(wa.indexOf("'wa_send'"), wa.indexOf("'wa_cancel'"))), 'an approval is marked sent only after WhatsApp accepted it (wa_result), never when it is queued');
  ok(/isAdmin\(/.test(wa.slice(wa.indexOf("'wa_config'"), wa.indexOf("'wa_send'"))) && /isSupervisor\(/.test(wa), 'only an admin changes the WhatsApp settings; a test needs a supervisor');
  ok(/if \(!S\.on\)|r\.off|off:/.test(wa + wb) && /gap\(\)/.test(wb) && !/setInterval\([^)]*sendMessage/.test(wb) && /msg\.fromMe\) return/.test(wb) && /q && q\.fromMe/.test(wb), 'the PC sends only queued jobs, 8–20 s apart, honours the switch; reads only provider messages (a quote counts only if it quotes us)');
  ok(/\\d\{6,\}\/g, '#'/.test(wb), 'the WhatsApp log hides numbers');
  ok(/userAgent: UA/.test(wb) && /Chrome\/\$\{CHROME_MAJOR/.test(wb) && !/Chrome\/101/.test(wb), 'WhatsApp Web gets the real Chrome version (the library default "Chrome 101" is logged out by WhatsApp)');
  const mig2 = fs.readFileSync(path.join(root, 'supabase/migrations/20261205150000_icd_ref_wa_outbox.sql'), 'utf8');
  ok(/wa_outbox enable row level security/.test(mig2) && /"members read wa_outbox" on public\.wa_outbox for select using \(public\.is_member\(\)\)/.test(mig2) && !/on public\.wa_outbox for (insert|update|delete|all)/.test(mig2) && /wa_outbox_issue_open on public\.wa_outbox \(issue_id\) where status in \('queued', 'sending'\)/.test(mig2), 'database: the WhatsApp queue is read-only for the team (only the server writes it) and one open send per approval');
  ok(/\('E14\.9'[^)]*'Diabetes'/.test(mig2) || /'E14\.9',\s*'Diabetes/.test(mig2), 'the ICD list has E14.9 = Diabetes');
}

// ---- 5 Dec 2026 (3): New PSP plan – the medicine is searched in the GlobeMed list (or Drug Eye) and its item code is filled ----
{
  const M = load(app, ['normDigits', 'medNorm', 'MEDCAT', 'tri', 'jac', 'medSearch', 'medCode', 'pspItemCode']);
  M.MEDCAT.list = [{ med_code: 70011, med_desc: 'XOLAIR 150 MG VIAL', members: 12, daily: 1 }, { med_code: '70022', med_desc: 'TESTMED 10 MG 30 TAB', members: 900 }, { med_code: '', med_desc: 'NOCODE 5 MG' }]
    .map((m) => ({ ...m, key: M.medNorm(m.med_desc), tri: M.tri(M.medNorm(m.med_desc).split(' ').slice(0, 2).join(' ')) }));
  const a = M.pspItemCode('xolair 150 mg vial'), b = M.pspItemCode('anything', M.MEDCAT.list[1]), c = M.pspItemCode('XOLAIR 150 MG VIALS'), d = M.pspItemCode('PANADOL EXTRA');
  ok(a && a.exact && a.code === '70011' && /12 members/.test(a.info) && b.exact && b.code === '70022', 'item code: the exact GlobeMed name, or the row picked from the list');
  ok(c && !c.exact && c.code === '70011' && d === null && M.pspItemCode('NOCODE 5 MG') === null, 'a near name only suggests (no code filled); a name not on the list (Drug Eye) has no code');
  const pd = grab(app, 'pspPlanDialog');
  ok(/k === 'medicine'\) \{ const w = medField\(/.test(pd) && /setCode\(m\)/.test(pd) && /f\.item_code\.dataset\.auto/.test(pd) && /Drug Eye/.test(pd), 'New PSP plan: the medicine field searches the GlobeMed list (🔎 Drug Eye) and fills the item code; a code the person typed is kept');
  ok(/\['item_code', 'Item code \(GlobeMed\)', 'text'\]/.test(app) && /item_code/.test(grab(app, 'pspFromValidation')) && /'Item code': p\.item_code/.test(grab(app, 'pspDispensedRows')), 'the item code is saved on the plan, from the validation too, and exported');
  const mig3 = fs.readFileSync(path.join(root, 'supabase/migrations/20261205170000_psp_item_code.sql'), 'utf8');
  ok(/add column if not exists item_code text/.test(mig3) && !/drop |delete /i.test(mig3), 'database: one new column, nothing removed');
}

// ---- 6 Dec 2026: PSP tracking by WhatsApp (PDF + poll to the provider, its answer in the register, 24 h follow-up, member messages), removal with a reason, the approval PDF ----
{
  const srv = fs.readFileSync(path.join(root, 'supabase/functions/portal/index.ts'), 'utf8'), wb = fs.readFileSync(path.join(root, 'tools/portal-bridge/wa-bridge.mjs'), 'utf8');
  const strip = (src) => src.replace(/(\w)\??: (?:string|unknown|any|number|boolean)(?=\s*[,)=])/g, '$1').replace(/: \[\w+, \w+\]\[\]/g, '');
  const S = new Function(['CO_AR_SRV', 'WA_PSTATUS', 'waLocal', 'waStatusOfText', 'waOptStatus', 'waPollProvider', 'WA_FOOTER', 'waWithFooter', 'waMemberText', 'waMemberOk'].map((n) => strip(grab(srv, n))).join('\n') + '\nreturn { WA_PSTATUS, waStatusOfText, waOptStatus, waPollProvider, waMemberText, waMemberOk };')();
  ok(S.waStatusOfText('تم التواصل مع العميل PSP-000007') === 'contacted' && S.waStatusOfText('تم توصيل الدواء') === 'delivered' && S.waStatusOfText('لم يتم التوصيل بعد، تم التواصل') === 'contacted' && S.waStatusOfText('لم نتمكن من الوصول للعميل') === 'no_answer' && S.waStatusOfText('الدواء غير متوفر') === 'unavailable' && S.waStatusOfText('العميل طلب التأجيل') === 'postponed' && S.waStatusOfText('ok') === 'contacted' && S.waStatusOfText('صباح الخير') === '', 'provider words → status (a negation like "لم يتم التوصيل" is not "delivered")');
  ok(S.WA_PSTATUS.every(([k, l]) => S.waOptStatus(l) === k) && S.WA_PSTATUS.length === 6, 'every poll option maps back to its status');
  const i = { id: 7, wa_code: 'PSP-000007', approval_no: '990000007', qty: 1, qty_type: 'Box', provider: 'Test Pharmacy', eob_path: 'hd/files/x.pdf' }, p = { member_name: 'TEST MEMBER', medicine: 'TESTMED PSP 1 mg', mobile: '01000000000' };
  const P0 = S.waPollProvider(i, p), P1 = S.waPollProvider(i, p, 2);
  ok(/PSP-000007/.test(P0.q) && P0.options.length === 6 && /متابعة \(2\)/.test(P1.q) && P1.q.length <= 250, 'the provider poll: the code, six answers; the follow-up says which follow-up it is');
  const m1 = S.waMemberText('approval', i, p), m2 = S.waMemberText('contacted', i, p), m3 = S.waMemberText('delivered', i, p);
  ok([m1, m2, m3].every((m) => /ثروة لايف للتأمين/.test(m) && /TEST MEMBER/.test(m) && /990000007/.test(m) && !/EGP|سعر|ساروا/.test(m)) && /مرفق/.test(m1) && /Test Pharmacy/.test(m2) && /تقييم/.test(m3), 'member messages: company name ثروة لايف للتأمين, the approval no., the provider; the PDF line on the approval, a rating line on delivery; never a price');
  const base = { on: true, memberOn: true, memberTestOnly: true, testNumbers: ['01000000000'] };
  ok(S.waMemberOk(base, '+201000000000').ok && !S.waMemberOk(base, '01011111111').ok && !S.waMemberOk({ ...base, memberOn: false }, '01000000000').ok && !S.waMemberOk({ ...base, on: false }, '01000000000').ok && S.waMemberOk({ ...base, memberTestOnly: false }, '01011111111').ok && !S.waMemberOk({ ...base, memberTestOnly: false }, '12345').ok, 'member messages: only when an admin switched them on; test numbers only until that is unticked; a valid mobile');
  const wa = srv.slice(srv.indexOf('async function waAction'), srv.indexOf('function waHealthLine'));
  ok(/'wa_vote'/.test(wa) && /'wa_track'/.test(wa) && /waApplyStatus/.test(wa.slice(wa.indexOf("'wa_vote'"))) && /member_rating/.test(wa), 'a poll vote sets the status in the register (or the member\'s rating)');
  const fu = grab(srv, 'waFollowUps').replace(/: any/g, '');
  ok(/followHours/.test(fu) && /followMax/.test(fu) && /fromHour/.test(fu) && /toHour/.test(fu) && /auto: true/.test(fu) && /allowed/i.test(fu), 'the follow-up: after N hours without an answer, at most M times, only in working hours, only to linked groups, marked automatic');
  ok(/purpose === 'approval'[^\n]*wa_sent_at|wa_sent_at[^\n]*purpose === 'approval'/.test(wa.slice(wa.indexOf("'wa_result'"))), 'only the approval message (not a poll or a member message) marks the approval sent');
  ok(/vote_update/.test(wb) && /new Poll\(/.test(wb) && /MessageMedia/.test(wb) && /sendMediaAsDocument: true/.test(wb) && /call\('wa_vote'/.test(wb), 'the PC sends the PDF as a document and the poll, and reports votes');
  const mig = fs.readFileSync(path.join(root, 'supabase/migrations/20261206090000_psp_tracking.sql'), 'utf8');
  ok(!/drop table|delete from|truncate/i.test(mig) && /removed_reason/.test(mig) && /provider_status/.test(mig) && /feedback_score/.test(mig) && /\(issue_id, purpose\)/.test(mig), 'database: removal keeps the row with its reason, tracking columns, one open message per approval and purpose; nothing deleted');
  // the app
  const T = load(app, ['PSP_PSTATUS', 'pspTrack', 'pspTrackStats']);
  const now = Date.parse('2026-12-06T12:00:00Z');
  const L = [{ provider: 'A', wa_sent_at: '2026-12-05T08:00:00Z', provider_status: 'delivered', communicated_at: '2026-12-05T10:00:00Z', delivered_at: '2026-12-05T20:00:00Z', feedback_score: 5, member_msgs: { approval: 'x' } },
    { provider: 'A', wa_sent_at: '2026-12-06T08:00:00Z', provider_status: 'no_answer', followups: 1 }, { provider: 'B', wa_sent_at: '2026-12-06T09:00:00Z' }, { provider: 'B' }, { provider: 'B', tracked: false, wa_sent_at: '2026-01-01T00:00:00Z' }];
  const t0 = T.pspTrack(L[0], now), t1 = T.pspTrack(L[1], now), t2 = T.pspTrack(L[2], now);
  ok(t0.stage === 4 && t0.toContact === 2 && t0.toDeliver === 12 && t1.problem && t1.stage === 2 && t2.stage === 1 && t2.sinceSent === 3 && T.pspTrack(L[3], now).stage === 0, 'tracking stages: issued → sent → answered → contacted → delivered; hours to contact / deliver');
  const st = T.pspTrackStats(L);
  ok(st.n === 4 && st.sent === 3 && st.delivered === 1 && st.problems === 1 && st.ratingAvg === 5 && st.followups === 1 && st.providers.find((o) => o.provider === 'B').n === 2 && st.providers.find((o) => o.provider === 'A').delivered === 1, 'tracking numbers skip imported history; per provider');
  const ac = load(app, ['medNorm', 'normDigits', 'PSP', 'pspKey', 'pspBrand', 'pspApprovalChecks'], "let DB = { settings: { psp: {} } };\n").pspApprovalChecks;
  const plan = { member: '99000001', medicine: 'COSENTYX PRE-FILLED PEN 300 mg/2ml' };
  const g = ac({ member: '99000001', approval: '990000001', items: [{ item: 'COSENTYX PRE-FILLED PEN 300 mg/2ml 1 Inj / click here to fill posology' }] }, plan), b = ac({ member: '99000002', items: [{ item: 'XOLAIR 150 mg' }] }, plan);
  ok(g.every((x) => x.ok) && b.filter((x) => !x.ok).length === 3, 'approval PDF: the card and the medicine are checked against the plan; a missing approval number is said');
  ok(/pspRemoveDialog/.test(app) && /PSP_REMOVE_REASONS/.test(grab(app, 'pspRemoveDialog')) && !/\.delete\(/.test(grab(app, 'pspRemoveDialog')), 'remove from the register: a reason from the list, nothing deleted');
  const VD = app.slice(app.indexOf('const VIEW_DEFS = {'), app.indexOf('const VIEW_DEFS = {') + 4000);
  ok(/unassigned: \{[^\n]*t\.status === 'Open'/.test(VD) && /open: \{[^\n]*!DB\.settings\.paused\.includes\(t\.status\)/.test(VD), 'Unassigned = open requests only; All open hides Pending / Waiting');
  ok(/pspTicketItems\(/.test(grab(app, 'pspPlanDialog')), 'the plan\'s Request ticket must have a PSP item');
}

// ---- CHR-001729 (5 Dec 2026): screenshots pasted in a long Outlook (RTF) email were cut off at the bottom of the Original view ----
{
  const od = grab(app, 'origDoc'), of = grab(app, 'origFrame'), oh = grab(app, 'origHeader');
  ok(/extrasInside = true/.test(od) && /if \(extra\.length && extrasInside\)/.test(od) && /unplaced/.test(od.slice(od.lastIndexOf('return {'))), 'origDoc returns the pictures it does not place; they go inside only for the snapshot');
  ok(/origDoc\(m, t, remote, false\)/.test(of) && /d\.unplaced\.map\(inPic\)/.test(of) && /picture\(s\) pasted in this email/.test(of), 'the on-screen Original view shows every pasted picture OUTSIDE the frame (never cut off by its height)');
  ok(/picture\(s\) pasted in the email/.test(oh), 'the Attachments line of the Original view counts the pasted pictures');
  ok(/const d = await origDoc\(m, t, false\);/.test(grab(app, 'renderSnapshot')), 'the snapshot still has the pictures inside');
}

// ---- 6 Dec 2026 (2): every WhatsApp of the ticketing system from the same team number; the old PSP working sheet imported as history ----
{
  const srv = fs.readFileSync(path.join(root, 'supabase/functions/portal/index.ts'), 'utf8');
  const ok1 = new Function(grab(srv, 'waTicketChatOk').replace(/: unknown/g, '') + '\nreturn waTicketChatOk;')();
  ok(ok1('201000000000@c.us') && !ok1('120363000000000000@g.us') && !ok1('20123@c.us') && !ok1(''), 'a ticket message goes to a member mobile only (never a group)');
  const wa = srv.slice(srv.indexOf('async function waAction'), srv.indexOf('function waHealthLine'));
  const dr = wa.slice(wa.indexOf("case 'wa_direct'"), wa.indexOf("case 'wa_cancel'"));
  ok(/who\.kind !== 'user'/.test(dr) && /cfg\.on !== true/.test(dr) && /perHour/.test(dr) && /perDay/.test(dr) && /eq\('ref', ref\)/.test(dr) && /kind: 'ticket'/.test(dr) && /log\(/.test(dr), 'ticket WhatsApp: a signed-in person, the kill switch, the hourly / daily limits, once per message (ref), in the audit log');
  const rs = wa.slice(wa.indexOf("case 'wa_result'"), wa.indexOf("case 'wa_vote'"));
  ok(/kind === 'ticket'[^\n]*state: 'Sent'/.test(rs) && /kind === 'ticket'[^\n]*state: 'Failed'/.test(rs) && rs.indexOf("state: 'Sent'") > rs.indexOf("body.ok === true"), '"Sent" is written in the ticket only after WhatsApp accepted it; a failure is written too');
  ok(/r\.kind === 'ticket' && !waTicketChatOk/.test(wa), 'the PC is given a ticket message only for a member mobile');
  const im = grab(srv, 'pspImport');
  ok(/isAdmin\(who\)/.test(im) && /body\.dry !== false/.test(im) && /tracked: false/.test(im) && !/\.update\(|\.delete\(|\.upsert\(/.test(im) && /log\(/.test(im), 'working sheet import on the server: admin only, a dry run unless asked, history (tracked = false), never updates or deletes, audit log');
  ok(/haveNo\.has\(i\.approval_no\)/.test(im) && /open\(key\)/.test(im) && /r\.status = 'ended'/.test(im), 'the import skips approvals already in the register and plans already in the register; an old plan is Ended');
  const mig = fs.readFileSync(path.join(root, 'supabase/migrations/20261206120000_wa_ticket_messages.sql'), 'utf8');
  ok(/'ticket'\)\)/.test(mig) && /add column if not exists ref/.test(mig) && /wa_outbox_ref on public\.wa_outbox \(ref\)/.test(mig) && !/drop table|delete from|drop column/i.test(mig), 'database: the ticket kind, ticket + ref columns, one message per ref; nothing removed');
  const md = grab(app, 'msgDialog');
  ok(/action: 'wa_direct', ticket: no, to: n, text: txt\.value, ref: ev\.id/.test(md) && /via: 'team', state: 'Queued'/.test(md) && /W\.config\.on/.test(md) && /msg\.sms\.state', no, \{ ref: ev\.id, state: 'Failed'/.test(md), 'ticket › WhatsApp: sent from the team number (Queued → Sent by the PC), a failure is written in the ticket');
  const pw = grab(app, 'pspWaDialog');
  ok(!/messaging \|\| \{\}\)\.sender/.test(pw) && /fromNo\.textContent = L\.phone/.test(pw), 'the PSP WhatsApp window shows the number really linked on the Chronic PC');
  ok(/m\.via === 'team' \? \(\/\^sent\/i/.test(grab(app, 'msgCard')), 'the conversation shows "Waiting for the Chronic PC" until WhatsApp accepted the message');
}

// ---- 6 Dec 2026 (3): prices & offers per GlobeMed item and provider, price alarms on the approvals, approvals due today / this month ----
{
  const names = ['pad', 'isoOf', 'pspIso', 'pspKey', 'pspD', 'pspAddDays', 'pspProvKey', 'pspItemKey', 'pspPlanItemKey', 'pspLineIs', 'pspPriceFor', 'pspOffer', 'pspOfferText', 'pspMedian', 'pspBench', 'pspPriceCheck', 'pspLearnedLines', 'pspDueBuckets', 'pspWhen'];
  const PSP = globalThis.__TPSP = { prices: [] };
  const P = load(app, names, "const fmtEgp = n => n == null ? '—' : Number(n).toLocaleString('en'); const PSP = globalThis.__TPSP; const pspToday = () => '2026-12-06';\n");
  const plan = { id: 1, medicine: 'TESTMED 10 MG 28 TAB', item_code: '9001', qty: 1, qty_type: 'Box' }, planOf = () => plan;
  // approvals: provider A charges 25 % below Drug Eye, provider B 10 %; one approval at A charged the full price
  const iss = [], money = new Map(); let id = 0;
  const add = (prov, orig, paid, d) => { id++; iss.push({ id, plan_id: 1, provider: prov, qty: 2, qty_type: 'Box', issue_date: d }); money.set(id, { original_price: orig, total_claimed: paid }); return iss[iss.length - 1]; };
  add('Pharmacy A', 2000, 1500, '2026-09-01'); add('Pharmacy A', 2000, 1500, '2026-10-01'); add('Pharmacy A', 2000, 1500, '2026-11-01');
  add('Pharmacy B', 2000, 1800, '2026-10-05'); add('Pharmacy B', 2000, 1800, '2026-11-05');
  const full = add('Pharmacy A', 2000, 2000, '2026-12-01');
  const bench = P.pspBench(iss, money, i => planOf(i), '2025-01-01'); const it = bench.get('c:9001');
  ok(it && it.byProv.size === 2 && it.best.provider === 'Pharmacy A' && it.best.unitPaid === 750 && it.byProv.get('pharmacy b').offerPct === 10, 'what the approvals cost: per GlobeMed item and provider, median per unit, offer %, the cheapest provider');
  ok(P.pspBench(iss, money, i => ({ ...plan, item_code: null }), '').has('m:' + P.pspKey(plan.medicine)) && P.pspItemKey('', 'X') === 'm:x' && P.pspItemKey(' 77 ', 'X') === 'c:77', 'without an item code the medicine name is the key');
  const c1 = P.pspPriceCheck(full, plan, money.get(full.id), bench, null);
  ok(c1.level === 'bad' && /Offer not applied/.test(c1.notes[0].t) && /Pharmacy A/.test(c1.notes[0].t) && c1.over === 500, 'alarm: approval at the full Drug Eye price where the provider usually gives its offer (500 EGP more)');
  const atB = iss.find(i => i.provider === 'Pharmacy B');
  const c2 = P.pspPriceCheck(atB, plan, money.get(atB.id), bench, null);
  ok(c2.level === 'warn' && c2.notes.some(n => /Cheaper at Pharmacy A/.test(n.t)), 'alarm: the same item is cheaper at another provider');
  ok(P.pspPriceCheck(iss[0], plan, money.get(iss[0].id), bench, null).level === 'ok', 'an approval with the usual offer is OK');
  ok(P.pspPriceCheck(iss[0], plan, null, bench, null).level === 'none', 'no amounts = no check');
  // the price list: a provider's own line wins over the line for every provider; the latest line valid on the date
  PSP.prices.push({ id: 1, item_code: '9001', medicine: 'TESTMED', provider: null, unit_price: 1000, unit: 'Box', offer_kind: 'discount', discount_pct: 20, valid_from: '2026-01-01' },
    { id: 2, item_code: '9001', medicine: 'TESTMED', provider: 'Pharmacy B', unit_price: 1000, unit: 'Box', offer_kind: 'net_price', offer_price: 850, valid_from: '2026-01-01' },
    { id: 3, item_code: '9001', medicine: 'TESTMED', provider: null, unit_price: 1100, unit: 'Box', offer_kind: 'discount', discount_pct: 20, valid_from: '2027-01-01' });
  ok(P.pspPriceFor({ code: '9001', provider: 'pharmacy  b', date: '2026-12-01' }).id === 2 && P.pspPriceFor({ code: '9001', provider: 'Pharmacy A', date: '2026-12-01' }).id === 1 && P.pspPriceFor({ code: '9001', date: '2027-02-01' }).id === 3, 'price line: the provider\'s own line first, else every provider; the line valid on the date');
  ok(P.pspPriceFor({ med: 'testmed', date: '2026-12-01' }).id === 1 && P.pspPriceFor({ code: '1', date: '2026-12-01' }) === null, 'found by item code or by name');
  ok(P.pspPriceFor({ code: '9002', med: 'TESTMED', date: '2026-12-01' }) === null && P.pspLineIs({ item_code: null, medicine: 'testmed' }, '9002', 'TESTMED') && !P.pspLineIs({ item_code: '9001', medicine: 'TESTMED' }, '9002', 'TESTMED'), 'a price line with a GlobeMed code is never used for another code with the same name');
  ok(P.pspOffer(PSP.prices[1], 2).afterOffer === 1700 && P.pspOfferText(PSP.prices[1]) === 'offer price 850 / Box' && P.pspOffer(PSP.prices[0], 2).afterOffer === 1600, 'offers: offer price per unit and discount %');
  const c3 = P.pspPriceCheck(atB, plan, money.get(atB.id), bench, P.pspPriceFor);
  ok(c3.level === 'bad' && /Charged more than the offer/.test(c3.notes.find(n => n.lv === 'bad').t) && c3.expected === 1700 && c3.over === 100, 'with a price line: charged more than the offer → alarm with what it should be');
  const learned = P.pspLearnedLines(bench, () => false);
  ok(learned.length === 2 && learned[0].provider === 'Pharmacy A' && learned[0].unit_price === 1000 && learned[0].offer_kind === 'discount' && learned[0].discount_pct === 25 && learned[0].source === 'learned', 'price lines learned from the approvals (Drug Eye per unit + the usual offer)');
  ok(P.pspLearnedLines(bench, () => true).length === 0, 'no learned line where a price line exists');
  // due today / overdue / this month / period ending / dates to check
  const T = '2026-12-06', mk = (due, extra = {}) => ({ p: { status: 'active', start_date: '2026-01-01', end_date: '2027-06-30', ...extra }, N: { due, askBy: due ? P.pspAddDays(due, -9) : '', daysLeft: due ? Math.round((P.pspD(due) - P.pspD(T)) / 864e5) : null } });
  const R = [mk('2026-12-06'), mk('2026-12-01'), mk('2026-12-10'), mk('2026-12-28'), mk('2027-01-20'), mk('', { start_date: null }), mk('2026-12-20', { end_date: '2026-12-15' }), mk('2027-01-02', { end_date: '2026-11-30' }), mk('2026-12-25', { start_date: '2027-01-01', end_date: '2026-12-31' }), { p: { status: 'paused' }, N: { due: '2026-12-06' } }];
  const Bk = P.pspDueBuckets(R, T);
  ok(Bk.today.length === 1 && Bk.overdue.length === 1 && Bk.now.length === 1 && Bk.month.length === 3 && Bk.nodate.length === 1, 'due today, overdue, within the lead time, later this month, no date – paused plans not counted');
  ok(Bk.ended.length === 1 && Bk.ending.length === 2 && Bk.check.length === 1, 'approval period ended / ending this month or before the next due date; end before start = dates to check');
  ok(P.pspWhen(R[0].N, T)[0] === 'Issue today' && P.pspWhen(R[1].N, T)[0] === '5 day(s) late' && /^Issue now/.test(P.pspWhen(R[2].N, T)[0]) && P.pspWhen(R[4].N, T)[1] === 'info', 'the due list says "Today", "N days late", "Issue now"');
  // the screens
  const v = grab(app, 'pspView');
  ok((v.match(/tab === 'prices'/g) || []).length === 1 && /pspPricesView\(match, pfilter/.test(v), 'Prices & offers tab is drawn (the empty duplicate branch is gone)');
  ok(/pspAlarmBar\(B, alarms, go\)/.test(v) && /pspDueBuckets\(rows, today\)/.test(v) && /'🔴 Due today'/.test(v) && /should be issued TODAY/.test(v), 'alarm bar on every tab; Due tab filters with "should be issued TODAY"');
  ok(/'⛔ Price alarms'/.test(v) && /'🗂 Imported history'/.test(v) && /Show 100 more/.test(v) && /pspMenu\(/.test(v), 'approvals: price alarm and imported-history filters, 100 rows at a time, actions in a ⋯ menu');
  const idlg = grab(app, 'pspIssueDialog'), mdlg = grab(app, 'pspMoneyDialog'), pdlg = grab(app, 'pspPriceDialog');
  ok(/pspPriceFor\(\{ code: plan\.item_code/.test(idlg) && /c\.level === 'bad' && !confirm/.test(idlg) && /c\.level === 'bad' && !confirm/.test(mdlg), 'new approval / amounts: the price alarm is shown and must be confirmed before saving');
  ok(/medField\(it/.test(pdlg) && /item_code/.test(pdlg) && /provider/.test(pdlg) && /'net_price'/.test(pdlg) && /openDrugEye/.test(pdlg) && /\.insert\(v\)/.test(pdlg) && !/\.update\(|\.delete\(/.test(pdlg), 'price line: GlobeMed item + code, provider, Drug Eye price, offer (incl. offer price); always a new line (history kept)');
  ok(/id="cntPsp"/.test(app) && /pspBadge\(\)/.test(grab(app, 'updateBadges')) && /300000/.test(grab(app, 'pspBadge')), 'left rail: PSP icon with the number of approvals to issue now (reloaded at most every 5 minutes)');
  const mig = fs.readFileSync(path.join(root, 'supabase/migrations/20261206150000_psp_prices_v2.sql'), 'utf8');
  ok(/add column if not exists item_code/.test(mig) && /add column if not exists provider/.test(mig) && /'net_price'/.test(mig) && /'learned'/.test(mig) && !/drop table|delete from|drop column|update public/i.test(mig), 'database: item code, provider, offer price, learned lines – additive only');
  const srv = fs.readFileSync(path.join(root, 'supabase/functions/portal/index.ts'), 'utf8'); const hl = grab(srv, 'pspHealthLine');
  ok(/dueToday/.test(hl) && /due today/.test(hl) && /i\.tracked !== false && !i\.communicated_at/.test(hl), 'daily health report: due today, periods ending; imported history is not counted as waiting for the provider');
}

// ---- 6 Dec 2026 (e): one provider however it is written, the contact note + the Sarwa Life card on member messages, WhatsApp Web reload ----
{
  const P = load(app, ['pspProvKey', 'pspProvNames']);
  const M = P.pspProvNames(['Wasfy Pharmacy', 'wasfy Pharmacy', 'Wasfy  Pharmacy', 'Wasfy Pharmacy', 'el ezaby', 'El Ezaby', 'صيدلية مصر', '', null]);
  const w = M.get(P.pspProvKey('wasfy pharmacy'));
  ok(M.size === 3 && w.name === 'Wasfy Pharmacy' && w.n === 4 && w.variants.join() === 'wasfy Pharmacy' && M.get(P.pspProvKey('EL-EZABY')).name === 'El Ezaby' && M.has(P.pspProvKey('صيدلية مصر')), 'providers: "Wasfy Pharmacy" / "wasfy Pharmacy" / extra spaces are one provider, shown as the spelling used most (capitalised on a tie); Arabic names kept');
  const T = load(app, ['PSP_PSTATUS', 'pspTrack', 'pspTrackStats']);
  const st = T.pspTrackStats([{ provider: 'Wasfy Pharmacy' }, { provider: 'wasfy Pharmacy' }], (i) => i.provider.toLowerCase());
  ok(st.providers.length === 1 && st.providers[0].n === 2 && T.pspTrackStats([{ provider: 'A' }, { provider: 'a' }]).providers.length === 2, 'provider performance counts one provider once when the register passes its name merger');
  const srv = fs.readFileSync(path.join(root, 'supabase/functions/portal/index.ts'), 'utf8'), wb = fs.readFileSync(path.join(root, 'tools/portal-bridge/wa-bridge.mjs'), 'utf8');
  const strip = (src) => src.replace(/(\w)\??: (?:string|unknown|any|number|boolean)(?=\s*[,)=])/g, '$1').replace(/ as Record<string, string>/g, '');
  const W = new Function(['CO_AR_SRV', 'WA_FOOTER', 'waWithFooter', 'waCardOf', 'waMemberText'].map((n) => strip(grab(srv, n))).join('\n') + '\nreturn { WA_FOOTER, waWithFooter, waCardOf, waMemberText };')();
  const i = { id: 7, wa_code: 'PSP-000007', approval_no: '990000007', qty: 1, qty_type: 'Box', provider: 'Test Pharmacy' }, p = { member_name: 'TEST MEMBER', medicine: 'TESTMED PSP 1 mg' };
  const t = W.waMemberText('approval', i, p, W.WA_FOOTER);
  ok(/15185/.test(W.WA_FOOTER) && /29111672/.test(W.WA_FOOTER) && /Chronic@sarwa\.life/.test(W.WA_FOOTER) && /لا يتم الرد/.test(W.WA_FOOTER) && t.endsWith(W.WA_FOOTER) && /ثروة لايف للتأمين/.test(t)
    && W.waWithFooter(t, W.WA_FOOTER) === t && W.waWithFooter('x', '') === 'x' && W.waWithFooter('x', '  ') === 'x' && W.waMemberText('delivered', i, p) === W.waMemberText('delivered', i, p, ''), 'member messages end with the contact note (call center 15185 / +20 10 29111672 / Chronic@sarwa.life, the number does not answer) – once; empty note = none');
  ok(srv.split('waWithFooter(text, cfg.footer ?? WA_FOOTER)').length === 4 && /waMemberText\(kind, i, p, cfg\.footer \?\? WA_FOOTER\)/.test(srv) && /logoOn: b\('logoOn', true\)/.test(srv) && /str\(body\.footer, 700\)/.test(srv) && /footerChanged/.test(srv) && /picture card/.test(grab(srv, 'waHealthLine')), 'the note goes on ticket, test and PSP member messages; the admin setting is saved with an audit entry and shown in the daily health report');
  ok(W.waCardOf({}, { kind: 'member', purpose: 'member_approval' }) === 'approval' && W.waCardOf({}, { kind: 'member', purpose: 'member_contacted' }) === 'contacted' && W.waCardOf({}, { kind: 'member', purpose: 'member_delivered' }) === 'delivered'
    && W.waCardOf({}, { kind: 'member', purpose: 'member_rating', poll: { q: 'x' } }) === null && W.waCardOf({}, { kind: 'psp', purpose: 'approval' }) === null && W.waCardOf({}, { kind: 'ticket', purpose: 'ticket' }) === 'general' && W.waCardOf({ logoOn: false }, { kind: 'member', purpose: 'member_approval' }) === null
    && /card: waCardOf\(cfg, r\)/.test(srv), 'the Sarwa Life card: on member, ticket and test messages (one per kind), never on a poll or a provider group, off when the admin switches it off');
  const DEAD = new Function(wb.match(/^const DEAD = .*;$/m)[0] + '\nreturn DEAD;')();
  ok(DEAD.test("Attempted to use detached Frame 'E6E7EA15FB83C106EFDC63AE#'.") && DEAD.test('Protocol error (Runtime.callFunctionOn): Session closed. Most likely the page has been closed.') && DEAD.test('Execution context was destroyed, most likely because of a navigation.')
    && !DEAD.test('the team number is not in this group (or the group was removed)') && !DEAD.test('this number is not on WhatsApp') && !DEAD.test('the approval PDF could not be downloaded (404)'), 'real failure 6 Dec 2026: a dead WhatsApp Web page ("detached Frame") is told apart from a real "not in the group"');
  ok(/process\.exit\(6\)/.test(wb) && /if \(DEAD\.test\(\(e && e\.message\) \|\| ''\)\) throw e;/.test(wb) && /retry: true[^\n]*\n[^\n]*restart\('a send'\)/.test(wb) && /client\.getState\(\)/.test(wb) && /client\.destroy\(\)/.test(wb), 'on a dead page the message goes back to the queue, Chrome is closed and the link restarts (exit 6); a minute check finds it too');
  ok(/CAPTION_MAX = 1024/.test(wb) && /download first/.test(wb) && /\.\.\.\(warn \? \{ warn \} : \{\}\)/.test(wb) && /body\.warn/.test(srv), 'card + PDF: the PDF is read before anything is sent; a PDF failing after the card is a warning, never a second send');
  ok(['approval', 'contacted', 'delivered', 'general'].every((k) => fs.existsSync(path.join(root, 'tools/portal-bridge/cards', k + '.png'))) && /cards\\\*\.png/.test(fs.readFileSync(path.join(root, 'tools/portal-bridge/Install-WaBridgeTask.ps1'), 'utf8')), 'the four cards are in the repo and the installer copies them to the PC');
  ok(/\['providers', '🏥 Providers & groups'\]/.test(app) && /tab === 'providers'/.test(app) && /pspProvKey\(x\) && pspProvKey\(x\) === pspProvKey\(provider\)/.test(app) && /logoOn: lOn\.checked, footer: foot\.value/.test(app) && /\(not seen now\)/.test(grab(app, 'waLinkBox')), 'register: Providers & groups tab; a provider finds its group however written; Admin keeps a linked group not in the current list');
}

// real failure 6 Dec 2026: an invisible BOM (U+FEFF) pasted into the stylesheet made the browser drop the chart colours (black / invisible bars)
ok(!app.includes(String.fromCharCode(0xFEFF)) && app.includes("new Blob(['" + String.fromCharCode(92) + "ufeff' + rows"), 'no invisible BOM character in the app (the CSV export writes it as an escape)');
// ---- 6 Dec 2026 (g): per provider – message the member or not; join a provider's group from its invite link ----
{
  const srv = fs.readFileSync(path.join(root, 'supabase/functions/portal/index.ts'), 'utf8'), wb = fs.readFileSync(path.join(root, 'tools/portal-bridge/wa-bridge.mjs'), 'utf8');
  const strip = (src) => src.replace(/(\w)\??: (?:string|unknown|any|number|boolean)(?=\s*[,)=])/g, '$1');
  const W = new Function(['waProvKey', 'waMemberProvOk', 'waInviteCode'].map((n) => strip(grab(srv, n))).join('\n') + '\nreturn { waProvKey, waMemberProvOk, waInviteCode };')();
  const P = load(app, ['pspProvKey']);
  ok(['Wasfy Pharmacy', 'wasfy  pharmacy', ' El-Ezaby ', 'صيدلية مصر - فرع 2', 'Cleopatra Heaven Hospital Pharmacy'].every((x) => W.waProvKey(x) === P.pspProvKey(x)), 'the server reads a provider name exactly like the register (one provider however it is written)');
  const cfg = { memberOff: [W.waProvKey('Wasfy Pharmacy')] };
  ok(!W.waMemberProvOk(cfg, 'wasfy  PHARMACY') && W.waMemberProvOk(cfg, 'El Ezaby') && W.waMemberProvOk({}, 'Wasfy Pharmacy'), 'member messages: off for a provider the admin switched off, on for the others (default on)');
  ok(W.waInviteCode('https://chat.whatsapp.com/AbCdEfGhIjKlMnOp12') === 'AbCdEfGhIjKlMnOp12' && W.waInviteCode('join: chat.whatsapp.com/invite/XyZ0123456789a') === 'XyZ0123456789a' && W.waInviteCode('https://example.com/abc') === '' && W.waInviteCode('') === '', 'a group invite link gives its code; anything else is refused');
  const wm = grab(srv, 'waMember');
  ok(/force = false/.test(wm) && /!force && !waMemberProvOk\(cfg, i\.provider \|\| p\.provider\)/.test(wm) && /'approval', \{ id: who\.id, name: who\.name \}, false, body\.member === true\)/.test(srv) && /kind, \{ id: who\.id, name: who\.name \}, false, true\)/.test(srv), 'automatic member messages (approval, contacted, delivered) follow the provider switch; an agent who ticks / presses "send to the member" still can');
  const wj = srv.slice(srv.indexOf("case 'wa_join'"), srv.indexOf("case 'wa_direct'"));
  ok(/isAdmin\(who\)/.test(wj) && /waInviteCode/.test(wj) && /detail: \{ provider \} \}\);   \/\/ the link itself is not logged/.test(wj) && /case 'wa_joined'/.test(srv) && /code: ''/.test(srv.slice(srv.indexOf("case 'wa_joined'"))), 'joining by invite link: admin only, the link is not written in the log and is forgotten once used');
  ok(/acceptInvite\(j\.code\)/.test(wb) && /call\('wa_joined'/.test(wb) && /for \(const j of r\.joins \|\| \[\]\) await joinOne\(j\);/.test(wb), 'the Chronic PC joins the group from the link and reports the group back');
  ok(/'Message the member'/.test(app) && /memberOff: \[\.\.\.off\]/.test(app) && /action: 'wa_join'/.test(app) && /\(C\.memberOff \|\| \[\]\)\.includes\(pspProvKey\(prov\)\)/.test(app), 'Providers & groups: a member-message switch and "Join by link" per provider; the send window follows the switch');
}
{
  // a WhatsApp group just added shows in Providers & groups at once (the PC reads its list on a group event, every 2 min, and on ↻ Refresh)
  const wb = fs.readFileSync(path.join(root, 'tools/portal-bridge/wa-bridge.mjs'), 'utf8');
  const P = load(app, ['pspProvKey', 'PSP_GENERIC', 'pspGroupGuess']);
  const G = [{ id: '1@g.us', name: 'Sarwa life - wasfy psp approvals' }, { id: '2@g.us', name: 'Sarwa psp & (Cleopatra Heaven)' }, { id: '3@g.us', name: 'Sarwa Psp' }];
  ok((P.pspGroupGuess('Cleopatra Heaven Hospital Pharmacy', G) || {}).id === '2@g.us' && (P.pspGroupGuess('Wasfy Pharmacy', G) || {}).id === '1@g.us', 'a provider finds its group by name ("Cleopatra Heaven Hospital Pharmacy" → "Sarwa psp & (Cleopatra Heaven)")');
  ok(P.pspGroupGuess('El Ezaby Pharmacy', G) === null && P.pspGroupGuess('Sarwa Pharmacy', G) === null && P.pspGroupGuess('Cleopatra Hospital', [{ id: 'a@g.us', name: 'Cleopatra A' }, { id: 'b@g.us', name: 'Cleopatra B' }]) === null, 'no suggestion without a real name match, on generic words only, or when two groups match the same');
  const pv = grab(app, 'pspProvidersView');
  ok(/pspGroupGuess\(x\.o\.name, free\)/.test(pv) && /gn\(gu\.get\(x\)\.id\) === 1/.test(pv) && /s\.value = guess\.id; dirty = true;/.test(pv) && !/portalCall\(\{ action: 'wa_config'[^}]*\}\);[^']*guess/.test(pv) && /'💡 Use “'/.test(pv), 'a suggested group is only chosen when the admin presses it – saving stays the admin\'s 💾 Save');
  ok(/action: 'wa_groups_refresh'/.test(pv) && /load\(\); askPc\(true\);/.test(pv) && /if \(!dirty\) draw\(st\);/.test(pv), 'the page asks the PC for its groups on open and on ↻ Refresh, and a later reload never wipes choices not saved yet');
  const wn = srv.slice(srv.indexOf("case 'wa_next'"), srv.indexOf("case 'wa_joined'"));
  ok(/case 'wa_groups_refresh'/.test(srv) && srv.indexOf("case 'wa_groups_refresh'") < srv.indexOf("if (!isTok) return { error: 'Bridge token required'") && /off: true, jobs: \[\], refreshGroups/.test(wn) && /joins: jOut, refreshGroups, wait/.test(wn) && /jobs: out, joins: jOut, refreshGroups/.test(wn) && /servedAt: nowIso\(\)/.test(wn), 'server: ↻ Refresh asks the PC once (also when sending is off); the PC gets it with its next poll');
  ok(/GROUPS_MS = 2 \* 60000/.test(wb) && /client\.on\('group_join', groupsSoon\)/.test(wb) && /if \(r\.refreshGroups\) \{ await refreshGroups\(\); await report\(\); \}/.test(wb) && /if \(await refreshGroups\(\)\) await report\(\);/.test(wb) && /groupsAt: S\.groupsAt/.test(wb), 'the PC reads its groups when it is added to one, every 2 min and on request, and reports a change at once');
}

{
  // ---- 6 Dec 2026: PSP › Plans › 🔎 i-CARE check (empty fields only) and ➡ Next month ----
  const srv = fs.readFileSync(path.join(root, 'supabase/functions/portal/index.ts'), 'utf8');
  const st = (x) => x.replace(/: (?:any\[\]|Set<string>|Map<string, number>|string|number|unknown)(?=[,)])/g, '').replace(/new Map<string, boolean>\(\)/, 'new Map()').replace(/ as number/g, '').replace(/const out: string\[\] = \[\]/, 'const out = []');
  const S = new Function(st(grab(srv, 'pspBlank')) + '\n' + st(grab(srv, 'pspIcarePick')) + '\nreturn { pspIcarePick };')();
  const plans = [{ member: '11111111', member_name: 'A', holder: 'H', mobile: '01000000001' }, { member: '22222222', member_name: '', holder: 'H', mobile: '01000000002' }, { member: '33333333', member_name: 'C', holder: 'H', mobile: ' ' }, { member: '44444444', member_name: 'D', holder: 'H', mobile: '01000000004' }, { member: '55555555', member_name: '', holder: '', mobile: '' }, { member: 'x', member_name: '' }];
  const now = Date.parse('2026-12-06T12:00:00Z'), read = new Set(['11111111', '22222222', '33333333']), open = new Set(['55555555']), recent = new Map([['33333333', now - 2 * 864e5]]);
  const M = S.pspIcarePick(plans, read, open, recent, 'missing', now), A = S.pspIcarePick(plans, read, open, recent, 'all', now);
  ok(M.members === 5 && M.miss === 3 && M.never === 2 && M.pick.join() === '22222222,44444444' && M.waiting === 1 && M.lately === 1, 'i-CARE check: members missing a name / holder / mobile or never read are read; one already waiting or read by the check this week is not asked again');
  ok(A.pick.join() === '11111111,22222222,33333333,44444444' && A.waiting === 1, 'a full re-check reads every plan member (a read 2 days ago is old enough), never twice at a time; a bad card number is skipped');
  const ir = grab(srv, 'pspIcareResult'), ic = grab(srv, 'pspIcareCheck'), ib = srv.slice(srv.indexOf("case 'icare_next'"), srv.indexOf("case 'icare_result'"));
  ok(/\.or\(`\$\{k\}\.is\.null,\$\{k\}\.eq\.`\)/.test(ir) && /\.neq\('status', 'removed'\)/.test(ir) && /admin\.individual !== member/.test(ir) && /\/\^01\[0125\]\\d\{8\}\$\/\.test\(mob\)/.test(ir) && !/member_name: admin\.name, holder: admin\.holder, mobile/.test(ir.replace(/vals[^;]*;/, '')), 'the read fills ONLY empty plan fields (name, policy holder, a valid mobile), never a removed plan, and only for the same card');
  ok(/if \(ticket === PSP_ICARE\) return await pspIcareResult/.test(grab(srv, 'icareResult')) && /detail: \{ filled \} \}\);   \/\/ field counts only/.test(ir), 'a PSP job never writes on a ticket; the log has field counts only (no member data)');
  ok(/neq\('ticket', ''\)\.neq\('ticket', PSP_ICARE\)/.test(ib) && ib.indexOf("eq('ticket', PSP_ICARE)") > ib.indexOf("neq('ticket', PSP_ICARE)") && ib.indexOf("eq('ticket', PSP_ICARE)") < ib.indexOf("&& (night || (await otpCfg()).dayReads !== false))"), 'the reader takes open tickets first, then the PSP check, then the chronic reads');
  ok(/isSupervisor\(who\) \|\| who\.role === 'senior'/.test(ic) && /off === true\) return \{ error: 'The i-CARE reader is switched off/.test(ic) && /body\.dry === true\) return res/.test(ic) && /action: 'psp_icare_check'/.test(ic) && /\.like\('ticket', 'CHR-%'\)/.test(srv), 'all plans: Senior / Supervisor / Admin; one plan: anyone; the kill switch is kept; a dry count first; audit log; the AML report lists real tickets only');
  ok(/PSP plans missing data: \$\{nm\} without a mobile/.test(grab(srv, 'pspHealthLine')), 'the daily health report counts the plans missing data and the last i-CARE check');
  // the app: Next month
  const pre = "const pad = (n, l = 2) => String(n).padStart(l, '0'); const isoOf = (y, m, d) => `${y}-${pad(m + 1)}-${pad(d)}`; const dmy = iso => iso ? iso.split('-').reverse().join('/') : ''; let DB = { settings: { psp: { leadDays: 7 } }, tickets: new Map() }; const isMgr = () => true; const PSP_PSTATUS = { no_answer: ['📵 Not reachable', 'p-over'] };\n";
  const Q = load(app, ['PSP', 'pspKey', 'pspD', 'pspIso', 'pspToday', 'pspAddDays', 'pspWorkday', 'pspMinusWorkdays', 'pspWorkdaysBetween', 'pspCfg', 'pspIssuesOf', 'pspPlanOf', 'pspNext', 'pspCycles', 'pspTrack', 'pspMonthAdd', 'pspMonthName', 'pspIsoDate', 'pspNextMonth'], pre);
  const P = (id, o) => ({ id, status: 'active', member: String(99000000 + id), member_name: 'TEST ' + id, holder: 'TEST HOLDER', mobile: '01000000000', medicine: 'TESTMED ' + id, qty: 1, qty_type: 'Box', days_per_issue: 30, start_date: '2026-11-01', end_date: '2027-06-30', provider: 'Test Pharmacy A', ...o });
  Q.PSP.plans = [P(1), P(2), P(3, { end_date: '2026-12-28' }), P(4, { end_date: '2026-12-20' }), P(5, { mobile: '' }), P(6)];
  const I = (id, plan, d, o) => ({ id, plan_id: plan, approval_no: String(990000000 + id), issue_date: d, months: 1, qty: 1, wa_sent_at: d + 'T10:00:00Z', ...o });
  Q.PSP.issues = [I(1, 1, '2026-12-02', { provider_status: 'delivered', delivered_at: '2026-12-04T10:00:00Z' }), I(2, 2, '2026-12-03'), I(3, 3, '2026-12-02', { delivered_at: '2026-12-04T10:00:00Z' }), I(4, 4, '2026-11-20', { delivered_at: '2026-11-22T10:00:00Z' }), I(5, 5, '2026-12-01', { delivered_at: '2026-12-03T10:00:00Z' }), I(6, 6, '2026-12-02', { delivered_at: '2026-12-03T10:00:00Z' })];
  Q.PSP.money = new Map([[1, { net: 700 }]]);
  ok(Q.pspMonthAdd('2026-12', 1) === '2027-01' && Q.pspMonthAdd('2026-12', 2) === '2027-02' && Q.pspIsoDate('31/12/2026') === '2026-12-31' && Q.pspIsoDate('2027-01-05T00:00') === '2027-01-05' && Q.pspIsoDate('') === '', 'next month after December is January; i-CARE dates read in either form');
  const R = Q.pspNextMonth('2027-01', '2026-12-06', { cover: new Map([['99000006', '2026-12-31']]), linked: (p) => p === 'Test Pharmacy A' });
  const by = id => R.rows.find(r => r.p.id === id);
  ok(R.rows.length === 5 && by(1).date === '2027-01-01' && by(1).state === 'ready' && by(1).net === 700 && by(1).askBy < by(1).date, 'next month: delivered this month and nothing to fix = Ready, with the date, the ask-by date and the last net');
  ok(by(2).state === 'check' && /waiting for the provider/.test(by(2).now[0]) && by(5).state === 'check' && by(5).need.some(n => /No mobile/.test(n[0])), 'not delivered yet, or no mobile = Check first');
  ok(by(3).state === 'block' && by(3).need.some(n => /Approval period ends 28\/12\/2026/.test(n[0])) && by(6).state === 'block' && by(6).need.some(n => /Insurance cover ends 31\/12\/2026/.test(n[0])), 'the approval period or the i-CARE cover ending before the date = Blocked');
  ok(R.renew.length === 1 && R.renew[0].p.id === 4 && !by(4) && R.ready === 1 && R.check === 2 && R.block === 2, 'a plan whose period ends before next month is in "Renew or end", not in the list');
  const R2 = Q.pspNextMonth('2027-01', '2026-12-06', { linked: () => false }); ok(R2.rows.find(r => r.p.id === 1).state === 'check' && R2.rows.find(r => r.p.id === 1).need.some(n => /WhatsApp group is not linked/.test(n[0])), 'a provider without a linked WhatsApp group = Check first');
  const nv = grab(app, 'pspNextView'), pd = grab(app, 'pspPlanDialog');
  ok(/\['next', '➡ Next month'\]/.test(app) && /tab === 'next'\) content = pspNextView\(nextS, draw, match\)/.test(app) && /xlsxDownload\('PSP-next-month-' \+ month/.test(nv) && /\.\.\.\(mgr \? \{ 'Last net \(EGP\)'/.test(nv), 'PSP › Next month tab with an Excel export (money only for Senior / Supervisor / Admin)');
  ok(/plan \? \['member_name', 'holder', 'mobile', 'provider', 'wa_group'\]/.test(pd) && /action: 'psp_icare_check', member: plan\.member/.test(pd) && /if \(String\(f\[k\]\.value\)\.trim\(\) && !f\[k\]\.dataset\.auto\) return false;/.test(pd), 'a saved plan: only its empty fields are filled from what is known (not the dates / ticket), and "Read from i-CARE" asks the reader for its card');
  ok(/mgr \? el\('button', \{ class: 'btn sm', type: 'button', title: 'Read the plan members in i-CARE/.test(app) && /action: 'psp_icare_check', scope \}/.test(grab(app, 'pspIcareDialog')), 'PSP › Plans › 🔎 i-CARE check for Senior / Supervisor / Admin');
}
// ---- CHR-001517 (6 Dec 2026): a long Outlook thread was one wall of text in the ticket ----
// Outlook keeps most emails as compressed RTF with the HTML inside; the ticket only got the plain text (about 950 lines, 20 earlier
// emails, every banner and disclaimer). Now: the HTML is read from the RTF, and every earlier email is one row.
{
  const R = load(app, ['CODEPAGES', 'decodeBytes', 'RTF_DICT', 'rtfDecompress', 'RTF_CHARSET', 'RTF_SKIP', 'RTF_CHARS', 'rtfCp', 'rtfToHtml']);
  ok(R.RTF_DICT.length === 207 && R.RTF_DICT.startsWith('{\\rtf1\\ansi\\mac\\deff0') && R.RTF_DICT.endsWith('\\tab\\tx'), 'the compressed-RTF dictionary is the 207 bytes of MS-OXRTFCP');
  // a real LZFu compressor, to test the reader on its own output
  const lzfu = (raw) => {
    const dict = new Uint8Array(4096); for (let i = 0; i < 207; i++) dict[i] = R.RTF_DICT.charCodeAt(i);
    let wp = 207, ip = 0, ctlAt = -1, bit = 8; const out = [];
    const tok = (ref, bytes) => { if (bit === 8) { ctlAt = out.length; out.push(0); bit = 0; } if (ref) out[ctlAt] |= 1 << bit; bit++; out.push(...bytes); };
    while (ip < raw.length) {
      let best = 0, bo = 0;
      for (let o = 0; o < 4096 && best < 17; o++) { if (o === wp) continue; let l = 0, w2 = wp, oo = o; const d2 = dict.slice(); while (l < 17 && ip + l < raw.length && d2[oo] === raw[ip + l]) { d2[w2] = raw[ip + l]; w2 = (w2 + 1) & 4095; oo = (oo + 1) & 4095; l++; } if (l > best) { best = l; bo = o; } }
      if (best >= 2) { tok(true, [(bo >> 4) & 255, ((bo & 15) << 4) | (best - 2)]); for (let k = 0; k < best; k++) { dict[wp] = raw[ip++]; wp = (wp + 1) & 4095; } } else { tok(false, [raw[ip]]); dict[wp] = raw[ip++]; wp = (wp + 1) & 4095; }
    }
    tok(true, [(wp >> 4) & 255, (wp & 15) << 4]);
    const b = Buffer.alloc(16 + out.length); b.writeUInt32LE(out.length + 12, 0); b.writeUInt32LE(raw.length, 4); b.writeUInt32LE(0x75465A4C, 8); Buffer.from(out).copy(b, 16); return new Uint8Array(b);
  };
  const rtf = '{\\rtf1\\ansi\\ansicpg1252\\fromhtml1 \\fbidis \\deff0{\\fonttbl\r\n{\\f0\\fswiss\\fcharset0 Arial;}\r\n{\\f2\\fnil\\fcharset178 Tahoma;}}\r\n{\\colortbl\\red0\\green0\\blue0;}\r\n\\uc1\\pard\\plain\\deftab360 \\f0\\fs24 \r\n'
    + '{\\*\\htmltag19 <html>}{\\*\\htmltag241 <style>p.MsoNormal \\{margin:0cm;\\}</style>}{\\*\\htmltag50 <body>}\\htmlrtf \\lang1033 \\htmlrtf0 {\\*\\htmltag96 <div class=WordSection1>}\\htmlrtf {\\htmlrtf0 \r\n'
    + '{\\*\\htmltag64 <p class=MsoNormal>}\\htmlrtf {\\htmlrtf0 Dear TEST team,{\\*\\htmltag84 &nbsp;}\\htmlrtf \\\'a0\\htmlrtf0  5 \\{net\\} \\\'e9t\\\'e9{\\*\\htmltag72 </p>}\\htmlrtf\\par}\r\n\\htmlrtf0 \r\n'
    + '{\\*\\htmltag64 <p dir=RTL>}\\htmlrtf {\\f2 \\htmlrtf0 \\u1605?\\u1585?\\u1581?\\u1576?\\u1575? \\\'e3\\\'d1\\\'cd{\\*\\htmltag72 </p>}\\htmlrtf\\par}\r\n\\htmlrtf0 \r\n'
    + '{\\*\\htmltag64 <a href="https://example.com/a?b=1&amp;c=2">}\\htmlrtf {\\field{\\*\\fldinst{HYPERLINK "https://example.com/a"}}{\\fldrslt\\cf1\\ul \\htmlrtf0 link\\htmlrtf }\\htmlrtf0 \\htmlrtf }\\htmlrtf0 {\\*\\htmltag72 </a>}'
    + '{\\*\\htmltag64 <img src="cid:image001.png@01DD">}{\\*\\mhtmltag84 <img src="x">}\\htmlrtf {\\pict\\wmetafile8 0102030405}\\htmlrtf0 {\\*\\htmltag104 </div>}\\htmlrtf }\\htmlrtf0 {\\*\\htmltag58 </body>}{\\*\\htmltag27 </html>}}';
  const raw = new Uint8Array(Buffer.from(rtf, 'latin1')), comp = lzfu(raw);
  ok(comp.length < raw.length * 0.8 && Buffer.from(R.rtfDecompress(comp)).equals(Buffer.from(raw)), 'compressed RTF (LZFu) is read back byte for byte (' + raw.length + ' → ' + comp.length + ' → ' + raw.length + ')');
  const mela = Buffer.alloc(16 + raw.length); mela.writeUInt32LE(raw.length + 12, 0); mela.writeUInt32LE(raw.length, 4); mela.writeUInt32LE(0x414C454D, 8); Buffer.from(raw).copy(mela, 16);
  ok(Buffer.from(R.rtfDecompress(new Uint8Array(mela))).equals(Buffer.from(raw)) && R.rtfDecompress(new Uint8Array(8)).length === 0 && R.rtfDecompress(new Uint8Array(40)).length === 0, 'an uncompressed RTF body (MELA) is read; a broken one gives nothing (no crash)');
  const html = R.rtfToHtml(R.rtfDecompress(comp), '1252');
  ok(html === '<html><style>p.MsoNormal {margin:0cm;}</style><body><div class=WordSection1><p class=MsoNormal>Dear TEST team,&nbsp; 5 {net} été</p><p dir=RTL>مرحبا مرح</p><a href="https://example.com/a?b=1&amp;c=2">link</a><img src="cid:image001.png@01DD"></div></body></html>',
    'the HTML inside the RTF comes back exactly: tags, styles, the pasted picture, Arabic (\\u and the font code page), no RTF-only text, no font table');
  ok(R.rtfToHtml(new Uint8Array(Buffer.from('{\\rtf1\\ansi\\ansicpg1252 hello {\\b world}}', 'latin1'))) === '' && R.rtfToHtml(new Uint8Array(Buffer.from('{\\rtf1\\ansi\\fromtext \\deff0 hello <b>x</b>}', 'latin1'))) === '' && R.rtfToHtml(null) === '', 'a real RTF or plain-text body gives no HTML (the text view stays)');
  const pm = grab(app, 'parseMsgAt');
  ok(/const rt = html\.trim\(\) \? null : n\.raw\('10090102'\);/.test(pm) && /html = rtfToHtml\(rtfDecompress\(rt\), n\.cp\);/.test(pm) && /\} catch \{ html = ''; \}/.test(pm) && pm.indexOf("n.raw('10130102')") < pm.indexOf('rtfToHtml'), 'the Outlook reader uses the RTF only when the email has no HTML of its own, and a failure leaves the text');
  const T = load(app, ['esc', 'pad', 'fmtDate', 'TH_FROM', 'TH_HDR', 'thName', 'thDate', 'thIni', 'textToThreadHtml', 'NOTICE', 'noticeOf', 'rcptShort'], "const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\"/g, '&quot;');\n".replace('const esc', 'const esc0'));
  const hm = T.TH_HDR.exec('From: TEST Mona Adel <mona.test@example.com> Sent: Sunday, December 6, 2026 9:42 AMTo: TEST Team; TEST OtherCc: TEST ManagerSubject: RE: TEST');
  ok(hm && T.thName(hm[1]) === 'TEST Mona Adel' && T.thDate(hm[2]) === '06/12/2026 09:42' && T.thIni('TEST Mona Adel') === 'TM', 'an earlier email\'s header block gives the sender and the date for its row');
  ok(T.thName('"Desk, TEST" [mailto:desk.test@example.org]') === 'Desk, TEST' && T.thName('<only.test@example.com>') === 'only.test@example.com' && T.thDate('6/12/2026 10:00 AM') === '6/12/2026 10:00 AM' && T.thIni('') === '?', 'a sender given as an address only, and a numbers-only date (day/month unclear), are shown as written');
  ok(T.TH_HDR.test('من: TEST تم الإرسال: 6 ديسمبر 2026 إلى: TEST الموضوع: TEST') && !T.TH_HDR.test('From: 01/12/2026 To: 31/12/2026 – the period of the TEST approval') && !T.TH_HDR.test('Dear team, From: x Sent: y To: z'), 'Arabic Outlook headers are found; a "From … To" period in the text is not a header');
  const th = T.textToThreadHtml('Dear TEST team,\nplease confirm.\n\n\n\n\nThanks\n\nFrom: TEST A <a.test@example.com>\nSent: Thursday, December 3, 2026 4:15 PM\nTo: TEST Team\nSubject: RE: TEST\n\nEarlier <text> one\n\nFrom: TEST B\nDate: 2 December 2026\nTo: TEST A\nSubject: TEST\n\nEarlier text two\nFrom: 01/12 to 31/12');
  ok((th.match(/class="sc-h"/g) || []).length === 2 && /^<div class="sc-txt"><p dir="auto" class="sc-p">Dear TEST team,\nplease confirm\.<\/p><p dir="auto" class="sc-p">Thanks<\/p><div class="sc-h"><p dir="auto" class="sc-p"><b>From:<\/b> TEST A &lt;a\.test@example\.com&gt;<br><b>Sent:<\/b>/.test(th) && /Earlier &lt;text&gt; one/.test(th) && /Earlier text two\nFrom: 01\/12 to 31\/12<\/p><\/div>$/.test(th),
    'an email kept as text only is split into the new email and its earlier emails (header block + text), safely escaped');
  ok(T.noticeOf('CAUTION: This email originated from outside the organization. Do not click links.') === '⚠ External-sender notice' && T.noticeOf('“This message and its content are confidential. If you receive this message in error, do not use it.”') === 'Confidentiality notice'
    && T.noticeOf('Sanctions Disclaimer:') === 'Disclaimer' && T.noticeOf('Sanctions Disclaimer:\nThis quote is subject to sanctions screening.') === 'Disclaimer' && T.noticeOf('تنبيه: هذه الرسالة من خارج الشركة') === '⚠ External-sender notice', 'warning banners and disclaimers are recognised (English and Arabic)');
  ok(T.noticeOf('Dear team, this message is to confirm the approval of TEST member.') === null && T.noticeOf('Warning: the approval expires on 31/12/2026') === null && T.noticeOf('External pharmacy TEST will deliver the medication tomorrow morning.') === null && T.noticeOf('Please note the disclaimer in the attached TEST file.') === null && T.noticeOf('x'.repeat(5000)) === null, 'normal sentences are never folded as a notice');
  ok(T.rcptShort('TEST A <a@example.com>; TEST B; TEST C <c@example.com>; TEST D; TEST E') === 'TEST A, TEST B, TEST C +2' && T.rcptShort('Last, First <a@example.com>, b@example.com') === 'Last, First, b@example.com' && T.rcptShort('') === '' && T.rcptShort('<x.test@example.com>') === 'x.test@example.com', 'a long To / Cc list is shown short (first three + how many more)');
  const od = grab(app, 'origDoc'), ft = grab(app, 'foldThread'), fn = grab(app, 'foldNotices'), orr = grab(app, 'origRecover'), of2 = grab(app, 'origFrame');
  ok(/await origRecover\(m, t\)/.test(od) && /if \(!html\) html = textToThreadHtml\(m\.text \|\| ''\)/.test(od) && /foldNotices\(doc\); const quoted = foldThread\(doc\);/.test(od) && od.indexOf('cleanEmailHtml(html)') < od.indexOf('foldThread(doc)'), 'the Original view: HTML of the ticket, else HTML read from the kept Outlook file, else the text as a thread – always cleaned first');
  ok(/if \(extrasInside\) doc\.body\.insertAdjacentHTML\('afterbegin', origHeader\(m, t\)\)/.test(od) && /ORIG_CSS/.test(od), 'on screen the frame starts with the email (the card above has From / To / date); the snapshot keeps the header block');
  ok(/closest\('details:not\(\[open\]\)'\)\) \{ imgs\[i\]\.removeAttribute\('src'\); imgs\[i\]\.setAttribute\('data-lazy', '1'\); continue; \}/.test(od) && /img\[data-lazy\]\[data-path\]/.test(of2) && /addEventListener\('toggle'/.test(of2), 'the pictures of an earlier email are loaded only when that email is opened');
  ok(/if \(!items\.length\) return collapseQuoted\(doc\) \? 1 : 0;/.test(ft) && /thFirst\(items\[0\]\.b\) \? items\.slice\(1\) : items/.test(ft) && /'Earlier in this conversation · '/.test(ft) && /span\('sc-n', it\.name \|\| 'Earlier email'\)/.test(ft) && !/innerHTML/.test(ft + fn),
    'every earlier email is one row (sender · first words · date); a forward without a comment stays open; Gmail / Apple emails keep "Show quoted text"; rows are built as text, never as HTML');
  ok(/det\.appendChild\(x\)/.test(fn) && !/\.remove\(\)/.test(fn) && /e\.closest\('details'\)/.test(fn), 'a notice is folded into a chip, never removed');
  ok(/\^inbox\\\/\.\+\\\.\(msg\|eml\)\$/.test(orr) && /\\\.msg\$\/i\.test\(m\.key\) \? parseMsg\(buf\) : parseEml\(new Uint8Array\(buf\)\)/.test(orr) && /\^CHR-\\d\{6\}\$/.test(orr) && /'\/orig_' \+ String\(m\.id\)\.replace\(\/\\W\/g, ''\) \+ '\.html'/.test(orr) && /FS\.write\(p, new Blob\(\[html \|\| ORIG_NONE\], \{ type: 'text\/html' \}\)\)\.catch/.test(orr) && /if \(html\.startsWith\(ORIG_NONE\)\) html = '';/.test(orr) && !/FS\.write\(m\.key|remove|delete/.test(orr),
    'an older email gets its formatting back from its kept Outlook file, saved beside the ticket once; the email file itself is only read');
  ok(/rcptShort\(m\.to\)/.test(grab(app, 'msgCard')) && /'Cc: ' \+ rcptShort\(m\.cc\)/.test(grab(app, 'msgCard')) && /Make the snapshot again/.test(grab(app, 'origButtons')), 'the email card shows To and Cc in short (whole list in the tooltip); a snapshot can be made again');
}
// Outlook's own files (unsent TEST emails saved by Outlook on 6 Dec 2026): no HTML property at all, only compressed RTF
{
  const R = load(app, ['CODEPAGES', 'decodeBytes', 'RTF_DICT', 'rtfDecompress', 'RTF_CHARSET', 'RTF_SKIP', 'RTF_CHARS', 'rtfCp', 'rtfToHtml', 'rtfHtmlOk']);
  const fx = JSON.parse(fs.readFileSync(path.join(root, 'tests/fixtures/outlook-rtf.json'), 'utf8'));
  const dec = (k) => R.rtfToHtml(R.rtfDecompress(new Uint8Array(Buffer.from(fx[k].rtfCompressed, 'base64'))), '65001');
  ok(dec('table') === '<html><body><p>Dear TEST team,</p><table border="1" cellpadding="4" style="border-collapse:collapse"><tr><th>Benefit</th><th>Renewal</th></tr><tr><td>Chronic medication</td><td>TEST 12,000</td></tr></table><p>End of TEST.</p></body></html>',
    'an email saved by Outlook itself: the HTML read from its RTF is exactly the HTML that was written');
  ok(dec('arabicThenTable').includes('<p>مرحباً، هذه رسالة تجربة فقط – لا توجد بيانات أعضاء.</p><table border="1"') && dec('tableThenRtl').includes('</table><p dir="rtl">مرحباً، هذه رسالة تجربة فقط – لا توجد بيانات أعضاء.</p><p>End of TEST.</p>'), 'Arabic text of an Outlook file (code page 1256 font runs, UTF-8 email) comes back letter for letter');
  ok(R.rtfHtmlOk(dec('table'), fx.table.body) && R.rtfHtmlOk(dec('arabicThenTable'), fx.arabicThenTable.body) && R.rtfHtmlOk(dec('tableThenRtl'), fx.tableThenRtl.body), 'a complete HTML is used');
  ok(/أعضاء\.Benefit<\/th>/.test(dec('rtlThenTable')) && !R.rtfHtmlOk(dec('rtlThenTable'), fx.rtlThenTable.body) && !R.rtfHtmlOk(dec('wordRtlThenTable'), fx.wordRtlThenTable.body),
    'Outlook\'s file lost table tags after a right-to-left paragraph: that HTML is not used – the email keeps the (complete) text view');
  ok(!R.rtfHtmlOk('<p>short</p>', 'x'.repeat(1000)) && R.rtfHtmlOk('<p>hello</p>', 'hello') && !R.rtfHtmlOk('', 'x') && R.rtfHtmlOk('<table><tr><td>a<td>b</table>' + 'y'.repeat(700), 'ab' + 'y'.repeat(700) + ' <https://example.com/' + 'z'.repeat(900) + '>'), 'HTML with most of the text missing is not used; cells without a closing tag and long link addresses in the text are fine');
  ok(/if \(!rtfHtmlOk\(html, n\.str\('1000'\)\)\) html = '';/.test(grab(app, 'parseMsgAt')), 'the Outlook reader checks the HTML against the email\'s own text before using it');
}
// the HTML read from the RTF is checked against Outlook's own plain text of the same email
{
  const R = load(app, ['rtfHtmlOk']);
  const en = 'Dear TEST team please confirm the chronic medication limit before Thursday and send the updated members list with the renewal terms attached for review thanks again everyone';
  const ar = 'مرحباً هذه رسالة تجربة فقط للتأكد من ظهور النص العربي بشكل صحيح داخل التذكرة بدون بيانات أعضاء حقيقية وشكراً لكم جميعاً على المتابعة المستمرة';
  ok(R.rtfHtmlOk('<p>' + en.replace('chronic medication', '<b>chro</b>nic&nbsp;medication') + '</p><p dir=rtl>' + ar + '</p>', en + '\r\n\r\n' + ar), 'the same words in the HTML and in the plain text (even split by bold, with entities): the HTML is used');
  ok(!R.rtfHtmlOk('<p>' + en + '</p><p dir=rtl>' + ar.replace(/[؀-ۿ]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0x600 + 0xC0)) + '</p>', en + '\r\n\r\n' + ar), 'Arabic read with the wrong code page (unreadable letters) is caught: the email keeps the text view');
  ok(R.rtfHtmlOk('<p>' + [...ar].map((c) => (c === ' ' ? ' ' : '&#' + c.codePointAt(0) + ';')).join('') + '</p>', ar), 'Arabic written as numbered entities in the HTML is the same text');
}
// ---- 7 Dec 2026, CHR-001983 / portal request 38861: answered here (Approved), still Pending on the portal ----
// The decision was saved on the email ticket, the portal got only a Message from the portal ticket, and that ticket was merged
// while the Message was still on its way: the email ticket stayed "already on its way to the portal" and took no decision.
{
  const P = load(app, ['PORTAL_FINAL', 'portalBusy', 'PORTAL_DEC', 'portalUnposted', 'portalTwin', 'portalFollowMerge', 'LETTER_RX', 'isDecisionLetter']);
  // the same order of events as the real case (test numbers)
  const mk = () => {
    const A = { no: 'CHR-900984', source: 'portal', member: '99999999', status: 'Open', created: '2026-12-06T18:11:00Z', portal: { requestId: '90001', statusCode: 3, statusName: 'Pending' }, portalSync: { jobId: 'pd_test1', state: 'retrying', decision: 'Message' } };
    const B = { no: 'CHR-900983', source: 'email', member: '99999999', status: 'Resolved', decision: 'Approved', created: '2026-12-06T18:09:00Z' };
    // the merge, as applyEv does it: the request and the state of that moment go to the ticket it is merged into
    A.mergedInto = B.no; A.status = 'Closed'; B.portal = { ...A.portal }; B.portalLinked = true; B.portalSync = { ...A.portalSync };
    return { A, B, T: new Map([[A.no, A], [B.no, B]]) };
  };
  const sent = { jobId: 'pd_test1', status: 'sent', statusCode: 3, statusName: 'Pending' };
  const end = (A, d, st) => { A.portalSync = { ...A.portalSync, state: st, at: 'x' }; if (d.status === 'sent' && d.statusName) A.portal = { ...A.portal, statusCode: d.statusCode, statusName: d.statusName }; };
  {
    const { A, B, T } = mk();
    ok(P.portalBusy(B), 'after the merge the email ticket shows the reply on its way (as before)');
    end(A, sent, 'sent');   // the portal confirms – the event is written on the MERGED ticket
    ok(P.portalBusy(B), 'the real fault: the confirmation on the merged ticket did not reach the ticket it was merged into');
    P.portalFollowMerge(T, A, sent);
    ok(!P.portalBusy(B) && B.portalSync.state === 'sent', 'now it does: the ticket is no longer "already on its way to the portal"');
    ok(P.portalUnposted(B), 'and it is flagged: decision Approved here, the request still Pending on the portal');
  }
  {
    const { A, B, T } = mk(); const ok5 = { jobId: 'pd_test1', status: 'sent', statusCode: 5, statusName: 'Approved' };
    end(A, ok5, 'sent'); P.portalFollowMerge(T, A, ok5);
    ok(B.portal.statusCode === 5 && B.portal.statusName === 'Approved' && !P.portalUnposted(B), 'a decision confirmed on the merged ticket: the portal status reaches the ticket it went into – nothing to flag');
  }
  {
    const { A, B, T } = mk(); const dead = { jobId: 'pd_test1', status: 'dead', error: 'not confirmed' };
    end(A, dead, 'dead'); P.portalFollowMerge(T, A, dead);
    ok(B.portalSync.state === 'dead' && !P.portalBusy(B), 'a failure on the merged ticket reaches it too (Sync failed, not "on its way")');
  }
  {
    const { A, B, T } = mk(); B.portalSync = { jobId: 'pd_other', state: 'queued', decision: 'Approved' };
    end(A, sent, 'sent'); P.portalFollowMerge(T, A, sent);
    ok(B.portalSync.jobId === 'pd_other' && B.portalSync.state === 'queued', 'a newer reply of the ticket itself is never overwritten by an older one of the merged ticket');
  }
  {
    const { A, B, T } = mk(); const C = { no: 'CHR-900980', status: 'Resolved', decision: 'Approved', portal: { ...A.portal }, portalSync: { ...A.portalSync } }; B.mergedInto = C.no; T.set(C.no, C);
    end(A, sent, 'sent'); P.portalFollowMerge(T, A, sent);
    ok(C.portalSync.state === 'sent' && B.portalSync.state === 'sent', 'merged twice: every ticket in the chain is told');
    const loop = { no: 'L1', mergedInto: 'L1', portalSync: { jobId: 'j', state: 'sent' }, portal: { requestId: '1' } }; P.portalFollowMerge(new Map([['L1', loop]]), loop, { jobId: 'j', status: 'sent' });
    ok(true, 'a ticket merged into itself does not hang');
  }
  ok(/portalFollowMerge\(S\.tickets, t, d\)/.test(grab(app, 'applyEv')), 'the portal answer follows the merge when the events are applied');
  // what is flagged, and what is not
  const U = (o = {}) => ({ no: 'CHR-900001', status: 'Resolved', decision: 'Approved', portal: { requestId: '90002', statusCode: 3, statusName: 'Pending' }, portalSync: { jobId: 'j1', state: 'sent', decision: 'Message' }, ...o });
  ok(P.portalUnposted(U()), 'answered + Approved here, Pending on the portal, only a Message confirmed: flagged');
  ok(P.portalUnposted(U({ status: 'Closed', decision: 'Rejected', portalSync: null })), 'closed + Rejected here, never sent to the portal: flagged');
  ok(P.portalUnposted(U({ decision: 'Partially approved', portal: { requestId: '9', statusCode: 6, statusName: 'Partially Approved Pending' } })), 'Partially approved here, still waiting on the portal: flagged');
  for (const st of ['queued', 'sending', 'retrying']) ok(!P.portalUnposted(U({ portalSync: { jobId: 'j2', state: st, decision: 'Approved' } })), 'a decision on its way (' + st + ') is not flagged');
  for (const st of ['conflict', 'error', 'dead']) ok(!P.portalUnposted(U({ portalSync: { jobId: 'j2', state: st, decision: 'Approved' } })), 'a failed decision (' + st + ') stays under Sync failed, not here');
  for (const c of [4, 5, 7, 8]) ok(!P.portalUnposted(U({ portal: { requestId: '9', statusCode: c, statusName: 'x' } })), 'decided on the portal (status ' + c + '): not flagged');
  ok(!P.portalUnposted(U({ status: 'Open' })) && !P.portalUnposted(U({ status: 'Pending' })), 'a ticket still being worked on is not flagged');
  ok(!P.portalUnposted(U({ decision: 'Pending' })) && !P.portalUnposted(U({ decision: '' })), 'no final decision: not flagged');
  ok(!P.portalUnposted(U({ mergedInto: 'CHR-900002' })) && !P.portalUnposted(U({ mcc: { requestNo: 'MCC-2026-00001' } })) && !P.portalUnposted(U({ portal: null })) && !P.portalUnposted(null), 'merged tickets, Call Center requests and tickets without a portal request are not flagged');
  ok(!P.portalUnposted(U({ portalAck: { decision: 'Approved', statusCode: 3, note: 'checked' } })), 'a supervisor left it as it is (with a note): not flagged again');
  ok(P.portalUnposted(U({ decision: 'Rejected', portalAck: { decision: 'Approved', statusCode: 3 } })) && P.portalUnposted(U({ portal: { requestId: '9', statusCode: 6, statusName: 'x' }, portalAck: { decision: 'Approved', statusCode: 3 } })), '…but a later change of the decision or of the portal status is flagged again');
  ok(!P.portalUnposted(U({ portalSync: { jobId: 'j3', state: 'resolved', decision: 'Approved' } })) && P.portalUnposted(U({ portalSync: { jobId: 'j3', state: 'resolved', decision: 'Message' } })), 'a failed decision somebody checked and cleared is not flagged; a cleared message does not hide it');
  // the same member's open portal request in another ticket (warned before a decision is saved on the email ticket)
  const mail = { no: 'CHR-900010', member: '99999999', created: '2026-12-06T18:09:00Z' };
  const pt = (no, o = {}) => ({ no, member: '99999999', created: '2026-12-06T18:11:00Z', portal: { requestId: 'r' + no, statusCode: 3, statusName: 'Pending' }, ...o });
  ok(P.portalTwin(mail, [mail, pt('CHR-900011')]).no === 'CHR-900011', 'the same member has a Pending portal request in another ticket: found');
  ok(P.portalTwin(mail, [mail, pt('CHR-900011'), pt('CHR-900012', { created: '2026-12-07T08:00:00Z' })]).no === 'CHR-900012', 'two of them: the newest');
  ok(P.portalTwin(mail, [mail, pt('CHR-900011', { member: '88888888' }), pt('CHR-900012', { mergedInto: 'CHR-900001' }), pt('CHR-900013', { portal: { requestId: '5', statusCode: 5 } }), pt('CHR-900014', { mcc: {} }), { no: 'CHR-900015', member: '99999999' }]) === null, 'another member, a merged ticket, a decided request, a Call Center request, an email ticket: none of them');
  ok(P.portalTwin({ ...mail, member: '' }, [pt('CHR-900011', { member: '' })]) === null && P.portalTwin({ ...mail, portal: { requestId: '7' } }, [pt('CHR-900011')]) === null, 'no card number, or the ticket already has its own portal request: no warning');
  // the decision letter
  ok(P.isDecisionLetter(String(letter)) && P.isDecisionLetter('Greetings, … please note that after the medical review the decision is as follows: 1- Approved medications TESTMED A'), 'the validation letter (Arabic and English) is recognised as a decision');
  ok(!P.isDecisionLetter('… after the medical review the decision is as follows: 1- Missing requirements Kindly send …') && !P.isDecisionLetter('… تم اتخاذ القرار التالي: أولاً: المتطلبات الناقصة …بعد المراجعة الطبية تم اتخاذ القرار التالي') && !P.isDecisionLetter('Kindly send the lab results') && !P.isDecisionLetter(''), 'a letter that asks for documents, or an ordinary message, is not: it goes as a message as before');
  const de = grab(app, 'decisionEmail');
  ok(P.LETTER_RX.source.split('|').every((x) => de.includes(x)) && de.includes('Missing requirements') && de.includes('المتطلبات الناقصة'), 'the words checked are the ones the letter is written with');
  // where it is asked / shown
  const pa = grab(app, 'portalLetterAsk');
  ok((app.match(/portalLetterAsk\(t, /g) || []).length === 4 && /!B\.inline\.length && portalLetterAsk\(t, htmlToPlain\(body\)/.test(app) && /chPortal && !B\.inline\.length && portalLetterAsk\(t, mPlain/.test(app), 'the reply box asks before a decision letter goes to the portal as a message (portal ticket, and email + portal ticket)');
  ok(/portalBusy\(t\)/.test(grab(app, 'portalMsgNeed')) && /PORTAL_FINAL\.includes/.test(grab(app, 'portalMsgNeed')) && /const need = portalMsgNeed\(t, text\); if \(!need\) return false;/.test(pa) && /confirm\(/.test(pa) && /portalDecisionDialog\(t, d, '', \{ text,/.test(pa), 'it is only asked when a decision can go, and the Decision dialog gets the letter as its text');
  const pd = grab(app, 'portalDecisionDialog');
  ok(/if \(opts\.text\) \{ msg\.value = opts\.text; edited = true; \}/.test(pd) && /const files = opts\.files \? opts\.files\.slice\(\) : fromBox\.slice\(\)/.test(pd) && /opts\.mail \|\| mailTarget\(t\)/.test(pd) && /opts\.html && own === String\(opts\.text \|\| ''\)\.trim\(\) \? opts\.html/.test(pd), 'the Decision dialog takes the letter, its files, its recipients and its formatted email from the reply box');
  const dd = grab(app, 'decisionDialog');
  ok(/const twin = portalTwin\(t, DB\.tickets\.values\(\)\)/.test(dd) && /emit\('merge', twin\.no, \{ into: t\.no \}\)/.test(dd) && /Save here only/.test(dd) && /portalDecisionDialog\(g, d, preset, \{ cardOk: true/.test(dd), 'a decision on an email ticket warns about the member\'s open portal request and offers to merge and decide once');
  ok(/portalUnposted\(g\) && confirm\(/.test(grab(app, 'mergeDialog')), 'after a merge, a decision that is not on the portal is asked about at once');
  const pp = grab(app, 'portalPanel');
  ok(/const unposted = portalUnposted\(t\)/.test(pp) && /unposted \? portalUnpostedBox\(t\) :/.test(pp), 'the portal panel of the ticket says it');
  const ub = grab(app, 'portalUnpostedBox');
  ok(/portalPostSaved\(t\)/.test(ub) && /canClose\(\) \?/.test(ub) && /portalAckUnposted/.test(ub), 'one button posts the saved decision; only a supervisor can leave it as it is');
  const ack = grab(app, 'portalAckUnposted');
  ok(/note\.length < 3/.test(ack) && /_portalAck: \{/.test(ack) && /emit\('note'/.test(ack), '"Leave as it is" needs a note and is kept in the ticket history');
  ok(!/queuePortal|portalCall|emit\(/.test(grab(app, 'portalPostSaved')) && /portalDecisionDialog\(t, t\.decision/.test(grab(app, 'portalPostSaved')), 'posting opens the decision for the agent to check – nothing is sent by itself');
  ok(/portalundone: \{ label: 'Portal – decision not on the portal'[^\n]*f: t => portalUnposted\(t\) \}/.test(app) && /some\('portalundone', 'Decision not on portal'/.test(app), 'a list and a sidebar counter show every such ticket');
  ok(/const undone = viewTickets\('portalundone'\)/.test(app) && /!attMiss\.length && !undone\.length && !waDown && !held\.length\)/.test(app) && /view=portalundone&expect=' \+ undone\.length/.test(app), 'the banner on every page counts them (same rule as the list)');
}
{
  // ---- 7 Dec 2026: the WhatsApp link signed in ("linked") and never got ready – 5 of 8 starts that day, silent for hours ----
  const W = await import(new URL('../tools/portal-bridge/wa-start.mjs', import.meta.url));
  const wb = fs.readFileSync(path.join(root, 'tools/portal-bridge/wa-bridge.mjs'), 'utf8'), inst = fs.readFileSync(path.join(root, 'tools/portal-bridge/Install-WaBridgeTask.ps1'), 'utf8');
  // a stand-in for the library's client: its listener set-up checks hooks (page call WITH the hook's name), then hooks the lists (page call WITHOUT an argument)
  class FakePage { evaluate(fn, ...rest) { return Promise.resolve(rest.length ? 'check' : 'last'); } }
  const mk = (plan) => ({ pupPage: new FakePage(), n: 0, async attachEventListeners() {
    const what = plan[this.n++] || 'ok'; await this.pupPage.evaluate(() => 1, 'onHook');
    if (what === 'fail') throw new Error('Execution context was destroyed 201000000000');
    if (what === 'exists') throw new Error("Failed to add page binding with name onX: window['onX'] already exists!");
    await this.pupPage.evaluate(() => 1); if (what === 'failLast') throw new Error('stopped in the last step'); return 'attached'; } });
  const run = async (plan) => { const logs = []; const c = W.retryAttach(mk(plan), { log: (m) => logs.push(m), sleep: async (ms) => { logs.push('pause ' + ms); } }); let res; try { res = await c.attachEventListeners(); } catch (e) { res = 'THREW ' + e.message; } return { c, logs, res }; };
  let r = await run(['ok']);
  ok(r.res === 'attached' && r.c.n === 1 && r.logs.length === 0, 'WhatsApp start: a listener set-up that works runs once and logs nothing');
  r = await run(['fail', 'fail', 'ok']);
  ok(r.res === 'attached' && r.c.n === 3, 'WhatsApp start: a listener set-up that stops with an error is run again until it works (it did on the 3rd try)');
  ok(r.logs.filter((x) => /^listener set-up stopped \(try \d\): /.test(x)).length === 2 && r.logs.includes('pause 2000') && r.logs.includes('pause 5000') && r.logs.includes('listener set-up finished on try 3'), 'WhatsApp start: each failed try is in the log with its error, with a growing pause before the next');
  ok(r.logs.every((x) => !/\d{6,}/.test(x)) && r.logs.some((x) => /destroyed #/.test(x)), 'WhatsApp start: no long number reaches the log');
  ok(!Object.prototype.hasOwnProperty.call(r.c.pupPage, 'evaluate') && await r.c.pupPage.evaluate(() => 1) === 'last', 'WhatsApp start: the page object is left as it was');
  r = await run(['fail', 'fail', 'fail', 'fail', 'fail', 'ok']);
  ok(/^THREW Execution context/.test(r.res) && r.c.n === 5 && /try 5, not tried again/.test(r.logs[r.logs.length - 1]), 'WhatsApp start: after 5 tries the error goes on (the watchdog then restarts the link)');
  r = await run(['failLast', 'ok']);
  ok(r.res === 'THREW stopped in the last step' && r.c.n === 1 && /not tried again/.test(r.logs[0]), 'WhatsApp start: once the last step (hooking WhatsApp Web’s lists) has started it is never run twice – no reply can arrive twice');
  r = await run(['exists', 'ok']);
  ok(/^THREW Failed to add page binding/.test(r.res) && r.c.n === 1, 'WhatsApp start: a hook the browser says "already exists" is not tried again');
  // the watchdog, with timers the test fires itself
  const mkW = (o = {}) => { const timers = [], h = {}, stuck = []; const client = { on: (k, f) => { (h[k] = h[k] || []).push(f); } };
    const w = W.watchStart(client, { onStuck: (why) => stuck.push(why), setTimer: (f, ms) => { const t = { f, ms, on: true }; timers.push(t); return t; }, clearTimer: (t) => { t.on = false; }, ...o });
    return { w, stuck, timers, emit: (k) => (h[k] || []).forEach((f) => f()), fire: () => timers.filter((t) => t.on).forEach((t) => { t.on = false; t.f(); }), live: () => timers.filter((t) => t.on) }; };
  let w = mkW(); ok(w.live().length === 1 && w.live()[0].ms === W.START.firstMs, 'WhatsApp start: the watchdog starts with the start');
  w.fire(); ok(w.stuck.join() === 'no QR and no sign-in', 'WhatsApp start: no QR and no sign-in in time is reported');
  w = mkW(); w.emit('authenticated'); ok(w.live().length === 1 && w.live()[0].ms === W.START.readyMs, 'WhatsApp start: signing in starts the wait for "ready"');
  w.fire(); w.fire(); w.emit('authenticated'); w.fire(); ok(w.stuck.join() === 'signed in, but not ready', 'WhatsApp start: signed in but never ready is reported – once');
  w = mkW(); w.emit('authenticated'); w.emit('ready'); w.fire(); ok(w.stuck.length === 0 && w.live().length === 0, 'WhatsApp start: a start that gets ready is left alone');
  w = mkW(); w.emit('qr'); ok(w.live().length === 0, 'WhatsApp start: a QR on the screen waits for a person without a limit');
  w.emit('qr'); w.emit('authenticated'); w.fire(); ok(w.stuck.join() === 'signed in, but not ready', 'WhatsApp start: after the QR was scanned the wait for "ready" counts again');
  // failed starts in a row → a longer pause
  ok([0, 1, 2, 3, 4, 9, -1, 'x'].map(W.backoffSeconds).join() === '0,0,120,300,900,900,0,0', 'WhatsApp start: the pause before the next start grows with failed starts in a row (0, 0, 2, 5, 15 min)');
  const tmp = path.join(fs.mkdtempSync(path.join((await import('node:os')).tmpdir(), 'wa-start-')), 'wa-start.json');
  ok(W.readStuck(tmp) === 0 && W.writeStuck(tmp, 3) && W.readStuck(tmp) === 3 && W.readStuck(tmp, Date.now() + W.START.staleMs + 1000) === 0 && W.writeStuck(tmp, 0) && W.readStuck(tmp) === 0, 'WhatsApp start: the count of failed starts is kept between starts, forgotten after 6 hours, and cleared');
  fs.writeFileSync(tmp, 'not json'); ok(W.readStuck(tmp) === 0, 'WhatsApp start: a damaged count file counts as none');
  fs.rmSync(path.dirname(tmp), { recursive: true, force: true });
  // wired into the link
  ok(/import \{ retryAttach, watchStart, readStuck, writeStuck, backoffSeconds, votesToSend \} from '\.\/wa-start\.mjs';/.test(wb) && /retryAttach\(client, \{ log, sleep \}\);/.test(wb), 'WhatsApp start: the link uses the retry');
  ok(wb.indexOf('watchStart(client, { onStuck: stuckStart });') > wb.indexOf('await sleep(pauseS * 1000)') && wb.indexOf('watchStart(client, { onStuck: stuckStart });') < wb.indexOf('client.initialize()'), 'WhatsApp start: the watchdog starts after the pause and before WhatsApp Web is opened');
  const ss = wb.slice(wb.indexOf('async function stuckStart'), wb.indexOf('retryAttach(client'));
  ok(/if \(restarting\) return; restarting = true;/.test(ss) && /writeStuck\(STUCK_FILE, n\)/.test(ss) && /S\.state = 'error'; S\.detail = `WhatsApp Web did not finish starting/.test(ss) && /await report\(\);/.test(ss) && /process\.exit\(7\);/.test(ss), 'WhatsApp start: a start that does not finish is counted, shown in Sarwa Chronic and started afresh');
  ok(/log\('ready as the team number ending '[^\n]*writeStuck\(STUCK_FILE, 0\);/.test(wb) && /next try at \$\{cairo\(Date\.now\(\) \+ pauseS \* 1000\)\}/.test(wb), 'WhatsApp start: "ready" clears the count; a pause says when the next try is');
  ok(/'wa-bridge\.mjs', 'wa-start\.mjs', 'wa-keep\.mjs', 'Start-WaBridge\.ps1'/.test(inst), 'WhatsApp start: the installer copies the new file');
  const ws = fs.readFileSync(path.join(root, 'tools/portal-bridge/wa-start.mjs'), 'utf8');
  ok(!/sendMessage|getChats|wa_next|wa_result|fetch\(/.test(ws), 'WhatsApp start: the start guard sends and reads nothing');
}

{
  // ---- 7 Dec 2026: the WhatsApp dialog said "not linked yet / Starting… / Already on its way" while the link was down for hours;
  //      PSP-000181 went to the group twice (by hand, then from the queue); answers given while the link was down were lost ----
  const srv = fs.readFileSync(path.join(root, 'supabase/functions/portal/index.ts'), 'utf8'), wb = fs.readFileSync(path.join(root, 'tools/portal-bridge/wa-bridge.mjs'), 'utf8');
  const st = (x) => x.replace(/: (?:any|number|string)(?=[,)])/g, '');
  const V = new Function(['WA_SILENT_MS', 'waLinkView', 'waDownSince', 'waDownWhy', 'waVoteKnown', 'waPollOpen', 'waAlertDue'].map((n) => st(grab(srv, n))).join('\n') + '\nreturn { WA_ALERT_MS, WA_LATE_MS, waLinkView, waDownSince, waDownWhy, waVoteKnown, waPollOpen, waAlertDue };')();
  const now = Date.parse('2026-12-07T18:30:00Z'), iso = (min) => new Date(now - min * 60000).toISOString();
  let v = V.waLinkView({ state: 'ready', at: iso(1) }, now);
  ok(v.state === 'ready' && v.ready && v.since === null && v.downMin === 0, 'WhatsApp link: reporting "ready" within 3 minutes is connected');
  v = V.waLinkView({ state: 'ready', at: iso(68) }, now);
  ok(v.state === 'offline' && !v.ready && v.since === iso(68) && v.downMin === 68, 'WhatsApp link: a PC that stopped reporting is not connected since its last report (asleep 18:24–19:32)');
  v = V.waLinkView({ state: 'starting', detail: 'linked – loading chats', at: iso(0.2), downSince: iso(30) }, now);
  ok(v.state === 'starting' && !v.ready && v.since === iso(30) && v.downMin === 30, 'WhatsApp link: "starting" is not connected – since the first report that was not ready');
  ok(V.waLinkView({}, now).state === 'never' && V.waLinkView({}, now).since === null && V.waLinkView({ state: 'error', at: iso(2) }, now).since === iso(2), 'WhatsApp link: never linked is not an outage; a problem without a start time counts from its report');
  ok(V.waDownSince({ state: 'ready', at: iso(1) }, 'starting', now) === new Date(now).toISOString() && V.waDownSince({ state: 'ready', at: iso(120) }, 'starting', now) === iso(120) && V.waDownSince({ state: 'starting', at: iso(1), downSince: iso(40) }, 'error', now) === iso(40) && V.waDownSince({ state: 'starting', downSince: iso(40) }, 'ready', now) === null,
    'WhatsApp link: "not connected since" starts when it leaves ready (or at the last report before the PC went silent), stays through the outage and ends with ready');
  ok(V.waDownWhy({ state: 'offline' }, {}) === 'the Chronic PC is not reporting – off, asleep or no network' && V.waDownWhy({ state: 'starting' }, { detail: 'linked – loading chats' }) === 'starting – linked – loading chats' && V.waDownWhy({ state: 'never' }, {}) === 'not linked yet' && V.waDownWhy({ state: 'ready' }, {}) === '' && /QR/.test(V.waDownWhy({ state: 'qr' }, {})), 'WhatsApp link: the reason is said in plain words');
  // nothing is queued silently while the link is down
  const ws = srv.slice(srv.indexOf("case 'wa_send'"), srv.indexOf("case 'wa_track'"));
  ok(/if \(!lv\.ready && body\.queue !== true\) return \{ error: 'The team WhatsApp is not connected \('/.test(ws) && /nothing was queued/.test(ws) && /status: 409, down: true \}/.test(ws) && ws.indexOf('nothing was queued') < ws.indexOf("waPut({ kind: 'test'") && ws.indexOf('nothing was queued') < ws.indexOf("waPut({ kind: 'psp', purpose: 'approval'"),
    'server: while the team WhatsApp is not connected nothing is queued unless the person chose "Queue it" (test and approval messages)');
  ok(/if \(prev && prev\.length && prev\[0\]\.status !== 'sent'\) return \{ error: waitingMsg\(prev\[0\]\), status: 409 \}/.test(ws) && /'Already waiting to be sent' \+ \(x && x\.created_at \? ' \(queued '/.test(ws) && !/Already on its way/.test(srv) && ws.indexOf("prev[0].status !== 'sent'") < ws.indexOf('body.again !== true) return'),
    'server: an approval already waiting is never queued a second time – not even with "Send again" – and the message says who queued it and when');
  const wst = srv.slice(srv.indexOf("case 'wa_status'"), srv.indexOf("case 'wa_send'"));
  ok(/const lv = waLinkView\(link, Date\.now\(\)\)/.test(wst) && /link: \{ state: lv\.state, since: lv\.since, downMin: lv\.downMin, why: waDownWhy\(lv, link(, await getState\('pc_health'\))?\)/.test(wst) && /eq\('issue_id', \+body\.issue_id\)/.test(wst) && /recent: q \|\| \[\], mine,/.test(wst), 'server: the status says since when and why the link is not connected, and lists the messages of one approval');
  const wsa = srv.slice(srv.indexOf("case 'wa_state'"), srv.indexOf("case 'wa_next'"));
  ok(/const keepNo = st === 'starting' \|\| st === 'error'/.test(wsa) && /phone: str\(body\.phone, 20\) \|\| \(keepNo \? prev\.phone \|\| '' : ''\)/.test(wsa) && /downSince,/.test(wsa) && /downMin: Math\.max\(0, Math\.round\(/.test(wsa), 'server: a start does not forget the team number; each outage is logged with its length');
  // answers read again after a restart
  ok(V.waVoteKnown('poll', { provider_status_at: iso(10) }, iso(10)) && V.waVoteKnown('poll', { provider_status_at: iso(5) }, iso(10)) && !V.waVoteKnown('poll', { provider_status_at: iso(20) }, iso(10)) && !V.waVoteKnown('poll', {}, iso(10)) && !V.waVoteKnown('poll', null, iso(10)) && V.waVoteKnown('member_rating', { feedback_at: iso(1), provider_status_at: null }, iso(2)) && !V.waVoteKnown('member_rating', { provider_status_at: iso(1) }, iso(2)),
    'WhatsApp catch-up: an answer already in the register (the same vote, or a newer answer – also one a person set) is not applied again');
  ok(V.waPollOpen({ purpose: 'poll' }, { status: 'issued', delivered_at: null }) && !V.waPollOpen({ purpose: 'poll' }, { status: 'issued', delivered_at: iso(1) }) && !V.waPollOpen({ purpose: 'poll' }, { status: 'cancelled' }) && !V.waPollOpen({ purpose: 'poll' }, undefined) && V.waPollOpen({ purpose: 'member_rating' }, { status: 'issued', delivered_at: iso(1), feedback_at: null }) && !V.waPollOpen({ purpose: 'member_rating' }, { status: 'issued', feedback_at: iso(1) }),
    'WhatsApp catch-up: only polls still open are read again (not delivered yet / not rated yet, approval not cancelled)');
  const wv = srv.slice(srv.indexOf("case 'wa_vote'"), srv.indexOf("case 'wa_inbound'")), wp = srv.slice(srv.indexOf("case 'wa_polls'"), srv.indexOf("case 'wa_vote'"));
  ok(srv.indexOf("case 'wa_polls'") > srv.indexOf("if (!isTok) return { error: 'Bridge token required'") && /in\('purpose', \['poll', 'followup', 'member_rating', 'dlv_rating'\]\)/.test(wp) && /WA_CATCHUP_DAYS \* DAY/.test(wp) && /r\.purpose === 'dlv_rating' \? unrated\.has\(dlvCaseOfRef\(r\.ref\)\) : waPollOpen\(r, byId\.get\(r\.issue_id\)\)/.test(wp) && /slice\(0, 60\)/.test(wp), 'server: only the Chronic PC can ask which polls to read again (ours, last 7 days, still open, at most 60)');
  ok(/const late = body\.catchup === true;/.test(wv) && /if \(late && waVoteKnown\(r\.purpose,/.test(wv) && wv.indexOf('waVoteKnown(') < wv.indexOf("if (r.purpose === 'member_rating')") && /late && hoursLate \* 3600000 > WA_LATE_MS \? 'not messaged – the answer was read '/.test(wv) && /action: 'wa_catchup'/.test(wv) && V.WA_LATE_MS === 3 * 3600000,
    'server: a late answer updates the register and is logged; the member is not messaged about an answer read more than 3 hours late');
  ok(/quiet = ''\) \{/.test(grab(srv, 'waApplyStatus')) && /if \(quiet\) member = quiet;/.test(grab(srv, 'waApplyStatus')) && /else if \(p && p\.status !== 'removed'\) member = await waMember\(/.test(grab(srv, 'waApplyStatus')), 'server: a live answer still messages the member as before');
  const { votesToSend } = await import(new URL('../tools/portal-bridge/wa-start.mjs', import.meta.url));
  const vs = votesToSend([{ voter: 'b', selectedOptions: [{ name: 'تم التوصيل' }], interractedAtTs: 3000 }, { voter: 'a', selectedOptions: [{ name: ' تم التواصل ' }], interractedAtTs: 1000 }, { voter: 'c', selectedOptions: [], interractedAtTs: 2000 }, { voter: 'd', selectedOptions: [{ name: 'x' }] }, null]);
  ok(vs.length === 2 && vs[0].option === 'تم التواصل' && vs[0].voter === 'a' && vs[0].at === new Date(1000).toISOString() && vs[1].option === 'تم التوصيل' && votesToSend(null).length === 0 && votesToSend(Array.from({ length: 9 }, (_, k) => ({ voter: 'v', selectedOptions: [{ name: 'o' + k }], interractedAtTs: 1000 + k }))).map((x) => x.option).join() === 'o4,o5,o6,o7,o8',
    'WhatsApp catch-up: the votes of a poll go oldest first, each with its option and time; a vote taken back is left out; at most the last 5');
  ok(/await refreshGroups\(\); await report\(\); catchUpPolls\(\);/.test(wb) && /const r = await call\('wa_polls'\)/.test(wb) && /votes = await client\.getPollVotes\(id\)/.test(wb) && /at: v\.at, catchup: true \}\)/.test(wb) && !/sendMessage/.test(wb.slice(wb.indexOf('async function catchUpPolls'), wb.indexOf('async function catchUpPolls') + 1400)), 'the PC reads the answers again after every start – reading only, marked "catchup"');
  // one email per outage
  const cfgOn = { on: true, fromHour: 9, toHour: 21 }, down = { state: 'starting', ready: false, since: iso(6), downMin: 6 };
  ok(V.waAlertDue(down, cfgOn, {}, 12) && !V.waAlertDue(down, cfgOn, { since: iso(6) }, 12) && V.waAlertDue(down, cfgOn, { since: iso(600) }, 12) && !V.waAlertDue({ ...down, downMin: 4 }, cfgOn, {}, 12) && !V.waAlertDue(down, cfgOn, {}, 21) && !V.waAlertDue(down, cfgOn, {}, 8) && !V.waAlertDue(down, { ...cfgOn, on: false }, {}, 12) && !V.waAlertDue({ state: 'ready', ready: true, since: null, downMin: 0 }, cfgOn, {}, 12) && !V.waAlertDue({ state: 'never', ready: false, since: null, downMin: 0 }, cfgOn, {}, 12) && V.WA_ALERT_MS === 5 * 60000,
    'WhatsApp alert: one per outage – after 5 minutes, only while sending is on and inside the sending hours');
  const w4 = srv.slice(srv.indexOf('// 4c) the team WhatsApp not connected'), srv.indexOf('// 6) one request = one ticket'));
  ok(/if \(waAlertDue\(wv, wcfg, await getState\('wa_alert'\), hr\)\)/.test(w4) && w4.indexOf("setState('wa_alert'") < w4.indexOf('internalMail(') && /action: 'wa_alert', ok: false/.test(w4) && /One email per outage/.test(w4) && /\} catch \(e\) \{/.test(w4), 'server: the alert goes to the admins by email, is logged, and a failure of it never stops the watch');
  const wh = grab(srv, 'waHealthLine');
  ok(/eq\('action', 'wa_state'\)/.test(wh) && /eq\('action', 'wa_catchup'\)/.test(wh) && /eq\('action', 'wa_alert'\)/.test(wh) && /not connected \$\{outs\.length \+ \(lv\.ready \? 0 : 1\)\} time\(s\), \$\{downMin\} min in total/.test(wh) && /read again after a restart/.test(wh) && /outage alert\(s\)/.test(wh), 'daily health report: how often and how long the link was not connected, answers read again, alerts');
  // the app
  const A = load(app, ['pad', 'fmtDate', 'WA_STATE', 'waLinkInfo', 'waDownNote']);
  let li = A.waLinkInfo({ state: 'ready', phone: '0100000000' });
  ok(li.ready && li.label === '● Connected' && li.cls === 'p-ok' && li.text === '', 'WhatsApp dialog: connected is shown as connected');
  li = A.waLinkInfo({ state: 'starting', since: iso(30), why: 'starting – linked – loading chats', downMin: 30 });
  ok(!li.ready && !li.never && li.label === '● Not connected' && li.cls === 'p-over' && li.text === 'The team WhatsApp is not connected since ' + A.fmtDate(iso(30)) + ' (starting – linked – loading chats)', 'WhatsApp dialog: "Starting…" for hours is shown as not connected – since when and why');
  ok(A.waLinkInfo({ state: 'offline' }).text === 'The team WhatsApp is not connected (Offline (the Chronic PC is not reporting))' && A.waLinkInfo({ state: 'starting' }).text === 'The team WhatsApp is not connected (Starting)' && A.waLinkInfo({ state: 'never' }).never && A.waLinkInfo({ state: 'never' }).text === 'The team number is not linked yet' && A.waLinkInfo(null).never, 'WhatsApp dialog: it also reads an older server answer; "not linked yet" only when the number was never linked');
  const S0 = { link: { state: 'starting', since: iso(30), why: 'starting', downMin: 30 }, config: { on: true }, recent: [{ status: 'queued' }, { status: 'sent' }, { status: 'sending' }] };
  ok(/^The team WhatsApp is not connected since .* \(starting\) – approvals do not reach the providers and their answers are not read; 2 message\(s\) waiting$/.test(A.waDownNote(S0)) && A.waDownNote({ ...S0, link: { ...S0.link, downMin: 4 } }) === '' && A.waDownNote({ ...S0, config: { on: false } }) === '' && A.waDownNote({ ...S0, link: { state: 'ready' } }) === '' && A.waDownNote({ ...S0, link: { state: 'never' } }) === '' && A.waDownNote({ link: { state: 'offline' }, config: { on: true } }) === '' && A.waDownNote(null) === '',
    'WhatsApp banner: shown when sending is on and the link has been down 5+ minutes – with what waits; not when off, never linked, or under 5 minutes');
  const pd = grab(app, 'pspWaDialog');
  ok(/portalCall\(\{ action: 'wa_status', issue_id: i\.id \}\)\.then\(S => \{/.test(pd) && /mine = S\.mine \|\| \[\];/.test(pd) && /fromNo\.textContent = L\.phone \|\| \(info\.never \? 'not linked yet' : '\(shown when connected\)'\)/.test(pd), 'WhatsApp dialog: it reads the link and this approval’s own messages; "not linked yet" no longer shows for a number that is linked');
  ok(/if \(!info\.ready && !confirm\(info\.text \+ '\.\\n\\nQueue this message\?/.test(pd) && /member: mem\.checked, queue: !info\.ready \}\)/.test(pd) && /!info\.ready \? '🕓 Queue it – goes out when the link is back'/.test(pd) && /const downBox = info\.ready \? null :/.test(pd) && /Not both\./.test(pd), 'WhatsApp dialog: while not connected the green Send is gone – queueing is a separate, confirmed choice, with a plain warning');
  ok(/const waiting = mine\.filter\(x => x\.status === 'queued' \|\| x\.status === 'sending'\)/.test(pd) && /already waiting to be sent/.test(pd) && /if \(waiting\.length\) \{ btn\.disabled = true;/.test(pd) && /const n = await waCancelWaiting\(mine\);/.test(pd) && /downBox, waitBox, linkBox, state\]/.test(pd), 'WhatsApp dialog: a message already waiting is shown with who and when, blocks a second one, and can be cancelled there');
  ok(/const q = mine\.filter\(x => x\.status === 'queued' && x\.purpose === 'approval'\); if \(q\.length && confirm\(/.test(pd) && /await waCancelWaiting\(mine, 'approval'\)/.test(pd) && pd.indexOf('so the group does not get it twice?') < pd.indexOf("wa_sent_by: pspWho() + ' (sent by hand)'"), 'WhatsApp dialog: "I sent it by hand" offers to cancel the waiting copy of the approval text only – the poll and the member message still go');
  const cw = grab(app, 'waCancelWaiting');
  ok(/filter\(x => x\.status === 'queued' && \(!purpose \|\| x\.purpose === purpose\)\)/.test(cw) && /action: 'wa_cancel', id: x\.id/.test(cw) && /case 'wa_cancel'/.test(srv) && /eq\('status', 'queued'\)/.test(srv.slice(srv.indexOf("case 'wa_cancel'"), srv.indexOf("case 'wa_cancel'") + 500)), 'cancelling touches only messages that have not started to go out (the server checks again)');
  const ow = grab(app, 'outboxWatch');
  ok(/let waDown = ''; try \{ const ws = await waStatus\(\); waDown = waDownNote\(ws\); pcPowerChip\(ws\);( PC_MEM_NOTE = [^}]*)? \} catch \{ \}/.test(ow) && /waDown \? el\('a', \{ href: '#\/psp'/.test(ow) && /&& !waDown && !held\.length\) \{ if \(box\) box\.remove\(\); return; \}/.test(ow), 'the banner on every page shows the WhatsApp outage (checked every 2 minutes; a failed check shows nothing)');
  ok(/direct\.replaceChildren\(\.\.\.\[el\('div', \{ class: 'row'[^\n]*, downBox, waitBox, linkBox, state\]\.filter\(Boolean\)\);/.test(pd) && !/, downBox, waitBox, linkBox, state\);/.test(pd), 'an empty box of the WhatsApp window is left out, not written as the word "null"');
}


// ---- 8 Dec 2026: the direct mail link (no Outlook) – tools/mail-bridge/mail-web.mjs ----
{
  const M = await import(new URL('../tools/mail-bridge/mail-web.mjs', import.meta.url));
  const src = fs.readFileSync(path.join(root, 'tools/mail-bridge/mail-web.mjs'), 'utf8'), loop = fs.readFileSync(path.join(root, 'tools/mail-bridge/Chronic-Bridge-Loop.ps1'), 'utf8');
  const br = fs.readFileSync(path.join(root, 'supabase/functions/bridge/index.ts'), 'utf8'), srv = fs.readFileSync(path.join(root, 'supabase/functions/portal/index.ts'), 'utf8');
  const x = M.parseXml('<?xml version="1.0"?><s:Envelope xmlns:s="x"><s:Body><m:R ResponseClass="Success"><t:Items><t:Message><t:ItemId Id="A&amp;B" ChangeKey="k"/><t:Subject>Re: طلب &lt;1&gt; &#x41;</t:Subject><t:ToRecipients><t:Mailbox><t:Name>One</t:Name><t:EmailAddress>One@Test.example</t:EmailAddress><t:RoutingType>SMTP</t:RoutingType></t:Mailbox><t:Mailbox><t:Name>Inner Person</t:Name><t:EmailAddress>/o=Org/cn=inner</t:EmailAddress><t:RoutingType>EX</t:RoutingType></t:Mailbox></t:ToRecipients><t:Empty/></t:Message></t:Items></m:R></s:Body></s:Envelope>');
  const msg = M.all(x, 'Message')[0];
  ok(M.kid(msg, 'ItemId').attrs.Id === 'A&B' && M.tx(msg, 'Subject') === 'Re: طلب <1> A' && M.kids(M.kid(msg, 'ToRecipients'), 'Mailbox').length === 2 && M.kid(msg, 'Empty').kids.length === 0, 'mail link: the server answer is read (names without prefix, attributes, entities, Arabic, empty tags)');
  const ps = M.people(M.kid(msg, 'ToRecipients'));
  ok(ps[0].email === 'one@test.example' && ps[1].email === '' && ps[1].raw === '/o=Org/cn=inner' && ps[1].rt === 'EX', 'mail link: a person without an internet address keeps the server address and is never given a guessed email');
  ok(M.addrText(ps) === 'One <one@test.example>; Inner Person' && M.mbXml(ps, 'ToRecipients').includes('<t:RoutingType>EX</t:RoutingType>') && M.mbXml([], 'CcRecipients') === '', 'mail link: recipients are written back exactly as the server gave them');
  const tk = M.tokens('a@b.example; Some Name <C@D.example>; Only Name; ; x@y.example z@w.example');
  ok(tk.length === 5 && tk[1].email === 'c@d.example' && tk[1].name === 'Some Name' && tk[2].email === '' && tk[2].name === 'Only Name', 'mail link: the helpdesk\'s "to / cc" text is split into addresses and names');
  const P = (e, n) => ({ email: e, name: n || '', raw: e, rt: 'SMTP' });
  const orig = { from: [P('client@x.example', 'Client')], replyTo: [], to: [P('chronic@sarwa.life', 'Chronic'), P('other@x.example', 'Other')], cc: [P('boss@x.example', 'Boss'), P('gone@x.example', 'Gone')] };
  const r = M.mergeReplyAll(orig, { to: 'client@x.example', cc: 'new@y.example; Name Without Address', removed: ['gone@x.example'] }, 'chronic@sarwa.life');
  ok(r.to.map((p) => p.email).join() === 'client@x.example,other@x.example' && r.cc.map((p) => p.email).join() === 'boss@x.example,new@y.example', 'mail link: REAL Reply All – sender + To, Cc kept, our own mailbox left out, the removed person gone, the added one in');
  ok(r.skipped.join() === 'Name Without Address' && r.expected.map((e) => e.email).sort().join() === 'boss@x.example,client@x.example,new@y.example,other@x.example', 'mail link: a name without an address is not guessed; the expected list is Reply All + added - removed');
  ok(M.mergeReplyAll({ ...orig, replyTo: [P('desk@x.example')] }, { to: '', cc: '' }, 'chronic@sarwa.life').to[0].email === 'desk@x.example', 'mail link: Reply-To is answered instead of the sender, as Outlook does');
  ok(M.missingOf(r.expected, [{ type: 'to', email: 'client@x.example' }, { type: 'cc', email: 'boss@x.example' }]).map((m) => m.email).sort().join() === 'new@y.example,other@x.example', 'mail link: the post-send check names who did not receive it');
  const ax = M.parseXml('<t:Attachments><t:FileAttachment><t:Name>logo.png</t:Name><t:Size>10</t:Size><t:ContentId>img1@x</t:ContentId></t:FileAttachment><t:FileAttachment><t:Name>scan.pdf</t:Name><t:Size>20</t:Size><t:ContentId>att2@x</t:ContentId></t:FileAttachment><t:ItemAttachment><t:Name>Fwd</t:Name></t:ItemAttachment></t:Attachments>').kids[0];
  const al = M.attList(ax, '<p><img src="CID:IMG1@x"></p>');
  ok(al.length === 3 && al[0].inline && !al[1].inline && al[1].type === 1 && al[2].type === 5, 'mail link: a file is "inside the email" only when the text shows it – a Content-ID alone does not hide a real attachment');
  ok(M.keyOf('<A@B>', 'id1') === 'mid:<a@b>' && M.keyOf('', 'id1') === 'id1' && M.fileName('k', '2026-12-08T08:00:00Z', 'in') === M.fileName('k', '2026-12-08T08:00:00Z', 'in') && /^sent_\d{4}-\d\d-\d\d_\d{6}_[0-9a-f]{8}\.eml$/.test(M.fileName('k', '2026-12-08T08:00:00Z', 'out')), 'mail link: an email is known by its internet message id (the same in Outlook and on the web) and always gets the same file name');
  const fl = M.pickFolders({ id: 'I', name: 'Inbox' }, [{ id: 'a', name: 'Done', parent: 'I' }, { id: 'g', name: 'GMHIS', parent: 'I' }, { id: 'g2', name: 'old', parent: 'g' }, { id: 'g3', name: 'older', parent: 'g2' }], ['gmhis']);
  ok(fl.map((f) => f.id).join() === 'I,a', 'mail link: Inbox and its subfolders are read; an excluded folder goes with everything under it');
  const t0 = Date.parse('2026-12-08T08:00:00Z');
  ok(M.afterHandOver('2026-12-08T08:00:00Z', true, t0 + 3600000) === 'send' && M.afterHandOver('2026-12-08T08:00:00Z', false, t0 + 60000) === 'wait' && M.afterHandOver('2026-12-08T08:00:00Z', false, t0 + 16 * 60000) === 'lost', 'mail link: a reply handed to the mail server is never sent a second time (its draft still there = it never left; gone = wait, then report)');
  ok(src.indexOf('jr[id] = new Date().toISOString(); saveJournal();') < src.indexOf('<m:SendItem SaveItemToFolder="true"><m:ItemIds><t:ItemId Id="${xesc(dk.Id)}"') && /let scId = await findOut\('sentitems', id\);\s*if \(scId\) \{[\s\S]{0,160}status: 'sent'/.test(src), 'mail link: the hand-over is written down BEFORE sending, and a copy already in Sent Items is only confirmed');
  ok(/'--ntlm', '-u', ':'/.test(src) && !/password|passwd|Authorization|Bearer /i.test(src.replace(/No password or token is stored or seen/, '')) && !/-k'|--insecure/.test(src), 'mail link: signed in by Windows itself – no password or token in the script, the certificate is always checked');
  ok(!/DeleteItem|MoveItem|EmptyFolder|IsRead|<m:UpdateItem(?![^>]*MessageDisposition="SaveOnly")/.test(src), 'mail link: nothing in the mailbox is deleted, moved or marked read');
  ok(/\\\(499\\\)\|forbidden by antivirus/.test(src) && /blocked\[name\] >= 3/.test(src) && /renameSync\(file, join\(BLOCKED, name\)\)/.test(src) && /action: 'mail_blocked'/.test(src) && !/unlinkSync\(join\(BLOCKED/.test(src), 'mail link: an email the antivirus refuses is set aside after 3 tries and reported – not retried for ever, not deleted, not worked around');
  ok(/if \(DRY\) \{ would\+\+;[^\n]*continue; \}/.test(src) && /if \(DRY\) \{ console\.log\(`  would send/.test(src) && /if \(DRY\) \{ console\.log\('DRY RUN: nothing was saved, uploaded, sent or written\.'\); return 0; \}/.test(src), 'mail link: --dry-run only looks');
  ok(/ErrorSendAsDenied\|ErrorAccessDenied\|ErrorCreateItemAccessDenied/.test(src) && /exit = 4; break;/.test(src) && /if \(NOSEND\) \{ if \(jobs\.length\) exit = 10; \}/.test(src), 'mail link: "may not send as the mailbox" stops web sending (exit 4); replies waiting for Outlook are reported (exit 10)');
  // the loop on the PC
  ok(/\$script:mode = @\{ intake = 'outlook'; send = 'outlook' \}/.test(loop) && /function Use-Web \{ return \(\$script:mode\.intake -eq 'web'\) -and \(Test-Path \$webScript\) -and \(Test-Path \$node\) \}/.test(loop), 'mail loop: Outlook stays the default – the direct link runs only when the admin switched it on and it is installed');
  ok(/3  \{ \$script:via = 'outlook';[^\n]*return 'all' \}/.test(loop) && /10 \{ [^\n]*return 'send' \}/.test(loop) && /4  \{ [^\n]*\$script:sendDenied = \$true;[^\n]*return 'send' \}/.test(loop) && /if \(\$script:webFails -ge 3\) \{ \$script:via = 'outlook';/.test(loop), 'mail loop: mail server unreachable or 3 failed rounds → that round goes through Outlook; sending refused → replies back to Outlook');
  ok(/if \(\$left -eq 'send'\) \{ \$olArgs \+= '-SendOnly' \}/.test(loop) && /if \(\$run -or \$left -ne 'none'\)/.test(loop) && !/SendKeys|Allow|\.Click\(/.test(loop), 'mail loop: with the direct link Outlook is started only for waiting replies; nothing ever answers Outlook\'s security question');
  // server
  ok(/const via = body\.via === 'web' \? 'web' : 'outlook', send = body\.send === 'web' \? 'web' : 'outlook';/.test(br) && /return json\(\{ ok: true, mode: \{ intake: mv\.intake === 'web' \? 'web' : 'outlook', send: mv\.send === 'web' \? 'web' : 'outlook' \} \}\);/.test(br), 'server: the health report keeps how emails come in and the answer carries the admin\'s choice');
  ok(/case 'mail_blocked': \{/.test(br) && /action: 'mail_blocked', ok: false/.test(br) && /list\.slice\(0, 30\)/.test(br), 'server: an email held back by the antivirus is recorded (list + log)');
  const mmCase = srv.slice(srv.indexOf("case 'mail_mode': {"), srv.indexOf("case 'reset_cursor': {"));
  ok(srv.indexOf("if (!isAdmin(who)) return json({ error: 'Only an admin can change the portal connection.' }, 403);") < srv.indexOf("case 'mail_mode': {") && /await setState\('mail_mode', next\);/.test(mmCase) && /await log\(\{ direction: 'system', action: 'mail_mode', actor,/.test(mmCase) && /next\.send === 'web' && next\.intake !== 'web'/.test(mmCase), 'server: only an admin changes the mail link, every change is logged, replies go direct only together with the emails');
  ok(/emails come in through <b>\$\{mh\.via === 'web'/.test(srv) && /held back by the antivirus of the mail PC in the last 7 days/.test(srv), 'daily health report: the mail link (direct or Outlook) and emails held back by the antivirus');
  // app
  ok(/function mailLinkCard\(s, isAdm, run\)/.test(app) && /mailLinkCard\(s, isAdm, run\),/.test(app) && /run\(e\.target, \{ action: 'mail_mode', intake: inSel\.value, send: outSel\.value \}/.test(app) && /disabled: !isAdm/.test(grab(app, 'mailLinkCard')), 'Settings › Portal › Mail link: status for everyone, the choice for the admin');
  ok(/const held = mailHeld\(\);/.test(grab(app, 'outboxWatch')) && /held back by the antivirus of the mail PC – no ticket was made/.test(app) && /Nothing was deleted: each one is still in the Chronic mailbox/.test(grab(app, 'heldDialog')), 'the banner names emails the antivirus held back, and says where they still are');
  ok(/if \(!\/\\\.msg\$\/i\.test\(name\) && \/\^inbox\\\/\/\.test\(name\) && opts\.receivedAt\) email\.date = opts\.receivedAt;/.test(grab(app, 'importFile')), 'an .eml from the direct mail link is dated by the time the mailbox received it, like Outlook\'s file');
}

// ---- 8 Dec 2026: "Answered" must mean answered (23 tickets in 14 days got a decision and no reply email) ----
{
  const U = load(app, ['isSmoAddr', 'outlookAside', 'othersWait', 'answersTicket', 'replyWay', 'familyOf', 'NR_FROM', 'isAutoSubject', 'unanswered', 'noReplySaid', 'isDone', 'noReplyOpen'], "const SMO_DOMAIN = 'healpath.care'; const DB = { settings: { general: { mailbox: 'Chronic@sarwa.life' } } }; const isPortal = (t) => !!(t && t.portal && t.portal.requestId);\n");
  const now = Date.now(), iso = (min) => new Date(now + min * 60000).toISOString();
  const T = (msgs, x = {}) => ({ no: 'CHR-000001', source: 'email', status: 'Resolved', resolvedAt: iso(-10), msgs, ...x });
  const inn = (min, x = {}) => ({ kind: 'in', at: iso(min), fromEmail: 'client@x.example', subject: 'Request', ...x }), out = (min, x = {}) => ({ kind: 'out', at: iso(min), state: 'sent', ...x });
  ok(U.unanswered(T([inn(-60)])) && !U.unanswered(T([inn(-60), out(-30)])), 'an email with no reply after it is "unanswered"; a reply after it answers it');
  ok(U.unanswered(T([inn(-60), out(-30), inn(-20)])).at === iso(-20), 'a new email after our reply is unanswered again');
  ok(!!U.unanswered(T([inn(-60), out(-30, { state: 'error' })])) && !!U.unanswered(T([inn(-60), out(-30, { state: 'cancelled' })])) && !!U.unanswered(T([inn(-60), out(-30, { auto: true })])), 'a failed or cancelled reply, or the automatic acknowledgement, is not an answer');
  ok(!U.unanswered(T([inn(-60), out(-30), inn(-20, { automated: true })])) && !U.unanswered(T([inn(-60), out(-30), inn(-20, { subject: 'Automatic reply: Request' })])) && !U.unanswered(T([inn(-60), out(-30), inn(-20, { fromEmail: 'chronic@sarwa.life' })])) && !U.unanswered(T([inn(-60), out(-30), inn(-20, { fromEmail: 'smo@healpath.care' })])), 'automatic mail, our own mailbox and SMO are not "the customer wrote"');
  ok(!U.unanswered(T([inn(-60)], { portal: { requestId: '1' } })) && !U.unanswered(T([inn(-60)], { mcc: {} })) && !U.unanswered(T([inn(-60)], { historical: true })), 'portal and Call Center requests (answered through the portal) and historical imports are left alone');
  ok(U.noReplyOpen(T([inn(-60)])) && !U.noReplyOpen(T([inn(-60)], { status: 'Open' })) && !U.noReplyOpen(T([inn(-60)], { noReplyAt: iso(-5) })) && U.noReplyOpen(T([inn(-60), inn(-2)], { noReplyAt: iso(-5) })) && !U.noReplyOpen(T([inn(-60)], { mergedInto: 'CHR-000002' })) && !U.noReplyOpen(T([inn(-60 * 24 * 20)], { resolvedAt: iso(-60 * 24 * 15) })), '"Finished without a reply": answered / closed in the last 14 days, the last email unanswered, and nobody said why (a reason covers only the emails before it)');
  const dd = grab(app, 'decisionDialog');
  ok(/if \(!gate && DECISIONS\[d\] && isDone\(DECISIONS\[d\]\.status\)\) \{ replyGate\(t, [^\n]*\.then\(g => \{ if \(g\) decisionDialog\(DB\.tickets\.get\(t\.no\), d, preset, true, g\); \}\); return; \}/.test(dd) && /_decisionBy: me\(\), \.\.\.noReplyFields\(gate\) \}/.test(dd) && dd.indexOf('replyGate(t,') < dd.indexOf("await emit('update', t.no, ch)"), 'a decision cannot make a ticket "Answered" before the reply check (reply first, or say why no reply email is needed)');
  const rg = grab(app, 'replyGate');
  ok(/if \(!u \|\| noReplySaid\(t, u\)\) return Promise\.resolve\(\{\}\);/.test(rg) && /if \(!r\.value\) \{ r\.focus\(\); return toast\('Choose why no reply email is needed'\); \}/.test(rg) && /res\(null\)/.test(rg) && /_noReplyWhy: g\.why, _noReplyAt: new Date\(\)\.toISOString\(\), _noReplyBy: me\(\)/.test(app), 'the reply check: nothing to ask when answered; finishing without a reply needs a reason, kept with the name and time');
  ok(/if \(isDone\(ch\.status\) && !isDone\(t\.status\)\) \{ const g = await replyGate\(/.test(app) && /if \(field === 'status' && isDone\(v\)\) \{[^\n]*\n\s*const un = sel\.filter/.test(app) && /finish those from the ticket itself/.test(app), 'the same check on the ticket form; never in bulk when an email has no reply after it');
  const cd = grab(app, 'closeTicketDialog');
  ok(/an email with no reply after it\./.test(cd) && /\.\.\.\(un\.includes\(no\) \? noReplyFields\(\{ why: 'Closed: ' \+ r\.value/.test(cd), 'closing by hand (Supervisor / Admin) warns, and the close reason is kept as why no reply was sent');
  ok(/noreply: \{ label: 'Finished without a reply'[^\n]*f: t => noReplyOpen\(t\) \}/.test(app) && /some\('noreply', 'No reply sent'/.test(app) && /noReplyNote\(t\),\s*\n\s*decisionPanel\(t\),/.test(app) && /'Reopen to reply'/.test(grab(app, 'noReplyNote')), 'the list "Finished without a reply" in the sidebar (only when there are any) and a notice on the ticket: reopen to reply, or say why');
  // the fold
  ok(/if \(!d\.automated && \(!t\.lastIn \|\| at > t\.lastIn\)\) t\.lastIn = at;/.test(app), 'an automatic email (out of office, delivery report) no longer pulls an answered ticket back into Unresolved');
  ok(/tags: d\.tags \|\| \[\], \.\.\.\(d\.folder \? \{ folder: d\.folder \} : \{\}\),/.test(app), 'a ticket created with its queue keeps it (automatic Chronic Task routing)');
  ok(/const lag = Date\.parse\(e\.ts\) - Date\.parse\(at\), overtaken = !d\.initial && !d\.historical && !d\.resumed && lag > 5 \* 60000 && lag < 3 \* 864e5 && Date\.parse\(at\) <= ref && Date\.parse\(e\.ts\) > ref && ref > 0;/.test(app) && /\(Date\.parse\(at\) > ref \|\| overtaken\);/.test(app), 'an email handed over late (5 min – 3 days) and overtaken by our reply or the closing counts as new; an older one is history and stays quiet');
  const sql = fs.readFileSync(path.join(root, 'supabase/migrations/20261208100000_answered_means_answered.sql'), 'utf8');
  ok(/create or replace function public\.answered_due\(p_since timestamptz, p_days int default 3\)/.test(sql) && /_noReplyWhy/.test(sql) && /revoke all on function public\.answered_due\(timestamptz, int\) from public, anon, authenticated;/.test(sql) && !/\b(delete|drop table|truncate)\b/i.test(sql), 'server: an Answered ticket closes by itself only when a reply follows the last email, or somebody said why none was needed');
  ok(/const APP_VERSION = '2026-12-(08[a-z]|09[a-z]|1\d[a-z]|2\d[a-z])';/.test(app), 'version 2026-12-08');
}

// ---- 8 Dec 2026 (b): the emails never wait for Outlook – a send that waits on Outlook's question is not waited for ----
{
  const src = fs.readFileSync(path.join(root, 'tools/mail-bridge/mail-web.mjs'), 'utf8'), loop = fs.readFileSync(path.join(root, 'tools/mail-bridge/Chronic-Bridge-Loop.ps1'), 'utf8');
  ok(/function Invoke-WebRound\(\[switch\]\$IntakeOnly\)/.test(loop) && /if \(\$IntakeOnly -or -not \(Send-ByWeb\)\) \{ \$a \+= '--no-send' \}/.test(loop), 'mail loop: a round beside a busy Outlook is told not to send (nothing is sent twice)');
  ok(/elseif \(\(Use-Web\) -and \(\(\$busy\.CommandLine -match '-SendOnly'\) -or \(\(Get-Date\) - \$run\.StartTime\)\.TotalSeconds -gt 120\)\) \{[\s\S]{0,220}\$null = Invoke-WebRound -IntakeOnly; \$left = 'watch'/.test(loop) && /if \(\$left -eq 'watch'\) \{ Send-Health \$run \}/.test(loop), 'mail loop: while Outlook is busy the direct link goes on reading the mailbox, and the helpdesk still hears why replies wait');
  ok(/if \(\$left -eq 'send'\) \{ if \(-not \$run\.WaitForExit\(15000\)\) \{ Send-Health \$run \} \}/.test(loop) && /if \(\(Use-Web\) -and \(\(Get-Date\) - \$run\.StartTime\)\.TotalSeconds -gt 120\) \{ break \}/.test(loop) && /if \(\$run\.HasExited\) \{ Send-Health \$null \}/.test(loop), 'mail loop: a replies-only Outlook run is not waited for; a hanging full run is left after 2 minutes');
  ok(!/Stop-Process|\.Kill\(\)[^\n]*\$run|taskkill/i.test(loop.replace(/try \{ \$w\.Kill\(\) \} catch \{ \}/, '')), 'mail loop: the Outlook run is never killed – only left to finish');
  ok(/WEBSAVED = join\(HOME, 'web-saved\.json'\)/.test(src) && /Object\.entries\(\{ \.\.\.\(ws\.saved \|\| \{\}\), \.\.\.\(s\.saved \|\| \{\}\) \}\)/.test(src) && /lastRun = later\(s\.lastRunUtc, ws\.lastRunUtc\)/.test(src), 'web link: what it saved is also kept in its own file and read back (the Outlook script may write the state file from an older reading)');
  ok(/const fresh = new Set\(\), remember = /.test(src) && /if \(fresh\.has\(k\) \|\| \(ws\.saved && k in ws\.saved\)\) mine\[k\] = v;/.test(src) && src.indexOf('writeSafe(WEBSAVED, ') > 0 && src.indexOf('writeSafe(WEBSAVED, ') < src.indexOf('writeSafe(STATE, '), 'web link: its own record is written before the shared state file');
  ok(/const f = readSafe\(STATE\);/.test(src) && src.indexOf('const f = readSafe(STATE);') < src.indexOf('writeSafe(STATE, ') && /for \(const \[k, v\] of Object\.entries\(f\.sentOut \|\| \{\}\)\) if \(!\(k in out\.sentOut\)/.test(src) && /if \(NOSEND && f\.retry\) out\.retry = f\.retry;/.test(src), 'web link: the state file is read again before it is written – replies Outlook sent meanwhile stay recorded (no double send)');
  // the merge itself, on small data: Outlook's later record of a sent reply and of a saved email survives a web round that started earlier
  const later = (a, b) => { const x = [a, b].filter(Boolean).map((v) => new Date(v)).filter((d) => !isNaN(d)); return x.length ? new Date(Math.max(...x)) : null; };
  ok(later('2026-12-08T08:00:00Z', '2026-12-08T09:00:00Z').toISOString() === '2026-12-08T09:00:00.000Z' && later(null, undefined) === null && later('x', '2026-12-08T09:00:00Z').toISOString() === '2026-12-08T09:00:00.000Z' && /const later = \(a, b\) => \{ const x = \[a, b\]\.filter\(Boolean\)\.map\(\(v\) => new Date\(v\)\)\.filter\(\(d\) => !isNaN\(d\)\); return x\.length \? new Date\(Math\.max\(\.\.\.x\)\) : null; \};/.test(src), 'web link: the look-back never moves backwards');
}

// ---- 8 Dec 2026 (c): found on the first live round – the antivirus inspects this program's secure connections ----
{
  const src = fs.readFileSync(path.join(root, 'tools/mail-bridge/mail-web.mjs'), 'utf8'), loop = fs.readFileSync(path.join(root, 'tools/mail-bridge/Chronic-Bridge-Loop.ps1'), 'utf8');
  ok(/tls\.setDefaultCACertificates\(\[\.\.\.new Set\(\[\.\.\.tls\.getCACertificates\('default'\), \.\.\.tls\.getCACertificates\('system'\)\]\)\]\)/.test(src) && /\$a = @\('--use-system-ca', /.test(loop), 'web link: trusts the authorities Windows trusts (the antivirus inspects with a certificate IT installed)');
  ok(!/NODE_TLS_REJECT_UNAUTHORIZED|rejectUnauthorized|--insecure|[^-]-k\b|strict-ssl/.test(src) && !/NODE_TLS_REJECT_UNAUTHORIZED|ServerCertificateValidationCallback|SkipCertificateCheck/.test(loop), 'web link: certificate checking is never switched off');
  ok(/const why = \(e\) => \{ const c = e && e\.cause/.test(src) && /const msg = why\(e\);/.test(src) && /const m = why\(e\);/.test(src), 'web link: the log says WHY a connection failed, not only "fetch failed"');
  const a = src.indexOf('const persist = async () => {'), b = src.indexOf('if (!DRY) await persist();'), c = src.indexOf("action: 'outbox_list'"), d = src.lastIndexOf('await persist();');
  ok(a > 0 && a < b && b < c && c < d && src.indexOf("if (DRY) { console.log('DRY RUN: nothing was saved") < d, 'web link: what was read is written down before the helpdesk is asked for replies (a helpdesk hiccup no longer makes it fetch the same emails every round), and a look-only run still writes nothing');
}

// ---- 8 Dec 2026 (d): WEB ONLY – with both directions on the direct link, Outlook is never started ----
{
  const src = fs.readFileSync(path.join(root, 'tools/mail-bridge/mail-web.mjs'), 'utf8'), loop = fs.readFileSync(path.join(root, 'tools/mail-bridge/Chronic-Bridge-Loop.ps1'), 'utf8');
  ok(/if \(\$left -eq 'all' -and \(Send-ByWeb\)\) \{[^\n]*\n\s*\$left = 'webdown'; \$script:via = 'web'/.test(loop) && /elseif \(\$left -eq 'webdown'\) \{[^\n]*Send-Health \$null @\{ state = \$\(if \(\$down -ge 60\) \{ 'run_stuck' \} else \{ 'ok' \}\)/.test(loop), 'mail loop (web only): a round the mail server did not answer is tried again in 20 s and the helpdesk is told – Outlook is not started');
  // the only places that start the Outlook script: the admin chose Outlook, or the mail server refuses this user as sender
  const starts = loop.split("Start-Process -FilePath 'powershell.exe' -ArgumentList $olArgs").length - 1, guard = loop.indexOf("elseif ($left -eq 'webdown')"), start = loop.indexOf("Start-Process -FilePath 'powershell.exe' -ArgumentList $olArgs");
  ok(starts === 1 && guard > 0 && guard < start && /elseif \(\$left -eq 'webdown'\) \{[^\n]*\}\r?\n\s*elseif \(\$run -or \$left -ne 'none'\) \{/.test(loop), 'mail loop (web only): the web-down branch comes before the one place that starts the Outlook script');
  ok(/function Send-ByWeb \{ return \(Use-Web\) -and \(\$script:mode\.send -eq 'web'\) -and \(-not \$script:sendDenied\) \}/.test(loop), 'mail loop: Outlook still sends the replies when the mail server refuses this Windows user as sender (the only route then)');
  ok(/async function routes\(all\) \{/.test(src) && /const list = last === null \|\| last === '' \? \[''\] : \[last, ''\];/.test(src) && /for \(let pass = 0; pass < 3 && route === null; pass\+\+\) \{/.test(src) && /for \(const via of await routes\(pass > 0\)\)/.test(src), 'web link: the way that worked last is tried first, then every way, three passes – one failed connection is not "mail server down"');
  ok(!/unlinkSync\(ROUTEF\)/.test(src), 'web link: the remembered way to the mail server is kept when a round fails');
  // a request that sends is never repeated: the retry passes are only in the first request of a run (a read), SendItem goes once
  const sendAt = src.lastIndexOf('<m:SendItem SaveItemToFolder="true">'), jrAt = src.lastIndexOf('jr[id] = new Date().toISOString(); saveJournal();', sendAt);
  ok(sendAt > 0 && jrAt > 0 && jrAt < sendAt && (src.split('<m:SendItem ').length - 1) === 2 && /else r = await post\(body, timeoutS, route\);\r?\n\s*if \(r\.code === '000'\) throw new Error\(WEB_DOWN \+ 'no answer from the mail server'\);/.test(src), 'web link: a request after the first one is posted once – a send is never repeated; the journal is written before it');
}

// ---- 8 Dec 2026 (b): an email that could not become a ticket – Try again / Set aside (the warning could not be cleared) ----
{
  const srv = fs.readFileSync(path.join(root, 'supabase/functions/portal/index.ts'), 'utf8');
  ok(/onclick: e => \{ e\.preventDefault\(\); mailWaitDialog\(waitIn\); \}/.test(app) && /select\('id,path,status,created_at,subject,from_email,received_at,error'\)/.test(app), 'import warning: opens the list of the waiting emails');
  const f = app.slice(app.indexOf('function mailWaitDialog(rows) {'), app.indexOf('function decisionDialog(t, d, preset, cardDone, gate) {'));
  ok(f.length > 500 && /update\(\{ status: 'new', error: null, claimed_by: null, claimed_at: null \}\)\.eq\('id', r\.id\)\.in\('status', MAIL_WAITING\)/.test(f) && /runImporter\(\)/.test(f), 'import warning: Try again puts the email back in the queue and starts the importer');
  ok(/if \(!canClose\(\)\) throw new Error\('supervisor or admin only'\)/.test(f) && /canClose\(\) \? el\('button', \{ class: 'btn sm', type: 'button', onclick: \(\) => aside\(r\) \}, 'Set aside'\)/.test(f), 'import warning: Set aside is for a supervisor or the admin');
  ok(/if \(why\.value === 'Other' && !n\) return toast\(/.test(f) && /setAsideBy: who, setAsideWhy: why\.value/.test(f) && /why: 'set aside by ' \+ who \+ ' – ' \+ why\.value/.test(f), 'import warning: Set aside needs a reason and records who did it');
  ok(/!MAIL_WAITING\.includes\(row\.status\) \|\| DB\.processed\.has\(r\.path\)\) toast\('Already handled/.test(f) && f.indexOf("await emit('email.ignored'") < f.indexOf("update({ status: 'done'") && f.indexOf("await emit('email.ignored'") > 0, 'import warning: only an email that still waits is set aside, and it is filed before it leaves the queue (never "received but not filed")');
  ok(!/\.delete\(\)|storage\.from\([^)]*\)\.remove|from\('mail_inbox'\)\.delete/.test(f), 'import warning: nothing is deleted – not the row, not the file');
  ok(/const SET_ASIDE_REASONS = \['The antivirus blocks it \/ looks unsafe', 'Spam or advertising', 'Already handled in another ticket', 'Other'\];/.test(app), 'import warning: the reasons offered');
  // the fold: a set-aside email counts as handled and shows in "Emails not turned into tickets"
  const S = { processed: new Set(), ignored: new Map(), mids: new Set() }; const d = { key: 'inbox/x/a.msg', file: 'inbox/x/a.msg', mid: '<M@x.example>', why: 'set aside by A – Spam or advertising', setAsideBy: 'A' };
  ok(/case 'email\.ignored': S\.processed\.add\(d\.key\); if \(!d\.silent\) S\.ignored\.set\(d\.key, \{ \.\.\.d, ts: e\.ts \}\); if \(d\.mid\) S\.mids\.add\(String\(d\.mid\)\.toLowerCase\(\)\); break;/.test(app), 'fold: a set-aside email is handled, listed, and its message id is known (not imported again)');
  ok(/const \{ count: setAside \} = await db\.from\('events'\)\.select\('id', \{ count: 'exact', head: true \}\)\.eq\('type', 'email\.ignored'\)\.not\('d->>setAsideBy', 'is', null\)/.test(srv) && /email\(s\) set aside by a supervisor/.test(srv), 'daily health report: counts the emails set aside in the last 24 h');
  ok(/const APP_VERSION = '2026-12-(08[b-z]|09[a-z]|1\d[a-z]|2\d[a-z])';/.test(app), 'version 2026-12-08b or later');
}

// ---- 8 Dec 2026 (c): "Attachment missing" for a file that WAS saved – the mail server writes the name with two spaces, the saved file has one ----
{
  const src = app.slice(app.indexOf('function attKey(n) {'), app.indexOf('async function buildMsgIn(')) + '\n' + app.slice(app.indexOf('function attProblems(m, T) {'), app.indexOf('const attMissAt = '));
  const { attKey, attCheckOf, attProblems } = new Function(src + '\nreturn { attKey, attCheckOf, attProblems };')();
  const mark = String.fromCharCode(0x200F), nbsp = String.fromCharCode(0xA0);
  ok(attKey('Scan  1 .JPEG') === attKey('scan 1.jpeg') && attKey(' a' + mark + nbsp + 'b.pdf ') === attKey('a b.pdf') && attKey('a.pdf') !== attKey('b.pdf'), 'attachment names: spaces and invisible marks do not count, different names stay different');
  const chk = (exp, saved) => attCheckOf({ atts: exp.map(n => ({ name: n, size: 10 })) }, saved);
  ok(chk(['x  y.jpeg', 'z .pdf'], [{ name: 'x y.jpeg' }, { name: 'z.pdf' }]).missing.length === 0, 'attachment check: a saved file whose name differs only by spaces is not "missing"');
  ok(chk(['a.pdf', 'b.pdf'], [{ name: 'a.pdf' }]).missing.map(x => x.name).join() === 'b.pdf', 'attachment check: a file that really is not in the ticket is still reported');
  ok(chk(['a.pdf', 'a.pdf'], [{ name: 'a.pdf' }]).missing.length === 1 && chk(['a.pdf'], [{ name: 'a.pdf', failed: true }]).missing.length === 1, 'attachment check: two files with one name are counted one by one; a file that failed to save does not count as saved');
  // warnings recorded before the fix clear by themselves (nothing in the ticket is changed)
  const m = (atts, missing) => ({ kind: 'in', atts, attCheck: { missing } });
  ok(attProblems(m([{ name: 'x y.jpeg', path: 'p' }, { name: 'r.jpeg', path: 'q' }], [{ name: 'x  y.jpeg', size: 5 }, { name: 'r .jpeg', size: 6 }])).length === 0, 'ticket warning: a file recorded as missing only because of spaces in its name is not shown as a problem');
  const real = attProblems(m([{ name: 'x y.jpeg', path: 'p' }], [{ name: 'other.pdf', size: 5 }]));
  ok(real.length === 1 && real[0].name === 'other.pdf' && real[0].why === 'in the original email, not saved in the ticket', 'ticket warning: a file that really is missing is still shown');
  ok(attProblems(m([{ name: 'a.pdf', path: 'p' }], [{ name: 'a.pdf', size: 5 }])).length === 1, 'ticket warning: the second of two files with exactly the same name is still shown');
  ok(attProblems(m([{ name: 'x y.jpeg', path: 'p' }], [{ name: 'x  y.jpeg' }, { name: 'x   y.jpeg' }])).length === 1, 'ticket warning: one saved file answers for one listed file only');
  ok(attProblems(m([{ name: 'x y.jpeg', failed: true, why: 'could not be saved' }], [{ name: 'x  y.jpeg' }])).length === 1 && attProblems(m([], [{ name: 'pic.png', inline: true }])).length === 0, 'ticket warning: a file that failed to save stays a problem (listed once); pictures inside the email text are not counted');
  ok(/const mi = m\.attCheck\.missing\.findIndex\(x => attKey\(x\.name\) === attKey\(a\.name\)\);/.test(app) && /const a = all\.find\(x => attKey\(x\.name\) === attKey\(p\.name\) &&/.test(app), 'Retry and a recovered file use the same name comparison');
  ok(!/daily attachment check also recovers|the daily check takes it from Outlook/.test(app), 'attachment warning: no promise of a daily Outlook check (mail is web only)');
  ok(/const APP_VERSION = '2026-12-(08c|09[a-z]|1\d[a-z]|2\d[a-z])';/.test(app), 'version 2026-12-08c or later');
}

// ---- 9 Dec 2026: lighter database load (the database was overloaded from 21:50 Cairo on 8 Dec) ----
{
  const portal = fs.readFileSync(path.join(root, 'supabase/functions/portal/index.ts'), 'utf8'), bridge = fs.readFileSync(path.join(root, 'supabase/functions/bridge/index.ts'), 'utf8');
  ok(/const SECRET_TTL_MS = 20000;/.test(portal) && /if \(!s \|\| Date\.now\(\) - s\.at > SECRET_TTL_MS\)/.test(portal) && /SECRETS\.set\(name, \{ at: Date\.now\(\), raw \}\); \}/.test(portal), 'portal server: a secret is read from the database at most every 20 s; a change made here is seen at once');
  ok(/try \{ return s && s\.raw \? JSON\.parse\(s\.raw\) : null; \} catch \{ return null; \}/.test(portal), 'portal server: every caller gets its own copy of a kept secret');
  ok(/if \(!data\) \{ TOKENS\.delete\(hash\); return json\(\{ error: 'Invalid bridge token' \}, 401\); \}/.test(bridge) && /Date\.now\(\) - tok\.at > 60000/.test(bridge) && /if \(Date\.now\(\) - tok\.used > 5 \* 60000\)/.test(bridge), 'bridge server: a valid token is kept 60 s, a wrong one never; "last used" at most every 5 min');
  const rl = bridge.slice(bridge.indexOf('async function readerList('), bridge.indexOf('const T = new Map<string, T0>();'));
  ok(rl.length > 200 && !/\.range\(/.test(rl) && /q = q\.or\(`ts\.gt\."\$\{after\.ts\}",and\(ts\.eq\."\$\{after\.ts\}",id\.gt\."\$\{after\.id\}"\)`\)/.test(rl) && /\.order\('ts'\)\.order\('id'\)\.limit\(PAGE\)/.test(rl), 'reader list: pages continue from the last row (ts, id) instead of skipping rows – same rows, same order');
  const mig = fs.readFileSync(path.join(root, 'supabase/migrations/20261209080000_mail_inbox_status_created.sql'), 'utf8');
  ok(/create index if not exists mail_inbox_status_created on public\.mail_inbox \(status, created_at\);/.test(mig) && !/\b(drop|delete|update|alter table)\b/i.test(mig.replace(/^--.*$/gm, '')), 'migration: only adds the mail list index (no data changed)');
}

// ---- 9 Dec 2026 (a): with the database down the team saw "Set up the helpdesk" (first-time admin form) ----
{
  const team = fs.readFileSync(path.join(root, 'supabase/functions/team/index.ts'), 'utf8');
  ok(/if \(cErr \|\| typeof count !== 'number'\) return json\(\{ error: 'The helpdesk server is busy or cannot be reached – please try again in a minute\.', down: true \}, 503\);/.test(team) && /const hasUsers = count > 0;/.test(team) && team.indexOf("typeof count !== 'number'") < team.indexOf("if (action === 'bootstrap')"), 'team server: an unknown user count is "server busy", never "no users" – the first-time setup cannot be offered or started by an outage');
  const f = app.slice(app.indexOf('async function showSetup(msg) {'), app.indexOf('async function signOut()'));
  ok(/try \{ const s = await teamCall\(\{ action: 'status' \}\); hasUsers = !\(s && s\.hasUsers === false\); \} catch \(x\) \{ down = true; \}/.test(f) && /if \(down\) return serverDownCard\(\);/.test(f) && f.indexOf('if (down) return serverDownCard();') < f.indexOf("'Set up the helpdesk'"), 'app: only an explicit "no users yet" shows the setup form; a server that cannot be reached shows "server busy"');
  const c = app.slice(app.indexOf('function serverDownCard() {'), app.indexOf('async function showSetup(msg) {'));
  ok(/serverDownCard\.t = setTimeout\(again, 20000\);/.test(c) && /'Try now'/.test(c) && /clearTimeout\(serverDownCard\.t\)/.test(c) && !/signOut\(/.test(c), '"server busy" card: tries again every 20 s and on "Try now", keeps the session');
  ok(/const APP_VERSION = '2026-12-(09|1\d|2\d)[a-z]';/.test(app), 'version 2026-12-09a or later');
}

// ---- 9 Dec 2026 (b): a 224,000-line history upload in working hours took the database down; start-up hung on an empty page ----
{
  const h = fs.readFileSync(path.join(root, 'tools/mail-bridge/Sync-ChronicHistory.ps1'), 'utf8');
  ok(/\[int\]\$BigUpload = 20000/.test(h) && /\$send\.Count -gt \$BigUpload -and -not \(\$hour -ge 22 -or \$hour -lt 6\)/.test(h) && /history_wait\.json/.test(h), 'history upload: more than 20,000 changed lines wait for the night (22:00-06:00), and the files are not re-read every 30 min meanwhile');
  ok(/\[int\]\$BatchSize = 500/.test(h) && /\$i \+= \$BatchSize\)/.test(h) && /Start-Sleep -Seconds \$\(if \(\$secs -gt 4\) \{ 30 \} else \{ \$PauseSec \}\)/.test(h) && !/\$send\.GetRange\(\$i, \[Math\]::Min\(1000/.test(h), 'history upload: 500 lines a call with a pause after each (30 s when the server is slow)');
  ok(/if \(\$slowRow -ge 3\) \{ Save-Progress; throw/.test(h) && /Bridge @\{ action = 'history_stats' \} 20/.test(h) && h.indexOf("action = 'history_stats' } 20") < h.indexOf('foreach ($f in $readFiles)'), 'history upload: checks the server answers quickly before reading the files, stops after 3 slow calls');
  ok(/function Save-Progress/.test(h) && /\$state\.hashes\[\$kk\] = \$newHashes\[\$kk\]/.test(h) && /\$try -le 3/.test(h), 'history upload: progress saved as it goes, so a stopped run never re-sends the same lines');
  ok(/function start\(\) \{\s*if \(start\.running\) return start\.running;/.test(app) && /setTimeout\(\(\) => \{ if \(!\(ME && STORE\.connected\) && !\$\('#view form'\)\) serverDownCard\(\); \}, 15000\)/.test(app), 'app: one start-up at a time; after 15 s without an answer the "server busy" card shows (no empty page)');
  ok(/if \(ME && STORE\.connected\) return; start\(\)/.test(app) && /clearTimeout\(serverDownCard\.t\); render\(true\); setSync\('ok', 'Synced'\)/.test(app), 'app: the busy card stops retrying once the helpdesk is connected');
  ok(/const APP_VERSION = '2026-12-(09b|09[c-z]|1\d[a-z]|2\d[a-z])';/.test(app), 'version 2026-12-09b or later');
}

// ---- 9 Dec 2026 (c): the portal sweep read every portal.status event ever written once a minute ----
{
  const ps = fs.readFileSync(path.join(root, 'supabase/functions/portal/index.ts'), 'utf8');
  ok(/p_key: 'sweep_resync', p_secs: 290/.test(ps) && /\.eq\('type', 'portal\.status'\)\.gte\('ts', since3\)\.in\('d->>jobId', ids\)/.test(ps) && !/\.eq\('type', 'portal\.status'\)\.in\('d->>jobId', ids\)/.test(ps), 'portal sweep: the app-view resync reads only the last 3 days of portal.status events, once every 5 minutes');
  const mg = fs.readFileSync(path.join(root, 'supabase/migrations/20261209200000_img_lib_learn_nightly.sql'), 'utf8');
  ok(/cron\.schedule\('img_lib_learn', '20 2 \* \* \*'/.test(mg), 'picture-library learning runs once a night (02:20 UTC), not hourly');
}

// ---- 10 Dec 2026: reply templates – one professional wording per topic, Arabic + English, organized picker ----
{
  const lib = app.slice(app.indexOf('const CANNED_LIB = ['), app.indexOf('// the 8 templates the app shipped before 10 Dec'));
  const ids = [...lib.matchAll(/\{ id: '([\w.]+)', cat: '(\w+)'/g)];
  const cats = [...app.slice(app.indexOf('const CANNED_CATS = ['), app.indexOf('const CANNED_LIB = [')).matchAll(/\['(\w+)', '/g)].map(m => m[1]);
  ok(ids.length >= 35 && new Set(ids.map(m => m[1])).size === ids.length, 'templates: at least 35 topics, each id unique (' + ids.length + ')');
  ok(ids.every(m => cats.includes(m[2])) && ['ack', 'approve', 'docs', 'dispense', 'decline', 'route'].every(c => ids.some(m => m[2] === c)), 'templates: every topic is in a known group, and every group has topics');
  const blocks = lib.split(/\n  \{ id: /).slice(1);
  ok(blocks.length === ids.length && blocks.every(b => /\n    ar: '<p>[^]*?\n    en: '<p>/.test(b) && /t: \['(?:[^'\\]|\\.)+', '(?:[^'\\]|\\.)+'\]/.test(b)), 'templates: every topic has an English and an Arabic title and an Arabic and an English text');
  ok(!/ثروا|ساروا|ثروة لتأمينات/.test(lib) && /' \+ CO_AR \+ '/.test(lib) && /' \+ GM_APPROVALS \+ '/.test(lib), 'templates: the company name only from CO_AR / CO_EN (never misspelt), GlobeMed address from its constant');
  ok(!/<script|on\w+=|javascript:/i.test(lib), 'templates: plain text and lists only (no scripts or handlers)');
  const ch = app.slice(app.indexOf('function cannedHtml('), app.indexOf('function cannedItems('));
  ok(/if \(portal\) return body;/.test(ch) && /السادة \/ شريكنا الموقر/.test(ch) && /Dear Esteemed Partner/.test(ch) && /c\.ref && t && t\.member/.test(ch), 'templates: portal gets the text only; email gets the greeting, plus the member line when the ticket has a card');
  ok(!/Kind regards|وتفضلوا بقبول|Medical Approval Team/.test(lib + ch), 'templates: no closing or signature inside (the reply box adds the signature at send)');
  ok(/CANNED_OLD_TITLES\.includes\(x\.title\)/.test(app) && /for \(const s of replySuggestions\(t\)\)/.test(app), 'picker: the 8 old built-ins are hidden (replaced), the ★ suggestions for the ticket come first');
  ok(/cannedPicker\(\{ t: \(\) => DB\.tickets\.get\(no\), portal: \(\) => isPortal\(DB\.tickets\.get\(no\)\)/.test(app) && /cannedPicker\(\{ lang: \(\) => ce\.dir === 'ltr' \? 'EN' : 'AR', onPick: html => \{ insertAtCaret\(html\); changed\(\); \} \}\)/.test(app), 'picker: in the reply box (portal-aware) and in New email');
  ok(!/'Insert canned response'|'Insert template'|PORTAL_CANNED|replyCannedList/.test(app), 'picker: the old flat dropdowns and lists are gone');
  const pk = app.slice(app.indexOf('function openCannedPicker('), app.indexOf('const REJECT_AR = '));
  ok(/d\.close\(\); onPick\(fill\(x\.html\), x\)/.test(pk) && /fillPlaceholders\(h, t\)/.test(pk) && !/queueReply|queuePortal|emit\(/.test(pk), 'picker: only inserts into the editor – never sends anything');
  ok(/\{ once: true \}\);   \/\/ #dlg2 is shared/.test(pk) && /norm = s =>/.test(pk), 'picker: Arabic search ignores alef/taa-marbuta forms; the shared dialog is cleaned up on close');
  ok(/save\('canned', list\.map\(c => \(\{ title: c\.title, cat: c\.cat \|\| 'team', lang: c\.lang \|\| '', html: sanitize\(c\.html\) \}\)\)\)/.test(app), 'settings: team templates keep their topic and language (saved through the audited settings save)');
  ok(/const APP_VERSION = '2026-12-(1[0-9]|[23][0-9])[a-z]';/.test(app), 'version 2026-12-10a or later');
}

// ---- 10 Dec 2026: "portal page 168 did not open" – the portal session's last minutes, not a changed page (full run: tests/portal-session-e2e.mjs) ----
{
  const hours = (n) => +bridge.match(new RegExp(n + ' = ([\\d.]+) \\* 3600000'))[1];
  ok(hours('SESSION_RENEW_MS') === 4.25 && hours('SESSION_LATEST_MS') === 4.5, 'bridge: signs in again after 4 h 15 (quiet) / 4 h 30 (at the latest) – well before the portal ends the session at 5 h');
  const on = grab(bridge, 'outboundNow'), rs = grab(bridge, 'renewSession'), ff = grab(bridge, 'frameForPage'), fr = grab(bridge, 'fillReply');
  ok(on.indexOf('renewIfOld(page, SESSION_LATEST_MS)') > 0 && on.indexOf('renewIfOld(page, SESSION_LATEST_MS)') < on.indexOf("call('bridge_jobs'"), 'bridge: an old session is renewed before a reply is taken');
  ok(/e instanceof NotOpened\) \|\| !\(await renewSession/.test(on) && /after a fresh sign-in \(page structure changed\?\)/.test(on), 'bridge: a form that does not open = fresh sign-in + the same reply once more; "structure changed" only if that fails too');
  ok(/throw new NotOpened/.test(ff) && !/structure changed/.test(ff) && fr.lastIndexOf('NotOpened') < fr.indexOf('a.submit('), 'bridge: NotOpened only before Save – the immediate second try can never send twice');
  ok(/RENEW_GAP_MS\) return false/.test(rs) && /RENEW_GAP_MS = 10 \* 60000/.test(bridge), 'bridge: at most one early sign-in per 10 minutes (protects the portal account)');
  ok(/if \(e instanceof Blocked\) throw e;/.test(grab(bridge, 'renewIfOld')), 'bridge: captcha / refused sign-in still stops for a person');
  ok(/state\._sess = \{ at: Date\.now\(\) \}/.test(grab(bridge, 'ensureLoggedIn')), 'bridge: the session age is kept over a restart');
  { const sv = fs.readFileSync(path.join(root, 'supabase/functions/portal/index.ts'), 'utf8').replace(/\r\n/g, '\n'), inLine = new Function('return ' + (/export const inLine = (.*);\n/.exec(sv) || [])[1].replace('(j: any, moving: boolean, now: number)', '(j, moving, now)'))(), J = (x) => ({ status: 'queued', attempts: 0, created_at: '2026-12-27T08:00:00Z', ...x }), at = Date.parse('2026-12-27T10:00:00Z');
    ok(inLine(J(), true, at) && !inLine(J(), false, at) && !inLine(J({ attempts: 1 }), true, at) && !inLine(J({ status: 'sending' }), true, at) && !inLine(J({ error: 'held' }), true, at) && !inLine(J(), true, at + 11 * 3600000) && /inLine\(j, moving, now\)\) \{ await/.test(sv) && /moving = !problem &&/.test(sv), 'portal queue: next in line while the others go out → waits; nothing moves, or it was tried → fails after 15 min as before'); }
  // 27 Dec 2026: one reply = one save, and waiting never uses a try (full run on a fake portal: tests/portal-session-e2e.mjs, group "saves")
  { const one = (n) => new Function('return ' + (new RegExp('const ' + n + ' = (.*?;)(?:\\s*//.*)?\\r?\\n').exec(bridge) || [])[1])(), after = one('afterSave'), extra = one('oldExtra'), wait = one('notItsFault'), ob = grab(bridge, 'outboundNow');
    ok(after(undefined, 5, '') === 'go' && after({ n: 1, asked: '' }, 2, '') === 'sent' && after({ n: 1, asked: '' }, 1, undefined) === 'wait' && after({ n: 1, asked: '' }, 1, 'T') === 'go' && after({ n: 1, asked: 'T' }, 1, 'T') === 'wait' && after({ n: 1, asked: '' }, 2, 'T') === 'sent' && after(undefined, 1, '', true, false) === 'wait' && after(undefined, 1, 'T', true, false) === 'go' && after(undefined, 2, '', true, true) === 'sent' && after(undefined, 9, '', false, true) === 'go', 'bridge: a saved reply is only looked for again; saved twice only after a person pressed Try again');
    ok(extra(['x', 'x'], ['x']) && !extra(['x'], ['x']) && !extra(['x', 'y'], ['x', 'y']) && extra(['x', 'z'], ['x']) && !extra([], ['x']), 'bridge: an older reply counts as arrived only when there are more lines than confirmed replies');
    ok(['3 sign-in attempts in the last hour did not complete - next attempt after 17:54 UTC', 'sign-in did not complete within 45 s', 'login page not recognised – no sign-in form', 'page.evaluate: Error: portal session ended', 'page.goto: Timeout 30000ms exceeded.', 'page.evaluate: TypeError: Failed to fetch', 'fetch failed', 'locator.waitFor: Timeout 30000ms exceeded.', 'the Request Timeline did not load', 'the portal page did not load (HTTP 503)', 'Sarwa Chronic did not answer (the member card of the request)'].every(wait) && !['portal page 168 did not open after a fresh sign-in (page structure changed?)', 'the portal refused the reply: x', 'request 1 not on any page of the report', 'Reply form opened for another request - stopped'].some(wait), 'bridge: waiting for the sign-in or the network is not a try; a real problem of the page or the reply is');
    ok(ob.indexOf('await ensureLoggedIn(page)') > 0 && ob.indexOf('await ensureLoggedIn(page)') < ob.indexOf("call('bridge_jobs'"), 'bridge: signed in before a reply is taken'); const fr = grab(bridge, 'fillReply'), mc = grab(bridge, 'submitMcc'); ok(fr.indexOf('beforeSave();') > 0 && fr.indexOf('beforeSave();') < fr.indexOf('a.submit(') && mc.indexOf('noteSave(') > 0 && mc.indexOf('noteSave(') < mc.indexOf('apex.submit('), 'bridge: the save is noted before it is made (Chronic Attach and Info Desk)');
    { const NS = new Function('return ' + /const NOT_SEEN = (.*);\r?\n/.exec(bridge)[1])(), taken = new Function('state', 'norm', grab(bridge, 'lineTaken') + '; return lineTaken'), nz = (s) => String(s || '').replace(/\s+/g, ' ').trim(), S0 = { _saves: { a: { rid: '1', status: 'Pending', core: 'hello', n: 0 }, b: { rid: '1', status: 'Pending', core: 'hello', n: 0 }, c: { rid: '2', status: 'Pending', core: 'hello', n: 0 } } }; taken(S0, nz)({ id: 'b' }, 'X hello Y'); taken(S0, nz)({ id: 'b' }, 'X hello Y');
      ok(S0._saves.a.n === 1 && S0._saves.b.n === 0 && S0._saves.c.n === 0 && after(S0._saves.a, 1, '') === 'wait' && (() => { const S1 = { _saves: { a: { rid: '1', status: 'P', core: 'x', n: 0 }, b: { rid: '1', status: 'P', core: 'x', n: 1 } } }; taken(S1, nz)({ id: 'a' }, 'x'); return S1._saves.b.n === 1 && after(S1._saves.b, 2, '') === 'sent'; })(), 'bridge: one line proves one reply – it is not proof for another saved reply of the same request');
      const mcc = (st2, rows, tl, job) => new Function('state', 'openMcc', 'mccAllRows', 'mccTimeline', 'clickTab', 'norm', 'afterSave', 'lineTaken', 'NOT_SEEN', 'mccLineIdOf', 'Buffer', /const mccCommentBytes = .*/.exec(bridge)[0] + ';const mccStatusKey = (s) => String(s || "").replace(/_/g, " ").trim().toLowerCase(), MCC_COMMENT_MAX = 1000, MCC_STATUS_VALUE = { Pending: "4" };' + grab(bridge, 'submitMcc') + '; return submitMcc({ evaluateHandle: async () => { throw new Error("GOES ON TO SAVE"); } }, ' + JSON.stringify(job) + ')')(st2, async () => { }, async () => Object.assign(rows ? rows.slice() : [], { loaded: !!rows }), async () => tl, async () => { }, nz, after, () => { }, NS, () => 'l1', Buffer).then((x) => x.result + ':' + (x.error || ''), (e) => 'ERR:' + e.message);
      const jb = { id: 'm', request_id: 'MCC-1', message: 'please send it', teamStatus: 'Pending', mccKind: 'chronic' }, rw = [{ 'Request Number': 'MCC-1', _timeline: 'u' }], ln = { 'Team Action Status': 'Pending', 'Team Comment': 'please send it' };
      ok(/^closed/.test(await mcc({}, [], [], jb)) && /^retry:.*does not show/.test(await mcc({ _saves: { m: { n: 0 } } }, [], [], jb)) && /did not load/.test(await mcc({}, null, [], jb)), 'Info Desk: closed only when the lists were read and nothing was saved before');
      ok(/^retry/.test(await mcc({}, rw, [ln], { ...jb, saved_unseen: true, attempt: 4 })) && /GOES ON TO SAVE/.test(await mcc({}, rw, [ln], { ...jb, attempt: 4 })) && /^sent/.test(await mcc({ _saves: { m: { n: 1 } } }, rw, [ln, ln], jb)) && /did not load/.test(await mcc({}, rw, [], jb)), 'Info Desk: an equal older line is no proof; an empty Timeline is never counted'); }
    const sv = fs.readFileSync(path.join(root, 'supabase/functions/portal/index.ts'), 'utf8').replace(/\r\n/g, '\n'), h = /if \(result === 'hold'\) \{([\s\S]*?)\n  \}/.exec(sv), W = []; const db = { from: () => ({ update: (o) => { W.push(o); const q = { eq: (k, v) => { W.push([k, v]); return q; } }; return q; } }) };
    const ev = []; await new Function('b', 'j', 'db', 'str', 'insertEv', 'log', 'return (async () => {' + (h || [])[1] + '})()')({ error: 'waits' }, { id: 'q', attempts: 1, error: '' }, db, (s, n) => String(s).slice(0, n), async (...a) => ev.push(a), async () => { });
    ok(W[0].status === 'queued' && W[0].attempts === 0 && !('waiting_since' in W[0]) && W.some((x) => x[0] === 'status' && x[1] === 'sending') && ev.length === 1, 'server: a held reply goes back in line with its try given back; its 15 minutes go on'); ok(/triedBefore, askedAt: new Date\(\)\.toISOString\(\)/.test(sv) && /asked_at: job\.askedAt \|\| ''/.test(sv) && (sv.match(/askedAt: new Date/g) || []).length === 1, 'server: only the Try again button says that a person asked'); }
  // 27 Dec 2026: a backup Portal account – chosen by an Admin only (full run on a fake portal: tests/portal-session-e2e.mjs)
  { const srvA = fs.readFileSync(path.join(root, 'supabase/functions/portal/index.ts'), 'utf8').replace(/\r\n/g, '\n'), a = srvA.indexOf("case 'portal_account': {"), body = a < 0 ? '' : srvA.slice(a + "case 'portal_account': {".length, srvA.indexOf("case 'set_config': {", a)).replace(/\}\s*$/, '');
    const go = async (sec, health, body2, who = { kind: 'user', id: 'u', name: 'Admin A', role: 'admin' }, mode = 'browser') => { const w = [], L = []; const f = new Function('who', 'c', 'body', 'json', 'readSecret', 'getState', 'writeSecret', 'nowIso', 'actor', 'log', 'statusOf', 'config', 'return (async () => {' + body + '})()');
      const r = await f(who, { mode }, body2, (o, s) => ({ ...o, status: s || 200 }), async () => sec, async () => health, async (n, v) => w.push([n, v]), () => 'NOW', who.name, async (x) => L.push(x), async () => ({}), async () => ({})); return { r, w, L }; };
    const S0 = { mode: 'browser', dryRun: false, liveAll: true, account: 'main' }, up = await go(S0, { backup: true }, { account: 'backup' }), no = await go(S0, { backup: false }, { account: 'backup' }), tr = await go(S0, {}, {}), bk = await go({ ...S0, account: 'backup', accountAt: 'X', accountBy: 'Y' }, {}, { account: 'main' }), tk = await go(S0, { backup: true }, { account: 'backup' }, { kind: 'token', admin: true, name: 't' }), bad = await go(S0, { backup: true }, { account: 'other' });
    ok(up.r.status === 200 && up.w.length === 1 && up.w[0][1].account === 'backup' && up.w[0][1].liveAll === true && up.w[0][1].dryRun === false && up.w[0][1].signinAt === 'NOW' && up.w[0][1].accountBy === 'Admin A' && up.L.length === 1 && up.L[0].detail.was === 'main', 'portal account: an Admin changes it – every other setting is kept, who and when are logged');
    ok(no.r.status === 400 && !no.w.length && tk.r.status === 403 && !tk.w.length && bad.r.status === 400 && !bad.w.length, 'portal account: not without a saved backup, not by a token, not another word');
    ok(tr.w[0][1].account === 'main' && tr.w[0][1].signinAt === 'NOW' && !tr.w[0][1].accountAt && bk.w[0][1].account === 'main', 'portal account: “try now” keeps the account; back to the main one always works');
    ok(srvA.indexOf("if (!isAdmin(who)) return json({ error: 'Only an admin can change the portal connection.' }") < a && /await portalAccountHealth\(\)/.test(srvA) && /const next = \{ \.\.\.old,/.test(srvA), 'portal account: behind the admin check, in the daily report, and kept when the other settings are saved');
    const el2 = (tag, at, ...c) => ({ tag, a: at || {}, c }), tx = (x) => x == null ? '' : typeof x !== 'object' ? String(x) : Array.isArray(x) ? x.map(tx).join(' ') : tx(x.c), btns = (x) => !x || typeof x !== 'object' ? [] : Array.isArray(x) ? x.flatMap(btns) : [...(x.tag === 'button' ? [x] : []), ...btns(x.c)];
    globalThis.__pa = { el: el2, fmtDate: (x) => x, confirm: () => true }; const B = load(app, ['portalAccountBox'], 'const { el, fmtDate, confirm } = globalThis.__pa;\n').portalAccountBox, sent = [], run = (b, x) => sent.push(x); delete globalThis.__pa;
    const dis = B({ account: 'main', health: { ok: false, loggedIn: false, account: 'main', backup: true } }, true, run), b1 = btns(dis); b1[0].a.onclick({}); b1[1].a.onclick({});
    ok(b1.length === 2 && /Use the backup account/.test(tx(b1[0])) && !b1[0].a.disabled && sent[0].account === 'backup' && sent[1].action === 'portal_account' && !('account' in sent[1]) && /refuses it/.test(tx(dis)), 'portal account (Admin): refused → both buttons, each does its own thing');
    { const sw = B({ account: 'backup', health: { ok: false, loggedIn: false, account: 'main', backup: true } }, true, run), sb = btns(sw); ok(!/refuses it/.test(tx(sw)) && /changes within 5 minutes/.test(tx(sw)) && !/primary/.test(sb[0].a.class) && /typeof body\.backup === 'boolean'/.test(srvA) && /\{ \.\.\.h, backup: body\.backup \}/.test(srvA), 'portal account (Admin): just changed → the refusal of the other account is not shown as this one’s; a backup saved during the wait is known'); }
    ok(btns(B({ account: 'main', health: { ok: true, backup: false } }, true, run))[0].a.disabled === true && btns(B({ account: 'main', health: { ok: true, backup: true } }, false, run)).length === 0 && /-Backup/.test(tx(B({ account: 'main', health: {} }, true, run))), 'portal account (Admin): no backup saved → says how; others only read');
    const sp = fs.readFileSync(path.join(root, 'tools/portal-bridge/Set-PortalCredential.ps1'), 'utf8'), st = fs.readFileSync(path.join(root, 'tools/portal-bridge/Start-PortalBridge.ps1'), 'utf8');
    ok(/portal\.cred2\.xml/.test(sp) && /The backup must be another account/.test(sp) && !/Write-Host[^\n]*Password/.test(sp) && /Env:PORTAL_PASS2/.test(st) && /while \(\$true\) \{\r?\n    Set-PortalAccounts/.test(st), 'portal account (PC): typed by a person, stored encrypted, never printed, read again at every start'); }
}

// ---- 12 Dec 2026: a reply came back to the agent who answered last, although that agent was offline ----
// Now: Online / Away / Offline per person (agent.presence events, written only when the status changes); a real reply on a
// ticket whose agent is not there goes to Unassigned, with the reason in the history. Synthetic people and tickets only.
{
  const F = load(app, ['PRESENCE_SINCE', 'PRES_STATES', 'CR_TAG', 'SMO_DOMAIN', 'isSmoAddr', 'mccStatusOnly', 'reopenKind', 'REOPEN_TEXT', 'lastAgentOut', 'isAutoSubject', 'normMid', 'threadKeys', 'setStatus', 'clearCR', 'agentGroupsOf', 'presenceOk', 'agentAway', 'applyEv', 'BIZ_TZ', 'TZ_OFF', 'tzOff', 'bizParts', 'QA_DEFAULT', 'inWorkHours', 'queueAssignee', 'pickAgent']);
  const team = [{ id: 'u-a', name: 'Agent A', active: true }, { id: 'u-b', name: 'Agent B', active: true }, { id: 'u-c', name: 'Agent C', active: false }];
  const P0 = { on: true, since: F.PRESENCE_SINCE, offlineMin: 10, idleMin: 45, awayUnassigns: true, assignOnlineOnly: true };
  const mkS = (presence = P0, extra = {}) => ({ tickets: new Map(), reqs: new Map(), ignored: new Map(), processed: new Set(), mids: new Set(), avail: {}, presence: {}, team, midTicket: new Map(), convTicket: new Map(), outState: new Map(), maxSeq: 0,
    settings: { general: { mailbox: 'chronic@sarwa.life' }, presence, agentGroups: {}, agents: [], ...extra } });
  let k = 0; const ev = (type, t, d, ts, by = 'Someone') => ({ id: 'e' + (++k), ts, by, type, t, d });
  const T0 = '2026-12-12T13:00:00.000Z', at = m => new Date(Date.parse(T0) + m * 60000).toISOString();
  // a ticket with Agent A, answered and Resolved; then (optionally) a status for A; then the client writes again
  const run = ({ presence = P0, status = 'Resolved', agentState, manual = false, group = '', groups, reply = {}, agent = 'Agent A', before = false, S: S0 } = {}) => {
    const S = S0 || mkS(presence); if (groups) S.settings.agentGroups = groups; const base = before ? '2026-12-01T09:00:00.000Z' : T0, b = m => new Date(Date.parse(base) + m * 60000).toISOString();
    F.applyEv(S, ev('ticket.create', null, { no: 'CHR-1', subject: 'Test request', status: 'Open', agent, group, requester: { email: 'client@example.com' } }, b(0)));
    F.applyEv(S, ev('msg.out', 'CHR-1', { text: 'answer' }, b(5), agent));
    F.applyEv(S, ev('update', 'CHR-1', { status }, b(6), agent));
    if (agentState) F.applyEv(S, ev('agent.presence', null, { id: 'u-a', state: agentState, manual, why: manual ? 'set by them' : 'app closed or PC asleep for 10 min' }, b(20), 'System (presence)'));
    F.applyEv(S, ev('msg.in', 'CHR-1', { key: 'k' + k, fromEmail: 'client@example.com', subject: 'Re: Test request', text: 'more info', date: b(30), ...reply }, b(30)));
    return S.tickets.get('CHR-1');
  };
  const t1 = run({ agentState: 'offline' });
  ok(t1.status === 'Open' && t1.agent === '' && t1.unassignedFrom && t1.unassignedFrom.agent === 'Agent A' && /offline/.test(t1.unassignedFrom.why), 'the real fault: a reply on a Resolved ticket whose agent is Offline goes to Unassigned (was: stayed with the agent)');
  ok(t1.timeline.some(x => /^Unassigned: Agent A is offline/.test(x.text)) && t1.timeline.some(x => /^Reopened: client replied/.test(x.text)), 'the history says it was reopened and why it was unassigned');
  ok(run({ agentState: 'online' }).agent === 'Agent A', 'agent Online: the ticket stays with them');
  ok(run({}).agent === 'Agent A', 'status not known yet (no check-in since the switch-on): stays with them, as before');
  ok(run({ agentState: 'away' }).agent === '' && run({ agentState: 'away', presence: { ...P0, awayUnassigns: false } }).agent === 'Agent A', 'Away counts as not there – unless the admin unticked "Away also counts"');
  ok(/set by them/.test(run({ agentState: 'away', manual: true }).unassignedFrom.why), 'Away chosen by the person: the reason says so');
  ok(run({ agentState: 'offline', status: 'Closed' }).agent === '' && run({ agentState: 'offline', status: 'Pending' }).agent === '' && run({ agentState: 'offline', status: 'Open' }).agent === '', 'the same for Closed, Pending and a ticket still Open');
  ok(run({ agent: 'Agent C' }).unassignedFrom.why === 'disabled' && run({ agent: 'Old Name' }).unassignedFrom.why === 'no longer in the team', 'account disabled / person no longer in the team: Unassigned');
  ok(/no longer in the G2 group/.test(run({ group: 'G2', groups: { 'u-a': ['G1'] } }).unassignedFrom.why) && run({ group: 'G1', groups: { 'u-a': ['G1'] } }).agent === 'Agent A' && run({ group: 'G2', groups: {} }).agent === 'Agent A', 'moved to another group: Unassigned; same group or "any group": stays');
  ok(run({ agentState: 'offline', presence: { ...P0, on: false } }).agent === 'Agent A', 'switched off in Admin: stays with the agent, as before');
  ok(run({ agentState: 'offline', before: true }).agent === 'Agent A', 'replies before the switch-on keep their history when the events are folded again');
  ok(run({ agentState: 'offline', reply: { automated: true } }).agent === 'Agent A' && run({ agentState: 'offline', reply: { subject: 'Automatic reply: out of office' } }).agent === 'Agent A' && run({ agentState: 'offline', reply: { fromEmail: 'chronic@sarwa.life' } }).agent === 'Agent A' && run({ agentState: 'offline', reply: { historical: true } }).agent === 'Agent A', 'automatic mail, out-of-office, our own mailbox, history import: never unassign');
  { const S = mkS(); S.team = []; ok(run({ agentState: 'offline', S }).agent === 'Agent A', 'the team list did not load: nothing is unassigned'); }
  { // two replies in a row: one change, one history line
    const S = mkS(); const t = run({ agentState: 'offline', S });
    F.applyEv(S, ev('msg.in', 'CHR-1', { key: 'k2', fromEmail: 'client@example.com', subject: 'Re: Test request', text: 'and one more', date: at(31) }, at(31)));
    ok(t.agent === '' && t.timeline.filter(x => /^Unassigned:/.test(x.text)).length === 1, 'several quick replies: unassigned once');
    // two agents take it at the same moment: the first wins, the second changes nothing
    F.applyEv(S, ev('update', 'CHR-1', { agent: 'Agent B', _claimOf: '' }, at(40), 'Agent B'));
    F.applyEv(S, ev('update', 'CHR-1', { agent: 'Agent A', _claimOf: '' }, at(40.001), 'Agent A'));
    ok(t.agent === 'Agent B' && t.unassignedFrom === null && t.timeline.some(x => /^Agent A wanted to take it – Agent B had it already/.test(x.text)) && !('claimOf' in t), 'two agents take it at once: the first one wins, the history names the other');
    F.applyEv(S, ev('update', 'CHR-1', { agent: 'Agent A' }, at(50), 'Supervisor'));
    ok(t.agent === 'Agent A', 'a deliberate reassignment (no claim) still works');
  }
  { // presence events: only known states; "since" kept while the state does not change
    const S = mkS(); F.applyEv(S, ev('agent.presence', null, { id: 'u-a', state: 'online' }, at(1))); F.applyEv(S, ev('agent.presence', null, { id: 'u-a', state: 'online' }, at(5))); F.applyEv(S, ev('agent.presence', null, { id: 'u-a', state: 'bogus' }, at(6)));
    ok(S.presence['u-a'].state === 'online' && S.presence['u-a'].since === at(1), 'status: unknown values ignored, "since" = when it really changed');
  }
  // new tickets: only people who are Online (Auto-assign On), when the admin keeps that ticked
  ok(F.presenceOk({ presence: P0 }, 'offline') === false && F.presenceOk({ presence: P0 }, 'away') === false && F.presenceOk({ presence: P0 }, 'online') && F.presenceOk({ presence: P0 }, undefined) && F.presenceOk({ presence: { ...P0, assignOnlineOnly: false } }, 'offline') && F.presenceOk({ presence: { ...P0, on: false } }, 'offline'), 'new tickets: Away / Offline skipped; unknown, or the option off: as before');
  { const ag = [{ name: 'Agent A', active: true, avail: true, groups: [], online: false }, { name: 'Agent B', active: true, avail: true, groups: [], online: true }];
    const D = { settings: { agents: ag, hours: { days: [0, 1, 2, 3, 4, 5, 6], start: 0, end: 24 } }, tickets: new Map() };
    ok(F.pickAgent('', D) === 'Agent B' && F.queueAssignee({ id: 'q', assign: { on: true, members: ['Agent A', 'Agent B'], hours: false } }, D, Date.now()).agent === 'Agent B', 'Auto-assign and team queues skip a person who is Offline even with the switch On'); }
  // the database side
  const mig = fs.readFileSync(path.join(root, 'supabase/migrations/20261212090000_agent_presence.sql'), 'utf8');
  ok(/create or replace function public\.presence_sweep\(\)/.test(mig) && /cron\.schedule\('presence_sweep', '\*\/2 \* \* \* \*'/.test(mig) && /revoke all on function public\.presence_sweep\(\) from public, anon, authenticated/.test(mig), 'server: status sweep every 2 minutes, not callable by users');
  ok(/Only the person themselves \(or a Supervisor \/ Admin\) can change their status/.test(mig) && /grant execute on function public\.presence_ping\(boolean\) to authenticated/.test(mig) && !/create policy [^;]* for (insert|update|delete|all)/.test(mig), 'server: a person changes only their own status; the table is written only by the functions');
  ok(/r\.state = 'online' and coalesce\(r\.active_at/.test(mig) && /if r\.state <> 'offline' then v_to := 'offline'/.test(mig), 'server: Away only from Online; Offline written once');
  ok(/async function presenceHealth/.test(srv) && /\+ await presenceHealth\(since\)/.test(srv), 'daily health report: the setting and the status changes of the last 24 h');
  ok(/presence\(\) \{/.test(app) && /\['presence', 'Availability & returns'\]/.test(app) && /emit\('audit', null, \{ what: 'Availability & returns: /.test(app), 'Admin screen "Availability & returns" with an audit line on every change');
  ok(/agent\.presence', null, \{ id: ME\.id, state: 'offline', why: 'signed out' \}/.test(grab(app, 'signOut')), 'signing out = Offline');
}
// ---- 12 Dec 2026: a PSP ticket without its EOB, pending past the close stage: a "Closed automatically" note every 5 minutes
// on every device, the close itself refused (EOB required) ----
{
  const ch = grab(app, 'cycleHousekeeping');
  ok(/!\(isPSP\(t\) && !\(t\.eobs \|\| \[\]\)\.length\) && !refused\.has\(t\.no\) && pendingStage\(t\) === 'close'/.test(ch), 'auto-close leaves out a PSP ticket that has no EOB approval yet');
  ok(ch.indexOf("emit('update', t.no, { status: 'Closed'") > 0 && ch.indexOf("emit('update', t.no, { status: 'Closed'") < ch.indexOf("emit('note', t.no, { html: `Closed automatically"), 'auto-close: the close first, the note only after it was saved');
}

// 12 Dec 2026: security – the bridge token is not an Admin; portal jobs and the automatic close are checked by the database
{
  const srv = fs.readFileSync(path.join(root, 'supabase/functions/portal/index.ts'), 'utf8').replace(/\r\n/g, '\n');
  const pick = (re) => { const m = srv.match(re); if (!m) throw new Error('not found: ' + re); return m[0]; };
  const code = [pick(/const isAdmin = .*\n/), pick(/const isSupervisor = .*\n/), pick(/const WA_APP_ONLY = .*\n/), pick(/const tokenMay = .*\n/)].join('').replace(/\(w: Who \| null\)/g, '(w)').replace(/\(a: string\)/g, '(a)');
  const F = new Function(code + 'return { isAdmin, isSupervisor, tokenMay };')();
  const tok = { kind: 'token' }, testTok = { kind: 'token', admin: true }, admin = { kind: 'user', role: 'admin' }, sup = { kind: 'user', role: 'supervisor' }, agent = { kind: 'user', role: 'agent' };
  ok(!F.isAdmin(tok) && !F.isSupervisor(tok), 'the bridge token is no longer an Admin or Supervisor');
  ok(F.isAdmin(testTok) && F.isSupervisor(testTok), 'a token with the admin mark (TEST project scripts) still is');
  ok(F.isAdmin(admin) && F.isSupervisor(sup) && !F.isAdmin(sup) && !F.isSupervisor(agent), 'people keep their roles');
  for (const a of ['bridge_jobs', 'bridge_job_result', 'bridge_ingest', 'bridge_mcc_known', 'icare_next', 'icare_otp_take', 'wa_next', 'wa_result', 'wa_vote', 'wa_inbound', 'wa_state', 'pc_health'])
    ok(F.tokenMay(a), 'the bridge token may still call ' + a);
  for (const a of ['pc_health_config', 'set_config', 'new_token', 'mail_mode', 'smo_report', 'report_send_now', 'smo_case_close', 'otp_submit', 'otp_config', 'wa_config', 'wa_join', 'wa_send', 'wa_direct', 'psp_import', 'retry', 'status', 'tick', ''])
    ok(!F.tokenMay(a), 'the bridge token is refused for ' + (a || 'an empty action'));
  ok(/who\.kind === 'token' && !who\.admin && !tokenMay\(/.test(srv) && /action: 'token_refused'/.test(srv), 'a refused token call is stopped first and logged');
  ok(/return \{ kind: 'token', admin: s\.admin === true \}/.test(srv) && !/admin: true/.test(srv.slice(srv.indexOf("case 'new_token'"), srv.indexOf("case 'new_token'") + 600)), 'a new token never gets the admin mark');
  // the bridges call nothing outside what the token may do
  for (const b of ['bridge.mjs', 'portal-agent.js', 'icare-bridge.mjs', 'wa-bridge.mjs']) {
    const src = fs.readFileSync(path.join(root, 'tools/portal-bridge', b), 'utf8');
    const calls = [...src.matchAll(/(?:call|api|post)\(\s*'([a-z]+_[a-z_]+)'/g)].map(m => m[1]).concat([...src.matchAll(/action:\s*'([a-z]+_[a-z_]+)'/g)].map(m => m[1]));
    const bad = calls.filter(a => !F.tokenMay(a));
    ok(!bad.length, b + ' calls only token actions' + (bad.length ? ' (not: ' + bad.join(', ') + ')' : ''));
  }
  const mig = fs.readFileSync(path.join(root, 'supabase/migrations/20261212150000_outbox_close_guards.sql'), 'utf8');
  ok(/before insert on public\.portal_outbox/.test(mig) && /portal_links where request_id = new\.request_id and ticket_is_or_merged_into\(ticket, new\.ticket\)/.test(mig) && /mcc_links where request_no = new\.request_id and ticket_is_or_merged_into\(ticket, new\.ticket\)/.test(mig), 'a portal job must be for the request linked to its ticket (or to a ticket merged into it)');
  ok(/type = 'merge' and t = v order by ts desc limit 1/.test(mig) && /for i in 1\.\.6 loop/.test(mig), 'merges are followed (a few levels, no endless loop)');
  ok(/'hd\/portal\/' \|\| new\.id \|\| '\/%'/.test(mig) && /new\.created_by := auth\.uid\(\)/.test(mig) && /'agent', p\.name/.test(mig), 'a portal job carries only its own files and the real sender');
  ok(/if auth\.uid\(\) is null then return new/.test(mig), 'the server is not checked by the outbox guard');
  ok(/v_mcc := coalesce\(new\.job->>'kind', ''\) = 'mcc'/.test(mig), 'a portal job without a kind is still checked (NULL would skip both checks)');
  ok(/v_n < 2/.test(mig) && /new\.d \? '_autoClosed'/.test(mig) && /role in \('admin', 'supervisor'\)/.test(mig), 'the automatic-close marker needs 2 reminders unless a Supervisor / Admin closes');
  const app2 = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  ok(/'hd\/portal\/' \|\| new\.id/.test(mig) && /upPath\('portal', id, atts\.length, f\)/.test(app2) && /`\$\{HD\}\/\$\{dir\}\/\$\{id\}\/\$\{i \+ 1\}_\$\{safeName\(f\.name\)\}`/.test(app2) && /const HD = 'hd';/.test(app2), 'the app uploads reply files where the guard expects them');
  ok(/refused\.add\(t\.no\)/.test(grab(app2, 'cycleHousekeeping')), 'a refused automatic close is not retried in the same session');
}

// 12 Dec 2026: the bridge's "a reply has been waiting 10 minutes" alarm forgets replies that left the queue
{
  const br = fs.readFileSync(path.join(root, 'tools/portal-bridge/bridge.mjs'), 'utf8').replace(/\r\n/g, '\n');
  const i = br.indexOf('async function outboundNow'), body = br.slice(i, br.indexOf('\n}\n', i));
  const prune = body.indexOf("for (const id of Object.keys(firstSeen)) if (!jobs.some((j) => j.id === id)) delete firstSeen[id];");
  ok(prune > body.indexOf("call('bridge_peek'") && prune < body.indexOf('for (const j of jobs)'), 'the bridge forgets replies that are no longer waiting before it counts their age');
  // the same logic on its own: a left-over entry is dropped, a reply still waiting keeps its first-seen time
  const firstSeen = { old: 1, still: 2 }; const jobs = [{ id: 'still' }, { id: 'new' }];
  for (const id of Object.keys(firstSeen)) if (!jobs.some((j) => j.id === id)) delete firstSeen[id];
  for (const j of jobs) firstSeen[j.id] ||= 99;
  ok(!('old' in firstSeen) && firstSeen.still === 2 && firstSeen.new === 99, 'a gone reply is forgotten, a waiting one keeps its age');
  const srv = fs.readFileSync(path.join(root, 'supabase/functions/portal/index.ts'), 'utf8');
  ok(/async function bridgePeek[\s\S]{0,300}\.order\('created_at'\)/.test(srv), 'the peek gives the oldest waiting replies first (so the oldest is always counted)');
}

// 12 Dec 2026: no lost or doubled messages – merge loops, the Outlook copy of our own reply, skipped events, portal Retry
{
  const F = load(app, ['PRESENCE_SINCE', 'PRES_STATES', 'CR_TAG', 'SMO_DOMAIN', 'isSmoAddr', 'mccStatusOnly', 'reopenKind', 'REOPEN_TEXT', 'lastAgentOut', 'isAutoSubject', 'normMid', 'threadKeys', 'setStatus', 'clearCR', 'agentGroupsOf', 'presenceOk', 'agentAway', 'applyEv', 'applyOutState', 'plainKey', 'outlookCopyOf']);
  const mkS = () => ({ tickets: new Map(), reqs: new Map(), ignored: new Map(), processed: new Set(), mids: new Set(), avail: {}, presence: {}, team: [], midTicket: new Map(), convTicket: new Map(), outState: new Map(), maxSeq: 0, settings: { general: { mailbox: 'chronic@sarwa.life' }, presence: { on: false }, agentGroups: {}, agents: [] } });
  let k = 0; const ev = (type, t, d, ts, by = 'Someone') => ({ id: 'x' + (++k), ts, by, type, t, d });
  const T = m => new Date(Date.parse('2026-12-12T09:00:00.000Z') + m * 60000).toISOString();
  { // merge loops
    const S = mkS();
    for (const no of ['CHR-A', 'CHR-B', 'CHR-C']) F.applyEv(S, ev('ticket.create', null, { no, subject: 'Request ' + no, status: 'Open', agent: '', requester: { email: 'c@example.com' } }, T(0)));
    F.applyEv(S, ev('merge', 'CHR-B', { into: 'CHR-A' }, T(1)));
    F.applyEv(S, ev('merge', 'CHR-A', { into: 'CHR-B' }, T(2)));
    const A = S.tickets.get('CHR-A'), B = S.tickets.get('CHR-B');
    ok(B.mergedInto === 'CHR-A' && !A.mergedInto && A.status === 'Open', 'merging back into a ticket merged into this one is ignored (no loop: the request stays open)');
    ok(A.timeline.some(x => /ignored – CHR-B is merged into this ticket/.test(x.text)), 'the ignored merge is in the history');
    F.applyEv(S, ev('merge', 'CHR-C', { into: 'CHR-B' }, T(3)));
    F.applyEv(S, ev('merge', 'CHR-A', { into: 'CHR-C' }, T(4)));
    ok(!S.tickets.get('CHR-A').mergedInto, 'a longer loop (A ← B ← C, then A into C) is ignored too');
    F.applyEv(S, ev('merge', 'CHR-A', { into: 'CHR-A' }, T(5)));
    ok(!S.tickets.get('CHR-A').mergedInto, 'a ticket is never merged into itself');
  }
  ok(/if \(tg\.mergedInto\) return toast\(tn \+ ' is already merged into '/.test(app), 'the merge dialog refuses a primary ticket that is itself merged');
  { // the sent reply's Message-ID
    const S = mkS();
    F.applyEv(S, ev('ticket.create', null, { no: 'CHR-M', subject: 'Medicines', status: 'Open', agent: 'Agent A', requester: { email: 'c@example.com' } }, T(0)));
    F.applyEv(S, ev('msg.out', 'CHR-M', { outId: 'o1', html: '<p>Dear client, your medicines were approved for 3 months.</p>' }, T(1), 'Agent A'));
    F.applyEv(S, ev('out.status', 'CHR-M', { outId: 'o1', status: 'sent', sentAt: T(1.5), mid: '<AbC@mail.example>' }, T(1.5), 'Mail PC'));
    const t = S.tickets.get('CHR-M'), m = t.msgs.find(x => x.outId === 'o1');
    ok(m.sentMid === '<AbC@mail.example>' && S.mids.has('<abc@mail.example>'), 'the Message-ID of a sent reply is kept on it and known as already imported');
    ok(F.outlookCopyOf(t, '<abc@mail.example>', T(30), 'anything'), 'its copy is recognised by the Message-ID, even later than 20 minutes');
    ok(!F.outlookCopyOf(t, '<other@mail.example>', T(5), 'Please also send the lab results'), 'a DIFFERENT email typed in Outlook 4 minutes later is kept (was dropped before)');
    // a reply from before this change (no Message-ID): only within 20 minutes AND with the same text
    const S2 = mkS();
    F.applyEv(S2, ev('ticket.create', null, { no: 'CHR-N', subject: 'Medicines', status: 'Open', agent: '', requester: { email: 'c@example.com' } }, T(0)));
    F.applyEv(S2, ev('msg.out', 'CHR-N', { outId: 'o2', html: '<p>Dear client,&nbsp;your medicines were approved for 3 months.</p>' }, T(1)));
    F.applyEv(S2, ev('out.status', 'CHR-N', { outId: 'o2', status: 'sent', sentAt: T(1) }, T(1)));
    const t2 = S2.tickets.get('CHR-N');
    ok(F.outlookCopyOf(t2, '<x@y>', T(3), 'Dear client, your medicines were approved for 3 months.\n\nRegards'), 'old-style: same text within 20 minutes = our own reply');
    ok(!F.outlookCopyOf(t2, '<x@y>', T(3), 'Hello, a separate question about the card'), 'old-style: a different text within 20 minutes is kept');
    ok(!F.outlookCopyOf(t2, '<x@y>', T(40), 'Dear client, your medicines were approved for 3 months.'), 'old-style: after 20 minutes it is a new email');
  }
  { // skipped events
    const ld = grab(app, 'loadEvents'), gp = grab(app, 'fillSeqGaps');
    ok(/n \+= await fillSeqGaps\(fresh\)/.test(ld) && /STORE\.seqs\.add\(r\.seq\)/.test(ld), 'every load also looks for skipped event numbers');
    ok(/\.gt\('seq', Math\.max\(0, STORE\.maxSeq - 300\)\)\.lte\('seq', STORE\.maxSeq\)/.test(gp) && /\.in\('seq', missing\)/.test(gp) && /< 30000\) return 0/.test(gp), 'the gap check compares the last 300 numbers, at most every 30 s, and loads only the missing ones');
    ok(/STORE\.seqs\.add\(e\.seq\)/.test(app) && /for \(const \[n, e\] of r\.list\) \{ STORE\.events\.set\(n, e\); STORE\.maxSeq = Math\.max\(STORE\.maxSeq, e\.seq \|\| 0\); if \(e\.seq\) STORE\.seqs\.add\(e\.seq\)/.test(app) && /STORE\.seqs\.clear\(\)/.test(app), 'live events and the browser cache count as loaded; a reset clears the list');
  }
  { // portal Retry
    const srv = fs.readFileSync(path.join(root, 'supabase/functions/portal/index.ts'), 'utf8');
    ok(/const triedBefore = \(\+\(row\.job \|\| \{\}\)\.triedBefore \|\| 0\) \+ \(\+row\.attempts \|\| 0\);/.test(srv) && /job: \{ \.\.\.\(row\.job \|\| \{\}\), triedBefore, askedAt: [^}]+\}/.test(srv), 'a portal Retry keeps the number of earlier tries in the job');
    ok(/attempt: \(\+j\.attempts \|\| 0\) \+ \(\+job\.triedBefore \|\| 0\)/.test(srv), 'the bridge gets the real try number (so it re-reads the Timeline before saving again)');
    const br = fs.readFileSync(path.join(root, 'tools/portal-bridge/bridge.mjs'), 'utf8');
    { const a = grab(br, 'submitReply'), b = grab(br, 'submitMcc'); ok([a, b].every((x) => x.indexOf('afterSave(mark, seen.length, job.asked_at, job.saved_unseen, ') > 0 && x.indexOf("next === 'wait'") > 0 && x.indexOf("next === 'wait'") < Math.max(x.indexOf('fillReply('), x.indexOf('apex.submit('))), 'the bridge checks for an earlier saved copy before every save (portal and Call Center)'); }
  }
}

// 12 Dec 2026 (decided with the admin): a NEW email with the subject of an open ticket from the same sender = its own ticket + notes
{
  const T0 = Date.parse('2026-12-10T09:00:00.000Z');
  const open = { no: 'CHR-000500', subject: 'Monthly medicines – member card', status: 'Open', created: new Date(T0).toISOString(), requester: { email: 'hr@client.example' }, msgs: [] };
  const db = { tickets: new Map([[open.no, open]]), midTicket: new Map([['<ours@x>'.replace(/^<|>$/g, ''), open.no]]), convTicket: new Map() };
  globalThis.__DB = db;   // findThread reads the global DB
  const G = load(app, ['normDigits', 'TICKET_RE', 'normMid', 'DAY', 'normSubj', 'emailsIn', 'isReplySubj', 'finalOf', 'familyOf', 'splitQuoted', 'FREE_MAIL', 'domainOf', 'isFreeMail', 'SMO_DOMAIN', 'isSmoAddr', 'isAutomatedMail', 'isAutoIn', 'isAutoSubject', 'bareSubj', 'SHARED_MAIL', 'WEAK_JOIN', 'mailNorm', 'ourMail', 'newPerson', 'oldConv', 'joinPeople', 'senderLevel', 'otherCard', 'findThread'], 'const DB = globalThis.__DB;');
  const base = { fromEmail: 'hr@client.example', date: new Date(T0 + 2 * 86400000).toISOString() };
  const r1 = G.findThread({ ...base, subject: 'Monthly medicines – member card' }, {}, '', 'in', true);
  ok(r1 && r1.hint && r1.hint.no === 'CHR-000500' && !r1.t, 'a new email (no RE:) with the same subject and sender: not added to the open ticket, only a hint to it');
  const r2 = G.findThread({ ...base, subject: 'RE: Monthly medicines – member card' }, {}, '', 'in', true);
  ok(r2 && r2.t === open && r2.how === 'same subject', 'a reply (RE:) with the same subject still joins the open ticket');
  ok(G.findThread({ ...base, subject: 'رد: Monthly medicines – member card' }, {}, '', 'in', true).t === open && G.findThread({ ...base, subject: 'FW: Monthly medicines – member card' }, {}, '', 'in', true).t === open, 'Arabic reply prefix and forwards join too');
  ok(G.findThread({ ...base, subject: 'Monthly medicines – member card', inReplyTo: '<ours@x>' }, {}, '', 'in', true).t === open, 'a reply to one of our emails (reply chain) joins, whatever its subject');
  ok(G.findThread({ ...base, subject: 'Monthly medicines – member card CHR-000500' }, {}, '', 'in', true).t === open, 'the ticket number in the subject: joins');
  ok(G.findThread({ ...base, subject: 'Monthly medicines – member card' }, {}, '', 'in', false).t === open, 'not a live email (history import / recovery): joins as before');
  ok(G.findThread({ ...base, subject: 'Monthly medicines – member card' }, { to: 'hr@client.example' }, '', 'out', false).t === open, 'an email the team sent from Outlook: joins as before');
  ok(G.findThread({ fromEmail: 'other@else.example', date: base.date, subject: 'Monthly medicines – member card' }, {}, '', 'in', true) === null, 'another sender with the same subject: a new ticket, no hint');
  const imp = grab(app, 'importFile');
  ok(/let th = findThread\(email, meta, text, opts\.dir, !opts\.historical && opts\.dir !== 'out'\);/.test(imp) && /const sameAs = th && th\.hint \? th\.hint\.no : ''; if \(sameAs\) th = null;/.test(imp), 'the import passes "live" and turns a hint into a new ticket');
  const cr = app.slice(app.indexOf('if (sameAs) {\n'), app.indexOf('if (sameAs) {\n') + 900);
  ok(/emit\('note', no, \{ auto: true/.test(cr) && /emit\('note', sameAs, \{ auto: true/.test(cr) && /merge this ticket into/.test(cr), 'both tickets get an internal note pointing to the other (suggesting a merge)');
  ok(/if \(!sameAs && !opts\.historical && !opts\.noAck && !isAutomatedMail\(email\)\) await maybeAutoAck/.test(imp), 'no automatic acknowledgement email for such a ticket (the sender already has an open one)');
  delete globalThis.__DB;
}

// 12 Dec 2026: Chronic delivery, phase 1 – monthly cases from the PSP plans, allowed moves the same as the database, scorecard
{
  const F = load(app, ['pad', 'isoOf', 'pspProvKey', 'dlvMonthEnd', 'dlvNextMonth', 'dlvDefaultMonth', 'dlvKey', 'dlvGroupPlans', 'DLV_MOVES', 'DLV_ST', 'DLV_BTN', 'DLV', 'dlvFirst', 'dlvHours', 'dlvAvg', 'dlvScore']);
  // the moves in the app = the moves in the migration
  const mig = fs.readFileSync(path.join(root, 'supabase/migrations/20261213090000_delivery_cases.sql'), 'utf8');
  const dbMoves = new Set([...mig.slice(mig.indexOf('insert into public.dlv_moves'), mig.indexOf('on conflict do nothing')).matchAll(/\('([a-z_]+)', '([a-z_]+)'\)/g)].map(m => m[1] + '>' + m[2]));
  const appMoves = new Set(Object.entries(F.DLV_MOVES).flatMap(([a, L]) => L.map(b => a + '>' + b)));
  ok(dbMoves.size > 40 && dbMoves.size === appMoves.size && [...dbMoves].every(x => appMoves.has(x)), 'the app offers exactly the moves the database allows (' + dbMoves.size + ')');
  const dbStages = (mig.match(/constraint dlv_case_stage check \(stage in \(([^)]+)\)/) || [])[1].match(/'([a-z_]+)'/g).map(x => x.slice(1, -1));
  ok(dbStages.length === Object.keys(F.DLV_ST).length && dbStages.every(x => F.DLV_ST[x] && F.DLV_MOVES[x]), 'every stage of the database has a label and a moves list in the app');
  ok(Object.values(F.DLV_MOVES).flat().every(x => F.DLV_BTN[x]), 'every move has a button label');
  ok(F.dlvMonthEnd('2027-02') === '2027-02-28' && F.dlvMonthEnd('2028-02') === '2028-02-29' && F.dlvNextMonth('2026-12') === '2027-01', 'month end and next month');
  ok(F.dlvDefaultMonth('2026-12-12') === '2026-12' && F.dlvDefaultMonth('2026-12-20') === '2026-12', 'the board opens on the current month (each member’s cycle starts on their own day)');
  const P = (id, member, provider, due, extra = {}) => ({ p: { id, member, member_name: 'Test ' + member, provider, medicine: 'Med ' + id, qty: 1, qty_type: 'Box', status: 'active', ...extra }, N: { due } });
  const rows = [P(1, 'TST-1', 'Pharmacy A', '2027-01-05'), P(2, 'TST-1', 'pharmacy  a', '2027-01-20', { rx_until: '2027-02-10' }), P(3, 'TST-1', 'Pharmacy B', '2027-01-07'),
    P(4, 'TST-2', 'Pharmacy A', '2027-02-03'), P(5, 'TST-3', 'Pharmacy A', '2026-12-28', { end_date: '2027-01-31' }), P(6, 'TST-4', 'Pharmacy A', '2027-01-10', {}), P(7, 'TST-5', 'Pharmacy A', '2027-01-10', { end_date: '2027-04-30' })];
  rows[5].p.status = 'paused';
  const G = F.dlvGroupPlans(rows, '2027-01');
  const one = G.find(c => c.member === 'TST-1' && /a$/i.test(c.provider));
  ok(G.length === 4 && one && one.items.length === 2 && one.plan_ids.join() === '1,2' && one.cycle === '2027-01-01', 'one case per member and provider (same provider written differently = one case)');
  ok(!G.some(c => c.member === 'TST-2') && !G.some(c => c.member === 'TST-4'), 'not due in the month / not active: no case');
  ok(G.find(c => c.member === 'TST-3').items[0].late === true && one.items.every(i => !i.late), 'a medicine already past its due date is marked');
  ok(one.renewals.length === 1 && one.renewals[0].kind === 'rx' && G.find(c => c.member === 'TST-3').renewals[0].kind === 'approval' && !G.find(c => c.member === 'TST-5').renewals.length, 'renewals one cycle ahead: Rx / approval ending by the end of next month');
  ok(F.dlvGroupPlans(rows, '2027-01', new Set([F.dlvKey('TST-1', 'PHARMACY A')])).length === 3, 'Prepare again: existing cases are left alone');
  // 27 Dec 2026: the medicine's GlobeMed code goes with it into the case (the approval pull works by the exact code only)
  { const C = F.dlvGroupPlans([P(1, 'TST-9', 'Pharmacy A', '2027-01-05', { item_code: ' humir4 ' }), P(2, 'TST-9', 'Pharmacy A', '2027-01-06')], '2027-01')[0].items;
    ok(C[0].med_code === 'HUMIR4' && !('med_code' in C[1]), 'PSP code: the case item carries the plan’s code; without one nothing is invented');
    let O = null; try { O = load(app, ['normDigits', 'medNorm', 'pspBrand', 'pspCodeOf', 'pspOwnCodes', 'pspCodeState']); } catch { }
    const plan = (medicine, item_code) => ({ member: '1', medicine, item_code }), gm = [{ member: '1', med_code: 'HUMIR3', med_desc: 'HUMIRA Inj 40 mg 1 amp', last_dist: '2026-10-02' }, { member: '1', med_code: 'PANAD1', med_desc: 'PANADOL 500 MG', last_dist: '2026-12-01' }, { member: '2', med_code: 'HUMIR9', med_desc: 'HUMIRA X', last_dist: '2026-12-01' }],
      ic = [{ member: '1', code: 'HUMIR2', item: 'HUMIR2-HUMIRA Inj 40MG/0.4ML 2 amp(Box)', date: '2026-12-03' }, { member: '1', code: 'HUMIR2', item: 'HUMIR2-HUMIRA Inj 40MG/0.4ML 2 amp(Box)', date: '2026-11-03' }];
    const own = O ? O.pspOwnCodes(plan('HUMIRA Inj 40MG/0.4ML 2 amp'), gm, ic) : [];
    ok(own.length === 2 && own[0].code === 'HUMIR2' && own[0].ic === '2026-12-03' && own[1].code === 'HUMIR3' && own[1].gm === '2026-10-02' && !own.some((x) => /PANAD|HUMIR9/.test(x.code)), 'PSP code: only what THIS member had of this medicine, the newest first');
    ok(O && O.pspCodeState(plan('HUMIRA', ''), own) === 'none' && O.pspCodeState(plan('HUMIRA', 'HUMIR4'), own) === 'other' && O.pspCodeState(plan('HUMIRA', 'humir3'), own) === '' && O.pspCodeState(plan('HUMIRA', 'HUMIR4'), []) === '', 'PSP code: missing / another code than the member ever had → a person looks; nothing to compare with → no alarm');
    const link = app.slice(app.indexOf("pfilter === 'link'"), app.indexOf("pfilter === 'link'") + 5200);
    ok(/await pspLinkSave\(p, sel\.value\)/.test(link) && /const twin = /.test(link) && /PSP_LINK\.has\(p\.id\)/.test(link) && !/for \(const p of n\)/.test(link) && /opt\('', '— choose —', ''\)/.test(link), 'PSP code: saved on the one plan that was confirmed, never on every plan with that name, and nothing is chosen in advance');
    { const dlg = grab(app, 'pspPlanDialog'), val = grab(app, 'pspFromValidation'); ok(/f\.item_code\.value = m \? c\.code : ''/.test(dlg) && /setCode\(\{ med_code: c\.code/.test(dlg) && /item_code: null \}\)/.test(val), 'PSP code: opening a plan or a validated request never fills a code from the name'); }
    { const calls = [], mk = (rows) => { const q = { update: (v) => (calls.push(['set', v.item_code]), q), eq: (c, v) => (calls.push([c, v]), q), or: (v) => (calls.push(['or', v]), q), select: async () => ({ data: rows }) }; return { from: () => q }; }; const S = (rows) => new Function('SB', grab(app, 'pspLinkSave') + '\nreturn pspLinkSave;')(mk(rows));
      const y = await S([{ id: 1 }])({ id: 1, item_code: null }, 'A1'), n = await S([])({ id: 2, item_code: 'OLD' }, 'A2'); ok(y === true && n === false && calls.some((c) => c[0] === 'or' && /is\.null/.test(c[1])) && calls.some((c) => c[0] === 'item_code' && c[1] === 'OLD'), 'PSP code: a code somebody else saved meanwhile is not overwritten'); }
    { const B = load(app, ['pspKey', 'pspProvKey', 'pspItemKey', 'pspPlanItemKey', 'pspMedian', 'pspBench']), pl = { 1: { item_code: 'X1', medicine: 'MED X', provider: 'P' }, 2: { medicine: 'med x', provider: 'P' }, 3: { item_code: 'Y1', medicine: 'MED Y', provider: 'P' }, 4: { item_code: 'Y2', medicine: 'MED Y', provider: 'P' }, 5: { medicine: 'MED Y', provider: 'P' } }, iss = [1, 2, 3, 4, 5].map((id) => ({ id, p: id, qty: 1, issue_date: '2026-12-01' })), M = B.pspBench(iss, new Map(iss.map((i) => [i.id, { total_claimed: 10 }])), (i) => pl[i.p]);
      ok(M.size === 4 && M.get('c:X1').n === 2 && M.get('m:med x') === M.get('c:X1') && M.get('c:X1').best && M.get('m:med y').n === 1, 'PSP code: linking one plan does not split the prices of a medicine; a name with two codes is not merged'); }
    { const g1 = path.join(root, 'supabase/migrations/20261231410000_globemed_day_uncoded.sql'), q1 = fs.existsSync(g1) ? fs.readFileSync(g1, 'utf8') : '', ms = fs.readFileSync(path.join(root, 'supabase/functions/member/index.ts'), 'utf8'); ok(/coalesce\(u->>'med_code', ''\) = ''/.test(q1) && /coded\.length === its\.length \? coded : \[\]/.test(ms), 'PSP code: the dispense day of a partly coded case looks at all medicines (database and member page)'); }
    ok(/no GlobeMed code/.test(app.slice(app.indexOf('async function dlvPrepareDialog'), app.indexOf('/* ---- Chronic Delivery v2, step 1'))), 'PSP code: Prepare says how many medicines have no code, before the cases are made'); }
  // scorecard from the history
  F.DLV.events = new Map([[1, [{ to_stage: 'at_provider', at: '2027-01-02T08:00:00Z' }, { to_stage: 'received', at: '2027-01-02T10:00:00Z' }, { to_stage: 'ready', at: '2027-01-03T10:00:00Z' }, { to_stage: 'delivered', at: '2027-01-04T10:00:00Z' }]],
    [2, [{ to_stage: 'at_provider', at: '2027-01-02T08:00:00Z' }, { to_stage: 'received', at: '2027-01-02T12:00:00Z' }, { to_stage: 'item_missing', at: '2027-01-03T08:00:00Z' }, { to_stage: 'ready', at: '2027-01-05T12:00:00Z' }, { to_stage: 'delivered', at: '2027-01-08T10:00:00Z' }]]]);
  const S = F.dlvScore([{ id: 1, provider: 'Pharmacy A', slot_date: '2027-01-05', rating: 5 }, { id: 2, provider: 'pharmacy a', slot_date: '2027-01-06', rating: 2 }])[0];
  ok(S.cases.length === 2 && S.recvH === 3 && S.onTimePct === 50 && S.missing === 1 && S.rating === 3.5 && Math.round(S.deliverH) === 98, 'scorecard: hours to receive, on time, missing items, rating');
  const ui = grab(app, 'dlvView') + grab(app, 'dlvCaseDialog') + grab(app, 'dlvPrepareDialog');
  ok(!/portalCall|wa_send|wa_member|SB\.rpc|outbox/.test(ui + grab(app, 'dlvDetailsDialog') + grab(app, 'dlvMissingDialog')), 'the delivery screens send nothing to a member or a provider (phase 1)');
  ok(/if \(!isMgr\(\)\) return toast/.test(grab(app, 'dlvPrepareDialog')) && /filter\(s => s !== 'cancelled' \|\| isMgr\(\)\)/.test(grab(app, 'dlvCaseDialog')), 'only a Supervisor / Senior / Admin prepares a cycle or cancels a case');
  ok(/B\.forEach\(b => \{ b\.disabled = true; \}\)/.test(grab(app, 'dlvCaseDialog')) && /day\.value < pspToday\(\)/.test(grab(app, 'dlvDetailsDialog')), 'buttons locked while saving; no delivery day in the past');
  // the page returns { el, update } like pspView / smoView – a bare element left the page blank in the app (12 Dec 2026)
  ok(/\n  return \{ el: root, update: /.test(grab(app, 'dlvView')) && /\n  return \{ el: root, update: /.test(grab(app, 'pspView')) && /delivery: dlvView/.test(app), 'the Delivery page returns the app\'s page shape { el, update }');
  ok(/no delete policy/.test(mig) && !/for delete/.test(mig) && /security definer/.test(mig.slice(mig.indexOf('dlv_case_log()'))), 'no delete on the delivery tables; the history is written by the database only');
}

// 12 Dec 2026: Chronic delivery, phase 2 – the pharmacy portal (provider.html + the server function `provider`)
{
  const { stripTypeScriptTypes } = await import('node:module');
  const fnSrc = fs.readFileSync(path.join(root, 'supabase/functions/provider/index.ts'), 'utf8');
  const js = stripTypeScriptTypes(fnSrc).replace(/^export /gm, '');
  const V = load(js, ['VISIBLE', 'ADDRESS_FROM', 'BULK_TO', 'provKey', 'normPhone', 'maskPhone', 'firstName', 'chosenItems', 'apprOurs', 'apprHere', 'view', 'stats', 'hexBytes', 'passHash', 'tempPassword', 'passwordProblem']);
  const P = load(app, ['pspProvKey', 'dlvpNormPhone', 'dlvpPassText', 'DLV_MOVES']);
  const mig2 = fs.readFileSync(path.join(root, 'supabase/migrations/20261213120000_provider_passwords.sql'), 'utf8');
  const mig = fs.readFileSync(path.join(root, 'supabase/migrations/20261214090000_provider_portal.sql'), 'utf8');
  const page = fs.readFileSync(path.join(root, 'provider.html'), 'utf8');
  for (const t of ['Pharmacy  A', 'صيدلية العزبي - فرع 1', 'El-Ezaby (Nasr City)', '  seif   ']) ok(V.provKey(t) === P.pspProvKey(t), 'the server matches provider names like the app: ' + t);
  ok(mig.includes("'[^a-z0-9؀-ۿ]+'"), 'the database matches provider names the same way (dlv_prov_key)');
  ok(V.normPhone('01012345678') === '01012345678' && V.normPhone('+20 101 234 5678') === '01012345678' && V.normPhone('٠١٠١٢٣٤٥٦٧٨') === '01012345678' && V.normPhone('0201012345678') === '' && V.normPhone('0123') === '' && V.normPhone('01312345678') === '',
    'mobile numbers: +20 / Arabic digits accepted, anything not 01[0125]xxxxxxxx refused');
  ok(['01012345678', '+201012345678', '١٠١٢٣٤٥٦٧٨'].every(x => P.dlvpNormPhone(x) === V.normPhone(x)), 'the team screen checks numbers like the server');
  ok(V.maskPhone('01012345678') === '010•••••678' && V.firstName('  Test Member Name ') === 'Test', 'the pharmacy sees the first name and a masked number');
  const C = { id: 1, cycle: '2027-01-01', stage: 'preparing', stage_at: 'x', member_name: 'Test Member', mobile: '01012345678', items: [{ medicine: 'Test med', qty: 1, qty_type: 'Box', due: '2027-01-05', plan_id: 9 }],
    destination: 'home', address: 'Test street 1', map_link: 'https://maps.example/x', receiver: 'Test R', receiver_phone: '01111111111', missing: [], rating: null, note: 'team only', holder: 'Test holder', member: 'TST-1' };
  const before = V.view(C, { delivers: true }), atReady = V.view({ ...C, stage: 'ready' }, { delivers: true }), noDel = V.view({ ...C, stage: 'ready' }, { delivers: false });
  ok(!('address' in before) && !('full_phone' in before) && before.phone === '010•••••678', 'before "Ready": no address, no full number');
  ok(atReady.address === 'Test street 1' && atReady.full_phone === '01012345678', 'from "Ready" on, a delivering pharmacy sees the address and number');
  ok(!('address' in noDel), 'a pharmacy that does not deliver never sees the address');
  ok(atReady.card === 'TST-1' && atReady.full_name === 'Test Member' && !JSON.stringify(atReady).includes('Test holder') && !JSON.stringify(atReady).includes('team only') && !('due' in atReady.items[0]), '(21h) the pharmacy gets the card number and full name, never the policy holder or the team note');
  ok(!V.VISIBLE.some(x => ['prepared', 'offered', 'no_reply', 'call_list', 'agreed', 'not_needed', 'details_confirmed'].includes(x)), 'cases before "Sent to the provider" are not shown to the pharmacy');
  // the moves of the portal: allowed by the database, and inside the pharmacy list of dlv_provider_step
  const stepAllowed = (mig.match(/array\['received', 'preparing', 'item_missing', 'ready', 'dispensed', 'out_for_delivery', 'delivered', 'delivery_failed'\]/) || [''])[0].match(/'([a-z_]+)'/g).map(x => x.slice(1, -1));
  const NEXT = new Function(page.match(/const NEXT = \{[\s\S]*?\};/)[0] + ' return NEXT;')();
  const pageMoves = Object.entries(NEXT).flatMap(([a, L]) => L.map(m => [a, m[0] === 'upload' ? 'dispensed' : m[0]]));   // 19 Dec: "upload" = dispensed
  ok(pageMoves.length > 10 && pageMoves.every(([a, b]) => (P.DLV_MOVES[a] || []).includes(b) && stepAllowed.includes(b)), 'every button of the portal is a move the database allows a pharmacy');
  ok(V.BULK_TO.every(x => stepAllowed.includes(x)) && !V.BULK_TO.includes('delivered'), 'select-many moves are pharmacy moves (never "delivered")');
  ok(/revoke all on function public\.dlv_provider_step[^;]+from public, anon, authenticated/.test(mig) && /grant execute on function public\.dlv_provider_step[^;]+to service_role/.test(mig), 'only the server function can make a pharmacy step');
  ok(!/policy[^;]+on public\.dlv_portal_(code|session)/.test(mig) && !/for delete/.test(mig), 'codes and sessions: no access except the server; no delete anywhere');
  ok(/not \(dlv_prov_key\(c\.provider\) = any \(pv\.match_keys\)\)/.test(mig) && /from dlv_provider where id = p_provider and active/.test(mig), 'a step checks the case belongs to that pharmacy and the pharmacy is active');
  ok(/current_setting\('dlv\.actor', true\)/.test(mig) && /perform set_config\('dlv\.actor', ''/.test(mig), 'the history names the pharmacy for a portal step');
  // 13 Dec 2026: sign in with the mobile number + a password (the one-time codes are gone)
  const T1 = Array.from({ length: 40 }, () => V.tempPassword());
  ok(T1.every(x => x.length === 10 && /\d/.test(x) && /[a-z]/i.test(x) && !/[01OoIl]/.test(x)) && new Set(T1).size === 40, 'temporary passwords: 10 characters, letters and digits, no look-alikes (0/O, 1/l/I), never repeated');
  ok(V.passwordProblem('short', '01012345678', '') && V.passwordProblem('01012345678', '01012345678', '') && V.passwordProblem('x01012345678', '01012345678', '') && V.passwordProblem('abcdefgh9', '01012345678', 'abcdefgh9')
    && V.passwordProblem('aaaaaaaa', '01012345678', '') && V.passwordProblem('12345678', '01012345678', '') && V.passwordProblem('Password1', '01012345678', '') && !V.passwordProblem('Nile-pharmacy-7', '01012345678', 'Tmp9xYz23k'),
    'the pharmacy’s own password: 8+ characters, not the mobile number, not the old one, not a trivial one');
  const h1 = await V.passHash('Nile-pharmacy-7', 'ab'.repeat(16), 1000), h2 = await V.passHash('Nile-pharmacy-7', 'cd'.repeat(16), 1000);
  ok(/^[0-9a-f]{64}$/.test(h1) && h1 === await V.passHash('Nile-pharmacy-7', 'ab'.repeat(16), 1000) && h1 !== h2 && h1 !== await V.passHash('nile-pharmacy-7', 'ab'.repeat(16), 1000), 'passwords are kept as salted PBKDF2 (same password + other salt = other hash)');
  ok(/PBKDF2_ITER = 100000/.test(fnSrc) && /pass_hash: await passHash\(pw, salt, PBKDF2_ITER\)/.test(fnSrc) && /pass_hash: await passHash\(nw, salt, PBKDF2_ITER\)/.test(fnSrc) && /token_hash: await sha256\(token\)/.test(fnSrc)
    && !/insert\(\{[^}]*password:/.test(fnSrc) && /sameHex\(/.test(fnSrc), 'passwords and tokens are stored as hashes only (100 000 rounds), compared in constant time');
  ok(/if \(!acc\) \{ await passHash\(pw, '00'\.repeat\(16\), PBKDF2_ITER\);[^\n]*return bad\(\); \}/.test(fnSrc) && /'رقم الموبايل أو كلمة السر غير صحيح'/.test(fnSrc), 'an unknown number and a wrong password get the same answer and take the same time');
  ok(/MAX_FAILS = 5, LOCK_MIN = 15/.test(fnSrc) && /lock = fails >= MAX_FAILS/.test(fnSrc) && /\(refused \|\| 0\) >= 200/.test(fnSrc), '5 wrong passwords lock the number for 15 minutes; 200 refused sign-ins an hour stop all sign-ins');
  ok(/the same answer for every number/.test(fnSrc) && /c15 \|\| 0\) >= 3/.test(fnSrc) && fnSrc.indexOf("if (!(await portalOn()))") < fnSrc.indexOf("a === 'forgot'") && fnSrc.indexOf("a === 'forgot'") < fnSrc.indexOf("a === 'login'"), '"forgot password" gives one answer for every number (3 / 15 min); the portal switch is checked before any sign-in');
  ok(fnSrc.indexOf('if (acc.must_change) return json(') > 0 && fnSrc.indexOf('if (acc.must_change) return json(') < fnSrc.indexOf("a === 'cases'") && fnSrc.indexOf("a === 'change_password'") < fnSrc.indexOf('if (acc.must_change) return json('), 'with a temporary password the pharmacy can only choose its own password');
  ok(/revoked_by: me\.name \+ ' \(new password\)'/.test(fnSrc) && /\.neq\('id', s\.id\)/.test(fnSrc), 'a new password signs that number out everywhere; changing it signs out the other devices');
  ok(!/team_code|'verify'|sixDigits/.test(fnSrc), 'the one-time codes are gone');
  ok(/enable row level security/.test(mig2) && !/create policy/.test(mig2) && !/for delete/.test(mig2) && /phone ~ '\^01\[0125\]\[0-9\]\{8\}\$'/.test(mig2), 'sign-in accounts: no access except the server, one valid mobile number each, no delete');
  ok(!/sendMail|smtp|fetch\(/.test(fnSrc) && (fnSrc.match(/from\('wa_outbox'\)\.insert\(/g) || []).length === 3 && /insert\(\{ kind: 'pharmacy', purpose: 'portal_password'/.test(fnSrc) && /text: pwWhatsAppText\(phone\)/.test(fnSrc)
    && /purpose: 'dlv_dispensed', ref: 'dlv:' \+ c\.id \+ ':dispensed'/.test(fnSrc) && /purpose: 'dlv_delivered', ref: 'dlv:' \+ c\.id \+ ':delivered'/.test(fnSrc) && /purpose: 'dlv_rating', ref: 'dlv:' \+ c\.id \+ ':rating'/.test(fnSrc),
    'the portal server sends no email and calls nothing outside; its messages (the password, and since 19 Dec the member’s dispensed / delivered / rating) are queued like every other WhatsApp');
  // 13 Dec 2026: passwords by WhatsApp (approved by the user)
  const V2 = load(js, ['PW_MASK', 'PORTAL_URL', 'pwWhatsAppText']);
  const wt = V2.pwWhatsAppText('01012345678');
  ok(wt.includes(V2.PW_MASK) && wt.includes('01012345678') && wt.includes(V2.PORTAL_URL) && /ثروة لايف للتأمين/.test(wt) && !/ساروا/.test(wt) && V2.PORTAL_URL === 'https://mohamedmedhat18.github.io/sarwa-chronic/provider.html', 'the WhatsApp text: link, user name, the company name – and only a mask where the password goes');
  ok(/if \(pc\.waSend !== true\) fail\(/.test(fnSrc) && /if \(!wa\.on\) fail\(/.test(fnSrc) && /if \(!p\.active\) fail\(/.test(fnSrc) && /\.eq\('kind', 'pharmacy'\)\.eq\('chat_id', chatOf\(phone\)\)\.in\('status', \['queued', 'sending'\]\)/.test(fnSrc) && />= wa\.perHour/.test(fnSrc) && />= wa\.perDay/.test(fnSrc),
    'a password WhatsApp only with both switches on, for an active pharmacy’s own number, never two at once, inside the WhatsApp limits');
  ok(/if \(pc\.waSend === true && pv && pv\.active\)/.test(fnSrc) && fnSrc.indexOf("a === 'forgot'") < fnSrc.indexOf("queuePassword(pv, phone, 'the pharmacy (forgot password)'"), '"forgot password" sends a WhatsApp password by itself – only to a number of an active pharmacy (same answer for every number)');
  ok(/viaTemp = sameHex\(await passHash\(pw, acc\.temp_salt, acc\.temp_iter\), acc\.temp_hash\)/.test(fnSrc) && /new Date\(acc\.temp_until\)\.getTime\(\) > Date\.now\(\)/.test(fnSrc) && /if \(!mainOk && !viaTemp\)/.test(fnSrc), 'the WhatsApp password works next to the current one for its 60 minutes – asking for one never locks a pharmacy out');
  const ptSrc = fs.readFileSync(path.join(root, 'supabase/functions/portal/index.ts'), 'utf8');
  ok(ptSrc.includes("const DLV_PW_MASK = '" + V2.PW_MASK + "'") && /pc\.waSend !== true/.test(ptSrc) && /status: 'cancelled', error: 'not sent: ' \+ why/.test(ptSrc), 'the hand-over checks the switches, the pharmacy and the number again and cancels otherwise');
  ok(ptSrc.indexOf("if (u && r.kind === 'pharmacy') { try { text = await dlvPwForJob(r); }") > ptSrc.indexOf("const { data: u } = await (r.taken_at ? q.eq('taken_at', r.taken_at) : q)") && /temp_until: new Date\(Date\.now\(\) \+ 60 \* 60000\)/.test(ptSrc) && /temp_hash: await dlvPwHash\(pw, salt, 100000\)/.test(ptSrc),
    'the password is made only after the PC took the job, kept as a hash for 60 minutes, never written to the queue');
  ok(/what: 'password sent by WhatsApp'/.test(ptSrc) && /what: 'password WhatsApp failed'/.test(ptSrc) && /WhatsApp passwords \(/.test(ptSrc), 'sent / failed password messages are in the portal log and the health report');
  const mig3 = fs.readFileSync(path.join(root, 'supabase/migrations/20261213150000_provider_whatsapp.sql'), 'utf8');
  ok(/check \(kind in \('psp', 'test', 'member', 'ticket', 'pharmacy'\)\)/.test(mig3) && !/drop table|delete from|drop column/i.test(mig3), 'the queue accepts pharmacy messages; every earlier kind is kept; nothing removed');
  ok(/\['admin', 'supervisor', 'senior'\]\.includes\(me\.role\)/.test(fnSrc), 'only a Supervisor / Senior / Admin uses the team actions');
  const S2 = V.stats([{ id: 1, cycle: '2027-01-01', slot_date: '2027-01-05', rating: 4, stage: 'delivered' }, { id: 2, cycle: '2027-01-01', slot_date: '2027-01-04', rating: null, stage: 'ready' }],
    [{ case_id: 1, to_stage: 'at_provider', at: '2027-01-02T08:00:00Z' }, { case_id: 1, to_stage: 'ready', at: '2027-01-02T14:00:00Z' }, { case_id: 1, to_stage: 'delivered', at: '2027-01-05T10:00:00Z' },
     { case_id: 2, to_stage: 'at_provider', at: '2027-01-02T08:00:00Z' }, { case_id: 2, to_stage: 'item_missing', at: '2027-01-02T09:00:00Z' }, { case_id: 2, to_stage: 'ready', at: '2027-01-03T08:00:00Z' }], '2027-01-06');
  ok(S2.cases === 2 && S2.delivered === 1 && S2.onTimePct === 100 && S2.missingPct === 50 && S2.rating === 4 && S2.prepH === 15, 'the pharmacy numbers: preparing hours, on time, missing items, rating');
  // the page: no member data in the address bar, nothing written as HTML, the live project only
  ok(!/innerHTML|insertAdjacentHTML|document\.write/.test(page) && !/[?&](phone|code|token)=/.test(page), 'the portal writes no HTML from data and puts nothing in the address bar');
  ok(page.match(/url: '([^']+)'/)[1] === app.match(/const SUPA = \{ url: '([^']+)'/)[1], 'the portal talks to the same project as the app');
  ok(/<meta name="robots" content="noindex, nofollow">/.test(page) && /<meta name="referrer" content="no-referrer">/.test(page), 'the portal is not indexed and sends no referrer');
  const txt = P.dlvpPassText('01012345678', 'Tmp9xYz23k', 'https://example.test/provider.html');
  ok(/01012345678/.test(txt) && /Tmp9xYz23k/.test(txt) && /https:\/\/example\.test\/provider\.html/.test(txt) && /ثروة لايف للتأمين/.test(txt) && !/ساروا/.test(txt), 'the password message: link, user name, temporary password, the company name');
  const adm = grab(app, 'dlvPortalAdmin');
  ok(/isAdm \? el\('button'/.test(adm) && /save\('dlvPortal'/.test(adm) && /if \(!isMgr\(\)\) return toast/.test(grab(app, 'dlvpPassDialog')), 'the portal switch is Admin only; passwords are set by a Supervisor / Senior / Admin');
  ok(/The pharmacy is off: it cannot sign in/.test(grab(app, 'dlvpPassDialog')) && /'cannot sign in'/.test(adm) && /'Switch on'\)/.test(adm) && /Switch the pharmacy on \(it is off and cannot sign in\)/.test(grab(app, 'dlvpSendDialog')) && /off – switch it on \(Edit\)/.test(adm), 'a pharmacy that is off says so (13 Dec: the test pharmacy was off and the screen did not say why)');
  ok(/pwInput\(t\('pw'\), 'pharmacy-code'\)/.test(page) && !/one-time-code|'verify'|request_code/.test(page) && /j\.must_change\) \{ changePw\(true/.test(page), 'the portal: number + password, a temporary password must be changed first');
  ok(/\['dlvportal', 'Pharmacy portal'\]/.test(app) && /dlvportal\(\) \{ return dlvPortalAdmin\(save\); \}/.test(app), 'Admin › Pharmacy portal is listed');
  const dlvpBlock = app.slice(app.indexOf('const DLVP_URL = () =>'), app.indexOf('function pspAdmin(save) {'));
  ok(!/[^v]pspT\(/.test(dlvpBlock.replace(/const dlvpT = [^\n]+/, '')) && /dlvpT\(\['Pharmacy'/.test(dlvpBlock), 'the Admin screen builds table rows (a list of cells is not a row – the cells ran together)');
  ok(/host\.replaceChildren\(\.\.\.\[[\s\S]*\]\.filter\(Boolean\)\)/.test(dlvpBlock), 'no empty part reaches the screen as the word "null"');
  const portalFn = fs.readFileSync(path.join(root, 'supabase/functions/portal/index.ts'), 'utf8');
  ok(/await dlvHealthLine\(now\)/.test(portalFn) && /Pharmacy portal: <b>/.test(portalFn) && /password request\(s\) waiting/.test(portalFn) && /number\(s\) locked for wrong passwords/.test(portalFn), 'the daily health report has the Chronic delivery and pharmacy portal lines');
}
// 14 Dec 2026 – CHR-002508: Gmail sent 9 pictures as Google Drive links (no attachments); the ticket showed broken icons only
{
  const A = load(app, ['GD_FILE_RE', 'gdLinks']);
  const ID = 'B'.repeat(33), m = { links: ['https://drive.google.com/file/d/' + ID, 'https://drive.google.com/open?id=' + ID, 'https://contoso.sharepoint.com/:i:/g/x', 'https://drive.google.com/drive/folders/' + ID] };
  ok(A.gdLinks(m).length === 2, 'the app tells Google Drive FILE links from OneDrive / folder links');
  const srv2 = fs.readFileSync(path.join(root, 'supabase/functions/portal/index.ts'), 'utf8');
  ok(/const ids = \[\.\.\.new Set\(\(\(\(ev as any\)\.d \|\| \{\}\)\.links \|\| \[\]\)\.map\(gdFileId\)/.test(srv2) && !/body\.links/.test(grab(srv2, 'cloudFetch')), 'the server takes the links from the saved email only – never a link sent by the browser');
  const gdf = srv2.slice(srv2.indexOf('async function gdFetch('), srv2.indexOf('async function cloudCfg('));
  ok(/redirect: 'manual'/.test(gdf) && /!GD_HOST\.test\(to\.hostname\)/.test(gdf) && /CLOUD_MAX = 25 \* 1048576/.test(srv2) && /cloudMagicOk\(mime, bytes\)/.test(gdf), 'downloads only from Google’s servers, at most 25 MB, and the file must really be what it says');
  ok(/if \(!who \|\| who\.kind !== 'user'\) return \{ error: 'Sign in first'/.test(grab(srv2, 'cloudFetch')) && /\(await cloudCfg\(\)\)\.on === false/.test(grab(srv2, 'cloudFetch')), 'only signed-in users, and the Admin switch stops it');
  ok(/'\/gd_' \+ tag \+ '_'/.test(grab(srv2, 'cloudFetch')) && /upsert: true/.test(grab(srv2, 'cloudFetch')), 'the same Drive file always gets the same place – fetching twice never makes two copies');
  ok(/insertEv\('Google Drive', 'att\.add', no, \{ msg, atts: saved, source: 'drive' \}\)/.test(srv2) && /insertEv\('Google Drive', 'att\.cloud'/.test(srv2) && /action: 'cloud_fetch'/.test(srv2) && /Files sent as Google Drive links: fetching/.test(srv2), 'saved files, the result, the audit log and the daily health report line');
  ok(!/sendMail|wa_outbox|smtp/i.test(grab(srv2, 'cloudFetch') + gdf), 'nothing is sent to anyone (no email, no WhatsApp)');
  ok((app.match(/cloudAuto\([^)]*await emit\('msg\.in'/g) || []).length === 3, 'every new email (new ticket, reply, resumed) starts the fetch');
  ok(/if \(ev && d && !d\.historical && gdLinks\(d\)\.length\)/.test(app), 'the history import never fetches');
  ok(/img\[src\^="https:\/\/drive-thirdparty\.googleusercontent\.com\/"\]/.test(grab(app, 'origDoc')), 'the Drive file icons are no longer broken pictures in the original view');
  const cb = grab(app, 'cloudBox');
  ok(/'⚠ ' \+ head/.test(cb) && /Try again/.test(cb) && /Copy a request to attach the files/.test(cb) && /navigator\.clipboard\.writeText\(CLOUD_ASK_AR\)/.test(cb) && !/emit\('msg\.out'|portalCall\(\{ action: 'reply/.test(cb), 'a file that needs permission: warning, Try again, a request the agent copies – never sent automatically');
  ok(/ثروة لايف للتأمين/.test(load(app, ['CLOUD_ASK_AR']).CLOUD_ASK_AR) && !/ساروا/.test(load(app, ['CLOUD_ASK_AR']).CLOUD_ASK_AR), 'the request carries the company name ثروة لايف للتأمين');
  ok(/case 'att\.cloud':/.test(app) && /save\('cloudFiles', \{ on: !on \}\)/.test(app), 'the result shows in the ticket and the switch is in Admin › General');
  ok(/t\.msgs\.map\(m => \(m\.atts \? m\.atts\.length : 0\) \+ \(m\.cloud \? '~' \+ m\.cloud\.at : ''\)\)/.test(app), 'an open ticket redraws when files are added to an email (no reload needed)');
  ok(/a\.via === 'forwarded' \? ' · forwarded' : a\.via \? ' · ' \+ a\.via : ''/.test(app), 'a file from a Drive link says so (not "forwarded")');
}
// 14 Dec 2026: Chronic Delivery v2, step 1 – New cycle from the GlobeMed files: who is contacted, excluded (why), needs a person
{
  const F = load(app, ['pad', 'isoOf', 'dmy', 'normDigits', 'phoneLocal', 'limitKind', 'chronicLimit', 'dlvMonthEnd', 'dlvNextMonth', 'DLV_FRESH_DAYS', 'DLV_SOON_DAYS', 'DLV_RUN_MAX', 'DLV_OUT', 'DLV_PERSON', 'DLV_ITEM', 'dlvAddDays', 'dlvPrexKind', 'dlvUsedUp', 'dlvItemState', 'dlvEvalMember', 'dlvChunks']);
  const NOW = Date.parse('2026-12-14T10:00:00Z'), E = '2026-12';
  const line = (code, x = {}) => ({ member: '9000001', med_code: code, med_desc: 'TEST MED ' + code, qty: 1, qty_type: 'Box', monthly: 1, status: 'Ready to be dispensed', cov_start: '2026-06-01', cov_end: '2027-06-30', last_dist: '2026-12-01', provider: 'TEST PHARMACY', ...x });
  const lim = (aml, chronic, extra = []) => [{ level: 'AML', desc: 'Annual Maximum Limit', limit: 100000, used: 100000 - aml, balance: aml },
    ...(chronic == null ? [] : [{ level: 'Disease Related Condition', desc: 'Combined DRC Limitation for: • Chronic related conditions - Egypt • Pre-existing conditions - Egypt', limit: 20000, used: 20000 - chronic, balance: chronic }]), ...extra];
  const read = (limits, x = {}) => ({ d: { admin: { name: 'TEST MEMBER', mobile: '01000000001', ...(x.admin || {}) }, limits }, read_at: x.at || '2026-12-13T20:00:00Z' });
  const M = (x = {}) => ({ member: '9000001', lines: [line('A'), line('B')], icare: read(lim(50000, 8000)), mobile: '01000000001', hasCase: false, contractExpiry: '2027-06-30', ...x });
  const ev = (m, C = E) => F.dlvEvalMember(m, C, E, NOW);
  let r = ev(M());
  ok(r.bucket === 'go' && r.items.length === 2 && r.items.every(i => i.state === 'available') && !r.out.length && !r.person.length, 'a member with limits left, a mobile and items ready this month → will be contacted');
  ok(r.checks.aml === 50000 && r.checks.chronic === 8000 && r.checks.readAt, 'the limits used for the decision are kept with the case');
  // exclusions – never contacted
  ok(ev(M({ icare: read(lim(0, 8000)) })).out.includes('aml'), 'AML used up → excluded');
  ok(ev(M({ icare: read(lim(-5, 8000)) })).bucket === 'out', 'AML below zero → excluded');
  ok(ev(M({ icare: read(lim(50000, 0)) })).out.includes('chronic'), 'Chronic & Pre-existing limit used up → excluded');
  const prex = (b, desc = 'Prescription Medicine') => lim(50000, 8000, [{ level: 'Sub Category', desc, limit: 5000, used: 5000 - b, balance: b }]);
  ok(ev(M({ icare: read(prex(0)) })).out.includes('prex') && ev(M({ icare: read(prex(10)) })).bucket === 'go', 'Prescription Medicine sub-limit used up → excluded; some left → contacted');
  r = ev(M({ icare: read(prex(0, 'Prescription Medicine/Acute')) }));
  ok(r.bucket === 'person' && r.person.includes('prex_acute') && !r.out.includes('prex'), 'the “/Acute” prescription limit used up → a person checks (not excluded automatically)');
  ok(F.dlvPrexKind({ level: 'Disease Related Condition', desc: 'Mental / Psychiatric related conditions (Prescription Medicine)' }) === '', 'a DRC line that mentions Prescription Medicine is not the prescription sub-limit');
  ok(ev(M({ icare: read(lim(50000, 8000), { admin: { blacklistDate: '01/12/2026' } }) })).out.includes('blacklisted'), 'blacklisted in i-CARE → excluded');
  ok(ev(M({ contractExpiry: '2026-11-29' })).out.includes('contract_ended') && ev(M({ contractExpiry: '2026-11-30' })).person.includes('renewal'), 'contract ended before the month → excluded; ending the day before → a person checks the renewal');
  r = ev(M({ contractExpiry: '2026-12-20' })); ok(r.bucket === 'go' && r.warn.some(w => /Contract ends 20\/12\/2026/.test(w)), 'contract ending during the month → contacted, with a warning');
  ok(ev(M({ hasCase: true })).out.includes('has_case'), 'already has a case this month → not twice');
  r = ev(M({ lines: [line('A', { status: 'Totally dispensed' }), line('B', { status: 'Totally dispensed' })] }));
  ok(r.bucket === 'out' && r.out.includes('dispensed') && r.later.every(i => i.state === 'dispensed'), 'everything already dispensed this month → not now (offer next cycle)');
  r = ev(M({ lines: [line('A', { status: 'Totally dispensed' }), line('B', { status: 'Totally dispensed' })] }), '2027-01');
  ok(r.bucket === 'go' && r.items.length === 2, 'the same member for next month’s cycle → contacted (dispensed in December, due in January)');
  r = ev(M({ lines: [line('A', { status: 'Totally dispensed' }), line('B')] }));
  ok(r.bucket === 'go' && r.items.length === 1 && r.items[0].med_code === 'B' && r.later[0].state === 'dispensed', 'one item dispensed, one not → only the one still due is offered');
  ok(ev(M({ lines: [line('A', { cov_end: '2026-11-30' })] })).out.includes('nothing_due'), 'approval ended → nothing due → excluded');
  r = ev(M({ lines: [line('A', { cov_start: '2027-01-05' }), line('B')] }));
  ok(r.items.length === 1 && r.later[0].state === 'not_due', 'an item that starts next month is shown as “starts later”, not offered');
  ok(ev(M({ lines: [line('A', { last_dist: '2026-11-01' })] })).out.includes('nothing_due'), 'a medicine missing from the newest file is not offered (stopped)');
  r = ev(M({ lines: [line('A', { cov_end: '2027-01-20' })] }));
  ok(r.items[0].ends_soon && r.warn.some(w => /approval ends 20\/01\/2027/.test(w)) && r.bucket === 'go', 'approval ending within 45 days of the month → contacted, flagged for renewal');
  ok(!ev(M({ lines: [line('A', { cov_end: '2027-03-31' })] })).items[0].ends_soon, 'approval ending later → no flag');
  // needs a person
  ok(ev(M({ icare: null })).person.includes('no_read'), 'never read in i-CARE → needs a person (can be read tonight)');
  ok(ev(M({ icare: null, notFound: true })).person.includes('notfound'), 'not found in i-CARE → needs a person');
  ok(ev(M({ icare: read(lim(50000, 8000), { at: '2026-12-01T10:00:00Z' }) })).person.includes('stale'), 'limits read more than 7 days ago → needs a person (read again)');
  ok(ev(M({ icare: read(lim(0, 8000), { at: '2026-12-01T10:00:00Z' }) })).bucket === 'out', 'an old read that already shows a used-up limit still excludes');
  ok(ev(M({ mobile: '' })).person.includes('no_mobile') && ev(M({ mobile: '0123' })).person.includes('no_mobile') && ev(M({ mobile: '+20 100 000 0001' })).bucket === 'go', 'no valid Egyptian mobile → needs a person; +20 numbers are understood');
  r = ev(M({ lines: [line('A', { status: 'Partially dispensed' })] }));
  ok(r.bucket === 'person' && r.person.includes('partial') && r.items[0].state === 'partial', 'partially dispensed this month → a person checks the quantity');
  ok(ev(M({ icare: null, hasCase: true })).bucket === 'out', 'an exclusion wins over “needs a person”');
  ok(ev(M({ icare: read([{ level: 'Sub Category', desc: 'Doctors Visit', balance: 0 }]) })).warn.some(w => /No AML or chronic limit/.test(w)), 'no AML / chronic line in the read → warned');
  ok(Object.keys(F.DLV_OUT).length === 10 && Object.keys(F.DLV_PERSON).length === 7 && Object.values(F.DLV_ITEM).length === 6, 'every reason has a plain label');
  ok(F.dlvChunks([1, 2, 3, 4, 5], 2).map(x => x.length).join() === '2,2,1', 'requests in chunks');
  // the screen and the database
  const dlg = grab(app, 'dlvCycleDialog'), ld = grab(app, 'dlvCycleLoad');
  ok(/if \(!isMgr\(\)\) return toast/.test(dlg) && /DLV_RUN_MAX/.test(ld) && /tooMany/.test(dlg), 'only a Supervisor / Senior / Admin; at most 3,000 members a run');
  ok(!/portalCall|wa_outbox|wa_send|sendMail|msg\.out/.test(dlg + ld), 'the New cycle sends nothing to a member or a provider');
  ok(/from\('dlv_run'\)\.insert/.test(dlg) && /excluded: res\.R\.filter\(r => r\.e\.bucket !== 'go' && !go\.includes\(r\)\)/.test(dlg) && /run_id: run\.id/.test(dlg) && /source: 'globemed'/.test(dlg), 'every run is kept: the selection, the counts, every exclusion with its reason; each case points to its run');
  ok(/dlv_case_one\|duplicate/.test(dlg) && /\.eq\('cycle', C \+ '-01'\)/.test(ld), 'a member who already has a case is skipped, and a race never makes a second case');
  ok(/disabled: \(!n && !m\) \|\| busy/.test(dlg) && /busy = true; e\.target\.disabled = true/.test(dlg), 'the Confirm button cannot create twice');
  ok(/SB\.rpc\('dlv_icare_ask'/.test(dlg) && !/icare_queue'\)\.insert/.test(dlg), 'i-CARE reads are asked through the database function (night reads), never written to i-CARE');
  const mg = fs.readFileSync(path.join(root, 'supabase/migrations/20261214100000_delivery_cycle_select.sql'), 'utf8');
  ok(/if not public\.is_psp_mgr\(\) then raise exception/.test(mg) && /select '', m,/.test(mg) && /limit 500/.test(mg) && /on conflict do nothing/.test(mg), 'dlv_icare_ask: managers only, night reads (no ticket), at most 500, one waiting job per member');
  ok(/for insert to authenticated with check \(public\.is_psp_mgr\(\) and created_by = auth\.uid\(\)\)/.test(mg) && !/for (update|delete)/.test(mg), 'dlv_run: managers add their own runs; no change or delete');
  ok(/check \(source in \('psp', 'globemed'\)\)/.test(mg), 'a case says where it came from');
  const srv3 = fs.readFileSync(path.join(root, 'supabase/functions/portal/index.ts'), 'utf8');
  ok((srv3.match(/admin: icareKeep\(admin\)/g) || []).length === 2 && /mobile: \/\^01\[0125\]\\d\{8\}\$\/\.test\(mob\) \? mob : ''/.test(grab(srv3, 'icareKeep')), 'each member’s latest i-CARE read keeps the i-CARE mobile and the blacklisting (night and ticket reads)');
  ok(/'＋ New cycle'/.test(app) && /'From PSP register'/.test(app), 'both ways to start a cycle are on the Delivery page');
}
// 15 Dec 2026: Chronic Delivery v2, step 2 – the WhatsApp offer, the branded PDF and the member's page (m.html + the function `member`)
{
  const { stripTypeScriptTypes } = await import('node:module');
  const ts = (src, names) => load(stripTypeScriptTypes(names.map((n) => grab(src, n)).join('\n')), names);
  const memSrc = fs.readFileSync(path.join(root, 'supabase/functions/member/index.ts'), 'utf8').replace(/^export /gm, '');
  const M = ts(memSrc, ['OPEN_STAGES', 'MAX_OPENS', 'MAX_ANSWERS', 'SELF_REASONS', 'DEFAULT_WINDOWS', 'DEFAULT_AREAS', 'HELP', 'areasOf', 'MONTHS_AR', 'monthAr', 'firstName', 'maskCard', 'normPhone', 'cairoToday', 'addDays', 'monthEnd', 'nextSameDay', 'closedOf', 'cycleSpan', 'offerDays', 'MAP_RE', 'clean', 'checkAnswer', 'viewOf']);
  const srvP = fs.readFileSync(path.join(root, 'supabase/functions/portal/index.ts'), 'utf8');
  const O = ts(srvP, ['CO_AR_SRV', 'DLV_PAGE', 'DLV_LOGO', 'DLV_HELP_WA', 'DLV_HELP_MAIL', 'DLV_MONTHS_AR', 'dlvMonthAr', 'dlvDmy', 'dlvPeriodAr', 'dlvOfferText', 'dlvEsc', 'dlvPdfHtml']);
  const A2 = load(app, ['DLV_OFFER_STAGES', 'DLV_OFFER_DEFAULT', 'dlvOfferState', 'dlvOfferSplit']);
  const R = load(app, ['DLV_REASONS', 'DLV_WINDOWS']);
  const mig = fs.readFileSync(path.join(root, 'supabase/migrations/20261215090000_delivery_member_page.sql'), 'utf8');
  const page = fs.readFileSync(path.join(root, 'm.html'), 'utf8'), wb2 = fs.readFileSync(path.join(root, 'tools/portal-bridge/wa-bridge.mjs'), 'utf8');
  const wd = (d) => new Date(d + 'T00:00:00Z').getUTCDay();
  // the days a member may choose
  let D = M.offerDays('2027-01-01', '2026-12-15');
  ok(D[0] === '2027-01-02' && D[D.length - 1] === '2027-01-31' && D.every((d) => d.startsWith('2027-01') && wd(d) !== 5), 'next month: from the 1st (not a Friday) to the last day, no Fridays');
  D = M.offerDays('2026-12-01', '2026-12-15');
  ok(D[0] === '2026-12-17' && !D.includes('2026-12-16') && D.every((d) => d <= '2026-12-31'), 'this month: from today + 2 days (time for the pharmacy), never a past day');
  ok(M.offerDays('2026-12-01', '2026-12-15', { leadDays: 5, closedDays: [] }).length === 12 && M.offerDays('2026-12-01', '2026-12-15', { leadDays: 99 })[0] === '2026-12-26', 'lead days and closed weekdays come from Admin (lead at most 10; 25 Dec is a Friday)');
  ok(M.offerDays('2026-12-01', '2026-12-30', { leadDays: 3 }).length === 0, 'too late in the month → no day offered (the page says to contact the team)');
  ok(M.cairoToday(new Date('2026-12-14T22:30:00Z')) === '2026-12-15', 'today is the Cairo date');
  // the member's answer – checked on the server
  const C = { items: [{ medicine: 'TESTMED A' }, { medicine: 'TESTMED B' }, { medicine: 'TESTMED C' }] }, W = M.DEFAULT_WINDOWS, DD = ['2027-01-04', '2027-01-05'];
  const good = { choice: 'delivery', items: [0, 2], slot_date: '2027-01-04', slot_window: W[0], destination: 'home', address: '12 Test Street, Building 3, Flat 8' };
  let a = M.checkAnswer(good, C, DD, W);
  ok(a.ok && a.value.items.join() === '0,2' && a.value.destination === 'home', 'a full delivery answer is accepted');
  ok(M.checkAnswer({ ...good, items: [5, -1, 'x', 1, 1] }, C, DD, W).value.items.join() === '1', 'item numbers outside the case / repeated are dropped');
  ok(!M.checkAnswer({ ...good, items: [9] }, C, DD, W).ok, 'no real item chosen → refused');
  ok(!M.checkAnswer({ ...good, slot_date: '2027-01-08' }, C, DD, W).ok && !M.checkAnswer({ ...good, slot_window: '22:00–23:00' }, C, DD, W).ok, 'a day / time window that is not offered → refused');
  ok(!M.checkAnswer({ ...good, destination: 'moon' }, C, DD, W).ok, 'an unknown place → refused');
  ok(M.checkAnswer({ ...good, address: 'Maadi' }, C, DD, W).ok && M.checkAnswer({ ...good, address: '', map_link: 'https://maps.google.com/?q=30.05,31.24' }, C, DD, W).ok, 'a short address or only a map pin is accepted');
  ok(M.checkAnswer({ ...good, address: '', area: 'maadi' }, C, DD, W).value.address === 'maadi' && !M.checkAnswer({ ...good, address: '' }, C, DD, W).ok, '21f: no address → the area stands in (the case still needs an address or pin); neither → refused');
  ok(!/العنوان بالتفصيل/.test(fs.readFileSync(path.join(root, 'm.html'), 'utf8')) && /'العنوان \(اختياري\)'/.test(fs.readFileSync(path.join(root, 'm.html'), 'utf8')), '21f: the member page does not ask for a detailed address');
  for (const bad of ['javascript:alert(1)', 'http://maps.google.com/?q=1,2', 'https://evil.example/maps.google.com', 'https://maps.google.com.evil.io/x'])
    ok(!M.checkAnswer({ ...good, map_link: bad }, C, DD, W).ok, 'only Google Maps links are kept: ' + bad);
  ok(M.checkAnswer({ ...good, map_link: 'https://maps.app.goo.gl/AbC123' }, C, DD, W).ok, 'a shared Google Maps short link is accepted');
  ok(!M.checkAnswer({ ...good, receiver_phone: '123' }, C, DD, W).ok && M.checkAnswer({ ...good, receiver_phone: '٠١٠٠٠٠٠٠٠٠١' }, C, DD, W).value.receiver_phone === '01000000001', 'the receiver’s mobile is checked (Arabic digits work)');
  ok(M.checkAnswer({ ...good, address: '<b>12 Test Street</b> flat 8' }, C, DD, W).value.address.indexOf('<') < 0, 'no markup is kept from the page');
  ok(!M.checkAnswer({ choice: 'self' }, C, DD, W).ok && M.checkAnswer({ choice: 'self', reason: 'travelling' }, C, DD, W).ok && !M.checkAnswer({ choice: 'self', reason: 'nonsense' }, C, DD, W).ok, '“I collect it myself” needs a known reason');
  ok(!M.checkAnswer({ choice: 'maybe' }, C, DD, W).ok, 'an unknown choice → refused');
  ok(M.SELF_REASONS.every((k) => k in R.DLV_REASONS), 'every reason on the page has a label on the board');
  ok(M.DEFAULT_WINDOWS.join() === R.DLV_WINDOWS.join(), 'the page offers the same time windows as the board');
  // what the page shows
  const CASE = { stage: 'offered', member: '99990012345', member_name: 'TEST MEMBER ONE', mobile: '01000000001', cycle: '2027-01-01', items: [{ medicine: 'TESTMED A', qty: 1, qty_type: 'Box', ends_soon: true, cov_end: '2027-01-20' }], address: 'Old address' };
  let v = M.viewOf(CASE, DD, W), js = JSON.stringify(v);
  ok(v.first === 'TEST' && v.card === '•••2345' && v.month === 'يناير 2027' && !v.locked, 'the page shows the first name, the masked card and the month');
  ok(!js.includes('99990012345') && !js.includes('01000000001') && !js.includes('MEMBER ONE') && !js.includes('Old address'), 'the page never gets the full card, the mobile, the full name or an earlier address');
  ok(v.items[0].ends === '2027-01-20' && v.answer === null, 'an approval ending soon is shown; no answer yet');
  v = M.viewOf({ ...CASE, stage: 'at_provider' }, DD, W); ok(v.locked && v.days.length === 0, 'with the pharmacy → read-only (no days to choose)');
  v = M.viewOf({ ...CASE, stage: 'details_confirmed', decision: 'agreed', answer_via: 'page', delivery_code: '0420', chosen: [0], slot_date: '2027-01-04', address: 'Test address 12' }, DD, W);
  ok(v.answer.choice === 'delivery' && v.answer.code === '0420' && v.answer.address === 'Test address 12', 'after answering, the member sees their own answer and the delivery code');
  v = M.viewOf({ ...CASE, stage: 'not_needed', decision: 'not_needed', answer_via: 'page', delivery_code: '0420', not_needed_reason: 'self' }, DD, W);
  ok(v.answer.choice === 'self' && v.answer.code === null, '“collect it myself” → no delivery code shown');
  // the WhatsApp text
  const link = 'https://mohamedmedhat18.github.io/sarwa-chronic/m.html#' + 'A'.repeat(43);
  let t = O.dlvOfferText({ ...CASE, items: [...CASE.items, { medicine: 'TESTMED B' }] }, link, false);
  ok(t.includes('أهلاً وسهلاً TEST') && !t.includes('MEMBER ONE') && !t.includes('99990012345'), 'the message uses the first name only, never the card');
  ok(t.includes(O.CO_AR_SRV) && O.CO_AR_SRV === 'ثروة لايف للتأمين' && !t.includes('ساروا'), 'signed ثروة لايف للتأمين');
  ok(t.includes(link) && t.includes('من غير مشوار ولا انتظار في الصيدلية') && t.endsWith('صحتك ورعايتك تهمّنا 💙\nفريق رعاية الأمراض المزمنة – ثروة لايف للتأمين') && !/تصرفه بنفسك|القرار في الآخر/.test(t), 'the closing: delivery as the easier way, signed by the Chronic Care team (20 Dec)');
  ok(!t.includes('مجاناً') && O.dlvOfferText(CASE, link, true).includes('مجاناً'), '“free” only when Admin says delivery is free');
  ok(/بتنتهي يوم 20\/01\/2027/.test(t) && /صنفين/.test(t), 'an approval ending soon is mentioned; the item count is in words');
  ok(t.length < 1024, 'the text fits under the card (WhatsApp caption limit)');
  // the branded PDF page
  const h = O.dlvPdfHtml({ name: 'TEST MEMBER ONE', card: '•••2345', monthAr: 'يناير 2027', link, items: [{ medicine: '<script>x</script>TESTMED', qty: 1, qty_type: 'Box', cov_end: '2027-01-20', ends_soon: true }, { medicine: 'TESTMED B' }] });
  ok(!h.includes('<script>x') && h.includes('&lt;script&gt;'), 'the PDF page escapes every value');
  ok(h.includes(O.DLV_LOGO) && h.includes('ثروة لايف للتأمين') && h.includes(O.DLV_HELP_WA) && O.DLV_HELP_WA === '01011990539' && h.includes('Chronic@sarwa.life') && !h.includes('01008033327') && !h.includes('ساروا'), 'the PDF has the logo, ثروة لايف للتأمين and the help line (WhatsApp 01011990539 + Chronic@sarwa.life)');
  ok((h.match(/<tr><td class="n">/g) || []).length === 2 && h.includes('20/01/2027') && h.includes('dir="rtl"'), 'one row per item, the approval end date, right-to-left');
  const offerFn = grab(srvP, 'dlvOffer');
  ok(/card: String\(c\.member \|\| ''\)\.length > 4 \? '•••' \+ String\(c\.member\)\.slice\(-4\)/.test(offerFn), 'the PDF gets the masked card only');
  ok(/isSupervisor\(who\) \|\| who\.role === 'senior'/.test(offerFn) && /cfg\.on !== true/.test(offerFn) && /cfg\.testOnly !== false/.test(offerFn), 'offers: Supervisor / Senior / Admin only, the Admin switch, test numbers only by default');
  ok(/eq\('ref', 'dlv:' \+ c\.id \+ ':offer'\)\.in\('status', \['queued', 'sending'\]\)/.test(offerFn) && /wa_outbox_dlv_open on public\.wa_outbox \(ref\) where status in \('queued', 'sending'\)/.test(mig), 'never two offers waiting for one case (checked and a unique index)');
  ok(/await sha256\(token\)/.test(offerFn) && !/token_hash: token/.test(offerFn) && /token_hash\s+text not null unique/.test(mig), 'only the SHA-256 of the link is stored');
  const next = srvP.slice(srvP.indexOf("case 'wa_next'"), srvP.indexOf("case 'wa_joined'"));
  ok(/DLV_MEMBER_PURPOSES\.includes\(r\.purpose\)\) \{ const why = await dlvOfferCheck\(r\)/.test(next) && next.indexOf('dlvOfferCheck') < next.indexOf("update({ status: 'sending'"), 'the PC gets an offer or reminder only after the switch, the test numbers, the case and the link are checked again');
  const chk = grab(srvP, 'dlvOfferCheck');
  ok(/revoked_at/.test(chk) && /\['offered', 'no_reply', 'call_list'\]/.test(chk), 'a newer link or a case that moved on cancels a waiting offer');
  ok(/dlvOfferHealth\(now\)/.test(srvP) && /Member offers: <b>/.test(grab(srvP, 'dlvOfferHealth')), 'member offers have a line in the daily health report');
  // the database
  ok(/revoke all on public\.dlv_link from anon/.test(mig) && /for select to authenticated using \(public\.is_member\(\)\)/.test(mig) && !/on public\.dlv_link for (insert|update|delete)/.test(mig), 'links: the team reads them, only the server writes them');
  for (const f of ['dlv_offer_open', 'dlv_member_answer', 'dlv_offer_status']) ok(new RegExp('revoke all on function public\\.' + f + '\\([^)]*\\) from public, anon, authenticated').test(mig), f + ' cannot be called from a browser');
  ok(/set_config\('dlv\.actor', 'Member \(page\)', true\)/.test(mig) && (mig.match(/set_config\('dlv\.actor', '', true\)/g) || []).length === 3, 'the history says “Member (page)”; the name is cleared again');
  ok(!/function public\.dlv_case_log/.test(mig), 'the history trigger of 14 Dec stays as it is');
  ok(/check \(destination in \('home', 'work', 'other'\)\)/.test(mig) && /if c\.stage not in \('prepared', 'offered', 'no_reply', 'call_list', 'agreed', 'not_needed', 'details_confirmed'\) then raise exception 'locked'/.test(mig), '“other place” allowed; no change once the case is with the pharmacy');
  ok(M.OPEN_STAGES.join() === 'prepared,offered,no_reply,call_list,agreed,not_needed,details_confirmed', 'the page and the database lock at the same stages');
  // the Chronic PC makes the PDF
  const h2p = grab(wb2, 'htmlToPdf'), so = grab(wb2, 'sendOne');
  ok(/setJavaScriptEnabled\(false\)/.test(h2p) && /finally \{ await page\.close\(\)/.test(h2p), 'the PDF is made in a tab with scripts off, closed afterwards');
  ok(so.indexOf('htmlToPdf') > 0 && so.indexOf('htmlToPdf') < so.indexOf('client.sendMessage'), 'the PDF is made before anything is sent (a failure sends nothing)');
  // the board
  const tn = ['01000000001'], mk = (x) => ({ id: 1, stage: 'prepared', mobile: '01000000001', items: [{ medicine: 'TESTMED A' }], ...x });
  let sp = A2.dlvOfferSplit([mk(), mk({ id: 2, mobile: '01000000002' }), mk({ id: 3, mobile: '' }), mk({ id: 4, items: [] }), mk({ id: 5, stage: 'at_provider' }), mk({ id: 6, offer_status: 'queued' })], A2.DLV_OFFER_DEFAULT, tn);
  ok(sp.go.map((c) => c.id).join() === '1' && sp.left['not a test number (test numbers only)'].length === 1 && sp.left['no valid mobile'].length === 1 && sp.left['no items'].length === 1 && sp.left['an offer is already waiting'].length === 1, 'Send offers: test numbers only, a mobile, items, nothing waiting – a case with the pharmacy is not listed');
  sp = A2.dlvOfferSplit([mk(), mk({ id: 2, mobile: '201000000002' })], { ...A2.DLV_OFFER_DEFAULT, testOnly: false }, tn); ok(sp.go.length === 2, 'real members only after Admin allows it');
  ok(A2.dlvOfferSplit([mk({ mobile: '01000000002' })], A2.DLV_OFFER_DEFAULT, null).go.length === 1, 'a Senior (no test-number list) leaves the test-number check to the server');
  ok(A2.DLV_OFFER_DEFAULT.on === false && A2.DLV_OFFER_DEFAULT.testOnly === true && A2.DLV_OFFER_DEFAULT.free === false, 'member offers start off, test numbers only, not “free”');
  ok(A2.dlvOfferState({ offer_status: 'sent' }).cls === 'p-ok' && A2.dlvOfferState({ offer_status: 'failed: x' }).cls === 'p-over' && A2.dlvOfferState({}) === null, 'the offer state shows on the case');
  ok(/\}, 'Send offers'\)/.test(app) && /host, \.\.\.dlvCarrierAdmin\(save\), \.\.\.dlvOfferAdmin\(save\)[,\]]/.test(app) && /save\('dlvOffer'/.test(app), 'Send offers on the board; the switches in Admin › Pharmacy portal (saved as team settings, with their history)');
  // the page
  ok(/<meta name="referrer" content="no-referrer">/.test(page) && /noindex, nofollow/.test(page) && !/service_role/.test(page), 'the member page: no referrer, not indexed, no secret key');
  ok(page.includes('ثروة لايف للتأمين') && !page.includes('ساروا') && page.includes('01011990539') && page.includes('Chronic@sarwa.life') && !page.includes('01008033327'), 'the page is signed ثروة لايف للتأمين with the help line 01011990539 + Chronic@sarwa.life');
  ok(/location\.hash/.test(page) && /\^\[A-Za-z0-9_-\]\{32,64\}\$/.test(page) && !/localStorage/.test(page), 'the link token is read from the part after # and never stored in the browser');
  ok(M.SELF_REASONS.every((k) => page.includes("['" + k + "'")), 'the page offers exactly the reasons the server accepts');
}
// 14 Dec 2026: P1 speed – colleagues' changes added one by one, the packed browser cache, the speed report
{
  // catchUp: new events after the newest one in DB are added one by one; an older one or a team setting rebuilds everything
  const env = 'let applied = [], folds = 0; const STORE = { pend: [] }, SPEED = { full: 0, inc: 0, incMs: 0 }; let DB = null;' +
    'function applyEv(S, e) { applied.push(e.id); } function fold() { folds++; STORE.pend.length = 0; return { lastKey: "2026-12-14T10:00:00.000Z|z", rebuilt: folds }; }';
  const K = new Function(env + ['evKey', 'FULL_FOLD_TYPES', 'splitAway', 'dbApply', 'catchUp'].map((n) => grab(app, n)).join('\n') +
    '\nreturn { evKey, catchUp, get DB() { return DB; }, STORE, get applied() { return applied; }, get folds() { return folds; } };')();
  const ev = (ts, id, type = 'update') => ({ id, ts, type, t: 'CHR-1', d: {} });
  K.catchUp(); ok(K.folds === 1 && K.DB.rebuilt === 1, 'no DB yet → one full build');
  K.STORE.pend.push(ev('2026-12-14T10:00:05.000Z', 'b'), ev('2026-12-14T10:00:01.000Z', 'a'));
  K.catchUp(); ok(K.folds === 1 && K.applied.join() === 'a,b' && K.DB.lastKey === '2026-12-14T10:00:05.000Z|b', 'newer events are added one by one, in time order – no rebuild');
  K.STORE.pend.push(ev('2026-12-14T09:59:00.000Z', 'late')); K.catchUp();
  ok(K.folds === 2 && !K.applied.includes('late'), 'an event older than the newest in DB (late / out of order) → full rebuild, as before');
  K.STORE.pend.push(ev('2026-12-14T10:01:00.000Z', 's', 'settings')); K.catchUp(); ok(K.folds === 3, 'a team setting → full rebuild (agents, groups)');
  K.STORE.pend.push(ev('2026-12-14T10:02:00.000Z', 'p', 'agent.presence')); K.catchUp(); ok(K.folds === 4, 'availability / presence → full rebuild');
  const n0 = K.applied.length; K.catchUp(); ok(K.folds === 4 && K.applied.length === n0, 'nothing new → nothing done');
  ok(K.evKey(ev('2026-12-14T10:00:00.000Z', 'a')) < K.evKey(ev('2026-12-14T10:00:00.000Z', 'b')), 'same second: the id decides the order (as in fold)');
  // every place that loaded events and rebuilt now catches up; our own changes and views use the same one-by-one path
  ok(!/if \(await loadEvents\(\)\) DB = fold\(\)/.test(app) && (app.match(/if \(await loadEvents\(\)\) catchUp\(\)/g) || []).length === 7, 'after loading events: catch up (7 places), never a blind full rebuild');
  ok(/if \(FULL_FOLD_TYPES\.has\(type\)\) DB = fold\(\); else dbApply\(e\);/.test(grab(app, 'emit')) && /STORE\.events\.set\(id, e\); dbApply\(e\);/.test(grab(app, 'logView')), 'own changes and views keep DB.lastKey');
  ok(/STORE\.pend\.push\(e\); refoldSoon\(\)/.test(app) && /catchUp\(\); scheduleRender\(\); updateBadges\(\)/.test(grab(app, 'refoldSoon')), 'a live event from a colleague is queued and caught up');
  ok(/S\.lastKey = evs\.length \? evKey\(evs\[evs\.length - 1\]\) : ''/.test(grab(app, 'fold')) && /STORE\.pend\.length = 0/.test(grab(app, 'fold')), 'a full rebuild records the newest event and empties the queue');
  // the packed cache
  const idb = app.slice(app.indexOf('const IDB = {'), app.indexOf('const HD = '));
  ok(/this\.db\.transaction\(\['kv', 'ev'\], 'readwrite'\)/.test(idb) && /inPack\.has\(k\)\) ev\.delete\(k\)/.test(idb) && !/ev'\)\.delete\(IDBKeyRange/.test(idb), 'packing: copy + removal of ONLY the packed records, in one step');
  ok(/out\.length !== pack\.n\) throw/.test(idb) && /return \{ list: \[\], loose: 0, packed: 0, bad: true \}/.test(idb), 'a damaged copy is not used at all (load from the server, never a gap)');
  ok(/slice\(i, i \+ 5000\)/.test(idb) && /JSON\.stringify/.test(idb), 'the copy is text pieces of 5,000 events (fast to write and read)');
  ok(/IDB\.evClearAll\(STORE\.rootId\)/.test(app) && !/await IDB\.evClear\(\); location\.reload\(\)/.test(app), 'Clear this browser cache also clears the packed copy');
  ok(/if \(loose > 300 \|\| !SPEED\.cached\) setTimeout\(packCache, 20000\)/.test(grab(app, 'connect')), 'packed 20 s after start-up, only when many single records piled up');
  // the speed report: numbers only, through the function
  const sp = new Function('const MACHINE = "pc-test", APP_VERSION = "x"; const SPEED = { startMs: 1000, cacheMs: 80, cached: 10, foldMs: 200, folds: 1, full: 0, inc: 3, incMs: 0.42 }; const STORE = { events: { size: 12 } }; const performance = { now: () => 31000 };' + grab(app, 'speedPayload') + '; return speedPayload;')()(true);
  ok(sp.upMin === 0 && sp.first === true && sp.incMs === 0.4 && Object.keys(sp).sort().join() === 'cacheMs,cached,events,first,foldMs,folds,full,inc,incMs,pc,startMs,upMin,version', 'the report has timings and counts only');
  const { stripTypeScriptTypes } = await import('node:module');
  const srvS = fs.readFileSync(path.join(root, 'supabase/functions/portal/index.ts'), 'utf8').replace(/^export /gm, '');
  const SS = new Function(stripTypeScriptTypes(grab(srvS, 'speedSummary')) + '; return speedSummary;')();
  const rows = [{ at: '1', who: 'u1', pc: 'a', version: '2026-12-15c', start_ms: 600, cache_ms: 90, events: 48000, fold_ms: 200, full_late: 0, inc: 5, up_min: 0 },
    { at: '2', who: 'u1', pc: 'a', version: '2026-12-15c', start_ms: 600, cache_ms: 90, events: 48100, fold_ms: 210, full_late: 1, inc: 40, up_min: 30 },
    { at: '1', who: 'u2', pc: 'b', version: '2026-12-15b', start_ms: 6200, cache_ms: 3100, events: 47000, fold_ms: 300, full_late: 0, inc: 2, up_min: 0 }];
  const x = SS(rows);
  ok(x.browsers === 2 && x.starts === 2 && x.startMed === 600 && x.startMax === 6200 && x.inc === 42 && x.late === 1 && x.old === 1 && x.events === 48100, 'health line: browsers, starts, median / slowest, live updates, older versions');
  ok(/appSpeedHealth\(now\)\.catch/.test(srvS), 'the App speed line is in the daily health report');
  const msp = fs.readFileSync(path.join(root, 'supabase/migrations/20261215120000_app_speed.sql'), 'utf8');
  ok(/alter table public\.app_speed enable row level security/.test(msp) && !/for (insert|update|delete)/i.test(msp) && /security definer/.test(msp) && /revoke all on function public\.app_speed_report\(jsonb\) from public, anon/.test(msp), 'app_speed: RLS on, no write policy, written only by the function, not by anon');
  ok(/interval '25 minutes'/.test(msp) && /interval '60 days'/.test(msp) && /auth\.uid\(\) is null or not public\.is_member\(\)/.test(msp), 'at most one report per person and PC every 25 min, kept 60 days, team members only');
  ok(/member_meds_member_last on public\.member_meds \(member, last_dist desc nulls last\)/.test(msp), 'index for the member → policy holder lookup');
}
// ---- 15 Dec 2026: Chronic delivery A-1 – Risk Carrier, mobiles from the GlobeMed file (restricted), chronic_member, opt-out list ----
{
  const { stripTypeScriptTypes } = await import('node:module');
  const mig = fs.readFileSync(path.join(root, 'supabase/migrations/20261215150000_chronic_members.sql'), 'utf8');
  const brS = fs.readFileSync(path.join(root, 'supabase/functions/bridge/index.ts'), 'utf8'), srvS = fs.readFileSync(path.join(root, 'supabase/functions/portal/index.ts'), 'utf8').replace(/^export /gm, '');
  const sync = fs.readFileSync(path.join(root, 'tools/mail-bridge/Sync-ChronicHistory.ps1'), 'utf8');
  // the restricted mobile table: nobody reads it directly
  const mcBlock = mig.slice(mig.indexOf('create table if not exists public.member_contact ('), mig.indexOf('create table if not exists public.member_contact_view'));
  ok(/enable row level security/.test(mcBlock) && /revoke all on public\.member_contact from public, anon, authenticated/.test(mcBlock) && !/create policy/.test(mcBlock) && !/grant select/.test(mcBlock), 'member_contact: RLS on, no policy, no grant – only the server functions read it');
  ok(/mobile\s+text not null check \(mobile ~ '\^01\[0125\]\\d\{8\}\$'\)/.test(mig), 'only valid Egyptian mobiles are kept');
  const mm = mig.slice(mig.indexOf('function public.member_mobile('), mig.indexOf('function public.dlv_mobiles('));
  ok(/is_member\(\)/.test(mm) && /length\(w\) < 3/.test(mm) && />= 60/.test(mm) && /insert into member_contact_view/.test(mm), 'one full number: team members only, a reason required, at most 60 an hour, every opening logged');
  ok(/i\.d->'admin'->>'mobile'.*psp_plan.*k\.mobile/s.test(mm), 'i-CARE first, then the PSP register, then the GlobeMed file');
  const dm = mig.slice(mig.indexOf('function public.dlv_mobiles('), mig.indexOf('-- ---------- 4.'));
  ok(/is_psp_mgr\(\)/.test(dm) && /> 500/.test(dm) && /insert into member_contact_view .*'Delivery cycle check'/.test(dm), 'cycle-check mobiles: Supervisor / Senior / Admin, at most 500 a call, one audit row a call');
  ok(/revoke all on function public\.member_mobile\(text, text\) from public, anon/.test(mig) && /revoke all on function public\.dlv_mobiles\(text\[\]\) from public, anon/.test(mig), 'visitors who are not signed in cannot call them');
  ok(/create policy "managers read contact views" on public\.member_contact_view for select to authenticated using \(public\.is_psp_mgr\(\)\)/.test(mig), 'the audit of opened numbers is read by Supervisors / Seniors / Admins');
  // opt-out list
  const oo = mig.slice(mig.indexOf('create table if not exists public.dlv_optout'), mig.indexOf('-- ---------- 3.'));
  ok(/dlv_optout_active on public\.dlv_optout \(member\) where removed_at is null/.test(oo) && !/for (insert|update|delete)/i.test(oo) && !/delete from/i.test(oo), 'opt-out: one open entry per member; no write policy; nothing is deleted');
  ok(/function public\.dlv_optout_add[\s\S]*is_member\(\)[\s\S]*already on the list/.test(oo) && /function public\.dlv_optout_remove[\s\S]*is_psp_mgr\(\)[\s\S]*length\(w\) < 3/.test(oo), 'any team member adds (twice = no change); only a Supervisor / Senior / Admin removes, with a note');
  // chronic_member + the rebuild
  ok(/create policy "members read chronic_member" on public\.chronic_member for select to authenticated using \(public\.is_member\(\)\)/.test(mig) && /mobile_masked\s+text/.test(mig) && !/chronic_member \([^;]*\bmobile\s+text/.test(mig), 'chronic_member holds the masked number only');
  ok(/is distinct from/.test(mig) && /delete from chronic_member m where not exists/.test(mig), 'the rebuild writes only changed rows and drops members no longer in the newest file');
  ok(/due_at < now\(\) - interval '10 minutes'/.test(mig) && /interval '23 hours'/.test(mig) && /cron\.schedule\('chronic_member_refresh', '7,22,37,52 \* \* \* \*'/.test(mig) && /statement_timeout = '5min'/.test(mig), 'rebuilt 10 min after the sync goes quiet, at least daily, checked every 15 min');
  ok(/risk_carrier = coalesce\(excluded\.risk_carrier, c\.risk_carrier\)/.test(mig) && /revoke all on function public\.contracts_merge\(jsonb\) from public, anon, authenticated/.test(mig), 'contracts keep the Risk Carrier; contracts_merge stays server-only');
  ok(/revoke all on function public\.chronic_member_refresh\(\) from public, anon, authenticated/.test(mig), 'only the database job rebuilds the table');
  // bridge
  const CR = new Function(stripTypeScriptTypes(grab(brS, 'contactRows')) + '; return contactRows;')();
  const rows = CR([{ member: '9000001', mobile: '01012345678', seen: '2026-12-01' }, { member: '9000002', mobile: '+20 111 234 5678' }, { member: '9000003', mobile: '0223456789' },
    { member: 'x1', mobile: '01012345678' }, { member: '9000004', mobile: '1512345678', seen: 'bad' }, { member: '9000001', mobile: '01099999999' }]);
  ok(rows.length === 3 && rows.find(r => r.member === '9000002').mobile === '01112345678' && rows.find(r => r.member === '9000004').mobile === '01512345678' && rows.find(r => r.member === '9000004').seen === null,
    'bridge: +20 / missing 0 written as 01…; landlines and bad cards dropped; a bad date is not kept');
  ok(rows.find(r => r.member === '9000001').mobile === '01099999999', 'bridge: one row per member (the last one wins)');
  ok(/case 'contacts_upsert'[\s\S]{0,400}slice\(0, 1000\)[\s\S]{0,300}from\('member_contact'\)\.upsert\(clean, \{ onConflict: 'member' \}\)[\s\S]{0,200}chronicDue\(\)/.test(brS), 'bridge: contacts_upsert (≤1000 a call) → member_contact, then the table is marked for a rebuild');
  ok(/risk_carrier: String\(r\.risk_carrier \|\| ''\)\.replace\(\/\\D\/g, ''\)/.test(brS) && (brS.match(/await chronicDue\(\);/g) || []).length === 3, 'bridge: contracts carry the Risk Carrier; history, contracts and mobiles all mark the rebuild');
  // the sync on the Chronic PC
  ok(/\$cver = '5'/.test(sync) && /risk_carrier = \(& \$g \$c 'Risk Carrier'\)/.test(sync) && /risk_carrier = \$_\.risk_carrier/.test(sync), 'sync: the Risk Carrier goes with the contract (sent once again: version 5)');
  ok(/\$ksend\.Count -gt \$BigContacts -and -not \(\$hour -ge 22 -or \$hour -lt 6\)/.test(sync) && /action = 'contacts_upsert'/.test(sync) && /Start-Sleep/.test(sync.slice(sync.indexOf("contacts_upsert"))), 'sync: more than 2,000 changed numbers wait for the night; sent paced');
  const histRow = (sync.match(/\$row = \[ordered\]@\{ member = \$v\.member;[^\n]*/) || [''])[0];
  ok(histRow && !/mobile/i.test(histRow) && /never the number itself/.test(sync), 'sync: the medicine lines still carry no mobile; the PC keeps only a short hash per number');
  ok(/\$kstate\.ksig -eq \$ksigWant/.test(sync.slice(0, sync.indexOf("Log 'no file changed"))), 'sync: a run that still owes numbers is not skipped as "no file changed"');
  // the portal server: never an offer to a member on the opt-out list
  ok(/if \(eo\) \{ skipped\.push\(\{ id: c\.id, why: 'the opt-out list could not be read' \}\); continue; \}/.test(srvS) && /optOut\.has\(String\(c\.member \|\| ''\)\)/.test(srvS), 'Send offers: opted-out members are skipped; if the list cannot be read nothing is queued');
  const chk = grab(srvS, 'dlvOfferCheck');
  ok(/from\('dlv_optout'\)/.test(chk) && /if \(eo\) return 'the opt-out list could not be read'/.test(chk), 'the last check before sending reads the opt-out list again (and stops if it cannot)');
  const CS = new Function(stripTypeScriptTypes(grab(srvS, 'chronicSummary')) + '; return chronicSummary;')();
  const now = Date.parse('2026-12-15T08:00:00Z');
  let x = CS({ last_at: '2026-12-15T04:07:00Z', last: { month: '2026-12', members: 48398, mobile: { icare: 35, psp: 37, file: 42000, none: 6326 }, carrier_missing: 0 } }, 2, [{ member: '9000001', n: 1 }, { member: null, n: 150 }, { member: null, n: 40 }], now);
  ok(x.members === 48398 && x.file === 42000 && x.none === 6326 && !x.old && x.optouts === 2 && x.one === 1 && x.bulk === 190, 'health: members, where mobiles come from, opt-outs, numbers opened (one by one / in cycle checks)');
  x = CS({ last_at: '2026-12-13T04:07:00Z', last: {} }, 0, [], now); ok(x.old && x.members === null, 'health: a rebuild more than a day old is flagged');
  ok(CS(null, 0, null, now).old && CS(null, 0, null, now).at === null, 'health: never rebuilt');
  ok(/\+ await chronicHealth\(now\)\.catch/.test(srvS), 'the daily health report has the Chronic members line');
  // the app's cycle check
  const F2 = load(app, ['pad', 'isoOf', 'dmy', 'normDigits', 'phoneLocal', 'limitKind', 'chronicLimit', 'dlvMonthEnd', 'dlvNextMonth', 'DLV_FRESH_DAYS', 'DLV_SOON_DAYS', 'DLV_RUN_MAX', 'DLV_OUT', 'DLV_PERSON', 'DLV_ITEM', 'dlvAddDays', 'dlvPrexKind', 'dlvUsedUp', 'dlvItemState', 'dlvEvalMember', 'dlvChunks']);
  const L1 = { member: '9000001', med_code: 'A', med_desc: 'TEST MED A', qty: 1, qty_type: 'Box', status: 'Ready to be dispensed', cov_start: '2026-06-01', cov_end: '2027-06-30', last_dist: '2026-12-01' };
  const lim = [{ level: 'AML', desc: 'Annual Maximum Limit', limit: 100000, used: 0, balance: 100000 }];
  const base = { member: '9000001', lines: [L1], icare: { d: { admin: { name: 'TEST' }, limits: lim }, read_at: '2026-12-13T20:00:00Z' }, mobile: '01000000001', hasCase: false, contractExpiry: '2027-06-30' };
  const NOW2 = Date.parse('2026-12-14T10:00:00Z');
  ok(F2.dlvEvalMember(base, '2026-12', '2026-12', NOW2).bucket === 'go', 'test member with everything in order → contacted');
  const r1 = F2.dlvEvalMember({ ...base, optout: true }, '2026-12', '2026-12', NOW2);
  ok(r1.bucket === 'out' && r1.out.includes('optout') && F2.DLV_OUT.optout, 'a member on the opt-out list → excluded, with the reason');
  const ld = grab(app, 'dlvCycleLoad');
  ok(/SB\.rpc\('dlv_mobiles', \{ p_members: part \}\)/.test(ld) && /from\('dlv_optout'\)\.select\('member'\)\.in\('member', part\)\.is\('removed_at', null\)/.test(ld) && /dlvChunks\(\[\.\.\.ids\], 150\)/.test(ld), 'cycle check: file mobiles and opt-outs, 150 members a call (under the 500 limit)');
  ok(ld.indexOf("'PSP register'") < ld.indexOf("'GlobeMed file'") && ld.indexOf("'GlobeMed file'") < ld.indexOf("m.mobileSrc = 'i-CARE'"), 'cycle check: the file number is used only when PSP has none, and i-CARE still wins');
}
// ---- 16 Dec 2026: Chronic delivery A-2 – 📋 All chronic: tree, search, filters, pages, select all, check & create, opt-out screen ----
{
  const mig = fs.readFileSync(path.join(root, 'supabase/migrations/20261216090000_chronic_browse.sql'), 'utf8');
  const C = load(app, ['CHR_SEL', 'chrTree', 'chrFilter', 'chrFilterLabel', 'chrMeds']);
  // the tree: carrier → holder → contract, with the counts added up
  const t = C.chrTree([['10', 'CARRIER A', 'HOLDER X', '501', 5, 4, 3, 1, 0], ['10', 'CARRIER A', 'HOLDER X', '502', 2, 1, 2, 0, 1], ['10', 'CARRIER A', 'HOLDER Y', '503', 9, 9, 0, 2, 0], ['20', 'CARRIER B', 'HOLDER Z', '601', 1, 0, 1, 0, 0], ['', '', 'HOLDER W', '701', 3, 3, 3, 0, 0]]);
  ok(t.length === 3 && t[0].id === '10' && t[0].n === 16 && t[0].mob === 14 && t[0].inc === 3 && t[0].oo === 1, 'tree: the biggest carrier first, counts added up');
  ok(t[0].holders[0].name === 'HOLDER Y' && t[0].holders[1].contracts.length === 2 && t[0].holders[1].contracts[0].id === '501' && t[0].holders[1].n === 7, 'tree: holders by size, contracts under their holder');
  ok(t.find(a => a.id === '').name === 'No Risk Carrier', 'tree: members without a carrier are grouped, not lost');
  ok(C.chrTree(null).length === 0 && C.chrTree([]).length === 0, 'tree: nothing in → nothing out');
  // the filter sent to the server
  ok(JSON.stringify(C.chrFilter({ carrier: '10', holder: '', q: '  ali ', page: 3, mode: 'members', mobile: 'no' })) === '{"carrier":"10","q":"ali","mobile":"no"}', 'filter: empty values and page state left out, text trimmed');
  ok(C.chrFilterLabel({}) === 'all members' && C.chrFilterLabel({ carrier: '10', contract: '501', items: 'ready' }, 'CARRIER A') === 'CARRIER A › contract 501 › items ready this month', 'filter label for the run record');
  const md = C.chrMeds({ meds: [{ m: 'A', s: 'Ready for dispense' }, { m: 'B', s: 'Totally dispensed' }, { m: 'C', s: 'Partially dispensed', q: 2, t: 'Box' }] });
  ok(md.map(x => x.state).join() === 'available,dispensed,partial' && md[2].qty === 2 && C.chrMeds({}).length === 0, 'medicines: GlobeMed status → available / dispensed / partial');
  // the server functions: read only, as the signed-in person, nobody signed out
  ok((mig.replace(/--.*$/gm, '').match(/security invoker/g) || []).length === 4 && !/security definer/.test(mig), 'browse functions run as the signed-in person (row rules apply), none as definer');
  for (const fn of ['chronic_match(jsonb, date)', 'chronic_tree(date)', 'chronic_browse(jsonb, date, int, int)', 'chronic_ids(jsonb, date, int)'])
    ok(mig.includes('revoke all on function public.' + fn + ' from public, anon;') && mig.includes('grant execute on function public.' + fn + ' to authenticated;'), fn.split('(')[0] + ': not for anon, granted to signed-in users');
  ok(!/\b(insert|update|delete)\b\s/i.test(mig.replace(/--.*$/gm, '')), 'browse migration writes nothing');
  ok(!/member_contact/.test(mig.replace(/--.*$/gm, '')) && /'mobile', pg\.mobile_masked/.test(mig), 'browse never reads the restricted mobile table – masked mobile only');
  ok(/least\(greatest\(coalesce\(p_limit, 50\), 1\), 200\)/.test(mig) && /least\(greatest\(coalesce\(p_max, 3000\), 1\), 3000\)/.test(mig), 'a page is at most 200 rows; select all at most 3,000 (one cycle run)');
  ok(/public\.like_esc\(btrim\(f->>'q'\)\)/.test(mig) && /replace\(replace\(replace\(coalesce\(t, ''\), '\\', '\\\\'\), '%', '\\%'\), '_', '\\_'\)/.test(mig), 'search text is escaped (% and _ are not wildcards)');
  ok(/m\.member in \(select l\.member from member_meds l/.test(mig), 'medicine filter: one pass over this month’s lines (not one check per member)');
  // the page
  const dv = grab(app, 'dlvView'), cv = grab(app, 'chrView'), cd = grab(app, 'dlvCycleDialog');
  ok(/\['all', 'All chronic'\]/.test(dv) && /chrView\(\(\) => month, \(\) => load\(\)\)/.test(dv), 'delivery page has the 📋 All chronic tab');
  ok(/chrRpc\('chronic_tree'/.test(cv) && /chrRpc\('chronic_browse'/.test(cv) && /chrRpc\('chronic_ids', \{ f, p_cycle: cyc\(\), p_max: DLV_RUN_MAX \}\)/.test(cv), 'the tab reads the tree, the pages and select-all from the server');
  ok(/my !== seq/.test(cv), 'an older answer never overwrites a newer search');
  ok(/isMgr\(\) \? el\('button'/.test(cv) && /dlvCycleDialog\(getMonth\(\), /.test(cv) && /ticked\.size > DLV_RUN_MAX/.test(cv), 'only a Supervisor / Senior / Admin creates cases, through the New-cycle check, at most one run');
  ok(/function dlvCycleDialog\(month0, done, pre\)/.test(cd) && /if \(pre\) check\(\);/.test(cd) && /from: 'all_chronic', label: pre\.label, filter: pre\.filter/.test(cd), 'the check runs on the selection and the run record keeps where it came from');
  ok(!/chrRpc\('dlv_offer|dlvpCall|wa_send|SB\.from\('dlv_case'\)\.insert/.test(cv), 'the tab itself sends nothing and creates no case');
  const ml = grab(app, 'chrMobileDialog'), oa = grab(app, 'chrOptoutDialog'), ol = grab(app, 'chrOptoutList');
  ok(/chrRpc\('member_mobile', \{ p_member: r\.member, p_why: why\.value\.trim\(\) \}\)/.test(ml) && /why\.value\.trim\(\)\.length < 3/.test(ml), 'full number only through member_mobile, with a reason');
  ok(/chrRpc\('dlv_optout_add', \{ p_member: r\.member, p_reason: rs\.value, p_channel: ch\.value, p_note: note\.value \}\)/.test(oa), 'opt-out add through the server function');
  ok(/isMgr\(\) \? el\('button', \{ class: 'btn sm', type: 'button', onclick: rm\(x\) \}, 'Remove'\)/.test(ol) && /chrRpc\('dlv_optout_remove', \{ p_id: x\.id, p_note: n\.trim\(\) \}\)/.test(ol), 'opt-out remove: Supervisor+ only, with a note');
  const ex = cv.slice(cv.indexOf('async function chrExport'));
  ok(/'Mobile \(masked\)': r\.mobile/.test(ex) && !/member_mobile|dlv_mobiles/.test(ex), 'Excel export has masked mobiles only');
  ok(/\.chr-grid\{/.test(app) && /@media \(max-width:900px\)\{\.chr-grid\{grid-template-columns:1fr\}/.test(app), 'tab layout works on a narrow screen');
}
// ---- 16 Dec 2026: Chronic delivery A-3 – offers at a safe pace (daily limit, hours, pause, Fridays), 2 reminders, then "No reply" ----
{
  const { stripTypeScriptTypes } = await import('node:module');
  const srvS = fs.readFileSync(path.join(root, 'supabase/functions/portal/index.ts'), 'utf8').replace(/^export /gm, '');
  const mig = fs.readFileSync(path.join(root, 'supabase/migrations/20261217090000_delivery_pacing.sql'), 'utf8');
  const names = ['DLV_PACE_DEF', 'DLV_MONTHS_AR', 'dlvMonthAr', 'dlvDmy', 'dlvPeriodAr', 'CO_AR_SRV', 'dlvPaceCfg', 'cairoOffsetMs', 'cairoDayStart', 'dlvPaceWhy', 'hoursExFri', 'dlvRemindStep', 'dlvRemindText', 'dlvPaceDays', 'dlvCaseOfRef', 'dlvRemindN'];
  const S = load(stripTypeScriptTypes(names.map((n) => grab(srvS, n)).join('\n')), names);
  const A = load(app, ['dlvPaceDays', 'dlvPaceInput', 'DLV_OFFER_STAGES', 'DLV_OFFER_GROUPS']);
  // settings with limits
  const d = S.dlvPaceCfg({});
  ok(d.dailyCap === 300 && d.sendFrom === 10 && d.sendTo === 20 && d.gapMin === 30 && d.gapMax === 90 && d.noFriday && d.remind, 'pace defaults: 300 a day, 10:00–20:00, 30–90 s, not Fridays, reminders on');
  const bad = S.dlvPaceCfg({ dailyCap: 999999, sendFrom: 21, sendTo: 9, gapMin: 1, gapMax: 2, noFriday: false, remind: false });
  ok(bad.dailyCap === 5000 && bad.sendFrom === 10 && bad.sendTo === 20 && bad.gapMin === 5 && bad.gapMax === 5 && !bad.noFriday && !bad.remind, 'pace settings out of range are pulled back into range');
  // Cairo time (winter UTC+2, summer UTC+3)
  ok(S.cairoOffsetMs(Date.UTC(2026, 11, 16, 10)) === 2 * 3600e3 && S.cairoOffsetMs(Date.UTC(2026, 6, 15, 10)) === 3 * 3600e3, 'Cairo offset: +2 in winter, +3 in summer');
  const off = 2 * 3600e3, at = (dd, h, m = 0) => Date.UTC(2026, 11, dd, h - 2, m);   // Cairo wall time in December 2026 (16 Dec = Wednesday, 18 Dec = Friday)
  ok(S.dlvPaceWhy(d, at(16, 9, 59), off, 0, 0).startsWith('outside the sending hours') && S.dlvPaceWhy(d, at(16, 10), off, 0, 0) === '' && S.dlvPaceWhy(d, at(16, 20), off, 0, 0).startsWith('outside'), 'sending hours 10:00–20:00 Cairo');
  ok(S.dlvPaceWhy(d, at(18, 12), off, 0, 0) === 'no member messages on Fridays' && S.dlvPaceWhy({ ...d, noFriday: false }, at(18, 12), off, 0, 0) === '', 'no member messages on Fridays (unless the Admin allows it)');
  ok(/limit of 300/.test(S.dlvPaceWhy(d, at(16, 12), off, 300, 0)) && S.dlvPaceWhy(d, at(16, 12), off, 299, 0) === '', 'the daily limit stops member messages');
  ok(S.dlvPaceWhy(d, at(16, 12), off, 0, at(16, 12, 1)) === 'pause between two member messages' && S.dlvPaceWhy(d, at(16, 12, 2), off, 0, at(16, 12, 1)) === '', 'a pause between two member messages');
  ok(S.cairoDayStart(at(16, 1), off) === at(16, 0) && S.cairoDayStart(at(16, 23, 59), off) === at(16, 0), '"today" starts at midnight Cairo');
  // hours without Fridays
  ok(S.hoursExFri(at(16, 12), at(17, 12), off) === 24 && S.hoursExFri(at(17, 12), at(19, 12), off) === 24 && S.hoursExFri(at(18, 3), at(18, 20), off) === 0, 'hours are counted without Fridays');
  // the reminder steps
  const c = (h, r = 0, rh = null, x = {}) => ({ stage: 'offered', answer_at: null, offer_sent_at: new Date(at(14, 10)).toISOString(), reminders: r, reminded_at: rh == null ? null : new Date(at(14, 10) + rh * 3600e3).toISOString(), ...x });
  const now = (h) => at(14, 10) + h * 3600e3;   // 14 Dec (Monday) 10:00 → no Friday within 72 h
  ok(S.dlvRemindStep(c(), now(23), off) === '' && S.dlvRemindStep(c(), now(24), off) === 'r1', 'reminder 1 after 24 h without an answer');
  ok(S.dlvRemindStep(c(0, 1, 30), now(48), off) === '' && S.dlvRemindStep(c(0, 1, 26), now(48), off) === 'r2', 'reminder 2 after 48 h, at least 20 h after reminder 1');
  ok(S.dlvRemindStep(c(0, 2, 50), now(72), off) === 'no_reply' && S.dlvRemindStep(c(0, 2, 60), now(72), off) === '', '"No reply" at 72 h, at least 20 h after reminder 2');
  ok(S.dlvRemindStep(c(0, 0, null, { answer_at: '2026-12-14T12:00:00Z' }), now(30), off) === '' && S.dlvRemindStep(c(0, 0, null, { stage: 'agreed' }), now(30), off) === '' && S.dlvRemindStep(c(0, 0, null, { offer_sent_at: null }), now(30), off) === '', 'no reminder after an answer, another stage, or before the offer was really sent');
  const fri = { stage: 'offered', answer_at: null, offer_sent_at: new Date(at(17, 12)).toISOString(), reminders: 0 };
  ok(S.dlvRemindStep(fri, at(18, 13), off) === '' && S.dlvRemindStep(fri, at(19, 12), off) === 'r1', 'a Friday in between is not counted (Thursday 12:00 → Saturday 12:00)');
  // the reminder text
  const t1 = S.dlvRemindText({ member_name: 'Test Member', cycle: '2027-01-01' }, 'https://x/m.html#abc', 1, true), t2 = S.dlvRemindText({ member_name: '', cycle: '2027-01-01' }, 'https://x/m.html#abc', 2, false);
  ok(t1.includes('https://x/m.html#abc') && t1.includes('يناير 2027') && t1.includes('مجاناً') && t1.startsWith('أهلاً Test'), 'reminder 1: the same link, the month, "free" only when set');
  ok(t2.includes('آخر تذكير') && !t2.includes('مجان') && t2.includes('ثروة لايف للتأمين') && !/ساروا/.test(t1 + t2), 'reminder 2: the last one, company name right');
  // how long the queue takes (server and page the same)
  for (const [w, s, cap, days] of [[0, 0, 300, 0], [100, 0, 300, 1], [300, 0, 300, 1], [301, 0, 300, 2], [1031, 0, 300, 4], [10, 295, 300, 2], [600, 300, 300, 3]])
    ok(S.dlvPaceDays(w, s, cap) === days && A.dlvPaceDays(w, s, cap) === days, `queue of ${w} (sent today ${s}, ${cap}/day) → about ${days} day(s)`);
  // refs
  ok(S.dlvCaseOfRef('dlv:42:offer') === 42 && S.dlvCaseOfRef('dlv:42:remind2:900') === 42 && S.dlvCaseOfRef('psp:1') === 0 && S.dlvRemindN('dlv:42:remind2:900') === 2 && S.dlvRemindN('dlv:42:offer') === 0, 'offer / reminder refs');
  // the Admin input check
  ok(A.dlvPaceInput('300', '10', '20', '30', '90').dailyCap === 300 && A.dlvPaceInput('0', '10', '20', '30', '90').error && A.dlvPaceInput('300', '20', '10', '30', '90').error && A.dlvPaceInput('300', '10', '20', '90', '30').error && A.dlvPaceInput('', '10', '20', '30', '90').error, 'Admin pace input is checked');
  // the status tabs
  const G = A.DLV_OFFER_GROUPS, has = (k, x) => G[k][1](x);
  ok(has('queued', { stage: 'offered', offer_status: 'queued' }) && !has('queued', { stage: 'agreed', offer_status: 'queued' }), 'tab: waiting to be sent');
  ok(has('waiting', { stage: 'offered', offer_status: 'reminder 1 sent' }) && has('waiting', { stage: 'offered', offer_status: 'sent' }) && !has('waiting', { stage: 'offered', offer_status: 'sent', answer_at: 'x' }), 'tab: waiting for the answer');
  ok(has('noreply', { stage: 'no_reply' }) && has('failed', { stage: 'offered', offer_status: 'failed: not on WhatsApp' }) && !has('failed', { stage: 'offered', offer_status: 'reminder 1 failed: x' }), 'tabs: no reply, message failed (a failed reminder is not a failed offer)');
  ok(has('some', { decision: 'agreed', items: [1, 2, 3], chosen: [0] }) && !has('some', { decision: 'agreed', items: [1, 2], chosen: [0, 1] }), 'tab: some items only');
  // the queue: every other message first, offers only at the pace, reminders before new offers
  const next = srvS.slice(srvS.indexOf("case 'wa_next'"), srvS.indexOf("case 'wa_joined'"));
  ok(/\.or\('purpose\.not\.in\.\(' \+ \[\.\.\.DLV_MEMBER_PURPOSES, [^\n]*\['dlv_pulled'\] : \[\]\)\]\.join\(','\) \+ '\),send_now\.is\.true'\)\.order\('id'\)/.test(next) && next.indexOf(".or('purpose.not.in") < next.indexOf(".in('purpose', DLV_MEMBER_PURPOSES)"), 'pharmacy passwords, PSP and ticket messages are picked before member offers');
  ok(/paced = dlvPaceWhy\(pc, now, off, await dlvSentToday\(now, off\)/.test(next) && /if \(!paced\) \{ data = m;/.test(next) && /if \(hold > now\) paced = /.test(next) && next.indexOf('hold > now') < next.indexOf(".in('purpose', DLV_MEMBER_PURPOSES)") && /order\('purpose', \{ ascending: false \}\)/.test(next), 'a member offer is handed out only when the pace allows it; reminders before offers');
  ok(/await dlvReminders\(Date\.now\(\)\)\.catch/.test(next), 'reminders run every 10 minutes with the WhatsApp follow-ups');
  const chk = grab(srvS, 'dlvOfferCheck');
  ok(/if \(rem && !dlvPaceCfg\(cfg\)\.remind\) return/.test(chk) && /if \(rem && \(\(c as any\)\.stage !== 'offered' \|\| \(c as any\)\.answer_at\)\)/.test(chk) && chk.indexOf("cfg.on !== true") < chk.indexOf('rem &&'), 'a reminder is checked again when the PC takes it: switches, still no answer');
  const rmd = grab(srvS, 'dlvReminders');
  ok(/if \(cfg\.on !== true \|\| !p\.remind\) return;/.test(rmd) && /purpose: 'dlv_remind', ref: w\.ref/.test(rmd) && /st\.every\(\(s\) => s === 'failed' \|\| s === 'cancelled'\)/.test(rmd), 'reminders: only while offers and reminders are on; one per offer; a failed one counts as given');
  ok(/dlv:\$\{x\.c\.id\}:remind\$\{x\.s === 'r1' \? 1 : 2\}:\$\{o\.id\}/.test(rmd) && /\.eq\('status', 'sent'\)/.test(rmd), 'a reminder belongs to the offer that was really sent (a new offer starts its own reminders)');
  const res = srvS.slice(srvS.indexOf("case 'wa_result'"), srvS.indexOf("case 'wa_polls'"));
  ok(/purpose === 'dlv_offer'\) await dlvOfferMark\(r, 'offer', 'sent'\)/.test(res) && /purpose === 'dlv_remind'\) await dlvOfferMark\(r, 'remind'/.test(res), 'the sent time of the offer / reminder is kept (the hours count from it)');
  // the database part
  ok(/security definer/.test(mig) && /revoke all on function public\.dlv_offer_mark\(bigint, text, text\) from public, anon, authenticated;/.test(mig) && /grant execute on function public\.dlv_offer_mark\(bigint, text, text\) to service_role;/.test(mig), 'dlv_offer_mark: server only');
  ok(/update dlv_case set stage = 'no_reply', offer_status = left\(p_status, 200\) where id = p_case and stage = 'offered' and answer_at is null;/.test(mig) && /'Reminders \(no answer\)'/.test(mig), '"No reply" only from "offered" without an answer; the history names the reminders');
  ok(!/\b(delete|drop)\b/i.test(mig.replace(/--.*$/gm, '')), 'pacing migration deletes nothing');
  ok(/Offer pace: \$\{today\} of \$\{p\.dailyCap\}/.test(srvS), 'the daily health report has the offer pace line');
}
// ---- 17 Dec 2026: Chronic delivery A-4 – 📤 Send to pharmacy in batches (one pharmacy + one day), the 40 / 48 h rule, suggestions ----
{
  const mig = fs.readFileSync(path.join(root, 'supabase/migrations/20261218090000_delivery_batches.sql'), 'utf8'), migC = mig.replace(/--.*$/gm, '');
  const prov = fs.readFileSync(path.join(root, 'supabase/functions/provider/index.ts'), 'utf8');
  const srv = fs.readFileSync(path.join(root, 'supabase/functions/portal/index.ts'), 'utf8');
  const A = load(app, ['pspProvKey', 'DLV_WEEKDAYS', 'DLV_BATCH_DEFAULT', 'DLV_WORK_DAYS', 'dlvCairoOffset', 'dlvDayStartMs', 'dlvCairoToday', 'dlvAddDays', 'dlvDow', 'dlvNearOk', 'dlvBatchRule', 'dlvPharmClosed',
    'dlvAreaKey', 'dlvServes', 'dlvPharmCheck', 'dlvSuggest', 'dlvSendGroups', 'dlvSendDue', 'dlvParseDays', 'dlvBatchInput', 'dlvPharmSummary']);
  const H = 36e5, start = A.dlvDayStartMs('2026-12-20');
  // the day starts at 00:00 Cairo (winter UTC+2, summer UTC+3)
  ok(start === Date.parse('2026-12-19T22:00:00Z') && A.dlvDayStartMs('2026-07-10') === Date.parse('2026-07-09T21:00:00Z'), 'the hours are counted to 00:00 Cairo of the delivery day (winter and summer time)');
  ok(A.dlvCairoToday(Date.parse('2026-12-14T22:30:00Z')) === '2026-12-15' && A.dlvCairoToday(Date.parse('2026-12-14T21:30:00Z')) === '2026-12-14', '"today" is the Cairo date');
  ok(A.dlvDow('2026-12-18') === 5 && A.dlvAddDays('2026-12-31', 1) === '2027-01-01', 'weekday and next day');
  // the rule – boundaries 40 / 41 and 47.9 / 48 h, 23.9 / 24 h
  const R = (b, n, h) => A.dlvBatchRule(b, n, '2026-12-20', start - h * H, {});
  ok(R(0, 40, 24).ok && !R(0, 40, 23.9).ok && R(0, 40, 24).need === 24 && !R(0, 40, 24).big, '40 cases: the 24 h rule (24 h ok, 23.9 h too late)');
  ok(R(0, 41, 48).ok && !R(0, 41, 47.9).ok && R(0, 41, 48).need === 48 && R(0, 41, 48).big, '41 cases: the 48 h rule (48 h ok, 47.9 h too late)');
  ok(!R(35, 6, 30).ok && R(35, 5, 30).ok && R(35, 6, 30).nAfter === 41, 'cases already in the batch count: 35 + 6 = 41 needs 48 h, 35 + 5 = 40 needs 24 h');
  ok(A.dlvBatchRule(0, 41, '2026-12-20', start - 30 * H, { big: 50 }).ok && !A.dlvBatchRule(0, 41, '2026-12-20', start - 30 * H, { smallLeadH: 36 }).ok, 'the Admin settings change the rule');
  // the pharmacy's days
  const ph = (o) => ({ id: 1, name: 'Test Pharmacy', active: true, match_keys: ['test pharmacy'], areas: [], work_days: [0, 1, 2, 3, 4, 6], holidays: [], daily_cap: null, ...o });
  ok(A.dlvPharmClosed(ph(), '2026-12-18') === 'does not work on Fri' && A.dlvPharmClosed(ph(), '2026-12-19') === '' && A.dlvPharmClosed(ph({ holidays: ['2026-12-19'] }), '2026-12-19') === 'holiday', 'closed on its days off and holidays');
  ok(A.dlvPharmClosed({ id: 1 }, '2026-12-18') && !A.dlvPharmClosed({ id: 1 }, '2026-12-17'), 'no working days saved yet = every day but Friday');
  const now = Date.parse('2026-12-15T08:00:00Z'), cnt = new Map([['1|2026-12-20', 55], ['2|2026-12-20', 10]]);
  const chk = (p, day, n) => A.dlvPharmCheck(p, day, n, cnt, now, {});
  ok(chk(ph({ daily_cap: 60 }), '2026-12-20', 5).ok && /^full: 55 of 60/.test(chk(ph({ daily_cap: 60 }), '2026-12-20', 6).why), 'daily capacity: 55 + 5 fits 60, 55 + 6 does not');
  ok(chk(ph({ active: false }), '2026-12-20', 1).why === 'not active on the portal' && chk(ph(), '2026-12-14', 1).why === 'the day has passed' && chk(ph(), '2026-12-18', 1).why === 'does not work on Fri', 'inactive pharmacy, past day and day off are refused');
  ok(/^too late: 3 case\(s\) that day need 24 h/.test(chk(ph({ id: 9 }), '2026-12-16', 3).why), 'too late for the day is explained (hours needed / left)');
  // areas (Arabic spelling variants)
  ok(A.dlvServes(ph(), 'anything') && A.dlvServes(ph({ areas: ['مدينة نصر'] }), 'مدينه نصر – الحي السابع') && !A.dlvServes(ph({ areas: ['Maadi'] }), 'Nasr City') && !A.dlvServes(ph({ areas: ['Maadi'] }), ''), 'areas: empty = all; ة/ه and أ/ا spellings match; another area does not');
  // suggestions
  const P1 = ph({ id: 1, name: 'B Usual', match_keys: ['usual pharmacy'], daily_cap: 60 }), P2 = ph({ id: 2, name: 'A Other', match_keys: ['other'] }), P3 = ph({ id: 3, name: 'C Off', active: false });
  let S = A.dlvSuggest({ day: '2026-12-20', provKey: 'usual pharmacy', area: '', n: 5 }, [P2, P1, P3], cnt, now, {});
  ok(S.best && S.best.p.id === 1 && S.opts.length === 2 && S.opts[0].usual, 'the member\'s usual pharmacy first when it fits (inactive ones not offered)');
  S = A.dlvSuggest({ day: '2026-12-20', provKey: 'usual pharmacy', area: '', n: 8 }, [P2, P1], cnt, now, {});
  ok(S.best && S.best.p.id === 2 && !S.opts.find(o => o.p.id === 1).ok, 'usual pharmacy full → another pharmacy is suggested');
  S = A.dlvSuggest({ day: '2026-12-18', provKey: 'usual pharmacy', area: '', n: 3 }, [P1, P2], cnt, now, {});
  ok(!S.best && S.next && S.next.day === '2026-12-19' && S.next.p.id === 1, 'no pharmacy works that day → the next possible day (usual pharmacy first)');
  S = A.dlvSuggest({ day: '2026-12-16', provKey: 'usual pharmacy', area: '', n: 45 }, [P1, P2], new Map(), now, {});
  ok(!S.best && S.next && S.next.day === '2026-12-19', '45 cases too close to the day → first day that keeps the 48 h rule (Friday skipped)');
  ok(A.dlvSuggest({ day: '2026-12-20', provKey: 'x', area: 'Maadi', n: 1 }, [ph({ id: 5, name: 'Z', areas: ['Maadi'] }), ph({ id: 6, name: 'A', areas: ['Giza'] })], new Map(), now, {}).best.p.id === 5, 'a pharmacy serving the area comes before one that does not');
  // groups and the board warning
  const cs = [{ id: 1, stage: 'details_confirmed', slot_date: '2026-12-20', provider: 'Usual Pharmacy', area: 'Maadi' }, { id: 2, stage: 'details_confirmed', slot_date: '2026-12-20', provider: 'usual  pharmacy', area: 'maadi' },
    { id: 3, stage: 'details_confirmed', slot_date: '2026-12-21', provider: 'Usual Pharmacy' }, { id: 4, stage: 'at_provider', slot_date: '2026-12-20', provider: 'Usual Pharmacy' }];
  const Gs = A.dlvSendGroups(cs);
  ok(Gs.length === 2 && Gs[0].n === 2 && Gs[0].day === '2026-12-20' && Gs[0].area === 'maadi' && Gs[1].n === 1, 'cases grouped by day and PSP provider; only "Details confirmed"');
  const due = A.dlvSendDue([{ stage: 'details_confirmed', slot_date: '2026-12-14' }, { stage: 'details_confirmed', slot_date: '2026-12-16' }, { stage: 'details_confirmed', slot_date: '2026-12-17' }, { stage: 'details_confirmed', slot_date: '2026-12-25' }, { stage: 'agreed', slot_date: '2026-12-16' }], now, {});
  ok(due.past === 1 && due.late === 1 && due.soon === 1, 'board warning: day passed / too close / must go today');
  // Admin input
  const pd = A.dlvParseDays('25/12/2026\n2026-12-25, 1/1/2027\n31/02/2026\nsoon');
  ok(pd.days.join() === '2026-12-25,2027-01-01' && pd.bad.join() === '31/02/2026,soon', 'holidays: 25/12/2026 or 2026-12-25; impossible dates refused');
  ok(A.dlvBatchInput('40', '48', '24').big === 40 && A.dlvBatchInput('0', '48', '24').error && A.dlvBatchInput('40', '12', '24').error && A.dlvBatchInput('40', '', '24').error && A.dlvBatchInput('4.5', '48', '24').error && A.dlvBatchInput('40', '200', '24').error, 'batch settings are checked before saving');
  ok(A.dlvPharmSummary(ph({ daily_cap: 60, areas: ['Maadi'], holidays: ['2026-12-25'] })) === 'Sun Mon Tue Wed Thu Sat · 60 a day · areas: Maadi · 1 holiday(s)', 'Admin list shows the days, capacity, areas and holidays');
  // the database decides with the same rule
  ok(/'big', 40, 'bigLeadH', 48, 'smallLeadH', 24/.test(mig) && A.DLV_BATCH_DEFAULT.big === 40 && A.DLV_BATCH_DEFAULT.bigLeadH === 48 && A.DLV_BATCH_DEFAULT.smallLeadH === 24, 'the same defaults in the app and the database (40 / 48 h / 24 h)');
  ok(/lead := round\(\(extract\(epoch from \(\(p_day::timestamp at time zone 'Africa\/Cairo'\) - now\(\)\)\) \/ 3600\)::numeric, 1\);/.test(mig) && /need := case when n_after > big then big_h else small_h end;/.test(mig) && /if lead < need then/.test(mig), 'the database counts the hours to 00:00 Cairo; more than 40 → 48 h');
  ok(/n_after := b\.n \+ n_add;/.test(mig) && /pv\.daily_cap is not null and n_after > pv\.daily_cap/.test(mig) && /extract\(dow from p_day\)::smallint = any \(pv\.work_days\)/.test(mig) && /p_day = any \(pv\.holidays\)/.test(mig), 'the database checks the batch so far, capacity, working day and holiday');
  ok(/pg_advisory_xact_lock\(734001, p_provider::int\)/.test(mig) && mig.indexOf('pg_advisory_xact_lock') < mig.indexOf('n_after := b.n + n_add') && /for update;/.test(mig), 'one send at a time per pharmacy – two agents cannot both pass the 40');
  ok(/stage <> 'details_confirmed'/.test(mig) && /slot_date is distinct from p_day/.test(mig) && /if not p_new_day then/.test(mig), 'only confirmed cases, and only for the member\'s day unless the agent ticked that the member agreed');
  ok(/if not public\.is_member\(\) then raise exception/.test(mig) && /grant execute on function public\.dlv_send_pharmacy\(bigint\[\], bigint, date, boolean\) to authenticated;/.test(mig) && /revoke all on function public\.dlv_send_pharmacy\(bigint\[\], bigint, date, boolean\) from public, anon;/.test(mig)
    && /revoke all on function public\.dlv_batch_cfg\(\) from public, anon, authenticated;/.test(mig), 'team members only; not without a sign-in');
  ok(/if not via_batch and \(new\.pharmacy_id is distinct from old\.pharmacy_id or new\.batch_id is distinct from old\.batch_id\)/.test(mig) && /if new\.stage = 'at_provider' and not via_batch and exists \(select 1 from dlv_provider p where p\.active and dlv_prov_key\(new\.provider\) = any \(p\.match_keys\)\)/.test(mig),
    'a portal pharmacy gets a case only through Send to pharmacy (a direct change is refused); other pharmacies move as before');
  ok(/old\.stage = 'at_provider' and new\.stage = 'details_confirmed' and not via_batch/.test(mig) && /length\(trim\(coalesce\(p_reason, ''\)\)\) < 3/.test(mig) && /stage <> 'at_provider' or batch_id is null/.test(mig) && /update dlv_batch set n = greatest\(0, n - cardinality\(r\.cs\)\)/.test(mig), 'take back: only before the pharmacy received it, with the reason; the batch count goes down');
  ok(/old\.stage = 'at_provider' and old\.batch_id is not null and new\.slot_date is distinct from old\.slot_date/.test(mig), 'the day of a case in a batch cannot be edited – take it back first');
  ok(/case when c\.pharmacy_id is not null then c\.pharmacy_id = pv\.id else dlv_prov_key\(c\.provider\) = any \(pv\.match_keys\) end/.test(mig)
    && /c\.pharmacy_id != null \? Number\(c\.pharmacy_id\) === Number\(p\.id\) : keys\.has\(provKey\(c\.provider\)\)/.test(prov) && /CASE_COLS = 'id,(member,chosen,)?cycle,provider,pharmacy_id,/.test(prov), 'a sent case is seen and moved only by its pharmacy (portal and database); older cases by the PSP name as before');
  ok(/insert into dlv_batch_log \(batch_id, kind, by_name, cases, n_before, n_after, lead_h, need_h, new_day\)/.test(mig) && /'back', who, r\.cs/.test(mig) && /create policy "members read dlv_batch_log"/.test(mig) && !/policy[^;]*dlv_batch[^;]*for (insert|update|delete)/.test(migC), 'every send and take-back is logged (who, cases, rule); the tables are written by the functions only');
  ok(!/delete from|drop table|drop column|drop function|truncate/i.test(migC), 'the batches migration deletes nothing');
  ok(/agreed', 'details_confirmed'\), \('agreed', 'not_needed'\)/.test(fs.readFileSync(path.join(root, 'supabase/migrations/20261213090000_delivery_cases.sql'), 'utf8')) && /insert into public\.dlv_moves \(from_stage, to_stage\) values \('at_provider', 'details_confirmed'\) on conflict do nothing;/.test(mig), 'the one new move: at the pharmacy → details confirmed (take back)');
  // the app
  ok(/\['pharmdays', 'Pharmacy days'\]/.test(app) && /tosend: \['Ready for the pharmacy', c => c\.stage === 'details_confirmed'\]/.test(app) && /onclick: \(\) => dlvSendDialog\(DLV\.cases, load\) \}, 'Send to pharmacy'\)/.test(app) && /body\.replaceChildren\(tabSeg\(\), kpis, paceBox, dueBox, /.test(app), 'board: Ready for the pharmacy, 📤 Send to pharmacy, the warning, 📅 Pharmacy days');
  ok(/SB\.rpc\('dlv_send_pharmacy', \{ p_cases: ids, p_provider: o\.p\.id, p_day: day, p_new_day: moved \}\)/.test(app) && /disabled: !o \|\| !o\.ok \|\| !n \|\| \(moved && !told\)/.test(app), 'Send only with a pharmacy that fits, and a new day only when the member agreed');
  ok(/if \(s === 'at_provider'\) return dlvSendFromCase\(c, reopen\);/.test(app) && /if \(\/Send to pharmacy\/\.test\(x\.message\)\) return dlvSendDialog\(\[c\]/.test(app) && /c\.stage === 'at_provider' && c\.batch_id \? el\('button'[^\n]*'↩ Take back'\)/.test(app) && /SB\.rpc\('dlv_take_back', \{ p_cases: \[c\.id\], p_reason: r \}\)/.test(app), 'case: "Sent to the provider" goes through the batch check for a portal pharmacy; ↩ Take back with a reason');
  ok(/work_days: W, holidays: H\.days, daily_cap: capV \? \+capV : null, icare_code: ic \|\| null, [^\n]*areas:/.test(app) && /if \(!W\.length\) return toast\('Tick at least one working day'\)/.test(app) && /host, \.\.\.dlvCarrierAdmin\(save\), \.\.\.dlvOfferAdmin\(save\), \.\.\.dlvBatchAdmin\(save\)/.test(app) && /save\('dlvBatch', P\)/.test(app), 'Admin: the pharmacy\'s days, holidays, capacity and areas; the batch rule (saved as a team setting with its history)');
  ok(/Pharmacy batches: in 24 h \$\{casesN\(sent\)\} case\(s\) sent/.test(srv) && /await dlvBatchHealth\(now\)\.catch\(/.test(srv), 'the daily health report has the pharmacy batches line');
  ok(isNaN(A.dlvDayStartMs('')) && !A.dlvBatchRule(0, 1, '', now, {}).ok && A.dlvPharmCheck(ph(), '', 1, cnt, now, {}).why === 'the day has passed', 'a case without a day does not break the dialog (it cannot be sent)');
  ok(/S\.best \? null : el\('option', \{ value: '', selected: true, disabled: true \}, '— no pharmacy fits this day —'\)/.test(app), 'when no pharmacy fits, the list says so');
  // the release test on the database found it: a PL/pgSQL variable named like a column ("n") makes every Take back fail
  const fix = fs.readFileSync(path.join(root, 'supabase/migrations/20261218100000_delivery_take_back_fix.sql'), 'utf8').replace(/--.*$/gm, '');
  const vars = (sql, fn) => { const s = sql.slice(sql.indexOf('function public.' + fn + '(')); return [...s.slice(s.indexOf('declare') + 7, s.indexOf('begin')).matchAll(/(?:^|[;,])\s*([a-z_]+)(?=[\s,])/g)].map(x => x[1]); };
  ok(vars(fix, 'dlv_take_back').includes('back_n') && !vars(fix, 'dlv_take_back').includes('n') && !vars(migC, 'dlv_send_pharmacy').includes('n') && /set n = greatest\(0, b\.n - cardinality\(r\.cs\)\) where b\.id = r\.batch_id/.test(fix), 'take back: no variable is named like the column dlv_batch.n');
  ok(vars(migC, 'dlv_take_back').includes('n'), 'the check above does see the old mistake');
}
// 18 Dec 2026: each member's cycle starts on the contract's Starting Day; All chronic opens on SLI SFP › Sarwa Life Insurance and
// shows active contracts only (a switch for the others)
{
  const sd = fs.readFileSync(path.join(root, 'supabase/migrations/20261219090000_cycle_start_day.sql'), 'utf8'), sdc = sd.replace(/--.*$/gm, '');
  const F = load(app, ['pad', 'isoOf', 'dmy', 'normDigits', 'phoneLocal', 'limitKind', 'chronicLimit', 'dlvMonthEnd', 'dlvNextMonth', 'DLV_FRESH_DAYS', 'DLV_SOON_DAYS', 'DLV_RUN_MAX', 'DLV_OUT', 'DLV_PERSON', 'DLV_ITEM', 'dlvAddDays', 'dlvPrexKind', 'dlvUsedUp', 'dlvCycleSpan', 'dlvMemberDay', 'dlvItemState', 'dlvEvalMember', 'CHR_SEL', 'CHR_DEFAULT', 'chrDefaultPick', 'chrTree', 'chrFilter', 'chrFilterLabel']);
  const sp = (C, d) => { const s = F.dlvCycleSpan(C, d); return s.start + '/' + s.end; };
  ok(sp('2027-01', 15) === '2027-01-15/2027-02-14', 'Starting Day 15: the January cycle is 15 Jan – 14 Feb');
  ok(sp('2027-01', 1) === '2027-01-01/2027-01-31' && sp('2027-01', 0) === '2027-01-01/2027-01-31', 'Starting Day 1 (or unknown): the calendar month, as before');
  ok(sp('2026-12', 20) === '2026-12-20/2027-01-19', 'a December cycle runs into January');
  ok(sp('2027-02', 31) === '2027-02-28/2027-03-30' && sp('2027-01', 31) === '2027-01-31/2027-02-27', 'day 31: the month\'s last day, the next cycle on the last day of the next month');
  const md = o => F.dlvMemberDay({ contract: '501', holder: 'HOLDER X', ...o });
  ok(md({ contractDays: { 501: 9 }, holderDays: { 'HOLDER X': 3 }, ci: { start_day: 5, members: 4 }, hd: { start_day: 2 } }).day === 9, 'day: the team\'s day for the contract wins');
  ok(md({ holderDays: { 'HOLDER X': 3 }, ci: { start_day: 5, members: 4 }, hd: { start_day: 2 } }).day === 3, 'day: then the team\'s day for the holder');
  ok(md({ ci: { start_day: 5, members: 4 }, hd: { start_day: 2 } }).day === 5 && md({ ci: { start_day: 5, members: 0 }, hd: { start_day: 2 } }).day === 2, 'day: then the contract\'s GlobeMed day (with members), else the holder\'s');
  ok(md({}).day === 1 && md({ contractDays: { 501: 40 } }).day === 1, 'day: nothing known (or nonsense) → the 1st');
  const line = (x = {}) => ({ member: '9000001', med_code: 'A', med_desc: 'TEST MED A', qty: 1, qty_type: 'Box', status: 'Ready to be dispensed', cov_start: '2026-06-01', cov_end: '2027-06-30', last_dist: '2026-12-01', ...x });
  const read = { d: { admin: { name: 'TEST', mobile: '01000000001' }, limits: [{ level: 'AML', desc: 'Annual Maximum Limit', limit: 100000, used: 0, balance: 100000 }, { level: 'Disease Related Condition', desc: 'Combined DRC Limitation for: • Chronic related conditions - Egypt • Pre-existing conditions - Egypt', limit: 20000, used: 0, balance: 20000 }] }, read_at: '2026-12-17T20:00:00Z' };
  const M = (x = {}) => ({ member: '9000001', lines: [line()], icare: read, mobile: '01000000001', hasCase: false, contractExpiry: '2027-06-30', ...x });
  const NOW = Date.parse('2026-12-18T10:00:00Z'), ev = (m, day) => F.dlvEvalMember({ ...m, span: day ? F.dlvCycleSpan('2027-01', day) : undefined }, '2027-01', '2026-12', NOW);
  ok(!ev(M({ contractExpiry: '2027-01-05' }), 6).out.includes('contract_ended') && ev(M({ contractExpiry: '2027-01-04' }), 6).out.includes('contract_ended'), 'contract ends 05/01, Starting Day 6 → renewal day, kept for a check; ended 04/01 → excluded');
  ok(ev(M({ contractExpiry: '2027-01-05' }), 1).warn.some(w => /Contract ends 05\/01\/2027, during the cycle/.test(w)), 'same contract, Starting Day 1 → contacted, with a warning');
  ok(ev(M({ contractExpiry: '2027-01-05' })).warn.some(w => /during the month/.test(w)), 'no cycle known (old way) → the calendar month, as before');
  ok(ev(M({ lines: [line({ cov_end: '2027-01-10' })] }), 15).out.includes('nothing_due') && ev(M({ lines: [line({ cov_end: '2027-01-10' })] }), 1).bucket === 'go', 'approval ends 10 Jan: not due for a cycle from 15 Jan, due for one from 1 Jan');
  ok(ev(M({ lines: [line({ cov_start: '2027-02-05' })] }), 15).bucket === 'go' && ev(M({ lines: [line({ cov_start: '2027-02-05' })] }), 1).out.includes('nothing_due'), 'approval starts 5 Feb: inside a 15 Jan – 14 Feb cycle, not inside January');
  ok(F.DLV_OUT.contract_ended === 'Contract ends before the member’s cycle starts', 'the reason says which date counts');
  // All chronic
  const tr = F.chrTree([['7', 'SLI SFP', 'Sarwa Life insurance', '50042177', 3, 3, 2, 0, 0, 6, true], ['7', 'SLI SFP', 'OTHER', '501', 2, 2, 2, 0, 0, 1, false], ['8', 'Sarwa Life Insurance', 'Y', '601', 9, 9, 9, 0, 0, 1, true]]);
  ok(tr.length === 2 && tr.find(a => a.id === '7').n === 3 && !tr.find(a => a.id === '7').holders.some(b => b.name === 'OTHER'), 'tree: a contract that ends before the cycle is left out (counts too)');
  ok(F.chrTree([['7', 'SLI SFP', 'OTHER', '501', 2, 2, 2, 0, 0, 1, false]], true).length === 1 && F.chrTree([['7', 'SLI SFP', 'OLD', '501', 2, 2, 2, 0, 0]]).length === 1, 'tree: shown with "ended contracts too"; rows of the old server (no flag) kept');
  ok(tr.find(a => a.id === '7').holders[0].contracts[0].day === 6, 'tree: the contract keeps its Starting Day');
  const dp = F.chrDefaultPick(tr); ok(dp && dp.carrier === '7' && dp.holder === 'Sarwa Life insurance', 'default branch: SLI SFP › Sarwa Life Insurance (not the carrier named Sarwa Life Insurance)');
  ok(F.chrDefaultPick([{ id: '8', name: 'Sarwa Life Insurance', holders: [] }]) === null && F.chrDefaultPick(null) === null, 'default branch: no SLI SFP → All members, as before');
  ok(JSON.stringify(F.chrFilter({ ended: 'show', page: 1 })) === '{"ended":"show"}' && F.chrFilterLabel({ ended: 'show' }) === 'ended contracts too', 'filter: the switch goes to the server and into the run record');
  ok(/T\.open\.add\('c:' \+ d\.carrier\); return pick\(d\.carrier, d\.holder, ''\)/.test(app) && /loadTree\(\)\.finally\(\(\) => \{ if \(!seq\) load\(\); \}\)/.test(app), 'the tab opens on the default branch once, and counts all members only when there is none');
  ok(/F\('Contracts', \['ended'\], sel\('ended'\)\)/.test(app) && /The contract’s Starting Day is ' \+ r\.day/.test(app) && /dlvCycleSpan\(getMonth\(\), r\.day\)/.test(app), 'the switch is in the filter bar; each member shows their own period (from the Starting Day)');
  // the loader and the case
  ok(/select\('contract,expiry,start_day,members,risk_carrier,risk_carrier_name'\)/.test(app) && /from\('holder_days'\)\.select\('policy_holder,start_day'\)/.test(app) && /m\.span = dlvCycleSpan\(C, m\.day\.day\)/.test(app), 'New cycle reads each contract\'s day and works out the member\'s cycle');
  ok(/cycle: res\.C \+ '-01', cycle_start: r\.m\.span \? r\.m\.span\.start : null/.test(app) && /cycleDay: r\.m\.span\.day, cycleEnd: r\.m\.span\.end/.test(app), 'the case keeps the member\'s cycle start (and day, end in its checks)');
  // the database
  ok(/add column if not exists cycle_start date/.test(sdc) && /check \(cycle_start is null or \(cycle_start >= cycle and cycle_start < cycle \+ interval '1 month'\)\)/.test(sdc), 'dlv_case.cycle_start: inside the delivery month');
  ok(/coalesce\(f->>'ended', ''\) = 'show' or m\.contract_expiry is null or m\.contract_expiry >= public\.cycle_start_of\(p_cycle, cd\.day\)/.test(sdc), 'chronic_match: active contracts unless "show"');
  ok(/jsonb_build_array\(rc, rn, h, c, n, mob, rdy, inc, oo, day, active\)/.test(sdc) && /'day', coalesce/.test(sdc) && /'cycle_start', public\.cycle_start_of/.test(sdc), 'tree and page give the Starting Day (and active / cycle start)');
  ok((sdc.match(/security invoker/g) || []).length === 4 && !/security definer/.test(sdc) && /revoke all on function public\.chronic_cycle_days\(\) from public, anon;/.test(sdc), 'the new functions run as the signed-in person; not for anon');
  ok(/\) as day, bool_or\(/.test(sdc) && /\) as active\n/.test(sdc), 'tree: day and active are named with AS (day is an SQL keyword; the release test found it)');
  ok(!/\bdrop (table|function)\b/i.test(sdc) && !/\bdelete\b/i.test(sdc), 'the migration deletes nothing');
  ok(/'contractDays'/.test(sdc) && /'holderDays'/.test(sdc) && /ci\.members, 0\) >= 1 then ci\.start_day/.test(sdc) && /from holder_days h/.test(sdc), 'the database uses the same day order as the app');
  // the member page: delivery days inside the member's cycle
  const { stripTypeScriptTypes } = await import('node:module');
  const ms = fs.readFileSync(path.join(root, 'supabase/functions/member/index.ts'), 'utf8').replace(/^export /gm, '');
  const MM = load(stripTypeScriptTypes(['addDays', 'monthEnd', 'nextSameDay', 'closedOf', 'cycleSpan', 'offerDays'].map(n => grab(ms, n)).join('\n')), ['addDays', 'monthEnd', 'nextSameDay', 'closedOf', 'cycleSpan', 'offerDays']);
  let D = MM.offerDays('2027-01-01', '2026-12-18', { leadDays: 2, closedDays: [] }, '2027-01-15');
  ok(D[0] === '2027-01-15' && D[D.length - 1] === '2027-02-14' && D.length === 31, 'member page: Starting Day 15 → days 15 Jan – 14 Feb');
  D = MM.offerDays('2027-01-01', '2026-12-18', { leadDays: 2, closedDays: [] });
  ok(D[0] === '2027-01-01' && D[D.length - 1] === '2027-01-31', 'member page: an older case (no cycle start) → the calendar month, as before');
  ok(MM.offerDays('2027-01-01', '2026-12-18', { closedDays: [] }, '2027-02-15')[0] === '2027-01-01', 'member page: a cycle start outside the case month is ignored');
  ok(MM.nextSameDay('2027-01-31') === '2027-02-28' && MM.nextSameDay('2026-12-20') === '2027-01-20', 'next cycle: same day next month (or its last day)');
  ok(/offerDays\(String\(c\.cycle\), (cairoToday\(\)|today), cfg, c\.cycle_start \? String\(c\.cycle_start\) : ''\)/.test(ms), 'the member page passes the case\'s cycle start');
  ok(/const APP_VERSION = '2026-12-2(1[b-z]|[2-9][a-z])'/.test(app), 'app version 2026-12-21b or later');
  ok(/el\('header', \{ class: 'dlh' \}/.test(app) && /'aria-label': 'Previous month'/.test(app) && /class: 'pspx-tabs dlh-tabs', role: 'tablist'/.test(app), '20e: the Chronic delivery header and underlined tabs');
  ok(/el\('div', \{ class: 'chr-filters' \},/.test(app) && /'Clear filters \(' \+ used \+ '\)'/.test(app) && /list: 'chr-net'/.test(app), '20d: All chronic filters in a labelled panel with one Clear');
  // ---- 20b (20 Dec 2026): i-CARE reads every chronic member; the case window shows the limits and the dispensing pharmacy ----
  const m20b = fs.readFileSync(path.join(root, 'supabase/migrations/20261224090000_icare_read_all.sql'), 'utf8');
  ok(/add column if not exists prio int not null default 0/.test(m20b) && /order by 2 desc, i\.read_at nulls first/.test(m20b) && /read_at < now\(\) - interval '30 days'/.test(m20b), '20b: a priority on the queue; each chronic member once a month, ready items first');
  ok(/revoke all on function public\.dlv_icare_refill\(int\) from public, anon, authenticated/.test(m20b) && /on conflict do nothing/.test(m20b) && /< 3/.test(m20b), '20b: the refill is server only, never doubles a waiting job, stops after 3 errors');
  ok(/new\.stage not in \('agreed', 'details_confirmed'\)/.test(m20b) && /interval '3 days'/.test(m20b) && /exception when others/.test(m20b), '20b: an agreed case asks a fresh read (never blocks the case)');
  ok(/if not public\.is_psp_mgr\(\) then raise exception/.test(m20b) && /prio = 3/.test(m20b), '20b: a read asked by a person goes first; only Supervisor / Senior / Admin');
  ok(!/Enter ?Claim|submit/i.test(m20b.replace(/^--.*$/gm, '')), '20b: nothing about Enter Claim or a submit (read-only)');
  const in20 = grab(srv, 'icareAutoEnqueue'); ok(/chronicWait \|\| 0\) < 300/.test(in20) && /dlv_icare_refill/.test(in20), '20b: the queue is filled again every 10 min while fewer than 300 wait');
  ok(/\.order\('prio', \{ ascending: false \}\)\.order\('requested_at'\)/.test(srv) && /dayReads: true/.test(srv) && /'keepAliveMin', 'dayReads'\]/.test(srv), '20b: highest priority first; day reads on by default and logged when changed');
  ok(/i-CARE reads \(all chronic members, read-only\)/.test(srv), '20b: the daily health report has the i-CARE reads line');
  ok(/dayReads: dayRd\.checked/.test(app) && /dlvIcareBox\(c\),/.test(app) && /isMgr\(\) && !wait/.test(app), '20b: Admin switch; the case window i-CARE box; Read now for managers');
  { const X = load(app, ['limitKind', 'LIMIT_LABEL', 'limitName', 'chronicLimit', 'limitLevel', 'dlvIcareSummary']);
    const d = { limits: [{ level: 'AML', desc: 'Annual Maximum', limit: 100000, used: 20000, balance: 80000 }, { level: 'Disease', desc: 'Combined DRC Limitation for: Chronic & Pre-existing', limit: 10000, used: 9500, balance: 500 }],
      cover: { expiry: '2027-03-31' }, meds: [{ code: 'A1', item: 'TESTMED A', prov: 'Test Pharmacy 1', date: '2026-12-02' }, { code: 'B1', item: 'TESTMED B', prov: 'Test Pharmacy 2', date: '2026-11-20' }, { code: 'C1', item: 'TESTMED C', prov: 'Test Pharmacy 1', date: '2026-11-01' }] };
    const s = X.dlvIcareSummary(d, new Date().toISOString());
    ok(s.lim.length === 2 && s.lim[0].level === 'red' && s.pharm.length === 2 && s.pharm[0].prov === 'Test Pharmacy 1' && s.pharm[0].items.length === 2 && s.pharm[0].last === '2026-12-02' && s.expiry === '2027-03-31' && !s.old && s.snapshot, '20b: the summary – limits with levels, pharmacies newest first with their items');
    const e = X.dlvIcareSummary({ limits: [{ level: 'AML', desc: 'Annual Maximum', limit: 1000, used: 1000, balance: 0 }] }, '2026-10-01T00:00:00Z');
    ok(e.exhausted && e.old && !e.snapshot && !e.pharm.length && X.dlvIcareSummary(null, '').old, '20b: exhausted, old read and no Snapshot are told'); }
}

// ---- 18 Dec 2026: a member link works until the member's own cycle ends + the link days ----
{
  const { stripTypeScriptTypes } = await import("node:module");
  const srvL = fs.readFileSync(path.join(root, "supabase/functions/portal/index.ts"), "utf8").replace(/^export /gm, "");
  const L = load(stripTypeScriptTypes(grab(srvL, "dlvLinkUntil")), ["dlvLinkUntil"]);
  const iso = (d) => d.toISOString();
  ok(iso(L.dlvLinkUntil("2026-12-01", "", 3)) === "2027-01-04T00:00:00.000Z", "link life without a cycle start: as before (month end + 3 days, until 4 Jan 00:00)");
  ok(iso(L.dlvLinkUntil("2026-12-01", "2026-12-06", 3)) === "2027-01-09T00:00:00.000Z", "link life from the Starting Day: cycle 6 Dec – 5 Jan + 3 days");
  ok(iso(L.dlvLinkUntil("2027-01-01", "2027-01-31", 2)) === "2027-03-02T00:00:00.000Z", "Starting Day 31 in January: cycle ends 27 Feb, + 2 days");
  ok(iso(L.dlvLinkUntil("2027-01-01", "2027-01-01", 3)) === iso(L.dlvLinkUntil("2027-01-01", "", 3)), "Starting Day 1 is the same as the calendar month");
  ok(iso(L.dlvLinkUntil("2026-12-01", "2027-01-06", 3)) === "2027-01-04T00:00:00.000Z" && iso(L.dlvLinkUntil("2026-12-01", "bad", 3)) === "2027-01-04T00:00:00.000Z", "a cycle start outside the month or not a date is ignored");
  ok(iso(L.dlvLinkUntil("2026-12-01", "", 99)) === "2027-01-11T00:00:00.000Z" && iso(L.dlvLinkUntil("2026-12-01", "", null)) === "2027-01-04T00:00:00.000Z", "link days are kept between 1 and 10 (default 3)");
  ok(/const until = dlvLinkUntil\(String\(c\.cycle\), c\.cycle_start \? String\(c\.cycle_start\) : '', cfg\.linkDays\);/.test(srvL), "the offer opens the link with the member's cycle");
  ok((app.match(/until the member’s cycle ends \+ /g) || []).length === 2 && !/until the month ends \+ /.test(app), "the app says the link works until the member’s cycle ends");
}
// ---- 18 Dec 2026 (CHR-002215 + delivery): SMO one case, SMO replies off the portal, two carriers, dispensed items apart ----
{
  const { stripTypeScriptTypes } = await import("node:module");
  const srv = fs.readFileSync(path.join(root, "supabase/functions/portal/index.ts"), "utf8").replace(/^export /gm, "");
  const A = load(app, ["SMO_DOMAIN", "isSmoAddr", "smoPortalBlocked", "smoPriorCases"]);
  ok(A.smoPortalBlocked(true, true, "smo@healpath.care", "") && A.smoPortalBlocked(true, true, "team@x.com", "SMO@HealPath.care"), "an email to SMO (To or Cc) may not also go to the member through the portal");
  ok(!A.smoPortalBlocked(true, false, "smo@healpath.care", "") && !A.smoPortalBlocked(true, true, "member@x.com", "") && !A.smoPortalBlocked(false, true, "smo@healpath.care", ""), "portal only, member emails and portal-off replies are not blocked");
  const now = Date.parse("2026-12-18T12:00:00Z");
  const P = A.smoPriorCases([{ member: "99990011", ticket: "CHR-T1", sent_at: "2026-12-10T10:00:00Z" }, { member: "99990011", ticket: "CHR-T2", created_at: "2026-12-14T10:00:00Z" },
    { member: "99990011", ticket: "CHR-OLD", sent_at: "2026-09-01T10:00:00Z" }, { member: "99990012", ticket: "CHR-X", sent_at: "2026-12-15T10:00:00Z" }], "9999-0011", now);
  ok(P.map((c) => c.ticket).join() === "CHR-T2,CHR-T1", "the member's SMO cases of the last 60 days, newest first, other members left out");
  ok(A.smoPriorCases([], "abc", now).length === 0, "no card → no warning");
  ok(/const prior = smoPriorCases\(SMO\.all, t\.member \|\| c0\.member\);/.test(app) && /Send a NEW request to SMO anyway\?/.test(app), "sending to SMO again warns and asks first");
  ok(/if \(t && t\.mergedInto\) \{ toast\(/.test(app) && /if \(t && t\.mergedInto && mode !== 'note'\) mode = 'note';/.test(app), "a merged ticket: SMO is sent from the main ticket; only a private note is written here");
  ok(/SB\.from\('smo_cases'\)\.select\(SMO_FIELDS\)\.is\('joined_into', null\)/.test(app), "the app leaves joined SMO cases out");
  ok((srv.match(/\.is\('joined_into', null\)/g) || []).length >= 10, "the server leaves joined SMO cases out of lists, counts and reports");
  ok(/\(await finalTicket\(h\.ticket\)\) !== no\) return smoRebuild/.test(srv), "the host hop stops when the host's ticket leads back here (no second case)");
  ok(/if \(!cur && nos\.length > 1\)/.test(srv) && /movedFrom = String\(cur\.ticket\)/.test(srv) && /auto\.ticket = no;/.test(srv), "a case on a merged ticket moves to the ticket it was merged into");
  ok(/is\('joined_into', null\)\.neq\('status', 'Closed'\)\.or\(`ticket\.eq\.\$\{r\.ticket\},linked_tickets\.cs\.\{\$\{r\.ticket\}\}`\)/.test(srv), "auto-close skips a ticket whose SMO case is still open");
  const mig = fs.readFileSync(path.join(root, "supabase/migrations/20261220090000_smo_one_case.sql"), "utf8");
  ok(/add column if not exists joined_into bigint references public\.smo_cases\(id\)/.test(mig) && !/\bdelete\b/i.test(mig.replace(/^--.*$/gm, "")), "joined_into added; nothing deleted");
  ok(/a\.ticket <> 'CHR-002309' or b\.ticket <> 'CHR-002215'/.test(mig) && mig.indexOf("set joined_into = 31, ticket = null") > 0 && mig.indexOf("set joined_into = 31, ticket = null") < mig.lastIndexOf("ticket = 'CHR-002215',"), "the join is guarded and frees CHR-002215 before case 31 moves there");
  // two carriers
  const F = load(app, ["DLV_CARRIERS_DEFAULT", "dlvCarriers", "dlvCarrierOk"]);
  ok(F.dlvCarriers({}).join() === "129,200" && F.dlvCarriers(null).join() === "129,200", "no setting yet → Sarwa Life Insurance (129) + SLI SFP (200)");
  ok(F.dlvCarriers({ dlvCarriers: ["129", "x", 7] }).join() === "129,7" && F.dlvCarriers({ dlvCarriers: [] }).length === 0, "the Admin list is kept (codes only); an empty list = every carrier");
  ok(F.dlvCarrierOk(["129", "200"], "200") && !F.dlvCarrierOk(["129", "200"], "199") && F.dlvCarrierOk([], "199"), "a carrier outside the list is left out");
  const mc = fs.readFileSync(path.join(root, "supabase/migrations/20261220100000_delivery_carriers.sql"), "utf8");
  ok(/array\['129', '200'\]/.test(mc) && (mc.match(/cardinality\(cr\.a\) = 0 or m\.risk_carrier = any\(cr\.a\)/g) || []).length === 2, "the database filters the tree and the member list by the same carrier list");
  ok(/'d', l\.last_dist/.test(mc) && /'wait', exists \(select 1 from icare_queue/.test(mc), "the member list has each medicine's dispense date and a waiting i-CARE read");
  ok(/\.\.\.dlvCarrierAdmin\(save\)/.test(app) && /save\('dlvCarriers', list\)/.test(app) && /Delivery carriers \(Admin › Pharmacy portal\)/.test(srv), "the carriers have an Admin screen (a settings event) and a health report line");
  ok(/if \(m\.carriers && !dlvCarrierOk\(m\.carriers, m\.carrier\)\) out\.push\('carrier'\);/.test(app), "the New cycle check leaves other carriers out, with a reason");
  // dispensed items apart
  const G = load(app, ["chrMeds", "chrMedGroups"]);
  const g = G.chrMedGroups({ meds: [{ m: "A", s: "Totally dispensed", d: "2026-12-05" }, { m: "B", s: "Ready to be dispensed", d: "2026-12-05" }, { m: "C", s: "Totally dispensed", d: "2026-12-03" }, { m: "D", s: "Partially dispensed" }] });
  ok(g.now.map((i) => i.medicine).join() === "B,D" && g.done.map((i) => i.medicine).join() === "A,C" && g.doneAt === "2026-12-05", "the page shows what is ready apart from what is already dispensed (with the date)");
  ok(/not offered again/.test(app) && /'Ready · ' \+ g\.now\.length/.test(app), "a dispensed item is never shown as ready");
  // the member is told the period and that it is one dispense
  const D = new Function(stripTypeScriptTypes(["DLV_MONTHS_AR", "dlvMonthAr", "dlvDmy", "dlvPeriodAr"].map((n) => grab(srv, n)).join("\n")) + "\nreturn { dlvPeriodAr };")();
  ok(D.dlvPeriodAr({ cycle: "2026-12-01", cycle_start: "2026-12-05" }) === "للفترة من 05/12/2026 إلى 04/01/2027", "the member's own period (Starting Day 5)");
  ok(D.dlvPeriodAr({ cycle: "2027-01-01", cycle_start: "2027-01-31" }) === "للفترة من 31/01/2027 إلى 27/02/2027" && /^لشهر /.test(D.dlvPeriodAr({ cycle: "2027-01-01" })), "day 31 in a short month; no start → the month as before");
  ok(/بيتصرف مرة واحدة بس في الفترة دي/.test(srv) && !/زي كل شهر لو تحب/.test(srv), "the offer says the medicine is dispensed once in the period (delivered or collected), never twice");
  ok(/select\('id,cycle,cycle_start,member_name,stage/.test(srv) && /m = dlvPeriodAr\(c\)/.test(srv), "reminders name the same period");
}

// ---- 18 Dec 2026 (live fix): list speed + SLI SFP's renewal day ----
{
  const ms = fs.readFileSync(path.join(root, "supabase/migrations/20261220110000_delivery_speed_renewal.sql"), "utf8");
  ok((ms.match(/m\.risk_carrier = any\(\(select public\.dlv_carriers\(\)\)::text\[\]\)/g) || []).length === 2 && !/cross join cr/.test(ms), "the carrier list is read once per query (no join – the list stays fast)");
  ok((ms.match(/cycle_start_of\(p_cycle, c?d\.day\) - 1\)/g) || []).length === 2 && (ms.match(/^\$\$;$/gm) || []).length === 3, "a contract ending the day before the cycle (renewal day) stays in the list");
  ok(/else array\(select distinct m\.risk_carrier from chronic_member m/.test(ms), "an empty Admin list = every carrier");
  const F = load(app, ['pad', 'isoOf', 'dmy', 'normDigits', 'phoneLocal', 'limitKind', 'chronicLimit', 'dlvMonthEnd', 'DLV_FRESH_DAYS', 'DLV_SOON_DAYS', 'DLV_OUT', 'DLV_PERSON', 'DLV_ITEM', 'dlvAddDays', 'dlvPrexKind', 'dlvUsedUp', 'dlvCycleSpan', 'dlvItemState', 'DLV_CARRIERS_DEFAULT', 'dlvCarriers', 'dlvCarrierOk', 'dlvEvalMember']);
  const line = { med_code: 'A', med_desc: 'TESTMED', status: 'Ready to be dispensed', last_dist: '2026-12-06', cov_start: '2026-01-01', cov_end: '2027-12-31' };
  const M = (exp) => ({ lines: [line], icare: null, mobile: '01000000000', contractExpiry: exp, span: F.dlvCycleSpan('2027-01', 6) });
  const r1 = F.dlvEvalMember(M('2027-01-05'), '2027-01', '2026-12'), r2 = F.dlvEvalMember(M('2027-01-04'), '2027-01', '2026-12');
  ok(!r1.out.includes('contract_ended') && r1.person.includes('renewal'), "contract ends 05/01, cycle from 06/01 → kept, a person checks the renewal");
  ok(r2.out.includes('contract_ended') && !r2.person.includes('renewal'), "contract ended earlier → still left out");
}
// ---- 18 Dec 2026: i-CARE Snapshot – medicines already approved in the member's period are never offered again ----
{
  const P = await import(new URL('../tools/portal-bridge/icare-parse.mjs', import.meta.url));
  const hid = (v) => " <input type='hidden' value='" + v + "' id='subcateg_desc' name='subcateg_desc'>";
  const row = (svc, cat, item, qa, claim, st, date) => [svc + hid(cat), 'TEST PHARMACY', 'I10-Test', item, '1', String(qa), claim, st, 'Dr Test', date + ' 10:00:00.0', '999', '1', '<a>View</a>', ''];
  const aa = [row('Chronic', 'Medication', 'TESTA1-TESTMED A 10 MG', 1, 'approved/ Submitted', 'Approved', '2026-12-10'),
    row('Prescription Medicine<p><font class=\'tbl_labels\'>Partially Dispensed</font></p>', 'Medication', 'TESTB2-TESTMED B', 2, 'approved/ Submitted', "Approved<p><font class='tbl_labels'>Fully Dispensed</font></p>", '2026-11-04'),
    row('Chronic', 'Medication', 'TESTC3-TESTMED C', 0, 'rejected/ Submitted', 'Rejected', '2026-12-11'),
    row('Doctors Visit', 'E-prescrition', 'Consultation', 1, 'approved/ Submitted', 'Approved', '2026-12-01'), ['bad']];
  const R = P.parseSnapshotRows(aa), M = P.snapshotMeds(R);
  ok(R.length === 4 && R[0].code === 'TESTA1' && R[0].cat === 'Medication' && R[0].service === 'Chronic' && R[0].date === '2026-12-10' && R[1].disp === 'Fully Dispensed', 'Snapshot rows: service, category, medicine code, date, dispense label');
  ok(M.map((x) => x.code).join() === 'TESTA1,TESTB2', 'only approved medication rows count (rejected, zero quantity and doctor visits left out)');
  const br = fs.readFileSync(path.join(root, 'tools/portal-bridge/icare-bridge.mjs'), 'utf8'); const rs = br.slice(br.indexOf('async function readSnapshot'), br.indexOf('class TooSlow'));
  ok(/fetch\('\/cfc\/get_snapshot_claims\.cfm', \{ method: 'POST'/.test(rs) && (rs.match(/fetch\(/g) || []).length === 2 && !/Enter Claim|src=FC|submit|approve\(|\.click\(/i.test(rs), 'the reader only reads the Snapshot page and its table (no Enter Claim, no submit, no click)');
  ok(/if \(v\('indnbr'\) !== member\) return \{ error:/.test(rs) && /meds = snapshotMeds\(parseSnapshotRows\(sn\.rows\)\)/.test(br), 'the Snapshot is checked to be this member before it is used');
  const srv = fs.readFileSync(path.join(root, 'supabase/functions/portal/index.ts'), 'utf8');
  ok((srv.match(/meds: icareMeds\(b\.meds\)/g) || []).length === 3, 'every i-CARE read keeps the medicines with the member');
  const { stripTypeScriptTypes } = await import('node:module');
  const I = new Function(stripTypeScriptTypes([grab(srv, 'cleanStr'), grab(srv, 'cleanNum'), grab(srv, 'icareMeds')].join('\n')) + '\nreturn { icareMeds };')();
  ok(I.icareMeds(null) === null && I.icareMeds([{ code: 'test-a1 ', date: '2026-12-10', qty: '1' }, { code: 'X', date: 'bad' }]).map((x) => x.code + x.date).join() === 'TESTA12026-12-10', 'the server keeps clean codes and real dates only');
  const F = load(app, ['pad', 'isoOf', 'dmy', 'normDigits', 'phoneLocal', 'limitKind', 'chronicLimit', 'dlvMonthEnd', 'DLV_FRESH_DAYS', 'DLV_SOON_DAYS', 'DLV_OUT', 'DLV_PERSON', 'DLV_ITEM', 'dlvAddDays', 'dlvPrexKind', 'dlvUsedUp', 'dlvCycleSpan', 'dlvItemState', 'DLV_CARRIERS_DEFAULT', 'dlvCarriers', 'dlvCarrierOk', 'dlvEvalMember']);
  const L = (c) => ({ med_code: c, med_desc: 'TESTMED ' + c, status: 'Ready to be dispensed', last_dist: '2026-12-05', cov_start: '2026-01-01', cov_end: '2027-12-31' });
  const read = (meds) => ({ read_at: '2026-12-18T10:00:00Z', d: { admin: {}, limits: [], meds } });
  const ev = (meds) => F.dlvEvalMember({ lines: [L('TESTA1'), L('TESTX9')], icare: read(meds), mobile: '01000000000', span: F.dlvCycleSpan('2026-12', 5) }, '2026-12', '2026-12', Date.parse('2026-12-18T12:00:00Z'));
  const r1 = ev([{ code: 'TESTA1', date: '2026-12-10' }]);
  ok(r1.items.map((i) => i.med_code).join() === 'TESTX9' && r1.later[0].state === 'dispensed' && r1.later[0].icare === '2026-12-10', 'approved in i-CARE inside the period (5 Dec – 4 Jan) → not offered; the other medicine still is');
  ok(ev([{ code: 'TESTA1', date: '2026-11-04' }]).items.length === 2, 'an approval from the period before does not block this one');
  ok(ev(null).warn.some((w) => /Snapshot not read yet/.test(w)) && ev(null).items.length === 2, 'no Snapshot yet → the GlobeMed file decides, with a note');
}
// ---- 18 Dec 2026: delivery test feedback – the month, dispense day, area, include after a check, offer right after ----
{
  const F = load(app, ['chrFilter', 'chrFilterLabel', 'CHR_SEL', 'chrDays', 'dlvDefaultMonth', 'dlvNextMonth', 'pad']);
  ok(F.dlvDefaultMonth('2026-12-18') === '2026-12', 'on 18 Dec the delivery month is December (day-20 members still to come)');
  ok(JSON.stringify(F.chrFilter({ dayFrom: '20', dayTo: '22', area: ' Hurghada ' })) === '{"area":"Hurghada","dayFrom":"20","dayTo":"22"}' && JSON.stringify(F.chrFilter({ dayFrom: '0', dayTo: '40' })) === '{}', 'dispense day 1–31 and area go to the server; nonsense days are dropped');
  ok(F.chrFilterLabel({ dayFrom: '20', dayTo: '22', area: 'Hurghada' }) === 'dispense day 20–22 › area Hurghada' && F.chrFilterLabel({ dayFrom: '18' }) === 'dispense day 18 or later', 'the run label names the day and the area');
  ok(F.chrDays({ meds: [{ d: '2026-12-20' }, { d: '2026-12-06' }, { d: '2026-12-20' }, { d: null }] }).join() === '6,20', 'the member’s dispense days come from the newest file');
  const dlg = app.slice(app.indexOf('function dlvCycleDialog('), app.indexOf('function dlvCheckRows('));
  ok(/const goAll = \(\) => \[\.\.\.lst\('go'\), \.\.\.lst\('person'\)\.filter\(r => ok2\.has\(r\.member\) && r\.e\.items\.length\)\]/.test(dlg) && !/lst\('out'\)\.filter\(r => ok2/.test(dlg), 'a person can include a checked “Needs a person” member – never an excluded one');
  ok(/personOk: \{ by: me\(\), at: new Date\(\)\.toISOString\(\), reasons: r\.e\.person \}/.test(dlg), 'who included a checked member, when and over which reasons is kept on the case');
  ok(/eq\('run_id', run\.id\)/.test(dlg) && /dlvOfferDialog\(res\.C, done, list\)/.test(dlg) && !/portalCall\(\{ action: 'dlv_offer'/.test(dlg), 'after the cases are made the offer dialog opens for them – nothing is sent from the check itself');
  ok(/Check ' \+ dmyMonth\(cur\) \+ ' instead'/.test(dlg), 'a check of a later month with nothing due offers the current month');
  const ms = fs.readFileSync(path.join(root, 'supabase/migrations/20261220120000_delivery_days_area_speed.sql'), 'utf8');
  ok(/'\\m\(is_member\|is_psp_mgr\)\\\(\\\)', '\(select public\.\\1\(\)\)'/.test(ms) && /q !~\* 'select'/.test(ms) && /alter policy %I on public\.%I/.test(ms) && !/drop policy/i.test(ms), 'the rules are rewritten to check once per query – same functions, nothing dropped');
  ok(/extract\(day from l\.last_dist\)::int between/.test(ms) && /x->>'prov' ilike/.test(ms) && /'pharm', \(select x->>'prov'/.test(ms) && (ms.match(/^\$\$;$/gm) || []).length === 3, 'the server filters by dispense day and area, and shows the pharmacy branch');
  const P = await import(new URL('../tools/portal-bridge/icare-parse.mjs', import.meta.url));
  const R = P.parseSnapshotRows([["Chronic <input type='hidden' value='Medication' name='subcateg_desc'>", 'Test Pharmacy - Test Area', 'I10', 'TESTA1-TEST', '1', '1', 'approved/ Submitted', 'Approved', 'Dr', '2026-12-10 10:00:00.0', '1', '1', '', '']]);
  ok(P.snapshotMeds(R)[0].prov === 'Test Pharmacy - Test Area', 'the pharmacy branch is kept with each approved medicine');
}
// ---- 19 Dec 2026: delivery feedback 2 – send to the ticked members, VIP / net filters, areas, the help line, bilingual pharmacy portal ----
{
  const F = load(app, ['chrFilter', 'chrFilterLabel', 'CHR_SEL', 'DLV_OFFER_STAGES', 'dlvExistOfferable', 'dlvAreasInput', 'DLV_AREAS_DEFAULT', 'dlvAreaEn', 'DLV_AREA_STAGES', 'dlvAreaCounts']);
  ok(JSON.stringify(F.chrFilter({ netMin: '2,000', staff: ' A-12, 345\n678 ' })) === '{"netMin":"2000","staff":"A-12,345,678"}' && JSON.stringify(F.chrFilter({ netMin: 'x', staff: ' ' })) === '{}', 'net from and staff codes go to the server cleaned');
  ok(F.chrFilterLabel({ netMin: '3000', staff: 'A,B,C,D' }) === 'net ≥ 3,000 EGP / month › staff code A, B, C +1', 'the run label names the net and the staff codes');
  ok(F.dlvExistOfferable([{ stage: 'prepared' }, { stage: 'offered' }, { stage: 'at_provider' }, { stage: 'agreed' }]).length === 2, 'a ticked member who already has a case: only an open case gets the offer');
  ok(F.dlvAreasInput(' A | a \n\nB<x>\nA | a\n') .join('/') === 'A | a/B x', 'the Admin area list is cleaned and has no duplicates');
  ok(F.dlvAreaEn('المعادي | Maadi') === 'Maadi' && F.dlvAreaEn('Somewhere') === 'Somewhere', 'the board shows the English area name');
  const R = F.dlvAreaCounts([{ stage: 'agreed', area: 'X', slot_date: '2026-12-22' }, { stage: 'ready', area: 'X', slot_date: '2026-12-23' }, { stage: 'cancelled', area: 'X', slot_date: '2026-12-22' }, { stage: 'details_confirmed', area: 'Y', slot_date: '2026-12-22' }, { stage: 'agreed', area: 'Y', slot_date: '2027-02-01' }], ['2026-12-22', '2026-12-23']);
  ok(R.length === 2 && R[0].area === 'X' && R[0].n === 2 && R[1].n === 1, 'orders by area and day: open stages in the days shown only');
  const dlg = app.slice(app.indexOf('function dlvCycleDialog('), app.indexOf('function dlvCheckRows('));
  ok(/res\.exist = \[\]/.test(dlg) && /\.eq\('cycle', C \+ '-01'\)(?:\.is\('removed_at', null\))?\.in\('member', hc/.test(dlg) && /if \(!go\.length\) \{ closeDialog\(\); return dlvOfferDialog\(res\.C, done, ex\); \}/.test(dlg), 'ticked members already in the cycle get the offer on their own case – never a second case');
  const one = app.slice(app.indexOf('function dlvNotSent('), app.indexOf('function dlvOfferButtons('));
  ok(/wa_test_add/.test(one) && /ME\.role === 'admin'/.test(one) && /confirm\(/.test(one), 'not a test number: an Admin can add it and send, after a question');
  const btn = app.slice(app.indexOf('function dlvOfferButtons('), app.indexOf('function dlvOfferButtons(') + 3000);
  ok(!/openDialog\('Offer not sent'[^\n]*reopen\(\)/.test(btn) && /dlvNotSent\(c, /.test(btn), 'the reason a case was not sent stays on screen (the case window no longer covers it)');
  const srvP = fs.readFileSync(path.join(root, 'supabase/functions/portal/index.ts'), 'utf8');
  const w = srvP.slice(srvP.indexOf("case 'wa_test_add':"), srvP.indexOf("case 'wa_config':"));
  ok(/isAdmin\(who\)/.test(w) && /next\.length > 5/.test(w) && /await log\(/.test(w) && /WA_APP_ONLY = new Set\(\['wa_status', 'wa_config', 'wa_test_add'/.test(srvP), 'adding a test number: Admin only, at most 5, logged, never with the bridge token');
  ok(/للاستفسار: واتساب فريق الأدوية المزمنة \$\{DLV_HELP_WA\} أو \$\{DLV_HELP_MAIL\}/.test(srvP) && /member areas: /.test(srvP), 'the offer message ends with the help line; the health report names the area list');
  const mem = fs.readFileSync(path.join(root, 'supabase/functions/member/index.ts'), 'utf8').replace(/^export /gm, '');
  const { stripTypeScriptTypes } = await import('node:module');
  const MN = ['DEFAULT_WINDOWS', 'DEFAULT_AREAS', 'HELP', 'areasOf', 'normPhone', 'MAP_RE', 'clean', 'SELF_REASONS', 'checkAnswer'];
  const M = load(stripTypeScriptTypes(MN.map((n) => grab(mem, n)).join('\n')), MN);
  ok(JSON.stringify(M.DEFAULT_AREAS) === JSON.stringify(F.DLV_AREAS_DEFAULT) && M.HELP.wa === '01011990539' && M.HELP.mail === 'Chronic@sarwa.life', 'the app and the member page have the same area list and help line');
  ok(M.areasOf({}).length === M.DEFAULT_AREAS.length && M.areasOf({ areas: ['A | a', '  ', 'B'] }).join('/') === 'A | a/B', 'the Admin list replaces the default one');
  const C = { items: [{ medicine: 'TESTMED' }] }, good = { choice: 'delivery', items: [0], slot_date: '2026-12-22', slot_window: 'W', destination: 'home', address: 'Test street 12, flat 3' };
  ok(!M.checkAnswer(good, C, ['2026-12-22'], ['W'], M.DEFAULT_AREAS).ok && M.checkAnswer({ ...good, area: M.DEFAULT_AREAS[0] }, C, ['2026-12-22'], ['W'], M.DEFAULT_AREAS).value.area === M.DEFAULT_AREAS[0]
    && M.checkAnswer({ ...good, area: 'Test town' }, C, ['2026-12-22'], ['W'], M.DEFAULT_AREAS).ok && M.checkAnswer(good, C, ['2026-12-22'], ['W']).ok, 'the area is needed (a listed one or a written one); older callers without a list still work');
  const page = fs.readFileSync(path.join(root, 'm.html'), 'utf8');
  ok(/id: 'areaSel'/.test(page) && /'منطقة تانية…'/.test(page) && /اختار المنطقة/.test(page) && /wa\.me\/2/.test(page), 'the member page: an area list with “another area”, and a tap-to-WhatsApp help line');
  const pv = fs.readFileSync(path.join(root, 'provider.html'), 'utf8'), pvs = pv.slice(pv.indexOf('<script>') + 8, pv.lastIndexOf('</script>'));
  const PV = new Function('localStorage', 'document', 'window', pvs.slice(0, pvs.indexOf('const $ = s =>')) + '\nreturn { L, SRV_EN, ST, NEXT, FAIL, S };')({ getItem: () => '{}' }, {}, {});
  const kAr = Object.keys(PV.L.ar).sort().join(), kEn = Object.keys(PV.L.en).sort().join();
  ok(kAr === kEn && Object.values(PV.ST).every((x) => x[0] && x[1]) && Object.values(PV.NEXT).flat().every((x) => x[1] && x[2]) && PV.FAIL.every((x) => x[0] && x[1]), 'the pharmacy portal has every word in Arabic and English');
  const prov = fs.readFileSync(path.join(root, 'supabase/functions/provider/index.ts'), 'utf8');
  const srvAr = [...prov.matchAll(/(?:error|fail)\(?[:(]\s*'([^']*[\u0600-\u06FF][^']*)'/g)].map((m) => m[1]).filter((x) => !/\$\{/.test(x));
  ok(srvAr.length > 5 && srvAr.every((m) => PV.SRV_EN[m]), 'every Arabic message of the pharmacy server has its English text in the portal');
  ok(/area: c\.area \|\| '',\n/.test(prov.replace(/\r\n/g, '\n')) && /if \(addr\) Object\.assign\(v, \{ full_phone/.test(prov), 'the pharmacy sees the area (district only) from the start; the address still only from “Ready”');
  const mg = fs.readFileSync(path.join(root, 'supabase/migrations/20261221090000_delivery_vip_net_area.sql'), 'utf8');
  ok(/add column if not exists staff_code text, add column if not exists net numeric/.test(mg) && /f->>'netMin'/.test(mg) && /f->>'staff'/.test(mg) && /'net', \(select round\(sum/.test(mg) && (mg.match(/^\$\$;$/gm) || []).length === 2, 'the server filters by net and staff code and shows both');
  const sy = fs.readFileSync(path.join(root, 'tools/mail-bridge/Sync-ChronicHistory.ps1'), 'utf8');
  ok(/\$sig = 'h2\|'/.test(sy) && /'Staff Code'/.test(sy) && /'Total Price'/.test(sy) && /'Copayment'/.test(sy) && /staff_code = /.test(sy) && /net = \$v\.net/.test(sy), 'the GlobeMed sync sends the Staff Code and the net with every line (once more, at night)');
}
// ---- 19 Dec 2026 (b): offer sent again, the short sentence, like the PSP – approval upload → WhatsApp dispensed / delivered + rating ----
{
  const { stripTypeScriptTypes } = await import('node:module');
  const pv = fs.readFileSync(path.join(root, 'supabase/functions/provider/index.ts'), 'utf8');
  const V = load(stripTypeScriptTypes(pv).replace(/^export /gm, ''), ['normPhone', 'chosenItems', 'HELP_LINE', 'CO_AR', 'WA_RATING', 'WA_RATING_Q', 'DAYS_AR', 'slotAr', 'dispensedText', 'deliveredText', 'memberGate', 'approvalFile', 'BULK_TO']);
  const srvP = fs.readFileSync(path.join(root, 'supabase/functions/portal/index.ts'), 'utf8');
  const PO = load(stripTypeScriptTypes(['WA_RATING', 'WA_RATING_Q'].map((n) => grab(srvP, n)).join('\n')), ['WA_RATING', 'WA_RATING_Q']);
  ok(JSON.stringify(PO.WA_RATING) === JSON.stringify(V.WA_RATING) && PO.WA_RATING_Q === V.WA_RATING_Q, 'the delivery rating poll has exactly the PSP options (the vote is matched by its text)');
  const C = { id: 7, member_name: 'TEST Member', items: [{ medicine: 'A' }, { medicine: 'B' }], slot_date: '2026-12-26', slot_window: '09:00–13:00' };
  const d1 = V.dispensedText({ ...C, approval_path: 'x' }, 'TEST Pharmacy', true), d2 = V.dispensedText({ ...C, slot_date: null }, 'TEST Pharmacy', false), d3 = V.deliveredText(C, 'TEST Pharmacy');
  ok(/أهلاً TEST/.test(d1) && /اتصرف من TEST Pharmacy ✅/.test(d1) && /في الطريق ليك/.test(d1) && /يوم السبت 26\/12 من 09:00–13:00/.test(d1) && /مرفق صورة الموافقة/.test(d1) && d1.includes('01011990539') && d1.includes('ثروة لايف للتأمين') && !/ساروا/.test(d1), 'dispensed: on the way on the chosen day, the approval attached, the help line');
  ok(/جاهز تستلمه من الصيدلية/.test(d2) && !/في الطريق/.test(d2), 'a pharmacy that does not deliver: ready to collect');
  ok(/تم توصيل علاجك الشهري بنجاح/.test(d3) && /قيّم الخدمة/.test(d3) && d3.includes('Chronic@sarwa.life'), 'delivered: thank you + the rating poll after it');
  const W = { on: true, memberOn: true, testNumbers: ['01000000077'] };
  ok(V.memberGate(W, { testOnly: true }, '01000000077').ok && !V.memberGate(W, { testOnly: true }, '01000000078').ok && V.memberGate(W, { testOnly: false }, '01000000078').ok
    && !V.memberGate({ ...W, memberOn: false }, { testOnly: false }, '01000000077').ok && !V.memberGate({ ...W, on: false }, {}, '01000000077').ok && !V.memberGate(W, { testOnly: false }, '123').ok, 'member delivery messages: WhatsApp + member messages on, a valid mobile, test numbers only while offers are “test numbers only”');
  const B = (hex, n = 300) => { const a = new Uint8Array(n); hex.match(/../g).forEach((x, i) => { a[i] = parseInt(x, 16); }); return a; };
  ok(V.approvalFile('application/pdf', B('25504446')).ext === 'pdf' && V.approvalFile('image/jpeg', B('ffd8ff')).ext === 'jpg' && V.approvalFile('image/png', B('89504e47')).ext === 'png'
    && V.approvalFile('application/pdf', B('ffd8ff')).error && V.approvalFile('text/html', B('3c68746d')).error && V.approvalFile('application/pdf', B('25504446', 50)).error && V.approvalFile('application/pdf', B('25504446', 6 * 1024 * 1024 + 1)).error, 'the approval: a real PDF or picture (checked by its first bytes), 6 MB at most');
  ok(!V.BULK_TO.includes('dispensed') && /if \(String\(b\.to \|\| ''\) === 'dispensed'\) \{ const \[c0\] = await myCases\(p, \[\+b\.case_id\]\); if \(!c0\)[\s\S]{0,60}const p0 = \(await pullsFor[\s\S]{0,260}!c0\.approval_path && !\['planned', 'done'\]\.includes\(\(p0 \|\| \{\}\)\.state\)\) return json\(\{ error: 'ارفع الموافقة أولاً' \}/.test(pv) && /if \(c\.stage !== 'ready'\)/.test(pv), 'dispensed only one case at a time, from “ready”, with its uploaded approval');
  ok(/storage\.from\('chronic'\)\.upload\(path, bytes, \{ contentType: String\(b\.mime\), upsert: false \}\)/.test(pv) && /adminLog\('approval uploaded'/.test(pv) && /adminLog\('member WhatsApp: ' \+ kind/.test(pv), 'the upload is kept (never overwritten) and logged; every member message (or why not) is logged');
  ok(/const member = c && c\.stage === 'delivered' \? await memberMsg\(p, c, 'delivered'\)/.test(pv) && /if \(!error && kind === 'delivered'\)/.test(pv), '“delivered” on the portal tells the member, then the rating poll (once – the ref is unique)');
  const mg = fs.readFileSync(path.join(root, 'supabase/migrations/20261222090000_delivery_approval_upload.sql'), 'utf8');
  ok(/if p_to = 'dispensed' and c\.approval_path is null then raise exception 'Upload the approval first'/.test(mg) && /grant execute on function public\.dlv_member_rate\(bigint, int, text\) to service_role/.test(mg) && /if c\.rating is not null then return 'already rated'/.test(mg) && !/drop |delete /i.test(mg), 'the database: no “dispensed” from the portal without the approval; a member rates once, server only');
  ok(/update\(\{ ref: 'dlv:' \+ c\.id \+ ':offer@' \+ Date\.now\(\) \}\)\.eq\('ref', 'dlv:' \+ c\.id \+ ':offer'\)\.not\('status', 'in', '\(queued,sending\)'\)/.test(srvP)
    && srvP.indexOf(":offer@' + Date.now()") < srvP.indexOf("db.rpc('dlv_offer_open'"), 'an offer sent before is put aside BEFORE the new link is made – a second offer no longer fails on the unique ref (and no longer kills the link)');
  ok(/r\.purpose === 'dlv_rating'/.test(srvP) && /db\.rpc\('dlv_member_rate'/.test(srvP) && /dlv:\(\\d\+\):\(\?:offer\|remind\|dispensed\|delivered\|rating\)/.test(srvP), 'the member’s vote is saved on the delivery case');
  const m = fs.readFileSync(path.join(root, 'm.html'), 'utf8'); const pg = fs.readFileSync(path.join(root, 'provider.html'), 'utf8');
  ok(!/كود الاستلام/.test(m) && /هتوصلك رسالة واتساب من ثروة لايف أول ما الصيدلية تصرف علاجك/.test(m), 'the member page: no delivery code; it says the WhatsApp updates will come');
  ok(/ready: \[\['upload', /.test(pg) && /call\('upload_approval'/.test(pg) && /'ready', 't_ready', c => c\.stage === 'ready'\],/.test(pg), 'the pharmacy portal: “Upload the approval & dispensed” on ready cases, no bulk dispensed');
  ok(/dlv_dispensed: '🚚 Member: dispensed \+ approval'/.test(app) && /createSignedUrl\(c\.approval_path, 300\)/.test(app) && !/' · code ' \+ c\.delivery_code/.test(app), 'the team sees the uploaded approval and the delivery messages; the code is gone');
}
// ---- 20 Dec 2026 (a): members list speed, agents' WhatsApp, the chosen pharmacy, the Cases table, All chronic first ----
{
  const mg = fs.readFileSync(path.join(root, 'supabase/migrations/20261223090000_delivery_agents_speed.sql'), 'utf8');
  ok(/or m\.net >= \(f->>'netMin'\)::numeric\)/.test(mg) && /upper\(btrim\(m\.staff\)\) = any\(/.test(mg) && /'net', pg\.net, 'staff', pg\.staff,/.test(mg) && !/having sum\(coalesce\(l\.net/.test(mg),
    'the Net ≥ and VIP filters read the number kept on the member (no adding up of 320 000 lines per search – the statement timeout)');
  ok(/r := r \|\| jsonb_build_object\('extras', public\.chronic_member_extras\(\)\)/.test(mg) && /revoke all on function public\.chronic_member_extras\(\) from public, anon, authenticated/.test(mg), 'net and Staff Code are counted when the member table is rebuilt after the sync');
  ok(/if by_name is not null and by_name = ag\.name then return null; end if;/.test(mg) && /on conflict do nothing/.test(mg) && /exception when others then/.test(mg) && /a\.on_wa/.test(mg) && /coalesce\(\(wa->>'on'\)::boolean, false\) is not true/.test(mg),
    'agents’ WhatsApp: only to an agent with a number, never their own change, once per case and step, never blocks the case change, only while WhatsApp is on');
  ok(/'Case #' \|\| c\.id \|\| ' – ' \|\| coalesce\(nullif\(split_part/.test(mg) && /right\(c\.member, 4\)/.test(mg) && !/c\.mobile|c\.address|c\.member_name \|\|/.test(mg.slice(mg.indexOf('function public.dlv_agent_text'), mg.indexOf('function public.dlv_case_agent_wa'))),
    'the agent’s message: first name + last 4 of the card only, no mobile or address');
  ok(/for insert with check \(public\.is_psp_mgr\(\)\)/.test(mg) && /'agent WhatsApp: '/.test(mg) && !/for delete/.test(mg) && /not public\.is_psp_mgr\(\) and new\.agent is distinct from me/.test(mg),
    'agent numbers: a Supervisor / Senior / Admin sets them (logged); only they assign a case to someone else');
  const { stripTypeScriptTypes } = await import('node:module'); const srvP = fs.readFileSync(path.join(root, 'supabase/functions/portal/index.ts'), 'utf8');
  ok(/if \(r\.kind === 'team'\) \{ const why = await dlvAgentCheck\(r\);/.test(srvP) && /not an agent’s number any more/.test(srvP) && /Agents’ WhatsApp \(case updates\)/.test(srvP), 'the PC sends an agent update only to an active agent’s number; the daily report counts them');
  ok(/const tabs = \[\['all', 'All chronic'\], \['dash', 'Dashboard'\], \['board', 'Cases'\]/.test(app) && /r\.params\.get\('case'\) \? 'board' : 'all'/.test(app), 'All chronic first, then Cases; a link with ?case= opens the case');
  const T = load(app, ['dlvStep', 'DLV_TRACK', 'DLV_PRE_SEND']);
  ok(T.dlvStep('offered') === 0 && T.dlvStep('details_confirmed') === 2 && T.dlvStep('ready') === 3 && T.dlvStep('dispensed') === 4 && T.dlvStep('rated') === 5 && T.dlvStep('cancelled') === undefined && T.DLV_TRACK.length === 6, 'the progress track of a case');
  ok(T.DLV_PRE_SEND.includes('details_confirmed') && !T.DLV_PRE_SEND.includes('at_provider'), 'the pharmacy is chosen only before the case is sent');
  ok(/chosen: !!g\.pref && p\.id === g\.pref/.test(app) && /\(b\.ok - a\.ok\) \|\| \(b\.chosen - a\.chosen\)/.test(app) && /pref: c\.pref_pharmacy \|\| null/.test(app), '“📤 Send to pharmacy” starts with the pharmacy chosen on the case');
  ok(/function dlvBulkBar\(set, redraw\)/.test(app) && /\.in\('stage', DLV_PRE_SEND\)/.test(app) && /dlvAgentAdmin\(save\)/.test(app) && /save\('dlvAgentWa', \{ on: !on \}\)/.test(app), 'ticked cases: agent, pharmacy, send; the agents’ switch is an Admin setting');
}
// ---- 20c (19 Dec 2026): Net falls back to the medicine cost, the area from the pharmacy, the totals of a selection, the member card ----
{
  const mc = fs.readFileSync(path.join(root, 'supabase/migrations/20261225090000_chronic_cost_area_card.sql'), 'utf8');
  ok(/coalesce\(m\.net, m\.monthly_cost\) >= \(f->>'netMin'\)::numeric/.test(mc), '20c: Net ≥ uses GlobeMed’s net, else the monthly medicine cost (it found nobody while the net was empty)');
  ok(/'contact', count\(\*\) filter \(where rdy and mob and not oo and not inc\)/.test(mc) && /'amount_contact'/.test(mc) && /x as materialized/.test(mc), '20c: the totals – who to contact now and what it costs');
  ok(/'area', public\.member_area\(pg\.member\)/.test(mc) && /function public\.chronic_areas\(\)/.test(mc), '20c: the area on each member and in the Area box');
  ok(/security invoker/.test(mc.slice(mc.indexOf('function public.chronic_member_card'))) && /'mobile', m\.mobile_masked/.test(mc) && /to_jsonb\(m\) - 'mobile_masked'/.test(mc) && !/member_contact/.test(mc), '20c: the member card follows the table rules and shows only the masked mobile');
  ok(!/\b(delete|update|insert)\b/i.test(mc.replace(/^--.*$/gm, '')), '20c: read-only functions only');
  const T = load(app, ['pharmArea', 'chrAmount']);
  ok(T.pharmArea('Dr. Adel Pharmacy - Kalioub Master Provider') === 'Kalioub' && T.pharmArea('sss pharmacy ( Al Agouza )') === 'Al Agouza' && T.pharmArea('El Ezaby Master Provider') === null && T.pharmArea('') === null && T.pharmArea('Seif - Nasr City Branch') === 'Nasr City' && T.pharmArea('Masr Pharmacies Care - Master') === null && T.pharmArea('Dr.Narden Rafek(wales Pharmacy) - Master') === null, '20c: the area from the pharmacy name');
  ok(T.chrAmount({ net: 1200, cost: 3000 }).kind === 'net' && T.chrAmount({ net: null, cost: 3000 }).v === 3000 && T.chrAmount({ net: 0, cost: 0 }) === null && T.chrAmount(null) === null, '20c: net when it is in, else the medicine cost');
  ok(/rows\.map\(r => el\('tr', pspClick\(\{ class: ticked\.has\(r\.member\) \? 'sel' : '', title: 'Open the member card' \}, \(\) => chrMemberCard\(/.test(app) && /chrRpc\('chronic_member_card', \{ p_member: r\.member \}\)/.test(app), '20c: clicking a member opens the member card');
  ok(/chrKpis\(\), chrSumBox\(\), pspT\(/.test(app) && /mobile: 'yes', items: 'ready', cycle: 'out', optout: 'no'/.test(app), '20c: the totals line and “Tick the N to contact”');
}
{ // 21a (20 Dec 2026): the i-CARE approval pull – pilot, dry run by default, the agent's ✓, never twice
  const m = fs.readFileSync(path.join(root, 'supabase/migrations/20261226090000_icare_pull.sql'), 'utf8');
  const pull = fs.readFileSync(path.join(root, 'tools/portal-bridge/icare-pull.mjs'), 'utf8');
  const prov = fs.readFileSync(path.join(root, 'supabase/functions/provider/index.ts'), 'utf8');
  ok(/dry\s+boolean not null default true/.test(m) && /coalesce\(\(cfg->>'dry'\)::boolean, true\) is not false/.test(m) && /if r\.dry then raise exception 'Dry run/.test(m), '21a: a pull is a DRY RUN unless the Admin turned dry run off; ✓ is refused on a dry run');
  ok(/coalesce\(\(cfg->>'on'\)::boolean, false\) is not true then raise exception 'The approval pull is switched off/.test(m), '21a: off by default (kill switch)');
  ok(/icare_pull_live on public\.icare_pull \(case_id\) where status not in \('cancelled', 'failed', 'skipped'\) and not dry/.test(m) && /The approval was already pulled for this case/.test(m), '21a: one real pull per case – never twice');
  ok(/p_fp is distinct from r\.fp then raise exception 'The i-CARE screen changed/.test(m) && /if r\.status <> 'waiting'/.test(m), '21a: the agent approves THIS screen only (fingerprint), and only while it waits');
  ok(/when m\.partial > 0 or \(m\.ready > 0 and m\.dispensed > 0\) then 'partial'/.test(m) && /when m\.ready > 0 then 'posted'/.test(m) && /new\.stage = 'agreed' and old\.stage is distinct from 'agreed' and coalesce\(new\.mtype, dlv_member_type\(new\.member\)\) = 'posted' then new\.urgent := true/.test(m), '21a: the member type from the GlobeMed lines; a posted member who agrees is Top urgent');
  ok(/'dispensed' and c\.cycle_start is not null\s+then greatest\(now\(\), \(c\.cycle_start::timestamp at time zone 'Africa\/Cairo'\)\)/.test(m), '21a: "dispensed" members are pulled at 00:00 Cairo on their day');
  ok(!/\b(delete|truncate)\b/i.test(m.replace(/--.*$/gm, '')), '21a: the migration deletes nothing');
  const sp = fs.readFileSync(path.join(root, 'supabase/migrations/20261231130000_scheduled_pull.sql'), 'utf8');
  ok(/if st = 'done' and \(r\.dry or r\.status <> 'approved'\) then return jsonb_build_object\('error', 'a ✓ without the agent’s ✓ – refused'\)/.test(sp) && /db\.rpc\('icare_pull_finish'/.test(srv), '21a: the server refuses a "done" without the agent’s ✓ (or automatic after the pilot)');
  ok(/not r\.dry and coalesce\(\(cfg->>'auto'\)::boolean, false\) and coalesce\(p_v, 0\) >= 22 and icare_pull_pilot_done\(\) >= 20 then 'auto' else 'assisted'/.test(sp) && /waiting_at < now\(\) - interval '10 minutes'/.test(sp), '21a: automatic only after 20 agent-approved pulls AND the Admin switch');
  ok(/if x\.status = 'approved' then perform icare_pull_finish\(x\.id, 'done', 'unconfirmed'/.test(sp), '21a: a PC that stops after the agent’s ✓ is never "failed" (no second pull)');
  ok(/if \(job\.dry\) \{   \/\/ DRY RUN: ✗, never ✓/.test(pull) && /if \(st !== 'approved' \|\| !ans \|\| ans\.fp !== fp/.test(pull) && /rowsFp\(again\.rows\) !== fp/.test(pull), '21a (PC): dry run presses ✗; ✓ only after the agent’s ✓ on the same screen, re-read just before');
  ok(/return pressed \? result\('done'/.test(pull) && /approvedSince\(snapshotRows\(sn\.rows\), job\.since\)/.test(pull), '21a (PC): after ✓ it is "done" whatever happens; the Snapshot is read first');
  ok(/p_to = 'dispensed' and c\.approval_path is null and not exists \(select 1 from icare_pull where case_id = c\.id and not dry and status in/.test(sp) && /!c0\.approval_path && /.test(prov), '21a: the pharmacy may mark "dispensed" when the pulled approval is already on the case (22a: or a real one is planned)');
  ok(/dlvIcareBox\(c\), dlvPullBox\(c, reopen\),/.test(app) && /SB\.rpc\('icare_pull_decide', \{ p_id: r\.id, p_ok: true, p_fp: r\.fp, p_qty: q \}\)/.test(app) && /\.\.\.dlvAgentAdmin\(save\), \.\.\.dlvPullAdmin\(save\)\]/.test(app), '21a (app): the pull box on the case (agent’s ✓ with the fingerprint) and the Admin switch');
  ok(/dlvTypeTags\(c\), dlvWaTag\(c\)\)\)\),/.test(app) && /out\.sort\(\(a, b\) => \(b\.urgent === true\) - \(a\.urgent === true\)\)/.test(app) && /icare_code: ic \|\| null/.test(app), '21a (app): type + Top urgent tags, urgent first, the pharmacy’s i-CARE code');
}
{ // 21b (20 Dec 2026): the pull rebuilt on the REAL i-CARE screens (walked through live with the team on the test card)
  const pull = fs.readFileSync(path.join(root, 'tools/portal-bridge/icare-pull.mjs'), 'utf8');
  ok(/#ProviderSearch_body input\[name=txtnpcod\]/.test(pull) && /end\\s\*date/.test(pull) && /includes\("'" \+ code \+ "'"\)/.test(pull), '21b (PC): Provider search by the code box (txtnpcod), the active row only (no Enddate), matched on setProvider(…,CODE)');
  ok(/\[id\^=jqi_state0_buttonYes\]/.test(pull) && /a\[onclick\*="med_check0"\]/.test(pull) && /input\[name=txtQtyDispensed\]/.test(pull), '21b (PC): the in-page "already prepared" box (Yes), Submit (med_check0), the real Dispensed Qty boxes');
  ok(/input\[type=image\]\[src\*="butt1"\]/.test(pull) && /a:has\(img\[src\*="X-icon"\]\)/.test(pull), '21b (PC): ✓ = butt1 image, ✗ = the X-icon link (goes back, saves nothing)');
  ok(/v > \(R\.rows\[k\]\.max \|\| R\.rows\[k\]\.presc\)/.test(pull) && /every quantity is 0 – nothing approved/.test(pull), '21b (PC): i-CARE’s quantity rules checked BEFORE ✓');
  ok(/#WorkArea input\[type=password\]/.test(pull) && /NOT saved\. Check the Snapshot before asking again/.test(pull), '21b (PC): i-CARE signed out at ✓ → reported "NOT saved", never "done"');
  ok(/fresh = \(rows, code\) => pulledRows\(rows, code, pressAt\)/.test(pull) && /f = fresh\(sn2\.rows, job\.code\); if \(f\.length >= mine\.length\) mine = f/.test(pull) && /eobByPrint\(page, mine\[0\]\.print, mine\[0\]\.ssnbr\)/.test(pull) && !/searchParams\.get\('numSeq'\)/.test(pull), '21b (PC): the SSNBR from the Snapshot (numSeq is random, never used); the EOB by Print when the window fails');
  ok(/'Amount \(EGP\)'/.test(app) && /At least one medicine above 0/.test(app), '21b (app): the agent sees signa, unit and the amount; whole numbers 0 … prescribed, not all 0');
}
{ // 21c (20 Dec 2026): the delivery cycle end to end – Remove / Restore, the pull asked at "Send to pharmacy", the agent's ✓, the member's messages with the agent's number
  const { stripTypeScriptTypes } = await import('node:module');
  const m = fs.readFileSync(path.join(root, 'supabase/migrations/20261227090000_delivery_cycle_21c.sql'), 'utf8');
  const srv = fs.readFileSync(path.join(root, 'supabase/functions/portal/index.ts'), 'utf8'), pv = fs.readFileSync(path.join(root, 'supabase/functions/provider/index.ts'), 'utf8');
  ok(!/\b(delete\s+from|truncate|drop\s+table)\b/i.test(m.replace(/--.*$/gm, '')), '21c: the migration deletes nothing (Remove = cancelled + hidden, kept)');
  ok(/create unique index if not exists dlv_case_one on public\.dlv_case \(cycle, member, lower\(provider\)\) where removed_at is null/.test(m), '21c: a removed case no longer blocks a new case for the member');
  ok(/role in \('admin', 'supervisor'\)/.test(m) && /if not public\.dlv_is_manager\(\) then raise exception 'Only a manager \(supervisor\) or an admin removes a case'/.test(m) && /if length\(why\) < 3 then raise exception 'Write why the case is removed'/.test(m), '21c: only a supervisor or an admin removes, always with a reason');
  ok(/update wa_outbox set status = 'cancelled'[\s\S]{0,140}status = 'queued'/.test(m) && /update icare_pull set status = 'cancelled'[\s\S]{0,140}status = 'queued'/.test(m) && /status = 'waiting';   -- the PC presses ✗/.test(m) && /update dlv_link set revoked_at = now\(\)/.test(m), '21c: Remove stops queued messages, a waiting pull (✗) and the member page link');
  ok(/insert into dlv_admin_log[\s\S]{0,120}'delivery case removed'/.test(m) && /'delivery case restored'/.test(m) && /removed_stage = stage, stage = 'cancelled'/.test(m) && /update dlv_case set stage = was/.test(m), '21c: Remove / Restore audited, Restore puts the stage back');
  ok(/Use “🗑 Remove case” \/ “Restore”/.test(m) && /via_remove boolean := coalesce\(current_setting\('dlv\.remove', true\), ''\) = '1'/.test(m), '21c: the removed fields change only through the two functions');
  ok(/perform icare_pull_request\(cid\); pulls := pulls \+ 1;/.test(m) && /exception when others then\s+pull_note := sqlerrm;/.test(m) && /'not asked: ' \|\| left\(sqlerrm, 160\)/.test(m) && /'pulls', pulls, 'pull_note', pull_note/.test(m), '21c: "Send to pharmacy" asks the approval pull on that pharmacy; a refusal is written on the case and never stops the send');
  ok(/Only the case’s agent \(%\) or a manager \/ admin answers this pull/.test(m) && /if not public\.dlv_is_manager\(\) and \(c\.agent is null or c\.agent is distinct from me\)/.test(m), '21c: only the case’s agent (or a supervisor / admin) presses ✓');
  ok(/when 'at_provider' then 'sent' when 'ready' then 'ready' else null/.test(m) && /memberOn/.test(m) && /testOnly/.test(m) && /testNumbers/.test(m) && /status in \('queued', 'sending', 'sent'\)\) then return null/.test(m), '21c: member WhatsApp at "sent to pharmacy" and "ready" only – same switches, once per step');
  ok(/'متابعة طلبك: ' \|\| p\.name \|\| ' – واتساب ' \|\| a\.mobile/.test(m) && /'للاستفسار: واتساب فريق الأدوية المزمنة 01011990539 أو Chronic@sarwa\.life'/.test(m) && /'ثروة لايف للتأمين'/.test(m), '21c: the member’s contact = the case’s agent (name + WhatsApp), the team line when none');
  ok(/dlvOfferText\(c, link, cfg\.free === true, contact\)/.test(srv), '21c: the offer names the agent when one is set');
  const V = load(stripTypeScriptTypes(pv).replace(/^export /gm, ''), ['normPhone', 'chosenItems', 'HELP_LINE', 'CO_AR', 'DAYS_AR', 'slotAr', 'dispensedText', 'deliveredText']);
  const C = { id: 7, member_name: 'TEST Member', items: [{ medicine: 'A' }], slot_date: '2026-12-26', slot_window: '09:00–13:00' }, A = 'متابعة طلبك: Saad Taha – واتساب 01000000000';
  ok(V.dispensedText(C, 'P', true, A).includes(A) && !V.dispensedText(C, 'P', true, A).includes('01011990539') && V.deliveredText(C, 'P', A).includes(A) && V.deliveredText(C, 'P').includes('01011990539'), '21c: dispensed / delivered carry the agent’s line (the team line without one)');
  ok(/rpc\('dlv_contact_line_for', \{ p_case: c\.id \}\)/.test(pv) && /dispensedText\(c, p\.name, !!p\.delivers, contact\)/.test(pv), '21c (pharmacy): the agent’s line is read for every member message');
  ok(/const APP_VERSION = '2026-12-2(1[c-z]|[2-9][a-z])'/.test(app) && /const dlvBoss = \(\) => \['admin', 'supervisor'\]\.includes\(roleOf\(\)\)/.test(app) && /(dlvBoss|dlvRmOk)\(\) \? el\('button', \{ class: 'btn danger'[^\n]*'🗑 Remove case'\)/.test(app) && /SB\.rpc\('dlv_case_remove'/.test(app) && /SB\.rpc\('dlv_case_restore'/.test(app), '21c (app): 🗑 Remove case / ↩ Restore for supervisors and admins');
  ok(/DLV\.cases = out\.filter\(c => !c\.removed_at\); DLV\.removed = out\.filter\(c => c\.removed_at\)/.test(app) && /is\('removed_at', null\)\.in\('member', part\)/.test(app), '21c (app): removed cases leave every list and never block a new case');
  ok(/dlvBoss\(\) \? dlvMsgBox\(c\) : null/.test(app) && /\.like\('ref', 'dlv:' \+ c\.id \+ ':%'\)/.test(app) && /dlvMaskChat/.test(app) && /i-CARE pull not asked: /.test(app), '21c (app): the case’s WhatsApp messages (masked) for managers; the send says whether the pull was asked');
}
{ // 21d (20 Dec 2026): the GlobeMed day refresh – the newest month uploaded in the day, a sample check, the freshness in the app and the report
  const { stripTypeScriptTypes } = await import('node:module');
  const sy = fs.readFileSync(path.join(root, 'tools/mail-bridge/Sync-ChronicHistory.ps1'), 'utf8');
  const br = fs.readFileSync(path.join(root, 'supabase/functions/bridge/index.ts'), 'utf8'), srv = fs.readFileSync(path.join(root, 'supabase/functions/portal/index.ts'), 'utf8');
  ok(/\$dayRun = \(-not \$Force -and -not \$night -and \$state\.sig[^\n]*\$changed\.Count -eq 1 -and \$changed\[0\]\.Name -eq \$newest\.Name -and \$gone\.Count -eq 0 -and \(Test-Path \$AggFile\)\)/.test(sy), '21d: the day refresh only when just the newest month’s file changed (nothing removed, the per-line facts known)');
  ok(/\$readFiles = \$\(if \(\$dayRun\) \{ @\(\$newest\) \} else \{ \$files \}\)/.test(sy) && /if \(\$v\.seed\) \{ continue \}/.test(sy) && /\$cur\.seed = \$false;/.test(sy), '21d: the day refresh reads one file; lines older than what the helpdesk has are never sent');
  ok(/if \(\$dayRun -and \$send\.Count -gt \$DayMax\)/.test(sy) && /\[int\]\$DayMax = 60000/.test(sy) && /\$BatchSize/.test(sy), '21d: a day refresh above 60,000 changed lines still waits for the night; uploads stay paced');
  ok(/\$state\.fsig = \$sig; Save-Progress/.test(sy) && /if \(\$dayRun -and \$state\.fsig -eq \$sig\) \{ return \}/.test(sy) && /fsig = \$state\.fsig/.test(sy), '21d: the same export is never sent twice; the old file list stays, so the night still runs the full check');
  ok(/history_agg\.json'\)\)\) \{ Log 'no file changed - nothing to do'; return \}/.test(sy) && /function Save-Agg/.test(sy) && /try \{ Save-Agg \}/.test(sy), '21d: the per-line facts are written by every full run (one full read when they are missing)');
  ok(/action = 'history_check'/.test(sy) && /Get-Random -Count 40/.test(sy) && /action = 'history_fresh'/.test(sy), '21d: after every upload 40 lines of the file are compared with the helpdesk and the result is reported');
  ok(/case 'history_fresh':/.test(br) && /update\(\{ file: v \}\)\.eq\('id', 1\)/.test(br) && /case 'history_check':/.test(br) && /\['status', 'qty', 'units_taken', 'last_dist'\]/.test(br), '21d (server): the freshness and the sample check');
  const G = load(stripTypeScriptTypes(srv.slice(srv.indexOf('export function globemedFresh'), srv.indexOf('async function chronicHealth'))).replace(/^export /gm, ''), ['globemedFresh']);
  const now = Date.parse('2026-12-21T08:00:00Z');
  ok(/wait for the night upload/.test(G.globemedFresh({ name: '12-2026.xls', saved_at: '2026-12-21T07:05:00Z', waiting: 32084 }, now)) && /sample check 40\/40 ✓/.test(G.globemedFresh({ name: '12-2026.xls', at: '2026-12-21T07:40:00Z', kind: 'day', uploaded: 900, check_n: 40, check_bad: 0 }, now))
    && /2 of 40 lines differ/.test(G.globemedFresh({ name: 'x', at: '2026-12-21T07:40:00Z', check_n: 40, check_bad: 2 }, now)) && /more than 36 h/.test(G.globemedFresh({ name: 'x', at: '2026-12-19T07:40:00Z' }, now)), '21d: the daily report line (waiting, check, stale)');
  ok(/const APP_VERSION = '2026-12-2(1[d-z]|[2-9][a-z])'/.test(app) && /function chrFreshLine\(\)/.test(app) && /from\('chronic_member_state'\)\.select\('file,last_at'\)/.test(app) && (app.match(/chrFreshLine\(\)/g) || []).length >= 3, '21d (app): the GlobeMed file, its time and the check on All chronic and in the cycle window');
}
{ // 21e (20 Dec 2026): the team corrects a member's area and mobile in the member window – logged; the mobile also goes to the open delivery case
  const { stripTypeScriptTypes } = await import('node:module');
  const m = fs.readFileSync(path.join(root, 'supabase/migrations/20261229090000_member_area_mobile_fix.sql'), 'utf8');
  const srv = fs.readFileSync(path.join(root, 'supabase/functions/portal/index.ts'), 'utf8');
  ok(/revoke all on public\.member_mobile_fix from public, anon, authenticated;/.test(m) && !/grant select on public\.member_mobile_fix/.test(m) && /grant select on public\.member_area_fix to authenticated/.test(m), '21e: corrected mobiles stay restricted like member_contact (no page reads them); areas are readable');
  ok(/if length\(w\) < 3 then raise exception 'Write why the number changes'/.test(m) && /v_new := public\.eg_mobile\(v_new\); if v_new is null then raise exception 'Not a valid Egyptian mobile/.test(m) && /not public\.is_member\(\)/.test(m), '21e: a mobile correction needs a team member, a valid Egyptian mobile and a reason');
  ok(/values \(nm, m, 'mobile', was, coalesce\(public\.mask_mobile\(v_new\)/.test(m) && /insert into member_fix_log \(who_name, member, field, old_value, new_value, reason\) values \(nm, m, 'area'/.test(m), '21e: every change is logged, the mobile only masked');
  ok(/update dlv_case set mobile = now_mob where member = m and removed_at is null and mobile is distinct from now_mob\s+and stage not in \('closed', 'cancelled', 'delivered', 'rated', 'not_needed'\)/.test(m), '21e: the open delivery case gets the corrected number (not finished or removed cases)');
  ok(/select coalesce\(\(select f\.mobile from member_mobile_fix f where f\.member = m\), public\.eg_mobile\(i\.d->'admin'->>'mobile'\)/.test(m) && /select coalesce\(\(select f\.area from member_area_fix f where f\.member = p_member\),/.test(m), '21e: the correction wins over i-CARE / PSP / file (mobile) and over the i-CARE area');
  ok(/create trigger chronic_member_fix before insert or update on public\.chronic_member/.test(m) && /new\.mobile_src := 'manual'/.test(m) && /'manual'\)\)/.test(m), '21e: the member list keeps the corrected mobile through every rebuild');
  ok(/select af\.member from member_area_fix af where af\.area ilike/.test(m) && /'fixes', coalesce/.test(m) && /union all select f\.area, f\.member from member_area_fix f/.test(m), '21e: the area filter and the area list include corrected areas; the card shows the history');
  ok(/returns table \(member text, mobile text, src text\)/.test(m) && /r\.src === 'manual'/.test(app) && /if \(im && !m\.mobileFixed/.test(app), '21e (cycle check): the corrected number wins over i-CARE');
  ok(/function chrFixArea\(box, m, cur, back\)/.test(app) && /function chrFixMobile\(box, m, back\)/.test(app) && /chrRpc\('member_fix_area'/.test(app) && /chrRpc\('member_fix_mobile'/.test(app) && /'Maadi', 'Mokattam', 'New Cairo'/.test(app) && /✏️ Changes by the team/.test(app), '21e (app): ✏️ Edit on Contact and Where, area list + new, change history');
  const X = load(stripTypeScriptTypes(srv.slice(srv.indexOf('export function memberFixLine'), srv.indexOf('async function chronicHealth'))).replace(/^export /gm, ''), ['memberFixLine']);
  ok(X.memberFixLine([{ field: 'area' }, { field: 'mobile', cases: 1 }, { field: 'mobile' }]) === 'Member corrections in 24 h: 1 area, 2 mobile (1 open delivery case(s) got the new number)' && /member_fix_log/.test(srv), '21e: the daily report counts the corrections');
  ok(/const APP_VERSION = '2026-12-2(1[e-z]|[2-9][a-z])'/.test(app), '21e: version');
}
{ // 21g (20 Dec 2026): the pharmacy's WhatsApp group – new cases at each send, the pulled approval PDF right after the pull
  const { stripTypeScriptTypes } = await import('node:module');
  const m = fs.readFileSync(path.join(root, 'supabase/migrations/20261230090000_pharmacy_wa_group.sql'), 'utf8');
  const srv = fs.readFileSync(path.join(root, 'supabase/functions/portal/index.ts'), 'utf8');
  ok(/check \(wa_group is null or wa_group ~ '\^\[0-9-\]\{6,40\}@g\\\.us\$'\)/.test(m) && /'team', 'pgroup'\)\)/.test(m), '21g: a pharmacy group is a WhatsApp group id; the outbox has the kind pgroup');
  ok(/if new\.kind <> 'send' then return null/.test(m) && /not pv\.active or pv\.wa_group is null then return null/.test(m) && /'dlvg:send:' \|\| new\.id/.test(m) && /exception when others then\s+raise warning 'pharmacy group message not queued/.test(m), '21g: one message per send, only to an active pharmacy with a group, never stops the send');
  ok(/split_part\(btrim\(coalesce\(c\.member_name, ''\)\), ' ', 1\)/.test(m) && !/c\.member\b(?!_name)[^_]/.test(m.slice(m.indexOf('function public.dlv_group_text'), m.indexOf('revoke all on function public.dlv_group_text'))) && !/mobile|address/.test(m.slice(m.indexOf('function public.dlv_group_text'), m.indexOf('revoke all on function public.dlv_group_text'))), '21g: the send message has first names and items only – no card, mobile or address');
  const sp = fs.readFileSync(path.join(root, 'supabase/migrations/20261231130000_scheduled_pull.sql'), 'utf8');
  ok(/'pgroup', 'dlv_group_approval', 'dlv:' \|\| c\.id \|\| ':group:' \|\| k, pv\.wa_group/.test(sp) && /if not r\.dry and c\.pharmacy_id = r\.pharmacy_id and dlv_pull_alive\(c\) then/.test(sp), '21g: the approval PDF goes to the group only from a real pull, on the pharmacy the case is with');
  ok(/if \(r\.kind === 'pgroup'\) \{ const why = await dlvGroupCheck\(r\)/.test(srv) && /the group is no longer linked to an active pharmacy/.test(srv) && /the case was removed \/ cancelled/.test(srv), '21g: before sending, the group must still be an active pharmacy’s and the case not removed');
  const L = load(stripTypeScriptTypes(srv.slice(srv.indexOf('export function dlvGroupLine'), srv.indexOf('async function dlvPwCheck'))).replace(/^export /gm, ''), ['dlvGroupLine']);
  ok(L.dlvGroupLine(2, [{ status: 'sent', purpose: 'dlv_group_new' }, { status: 'sent', purpose: 'dlv_group_approval' }, { status: 'failed', purpose: 'dlv_group_new' }]) === 'Pharmacy WhatsApp groups: 2 pharmacy(ies) linked · in 24 h 1 new-cases message(s), 1 approval(s) sent · <b>1 not sent</b>', '21g: the daily report line');
  ok(/wa_group: wgrp\.value \|\| null/.test(app) && /portalCall\(\{ action: 'wa_groups_refresh' \}\)/.test(app) && /pgroup: 'Pharmacy group'/.test(app) && /const APP_VERSION = '2026-12-2(1[g-z]|[2-9][a-z])'/.test(app), '21g (app): the group is chosen in the pharmacy editor');
}
{ // 21h (20 Dec 2026): chosen items only to the pharmacy, full name + card + print, agent NUMBER (no name), today/tomorrow, member's agent, Agents tab
  const { stripTypeScriptTypes } = await import('node:module');
  const pv = fs.readFileSync(path.join(root, 'supabase/functions/provider/index.ts'), 'utf8'), ms = fs.readFileSync(path.join(root, 'supabase/functions/member/index.ts'), 'utf8');
  const P = load(stripTypeScriptTypes(pv).replace(/^export /gm, ''), ['firstName', 'chosenItems', 'normPhone', 'maskPhone', 'ADDRESS_FROM', 'apprOurs', 'apprHere', 'view']);
  const items = [{ medicine: 'A med', qty: 3, qty_type: 'Strip' }, { medicine: 'B med', qty: 1, qty_type: 'Box' }];
  ok(P.chosenItems({ items, chosen: [1] }).map(i => i.medicine).join() === 'B med' && P.chosenItems({ items, chosen: [] }).length === 2 && P.chosenItems({ items }).length === 2, '21h: the pharmacy gets only the items the member chose (all when nothing was chosen)');
  const v = P.view({ id: 87, stage: 'at_provider', member_name: 'Test Member Name', member: 'TST-9', mobile: '01012345678', items, chosen: [1], missing: [] }, { delivers: true });
  ok(v.items.length === 1 && v.items[0].medicine === 'B med' && v.full_name === 'Test Member Name' && v.card === 'TST-9' && !('address' in v), '21h: the pharmacy card: chosen items, full name, card number; the address still only from Ready');
  ok(/const meds = new Set\(chosenItems\(c\)/.test(pv) && /const n = chosenItems\(c\)\.length;/.test(pv), '21h: "item missing" and the dispensed message count the chosen items only');
  const page = fs.readFileSync(path.join(root, 'provider.html'), 'utf8');
  ok(/onclick: \(\) => window\.print\(\)/.test(page) && /@media print\{body>\*:not\(#dlg\)\{display:none!important\}/.test(page) && /kv\(t\('cardNo'\)/.test(page), '21h: the pharmacy prints one order card (only the card on paper)');
  const M = load(stripTypeScriptTypes(ms).replace(/^export /gm, ''), ['addDays', 'closedOf', 'dayChoices', 'windowsFor']);
  const base = ['2026-12-24', '2026-12-26'];
  ok(M.dayChoices(base, '2026-12-21', 'posted', 10).join() === '2026-12-21,2026-12-22,2026-12-24,2026-12-26', '21h: the medicine waits on i-CARE: today and tomorrow are offered');
  ok(M.dayChoices(base, '2026-12-21', 'posted', 16).join() === '2026-12-22,2026-12-24,2026-12-26' && M.dayChoices(base, '2026-12-21', 'dispensed', 10).join() === base.join(), '21h: today only until 15:00; not for a member whose medicine was dispensed');
  ok(M.dayChoices(base, '2026-12-24', 'partial', 9).join() === '2026-12-24,2026-12-26', '21h: Friday (closed) is never added');
  const W = ['09:00–13:00', '13:00–17:00', '17:00–21:00'];
  ok(M.windowsFor('2026-12-21', '2026-12-21', W, 10).join() === '13:00–17:00,17:00–21:00' && M.windowsFor('2026-12-22', '2026-12-21', W, 10).length === 3, '21h: today only the windows starting 2 h from now');
  ok(/checkAnswer\(b, c, days, windowsFor\(/.test(ms) && /dlv_agent_wa/.test(ms) && /help: \{ wa: typeof aw === 'string'/.test(ms), '21h: the server checks today\'s windows; the page help line is the agent\'s number');
  const mig = fs.readFileSync(path.join(root, 'supabase/migrations/20261231090000_delivery_21h.sql'), 'utf8');
  ok(/'للاستفسار: واتساب فريق الأدوية المزمنة ' \|\| coalesce\(/.test(mig) && !/متابعة طلبك/.test(mig.split('create or replace function public.dlv_contact_line(')[1].split('$;')[0]), '21h: the member contact line has the agent\'s number and never the name');
  ok(/if auth\.uid\(\) is null or not public\.is_psp_mgr\(\)/.test(mig) && /insert into member_owner_log/.test(mig) && /before insert on public\.dlv_case for each row execute function public\.dlv_case_owner/.test(mig), '21h: a manager gives members to an agent (logged); new cases start with that agent');
  ok(/stage not in \('closed', 'cancelled', 'delivered', 'rated', 'not_needed'\)/.test(mig) && /removed_at is null/.test(mig), '21h: only open, not removed cases move to the agent');
  const L = load(app, ['DLV_ST', 'DLV_LOAD_COLS', 'dlvAgentLoad']);
  const R = L.dlvAgentLoad([{ agent: 'A', stage: 'agreed' }, { agent: 'A', stage: 'at_provider' }, { agent: 'A', stage: 'delivered' }, { agent: null, stage: 'prepared' }], [{ member: '1', agent: 'A' }, { member: '2', agent: 'B' }]);
  const a = R.find(r => r.agent === 'A');
  ok(a.members === 1 && a.cases.length === 3 && a.open === 2 && a.by.details === 1 && a.by.pharmacy === 1 && a.by.done === 1 && R[R.length - 1].agent === '' && R.some(r => r.agent === 'B' && r.members === 1), '21h: the Agents tab counts members and cases by where each stands');
  ok(/agreedAll: \['Agreed – open', c => c\.decision === 'agreed' && !dlvDone\(c\)/.test(app) && /go\('agreedAll'\)/.test(app), '21h (22x): the Agreed card opens the agreed cases still open (delivered ones are under Delivered)');
  ok(/Array\.isArray\(r\.groups\) \? r\.groups : \[\]/.test(app), '21h: the pharmacy group list reads the groups the portal returns');
  ok(/const APP_VERSION = '2026-12-2(1[h-z]|[2-9][a-z])'/.test(app) && /export function memberOwnerLine/.test(fs.readFileSync(path.join(root, 'supabase/functions/portal/index.ts'), 'utf8')), '21h: version and the daily report line for member agents');
  ok(/\/\^للاستفسار: واتساب فريق الأدوية المزمنة 01\[0125\]/.test(fs.readFileSync(path.join(root, 'supabase/functions/portal/index.ts'), 'utf8')), '21h: the offer uses the agent number line');
}

{ // 21j (20 Dec 2026): a queued offer says when it goes out (offer hours 10–20 Cairo, no Friday); "already queued" is not an error
  const L = load(app, ['dlvNextSend']); const cfg = { sendFrom: 10, sendTo: 20, noFriday: true };
  const at = iso => new Date(iso);   // UTC; Cairo = UTC+2 in December
  ok(L.dlvNextSend(cfg, at('2026-12-20T12:00:00Z')).now === true, '21j: 14:00 Sunday – the offer goes within minutes');
  const late = L.dlvNextSend(cfg, at('2026-12-20T19:35:00Z'));
  ok(!late.now && late.day === '2026-12-21' && /10:00 tomorrow \(Mon 21\/12\)/.test(late.text), '21j: 21:35 Sunday – it goes at 10:00 tomorrow (Mon 21/12)');
  ok(L.dlvNextSend(cfg, at('2026-12-21T05:00:00Z')).text.includes('10:00 today'), '21j: 07:00 – it goes at 10:00 today');
  ok(L.dlvNextSend(cfg, at('2026-12-24T19:00:00Z')).day === '2026-12-26' && L.dlvNextSend(cfg, at('2026-12-25T09:00:00Z')).day === '2026-12-26', '21j: Thursday night and Friday – it goes on Saturday');
  ok(/if \(\/already waiting\/i\.test\(why \|\| ''\)\)/.test(app) && /'Offer queued'/.test(app) && /toast\(dlvQueuedToast\(\), 9000\)/.test(app), '21j: "already queued" explains when it goes; the toast says when');
  ok(/\['agents', 'Agents'\]/.test(app) && /grid-template-columns:78px 1fr/.test(app) && /const APP_VERSION = '2026-12-2(1[j-z]|[2-9][a-z])'/.test(app), '21j: style fixes and version');
}

{ // 21k (20 Dec 2026): Remove / Restore admin only; 🗑 Delete forever for a removed test case (everything of it, one audit line)
  const mig = fs.readFileSync(path.join(root, 'supabase/migrations/20261231100000_dlv_case_purge.sql'), 'utf8'), srv = fs.readFileSync(path.join(root, 'supabase/functions/portal/index.ts'), 'utf8');
  ok(/role = 'admin'\)\s*\$\$;/.test(mig) && /if not public\.dlv_is_admin\(\) then raise exception 'Only an admin removes a case'/.test(mig) && /if not public\.dlv_is_admin\(\) then raise exception 'Only an admin restores a case'/.test(mig), '21k: Remove and Restore are admin only');
  ok(/if c\.removed_at is null then raise exception 'Remove the case first/.test(mig) && /where id = p_actor and active and role = 'admin'/.test(mig) && /grant execute on function public\.dlv_case_purge\(bigint, text, uuid\) to service_role;/.test(mig) && /from public, anon, authenticated;\ngrant execute on function public\.dlv_case_purge/.test(mig), '21k: delete forever only a removed case, only an admin, only through the portal function');
  ok(['delete from wa_outbox where ref like', 'delete from icare_pull where case_id', 'delete from dlv_link where case_id', 'delete from dlv_event where case_id', 'delete from dlv_case where id = c.id', "'delivery case deleted forever'"].every(x => mig.includes(x)), '21k: the case, its WhatsApp rows, pulls, links and history go; one audit line stays');
  ok(/case 'dlv_purge': \{\n\s*if \(!isAdmin\(who\) \|\| who\.kind !== 'user'\)/.test(srv) && /body\.confirm !== 'DELETE'/.test(srv) && /storage\.from\('chronic'\)\.remove\(paths\)/.test(srv), '21k: the portal checks admin + DELETE and removes the files');
  ok(/const dlvRmOk = \(\) => roleOf\(\) === 'admin';/.test(app) && /remEl = dlvRmOk\(\) && remN/.test(app) && /function dlvPurgeDialog\(c\)/.test(app) && /k\.value\.trim\(\) !== 'DELETE'/.test(app) && /const APP_VERSION = '2026-12-2(1[k-z]|[2-9][a-z])'/.test(app), '21k (app): admins see Remove, Restore and Delete forever (typed DELETE)');
}

{ // 21l (21 Dec 2026): every portal action the app calls must reach a handler (Delete forever answered "Unknown action")
  const srv = fs.readFileSync(path.join(root, 'supabase/functions/portal/index.ts'), 'utf8');
  const cond = srv.match(/if \((typeof body\.action === 'string' && [^{]*)\) \{ const r: any = await waAction\(/)[1];
  const toWa = new Function('body', 'return ' + cond), i0 = srv.indexOf('async function waAction('), wa = srv.slice(i0, srv.indexOf('\n}\n', i0));
  const inWa = [...wa.matchAll(/\n    case '([a-z_]+)': /g)].map(m => m[1]);
  ok(inWa.includes('dlv_purge') && inWa.every(a => toWa({ action: a })), '21l: every action inside waAction is routed to it: ' + inWa.filter(a => !toWa({ action: a })).join());
  const rest = srv.slice(0, i0) + srv.slice(i0 + wa.length), called = [...new Set([...app.matchAll(/portalCall\(\{ action: '([a-z_]+)'/g)].map(m => m[1]))];
  const lost = called.filter(a => !(toWa({ action: a }) && inWa.includes(a)) && !rest.includes("'" + a + "'"));
  ok(called.length > 10 && !lost.length, '21l: every action the app calls has a handler: ' + lost.join());
}

{ // 21m (21 Dec 2026): All chronic ignores removed delivery cases – checked on the LAST definition of each function
  const dir = path.join(root, 'supabase/migrations'), files = fs.readdirSync(dir).filter(f => f.endsWith('.sql')).sort();
  for (const [fn, n] of [['chronic_tree', 1], ['chronic_match', 1], ['chronic_browse', 3], ['chronic_member_card', 1]]) {
    let body = ''; for (const f of files) { const s = fs.readFileSync(path.join(dir, f), 'utf8'), i = s.lastIndexOf('create or replace function public.' + fn + '('); if (i >= 0) body = s.slice(i, s.indexOf('\n$$;', i)); }
    const reads = body.split('\n').filter(l => /from dlv_case\b/.test(l));
    ok(reads.length === n && reads.every(l => /from dlv_case[^()]*removed_at is null/.test(l)), '21m: ' + fn + ' reads only cases that are not removed');
  }
}

{ // 21n (21 Dec 2026): the agent from the start of the cycle (told at once) + "Send it now"
  const { stripTypeScriptTypes } = await import('node:module');
  const srvS = fs.readFileSync(path.join(root, 'supabase/functions/portal/index.ts'), 'utf8').replace(/^export /gm, ''), mig = fs.readFileSync(path.join(root, 'supabase/migrations/20261231120000_agent_from_start_send_now.sql'), 'utf8');
  const { dlvNowWhy } = load(stripTypeScriptTypes(grab(srvS, 'dlvNowWhy')), ['dlvNowWhy']);
  ok(dlvNowWhy(true, 3) === '' && dlvNowWhy(false, 9) === '' && dlvNowWhy(false, 21) === '' && /22:00/.test(dlvNowWhy(false, 22)) && /22:00/.test(dlvNowWhy(false, 7)), '21n: send now – a test number any time, a real member 8:00–22:00');
  // the real dlvOffer against a small in-memory table
  const run = async (body, o = {}) => {
    const T = { dlv_case: [{ id: 93, member: '1', mobile: o.mobile || '01000000001', stage: 'offered', items: [{ medicine: 'TEST' }], cycle: '2026-12-01' }], dlv_optout: [], wa_outbox: (o.box || []).map(x => ({ ...x })) }, st = [];
    const from = t => { const fl = []; let up = null, ins = null, head = false; const hit = () => T[t].filter(r => fl.every(x => x(r)));
      const q = { select: (c, p) => { if (p && p.head) head = true; return q; }, eq: (c, v) => (fl.push(r => r[c] === v), q), in: (c, v) => (fl.push(r => v.includes(r[c])), q), is: () => q, not: () => (fl.push(r => !['queued', 'sending'].includes(r.status)), q),
        update: p => (up = p, q), insert: p => (ins = p, q), then: (a, b) => { try { if (ins) { T[t].push({ status: 'queued', ...ins }); return Promise.resolve({ data: null, error: null }).then(a, b); } const h = hit(); if (up) h.forEach(r => Object.assign(r, up)); return Promise.resolve({ data: h, count: h.length, error: null }).then(a, b); } catch (e) { return Promise.reject(e).then(a, b); } } }; return q; };
    const env = { db: { from, rpc: async (n, a) => { st.push([n, a.p_status]); return { data: null, error: null }; } }, isSupervisor: () => true, dlvOfferCfg: async () => ({ on: true, testOnly: false }), waCfg: async () => ({ on: true, testNumbers: o.test || [] }), waLocal: x => x, str: x => String(x), dlvToken: () => 't', DLV_PAGE: 'p', sha256: async () => 'h',
      dlvLinkUntil: () => new Date(), dlvPeriodAr: () => '', dlvOfferText: () => 'x', waChatOfPhone: x => x, dlvOfferStatus: async (id, s) => st.push(['status', s]), log: async () => { }, cairoOffsetMs: () => 0, dlvNowWhy, Date: class extends Date { constructor(...a) { a.length ? super(...a) : super(2026, 11, 21); } getUTCHours() { return o.hour; } } };
    const fn = new Function(...Object.keys(env), stripTypeScriptTypes(grab(srvS, 'dlvOffer')) + '\nreturn dlvOffer;')(...Object.values(env));
    return { r: await fn({ kind: 'user', id: 'u', name: 'T', role: 'admin' }, body), box: T.wa_outbox, st }; };
  const Q = [{ ref: 'dlv:93:offer', status: 'queued', send_now: false }];
  let x = await run({ ids: [93], now: true }, { box: Q, hour: 9 });
  ok(x.r.sent === 1 && x.r.now === 1 && x.box.length === 1 && x.box[0].send_now === true && x.st.some(s => s[1] === 'queued (sending now)'), '21n: a waiting offer is only sent sooner – the same row, never a second message');
  x = await run({ ids: [93], now: true }, { box: Q, hour: 23 }); ok(x.r.sent === 0 && x.box[0].send_now === false && /22:00/.test(x.r.skipped[0].why), '21n: a real member is not messaged at night');
  x = await run({ ids: [93], now: true }, { box: Q, hour: 23, test: ['01000000001'] }); ok(x.r.sent === 1 && x.box[0].send_now === true, '21n: a test number can be sent at night');
  x = await run({ ids: [93] }, { box: Q, hour: 9 }); ok(x.r.sent === 0 && x.box[0].send_now === false && /already waiting/.test(x.r.skipped[0].why), '21n: without “now” a waiting offer stays as it was');
  x = await run({ ids: [93], now: true }, { hour: 9 }); ok(x.r.sent === 1 && x.box.length === 1 && x.box[0].send_now === true, '21n: a new offer can go now');
  x = await run({ ids: [93] }, { hour: 9 }); ok(x.r.sent === 1 && x.box[0].send_now === false, '21n: a normal offer keeps the safe pace');
  x = await run({ ids: [1, 2, 3, 4, 5, 6], now: true }, { hour: 9 }); ok(/at most 5/.test(x.r.error), '21n: send now is for a few offers only');
  ok(/after insert on public\.dlv_case referencing new table as added for each statement/.test(mig) && /after update on public\.dlv_case referencing old table as was_rows new table as now_rows for each statement/.test(mig) && /if new\.agent is distinct from old\.agent then return null;/.test(mig), '21n: the agent is told once per action, also for new cases');
  ok(/p_quiet boolean default false/.test(mig) && /drop function if exists public\.member_assign\(text\[\], text\)/.test(mig) && /not public\.is_psp_mgr\(\)/.test(mig), '21n: member_assign keeps its rule and has one version');
  ok(/'👤 Assign to agent…'/.test(app) && /dlvMemberAssign\(go\.map\(r => r\.member\), agent, true\)/.test(app) && /each member’s own agent/.test(app) && /'📲 Send it now'/.test(app) && /const APP_VERSION = '2026-12-2(1[n-z]|[2-9][a-z])'/.test(app), '21n (app): assign in All chronic and in New cycle; Send it now');
}

{ // 21n: two faults found by the full trial of 21 Dec
  const sql = fs.readdirSync(path.join(root, 'supabase/migrations')).filter(f => f.endsWith('.sql')).sort().map(f => fs.readFileSync(path.join(root, 'supabase/migrations', f), 'utf8').replace(/\r/g, ''));
  const last = new Map(); for (const s of sql) for (const m of s.matchAll(/create or replace function public\.(\w+)\((?:(?!\n\$\$;)[\s\S])*?\nend \$\$;/g)) last.set(m[1], m[0]);
  const bad = [...last].filter(([, b]) => { const d = (b.match(/\ndeclare ([\s\S]*?)\nbegin/) || [])[1] || ''; return /(^|[;\s])(key|value) (text|jsonb)/.test(d) && /from portal_state where (key|value) =/.test(b); }).map(x => x[0]);
  ok(last.size > 40 && !bad.length, '21n: no function names a variable like a portal_state column it reads (every agent step message failed silently): ' + bad.join());
  const names = ['DLV_BATCH_DEFAULT', 'dlvCairoOffset', 'dlvDayStartMs', 'dlvCairoToday', 'dlvAddDays', 'dlvNearOk', 'dlvBatchRule'], A = load(app, names), now = Date.parse('2026-12-21T07:30:00Z'), P = [{ mtype: 'posted' }];
  ok(A.dlvNearOk(P, '2026-12-22', now) && A.dlvNearOk(P, '2026-12-21', now) && !A.dlvNearOk(P, '2026-12-23', now) && !A.dlvNearOk([...P, { mtype: 'dispensed' }], '2026-12-22', now) && !A.dlvNearOk([], '2026-12-22', now), '21n: today / tomorrow for medicine that waits on i-CARE');
  ok(A.dlvBatchRule(0, 1, '2026-12-22', now, {}, true).ok && A.dlvBatchRule(0, 1, '2026-12-21', now, {}, true).ok && !A.dlvBatchRule(0, 1, '2026-12-22', now, {}).ok && !A.dlvBatchRule(0, 41, '2026-12-22', now, {}, true).ok, '21n: such a case can be sent for tomorrow; others and big batches keep the rule');
}

{ // 21 Dec: the browser put a saved helpdesk (Admin) login into the pharmacy portal – same web address
  const page = fs.readFileSync(path.join(root, 'provider.html'), 'utf8').replace(/\r/g, ''), js = page.slice(page.indexOf('<script>'));
  ok(!/type: 'password'|current-password|new-password|autocomplete: 'username'|name: 'username'/.test(js) && /type: DOTS \? 'text' : 'password', \.\.\.NOFILL/.test(js) && /\.dots\{-webkit-text-security:disc\}/.test(page), 'the pharmacy portal has no field a browser fills with a saved helpdesk login, or offers to save');
  const nm = new Function(js.match(/const notMobile = .*/)[0] + ' return notMobile;')();
  ok(nm('someone@example.com') && nm('admin') && !nm('01012345678') && !nm('+20 101 234 5678') && !nm('٠١٠١٢٣٤٥٦٧٨') && !nm('۰۱۰۱۲۳۴۵۶۷۸') && !nm(''), 'only a mobile number is a pharmacy username');
  ok((js.match(/if \(foreign\(\)\) return;/g) || []).length === 2 && js.indexOf('if (foreign()) return;') < js.indexOf("call('forgot'") && js.lastIndexOf('if (foreign()) return;') < js.indexOf("call('login'"), 'a team login in the portal is cleared and never sent');
  ok(/\(m\|provider\)\\\.html\$\/\.test\(u\.pathname\) \? Response\.error\(\)/.test(fs.readFileSync(path.join(root, 'sw.js'), 'utf8')), 'offline: a pharmacy or member link never opens the helpdesk sign-in');
}

{ // 22a (21 Dec 2026): only the agreed items, at 00:01 on the dispense date, everyone told, the dashboards
  const { stripTypeScriptTypes } = await import('node:module');
  const m = fs.readFileSync(path.join(root, 'supabase/migrations/20261231130000_scheduled_pull.sql'), 'utf8').replace(/\r\n/g, '\n');
  const srv = fs.readFileSync(path.join(root, 'supabase/functions/portal/index.ts'), 'utf8').replace(/\r\n/g, '\n'), pv = fs.readFileSync(path.join(root, 'supabase/functions/provider/index.ts'), 'utf8').replace(/\r\n/g, '\n');
  const pull = fs.readFileSync(path.join(root, 'tools/portal-bridge/icare-pull.mjs'), 'utf8'), ph = fs.readFileSync(path.join(root, 'provider.html'), 'utf8');
  for (const f of ['portal/index.ts', 'portal/pull-match.ts', 'provider/index.ts']) { let good = true; try { stripTypeScriptTypes(fs.readFileSync(path.join(root, 'supabase/functions', f), 'utf8').replace('constructor(public status: number, msg: string)', 'constructor(status: number, msg: string)')); } catch { good = false; } ok(good, '22a: ' + f + ' is valid TypeScript'); }
  // --- which rows did the member agree to? ---
  const X = await import('data:text/javascript,' + encodeURIComponent(stripTypeScriptTypes(fs.readFileSync(path.join(root, 'supabase/functions/portal/pull-match.ts'), 'utf8'))));
  const cd = (x) => 'K' + String(x).replace(/(\d),(?=\d{3})/g, '$1').toUpperCase().replace(/[^A-Z0-9]/g, '').replace(/TABS$/, 'TAB').replace(/CAPS$/, 'CAP');   // one code per medicine, however it is written
  const it = (n, medicine, qty, qty_type, med_code = cd(medicine)) => ({ n, medicine, qty, qty_type, med_code }), row = (name, presc, unit, x = {}) => ({ name, code: cd(name), presc, unit, qty: presc, max: presc, ...x });
  ok(X.medSame('TESTAVIT D3 5,000 IU 30 Tabs', 'T1', 'TESTAVIT D3 5000IU 30 TAB', 't1 ') === 3, '22a: the same medicine written two ways (5,000 IU / 5000IU, Tabs / TAB)');
  ok(X.medSame('CONCOR 5 MG 30 TAB', '', 'CONCOR 10MG 30 TAB', '') === 1 && X.medSame('CONCOR 2.5 MG 30 TAB', '', 'CONCOR 25 MG 30 TAB', '') === 1, '22a: another strength is never the same medicine (2.5 is not 25)');
  ok(X.medSame('ABC', 'X1', 'ZZZ 5', 'x1') === 2 && X.medSame('CONCOR 5 MG', 'A', 'PANADOL 5 MG', 'B') === 0, '22a: another name and code = another one; one code with two different names → a person (26 Dec: was "the same")');
  let P = X.pullMatch([it(1, 'TESTAVIT D3 5,000 IU 30 Tabs', 1, 'Box')], [it(0, 'OMEGATEST 1000 mg 20 Caps', 3, 'Strip')], [row('OMEGATEST 1000MG 20 CAP', 3, 'Strip'), row('TESTAVIT D3 5000IU 30 TAB', 1, 'Box')]);
  ok(P.want.join() === '0,1' && P.rows[0].m === 'other' && P.rows[1].m === 'agreed' && !P.check, '22a: the member chose one of two → only that one');
  P = X.pullMatch([it(0, 'CONCOR 5 MG 30 TAB', 1, 'Box')], [], [row('CONCOR 5MG 30 TAB', 1, 'Box'), row('CONCOR 5MG 30 TAB', 1, 'Box')]);
  ok(P.check && P.want.join() === '0,0', '22a: two rows of the same medicine → nobody guesses, a person checks');
  P = X.pullMatch([it(0, 'CONCOR 5 MG 30 TAB', 5, 'Box')], [], [row('CONCOR 5MG 30 TAB', 2, 'Box')]);
  ok(P.want[0] === 0 && P.rows[0].m === 'check' && /agreed 5 Box.*i-CARE says 2 Box/.test(P.rows[0].why), '22a: i-CARE allows less than was agreed → a person sees both numbers (26 Dec: was i-CARE’s number, in silence)');
  P = X.pullMatch([it(0, 'CONCOR 5 MG 30 TAB', 1, 'Box')], [], [row('CONCOR 5MG 30 TAB', 30, 'Tab')]);
  ok(P.want[0] === 0 && P.rows[0].m === 'check' && P.rows[0].n === 0 && /agreed 1 Box.*i-CARE says 30 Tab/.test(P.rows[0].why), '22a: another unit → a person sees both, nothing is typed (26 Dec: was i-CARE’s own quantity)');
  { // 26 Dec 2026: the quantity – only the same number of the same unit is typed by itself
    const q = (aq, au, r) => X.pullMatch([it(0, 'CONCOR 5 MG 30 TAB', aq, au)], [], [row('CONCOR 5 MG 30 TAB', 1, 'Box', r)]).rows[0], no = (x) => x.m === 'check' && x.want === 0 && x.n === 0;
    ok(no(q(1, 'Box', { presc: 3, unit: 'Strip', qty: 3, max: 3 })) && no(q(3, 'Box', { presc: 3, unit: 'Strip', qty: 3, max: 3 })), 'quantity: 3 strips are not 3 boxes, and nobody converts');
    ok(no(q(1, '', {})) && no(q(1, null, {})) && no(q(1, 'Box', { unit: '' })) && no(q(1, '', { unit: '' })), 'quantity: a unit missing on one side or both → a person');
    ok([null, '', 0, -1, 1.5, 'x'].every((v) => no(q(v, 'Box', {}))), 'quantity: no whole agreed quantity → a person, never i-CARE’s prefilled one');
    ok(no(q(1, 'Box', { presc: 2, qty: 2, max: 2 })) && no(q(2, 'Box', { presc: 2, qty: 2, max: 1 })) && no(q(1, 'Box', { presc: 0, qty: 1, max: 1 })), 'quantity: more or less prescribed than agreed, or a lower limit → a person');
    ok(q('4', 'box', { presc: 4, unit: 'Boxes', qty: 0, max: 4 }).want === 4 && q(30, 'Tablet', { presc: 30, unit: 'Tab', qty: 30, max: 30 }).want === 30 && q(2, 'Strip', { presc: 2, unit: 'STRIP', qty: 2, max: 0 }).want === 2, 'quantity: the same unit written another way still passes');
    let bad = 0, good = 0; const U = ['Box', 'Strip', 'Tab', '', null], rn = (n) => Math.floor(Math.random() * n);
    for (let k = 0; k < 5000; k++) { const a = rn(4), u = U[rn(5)], w = { presc: rn(4), unit: U[rn(5)], qty: rn(4), max: rn(4) }, x = q(a, u, w); if (x.want > 0) { good++; if (!(x.want === a && w.presc === a && u && u === w.unit && (!w.max || a <= w.max))) bad++; } } ok(bad === 0 && good > 50, 'quantity: 5,000 random rows – typed only when number and unit are the same (' + bad + ')');
    ok(X.pullHave([it(0, 'CONCOR 5 MG 30 TAB', 3, 'Box', 'A1')], [{ code: 'A1', item: 'A1-CONCOR Tabs 5 MG 30 tabs(Strip)', qty: 3, date: '2026-12-10' }], [])[0].part === false, 'quantity: “(Strip)” in a Snapshot name describes the medicine, not the quantity – it raises no question');
    const g7 = path.join(root, 'supabase/migrations/20261231370000_pull_exact_quantity.sql'), s7 = fs.existsSync(g7) ? fs.readFileSync(g7, 'utf8') : ''; ok(/function public\.icare_pull_gate\(/.test(s7) && /the agreed quantity/.test(s7) && /i->>'qty'/.test(s7) && /upper\(btrim\(i->>'med_code'\)\)/.test(s7) && /to service_role/.test(s7), 'quantity: the database refuses an automatic ✓ on another quantity than the agreed one');
    // what is said afterwards (review, 26 Dec): the agreed quantity never disappears behind the approved one
    ok(/function public\.icare_pull_finish\(/.test(s7) && /'agreed'/.test(s7) && /another quantity than the agreed: /.test(s7) && /function public\.icare_pull_say\(/.test(s7) && /icare_pull_missing_note/.test(s7), 'quantity: the history and the agent’s message say the agreed quantity next to the approved one, and why an item was left');
    const G = load(app, ['pullGot']); ok(G.pullGot({ screen: 'CONCOR 5MG', code: 'A1', medicine: 'CONCOR 5 MG', agreed: '5 Box' }) === 'CONCOR 5MG (A1, agreed: CONCOR 5 MG × 5 Box)' && G.pullGot({ medicine: 'X', agreed: '2 Box' }) === 'X (agreed: 2 Box)' && G.pullGot({ medicine: 'X' }) === 'X', 'quantity: the case shows the agreed quantity when another one was approved');
    ok(/x\.name \+ ' × ' \+ v \+ \(x\.unit \? ' ' \+ x\.unit : ''\) \+ \(x\.m === 'check' && x\.why/.test(app) && /' \(check' \+ \(x\.why \? ': ' \+ x\.why : ''\) \+ '\)'/.test(app), 'quantity: the last question before ✓ says the unit and the difference; a dry run says it too');
    const pvs = stripTypeScriptTypes(fs.readFileSync(path.join(root, 'supabase/functions/provider/index.ts'), 'utf8')).replace(/^export /gm, ''); let D = null; try { D = load(pvs, ['firstName', 'chosenItems', 'normPhone', 'maskPhone', 'ADDRESS_FROM', 'pullView', 'pullSum', 'apprOurs', 'apprHere', 'view']); } catch { }
    const C7 = { id: 1, stage: 'ready', member_name: 'T', items: [{ medicine: 'Z', qty: 1, qty_type: 'Box' }, { medicine: 'A', qty: 5, qty_type: 'Box' }, { medicine: 'B', qty: 1, qty_type: 'Box' }], chosen: [1, 2] }, dn = (got, x = {}) => ({ status: 'done', ssnbr: '1', got, ...x });
    const see = (rows, c = {}) => D ? D.view({ ...C7, ...c }, { delivers: false }, [], D.pullSum(rows)) : { items: [{}, {}], pull: {} };
    const p1 = see([dn([{ n: 1, medicine: 'A', qty: 2, unit: 'Box' }]), { status: 'queued', due_at: 'x' }]);
    ok(p1.items[0].approved === '2 Box' && !p1.items[0].no_approval && p1.items[1].no_approval === true && p1.pull.state === 'done' && !('got' in p1.pull), 'quantity: the pharmacy sees what was approved, and which item has no approval');
    const p2 = see([dn([{ n: 1, medicine: 'A', qty: 5, unit: 'Box' }]), dn([{ n: 2, medicine: 'B', qty: 1, unit: 'Box' }])]); ok(p2.items[0].approved === '5 Box' && p2.items[1].approved === '1 Box', 'quantity: the rest, approved a night later, counts too');
    const none = (v) => v.items.every((i) => !i.no_approval); ok(D && none(see([{ status: 'queued' }])) && none(see([dn(null)])) && none(see([dn([{ n: null, medicine: 'OTHER', qty: 1, unit: 'Box' }])])) && none(see([dn([{ n: 1, medicine: 'A', qty: 5, unit: 'Box' }])], { approval_path: 'p', approval_by: 'Ph (***)' })) && none(see([dn([{ n: 1, medicine: 'A', qty: 5, unit: 'Box' }], { alert: 'reversed' })])), 'quantity: nothing is marked “no approval” while it is not known (planned, no list, a hand-ticked row, the pharmacy’s own upload, a cancelled approval)');
    { const A5 = [{ n: 1, medicine: 'A', qty: 5, unit: 'Box' }], B = (x) => [{ n: 2, medicine: 'B', qty: 1, unit: 'Box', why: 'already approved at Ph', ...x }];
      const h = see([dn(A5, { missing: B({ here: true, here_qty: 1 }) })]).items[1], el = see([dn(A5, { missing: B({ here: false }) })]).items[1], old = see([dn(A5, { missing: B({}) })]).items[1];
      ok(D && h.approved === '1 Box' && !h.no_approval && el.no_approval === true && !el.approved && !old.no_approval && !old.approved, 'quantity: an item approved before on this same pharmacy is never “do not dispense”; approved at another one still is; an old record that does not say which → nothing is claimed');
      const ch = see([dn(A5, { alert: 'items_changed' }), dn([{ n: 2, medicine: 'B', qty: 1, unit: 'Box' }])]); ok(D && ch.items[0].approved === '5 Box' && !ch.items[0].no_approval && ch.items[1].approved === '1 Box', 'quantity: the member changed the items after the first approval – what it approved still counts');
      const cols = (/CASE_COLS = '([^']+)'/.exec(pvs) || [])[1] || '', full = { ...C7, approval_path: 'p', approval_by: 'i-CARE pull (✓ X) · No. 123456' }, only = Object.fromEntries(cols.split(',').filter((k) => k in full).map((k) => [k, full[k]]));
      ok(D && D.view(only, { delivers: false }, [], D.pullSum([dn(A5)])).items[1].no_approval === true && !JSON.stringify(D.view(only, { delivers: false }, [], D.pullSum([dn(A5)]))).includes('✓ X'), 'quantity: the mark also shows in the list when the approval PDF is on the case (only the columns the list reads), and the agent’s name does not go out');
      const un = (unit, qty = 5) => see([dn([{ n: 1, medicine: 'A', qty, unit }])]).items[0]; ok(D && !un('Boxes').other && !un('BOX').other && un('Strip').other === true && un('Box', 2).other === true && !see([dn([{ n: 1, medicine: 'A', qty: 2, unit: 'Box' }, { n: 1, medicine: 'A', qty: 3, unit: 'Box' }])]).items[0].other, 'quantity: Boxes is Box, and 2 + 3 is 5 – no difference is shown');
      ok(/'try ' \|\| [^\n]*' not done – again '/.test(s7) && /'here_qty'/.test(s7), 'quantity: the history says the next time first, before a long reason'); }
    const ph = fs.readFileSync(path.join(root, 'provider.html'), 'utf8'); ok(/c\.items\.some\(i => i\.no_approval\) \? el\('div', \{ class: 'box warn' \}/.test(ph), 'quantity: “only the approved items” is said also when the PDF is on the case'); let IT = null; try { IT = load(ph.slice(ph.indexOf('<script>') + 8, ph.lastIndexOf('</script>')), ['itemTxt'], 'const t = (k) => k;\n').itemTxt; } catch { }
    ok(IT && IT({ medicine: 'A', qty: 5, qty_type: 'Box', approved: '2 Box', other: true }) === 'A × 2 Box (agreedQ \u20665 Box\u2069)' && IT({ medicine: 'A', qty: 5, qty_type: 'Box', approved: '5 Box' }) === 'A × 5 Box' && /noAppr/.test(IT({ medicine: 'B', qty: 1, qty_type: 'Box', no_approval: true })) && IT({ medicine: 'C', qty: null, qty_type: '' }) === 'C × noQty', 'quantity: the pharmacy page shows the approved quantity; an unknown one is never shown as 1'); }
  P = X.pullMatch([it(0, 'CONCOR 5 MG 30 TAB', 1, 'Box')], [], [row('BISOPROLOL 5MG 30 TAB', 1, 'Box')]);
  ok(P.check && P.want[0] === 0 && !P.none, '22a: an agreed item nobody can place + an unknown row → a person, never automatic');
  P = X.pullMatch([it(0, 'CONCOR 5 MG 30 TAB', 1, 'Box')], [it(1, 'PANADOL 500 MG 24 TAB', 1, 'Box')], [row('PANADOL 500MG 24 TAB', 1, 'Box')]);
  ok(P.none && P.want[0] === 0, '22a: only medicines the member refused are on the screen → nothing');
  { const rnd = (n) => Math.floor(Math.random() * n), N = ['CONCOR', 'PANADOL', 'LIPITOR', 'GLUCOPHAGE', 'ERASTAPEX'], S = [5, 10, 20]; let bad = 0;
    for (let k = 0; k < 4000; k++) { const all = [...new Set([...Array(1 + rnd(5))].map(() => N[rnd(5)] + ' ' + S[rnd(3)] + ' MG 30 TAB'))].map((x, n) => it(n, x, 1 + rnd(3), 'Box')); const yes = all.filter(() => rnd(2)), no = all.filter((i) => !yes.includes(i));
      const R = X.pullMatch(yes, no, all.map((i) => row(i.medicine.replace(' MG', 'MG'), 1 + rnd(4), 'Box'))); R.rows.forEach((r, j) => { if (r.want > 0 && !yes.includes(all[j])) bad++; if (r.want > r.presc) bad++; }); }
    ok(bad === 0, '22a: 4,000 random cases – never a quantity on a medicine the member did not agree to, never above the most allowed'); }
  const have = X.pullHave([it(0, 'CONCOR 5 MG 30 TAB', 2, 'Box'), it(1, 'PANADOL 500 MG 24 TAB', 1, 'Box')], [{ code: cd('CONCOR 5 MG 30 TAB'), item: cd('CONCOR 5 MG 30 TAB') + '-CONCOR 5MG 30 TAB(Box)', prov: 'El Ezaby', qty: 1, date: '2026-12-10' }], []);
  ok(have.length === 1 && have[0].n === 0 && have[0].part && !have[0].here && have[0].prov === 'El Ezaby', '22a: a part approved elsewhere is seen (with the pharmacy) and is not “all done”');
  // --- 27 Dec 2026: one medicine of one member is withdrawn in one case a month (the database rules run for real in the rolled-back trial) ---
  { const g2 = path.join(root, 'supabase/migrations/20261231420000_one_case_per_medicine.sql'), s2 = fs.existsSync(g2) ? fs.readFileSync(g2, 'utf8').replace(/\r\n/g, '\n') : '', rd2 = (f) => fs.readFileSync(path.join(root, 'supabase/migrations/' + f), 'utf8').replace(/\r\n/g, '\n'), fl2 = (t, n) => { const a = t.indexOf('create or replace function public.' + n + '('); return a < 0 ? [] : t.slice(a, t.indexOf('$$;', a)).split('\n'); };
    ok([['icare_pull_left', '20261231380000_pull_daily_reminder.sql', 1], ['icare_pull_request_by', '20261231390000_pull_compare_after.sql', 0], ['icare_pull_auto', '20261231190000_pull_on_choice.sql', 0], ['icare_pull_waiting', '20261231400000_pharmacy_waits_for_check.sql', 1], ['dlv_remind_waiting', '20261231400000_pharmacy_waits_for_check.sql', 1]].every(([n, f, k]) => { const a = fl2(rd2(f), n), b = fl2(s2, n); return a.length > 3 && b.length > a.length && a.filter((l) => !b.includes(l)).length <= k; }), 'one case per medicine (database): the five functions in use, with only these lines added');
    ok(/o\.member = c\.member and o\.cycle = c\.cycle and o\.id <> c\.id/.test(s2) && /k\.code <> ''/.test(s2) && !/similarity|ilike|split_part/i.test(s2.replace(/--.*$/gm, '')) && /before update of stage on public\.dlv_case/.test(s2) && !/\b(delete\s+from|truncate|drop\s+table)\b/i.test(s2.replace(/--.*$/gm, '')), 'one case per medicine (database): same member, same month, the exact code only; a case does not go to a pharmacy with it');
    const mkE = (tag, at, ...c) => ({ tag, a: at || {}, c }), txt = (x) => x == null ? '' : typeof x !== 'object' ? String(x) : Array.isArray(x) ? x.map(txt).join(' ') : txt(x.c), bt = (x) => !x || typeof x !== 'object' ? [] : Array.isArray(x) ? x.flatMap(bt) : [...(x.tag === 'button' ? [x] : []), ...bt(x.c)];
    globalThis.__tw = { el: mkE, DLV_ST: { at_provider: ['At the provider'], offered: ['Offered'] }, confirm: () => true, toast: () => {}, sent: [], SB: { rpc: async (n, a) => { globalThis.__tw.sent.push([n, a]); return {}; } } }; let TB = null; try { TB = load(app, ['dlvTwinBox'], 'const { el, DLV_ST, confirm, toast, SB } = globalThis.__tw;\n').dlvTwinBox; } catch { }
    const tw = [{ n: 1, medicine: 'MED X', code: 'X1', case: 12, stage: 'at_provider', provider: 'P', hard: true }], bx = TB && TB({ id: 5 }, tw, async () => {}, () => {}), bs = bt(bx);
    ok(TB && TB({ id: 5 }, [], async () => {}) === null && /MED X/.test(txt(bx)) && /#12/.test(txt(bx)) && /No second approval is asked/.test(txt(bx)) && bs.some((b) => /Take it out/.test(txt(b))) && !/No second approval is asked/.test(txt(TB({ id: 5 }, [{ ...tw[0], hard: false, stage: 'offered' }], async () => {}, () => {}))), 'one case per medicine (app): the case says which other case has it and what to do');
    { const g4 = TB({ id: 5, stage: 'agreed' }, [{ ...tw[0], gone: true, no: '141' }], async () => {}, () => {}), b4 = bt(g4).find((b) => /cancelled in i-CARE/.test(txt(b))); await b4.a.onclick({ target: {} }); const o4 = TB({ id: 5, stage: 'offered' }, tw, async () => {}, () => {}); globalThis.__tw.done = true;
      ok(/No\. 141/.test(txt(g4)) && globalThis.__tw.sent.some(([n, a]) => n === 'dlv_twin_freed' && a.p_case === 5 && a.p_other === 12) && !bt(o4).some((b) => /Take it out/.test(txt(b))), 'one case per medicine (app): a stopped case with its approval still out → a person confirms the cancellation; before the member’s answer nothing is taken out'); }
    ok(/old\.removed_at is null/.test(s2) && /function public\.dlv_twin_freed\(/.test(s2) && /function public\.dlv_twin_ask\(/.test(s2) && /approval_path = null, approval_at = null, approval_by = null where id = o\.id/.test(s2) && /'item_out'/.test(s2) && s2.indexOf("seen_by is distinct from '(no longer waiting)'") < s2.indexOf("(icare_pull_cfg()->>'remind')::boolean", s2.indexOf('function public.dlv_remind_waiting(')) && /ما تجهزش وما تصرفش/.test(s2), 'one case per medicine (database): a restore goes through, a freed medicine is asked also after the notice was read, the pharmacy hears what was taken out');
    const D2 = load(app, ['dlvTwinItems']).dlvTwinItems, cases = [{ id: 7, member: '1', stage: 'agreed', items: [{ med_code: 'x1' }, { med_code: 'Y2' }], chosen: [0] }, { id: 8, member: '1', stage: 'cancelled', items: [{ med_code: 'Z3' }] }, { id: 9, member: '2', stage: 'agreed', items: [{ med_code: 'X1' }] }], f3 = (code) => D2({ member: '1', items: [{ medicine: 'M', med_code: code }] }, cases).map((x) => x.id).join();
    ok(f3('X1') === '7' && f3('Y2') === '' && f3('Z3') === '' && f3(undefined) === '' && D2({ member: '1', items: [{ med_code: 'Q' }] }, [{ member: '1', provider: 'N', items: [{ med_code: 'q' }] }]).length === 1, 'one case per medicine (Prepare): a medicine another live case of the month has is marked before the cases are made'); }
  // --- 27 Dec 2026: while our team has a question on an approval, the pharmacy makes no second one and does not dispense on it ---
  { const pvT = fs.readFileSync(path.join(root, 'supabase/functions/provider/index.ts'), 'utf8').replace(/\r\n/g, '\n'); const D = load(stripTypeScriptTypes(pvT).replace(/^export /gm, ''), ['firstName', 'chosenItems', 'normPhone', 'maskPhone', 'ADDRESS_FROM', 'pullView', 'pullSum', 'apprOurs', 'apprHere', 'apprHold', 'view']);
    const V2 = D, hold = D.apprHold;
    const q = (alert, x = {}) => ({ status: 'done', alert, ssnbr: '1', got: [], eob_path: 'p', ...x }), C = (x = {}) => ({ id: 1, stage: 'ready', member_name: 'T', items: [], ...x }), P = { delivers: false }, see = (rows, c = {}) => V2.view(C(c), P, [], V2.pullSum(rows));
    const ours = { approval_path: 'p', approval_by: 'i-CARE pull (✓ X) · No. 123456' }, pc = { approval_path: 'p', approval_by: 'the Chronic PC (downloaded from i-CARE) · No. 123456' }, own = { approval_path: 'mine', approval_by: 'Ph (010***)' };
    ok(['unconfirmed', 'wrong_pharmacy', 'items_changed', 'items_differ'].every((a) => (see([q(a)]).pull || {}).state === 'check'), 'approval question (pharmacy): every open question → “being checked”, never “upload the approval”');
    ok(see([q('reversed')]).pull === null && see([q(null)]).pull.state === 'done' && see([q(null), q('unconfirmed')]).pull.state === 'done' && see([q('wrong_pharmacy'), q('reversed'), q(null)]).pull.state === 'done', 'approval question (pharmacy): cancelled → as before; an approval that is out here stays');
    ok(see([q('wrong_pharmacy')], ours).approval === false && see([q('wrong_pharmacy')], pc).approval === false && see([q('wrong_pharmacy')], own).approval === true && see([q('items_changed')], ours).approval === true && see([q(null)], ours).approval === true, 'approval question (pharmacy): the approval of another pharmacy is not shown as this one’s; its own upload and a right approval are');
    ok([{ status: 'cancelled' }, { status: 'failed' }, { status: 'queued' }].every((l) => { const v = see([q('wrong_pharmacy'), l], ours); return v.pull.state === 'check' && v.approval === false; }) && see([q('wrong_pharmacy'), { status: 'done', got: [], ssnbr: '2' }], ours).approval === false && see([q(null, { eob_path: null }), q('wrong_pharmacy')], ours).approval === false && see([q(null, { eob_path: 'mine' }), q('wrong_pharmacy')], own).approval === true && !JSON.stringify(see([q('wrong_pharmacy')], ours)).includes('foreign'), 'approval question (pharmacy): a later stopped, failed or planned withdrawal does not hide the open question');
    const H = (rows, c = {}) => hold(C(c), V2.pullSum(rows));
    ok(/بيراجع الموافقة/.test(H([q('unconfirmed')])) && /بيراجع الموافقة/.test(H([q('wrong_pharmacy')], ours)) && /صرف نفس الأصناف/.test(H([{ status: 'skipped', code: 'elsewhere' }])) && H([q('unconfirmed')], own) === '' && H([q(null)], ours) === '' && H([]) === '' && H([{ status: 'failed' }]) === '' && H([{ status: 'queued' }]) === '', 'approval question (server): no dispensing and no upload while it is checked or stopped; everything else as before');
    const up = pvT.slice(pvT.indexOf("if (a === 'upload_approval')"), pvT.indexOf("if (a === 'bulk')")), st = pvT.slice(pvT.indexOf("if (a === 'step')"), pvT.indexOf("if (a === 'upload_approval')"));
    ok(up.includes('apprHold(') && up.indexOf('apprHold(') < up.indexOf('.upload(path') && st.includes('apprHold(') && st.indexOf('apprHold(') < st.indexOf('await step('), 'approval question (server): asked before the file is stored and before the case moves (also from an old open page)');
    const g0 = path.join(root, 'supabase/migrations/20261231400000_pharmacy_waits_for_check.sql'), s0 = fs.existsSync(g0) ? fs.readFileSync(g0, 'utf8').replace(/\r\n/g, '\n') : '', was0 = fs.readFileSync(path.join(root, 'supabase/migrations/20261231150000_approval_without_pdf.sql'), 'utf8').replace(/\r\n/g, '\n');
    const cut = (t) => { const a = t.indexOf('create or replace function public.dlv_provider_step('); return a < 0 ? [] : t.slice(a, t.indexOf('\nend $$;', a)).split('\n'); }, n0 = cut(s0);
    ok(n0.length > 20 && cut(was0).every((l) => n0.includes(l)) && /is being checked/.test(s0) && /'unconfirmed', 'wrong_pharmacy', 'items_differ', 'items_changed'/.test(s0) && /to service_role/.test(s0) && /never another pharmacy's approval to the member/.test(pvT), 'approval question (database): the same rule in the database; nothing else of the step changed');
    { const rdM0 = (f) => fs.readFileSync(path.join(root, 'supabase/migrations/' + f), 'utf8').replace(/\r\n/g, '\n'), fl = (t, n) => { const a = t.indexOf('create or replace function public.' + n + '('); return a < 0 ? [] : t.slice(a, t.indexOf('$$;', a)).split('\n'); };
      ok([['dlv_case_pull_sync', '20261231130000_scheduled_pull.sql', 1], ['icare_pull_resolve', '20261231390000_pull_compare_after.sql', 2], ['icare_pull_say', '20261231390000_pull_compare_after.sql', 0], ['icare_pull_waiting', '20261231390000_pull_compare_after.sql', 2], ['dlv_remind_waiting', '20261231390000_pull_compare_after.sql', 1]].every(([n, f, k]) => { const a = fl(rdM0(f), n), b = fl(s0, n); return a.length > 10 && b.length >= a.length && a.filter((l) => !b.includes(l)).length <= k; }) && /status = 'skipped' and code = 'here' and pharmacy_id <> new\.pharmacy_id/.test(s0) && /icare_pull_auto\(r\.case_id, 'cancelled in i-CARE', me\)/.test(s0) && /select max\(d\.at\) from dlv_notice d/.test(s0), 'approval question (database): a moved case, the way back and the answers – only these lines changed'); }
    const ph0 = fs.readFileSync(path.join(root, 'provider.html'), 'utf8'); ok((ph0.match(/فريق ثروة لايف بيراجع الموافقة – ما تصرفش وما ترفعش موافقة تانية لحد ما المراجعة تخلص/g) || []).length === 1, 'approval question (page): the refusal is also in English'); }
  // --- 27 Dec 2026: after ✓, what i-CARE approved is compared with what was asked – exact code, exact number ---
  { const pm = fs.readFileSync(path.join(root, 'supabase/functions/portal/pull-match.ts'), 'utf8').replace(/\r\n/g, '\n'), fnS = /export function pullSeen\(/.test(pm) ? load(stripTypeScriptTypes(pm).replace(/^export /gm, ''), ['codeOf', 'pullSeen']).pullSeen : null;
    const R = [{ n: 0, name: 'CONCOR 5', code: 'A1', unit: 'Box' }, { n: 1, name: 'GLUCO', code: 'C3', unit: 'Box' }, { n: null, name: 'OTHER', code: 'Z9' }], L = (item, qty, st = 'Approved') => ({ item, qty, st, ssnbr: '141' }), S = (q, seen, rows = R) => fnS ? fnS(rows, q, seen) : { diff: ['no function'], qty: [] };
    ok(S([2, 1, 0], [L('A1-CONCOR 5 MG(Box)', 2), L('c3-GLUCO(Strip)', 1)]).diff.length === 0, 'compare after ✓: the same codes and numbers → no question');
    const q = S([2, 1, 0], [L('A1-CONCOR 5', 1), L('C3-GLUCO', 1)]); ok(q.diff.length === 1 && /CONCOR 5.*A1.*asked 2.*approved 1/.test(q.diff[0]) && q.qty.join() === '1,1,0', 'compare after ✓: another quantity → said, and the approved number is kept');
    const m = S([2, 1, 0], [L('A1-CONCOR 5', 2)]); ok(m.diff.length === 1 && /GLUCO.*not in the approval/.test(m.diff[0]) && m.qty.join() === '2,0,0', 'compare after ✓: an item that did not come out → said, never told as approved');
    const x = S([2, 0, 0], [L('A1-CONCOR 5', 2), L('Z9-OTHER', 1)]); ok(x.diff.length === 1 && /OTHER.*Z9.*not asked/.test(x.diff[0]) && x.qty.join() === '2,0,0', 'compare after ✓: something approved that was not asked → said');
    { const y = S([2, 0, 0], [L('A1-CONCOR 5', 2), L('C3-GLUCO', 1)]), o = S([2, 0], [L('A1-CONCOR 5', 2), L('C3-GLUCO', 1)], [R[0], { ...R[1], m: 'other' }]);
      ok(y.diff.length === 1 && y.qty.join() === '2,1,0' && o.qty.join() === '2,0', 'compare after ✓: an agreed item left at 0 but approved counts as approved; one the member did not agree to never does'); }
    ok(S([2, 0, 0], [L('A7-CONCOR 5', 2)]).diff.length === 2, 'compare after ✓: the same name under another code is NOT the same medicine');
    ok(S([2, 0, 0], [L('A1-CONCOR 5', 2, 'Rejected')]).diff.length === 1 && S([2, 0, 0], [L('A1-CONCOR 5', 2, 'Rejected')]).qty[0] === 0, 'compare after ✓: a line i-CARE did not approve does not count');
    ok(S([2, 0, 0], [L('A1-CONCOR 5', 1), L('A1-CONCOR 5', 1)]).diff.length === 0 && S([1, 1], [L('A1-X', 2)], [{ n: 0, name: 'X', code: 'A1' }, { n: 0, name: 'X', code: 'A1' }]).diff.length === 0, 'compare after ✓: two lines of one code are added up');
    ok(/no code/.test(S([1], [L('A1-X', 1)], [{ n: 0, name: 'X', code: '' }]).diff.join()) && S([1, 0, 0], [L('CONCOR 5 without code', 1)]).diff.length === 2, 'compare after ✓: without a code nothing is guessed – a person looks');
    const g9 = path.join(root, 'supabase/migrations/20261231390000_pull_compare_after.sql'), s9 = fs.existsSync(g9) ? fs.readFileSync(g9, 'utf8').replace(/\r\n/g, '\n') : '';
    ok((s9.match(/'unconfirmed', 'wrong_pharmacy', 'items_differ'/g) || []).length === 2 && /when cd = 'items_differ' then 'items_differ'/.test(s9) && /al is distinct from 'items_differ'/.test(s9) && /The member and the pharmacy were not told/.test(s9), 'compare after ✓ (database): a question for a person; no new withdrawal and no PDF on the case before the answer');
    ok(/None of the asked items is in this approval/.test(s9) && /then 'items_changed' end, error = null/.test(s9) && /the rest is asked again tomorrow 00:01/.test(s9.slice(s9.indexOf('function public.icare_pull_resolve('))), 'compare after ✓ (database): an empty approval cannot be "left as it is"; a change of the items meanwhile is asked next; the rest is asked again');
    { const pv9 = load(stripTypeScriptTypes(fs.readFileSync(path.join(root, 'supabase/functions/provider/index.ts'), 'utf8')).replace(/^export /gm, ''), ['pullView', 'pullSum']), ph9 = fs.readFileSync(path.join(root, 'provider.html'), 'utf8'), d9 = { status: 'done', alert: 'items_differ', ssnbr: '1', got: [] };
      ok((pv9.pullView(d9) || {}).state === 'check' && pv9.pullSum([d9]).state === 'check' && /\['stop', 'check'\]\.includes\(c\.pull\.state\) \? \[\]/.test(ph9) && (ph9.match(/pullCheckD: '/g) || []).length === 2, 'compare after ✓ (pharmacy): the pharmacy waits for our check – no upload and no second approval'); }
    const lines = (t, n) => { const a = t.indexOf('create or replace function public.' + n + '('); return a < 0 ? [] : t.slice(a, t.indexOf('$$;', a)).split('\n'); }, rdM = (f) => fs.readFileSync(path.join(root, 'supabase/migrations/' + f), 'utf8').replace(/\r\n/g, '\n');
    ok([['icare_pull_finish', '20261231370000_pull_exact_quantity.sql'], ['icare_pull_say', '20261231370000_pull_exact_quantity.sql'], ['icare_pull_resolve', '20261231130000_scheduled_pull.sql'], ['icare_pull_request_by', '20261231190000_pull_on_choice.sql'], ['icare_pull_waiting', '20261231380000_pull_daily_reminder.sql'], ['dlv_remind_waiting', '20261231380000_pull_daily_reminder.sql']].every(([n, f]) => { const a = lines(rdM(f), n), b = lines(s9, n); return b.length >= a.length && a.filter((l) => !b.includes(l)).length <= 3; }), 'compare after ✓ (database): the six functions are the ones in use, with only these lines changed');
    const ps = fs.readFileSync(path.join(root, 'supabase/functions/portal/index.ts'), 'utf8').replace(/\r\n/g, '\n'), js = stripTypeScriptTypes([ps.match(/const PULL_ALIKE = .*;/)[0], ps.match(/const pullItems = .*;/)[0], grab(ps, 'pullResult')].join('\n'));
    const go = async (b) => { const calls = [], row = { id: 1, case_id: 5, status: 'approved', dry: false, steps: [], rows: R, qty: [2, 1, 0] }; const db = { from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: row }) }) }) }), rpc: async (n, a) => { calls.push(a); return { data: { status: 'done' } }; } };
      await new Function('db', 'str', 'pullSeen', 'log', js + '\nreturn pullResult;')(db, (v, n) => String(v ?? '').slice(0, n), fnS, async () => { })({ id: 1, status: 'done', ssnbr: '141', qty: [2, 1, 0], error: 'pdf note', ...b }); return calls[0]; };
    const c1 = await go({ seen: [L('A1-CONCOR 5', 2), L('C3-GLUCO', 1)] }), c2 = await go({ seen: [L('A1-CONCOR 5', 1), L('C3-GLUCO', 1)] }), c3 = await go({}), c4 = await go({ seen: [L('A1-CONCOR 5', 1)], code: 'wrong_pharmacy' });
    ok(c1.p_code === null && c1.p_error === 'pdf note' && c1.p_qty.join() === '2,1,0', 'compare after ✓ (server): the same → the end is as before');
    ok(c2.p_code === 'items_differ' && c2.p_qty.join() === '1,1,0' && /^asked and approved are not the same: .*asked 2.*approved 1/.test(c2.p_error) && /pdf note/.test(c2.p_error), 'compare after ✓ (server): a difference → the question, with what i-CARE approved');
    ok(c3.p_code === null && c3.p_qty.join() === '2,1,0' && c4.p_code === 'wrong_pharmacy', 'compare after ✓ (server): a PC that does not send the lines works as before; the wrong pharmacy stays the first question');
    ok((app.match(/'unconfirmed', 'wrong_pharmacy', 'items_changed', 'items_differ'/g) || []).length >= 2 && /items_differ: 'Not what was asked/.test(app) && /\['unconfirmed', 'wrong_pharmacy', 'items_differ'\]\.includes\(x\.alert\)/.test(ps), 'compare after ✓ (app): the case, the dashboard and the daily report show it as a question for a person'); }
  // --- 27 Dec 2026: an item left without an approval is said again every day (before: once). The rows themselves are tried on the test database ---
  { const g8 = path.join(root, 'supabase/migrations/20261231380000_pull_daily_reminder.sql'), s8 = fs.existsSync(g8) ? fs.readFileSync(g8, 'utf8').replace(/\r\n/g, '\n') : '', old = fs.readFileSync(path.join(root, 'supabase/migrations/20261231130000_scheduled_pull.sql'), 'utf8').replace(/\r\n/g, '\n');
    const body = (t, n) => { const a = t.indexOf('create or replace function public.' + n + '('); return a < 0 ? '' : t.slice(a, t.indexOf('\nend $$;', a)); };
    ok(/function public\.icare_pull_waiting\(/.test(s8) && /function public\.dlv_remind_waiting\(/.test(s8) && !/insert into (public\.)?wa_outbox/.test(s8.replace(body(s8, 'dlv_watch'), '')) && !/dlv_notify\('pharmacy'/.test(s8) && !/dlv_member_to/.test(s8), 'daily reminder: only the team hears it – no member, no pharmacy message');
    const W = body(s8, 'dlv_watch').split('\n'), O = body(old, 'dlv_watch').split('\n'), plus = W.filter((x) => !O.includes(x)), minus = O.filter((x) => !W.includes(x));
    ok(W.length > 20 && plus.length <= 5 && minus.length <= 2 && plus.join().includes('dlv_remind_waiting') && plus.join().includes('exception when others'), 'daily reminder: the watcher does everything it did, and a fault in the reminder never stops it');
    ok(/remind: rem\.checked/.test(app) && /cfg\.remind !== false/.test(app), 'daily reminder: an Admin can switch it off (saved in the log like the other switches)');
    const ps = strip(fs.readFileSync(path.join(root, 'supabase/functions/portal/index.ts'), 'utf8').replace(/\r\n/g, '\n')), code = ps.slice(ps.indexOf('async function dlvPullHealth('), ps.indexOf('async function dlvOfferHealth(')).replace(/ as any\[\]| as any/g, '');
    ok(/icare_pull_left_all\(c, false\)/.test(s8) && /p\.left_ok is not null/.test(s8.slice(s8.indexOf('function public.icare_pull_left('), s8.indexOf('-- ---- 1.'))), 'daily reminder: an item marked not needed is not asked in i-CARE again');
    { const b2 = (t) => { const a = t.indexOf('('); return t.slice(a, t.indexOf('\n$$;')); }, was = b2(old.slice(old.indexOf('function public.icare_pull_left('))), now2 = b2(s8.slice(s8.indexOf('function public.icare_pull_left_all('))); ok(was.length > 300 && was === now2, 'daily reminder: what is left to withdraw is counted as before'); }
    ok(/have_here: full\.filter/.test(ps) && /is\('seen_at', null\)\.or\(mineQ\)/.test(app), 'daily reminder: what the Snapshot has on our pharmacy is kept; my unread notices are read apart from the newest ones');
    { // the bell: my unread ones are always there, an old one is never announced as new
      const T = (id, x = {}) => ({ id, audience: 'team', agent: 'A "x"', level: 'warn', title: 't' + id, seen_at: null, ...x }), said = [], ors = []; let newest = [T(500), T(499, { agent: 'B' })], mine = [T(500), T(10)];
      const mk = () => { let un = false; const q = { select: () => q, eq: () => q, is: () => (un = true, q), or: (s) => (ors.push(s), q), order: () => q, limit: async () => ({ data: un ? mine : newest, error: null }) }; return q; };
      const els = { '#bellBtn': { setAttribute() {} }, '#bellN': {} }; globalThis.__bell = { SB: { from: mk }, ME: {}, DB: {}, me: () => 'A "x"', $: (s) => els[s], toast: (t) => said.push(t), window: {} };
      const X = load(app, ['NOTI', 'notiMine', 'notiPoll'], 'const { SB, ME, DB, me, $, toast, window } = globalThis.__bell;\n'); await X.notiPoll(); const n1 = els['#bellN'].textContent;
      mine = [T(9)]; newest = [T(501), ...newest]; await X.notiPoll(); delete globalThis.__bell;
      ok(n1 === 2 && ors[0] === 'agent.is.null,agent.eq."A \\"x\\""' && said.join() === 't501', 'bell: an unread notice older than the newest 150 still counts; only a really new one is announced'); }
    const run = async (cfg, rows, error = null) => { const q = { select: () => q, or: () => q, limit: async () => ({ data: [] }), eq: () => q, is: async () => ({ count: 0 }) }; return await new Function('db', 'pullCfg', 'pdfWaits', 'DAY', code + ';return dlvPullHealth(Date.now())')({ from: () => q, rpc: async () => ({ data: rows, error }) }, async () => cfg, async () => [], 864e5); };
    const h1 = await run({ on: true, dry: false }, [{ case_id: 1, days: 1 }, { case_id: 2, days: 4 }]), h2 = await run({ on: true, remind: false }, []), h3 = await run({ on: true }, null, { message: 'x' });
    ok(/no approval yet: <b>2</.test(h1) && /oldest 4 day/.test(h1) && /daily reminder: on/.test(h1) && /no approval yet: none/.test(h2) && /daily reminder: <b>off/.test(h2) && /could not be counted/.test(h3), 'daily reminder: the daily report counts them, says the oldest, and never calls an unread list 0'); }
  // --- 26 Dec 2026: a medicine is the same only by its exact code, never by a name that looks like it (evidence: 216 pairs of different codes counted as one) ---
  { const P2 = X.pullMatch, H = X.pullHave, one = (a, b, ca = 'G1', cb = 'G2') => P2([it(1, a, 1, 'Box', ca)], [], [row(b, 1, 'Box', { code: cb })]);
    ok([['GLUCOPHAGE 1000 MG 30 TAB', 'GLUCOPHAGE XR 1000 MG 30 TAB'], ['CONCOR 5 MG 30 TAB', 'CONCOR PLUS 5 MG 30 TAB'], ['AMARYL 2 MG 30 TAB', 'AMARYL M 2 MG 30 TAB'], ['BLOPRESS 16 MG 28 TAB', 'BLOPRESS PLUS 16 MG 28 TAB'], ['DIOVAN 160 MG 28 TAB', 'CO-DIOVAN 160 MG 28 TAB']].every(([a, b]) => { const p = one(a, b); return p.rows[0].m === 'check' && p.want[0] === 0 && p.check; }), 'exact code: XR / PLUS / M / CO- under another code is never "agreed" – 0 until a person looks');
    ok(one('CONCOR 5 MG 30 TAB', 'CONCOR 5 MG 30 TAB').rows[0].m === 'check' && /another code/.test(one('CONCOR 5 MG 30 TAB', 'CONCOR 5 MG 30 TAB').rows[0].why) && /G1/.test(one('CONCOR 5 MG 30 TAB', 'CONCOR 5 MG 30 TAB').rows[0].why), 'exact code: the very same name with another code (old batch) → a person, and both codes are said');
    ok([['', 'G2'], ['G1', ''], ['', ''], [null, undefined]].every(([a, b]) => { const p = one('CONCOR 5 MG 30 TAB', 'CONCOR 5 MG 30 TAB', a, b); return p.rows[0].m === 'check' && p.want[0] === 0; }), 'exact code: no code on one side → a person, never by the name');
    ok(one('ASTRO 30 CAP', 'ASTRO 10 CAP', 'A4', 'A4').rows[0].m === 'check' && one('ASTRO 30 CAP', 'ASTRO 10 CAP', 'A4', 'A4').want[0] === 0 && one('TRECZ 0.3 % 20 OINT', 'TRECZ 0.03 % 20 OINT', 'A4', 'A4').rows[0].m === 'check', 'exact code: the same code but another strength / pack in the name → shown, not decided');
    ok(one('LIMITLESS OMEGA 3 2000 mg 30 Tabs', 'LIMITLESS OMEGA 3 Tabs 2000 mg 30 tabs', 'LIMIT12', 'limit12').want[0] === 1 && one('SMARTOD VITAMIN D DROPS 2800 I.U. 15 Drop', 'SMARTOD VITAMIN D DROPS Drop 2800 I.U. 15 ml', 'SMART8', 'SMART8').rows[0].m === 'agreed', 'exact code: the names of the real withdrawals of 21-26 Dec still pass');
    const two = P2([it(0, 'GLUCOPHAGE 1000 MG 30 TAB', 1, 'Box', 'G1')], [], [row('GLUCOPHAGE XR 1000 MG 30 TAB', 1, 'Box', { code: 'G2' }), row('GLUCOPHAGE 1000 MG 30 TAB', 1, 'Box', { code: 'G1' })]);
    ok(two.want.join() === '0,1' && two.rows[0].m === 'other' && !two.check, 'exact code: both on the screen → only the one with the code, the other is locked');
    ok(P2([], [it(1, 'GLUCOPHAGE 1000 MG', 1, 'Box', 'G1')], [row('GLUCOPHAGE 500 MG', 1, 'Box', { code: 'G1' })]).rows[0].m === 'other', 'exact code: a refused medicine stays locked by its code, whatever its name says');
    ok(one('GLUCOPHAGE 1000 MG 30 TAB', 'GLUCOPHAGE XR 1000 MG 30 TAB').rows[0].n === 1, 'exact code: the row to check says which agreed item it may be – after the ✓ of a person that item is not asked again');
    const nn = P2([it(0, 'CONCOR 5 MG', 1, 'Box', 'A1'), it(1, 'CONCOR 10 MG', 1, 'Box', 'A2')], [], [row('CONCOR 7 MG', 1, 'Box', { code: 'A9' })]); ok(nn.rows[0].m === 'check' && nn.rows[0].n === null, 'exact code: two agreed items could be meant → no guess which one');
    // approved already in this period (the Snapshot)?
    const I = [it(0, 'CONCOR 5 MG 30 TAB', 1, 'Box', 'A1')], S = (code, name, x = {}) => ({ code, item: (code ? code + '-' : '') + name + '(Box)', prov: 'Other', qty: 1, date: '2026-12-10', ...x });
    const full = H(I, [S('A1', 'CONCOR Tabs 5 MG 30 tabs')], []); ok(full.length === 1 && !full[0].part && !full[0].alike, 'exact code: the same code approved already → not asked again');
    const al = H(I, [S('A7', 'CONCOR 5 MG 30 TAB')], []); ok(al.length === 1 && al[0].part === true && /another code/.test(al[0].alike || '') && /Other/.test(al[0].alike), 'exact code: something alike approved already → never skipped in silence, never a second one: a person looks');
    ok(H([it(0, 'CONCOR 5 MG 30 TAB', 1, 'Box', 'A1')], [S('A2', 'CONCOR 10 MG 30 TAB')], [], [it(1, 'CONCOR 10 MG 30 TAB', 1, 'Box', 'A2')]).length === 0, 'exact code: an approval of another medicine of the same case (by its code) is no reason to stop');
    ok(H(I, [], [{ item: 'CONCOR 5 MG 30 TAB', qty: 1, ssnbr: '9', when: '2026-12-10' }])[0].part === true && H(I, [S('B1', 'PANADOL 500 MG')], []).length === 0, 'exact code: an approval without a code → a person; another medicine → nothing');
    const both = H(I, [S('A1', 'CONCOR 5 MG 30 TAB'), S('A7', 'CONCOR PLUS 5 MG 30 TAB')], []); ok(both.length === 1 && !both[0].part && !both[0].alike, 'exact code: found by its code → that is the answer');
    // (review) an earlier approval is always told, also on a row that is a question already
    { const al2 = H(I, [S('A7', 'CONCOR 5 MG 30 TAB')], []), r7 = row('CONCOR 5 MG 30 TAB', 1, 'Box', { code: 'A7' }), p7 = P2(I, [], [r7], al2); ok(p7.rows[0].m === 'check' && p7.want[0] === 0 && /^already approved in this period/.test(p7.rows[0].why) && /A7/.test(p7.rows[0].why), 'exact code: approved under A7 and offered under A7 → "already approved" comes first');
      const cl = H([it(0, 'ASTRO 30 CAP', 1, 'Box', 'A4')], [S('A4', 'ASTRO 10 CAP')], []), pc = P2([it(0, 'ASTRO 30 CAP', 1, 'Box', 'A4')], [], [row('ASTRO 10 CAP', 1, 'Box', { code: 'A4' })], cl); ok(/^already approved/.test(pc.rows[0].why) && pc.want[0] === 0, 'exact code: the same with one code and another pack in the name');
      const I2 = [it(0, 'CONCOR 5 MG', 1, 'Box', 'A1'), it(1, 'CONCOR 10 MG', 1, 'Box', 'A2')], pn = P2(I2, [], [row('CONCOR 7 MG', 1, 'Box', { code: 'A9' })], [{ n: 0, part: true, alike: 'already approved X' }]); ok(pn.rows[0].n === null && /^already approved X/.test(pn.rows[0].why), 'exact code: no row of its own → told on the rows to check');
      ok(P2(I, [], [row('CONCOR 5 MG 30 TAB', 1, 'Box', { code: 'A1' })], [{ n: 0, part: true, alike: '' }]).rows[0].why === 'part of it was approved before', '22a: a part approved before → a person, as before');
      const no = P2([it(0, 'CONCOR 10 MG 30 TAB', 1, 'Box', 'A2')], [it(1, 'CONCOR 5 MG 30 TAB', 1, 'Box', 'A1')], [r7]).rows[0]; ok(no.m === 'check' && no.want === 0 && no.n === null && /^it looks like .*A1.*did NOT agree/.test(no.why), 'exact code: it looks like a refused medicine → that is said first');
      const tk = { ...it(0, 'CONCOR 5 MG', 1, 'Box', 'A1'), taken: 'already withdrawn for this case' }, rest = [it(1, 'CONCOR 10 MG', 1, 'Box', 'A2')], pt = P2(rest, [tk], [row('CONCOR 5 MG', 1, 'Box', { code: 'A1' })]);
      ok(pt.rows[0].m === 'other' && pt.rows[0].why === 'already withdrawn for this case' && H(rest, [S('A1', 'CONCOR 5 MG')], [], [tk]).length === 0, 'exact code: the rest of a case – what was withdrawn before is locked, and its approval is no question'); }
    // (second review)
    { const I2 = [it(0, 'CONCOR 5 MG', 1, 'Box', 'A1'), it(1, 'PANADOL 500 MG', 1, 'Box', 'P1')], h = H(I2, [S('A7', 'CONCOR 5 MG')], []), p = P2(I2, [], [row('PANADOL 500 MG', 1, 'Box', { code: 'P1' })], h);
      ok(p.check && p.rows[0].m === 'check' && p.want[0] === 0 && /already approved.*A7.*agreed “CONCOR 5 MG” \(A1\)/.test(p.rows[0].why), 'exact code: the item is not on the screen, the rest is right → still a person first, who reads which item it is about');
      const a = H([it(0, 'CONCOR 5 MG', 2, 'Box', 'A1')], [S('A1', 'CONCOR 5 MG'), S('A7', 'CONCOR 5 MG')], [])[0]; ok(a.part && /^part of it/.test(a.alike) && /A7/.test(a.alike), 'exact code: a part by its code and one more alike → both are said');
      const w = P2([it(1, 'CONCOR 10 MG', 1, 'Box', 'A2')], [{ ...it(0, 'CONCOR 5 MG', 1, 'Box', 'A1'), taken: 'already approved in this period' }], [row('CONCOR 5 MG', 1, 'Box', { code: 'A9' })]).rows[0]; ok(w.m === 'check' && w.want === 0 && w.n === null && /^it looks like “CONCOR 5 MG” \(A1\): already approved in this period/.test(w.why), 'exact code: it looks like what is approved already → that is said first');
      const b = H([it(0, 'CONCOR 5 MG', 1, 'Box', 'A1')], [S('A7', 'CONCOR 5 MG', { prov: 'P-one' }), S('A8', 'CONCOR 5 MG', { prov: 'P-two' })], [])[0]; ok(/A7/.test(b.alike) && /A8/.test(b.alike) && /P-two/.test(b.alike), 'exact code: two alike approvals → both are said'); }
    { // icareLive for real: the approval a person took under another code was cancelled → the case's agent is told
      const live = (got) => { const sent = [], js = stripTypeScriptTypes(grab(srv, 'icareLive')); const T = { member_meds: [{ med_code: 'B2', med_desc: 'CONCOR 5 MG', status: 'Totally dispensed', last_dist: '2026-12-20' }, { med_code: 'C3', med_desc: 'GLUCO', status: 'Totally dispensed', last_dist: '2026-12-01' }], dlv_case: [{ id: 7, items: [{ medicine: 'CONCOR 5 MG', med_code: 'A1' }, { medicine: 'GLUCO', med_code: 'C3' }] }], member_med_live: [], icare_pull: [{ case_id: 7, items: [it(0, 'CONCOR 5 MG', 1, 'Box', 'A1'), it(1, 'GLUCO', 1, 'Box', 'C3')], got, rows: [], done_at: '2026-12-20T10:00:00Z' }] };
        const db = { from: (t) => { const q = new Proxy({}, { get: (_, k) => k === 'then' ? (f) => f({ data: T[t] || [] }) : k === 'insert' ? async (x) => { sent.push(x); return {}; } : () => q }); return q; }, rpc: async () => ({}) };
        const seen = []; const f = new Function('db', 'liveCfg', 'liveAddDays', 'cairoDay', 'LIVE_DAYS', 'LIVE_NONE', 'icareLiveDiff', 'nowIso', 'cairo', 'log', js + '\nreturn icareLive;')(db, async () => ({ on: true }), (d) => d, () => '2026-12-26', 60, 'none', (gm, s) => { seen.push(...s.map((x) => x.code)); return { up: s.map((x) => ({ med_code: x.code, live: 'cancelled', icare_date: x.date, prov: '' })), drop: [] }; }, () => 'now', () => 'now', async () => { });
        return f('1', [], []).then(() => ({ sent, seen })); };
      const r1 = await live([{ n: 0, medicine: 'CONCOR 5 MG', code: 'B2', screen: 'CONCOR 5 MG' }]); ok(r1.seen.join() === 'B2' && r1.sent.length === 1 && r1.sent[0].case_id === 7, 'exact code (live state): only what was approved counts, and its cancellation reaches the case also under another code');
      const r2 = await live([{ n: 1, medicine: 'GLUCO' }]); ok(r2.seen.join() === 'C3' && r2.sent.length === 1, 'exact code (live state): an older pull without a code goes by its item'); }
    // the server around it: the case's other items, the note kept with the pull, the end
    { const grabS = (n) => grab(srv, n), cs = srv.match(/const PULL_ALIKE = .*;/), js = stripTypeScriptTypes([cs ? cs[0] : '', srv.match(/const pullItems = .*;/)[0], ...['pullOthers', 'pullCheck', 'pullStep', 'pullResult'].map(grabS)].join('\n'));
      const mk = (pull, items) => { const calls = []; const db = { from: (t) => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: JSON.parse(JSON.stringify(t === 'dlv_case' ? { items } : pull)) }) }) }), update: (u) => ({ eq: async () => { Object.assign(pull, u); return {}; } }) }), storage: { from: () => ({ upload: async () => ({}) }) }, rpc: async (n, a) => { calls.push(a); return { data: { status: a.p_status } }; } };
        return { calls, ...new Function('db', 'str', 'nowIso', 'BUCKET', 'pullMatch', 'pullHave', 'log', js + '\nreturn { pullCheck, pullStep, pullResult };')(db, (v, n) => String(v ?? '').slice(0, n), () => 'now', 'b', P2, H, async () => { }) }; };
      const its = [{ medicine: 'CONCOR 5 MG', med_code: 'A1' }, { medicine: 'CONCOR 10 MG', med_code: 'A2' }], p1 = { id: 1, case_id: 5, status: 'preparing', mode: 'assisted', items: [it(1, 'CONCOR 10 MG', 1, 'Box', 'A2')], others: [], steps: [] };
      let q = mk(p1, its), c1 = await q.pullCheck({ id: 1, meds: [S('A1', 'CONCOR 5 MG')] }); ok(c1.part.length === 0 && p1.steps.length === 0, 'exact code (server): the rest of a case is not stopped by its own first approval');
      await q.pullStep({ id: 1, rows: [{ name: 'CONCOR 5 MG', code: 'A1', presc: 1, unit: 'Box', qty: 1, max: 1 }] }); ok(p1.rows[0].m === 'other' && p1.rows[0].want === 0, 'exact code (server): the first medicine cannot be withdrawn again as "the rest"');
      const p2 = { ...p1, status: 'preparing', steps: [], rows: null }; q = mk(p2, its); c1 = await q.pullCheck({ id: 1, meds: [S('A7', 'CONCOR 10 MG')] }); ok(c1.part.length === 1 && c1.left === 1 && p2.steps.length === 1, 'exact code (server): something alike → kept with the pull');
      await q.pullResult({ id: 1, status: 'failed', code: 'not_posted', error: 'no posted prescription' }); ok(q.calls[0].p_code === 'alike' && /^already approved in this period: .*A7/.test(q.calls[0].p_error), 'exact code (server): nothing on the screen after it → a person is told now, not tried again in silence');
      await q.pullResult({ id: 1, status: 'failed', code: 'icare_said', error: 'i-CARE said: no' }); ok(q.calls[1].p_code === 'icare_said' && /^i-CARE said: no · already approved.*A7/.test(q.calls[1].p_error), 'exact code (server): another failure keeps its reason, and the approval is added');
      q = mk({ ...p2, status: 'preparing', steps: [] }, its); await q.pullResult({ id: 1, status: 'failed', code: 'not_posted', error: 'x' }); ok(q.calls[0].p_code === 'not_posted' && q.calls[0].p_error === 'x', '22a: without it "not posted yet" is tried again as before'); }
    // no input at all makes "agreed" without equal codes
    { const NM = ['CONCOR', 'CONCOR PLUS', 'GLUCOPHAGE', 'GLUCOPHAGE XR'], q = (n) => Math.floor(Math.random() * n), C = () => ['', 'A', 'B', 'C', 'D'][q(5)], nm = () => NM[q(4)] + ' ' + [5, 10][q(2)] + ' MG'; let bad = 0;
      for (let k = 0; k < 5000; k++) { const its = [...Array(1 + q(3))].map((_, n) => it(n, nm(), 1, 'Box', C())), oth = [...Array(q(3))].map((_, n) => it(9 + n, nm(), 1, 'Box', C())), rs = [...Array(1 + q(4))].map(() => row(nm(), 1, 'Box', { code: C() }));
        for (const x of P2(its, oth, rs).rows) if (x.want > 0 && !(x.m === 'agreed' && x.code && its.some((i) => i.n === x.n && i.med_code === x.code) && !oth.some((o) => o.med_code === x.code))) bad++; }
      ok(bad === 0, 'exact code: 5,000 random screens – never a quantity without the same code on both sides (' + bad + ')'); }
    const g = path.join(root, 'supabase/migrations/20261231360000_pull_exact_code.sql'), gs = fs.existsSync(g) ? fs.readFileSync(g, 'utf8').replace(/\r\n/g, '\n') : '';
    ok(/create or replace function public\.icare_pull_gate\(/.test(gs) && /r\.mode = 'auto' and [^;]*upper\(btrim\(i->>'med_code'\)\) = upper\(btrim\(x->>'code'\)\)/.test(gs) && /to service_role/.test(gs), 'exact code: the database refuses an automatic ✓ on a row without the item’s own code');
    ok(!/byDesc\.get\(String\(i\.medicine/.test(srv) && !/=== g\.desc\.trim\(\)\.toUpperCase\(\)\)\) continue/.test(srv) && /const itemIs = /.test(srv), 'exact code: the live i-CARE state of a case item goes by its code');
    ok(/Array\.isArray\(p\.got\) \? p\.got/.test(srv) && !/Array\.isArray\(p\.items\) \? p\.items : \[\]\)\.map/.test(srv) && /\.eq\('dry', false\)\.is\('alert', null\)/.test(srv), 'exact code: the live state counts only what a pull really approved');
    ok(/'screen', x->>'name'/.test(gs) && /coalesce\(nullif\(x->>'screen', ''\), x->>'medicine'\)/.test(gs) && /coalesce\(nullif\(g->>'screen', ''\), g->>'medicine'\)/.test(gs) && /another code than the agreed/.test(gs) && /x->>'m' = 'check' and x->>'n' is null\)/.test(gs) && /'something alike is approved already'/.test(gs) && /'signa', x->>'signa'/.test(gs) && /coalesce\(nullif\(g->>'signa', ''\)/.test(gs) && /s\.page\.alike/.test(app) && gs.includes((srv.match(/const PULL_ALIKE = '([^']+)'/) || [0, '?'])[1]), 'exact code: after a ✓ on such a row the messages name what i-CARE approved');
    
  }
  // --- the database rules (run for real in the rolled-back trial; here: they are still written) ---
  ok(/interval '1 minute'\) at time zone 'Africa\/Cairo'/.test(m) && /greatest\(p_now,/.test(m), '22a: 00:01 Cairo at the start of the dispense date (summer time included), never in the past');
  ok(/create unique index if not exists icare_pull_open on public\.icare_pull \(case_id\) where status in \('queued', 'preparing', 'waiting', 'approved', 'cancel'\)/.test(m) && /and p\.alert is distinct from 'reversed'/.test(m), '22a: one open withdrawal per case; an item withdrawn once is never asked again');
  ok(/x->>'m' = 'other' and \(p_qty->>\(k::int - 1\)\)::numeric > 0/.test(m) && /The member did not agree to: %/.test(m) && /k_code := 'not_agreed'/.test(m), '22a: the database refuses a quantity on a medicine the member did not agree to – at the agent’s ✓ and again just before ✓');
  const body = (n) => { const i = m.indexOf('function public.' + n); return m.slice(i, m.indexOf('\nend $$;', i)); };
  ok(/dlv_pull_alive\(c\)/.test(body('icare_pull_gate')) && /the pharmacy changed/.test(body('icare_pull_gate')) && /items changed/.test(body('icare_pull_gate')) && /switched off/.test(body('icare_pull_gate')), '22a: the last question before ✓: the case, the pharmacy, the items, the switch, the screen');
  ok(!/\b(delete\s+from|truncate|drop\s+table)\b/i.test(m.replace(/--.*$/gm, '')), '22a: the migration deletes nothing');
  ok([...m.matchAll(/create or replace function public\.(\w+)\([^;]*?security definer/g)].every((x) => new RegExp('revoke all on function[^;]*public\\.' + x[1] + '\\(').test(m) || /returns trigger/.test(x[0]) || /pilot_done/.test(x[1])), '22a: no server function is open to visitors');
  ok(/if x\.resent = 0 and [^\n]*no answer from the PC/.test(m), '22a: a failed WhatsApp is sent once more – not when it may have arrived already');
  const Q = load(stripTypeScriptTypes(grab(srv.replace(/^export /gm, ''), 'dlvQuiet')), ['dlvQuiet']); const at = (h) => Date.UTC(2026, 11, 25, h, 1);
  ok(Q.dlvQuiet(at(0), 0) && Q.dlvQuiet(at(8), 0) && !Q.dlvQuiet(at(9), 0) && !Q.dlvQuiet(at(21), 0) && Q.dlvQuiet(at(22), 0), '22a: the member hears about a 00:01 withdrawal after 09:00, never at night');
  ok(/icare_pull_gate/.test(pull) && pull.indexOf("call('icare_pull_gate'") < pull.indexOf('src*="butt1"') && /if \(job\.dry\)/.test(pull), '22a (PC): the last question is asked before ✓; a dry run never gets there');
  // --- the pharmacy portal ---
  const V = load(stripTypeScriptTypes(pv).replace(/^export /gm, ''), ['pullView']);
  ok(V.pullView({ status: 'queued', due_at: 'x', plan_day: '2026-12-25' }).state === 'planned' && V.pullView({ status: 'failed' }).state === 'late' && V.pullView({ status: 'skipped', code: 'elsewhere' }).state === 'stop' && V.pullView({ status: 'queued', dry: true }) === null && V.pullView({ status: 'done', ssnbr: '9' }).no === '9' && V.pullView({ status: 'done', alert: 'unconfirmed' }).state === 'check' && V.pullView({ status: 'skipped', code: 'here' }).state === 'done' && V.pullView({ status: 'done', dry: true }) === null, '22a/22c (portal): planned / withdrawn (confirmed only) / late / stop; a dry run is never shown to a pharmacy');
  ok(/eq\('audience', 'pharmacy'\)\.eq\('pharmacy_id', p\.id\)/.test(pv) && /notices_seen/.test(ph) && !/icare_pull|dlv_notice/.test(ph), '22a (portal): a pharmacy reads and marks only its own notices, through the server');
  // --- the dashboards ---
  const D = load(app, ['dlvCairo', 'DLV_ENDED', 'dlvPullOut', 'dlvPullState', 'DLV_SEG', 'DLV_ST', 'dlvFirst', 'dlvHours', 'dlvAvg', 'DLV_WA_WHO', 'dlvDash'], 'const DLV_PH = new Map([[1, { name: "P1" }]]), DLV = { events: new Map() };\n');
  const now = Date.parse('2026-12-21T10:00:00Z'), ps = (r) => D.dlvPullState({ hist: [], due_at: '2026-12-24T22:01:00Z', ...r }, now);
  ok(ps({ status: 'queued' }) === 'planned' && ps({ status: 'queued', due_at: '2026-12-21T08:00:00Z' }) === 'manual' && ps({ status: 'queued', hist: [{ code: 'icare_down' }] }) === 'retry' && ps({ status: 'waiting' }) === 'check' && ps({ status: 'done' }) === 'done' && ps({ status: 'done', alert: 'wrong_pharmacy' }) === 'manual' && ps({ status: 'done', alert: 'reversed' }) === 'stopped' && ps({ status: 'failed' }) === 'manual' && ps({ status: 'skipped', code: 'elsewhere' }) === 'manual' && ps({ status: 'skipped', code: 'here' }) === 'done', '22a: the state of a withdrawal on the dashboard');
  const c = (id, x) => ({ id, stage: 'agreed', decision: 'agreed', member: 'x', items: [], chosen: [], ...x });
  const C = [c(1, { stage: 'delivered', pharmacy_id: 1, approval_path: 'p', slot_date: '2026-12-22', agent: 'A', mtype: 'posted', rating: 4 }), c(2, { stage: 'at_provider', pharmacy_id: 1, slot_date: '2026-12-20', urgent: true, agent: 'A', mtype: 'partial' }), c(3, { stage: 'agreed', dispense_date: '2026-12-25', mtype: 'dispensed' }), c(4, { stage: 'not_needed', decision: 'not_needed', mtype: 'posted' })];
  const pulls = [{ id: 1, case_id: 1, status: 'done', created_at: '2026-12-20T09:00:00Z', plan_day: '2026-12-21', done_at: '2026-12-20T22:03:00Z', hist: [{ code: 'icare_down' }] }, { id: 2, case_id: 2, status: 'failed', code: 'not_posted', created_at: '2026-12-20T09:00:00Z', done_at: '2026-12-20T12:00:00Z', hist: [] }, { id: 3, case_id: 3, status: 'queued', due_at: '2026-12-24T22:01:00Z', created_at: '2026-12-21T09:00:00Z', plan_day: '2026-12-25', hist: [] }, { id: 4, case_id: 1, status: 'done', dry: true, hist: [] }, { id: 5, case_id: 99, status: 'failed', hist: [] }];
  const R = D.dlvDash(C, pulls, [{ ref: 'dlv:1:offer', status: 'sent', kind: 'member', purpose: 'dlv_offer', created_at: '2026-12-20T09:00:00Z' }, { ref: 'dlv:1:agent:x', status: 'failed', kind: 'team', purpose: 'dlv_agent', error: 'e', created_at: '2026-12-20T09:00:00Z' }, { ref: 'dlv:77:x', status: 'sent', kind: 'member' }], [{ case_id: 1, audience: 'team', title: 't', at: '2026-12-20T10:00:00Z', seen_at: null }, { case_id: 2, audience: 'pharmacy', title: 't', at: '2026-12-20T11:00:00Z', seen_at: 'x' }], now);
  ok(R.kpi.onTimePull === 100 && R.kpi.pulls === 1 && R.kpi.finN === 2 && R.kpi.failN === 1 && R.kpi.fail === 50, '22a: on-time withdrawal and failure rate (dry runs and other months’ cases are not counted)');
  ok(R.kpi.urgent === 1 && R.kpi.over === 1 && R.kpi.open === 2 && R.steps[1].value === 3 && R.steps[3].value === 1 && R.steps[0].value === 4, '22a: urgent, past the day, open, and the steps');
  ok(R.bySeg.find((g) => g.key === 'scheduled').cases === 1 && R.bySeg.find((g) => g.key === 'posted').cases === 2 && R.bySeg.reduce((n, g) => n + g.cases, 0) === 4, '22a: every case is in exactly one client segment');
  ok(R.byPh.length === 1 && R.byPh[0].cases === 2 && R.byPh[0].noAppr === 1 && R.byAg.find((g) => g.key === 'A').cases === 2 && R.byAg.some((g) => g.name === 'Unassigned'), '22a: per pharmacy and per agent');
  ok(R.log.length === 4 && R.chan.find((x) => x.ch === 'WhatsApp').failed === 1 && R.chan.find((x) => x.ch === 'Portal').read === 1 && JSON.stringify(R.why) === '[["icare_down",1],["not_posted",1]]', '22a: the notifications log per channel and the reasons');
  { const E = D.dlvDash([], [], [], [], now); ok(E.kpi.onTimePull === null && E.kpi.sla === null && E.kpi.conv === null, '22a: no data = “—”, never 0 %'); }
  { const B = load(app, ['PULL_ST', 'dlvPullPill']), pl = (alert) => B.dlvPullPill({ status: 'done', alert })[1];
    ok(B.dlvPullPill({ status: 'done' })[0] === 'p-ok' && [null, undefined, ''].every((x) => pl(x) === 'Approval withdrawn') && ['unconfirmed', 'wrong_pharmacy', 'items_changed', 'items_differ', 'reversed'].every((x) => pl(x) !== 'Approval withdrawn' && B.dlvPullPill({ status: 'done', alert: x })[0] !== 'p-ok'), '22a: an approval with an open question is never shown as withdrawn'); }
  ok(/if \(now === last\) return; last = now;/.test(app), '22a: the 5-second refresh keeps the quantity the agent is typing');
  ok(/\['dash', 'Dashboard'\]/.test(app) && ['ops', 'pulls', 'pharm', 'agents', 'seg', 'log'].every((k) => app.includes("['" + k + "', '")), '22a: six dashboard views');
  ok(/disabled: other\(x\)/.test(app) && /SB\.rpc\('icare_pull_resolve'/.test(app) && /SB\.rpc\('dlv_notice_seen'/.test(app) && /dispense_date: inp\.value \|\| null/.test(app) && !/pulled at 00:00/.test(app), '22a (app): “not agreed” is locked, the answers to an open question, the bell, the dispense date at 00:01');
}

{ // 22b (21 Dec 2026): the dry run types the quantities and reads them back; the pharmacy's day is counted
  const pull = fs.readFileSync(path.join(root, 'tools/portal-bridge/icare-pull.mjs'), 'utf8').replace(/\r\n/g, '\n');
  const at = (x) => { const i = pull.indexOf(x); if (i < 0) throw new Error('22b: missing ' + x); return i; }, dry = pull.slice(at('if (job.dry) {'), at("if (!plan || !Array.isArray(plan.want)"));
  ok(/await typeQty\(page, R, want\)/.test(dry) && dry.indexOf('typeQty') < dry.indexOf('await cross()') && !/butt1/.test(dry) && /return result\('skipped'/.test(dry), '22b (PC): a dry run types the quantities, then ✗ – the ✓ button is not in it');
  ok(at('const wrongQty = await typeQty(page, R, qty)') < at('if (wrongQty) { await cross()') && at('if (wrongQty) { await cross()') < at('src*="butt1"'), '22b (PC): the real pull reads the typed quantities back before ✓');
  const m = fs.readFileSync(path.join(root, 'supabase/migrations/20261231140000_batch_count.sql'), 'utf8').replace(/\r\n/g, '\n');
  ok(/where id = b for update;[\s\S]*c\.removed_at is null and c\.stage <> 'cancelled'/.test(m) && /after update on public\.dlv_case/.test(m) && /after delete on public\.dlv_case/.test(m) && /revoke all on function public\.dlv_case_batch_count\(\) from public, anon, authenticated/.test(m), '22b: a pharmacy day = its cases that are not removed and not cancelled, counted under a lock');
}

{ // 22c (21 Dec 2026): found on the first real withdrawal – the ✓ button that needed a reopen, the approval without its PDF
  const el = (tag, a, ...c) => ({ tag, a, c, isConnected: true, replaceChildren(...n) { this.c = n; } }), txt = (x) => x == null ? '' : typeof x !== 'object' ? String(x) : Array.isArray(x) ? x.map(txt).join(' ') : txt(x.c);
  let rows = [{ id: 1, dry: true, status: 'skipped', created_at: '2026-12-21T10:00:00Z', due_at: '2026-12-21T10:00:00Z', steps: [], error: 'dry run' }], tick = null, left = { data: null }; const asked = [];
  const q = { select: () => q, eq: () => q, order: () => q, limit: async () => ({ data: JSON.parse(JSON.stringify(rows)) }) };
  globalThis.__t22c = { el, SB: { from: () => q, rpc: async (f, p) => { asked.push([f, p]); return f === 'icare_pull_left_ok' ? { error: null } : left; } }, DB: { settings: { icarePull: { on: true, dry: false } } }, DLV: {}, setInterval: (fn) => { tick = fn; return 7; }, clearInterval: () => { tick = null; }, fmtDate: (x) => x, toast: () => {}, DLV_PULL_WHY: {} };
  const X = load(app, ['PULL_ST', 'pullGot', 'dlvPullPill', 'dlvPullOut', 'dlvEobBox', 'dlvWaitBox', 'dlvPullBox'], 'const { el, SB, DB, DLV, setInterval, clearInterval, fmtDate, toast, DLV_PULL_WHY } = globalThis.__t22c;\n');
  const wait = () => new Promise((r) => setTimeout(r, 5)), kase = { id: 149, decision: 'agreed', stage: 'at_provider', items: [], chosen: [0] }, box = X.dlvPullBox(kase, true); await wait();
  const w = { id: 2, dry: false, status: 'waiting', waiting_at: new Date().toISOString(), created_at: 'x', due_at: 'x', steps: [], rows: [{ name: 'MED', m: 'agreed', want: 3, qty: 3, presc: 3, max: 3 }] };
  ok(typeof tick === 'function', '22c: a finished pull does not stop the case window from looking'); rows.unshift(w); if (tick) await tick(); await wait();
  ok(/✓ Approve in i-CARE/.test(txt(box)), '22c: the next pull shows its ✓ button in the open window, no reopen');
  rows[0] = { ...w, status: 'done', ssnbr: '900', got: [{ medicine: 'MED', qty: 3 }], error: 'only the PDF is missing' }; if (tick) await tick(); await wait();
  ok(/900/.test(txt(box)) && /only the PDF is missing/.test(txt(box)) && !/Pull the approval in i-CARE/.test(txt(box)), '22c: withdrawn without a PDF: number and reason shown, never offered again');
  ok(/Add the approval PDF/.test(txt(box)), '22d: withdrawn without its PDF → the box to add it');
  rows[0] = { ...rows[0], eob_path: 'x.pdf', error: null }; if (tick) await tick(); await wait(); ok(!/Add the approval PDF/.test(txt(box)), '22d: with its PDF the box is gone');
  // 27 Dec 2026: the items that wait, their reason, and the way to stop the reminder
  ok(!asked.length, 'daily reminder (case): a case whose withdrawal has not ended asks nothing');
  left = { data: { days: 2, items: [{ medicine: 'GLUCO', why: 'set to 0 by the agent' }], handled: null } }; rows[0] = { ...rows[0], done_at: 'x' }; if (tick) await tick(); await wait();
  const find = (x, f) => !x || typeof x !== 'object' ? null : Array.isArray(x) ? x.map((y) => find(y, f)).find(Boolean) : f(x) ? x : find(x.c, f), stop = () => find(box, (x) => x.tag === 'button' && /stop reminding/.test(txt(x)));
  ok(/Without an approval for 2 days/.test(txt(box)) && /GLUCO \(set to 0 by the agent\)/.test(txt(box)) && /Pull the approval in i-CARE/.test(txt(box)) && !!stop(), 'daily reminder (case): how long, why, and the button to withdraw it');
  const inp = find(box, (x) => x.tag === 'input' && /no approval is needed/.test(x.a['aria-label'] || '')); inp.value = ' '; await stop().a.onclick({ target: {} }); const early = asked.some((x) => x[0] === 'icare_pull_left_ok');
  inp.value = 'has it at home'; await stop().a.onclick({ target: {} }); const sent = asked.find((x) => x[0] === 'icare_pull_left_ok');
  ok(!early && sent && sent[1].p_case === 149 && sent[1].p_note === 'has it at home' && sent[1].p_off === false, 'daily reminder (case): it stops only with a reason');
  left = { error: { message: 'offline' } }; rows[0] = { ...rows[0], code: 'y' }; if (tick) await tick(); await wait(); ok(/could not be read: offline/.test(txt(box)), 'daily reminder (case): a failed read is said, never "nothing waits"');
  left = { data: { days: 2, items: null, handled: [{ n: 0, medicine: 'GLUCO', why: 'at home', by: 'A', at: 'x' }] } }; if (tick) await tick(); await wait();
  ok(!/could not be read/.test(txt(box)) && /No approval needed: GLUCO/.test(txt(box)) && !/Pull the approval in i-CARE/.test(txt(box)), 'daily reminder (case): the next look reads again; an item marked not needed is not offered for a withdrawal');
  { let slow; const rpc0 = globalThis.__t22c.SB.rpc; left = { data: null }; globalThis.__t22c.SB.rpc = () => new Promise((r) => { slow = r; }); rows[0] = { ...rows[0], code: 'old' }; const p = tick();  await wait();
    globalThis.__t22c.SB.rpc = rpc0; rows[0] = { ...rows[0], code: 'new', error: 'the newer state' }; await tick(); await wait(); slow({ data: { days: 9, items: [{ medicine: 'STALE' }] } }); await p; await wait();
    ok(/the newer state/.test(txt(box)) && !/STALE/.test(txt(box)), 'daily reminder (case): a slow answer never covers a newer state'); }
  box.isConnected = false; if (tick) await tick(); ok(tick === null, '22c: a closed window stops looking'); delete globalThis.__t22c;
  const P = load(fs.readFileSync(path.join(root, 'tools/portal-bridge/icare-pull.mjs'), 'utf8').replace(/^export /gm, ''), ['eobWhy']);
  ok(P.eobWhy(200, Buffer.from('%PDF-1.4')) === '' && P.eobWhy(500, Buffer.from('<h1>Web Page Blocked!</h1>')) === 'blocked' && /answered 200 without a PDF/.test(P.eobWhy(200, Buffer.from('busy'))), '22c (PC): PDF / blocked by the firewall / something else');
  const m = fs.readFileSync(path.join(root, 'supabase/migrations/20261231150000_approval_without_pdf.sql'), 'utf8'), pv = fs.readFileSync(path.join(root, 'supabase/functions/provider/index.ts'), 'utf8');
  ok(/pharmacy_id = pv\.id and \(\(status = 'done' and alert is null\)/.test(m) && /not dry/.test(m) && /to service_role/.test(m) && /\['planned', 'done'\]\.includes/.test(pv), '22c: "dispensed" is open with a confirmed withdrawal on THIS pharmacy, never with a dry run or an open question');
}

{ // 22d (21 Dec 2026): the approval PDF added by the team
  const E = load(app, ['num', 'parseEOB', 'dlvEobWrong']), need = [{ ssnbr: '900000001' }];
  const e = E.parseEOB(['Explanation of Benefits', 'Member : 50000001 55123456 Staff # : 1', 'Provider : TEST PHARMACY', 'Med File : Cons. Fees : 0.00 EGP SSNBR : 900000001', 'PHARMACY 1- TESTMED Caps 1000 mg 20 130.000 Strip 3 EGP 390.000 3 390.000 39.000', 'Net Amount 280.800 EGP Total Patient Share 70.200 EGP']);
  ok(e.approval === '900000001' && e.member === '55123456' && e.items.length === 1 && e.items[0].qtyApproved === 3 && e.patientShare === 70.2, '22d: number, card, items and what the member pays are read from the PDF');
  ok(E.dlvEobWrong(e, { member: '55123456' }, need) === '' && /another card/.test(E.dlvEobWrong(e, { member: '55999999' }, need)) && /not the one of this case/.test(E.dlvEobWrong(e, { member: '55123456' }, [{ ssnbr: '900000002' }])) && /not an i-CARE approval/.test(E.dlvEobWrong(null, { member: '1' }, need)), '22d: only the PDF of this card and this approval is accepted');
  const m = fs.readFileSync(path.join(root, 'supabase/migrations/20261231160000_attach_approval_pdf.sql'), 'utf8');
  ok(/if not public\.is_member\(\)/.test(m) && /alert is null/.test(m) && /not dry/.test(m) && /from public, anon;/.test(m) && /if p_group then/.test(m) && !/\bdelete\b/i.test(m.replace(/--.*$/gm, '')), '22d: the server checks the approval again; the group only when asked');
  ok(/const grp = el\('input', \{ type: 'checkbox' \}\)/.test(app), '22d: sending to the group is off until the agent ticks it');
}

{ // 22e (21 Dec 2026): the approval PDF downloaded on the Chronic PC attaches by itself
  const os = await import('node:os'), zl = await import('node:zlib'), { stripTypeScriptTypes: strip } = await import('node:module'), url = await import('node:url');
  const W = await import(url.pathToFileURL(path.join(root, 'tools/portal-bridge/icare-pdf.mjs')).href);
  const mk = (lines) => { const hex = (t) => [...t].map((ch) => ch.charCodeAt(0).toString(16).padStart(4, '0')).join('');   // a small PDF built like Oracle's (hex text + ToUnicode)
    const body = zl.deflateSync(Buffer.from('BT /F0 7 Tf ' + lines.map((l, k) => (k ? '0 -10' : '20 500') + ' Td <' + hex(l) + '> Tj').join(' ') + ' ET')), cm = zl.deflateSync(Buffer.from('1 begincodespacerange <0000> <FFFF> endcodespacerange 95 beginbfchar ' + Array.from({ length: 95 }, (_, k) => '<' + hex(String.fromCharCode(32 + k)) + '> <' + hex(String.fromCharCode(32 + k)) + '>').join('\n') + ' endbfchar'));
    const st = (n, b) => Buffer.concat([Buffer.from(n + ' 0 obj\n<< /Length ' + b.length + ' /Filter /FlateDecode >>\nstream\n'), b, Buffer.from('\nendstream\nendobj\n')]);
    return Buffer.concat([Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Page /Resources << /Font << /F0 2 0 R >> >> /Contents 3 0 R >>\nendobj\n2 0 obj\n<< /Type /Font /ToUnicode 4 0 R >>\nendobj\n'), st(3, body), st(4, cm), Buffer.from('%%EOF')]); };
  const eob = (no, card) => mk(['Explanation of Benefits', 'Member : 50000001 ' + card + ' Staff # : 1', 'SSNBR : ' + no]);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eob-')), put = (n, b) => fs.writeFileSync(path.join(dir, n), b);
  ok(['900000001.pdf', '900000001 (1).pdf', 'rwservlet.pdf', 'rwservlet (2).PDF'].every(W.eobName) && !['55123456.pdf', 'salary.pdf', '20268086639.pdf', '900000001.docx', 'ref 12030.pdf'].some(W.eobName), '22e: only approval-named PDFs are opened, nothing else in Downloads');
  let waits = [{ pull: 7, case: 150, ssnbr: '900000001', card: '55123456' }], sent = [], asked = 0, T0 = Date.now(), refuse = 0; const logs = [];
  const call = async (a, b) => { if (a === 'icare_pdf_wait') { asked++; return { waits }; } if (refuse-- > 0) throw new Error('refused 900000001'); sent.push(b); return { ok: true, group: '' }; };
  const look = W.pdfWatch({ call, dir, log: (...x) => logs.push(x.join(' ')), now: () => T0 });
  await look(); ok(asked === 0, '22e: nothing downloaded → the server is not even asked');
  put('900000001.pdf', eob('900000001', '55999999')); await look(); ok(asked === 1 && sent.length === 0, '22e: the right number on another card is not sent');
  put('900000002.pdf', eob('900000002', '55123456')); await look(); ok(sent.length === 0, '22e: another approval of the same card is not sent');
  put('900000003.pdf', mk(['Coverage report', '900000001', '55123456'])); put('900000004.pdf', Buffer.from('not a pdf '.repeat(30))); await look(); ok(sent.length === 0, '22e: a report that is not an EOB, or a broken file, is not sent');
  refuse = 1; put('rwservlet.pdf', eob('900000001', '55123456')); await look(); ok(sent.length === 0 && /case 150 not attached/.test(logs.join()) && !/900000001|55123456/.test(logs.join()), '22e: refused by the server → logged without numbers');
  const a0 = asked; await look(); ok(asked === a0, '22e: nothing new → the server is not asked again at once'); T0 += 6 * 60000; await look();
  ok(sent.length === 1 && sent[0].pull === 7 && sent[0].ssnbr === '900000001' && Buffer.from(sent[0].pdf, 'base64').equals(eob('900000001', '55123456')), '22e: tried again after 5 minutes; the right file goes to its case, unchanged');
  T0 += 6 * 60000; await look(); ok(sent.length === 1, '22e: sent once only'); ok(fs.readdirSync(dir).length === 5, '22e: the files stay in Downloads'); fs.rmSync(dir, { recursive: true });
  // the server's side on fake rows
  const ps = fs.readFileSync(path.join(root, 'supabase/functions/portal/index.ts'), 'utf8').replace(/\r\n/g, '\n'), code = strip(ps.slice(ps.indexOf('async function pdfWaits()'), ps.indexOf('async function dlvPullHealth(')));
  const rows = [{ id: 7, case_id: 150, ssnbr: '900000001', status: 'done', alert: null }, { id: 8, case_id: 151, ssnbr: '900000005', status: 'done', alert: 'unconfirmed' }, { id: 9, case_id: 152, ssnbr: '900000006', status: 'skipped', code: 'elsewhere' }, { id: 10, case_id: 153, ssnbr: '900000007', status: 'done', alert: null }];
  let cfg = {}, up = [], gone = [], rpc = [], rpcErr = null; const chain = (data) => { const p = { then: (f) => f({ data, error: null }) }; for (const k of ['select', 'eq', 'is', 'not', 'in', 'gte', 'order', 'limit']) p[k] = () => p; return p; };
  const db = { from: (t) => chain(t === 'icare_pull' ? rows : [{ id: 150, member: 55123456 }, { id: 151, member: 1 }, { id: 152, member: 2 }]), storage: { from: () => ({ upload: async (p) => { up.push(p); return {}; }, remove: async (L) => { gone.push(...L); } }) }, rpc: async (n, a) => { rpc.push([n, a]); return rpcErr ? { error: { message: rpcErr } } : { data: { group: a.p_group ? 'queued' : '' } }; } };
  const V = new Function('db', 'pullCfg', 'str', 'DAY', 'BUCKET', 'log', code + '\nreturn { pdfWaits, pdfAttach };')(db, async () => cfg, (v, n) => String(v ?? '').slice(0, n), 86400000, 'b', async () => {});
  const good = { pull: 7, ssnbr: '900000001', card: '55123456', pdf: eob('900000001', '55123456').toString('base64') };
  ok(JSON.stringify(await V.pdfWaits()) === JSON.stringify([{ pull: 7, case: 150, ssnbr: '900000001', card: '55123456' }]), '22e server: only confirmed withdrawals of a live case wait for a PDF');
  for (const [b, w] of [[{ card: '55999999' }, 'another card'], [{ ssnbr: '900000009' }, 'another number'], [{ pull: 8 }, 'an open question'], [{ pdf: Buffer.from('x'.repeat(300)).toString('base64') }, 'not a PDF'], [{ pdf: '' }, 'empty']]) ok((await V.pdfAttach({ ...good, ...b })).error && !up.length, '22e server refuses: ' + w);
  ok((await V.pdfAttach(good)).ok && /^dlv-approval\/150\/\d+-pc\.pdf$/.test(up[0]) && rpc[0][0] === 'dlv_approval_put' && rpc[0][1].p_group === false, '22e server: attached, the group is off by default');
  cfg = { pdfGroup: true }; await V.pdfAttach(good); ok(rpc[1][1].p_group === true, '22e server: the group only with the Admin switch'); rpcErr = 'This approval already has its PDF'; const n0 = up.length; ok((await V.pdfAttach(good)).error && gone.length === 1 && gone[0] === up[n0], '22e server: refused by the database → only the new copy is removed');
  cfg = { pdfAuto: false }; ok((await V.pdfWaits()).length === 0 && (await V.pdfAttach(good)).error, '22e server: switched off = nothing');
  const m = fs.readFileSync(path.join(root, 'supabase/migrations/20261231170000_approval_pdf_auto.sql'), 'utf8');
  ok(/dlv_approval_put\(bigint, text, text, boolean, text\) from public, anon, authenticated;/.test(m) && /if not public\.is_member\(\)/.test(m) && /alert is null/.test(m) && /already has its PDF/.test(m), '22e: the inner function is for the server only; the checks are the same for a person and the PC');
}

{ // 22f (21 Dec 2026): Sarwa Life's own approval notice
  const { stripTypeScriptTypes: strip } = await import('node:module'), ps = fs.readFileSync(path.join(root, 'supabase/functions/portal/index.ts'), 'utf8').replace(/\r\n/g, '\n');
  const X = load(strip(['CO_AR_SRV', 'DLV_LOGO', 'dlvDmy', 'dlvEsc', 'NOTICE_UNIT', 'noticeUnit', 'noticeDose', 'dlvNoticeHtml'].map((n) => grab(ps, n)).join('\n')), ['CO_AR_SRV', 'DLV_LOGO', 'dlvDmy', 'dlvEsc', 'NOTICE_UNIT', 'noticeUnit', 'noticeDose', 'dlvNoticeHtml']);
  ok(X.noticeDose('1 Caps per day') === '1 كبسولة يومياً' && X.noticeDose('2 Tabs per day') === '2 قرص يومياً' && X.noticeDose('20 IU at bedtime') === '20 IU at bedtime' && X.noticeDose('1 Tabs per week') === '1 Tabs per week' && X.noticeDose(null) === '—', '22f: only a plain daily dose is put in Arabic, any other dose stays as i-CARE wrote it');
  const d = { kind: 'notice', case: 1, no: '900000001', name: '<script>x</script>TEST', card: '•••3456', date: '2026-12-21', pharmacy: 'TEST PHARMACY', slot: null, stage: 'prepare', items: [{ medicine: 'TESTMED 5MG', qty: 3, unit: 'Strip', signa: '1 Caps per day' }], missing: [], contact: 'للاستفسار: واتساب' };
  const h = X.dlvNoticeHtml(d);
  ok(h.includes('900000001') && h.includes('21/12/2026') && h.includes('TESTMED 5MG') && h.includes('<b>3</b> شريط') && h.includes('1 كبسولة يومياً') && h.includes('ثروة لايف للتأمين') && !/ساروا/.test(h) && h.includes('sarwa-life-logo.png'), '22f: number, date, item, dose, quantity, the logo and the company name');
  ok(!/<script/i.test(h) && h.includes('&lt;script&gt;') && !/undefined|null/.test(h), '22f: names are escaped, nothing empty is printed');
  ok(!/EGP|جنيه|تشخيص|Diagnosis/i.test(h) && /مسجّلة على نظام i-CARE/.test(h) && !/نموذج/.test(h), '22f: no amount and no diagnosis; it says where the approval is kept; no sample mark');
  ok(!h.includes('ما طلعتش') && X.dlvNoticeHtml({ ...d, missing: ['MED2'] }).includes('ما طلعتش') && X.dlvNoticeHtml({ ...d, stage: 'way' }).includes('في الطريق') && X.dlvNoticeHtml({ ...d, no: '900000001 900000002' }).includes('900000001<br>900000002'), '22f: missing items, the stage and two numbers are shown right');
  ok(/r\.purpose === 'dlv_pulled'\) media = \{ html: dlvNoticeHtml/.test(ps) && /case 'dlv_notice': \{[^\n]*\n\s*if \(who\.kind !== 'user'\)/.test(ps), '22f: made when the WhatsApp goes out; the button is for the team only');
  const m = fs.readFileSync(path.join(root, 'supabase/migrations/20261231180000_approval_notice.sql'), 'utf8').replace(/\r\n/g, '\n');
  ok(/not r\.dry and r\.alert is null/.test(m) && /icare_pull_notice\(public\.dlv_case, public\.icare_pull, text\) from public, anon, authenticated;/.test(m) && /dlv_notice_doc\(bigint\) from public, anon, authenticated;/.test(m) && /'•••' \|\| right\(c\.member, 4\)/.test(m) && !/\bdelete\b/i.test(m), '22f: never for a dry run or an open question; server only; the card is masked');
  ok(/sandbox: 'allow-same-origin allow-modals'/.test(app) && /notice: ntc\.checked/.test(app), '22f: the notice opens without scripts; an Admin switch turns it off');
}

{ // 22g (22 Dec 2026): the withdrawal starts when the pharmacy is chosen; the test card never reaches a real agent
  const m = fs.readFileSync(path.join(root, 'supabase/migrations/20261231190000_pull_on_choice.sql'), 'utf8').replace(/\r\n/g, '\n');
  const fn = (n) => { const a = m.indexOf('function public.' + n + '('); return a < 0 ? '' : m.slice(a, m.indexOf('end $$;', a)); };
  const by = fn('icare_pull_request_by'), btn = fn('icare_pull_request'), auto = fn('icare_pull_auto'), ch = fn('dlv_case_pull_on_choice'), sw = fn('events_pull_switch'), tc = fn('wa_outbox_test_card');
  ok(by && !/is_member|auth\.uid/.test(by) && /Choose the pharmacy first/.test(by) && /A pull is already open/.test(by) && /icare_pull_request_by\(bigint, text\) from public, anon, authenticated;/.test(m), '22g: the system ask has every check of the button and cannot be called from outside');
  ok(/if not public\.is_member\(\)/.test(btn) && /return icare_pull_request_by\(p_case, me\)/.test(btn), '22g: the button still needs a team member');
  ok(/'queued', 'preparing', 'waiting', 'approved', 'cancel'\)\) then return false/.test(auto) && /icare_pull_left\(c, is_dry\)\) = 0 then return false/.test(auto) && /dlv_notify\('team', c\.id, null, 'pull_not_asked', 'bad'/.test(auto) && /not asked by itself/.test(auto) && /icare_pull_auto\(bigint, text, text\) from public, anon, authenticated;/.test(m), '22g: no second ask; a refusal goes on the case and to the agent');
  ok(/is_dry and exists \(select 1 from icare_pull where case_id = c\.id and dry/.test(auto), '22g: a dry run once per pharmacy, not at every step');
  ok(/new\.pharmacy_id is not null or new\.pref_pharmacy is null or not dlv_pull_alive\(new\)/.test(ch) && /exception when others/.test(ch) && /after update of pref_pharmacy, decision, stage on public\.dlv_case/.test(m), '22g: choosing the pharmacy of an agreed case asks; a failure never blocks the case');
  ok(/if icare_pull_auto\(cid, 'sent to the pharmacy', who\) then pulls := pulls \+ 1; end if;/.test(m) && !/perform icare_pull_request\(cid\)/.test(m) && /Too late for/.test(m), '22g: Send to pharmacy keeps its checks and does not ask twice');
  ok(/it was real already/.test(sw) && /limit 50/.test(sw) && /d\.pharmacy_id is null and d\.pref_pharmacy is not null/.test(sw) && /stage in \('agreed', 'details_confirmed'\)/.test(sw) && /not p\.dry and p\.status in \('queued', 'preparing', 'waiting', 'approved', 'cancel', 'done'\)/.test(sw) && /never blocks saving/.test(sw), '22g: switching to real asks the waiting cases once, at most 50');
  ok(/dlv_test_card\(c\.member\)/.test(tc) && /new\.purpose is distinct from 'dlv_agent'/.test(tc) && /if d is null then return null/.test(tc) && /array\['53911657'\]/.test(m), '22g: an agent message of the test card goes to the test number, else not at all');
  ok(/Dry run is ON for everyone/.test(app) && /Pilot \(first 20\)/.test(app) && /It starts by itself when you choose the pharmacy/.test(app) && /APP_VERSION = '2026-12-2(2[g-z]|[3-9][a-z])'/.test(app), '22g: the case says what the next withdrawal will do');
}

{ // 22h (22 Dec 2026): the team corrects a member's name; it is kept for good
  const C = load(app, ['CHR_SEL', 'chrFilter', 'chrFilterLabel', 'chrNameOk']);
  ok(!C.chrNameOk('.') && !C.chrNameOk('') && !C.chrNameOk(null) && !C.chrNameOk(' - ') && !C.chrNameOk('A.') && C.chrNameOk('Ali Hassan') && C.chrNameOk('محمد') && C.chrNameOk('  Mo '), '22h: "." / "-" / empty is not a name; Latin or Arabic names are');
  ok(C.chrFilter({ name: 'missing', page: 1 }).name === 'missing' && C.chrFilterLabel({ name: 'missing' }) === 'name missing', '22h: the "Name missing" filter goes to the server and into the run label');
  const m = fs.readFileSync(path.join(root, 'supabase/migrations/20261231200000_member_name_fix.sql'), 'utf8').replace(/\r\n/g, '\n');
  const fn = (n) => { const a = m.indexOf('function public.' + n + '('); return a < 0 ? '' : m.slice(a, m.indexOf('$$;', m.indexOf('$$', a) + 2)); };
  const ok_ = fn('member_name_ok'), trg = fn('chronic_member_fix'), ic = fn('member_icare_name'), fx = fn('member_fix_name'), mt = fn('chronic_match'), cd = fn('chronic_member_card');
  ok(/\[A-Za-z\\u0600-\\u06FF\]\{2\}/.test(ok_), '22h: the server uses the same name rule as the app');
  ok(trg.indexOf('member_mobile_fix') > 0 && trg.indexOf('member_name_fix') > trg.indexOf('member_mobile_fix') && /new\.member_name := nf; new\.name_src := 'manual'/.test(trg) && /elsif not public\.member_name_ok\(new\.member_name\) then/.test(trg) && /before insert or update on public\.chronic_member/.test(m), '22h: every rebuild keeps the correction first, the i-CARE name only for a missing file name; the mobile correction still kept');
  ok(/not exists \(select 1 from member_name_fix f where f\.member = c\.member\)/.test(ic) && /not public\.member_name_ok\(c\.member_name\) or c\.name_src = 'icare'/.test(ic) && /never blocks the i-CARE read/.test(ic), '22h: an i-CARE read never overwrites a correction or a real GlobeMed name');
  ok(/if auth\.uid\(\) is null or not public\.is_member\(\)/.test(fx) && /insert into member_fix_log/.test(fx) && /'name'/.test(fx) && /update dlv_case set member_name = now_name/.test(fx) && /stage not in \('closed', 'cancelled', 'delivered', 'rated', 'not_needed'\)/.test(fx) && /member_fix_name\(text, text, text\) from public, anon;/.test(m), '22h: only the team, always logged, the open case follows');
  ok(/field in \('area', 'mobile', 'name'\)/.test(m) && /f->>'name', ''\) <> 'missing' or not public\.member_name_ok/.test(mt) && /'name_fix'/.test(cd) && /'area_fix'/.test(cd) && /'fixes'/.test(cd) && /'cycle', ''\) = '' or/.test(mt), '22h: the list filter and the card are the 21j versions plus the name');
  ok(/chrFixName\(nameBox, m, load\)/.test(app) && /member_fix_name/.test(app) && /⚠ Name missing/.test(app) && /F\('Name', \['name'\], sel\('name'\)\)/.test(app) && /APP_VERSION = '2026-12-2(2[h-z]|[3-9][a-z])'/.test(app), '22h: ✏️ on the name, "Name missing" in the list and the card, the filter');
}

{ // 22i (22 Dec 2026): a member who already has a case this month shows as "Offer on its case", not as a red "Excluded"
  const els = []; const el = (t, a, ...k) => { const o = { t, a: a || {}, k: k.flat().filter((x) => x != null && x !== false), text: () => [o.a.title || '', ...o.k.map((x) => (typeof x === 'object' ? x.text() : String(x)))].join(' ') }; els.push(o); return o; };
  const W = new Function('el', 'DLV_OUT', 'DLV_PERSON', 'DLV_ST', 'return (' + grab(app, 'dlvExistWhy').replace(/^function dlvExistWhy/, 'function') + ')')(el, { has_case: 'Already has a case this month', aml: 'Annual limit (AML) used up' }, {}, { prepared: ['To contact'] });
  const r = { e: { out: ['has_case', 'aml'], person: [], warn: ['Contract ends 05/01/2027, during the cycle'], items: [{ ends_soon: true }] } };
  const t = W(r, { id: 160, stage: 'prepared' }).filter(Boolean).map((x) => x.text()).join(' | ');
  ok(/Case #160 \(To contact\) – the offer goes on this case/.test(t) && !/Already has a case this month/.test(t) && /⚠ Annual limit/.test(t) && /Contract ends/.test(t) && /1 item\(s\): the approval ends/.test(t), '22i: the case, then the other findings as notes – never "Already has a case" as a refusal');
  ok(/xo = lst\('out'\)\.filter\(r => !exM\.has\(r\.member\)\)/.test(app) && /pspxKpi\('Offer on its case'/.test(app) && /\['exist', 'Offer on its case', ex\]/.test(app) && /dlvExistOfferable\(res\.exist\)\.map\(c => \[c\.member, c\]\)/.test(app), '22i: only an existing case that can still get the offer leaves "Excluded"; the send button counts the same cases');
  ok(/APP_VERSION = '2026-12-2(2[i-z]|[3-9][a-z])'/.test(app), '22i: version');
  ok(/if \(!lst\('go'\)\.length && dlvExistOfferable\(res\.exist\)\.length\) tab = 'exist';/.test(app) && /APP_VERSION = '2026-12-2(2[j-z]|[3-9][a-z])'/.test(app), '22j: nobody new → the check opens on "Offer on its case"');
}

{ // 22k (22 Dec 2026): an i-CARE read updates the member's mobile at once (list, card, open cases); a correction that cannot be saved says why in its box
  const mig = fs.readFileSync(path.join(root, 'supabase/migrations/20261231210000_icare_mobile_sync.sql'), 'utf8');
  ok(/create trigger member_icare_mobile after insert or update of d, read_at on public\.member_icare/.test(mig) && /exception when others then[\s\S]*never blocks the i-CARE read/.test(mig), '22k: every i-CARE read runs the mobile sync, and an error never blocks the read');
  ok(/coalesce\(public\.eg_mobile\(f\.mobile\), public\.eg_mobile\(i\.d->'admin'->>'mobile'\), pm, public\.eg_mobile\(k\.mobile\)\)/.test(mig) && /then 'manual' when .* then 'icare'[\s\S]*then 'psp' when .* then 'file'/.test(mig), '22k: the order is the team correction > i-CARE > PSP > file (a correction is never overwritten)');
  ok(/update dlv_case set mobile = now_mob where member = p_member and removed_at is null and mobile is distinct from now_mob\s+and stage not in \('closed', 'cancelled', 'delivered', 'rated', 'not_needed'\)/.test(mig) && /set_config\('dlv\.actor'/.test(mig), '22k: only open cases get the number, logged as the i-CARE read');
  ok(/revoke all on function public\.member_mobile_sync\(text, text\) from public, anon, authenticated/.test(mig) && /22k catch-up/.test(mig) && /d\.mobile is null/.test(mig), '22k: the sync is server-only; the catch-up covers late reads and open cases without a number');
  ok(/function chrFixErr\(\)/.test(app) && /bad\('Write why the number changes \(required/.test(app) && /return bad\('Not a valid Egyptian mobile/.test(app) && !/return toast\('Write why the number changes'\)/.test(app), '22k: the mobile box shows a missing reason or a wrong number in the box, not in a toast');
  ok((app.match(/const \{ err, bad \} = chrFixErr\(\);/g) || []).length === 3 && (app.match(/bad\('Not saved: ' \+ x\.message\)/g) || []).length === 3 && /inp, why, err,/.test(app) && /inp, dl, why, err,/.test(app), '22k: name, area and mobile boxes all show why a save failed');
  ok(/APP_VERSION = '2026-12-2(2[k-z]|[3-9][a-z])'/.test(app), '22k: version');
}

{ // 22l (22 Dec 2026): the portal answered a job before the agent's "queued" event was written (CHR-001479, 2 s) – the answer is kept and applied, never lost
  const F = load(app, ['PRESENCE_SINCE', 'PRES_STATES', 'CR_TAG', 'SMO_DOMAIN', 'isSmoAddr', 'mccStatusOnly', 'reopenKind', 'REOPEN_TEXT', 'lastAgentOut', 'isAutoSubject', 'normMid', 'threadKeys', 'setStatus', 'clearCR', 'agentGroupsOf', 'presenceOk', 'agentAway', 'applyEv', 'BIZ_TZ', 'TZ_OFF', 'tzOff', 'bizParts', 'QA_DEFAULT', 'inWorkHours', 'queueAssignee', 'pickAgent', 'portalApplyStatus', 'portalFollowMerge', 'portalWhy', 'portalFinalConflict']);
  const mkS = () => ({ tickets: new Map(), reqs: new Map(), ignored: new Map(), processed: new Set(), mids: new Set(), avail: {}, presence: {}, team: [], midTicket: new Map(), convTicket: new Map(), outState: new Map(), maxSeq: 0,
    settings: { general: { mailbox: 'chronic@sarwa.life' }, presence: { on: false }, agentGroups: {}, agents: [] } });
  let k = 0; const ev = (type, t, d, ts, by = 'Agent A') => ({ id: 'p' + (++k), ts, by, type, t, d });
  const run = (first) => { const S = mkS();
    F.applyEv(S, ev('ticket.create', null, { no: 'CHR-9', subject: 'Chronic Attach #1', status: 'Open', source: 'portal', requester: { email: '' } }, '2026-12-02T11:00:00.000Z'));
    const q = ev('portal.queued', 'CHR-9', { jobId: 'pd_x', decision: 'Approved', text: 'ok' }, '2026-12-02T11:57:47.744Z');
    const s = ev('portal.status', 'CHR-9', { jobId: 'pd_x', status: 'sent', statusName: 'Approved', statusCode: 5, delivered: { channel: 'whatsapp', to: '2010' } }, '2026-12-02T11:57:45.780Z', 'Portal sync');
    for (const e of first === 'status' ? [s, q] : [q, s]) F.applyEv(S, e);
    const t = S.tickets.get('CHR-9'), m = t.msgs.find(x => x.jobId === 'pd_x'); return { t, m, S }; };
  const a = run('status'), b = run('queued');
  ok(a.m.state === 'sent' && a.t.portalSync.state === 'sent' && a.m.delivered && a.m.delivered.channel === 'whatsapp' && !a.S.portalEarly.size, '22l: the answer first, then "queued" → the reply shows sent (CHR-001479), nothing left waiting');
  ok(b.m.state === 'sent' && b.t.portalSync.state === 'sent', '22l: the usual order still gives sent');
  ok(/APP_VERSION = '2026-12-2(2[l-z]|[3-9][a-z])'/.test(app), '22l: version');
}

{ const { stripTypeScriptTypes } = await import('node:module'); // 22m (22 Dec 2026): the member's page never runs out of days; the dispense day (GlobeMed, else i-CARE) and the day after come first
  const ms = fs.readFileSync(path.join(root, 'supabase/functions/member/index.ts'), 'utf8');
  const M = load(stripTypeScriptTypes(ms).replace(/^export /gm, ''), ['addDays', 'nextSameDay', 'monthEnd', 'closedOf', 'cycleSpan', 'offerDays', 'dayChoices', 'dueDay', 'smartDays']);
  const ALL = { leadDays: 2, closedDays: [0, 1, 2, 3, 4, 5, 6] };
  ok(JSON.stringify(M.closedOf(ALL)) === '[5]' && JSON.stringify(M.closedOf({})) === '[5]' && JSON.stringify(M.closedOf({ closedDays: [5, 6] })) === '[5,6]' && JSON.stringify(M.closedOf({ closedDays: [] })) === '[]', '22m: all seven days closed falls back to Friday; a real list is kept');
  // case 160 as it was: cycle from 6 Dec, GlobeMed dispense 23 Dec, offer at 19:06 on Tue 22 Dec, all days ticked closed
  const sp = M.cycleSpan('2026-12-01', '2026-12-06');
  ok(sp.start === '2026-12-06' && sp.end === '2027-01-05', '22m: the member’s own period');
  const due = M.dueDay(['2026-11-23', '2026-12-23'], sp.start, sp.end);
  const base = M.dayChoices(M.offerDays('2026-12-01', '2026-12-22', ALL, '2026-12-06'), '2026-12-22', 'posted', 19, ALL);
  const D = M.smartDays(base, due, '2026-12-22', 19, ALL, sp.end);
  ok(due === '2026-12-23' && base.length > 0 && D[0] === '2026-12-23' && D[1] === '2026-12-24' && !D.includes('2026-12-25') && !D.includes('2026-12-22'), '22m: case 160 – the dispense day 23 Dec and 24 Dec first, Friday out, today out after 15:00 (was: no days)');
  ok(M.dueDay(['2026-11-23'], sp.start, sp.end) === '2026-12-23' && M.dueDay(['2026-10-31'], '2027-02-01', '2027-02-28') === '2027-02-28' && M.dueDay([], sp.start, sp.end) === '', '22m: a dispense date outside the period moves to the same day of the month (end of a short month); none = not known');
  const E1 = M.smartDays([], '2026-12-25', '2026-12-22', 10, { closedDays: [5] }, sp.end);
  ok(E1[0] === '2026-12-26' && E1[1] === '2026-12-27', '22m: a dispense day on Friday moves to Saturday, then the day after');
  const E2 = M.smartDays([], '', '2027-01-05', 20, { closedDays: [5] }, '2027-01-05');
  ok(E2.length === 3 && E2[0] === '2027-01-06', '22m: never empty – the next three open days when nothing is left');
  const E3 = M.smartDays(['2026-12-28'], '2026-12-22', '2026-12-22', 11, { closedDays: [5] }, sp.end);
  ok(E3[0] === '2026-12-22' && E3[1] === '2026-12-23', '22m: dispense day today before 15:00 → today and tomorrow');
  ok(/due: days\.includes\(due\) \? due : ''/.test(ms) && /const due = await dueOf\(c, span\.start, span\.end\)/.test(ms) && /catch \(_e\) \{ return ''; \}   \/\/ never stops the page/.test(ms), '22m: the server sends the dispense day to the page and never fails on it');
  const mh = fs.readFileSync(path.join(root, 'm.html'), 'utf8');
  ok(/V\.due && V\.days\.includes\(V\.due\) \? V\.due : ''/.test(mh) && /'ميعاد صرفك'/.test(mh), '22m: the page chooses the dispense day and marks it');
  ok(/shut >= 7\) return toast\('“Closed days” are the days with NO delivery/.test(app) && /Closed days – no delivery on:/.test(app), '22m: Admin cannot save all seven days closed');
  ok(/APP_VERSION = '2026-12-2(2[m-z]|[3-9][a-z])'/.test(app), '22m: version');
}

{ // 22n (22 Dec 2026): pull 124 – a step picture could not reach Sarwa Chronic after the agent's ✓, the PC stopped (nothing approved)
  const mig = fs.readFileSync(path.join(root, 'supabase/migrations/20261231220000_pull_net_retry.sql'), 'utf8');
  ok(/r\.status <> 'approved' or cd in \('changed', 'case_closed', 'taken_back', 'net'\)/.test(mig) && /when 'net' then array\[3, 10, 30\]/.test(mig), '22n: "net" (stopped before ✓) is asked again by itself after the agent’s ✓ too – 3, 10, 30 min, then a person');
  ok(!/'unconfirmed'.*array\[/.test(mig) && /when 'pc_lost' then array\[5, 15\]/.test(mig), '22n: after ✓ ("unconfirmed") is still never tried again by itself');
  const pull = fs.readFileSync(path.join(root, 'tools/portal-bridge/icare-pull.mjs'), 'utf8'), br = fs.readFileSync(path.join(root, 'tools/portal-bridge/icare-bridge.mjs'), 'utf8');
  ok(/if \(extra\.rows\) \{ await flush\(\); return send\(x\); \}/.test(pull) && /catch \(e\) \{ late\.push\(x\);/.test(pull) && /return pressed \? result\('done', \{ code: 'unconfirmed'/.test(pull) && /result\('failed', \{ code: \/not reachable\|fetch failed\|timeout\|aborted\/i\.test\(msg\) \? 'net' : 'icare_down'/.test(pull), '22n: only the medicines screen must reach the server; other pictures are kept for later; "net" only before ✓');
  ok(/async function call\(action, body = \{\}, opts = \{\}\)/.test(br) && /const W = Array\.isArray\(opts\.waits\)/.test(br), '22n: the PC can wait longer between tries');
  ok(/net: 'Stopped before ✓ – the PC could not reach Sarwa Chronic; nothing approved in i-CARE, asked again by itself'/.test(app) && /APP_VERSION = '2026-12-2(2[n-z]|[3-9][a-z])'/.test(app), '22n: the case says what happened and that nothing was approved');
}

{ const { stripTypeScriptTypes } = await import('node:module'); // 22o (22 Dec 2026): a full hour never refuses a password; agents' notices wait and join
  const ps = fs.readFileSync(path.join(root, 'supabase/functions/portal/index.ts'), 'utf8'), pv = fs.readFileSync(path.join(root, 'supabase/functions/provider/index.ts'), 'utf8');
  const W = load(stripTypeScriptTypes(['waReserve', 'waLowOk'].map((n) => ps.slice(ps.indexOf('export const ' + n), ps.indexOf('\n', ps.indexOf('export const ' + n)))).join('\n')).replace(/^export /gm, ''), ['waReserve', 'waLowOk']);
  ok(W.waReserve(20) === 5 && W.waReserve(8) === 3 && W.waReserve(60) === 15 && W.waLowOk(14, 20) && !W.waLowOk(15, 20) && !W.waLowOk(31, 20), '22o: 20 an hour → the agents’ notices stop at 15, the last 5 are kept for passwords and members');
  ok(/'purpose\.not\.in\.\(' \+ \[\.\.\.DLV_MEMBER_PURPOSES, \.\.\.WA_LOW_PURPOSES,/.test(ps) && /if \(!\(data \|\| \[\]\)\.length && waLowOk\(sentH \|\| 0, cfg\.perHour\)\)/.test(ps) && /\.in\('purpose', WA_LOW_PURPOSES\)\.lt\('created_at', new Date\(Date\.now\(\) - 2 \* 60000\)/.test(ps), '22o: urgent messages first; agent notices after 2 min and only below the reserve');
  ok(!/fail\('WhatsApp hourly limit reached/.test(pv) && !/fail\('WhatsApp daily limit reached/.test(pv) && /const full = await cnt\(1\) >= wa\.perHour \? 'hour'/.test(pv) && /state: wa\.state, full \}/.test(pv), '22o: a password is queued even when the hour is full (never refused)');
  ok(/r\.full \? 'Queued first in line/.test(app) && /APP_VERSION = '2026-12-2(2[o-z]|[3-9][a-z])'/.test(app), '22o: the screen says the password waits its turn');
  const mig = fs.readFileSync(path.join(root, 'supabase/migrations/20261231230000_wa_agent_digest.sql'), 'utf8');
  ok(/new\.purpose is distinct from 'dlv_agent' or coalesce\(new\.send_now, false\) or new\.media_path is not null/.test(mig) && /interval '15 minutes'/.test(mig) && /new\.status := 'cancelled'; new\.error := 'joined into message #'/.test(mig) && /create trigger wa_outbox_zz_agent_digest before insert/.test(mig) && /exception when others then/.test(mig) && /if new\.ref is not null and exists \(select 1 from wa_outbox w where w\.ref = new\.ref\) then return new; end if;/.test(mig), '22o: an agent notice joins the waiting one (no file, not "send now", 15 min); its ref is kept; never blocks a notice');
  ok(/const joined = G\.filter\(\(x\) => x\.status === 'cancelled' && \/\^joined into message #\//.test(ps), '22o: the daily report does not count joined notices as "not sent"');
}

{ // 22p (23 Dec 2026), case 160: a posted member's pull waits for the GlobeMed dispense day; a pull the agent checks runs 09:00–20:00 only
  const mig = fs.readFileSync(path.join(root, 'supabase/migrations/20261231240000_pull_dispense_day_hours.sql'), 'utf8');
  ok(/when 'posted' then dlv_globemed_day\(c\)/.test(mig) && /when 'partial' then dlv_globemed_day\(c\)/.test(mig) && /when 'dispensed' then c\.cycle_start/.test(mig) && /coalesce\(c\.dispense_date,/.test(mig), '22p: a posted / partial member is planned on the GlobeMed dispense day; a set dispense date still wins');
  ok(/select max\(l\.last_dist\) d from member_meds l/.test(mig) && /l\.med_code in \(select code from codes\)/.test(mig) && /when g\.d between w\.s and w\.e then g\.d/.test(mig), '22p: the newest GlobeMed date of the case’s own medicines, inside the member’s period (else the same day of the month)');
  ok(/if md = 'assisted' and not r\.dry and not icare_pull_open_hours\(now\(\)\) then/.test(mig) && /update icare_pull set due_at = icare_pull_next_open\(now\(\)\) where id = r\.id;/.test(mig) && /between 9 and 19/.test(mig), '22p: a pull the agent must ✓ starts 09:00–20:00 only; at night it waits for 09:00 (automatic and dry runs are not held)');
  ok(/grant execute on function public\.dlv_globemed_day\(public\.dlv_case\) to authenticated, service_role/.test(mig), '22p: the case triggers can use it for every team member');
}

{ const { stripTypeScriptTypes } = await import('node:module'); // 22q (23 Dec 2026): the battery ran out at 02:59, WhatsApp logged out on waking and the link was deleted
  const K = await import(new URL('../tools/portal-bridge/wa-keep.mjs', import.meta.url));
  ok(K.parsePower('AC=1;PCT=70\r\n').ac === true && K.parsePower('AC=0;PCT=45').pct === 45 && K.parsePower('AC=1;PCT=25500').pct === null && K.parsePower('junk') === null, '22q: the PC’s charger and battery are read (no battery → no %)');
  ok(K.powerLow({ ac: false, pct: 10 }) && !K.powerLow({ ac: false, pct: 11 }) && !K.powerLow({ ac: true, pct: 3 }) && !K.powerLow(null) && K.powerBack({ ac: true, pct: 5 }) && K.powerBack({ ac: false, pct: 20 }) && !K.powerBack({ ac: false, pct: 15 }), '22q: at 10 % on battery the link closes safely; it starts again on the charger or at 20 %');
  const t0 = Date.parse('2026-12-23T08:00:00Z');
  ok(!K.keepDue({}, t0, t0 + 4 * 60000) && K.keepDue({}, t0, t0 + 5 * 60000) && !K.keepDue({ at: new Date(t0 + 6 * 60000).toISOString() }, t0, t0 + 3 * 3600000) && K.keepDue({ at: new Date(t0 + 6 * 60000).toISOString() }, t0, t0 + 7 * 3600000) && K.keepDue({ at: new Date(t0 - 60000).toISOString() }, t0, t0 + 5 * 60000) && !K.keepDue({}, 0, t0), '22q: a copy of a working link is kept 5 min after ready, then every 6 h (and again after a new link)');
  ok(K.keepRestoreDue({ at: 'A' }, 'LOGOUT', 6000) && !K.keepRestoreDue({ at: 'A', tried: 'A' }, 'LOGOUT', 6000) && !K.keepRestoreDue({ at: 'A' }, 'LOGOUT', 10 * 60000) && !K.keepRestoreDue({}, 'LOGOUT', 6000) && !K.keepRestoreDue({ at: 'A' }, 'CONFLICT', 6000), '22q: a LOGOUT right after a start brings the kept copy back once; a logout while running or a second one asks for the QR');
  ok(K.pairNumber('201008033327') === '201008033327' && K.pairNumber('01008033327') === '' && K.pairActive({ phone: '201008033327', until: Date.now() + 1000 }) && !K.pairActive({ phone: '201008033327', until: Date.now() - 1 }), '22q: code mode only for an Egyptian mobile and only for 10 minutes');
  const os = await import('node:os'); const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-keep-')); const ses = path.join(tmp, 'session-team'), kept = path.join(tmp, 'kept-team');
  fs.mkdirSync(path.join(ses, 'Default', 'IndexedDB'), { recursive: true }); fs.mkdirSync(path.join(ses, 'Default', 'Cache'), { recursive: true });
  fs.writeFileSync(path.join(ses, 'Default', 'IndexedDB', 'keys.ldb'), 'k1'); fs.writeFileSync(path.join(ses, 'Default', 'Cache', 'big'), 'x'); fs.writeFileSync(path.join(ses, 'SingletonLock'), 'l');
  const o = K.keepCopy(ses, kept);
  ok(o.files === 1 && fs.existsSync(path.join(kept, 'Default', 'IndexedDB', 'keys.ldb')) && !fs.existsSync(path.join(kept, 'Default', 'Cache')) && !fs.existsSync(path.join(kept, 'SingletonLock')) && !fs.existsSync(kept + '.new'), '22q: the kept copy holds the link without Chrome’s caches and locks');
  fs.rmSync(ses, { recursive: true, force: true }); fs.mkdirSync(ses); fs.writeFileSync(path.join(ses, 'fresh'), 'qr');   // what the library leaves after a LOGOUT
  K.restoreCopy(kept, ses);
  ok(fs.readFileSync(path.join(ses, 'Default', 'IndexedDB', 'keys.ldb'), 'utf8') === 'k1' && !fs.existsSync(path.join(ses, 'fresh')) && K.restoreCopy(path.join(tmp, 'none'), ses) === null, '22q: the kept copy comes back in place of the deleted link');
  let thrown = false; fs.mkdirSync(path.join(tmp, 'empty')); try { K.keepCopy(path.join(tmp, 'empty'), kept); } catch { thrown = true; }
  ok(thrown && fs.existsSync(path.join(kept, 'Default', 'IndexedDB', 'keys.ldb')), '22q: an empty copy never replaces a good one');
  fs.rmSync(tmp, { recursive: true, force: true });
  const wb = fs.readFileSync(path.join(root, 'tools/portal-bridge/wa-bridge.mjs'), 'utf8').replace(/\r\n/g, '\n');
  ok(/if \(keep\.restore\) \{/.test(wb) && /const k = readJson\(KEEP_FILE\), again = keepRestoreDue\(k, reason, Date\.now\(\) - S\.startedAt\);/.test(wb) && /if \(again\) writeJson\(KEEP_FILE, \{ \.\.\.k, restore: true \}\);/.test(wb) && /keepDue\(readJson\(KEEP_FILE\), S\.readyAt\)/.test(wb), '22q: the sender keeps the copy and tries it once after a LOGOUT at the start');
  ok(/if \(powerLow\(S\.power\)\) return lowPowerHold\(true\);/.test(wb) && /if \(powerLow\(S\.power\)\) await lowPowerHold\(false\);/.test(wb) && /power: S\.power/.test(wb), '22q: the sender reports the power every minute and closes safely on a low battery');
  ok(/pairWithPhoneNumber: \{ phoneNumber: PAIRING/.test(wb) && /client\.on\('code'/.test(wb) && /if \(r\.pair\) askedCode\(r\.pair\);/.test(wb) && /S\.state === 'ready' \|\| restarting\) return;/.test(wb), '22q: a link code is asked only while there is no link');
  const ps = fs.readFileSync(path.join(root, 'supabase/functions/portal/index.ts'), 'utf8');
  const take = (n) => { const i = ps.indexOf('export ' + (/^waPower$|^waPowerAlertDue$/.test(n) ? 'function ' : 'const ') + n); const j = ps.indexOf('\nexport ', i + 10) > 0 && ps.indexOf('\nexport ', i + 10) < ps.indexOf('\nfunction waDownWhy', i) ? ps.indexOf('\nexport ', i + 10) : ps.indexOf('\nfunction waDownWhy', i); return ps.slice(i, j); };
  const P = load(stripTypeScriptTypes(['waPower', 'waPowerNow', 'waPowerAlertDue', 'waPairPhone'].map(take).join('\n')).replace(/^export /gm, ''), ['waPower', 'waPowerNow', 'waPowerAlertDue', 'waPairPhone'], 'const WA_SILENT_MS = 3 * 60000;\n');
  ok(P.waPower({ ac: false, pct: 44.6 }, 'T').pct === 45 && P.waPower({ ac: true, pct: null }, 'T').pct === null && P.waPower(null, 'T') === null && P.waPower({ pct: 300 }, 'T').ac === true, '22q: the server keeps the power the PC reports');
  const now = Date.now(), fresh = { power: { ac: false, pct: 40, at: new Date(now - 60000).toISOString() } };
  ok(P.waPowerNow(fresh, now).pct === 40 && P.waPowerNow({ power: { ...fresh.power, at: new Date(now - 10 * 60000).toISOString() } }, now) === null, '22q: only a fresh report counts as "on battery now"');
  ok(P.waPowerAlertDue({ ac: false, pct: 60 }, {}) === 'battery' && P.waPowerAlertDue({ ac: false, pct: 60 }, { level: 'battery' }) === '' && P.waPowerAlertDue({ ac: false, pct: 25 }, { level: 'battery' }) === 'low' && P.waPowerAlertDue({ ac: false, pct: 9 }, { level: 'low' }) === '' && P.waPowerAlertDue({ ac: true, pct: 9 }, {}) === '', '22q: one email when unplugged, one more at 25 %, none on the charger');
  ok(P.waPairPhone('01008033327') === '201008033327' && P.waPairPhone('+20 100 803 3327') === '201008033327' && P.waPairPhone('0221234567') === '', '22q: the link code is asked for an Egyptian mobile only');
  ok(/case 'wa_pair': \{/.test(ps) && /if \(!isAdmin\(who\) \|\| who\.kind !== 'user'\) return \{ error: 'Admin only', status: 403 \};\n      const phone = waPairPhone/.test(ps.replace(/\r\n/g, '\n')) && /action: 'wa_pair', ok: true, actor, detail: \{ number: '…' \+ phone\.slice\(-3\) \}/.test(ps), '22q: only an admin asks for a link code; it is logged without the full number');
  ok(/const showCode = isAdmin\(who\) && link\.state === 'qr'/.test(ps) && /return \{ ok: true, on: cfg\.on === true, \.\.\.\(pair \? \{ pair \} : \{\}\) \};/.test(ps) && /action: 'pc_power', ok: power!\.ac/.test(ps), '22q: the code is shown to admins only, the request reaches the PC once, unplugging is logged');
  ok(/4d\) \(22q\) the Chronic PC on battery/.test(ps) && /if \(pw && pw\.ac && sent\.level\) await setState\('pc_power_alert', \{\}\);/.test(ps) && /Chronic PC power: /.test(ps), '22q: the battery email and the daily report line');
  const V = new Function(['WA_SILENT_MS', 'waLinkView', 'waDownSince', 'waDownWhy'].map((n) => stripTypeScriptTypes(grab(ps, n))).join('\n') + '\nreturn { waDownWhy };')();
  ok(/it was on battery \(12 %\), it probably went to sleep/.test(V.waDownWhy({ state: 'offline' }, { power: { ac: false, pct: 12 } })) && V.waDownWhy({ state: 'offline' }, { power: { ac: true } }) === 'the Chronic PC is not reporting – off, asleep or no network', '22q: an offline PC that was on battery is said plainly');
  const A = load(app, ['pcPowerNote']);
  ok(/^🔋 The Chronic PC is running on battery \(45 %\) – plug the charger in/.test(A.pcPowerNote({ link: { power: { ac: false, pct: 45 } } })) && A.pcPowerNote({ link: { power: { ac: true, pct: 45 } } }) === '' && A.pcPowerNote({ link: {} }) === '' && A.pcPowerNote(null) === '', '22q: everyone sees the battery warning');
  ok(/action: 'wa_pair', phone: \(DB\.settings\.messaging \|\| \{\}\)\.sender/.test(app) && /Link with phone number instead/.test(app) && /APP_VERSION = '2026-12-2(2[q-z]|[3-9][a-z])'/.test(app), '22q: the banner and Admin › WhatsApp & SMS (battery, link code)');
}

{ // 22r (23 Dec 2026): the member's link shows a Sarwa Life address, not the developer's
  const ps = fs.readFileSync(path.join(root, 'supabase/functions/portal/index.ts'), 'utf8');
  ok(/const DLV_PAGE = 'https:\/\/sarwalifechronic-coder\.github\.io\/m\.html';/.test(ps) && /const DLV_LOGO = 'https:\/\/sarwalifechronic-coder\.github\.io\/brand\/sarwa-life-logo\.png';/.test(ps) && !/mohamedmedhat18\.github\.io\/sarwa-chronic\/m\.html/.test(ps), '22r: new offers carry the Sarwa Life address');
  const m = fs.readFileSync(path.join(root, 'm.html'), 'utf8');
  ok(/const SUPA = \{ url: 'https:\/\/dqjkmhorcusaynbmjcxx\.supabase\.co'/.test(m) && /src="brand\/sarwa-life-logo\.png"/.test(m) && /href="icon-192\.png"/.test(m), '22r: the page needs only its server and the two pictures the copy brings');
}

{ // 22s (23 Dec 2026): CHR-003560 – decided "Approved", then portal request 39491 joined; a MESSAGE + Answered left it Pending there
  const A = load(app, ['PORTAL_FINAL', 'PORTAL_DEC', 'isPortal', 'portalBusy', 'LETTER_RX', 'isDecisionLetter', 'portalMsgNeed', 'pcPowerNote', 'pcPowerChipView']);
  const T = (o) => ({ no: 'CHR-000001', status: 'Open', decision: 'Approved', portal: { requestId: '1', statusCode: 3, statusName: 'Pending' }, ...o });
  ok(A.portalMsgNeed(T({}), 'نحيط سيادتكم علماً بأن العلاج الشهري مسجل بالفعل') === 'decided', '22s: a message on a ticket that already holds its decision is asked before it goes (the CHR-003560 case)');
  ok(A.portalMsgNeed(T({ decision: '' }), 'please send the lab result') === '' && A.portalMsgNeed(T({ decision: 'Missing documents' }), 'x') === '', '22s: a question to the member (no final decision) still goes as a message, nothing asked');
  ok(A.portalMsgNeed(T({ portal: { requestId: '1', statusCode: 4 } }), 'x') === '' && A.portalMsgNeed(T({ mcc: { id: 1 } }), 'x') === '' && A.portalMsgNeed(T({ portalSync: { state: 'queued' } }), 'x') === '' && A.portalMsgNeed({ decision: 'Approved' }, 'x') === '', '22s: not asked when the request is already closed, a call-center case, a decision on its way, or no portal request');
  ok(A.portalMsgNeed(T({ decision: '' }), 'after the medical review the decision is as follows: approved') === 'letter', '22s: the decision letter is still caught as before');
  ok(/chPortal && after && isDone\(after\.status\) && isPortal\(t\) && !t\.mcc && !PORTAL_FINAL\.includes\(\+t\.portal\.statusCode \|\| 0\) && !portalLetterAsk\(t, mPlain/.test(app) && /would stay open on the portal – close it with the Decision buttons/.test(app), '22s: email + portal reply with “Answered” never leaves the request open on the portal (as the portal-only reply)');
  ok(/setTimeout\(\(\) => \{ const u = DB\.tickets\.get\(t\.no\); if \(u && portalUnposted\(u\) && confirm\(/.test(app), '22s: setting a decided portal ticket Answered from the status chip offers to post the decision at once');
  const S = { link: { power: { ac: false, pct: 46 } } };
  ok(A.pcPowerChipView(S, false) === null && A.pcPowerChipView({ link: { power: { ac: true, pct: 46 } } }, true) === null && A.pcPowerChipView(null, true) === null, '22s: only admins see the battery, and only while on battery');
  const v = A.pcPowerChipView(S, true), lo = A.pcPowerChipView({ link: { power: { ac: false, pct: 25 } } }, true);
  ok(v.text === '🔋 PC 46 %' && !v.low && /only admins see this/.test(v.title) && lo.low, '22s: a small chip (red at 25 % or less) with the full text on hover');
  ok(!/pcPower \? el\('b'/.test(app) && /c = el\('a', \{ id: 'pcPowerChip', href: '#\/admin\/messaging' \}\); at\.before\(c\);/.test(app) && /APP_VERSION = '2026-12-2(2[s-z]|[3-9][a-z])'/.test(app), '22s: the battery left the banner for everyone; the chip sits beside the sync status and opens Admin › WhatsApp & SMS');
}

{ // 22t (23 Dec 2026): the medicines' state LIVE from i-CARE (53911657: approvals deleted in i-CARE, the card still said "dispensed")
  const { stripTypeScriptTypes } = await import('node:module');
  const js = stripTypeScriptTypes(srv.replace('constructor(public status: number, msg: string) { super(msg); }', 'constructor(status, msg) { super(msg); }')).replace(/^export /gm, '');
  const L = load(js, ['LIVE_DAYS', 'liveAddDays', 'icareLiveDiff']);
  const today = '2026-12-23', gm = [{ code: 'LIMIT92', status: 'Totally dispensed', last: '2026-12-01' }, { code: 'OMEGA89', status: 'Totally dispensed', last: '2026-12-01' }, { code: 'DAVAL3', status: 'Ready to be dispensed', last: '2026-09-01' }];
  const before = [{ code: 'LIMIT92', date: '2026-12-22', prov: 'sss pharmacy', why: 'read' }, { code: 'LIMIT13', date: '2026-11-05', why: 'read' }];
  const nowM = [{ code: 'LIMIT13', date: '2026-11-05' }];
  const r = L.icareLiveDiff(gm, before, nowM, [], today);
  ok(r.up.length === 2 && r.up[0].med_code === 'LIMIT92' && r.up[0].live === 'cancelled' && r.up[0].icare_date === '2026-12-22' && r.up[0].prov !== 'not in i-CARE' && !r.drop.length, '22t: an approval seen before and gone from i-CARE → "cancelled" (the line is ready again) – the 53911657 case');
  const om = r.up.find((x) => x.med_code === 'OMEGA89');
  ok(om && om.live === 'cancelled' && om.icare_date === '2026-12-01' && om.prov === 'not in i-CARE' && om.why === 'snapshot', '22v: GlobeMed "dispensed 01/12" with NO approval of it in the Snapshot → ready again (the user chose the Snapshot rule) – the 53911657 case');
  ok(!L.icareLiveDiff(gm, [], [{ code: 'OMEGA89', date: '2026-11-30' }, { code: 'LIMIT92', date: '2026-12-15' }], [], today).up.some((x) => x.why === 'snapshot'), '22v: an approval around the dispense date, or a newer one, keeps GlobeMed\'s "dispensed"');
  ok(!L.icareLiveDiff([{ code: 'P1', status: 'Partially dispensed', last: '2026-10-01' }, { code: 'F1', status: 'Totally dispensed', last: '2026-12-30' }], [], [], [], today).up.length, '22v: older than 45 days, or a future date → no change');
  ok(L.icareLiveDiff(gm, [], null, [], today).up.length === 0, '22v: no Snapshot read (an error) = nothing changes');
  ok(L.icareLiveDiff(gm, before, null, [], today).up.length === 0, '22t: no Snapshot read (an error) = no evidence = nothing changes');
  ok(L.icareLiveDiff(gm, [{ code: 'LIMIT92', date: '2026-12-22', why: 'pull' }], [], [], today).up.find((x) => x.med_code === 'LIMIT92').why === 'pull', '22t: an approval our own pull made counts as seen (it went → cancelled)');
  ok(L.icareLiveDiff(gm, [{ code: 'LIMIT92', date: '2026-10-20' }], [], [], today).up.filter((x) => x.why !== 'snapshot').length === 0, '22t: an approval older than 45 days is not taken as cancelled (the Snapshot reads 70 days)');
  ok(L.icareLiveDiff([{ code: 'X1', status: 'Totally dispensed', last: '2026-12-18' }], [{ code: 'X1', date: '2026-11-22' }], [{ code: 'X1', date: '2026-12-17' }], [], today).up.length === 0, '22t: GlobeMed has a newer dispense than the approval that went → GlobeMed wins');
  ok(L.icareLiveDiff(gm, [{ code: 'LIMIT92', date: '2026-12-22' }], [{ code: 'LIMIT92', date: '2026-12-21' }], [], today).up.filter((x) => x.med_code === 'LIMIT92').length === 0, '22t: the same approval still there (date ±3 days) → nothing');
  const keep = L.icareLiveDiff(gm, [], [], [{ med_code: 'LIMIT92', live: 'cancelled', icare_date: '2026-12-22' }], today);
  ok(!keep.up.some((x) => x.med_code === 'LIMIT92') && !keep.drop.length, '22t: a cancelled line stays cancelled on the next reads (not written again)');
  const back = L.icareLiveDiff(gm, [], [{ code: 'LIMIT92', date: '2026-12-22' }], [{ med_code: 'LIMIT92', live: 'cancelled', icare_date: '2026-12-22' }], today);
  ok(back.drop.includes('LIMIT92'), '22t: the approval is back in i-CARE → the live line is dropped (GlobeMed again)');
  const nw = L.icareLiveDiff(gm, [], [{ code: 'DAVAL3', date: '2026-12-20', prov: 'sss pharmacy' }], [], today);
  ok(nw.up.filter((x) => x.med_code === 'DAVAL3').length === 1 && nw.up.find((x) => x.med_code === 'DAVAL3').live === 'approved', '22t: a new approval in i-CARE on a "ready" line → "approved" (dispensed)');
  ok(L.icareLiveDiff(gm, [], [], [{ med_code: 'GONE1', live: 'approved', icare_date: '2026-12-20' }], today).drop.includes('GONE1'), '22t: a live line whose medicine is no longer in the GlobeMed file is dropped');
  const A2 = load(app, ['chrMeds', 'chrLiveNote', 'chrLiveUnseen', 'CHR_LIVE_STALE_MS', 'chrLiveStale'], 'const dmy = (d) => String(d).split("-").reverse().join("/");');
  const Lm = A2.chrMeds({ meds: [{ m: 'LIMITLESS', s: 'Ready to be dispensed', g: 'Totally dispensed', c: 'LIMIT92', d: '2026-12-01', lv: 'cancelled', ld: '2026-12-22' }, { m: 'OMEGAL', s: 'Totally dispensed', c: 'OMEGA89', d: '2026-12-01' }] });
  ok(A2.chrLiveNote({ live: 'cancelled', live_date: '2026-12-01', live_prov: 'not in i-CARE' }) === '↺ GlobeMed says dispensed 01/12/2026 – no approval in i-CARE, ready again' && /APP_VERSION = '2026-12-2(2[v-z]|[3-9][a-z])'/.test(app), '22v: the card says why the line is ready again');
  ok(Lm[0].state === 'available' && A2.chrLiveNote(Lm[0]) === '↺ approval of 22/12/2026 cancelled in i-CARE', '22t: the card shows the line ready again, with why');
  ok(A2.chrLiveUnseen(Lm[1], [{ code: 'LIMIT13', date: '2026-11-05' }], '2026-12-23T11:20:30Z') && !A2.chrLiveUnseen(Lm[1], [{ code: 'OMEGA89', date: '2026-12-01' }], '2026-12-23T11:20:30Z') && !A2.chrLiveUnseen(Lm[0], [], '2026-12-23T11:20:30Z'), '22t: "not on the Snapshot" hint only for a GlobeMed-dispensed line i-CARE does not show');
  ok(A2.chrLiveStale('2026-12-23T04:00:00Z', Date.parse('2026-12-23T11:00:00Z')) && !A2.chrLiveStale('2026-12-23T08:00:00Z', Date.parse('2026-12-23T11:00:00Z')) && A2.chrLiveStale(null), '22t: the card reads again by itself when the read is older than 6 h');
  const mig = fs.readFileSync(path.join(root, 'supabase/migrations/20261231250000_icare_live.sql'), 'utf8');
  ok(/create table if not exists public\.member_med_live/.test(mig) && /revoke all on public\.member_med_live from public, anon, authenticated;\ngrant select on public\.member_med_live to authenticated;/.test(mig), '22t: the live lines are their own table, read-only for the team (GlobeMed data is never changed)');
  ok(/'live', public\.member_live_apply_all\(\)/.test(mig) && /function public\.member_live_apply\(p_member text\)/.test(mig), '22t: the counts use the live state, also right after the nightly GlobeMed rebuild');
  ok((mig.match(/public\.med_status_live\(l\.status, l\.last_dist, v\.live, v\.icare_date\)/g) || []).length === 3, '22t: the list, the card and the counts use the same rule');
  ok(/'i-CARE live – open delivery case', 3/.test(mig) && /'i-CARE live – dispense day', 2/.test(mig) && /interval '20 hours'/.test(mig), '22t: live reads – open cases every N hours, members before their dispense day');
  ok(/function public\.member_icare_ask\(p_member text\)/.test(mig) && /if not public\.is_member\(\) then raise exception/.test(mig) && /grant execute on function public\.member_icare_ask\(text\) to authenticated/.test(mig), '22t: "Read i-CARE now" for the whole team (logged by name)');
  ok(/const prevMeds = await icarePrevMeds\(member\);   \/\/ \(22t\) the read before/.test(srv) && (srv.match(/await icareLive\(member, prevMeds, icareMeds\(b\.meds\)\)/g) || []).length === 2, '22t: both member reads compare with the read before');
  ok(/kind: 'icare_cancelled', level: 'warn'/.test(srv) && /once_key: 'icx:' \+ c\.id/.test(srv), '22t: a cancelled approval on an open case tells its agent once');
  ok(/if \(body\.action === 'live_config'\)/.test(srv) && /if \(!isAdmin\(who\)\) throw new Error\('Only an admin can change the live i-CARE reads'\)/.test(srv) && /action: 'icare_live_config', ok: true, actor: by/.test(srv) && /i-CARE live state: <b>/.test(srv), '22t: the setting has an Admin screen, an audit log and a line in the daily report');
  ok(/'i-CARE live'/.test(app) && /SB\.rpc\('member_icare_ask'/.test(app) && /liveBox\(r\.live \|\| \{\}\)/.test(app) && /APP_VERSION = '2026-12-2(2[t-z]|[3-9][a-z])'/.test(app), '22t: the card has the live column and 🔄 Read i-CARE now; Admin › i-CARE reader has the live box');
}

{ // 22u (23 Dec 2026): Power BI Desktop's refresh took all the memory of the Chronic PC – the four bridges froze for an hour, the banner said "went to sleep"
  const SRVP = fs.readFileSync(path.join(root, 'supabase/functions/portal/index.ts'), 'utf8');
  const { stripTypeScriptTypes } = await import('node:module');
  const PS2 = SRVP.replace(/\r\n/g, '\n'), app2 = app.replace(/\r\n/g, '\n');
  const H = new Function(['pchClean', 'pchHog', 'pchLowNote', 'WA_SILENT_MS', 'waLinkView', 'waDownSince', 'waDownWhy'].map((n) => stripTypeScriptTypes(grab(SRVP, n)).replace(/^export /gm, '')).join('\n') + '\nreturn { pchClean, pchHog, pchLowNote, waDownWhy };')();
  const now = Date.parse('2026-12-23T13:00:00Z'), at = (m) => new Date(now - m * 60000).toISOString();
  const low = { at: at(1), low: true, lowAt: at(1), commitFreeMb: 1400, top: [{ name: 'Power BI Desktop', mb: 7200 }, { name: 'Google Chrome', mb: 6300 }] };
  ok(H.pchHog(low) === 'Power BI Desktop is using 7 GB' && H.pchHog({ top: [{ name: 'Sarwa Chronic bridges', mb: 2000 }, { name: 'Excel', mb: 500 }] }) === '', '22u: the program holding the memory is named (our own bridges never, nothing under 1 GB)');
  ok(H.pchLowNote(low, now) === 'the Chronic PC is out of memory – Power BI Desktop is using 7 GB – close it (the bridges stop while memory is full)', '22u: the real cause in words');
  ok(H.pchLowNote({ ...low, low: false }, now) === '' && H.pchLowNote({ ...low, at: at(20), lowAt: at(20), lowTop: low.top }, now) !== '' && H.pchLowNote({ ...low, at: at(45), lowAt: at(45) }, now) === '' && H.pchLowNote(null, now) === '', '22u: memory OK = no note; a PC silent right after being low keeps the note 30 min, then it ends');
  ok(/out of memory – Power BI Desktop/.test(H.waDownWhy({ state: 'offline' }, { power: { ac: false, pct: 76 } }, { ...low, at: new Date().toISOString(), lowAt: new Date().toISOString() })) && /probably went to sleep/.test(H.waDownWhy({ state: 'offline' }, { power: { ac: false, pct: 76 } }, {})), '22u: the WhatsApp banner names memory instead of "went to sleep" (battery wording when memory was fine)');
  const c = H.pchClean({ pc: 'MUHAMMED-MEDHAT<script>', ramFreeMb: '899', commitFreeMb: -5, low: 'yes', top: [{ name: 'Power BI Desktop', mb: 7200 }, 1, 2, 3, 4], bridges: [{ name: 'WhatsApp', frozenMin: 64, restarted: 1 }], restarted: ['WhatsApp'] }, 'T');
  ok(c.pc === 'MUHAMMED-MEDHATscript' && c.ramFreeMb === 899 && c.commitFreeMb === null && c.low === false && c.top.length === 1 && c.bridges[0].restarted === true && c.restarted[0] === 'WhatsApp', '22u: the PC report is cleaned (numbers, names, at most 4 programs; no window titles or files)');
  ok(/case 'pc_health': \{   \/\/ \(22u\)/.test(PS2) && PS2.indexOf("case 'pc_health': {") > PS2.indexOf("if (!isTok) return { error: 'Bridge token required', status: 403 };") && /action: 'pc_bridge_restart'/.test(PS2) && /action: 'pc_memory', ok: !h\.low/.test(PS2), '22u: pc_health only with the PC token; restarts and memory changes are logged');
  ok(/case 'pc_health_config': \{/.test(PS2) && /if \(!isAdmin\(who\)\) return \{ error: 'Only an admin changes the Chronic PC check', status: 403 \};/.test(PS2) && /action: 'pc_health_config', ok: true, actor, detail: \{ changed \}/.test(PS2), '22u: the settings are admin-only and audited');
  ok(/4e\) \(22u\) the Chronic PC out of memory/.test(PS2) && /sent\.since !== h\.lowSince/.test(PS2) && /Chronic PC health: watchdog/.test(PS2) && /why = waDownWhy\(wv, wlink, await getState\('pc_health'\)\)/.test(PS2), '22u: one email per episode, the daily report line, the WhatsApp email names it too');
  const A = new Function('fmtDate', ['pcPowerNote', 'pcPowerChipView', 'gbOf', 'pcMemLine'].map((n) => grab(app, n)).join('\n') + '\nreturn { pcPowerNote, pcPowerChipView, gbOf, pcMemLine };')(() => 'D');
  const v = A.pcPowerChipView({ link: { power: { ac: false, pct: 40 }, mem: { note: 'the Chronic PC is out of memory' } } }, true);
  ok(v.text === '🧠 PC memory full' && v.low === true && A.pcPowerChipView({ link: { mem: { note: 'x' } } }, false) === null && A.pcPowerChipView({ link: { power: { ac: false, pct: 40 }, mem: { note: '' } } }, true).text === '🔋 PC 40 %', '22u: the admins\' chip shows memory first (red), battery otherwise; nobody else sees it');
  ok(/^🧠 Chronic PC memory OK – 12\.5 GB free · biggest: Google Chrome 5\.7 GB/.test(A.pcMemLine({ at: '2026-12-23T14:00:00Z', commitFreeMb: 12836, top: [{ name: 'Google Chrome', mb: 5873 }, { name: 'tiny', mb: 10 }] })) && /has not reported yet/.test(A.pcMemLine(null)), '22u: Admin › WhatsApp & SMS memory line');
  ok(/if \(m\.stale && PC_MEM_NOTE\) return 'the mail PC \(' \+ pc/.test(app2) && /PC_MEM_NOTE = \(ws\.link && ws\.link\.mem && ws\.link\.mem\.note\) \|\| '';/.test(app2) && /powerRow, memRow,/.test(app2) && /action: 'pc_health_config', watchdog: on\.checked/.test(app2) && /APP_VERSION = '2026-12-2(2[u-z]|[3-9][a-z])'/.test(app2), '22u: the mail-PC banner says memory too; the Admin box saves the settings; version');
  const pc = fs.readFileSync('tools/portal-bridge/Pc-Health.ps1', 'utf8'), inst = fs.readFileSync('tools/portal-bridge/Install-PcHealthTask.ps1', 'utf8');
  ok(/if \(\$low\) \{ Write-Log "\$kind frozen for \$frozenMin min – NOT ended: memory is low/.test(pc) && /elseif \(\$st\.cfg\.watchdog\)/.test(pc) && /taskkill\.exe \/T \/F \/PID \$p\.ProcessId/.test(pc) && /PriorityClass = 'AboveNormal'/.test(pc) && /if \(\$DryRun\) \{ \$body \| ConvertTo-Json -Depth 4; exit 0 \}/.test(pc), '22u: the PC check ends a frozen bridge only while memory is fine and the watchdog is on, raises priority, dry run sends nothing');
  ok(!/MainWindowTitle|CommandLine \}/.test(pc.replace(/-match \[regex\]::Escape/g, '')) && /RepetitionInterval \(New-TimeSpan -Minutes 10\)/.test(inst) && /-Loop" -WorkingDirectory/.test(inst) && !/conhost/.test(inst.replace(/^#.*$/gm, '')) && /-AllowStartIfOnBatteries -DontStopIfGoingOnBatteries/.test(inst) && /TaskName 'ChronicPcHealth'/.test(inst), '22u: no window titles reported; task every 2 min, on battery too');
  ok(/\$low = \(\$commitFree -lt \$st\.cfg\.minFreeGb \* 1024\) -or \(\$ramRuns -ge 3\)/.test(pc), '22u: one low-RAM reading (waking from sleep) is not "out of memory" – the commit runs out, or 3 checks in a row');
}
{ // 22w (24 Dec 2026): "mail PC lost the Chronic mailbox" is the admins' business – only the mailbox admin can fix it
  const a = app.replace(/\r\n/g, '\n');
  ok(/const mbxLost = mailAccessLost\(\), noMbx = mbxLost && !!\(ME && ME\.role === 'admin'\);/.test(a) && /stuck\.length && !mbxLost \? el\('span'/.test(a) && /if \(!noMbx && !\(stuck\.length && !mbxLost\) && !failed\.length/.test(a) && /APP_VERSION = '2026-12-2(2[w-z]|[3-9][a-z])'/.test(a), '22w: the mailbox-lost banner shows to admins only; the team sees no "replies waiting" line for it either');
}
{ // 22x (24 Dec 2026): a member's WhatsApp to the team number → a ticket; the Agreed tab; the delivered case's flags
  const { stripTypeScriptTypes } = await import('node:module');
  const S = srv.replace(/\r\n/g, '\n'), a = app.replace(/\r\n/g, '\n');
  const X = new Function(['WI_DEF', 'wiCfgOf', 'WI_PROBLEM', 'wiProblem', 'WI_KIND', 'wiKindOf', 'wiReplyOk', 'wiSubject', 'wiMask'].map((n) => stripTypeScriptTypes(grab(S, n))).join('\n') + '\nreturn { WI_DEF, wiCfgOf, wiProblem, wiKindOf, wiReplyOk, wiSubject, wiMask };')();
  const d = X.wiCfgOf({});
  ok(d.on === true && d.replyAll === false && d.testCards.join() === '53911657' && d.reuseDays === 14 && X.wiCfgOf({ on: false, testCards: '1234, x, 53911657;53911657', reuseDays: 99 }).testCards.join() === '1234,53911657' && X.wiCfgOf({ reuseDays: 99 }).reuseDays === 60 && X.wiCfgOf({ on: false }).on === false,
    '22x: the member-message setting – on by default, replies to the test card only, 14 days; cleaned (cards, 1–60 days)');
  ok(['الدوا ناقص علبة', 'العلاج موصلش لحد دلوقتي', 'في غلط في الطلب', 'المندوب متأخر', 'عندي مشكلة', 'the parcel is missing an item', 'not received yet'].every(X.wiProblem) && !['شكرا جزيلا', 'تمام وصل الحمد لله', 'ok thanks', ''].some(X.wiProblem),
    '22x: problem words (Arabic and English) mark the ticket Urgent; a thank-you does not');
  ok(X.wiKindOf('ptt') === 'voice note' && X.wiKindOf('image') === 'picture' && X.wiKindOf('document') === 'file' && X.wiKindOf('chat') === 'text' && X.wiKindOf('weird') === 'message', '22x: the kind of message is named');
  ok(X.wiReplyOk(d, '53911657').ok && !X.wiReplyOk(d, '54044325').ok && /test card/.test(X.wiReplyOk(d, '54044325').why) && !X.wiReplyOk(d, '').ok && X.wiReplyOk({ ...d, replyAll: true }, '54044325').ok && X.wiReplyOk({ ...d, replyAll: true }, '').ok,
    '22x: a reply from the ticket goes to the test card only until Admin turns replies on for every member');
  ok(X.wiMask('01069146905') === '010•••••905' && X.wiMask('') === '' && X.wiSubject('Omar', '53911657', 'x') === 'WhatsApp – Omar (53911657)' && X.wiSubject('', '', '010•••••905') === 'WhatsApp – unknown number 010•••••905', '22x: the ticket title and the masked number (the page never gets the full one)');
  const W = grab(S, 'waAction'); const mi = W.slice(W.indexOf("case 'wa_member_in'"), W.indexOf("case 'wa_thread_reply'"));
  ok(mi.indexOf("from('wa_inbox').insert") > 0 && mi.indexOf("from('wa_inbox').insert") < mi.indexOf("rpc('portal_next_ticket')") && /duplicate\|unique/.test(mi) && /wiTeamPhone\(phone\)/.test(mi) && /key: 'wa:' \+ mid/.test(mi) && /finalTicket\(th\.ticket\)/.test(mi) && /group: m\.member \? 'Chronic review' : 'Supervisors'/.test(mi) && /priority: problem \? 'Urgent'/.test(mi) && /from\('dlv_case_wa'\)\.upsert/.test(mi) && /delete\(\)\.eq\('msg_id', mid\)\.is\('ticket', null\)/.test(mi) && !/waPut\(|from\('wa_outbox'\)\.(insert|update|upsert)/.test(mi),
    '22x: a member message is claimed by its id first (no double line), team numbers skipped, the thread ticket reused (merged → final), unknown → Supervisors, a problem → Urgent + the case marked; a failure frees the claim; nothing is sent');
  const tr = W.slice(W.indexOf("case 'wa_thread_reply'"), W.indexOf("case 'wa_in_config'"));
  ok(/who\.kind !== 'user'/.test(tr) && /wiReplyOk\(wi, th\.member, th\.phone,/.test(tr) && /eq\('ref', ref\)/.test(tr) && /purpose: 'wa_reply'/.test(tr) && /from\('wa_thread'\)/.test(tr) && !/body\.to\b/.test(tr),
    '22x: the reply from a ticket – signed-in agent only, the number from the server (never from the page), test card gate, one job per reference');
  const ic = W.slice(W.indexOf("case 'wa_in_config'"), W.indexOf("case 'wa_cancel'"));
  ok(/isAdmin\(who\)/.test(ic) && /action: 'wa_in_config'/.test(ic) && /changed/.test(ic) && /inbox: wiCfgOf/.test(S) && /Member WhatsApp → tickets/.test(grab(S, 'waHealthLine')), '22x: the setting is admin-only with an audit entry, shown in Admin and the daily health report');
  const code = [/const isAdmin = .*\n/, /const isSupervisor = .*\n/, /const WA_APP_ONLY = .*\n/, /const tokenMay = .*\n/].map((r) => (S.match(r) || [''])[0]).join('').replace(/\(w: Who \| null\)/g, '(w)').replace(/\(a: string\)/g, '(a)');
  const F = new Function(code + 'return { tokenMay };')();
  ok(F.tokenMay('wa_member_in') && !F.tokenMay('wa_thread_reply') && !F.tokenMay('wa_in_config'), '22x: the Chronic PC may hand over member messages; replies and the setting are app-only');
  const K = await import(new URL('../tools/portal-bridge/wa-keep.mjs', import.meta.url)); const now = Date.now();
  ok(K.isMemberChat('201069146905@c.us') && K.isMemberChat('123456789@lid') && !K.isMemberChat('120363@g.us') && !K.isMemberChat('status@broadcast') && K.wiPhone('201069146905', '') === '01069146905' && K.wiPhone('', '201069146905@c.us') === '01069146905' && K.wiPhone('', '99@lid') === ''
    && K.wiFetch('image') && K.wiFetch('ptt') && !K.wiFetch('video') && K.wiCatch({ fromMe: false, timestamp: now / 1000 - 3600 }, now) && !K.wiCatch({ fromMe: true, timestamp: now / 1000 }, now) && !K.wiCatch({ fromMe: false, timestamp: now / 1000 - 5 * 86400 }, now),
    '22x (PC): private chats only (not groups / status), the phone from the contact, pictures / voice / files up to 5 MB, unread messages of the last 3 days read again after a start');
  const wb = fs.readFileSync(path.join(root, 'tools/portal-bridge/wa-bridge.mjs'), 'utf8');
  ok(/if \(isMemberChat\(msg\.from\)\) \{ if \(!msg\.fromMe\) await memberIn\(msg\); return; \}/.test(wb) && /catchUpPolls\(\); catchUpMembers\(\);/.test(wb) && !/sendSeen|markUnread/.test(wb.slice(wb.indexOf('async function memberIn'), wb.indexOf('async function catchUpMembers') + 900)), '22x (PC): member messages are passed on, also after a start; the chat is not marked read');
  ok(/const dlvDone = c => \['delivered', 'rated'\]\.includes\(c\.stage\) \|\| !!dlvFirst\(c, 'delivered'\);/.test(a) && /if \(dlvDone\(c\)\) return \[el\('span', \{ class: 'dlc-tag done'/.test(a) && /'Next month: '/.test(a) && /await dlvLoadWa\(out\.map\(c => c\.id\)\)/.test(a) && /'💬 Member wrote'/.test(a),
    '22x (app): a delivered case shows "✓ Delivered this month" instead of Top urgent / posted / renew-now; "💬 Member wrote" opens the ticket');
  ok(/\.\.\.\(d\.waThread \? \{ waThread: true, waPhone: d\.waPhone \|\| '', dlvCase: d\.dlvCase \|\| null \} : \{\}\)/.test(a) && /if \(channel === 'whatsapp' && t && t\.waThread\) return waThreadDialog\(no\);/.test(a) && /action: 'wa_thread_reply', ticket: no, text: txt\.value, ref: ev\.id/.test(a) && /'↩ Reply on WhatsApp'/.test(a) && /action: 'wa_in_config'/.test(a),
    '22x (app): a WhatsApp ticket answers on WhatsApp (no number on the page), from the message itself; Admin › WhatsApp & SMS › Member messages');
  const mg = fs.readFileSync(path.join(root, 'supabase/migrations/20261231260000_wa_member_in.sql'), 'utf8');
  ok(/msg_id\s+text primary key/.test(mg) && /alter table public\.wa_inbox enable row level security/.test(mg) && /alter table public\.wa_thread enable row level security/.test(mg) && !/policy[^;]*on public\.wa_(inbox|thread)/.test(mg) && /create policy dlv_case_wa_read on public\.dlv_case_wa for select to authenticated/.test(mg) && !/mobile|phone/.test(mg.slice(mg.indexOf('create table if not exists public.dlv_case_wa'))),
    '22x (db): messages and numbers are server-only; the case marker has no number and is readable by the team');
}
{ // 22x.1 (24 Dec 2026, live test): WhatsApp hid the sender's number (…@lid); the reply box of a WhatsApp ticket
  const wb = fs.readFileSync(path.join(root, 'tools/portal-bridge/wa-bridge.mjs'), 'utf8'), S = srv.replace(/\r\n/g, '\n'), a = app.replace(/\r\n/g, '\n');
  ok(/if \(!phone && \/@lid\$\/\.test\(String\(msg\.from\)\)\) \{ try \{ const \[x\] = await client\.getContactLidAndPhone\(\[msg\.from\]\); phone = wiPhone\('', x && x\.pn\);/.test(wb), '22x.1 (PC): a chat under WhatsApp\'s private id gets its real number from WhatsApp Web');
  const mi = grab(S, 'waAction'); ok(/\.in\('phone', \[\.\.\.new Set\(\[key, lidKey\]\)\]\)/.test(mi) && /if \(!created && m\.member && th && !th\.member\) await wiLink\(no, m, name, masked\)/.test(mi), '22x.1: the same chat with and without its number stays one ticket, which becomes the member\'s once known');
  ok(/if \(mode === 'reply' && t && t\.waThread\) \{ edHost\.replaceChildren\(el\('div', \{ class: 'editor', id: 'editor' \}, tabs, waReplyPanel\(no, null\)\)\); return; \}/.test(a) && /'💬 Reply on WhatsApp' : '↩ Reply'/.test(a), '22x.1 (app): a WhatsApp ticket\'s reply box sends on WhatsApp, never an email to "team WhatsApp"');
}
{ // 22y (24 Dec 2026): the WhatsApp bot – a short Arabic menu, the member's answers on the ticket, the member's details
  const { stripTypeScriptTypes } = await import('node:module');
  const S = srv.replace(/\r\n/g, '\n'), a = app.replace(/\r\n/g, '\n');
  const names = ['WI_DEF', 'wiCfgOf', 'WI_DIG', 'wiChoice', 'wiCardIn', 'WI_STAGE', 'WI_DAY', 'wiStatusText', 'WI_HI', 'WI_TXT', 'WI_AGENT_QUIET_H', 'WI_CHOICE_NAME', 'wiBotStep', 'wiBotOk', 'waTicketChatOk'];
  const X = new Function(names.map((n) => stripTypeScriptTypes(grab(S, n))).join('\n') + '\nreturn {' + names.join(',') + '};')();
  // the choice: digits (Latin, Arabic, Persian, with the emoji keycap), or the words
  ok(X.wiChoice('1') === 1 && X.wiChoice('٢') === 2 && X.wiChoice('۳') === 3 && X.wiChoice('4️⃣') === 4 && X.wiChoice(' 2 ') === 2 && X.wiChoice('امتى التوصيل') === 1 && X.wiChoice('في صنف ناقص') === 2 && X.wiChoice('عايز اكلم المسؤول') === 4 && X.wiChoice('تجديد الموافقة') === 3
    && X.wiChoice('شكرا') === 0 && X.wiChoice('5') === 0 && X.wiChoice('12 علبة') === 0 && X.wiChoice('الدكتور غير الجرعة وعايز اعرف هل ممكن ابعت روشتة جديدة') === 0, '22y: the member\'s choice is read from a digit (any script) or a clear word; long free text goes to the agent');
  ok(X.wiCardIn('رقم الكارت 53911657') === '53911657' && X.wiCardIn('٥٣٩١١٦٥٧') === '53911657' && X.wiCardIn('معرفش') === '' && X.wiCardIn('12345') === '', '22y: the card number is read from the text (Arabic digits too)');
  const D = X.wiCfgOf({}); ok(D.botOn === true && D.botAll === false && X.wiCfgOf({ botOn: false, botAll: true }).botOn === false && X.wiCfgOf({ botAll: true }).botAll === true, '22y: the bot is on, for the test card only, by default');
  ok(X.wiBotOk(D, [], '53911657', '') && !X.wiBotOk(D, [], '54044325', '01000000001') && X.wiBotOk(D, ['01000000001'], '', '01000000001') && !X.wiBotOk({ ...D, botOn: false }, [], '53911657', '') && X.wiBotOk({ ...D, botAll: true }, [], '54044325', '') && !X.wiBotOk(D, [], '', ''),
    '22y: the bot answers only the test card(s) / WhatsApp test numbers until Admin turns it on for all; the kill switch stops it');
  // the conversation
  const now = Date.parse('2026-12-24T12:00:00Z'), base = { no: 'CHR-1', name: 'Mohamed', now, known: true, verified: true, status: '• الحالة: طلبك عند الصيدلية' };
  const s1 = X.wiBotStep({ ...base, step: '', text: 'لسه ماوصلش' });
  ok(s1.menu && s1.next === 'menu' && /CHR-1/.test(s1.reply) && /1️⃣/.test(s1.reply) && /4️⃣/.test(s1.reply) && /ثروة لايف للتأمين/.test(s1.reply) && !/ساروا/.test(s1.reply), '22y: the first message gets the menu with the ticket number, in the company\'s Arabic name');
  ok(!X.wiBotStep({ ...base, step: 'done', menuAt: '2026-12-24T06:00:00Z', text: 'تاني' }).reply && X.wiBotStep({ ...base, step: 'done', menuAt: '2026-12-23T20:00:00Z', text: 'تاني' }).menu, '22y: one menu per 12 hours');
  const st = X.wiBotStep({ ...base, step: 'menu', text: '1' }); ok(st.next === 'done' && st.reply.includes('طلبك عند الصيدلية') && st.choice === 1, '22y: 1 → the order status, to the mobile on file');
  const nv = X.wiBotStep({ ...base, verified: false, step: 'menu', text: '1' }); ok(!nv.reply.includes('الصيدلية:') && !nv.reply.includes('طلبك عند') && nv.handoff, '22y: 1 from a number that is not the mobile on file → no status, handed to the agent');
  const it = X.wiBotStep({ ...base, step: 'menu', text: '2' }); const it2 = X.wiBotStep({ ...base, step: 'ask_item', text: 'كونكور 5' });
  ok(it.next === 'ask_item' && it.problem && it2.item === 'كونكور 5' && it2.problem && it2.next === 'done' && /CHR-1/.test(it2.reply), '22y: 2 → asks for the item, files it on the ticket, marks the problem');
  ok(X.wiBotStep({ ...base, step: 'menu', text: '3' }).handoff && X.wiBotStep({ ...base, step: 'menu', text: '4' }).handoff && !X.wiBotStep({ ...base, step: 'menu', text: 'الدكتور غير الجرعة وعايز اعرف هل ممكن ابعت روشتة جديدة' }).reply, '22y: 3 / 4 hand over with a reply; free text goes to the agent without a bot reply');
  ok(!X.wiBotStep({ ...base, step: '', text: 'x', agentRecent: true }).reply && !X.wiBotStep({ ...base, step: 'menu', text: '1', agentRecent: true }).reply, '22y: the bot is silent once an agent answered in the last 12 h');
  const u1 = X.wiBotStep({ ...base, known: false, verified: false, step: '', text: 'مساء الخير' }), u2 = X.wiBotStep({ ...base, known: false, step: 'ask_card', text: '53911657' }), u3 = X.wiBotStep({ ...base, known: false, step: 'ask_card', text: 'مش فاكر' }), u4 = X.wiBotStep({ ...base, known: false, step: 'ask_card', cardTries: 1, text: 'مش فاكر' });
  ok(u1.next === 'ask_card' && /رقم الكارت/.test(u1.reply) && u2.link === '53911657' && !/Mohamed|الصيدلية/.test(u2.reply) && u3.cardTry && u3.next === 'ask_card' && u4.handoff && u4.next === 'done', '22y: an unknown number is asked for the card number (twice at most), linked for the team only, told nothing about the member');
  const c = { stage: 'ready', slot_date: '2026-12-24', slot_window: '13:00–17:00' };
  ok(/العلاج جاهز للتوصيل/.test(X.wiStatusText(c, 'صيدلية س')) && /الخميس 24\/12/.test(X.wiStatusText(c, '')) && /13:00/.test(X.wiStatusText(c, '')) && !/موعد/.test(X.wiStatusText({ stage: 'delivered', slot_date: '2026-12-24' }, '')) && X.wiStatusText({ stage: 'weird' }, '') === '', '22y: the status text in Arabic (stage, pharmacy, day and window)');
  ok(X.waTicketChatOk('201012345678@c.us') && !X.waTicketChatOk('1234567890@lid') && X.waTicketChatOk('1234567890@lid', 'wa_bot') && X.waTicketChatOk('1234567890@lid', 'wa_bot_menu') && !X.waTicketChatOk('1234567890@lid', 'wa_reply') && !X.waTicketChatOk('123@g.us', 'wa_bot'), '22y: the bot may answer the hidden-number chat that wrote; an agent reply still needs a real mobile');
  // wiring
  const mi = grab(S, 'waAction');
  ok(/const bot = await wiBot\(/.test(mi) && /\.catch\(async \(e\) => \{ await log\(\{ direction: 'out', action: 'wa_bot', ok: false/.test(mi) && mi.indexOf("insertEv('Team WhatsApp', 'msg.in'") < mi.indexOf('const bot = await wiBot('), '22y: the bot runs after the message is on the ticket; a bot failure never loses the message');
  const wb = grab(S, 'wiBot'); ok(/if \(!wiBotOk\(wi, x\.cfg\.testNumbers \|\| \[\], m\.member/.test(wb) && /x\.cfg\.on !== true\) return/.test(wb) && /eq\('purpose', 'wa_reply'\)/.test(wb) && /await log\(\{ direction: 'out', action: 'wa_bot', ok: true/.test(wb), '22y: the bot checks its switch, the sending switch and an agent\'s recent reply, and logs every step');
  const ws = grab(S, 'wiSay'); ok(ws.indexOf("from('events').insert") < ws.indexOf('waPut(') && /bot: true/.test(ws) && /state: 'Queued'/.test(ws), '22y: a bot message is on the ticket (Queued) before it is queued – the state follows the PC');
  const wn = grab(S, 'wiMemberNote'); ok(/insertEv\('Sarwa Chronic bot', 'note', no/.test(wn) && /NOT the mobile on file/.test(wn) && /esc5\(/.test(wn) && !/waPut|wiSay/.test(wn), '22y: the member\'s details go on the ticket as a private note (escaped), never to WhatsApp');
  const wl = grab(S, 'wiLink'); ok(/filter\(\(x\) => x !== 'wa_unknown'\)/.test(wl) && /waPhone: masked/.test(wl) && /group: 'Chronic review'/.test(wl), '22y: once known, the ticket loses "wa_unknown", shows the masked number and goes to Chronic review');
  ok(/r\.purpose === 'wa_bot' \|\|/.test(grab(S, 'waCardOf')), '22y: no picture card on the bot\'s short answers');
  ok(/const botLine = /.test(S) && /inLine = botLine \+/.test(S), '22y: the daily health report has a bot line');
  ok(/'🤖 WhatsApp bot on \(kill switch\)'/.test(a) && /botOn: bOn\.checked, botAll: bAll\.checked/.test(a) && /The WhatsApp bot will answer EVERY member/.test(a) && /m\.bot \? el\('span', \{ class: 'pill'/.test(a), '22y (app): Admin switches (with a confirm for every member) and a 🤖 Bot pill on its messages');
  const mg = fs.readFileSync(path.join(root, 'supabase/migrations/20261231270000_wa_bot.sql'), 'utf8'); ok(/add column if not exists bot_step/.test(mg) && /Undo:/.test(mg) && !/policy/i.test(mg.replace(/^--.*$/gm, '')), '22y: the migration only adds the bot\'s place to the server-only wa_thread');
}
{ // 22y.1 (24 Dec 2026, live): WhatsApp notices made empty tickets; two at once made two; the bot quiet 2 h after an agent
  const S = srv.replace(/\r\n/g, '\n'), wb = fs.readFileSync(path.join(root, 'tools/portal-bridge/wa-bridge.mjs'), 'utf8').replace(/\r\n/g, '\n');
  const { stripTypeScriptTypes } = await import('node:module');
  const X = new Function(['WI_USER_TYPES', 'wiUserType'].map((n) => stripTypeScriptTypes(grab(S, n))).join('\n') + '\nreturn { wiUserType };')();
  ok(X.wiUserType('chat') && X.wiUserType('ptt') && X.wiUserType('image') && X.wiUserType(undefined) && !X.wiUserType('e2e_notification') && !X.wiUserType('notification_template') && !X.wiUserType('call_log') && !X.wiUserType('protocol'), '22y.1: only real member messages count – WhatsApp\'s own notices do not');
  ok(/if \(!wiUserType\(body\.type\) \|\| \(!text && !body\.media\)\) return \{ ok: true, ignored:/.test(S) && S.indexOf('if (!wiUserType(body.type)') < S.indexOf("from('wa_inbox').insert"), '22y.1: a notice or an empty message is ignored before anything is written');
  ok(/if \(!WI_USER\.has\(String\(msg\.type \|\| 'chat'\)\)\) return Promise\.resolve\(\);/.test(wb) && /wiQueue\.get\(k\) \|\| Promise\.resolve\(\)\)\.then\(\(\) => memberIn1\(msg, catchup\)/.test(wb), '22y.1 (PC): notices are skipped and one chat\'s messages go one at a time (no two tickets at once)');
  ok(/const WI_AGENT_QUIET_H = 2;/.test(S) && /WI_AGENT_QUIET_H \* 3600000/.test(S), '22y.1: the bot is silent for 2 h after an agent\'s own reply');
  ok(/else if \(!created && m\.member\) \{[^\n]*\n[^\n]*includes\('wa_unknown'\)\) await wiLink/.test(S), '22y.1: a known member\'s ticket still marked unknown is tidied on the next message');
}
{ // 22y.2 (24 Dec 2026): our automatic messages never open tickets – a thank-you to one is logged only
  const S = srv.replace(/\r\n/g, '\n'); const { stripTypeScriptTypes } = await import('node:module');
  const X = new Function(['WI_PROBLEM', 'WI_ACK', 'wiIsAck'].map((n) => stripTypeScriptTypes(grab(S, n))).join('\n') + '\nreturn { wiIsAck };')();
  const ack = ['شكرا', 'شكراً جزيلاً', 'شكرا جزيلا', 'تمام', 'تمام شكرا', 'تسلم', 'متشكرين', 'جزاك الله خيرا', 'ربنا يخليك', 'ok', 'Thank you', 'thanks!', '👍', '🙏🙏', '❤️', 'تمام 👍', 'الف شكر يا فندم'];
  const real = ['الدوا ناقص علبة', 'شكرا بس العلاج موصلش', 'تمام امتى التوصيل؟', 'ok but missing one box', '1', 'شكرا 2', 'عايز اغير العنوان', 'تمام هبعت الروشتة بكرة الصبح ان شاء الله لحضرتك', '', 'شكرا على المتابعة بس لسه ما استلمتش الموافقة من الصيدلية'];
  ok(ack.every(X.wiIsAck), '22y.2: a plain thank-you / ok / emoji is recognised: ' + ack.filter((x) => !X.wiIsAck(x)).join(' | '));
  ok(real.every((x) => !X.wiIsAck(x)), '22y.2: a real message (a problem, a question, a number, a request) is never taken as a thank-you: ' + real.filter(X.wiIsAck).join(' | '));
  const mi = grab(S, 'waAction');
  ok(/if \(\/\^01\[0125\]\\d\{8\}\$\/\.test\(phone\) && !body\.media && wiIsAck\(text\)\)/.test(mi) && /\.is\('created_by', null\)/.test(mi) && /if \(\(auto \|\| 0\) > 0 && !live\)/.test(mi) && mi.indexOf('wiIsAck(text)') < mi.indexOf("rpc('portal_next_ticket')"),
    '22y.2: only after one of OUR automatic messages (24 h, no person sent it), outside a live conversation, before any ticket number – and it is logged');
}
{ // 22y.3 (24 Dec 2026, live CHR-003745): the bot answered a WhatsApp test number but the agent's reply was refused
  const S = srv.replace(/\r\n/g, '\n'), a = app.replace(/\r\n/g, '\n'); const { stripTypeScriptTypes } = await import('node:module');
  const X = new Function(['WI_DEF', 'wiCfgOf', 'wiReplyOk', 'wiBotOk'].map((n) => stripTypeScriptTypes(grab(S, n))).join('\n') + '\nreturn { wiCfgOf, wiReplyOk, wiBotOk };')();
  const c = X.wiCfgOf({}), T = ['01200000163'];
  ok(X.wiReplyOk(c, '51037480', '01200000163', T).ok && X.wiBotOk(c, T, '51037480', '01200000163'), '22y.3: a WhatsApp test number can be answered by the agent as well as the bot');
  ok(!X.wiReplyOk(c, '51037480', '01200000999', T).ok && !X.wiBotOk(c, T, '51037480', '01200000999') && X.wiReplyOk(c, '53911657', '', []).ok, '22y.3: other members stay closed for both, the test card stays open for both');
  for (const [m, p] of [['53911657', ''], ['51037480', '01200000163'], ['51037480', '01200000999'], ['', '01200000163'], ['', '']]) ok(X.wiReplyOk(c, m, p, T).ok === X.wiBotOk(c, T, m, p), '22y.3: the bot and the agent follow the same rule – ' + (m || '-') + ' / ' + (p || '-'));
  ok(/wiReplyOk\(wi, th\.member, th\.phone, cfg\.testNumbers \|\| \[\]\)/.test(S) && /if \(body\.check === true\) return \{ ok: true, check: true, to: /.test(S) && S.indexOf('if (body.check === true)') < S.indexOf("purpose: 'wa_reply', ticket, ref"), '22y.3: the server answers a check before anything is queued');
  const pn = grab(a, 'waReplyPanel'); ok(pn.indexOf("check: true })") < pn.indexOf("emit('msg.sms'") && /send\.disabled = true; send\.title = x\.message/.test(pn), '22y.3 (app): the reply box asks first – a refused reply shows the reason and never makes a "Failed" line');
}
// ---- 26 Dec 2026 (23a): help desk audit, step 1 – D1–D6, the false "missing on the portal" alarm, Try again on a forward ----
{
  const { stripTypeScriptTypes } = await import('node:module');
  const safe = (f) => { try { return f(); } catch (e) { return { err: e.message }; } };
  const TZF = ['BIZ_TZ', 'TZ_OFF', 'tzOff', 'bizParts', 'bizAt', 'bizDay0', 'nextStart', 'bizAdd', 'bizBetween'];
  const RPL = ['SMO_DOMAIN', 'isSmoAddr', 'outlookAside', 'othersWait', 'familyOf', 'isAutoSubject', 'answersTicket', 'msgsWithMerged', 'replyWay', 'replyTime', 'repliesOf', 'firstReplyAt', 'teamStarted'];
  const AG = ['openT', 'WAIT_ST', 'lastReplyAt', 'needsReply', 'AGENT_KINDS', 'agentKind', 'workloadStats'];
  const H = { days: [0, 1, 2, 3, 4], start: 9, end: 17 };
  const env = 'const SS = { hours: ' + JSON.stringify(H) + ', paused: ["Pending", "Waiting on provider"], sla: { Medium: { first: 4, resolve: 16 } } }; const DB = { settings: SS };\n';
  const W = safe(() => load(app, [...TZF, 'DONE_ST', ...RPL, 'slaOf', ...AG], env));
  const has = !W.err; ok(has, '23a: the workload functions exist' + (W.err ? ' (' + W.err + ')' : ''));
  // the old code can still be asked: the SLA of a reopened ticket, and the two "closed" windows (so these fail on the old code by result, not by name)
  const old = safe(() => load(app, ['nextStart', 'bizAdd', 'bizBetween', 'slaOf'], env)), S1 = has ? W : old;
  const C = (d, h = '10:00') => new Date(d + 'T' + h + ':00+02:00').toISOString();   // Cairo wall time (winter)
  const tk = (o) => ({ no: 'T', agent: 'A', status: 'Open', priority: 'Medium', created: C('2026-12-13'), history: [{ ts: C('2026-12-13'), status: 'Open' }], msgs: [], mergedInto: '', ...o });
  const em = (at, o = {}) => ({ kind: 'out', id: 'e' + at, at, by: 'A', state: 'sent', ...o });

  // D2 / D3: a ticket answered in one hour, closed, reopened a week later and answered in 10 minutes was NOT late
  const reop = tk({ status: 'Resolved', resolvedAt: C('2026-12-20', '10:10'), history: [{ ts: C('2026-12-13'), status: 'Open' }, { ts: C('2026-12-13', '11:00'), status: 'Resolved' }, { ts: C('2026-12-16', '11:00'), status: 'Closed' }, { ts: C('2026-12-20', '10:00'), status: 'Open' }, { ts: C('2026-12-20', '10:10'), status: 'Resolved' }] });
  ok(S1.slaOf && S1.slaOf(reop).resLate === false, '23a D3: the time a ticket was Answered / Closed before the client came back is not counted against the SLA');
  const slow = tk({ status: 'Closed', resolvedAt: C('2026-12-17', '16:00'), closedAt: C('2026-12-22'), history: [{ ts: C('2026-12-13'), status: 'Open' }, { ts: C('2026-12-17', '16:00'), status: 'Resolved' }, { ts: C('2026-12-22'), status: 'Closed' }] });
  ok(S1.slaOf && S1.slaOf(slow).resLate === true, '23a D3: a ticket really answered late stays late – the days between Answered and Closed do not excuse it');
  const reopLate = tk({ status: 'Resolved', resolvedAt: C('2026-12-24', '16:00'), history: [{ ts: C('2026-12-13'), status: 'Open' }, { ts: C('2026-12-13', '11:00'), status: 'Resolved' }, { ts: C('2026-12-20', '10:00'), status: 'Open' }, { ts: C('2026-12-24', '16:00'), status: 'Resolved' }] });
  ok(S1.slaOf && S1.slaOf(reopLate).resLate === true, '23a D3: a reopened ticket that then waited 4 working days IS late');

  // D2: "Closed today" and "Closed 7 days" are the same calendar, in Cairo, whatever the PC's own zone
  const now = Date.parse(C('2026-12-26', '07:00'));
  const cl = []; for (let i = 0; i < 9; i++) for (const h of ['00:10', '03:00', '12:00', '23:50']) cl.push(tk({ status: 'Closed', resolvedAt: new Date(Date.parse(C('2026-12-26', h)) - i * 864e5).toISOString() }));
  const AK0 = has ? W : safe(() => load(app, ['openT', 'AGENT_KINDS', 'agentKind'], 'const needsReply = () => true;\n'));
  const n = (k, at) => cl.filter((t) => AK0.agentKind(k, 'A', t, {}, at)).length; const eod = Date.parse(C('2026-12-26', '23:59'));
  const buckets = [...Array(7)].map((_, i) => n('closedtoday', eod - i * 864e5));
  ok(buckets.every((x) => x === 4) && buckets.reduce((a, b) => a + b, 0) === n('closedweek', eod) && n('closedweek', now) === n('closedweek', eod), '23a D2: the last 7 daily "Closed today" counts add up to "Closed 7 days" (' + buckets.join('+') + ' = ' + n('closedweek', eod) + ', at 07:00 ' + n('closedweek', now) + ')');
  if (has) {
    ok(W.BIZ_TZ === 'Africa/Cairo' && W.bizDay0(now) === Date.parse(C('2026-12-26', '00:00')) && W.bizDay0(now, -6) === Date.parse(C('2026-12-20', '00:00')), '23a D2: a day starts at 00:00 Cairo');
    ok(W.bizDay0(Date.parse('2026-07-10T21:30:00Z')) === Date.parse('2026-07-10T21:00:00Z') && W.bizDay0(Date.parse('2026-01-10T21:30:00Z')) === Date.parse('2026-01-09T22:00:00Z'), '23a D2: summer time (UTC+3) and winter time (UTC+2)');
    const spring = W.bizAt(2026, 3, 24, 0), fall = W.bizAt(2026, 9, 30, 0);
    ok(new Date(spring).toISOString() === '2026-04-23T22:00:00.000Z' && new Date(fall).toISOString() === '2026-10-29T22:00:00.000Z', '23a D2: the two clock-change nights (24 Apr has no 00:00; 30 Oct) – ' + new Date(spring).toISOString() + ' / ' + new Date(fall).toISOString());
    ok(W.bizBetween(Date.parse(C('2026-12-24', '16:30')), Date.parse(C('2026-12-27', '09:30')), H) === 36e5 && W.bizAdd(Date.parse(C('2026-12-24', '16:00')), 2, H) === Date.parse(C('2026-12-27', '10:00')), '23a D2: Thursday 16:30 to Sunday 09:30 = one working hour');
    ok(!isFinite(W.tzOff(NaN)) || W.tzOff(NaN) === 0, '23a: a bad date never stops the page');

    // D1: every channel, only what was really sent, one answer once
    const T1 = tk({ msgs: [em(C('2026-12-22', '10:00')), { ...em(C('2026-12-22', '11:00')), id: 'p', portal: true }, { kind: 'sms', id: 'w', at: C('2026-12-22', '12:00'), by: 'A', channel: 'whatsapp', state: 'Sent', waReply: true }, { kind: 'sms', id: 's', at: C('2026-12-22', '12:30'), by: 'A', channel: 'sms', via: 'direct' }, { ...em(C('2026-12-22', '13:00')), id: 'o', by: 'Chronic (Outlook)', outlook: true }] });
    ok(W.repliesOf(T1).map((r) => r.ways.join('+')).join(',') === 'email,portal,whatsapp,sms,outlook', '23a D1: replies by email, portal, WhatsApp, SMS and Outlook are all counted');
    const T2 = tk({ msgs: [em(C('2026-12-22'), { state: 'error' }), em(C('2026-12-22'), { state: 'cancelled' }), em(C('2026-12-22'), { state: 'queued' }), em(C('2026-12-22'), { portal: true, state: 'dead' }), em(C('2026-12-22'), { portal: true, state: 'resolved' }), em(C('2026-12-22'), { auto: true }), em(C('2026-12-22'), { docreq: true }), em(C('2026-12-22'), { forward: true }), em(C('2026-12-22'), { newEmail: true }), em(C('2026-12-22'), { exact: true }), { kind: 'sms', at: C('2026-12-22'), by: 'A', channel: 'whatsapp', state: 'Failed' }, { kind: 'sms', at: C('2026-12-22'), by: 'bot', channel: 'whatsapp', state: 'Sent', bot: true }, { kind: 'sms', at: C('2026-12-22'), by: 'A', channel: 'whatsapp', via: 'manual' }, { kind: 'note', at: C('2026-12-22'), by: 'A' }, { kind: 'in', at: C('2026-12-22') }] });
    ok(W.repliesOf(T2).length === 0, '23a D1: failed, cancelled, waiting, automatic, bot, forwarded, new and unconfirmed messages are not replies');
    const T3 = tk({ msgs: [em(C('2026-12-22', '10:00'), { replyId: 'r1' }), { ...em(C('2026-12-22', '10:00')), id: 'p1', portal: true, sentAt: C('2026-12-22', '10:03'), replyId: 'r1' }, em(C('2026-12-22', '11:00'))] });
    ok(W.repliesOf(T3).length === 2 && W.repliesOf(T3)[0].ways.join('+') === 'email+portal', '23a D1: one answer sent by email AND portal is one reply');
    // the count is of replies, not of tickets: 5 replies on 2 closed tickets = 5
    const per = { from: W.bizDay0(now, -6), to: now + 1 };
    const five = [tk({ status: 'Closed', resolvedAt: C('2026-12-22', '15:00'), msgs: ['10:00', '11:00', '12:00'].map((h) => em(C('2026-12-22', h))) }), tk({ status: 'Closed', resolvedAt: C('2026-12-23', '15:00'), msgs: ['10:00', '11:00'].map((h) => em(C('2026-12-23', h))) })];
    ok(W.workloadStats(five, per).by.get('A').replies === 5, '23a D1: replies are counted, not tickets (5 replies on 2 tickets)');
    ok(W.workloadStats([tk({ mergedInto: 'X', msgs: [em(C('2026-12-22'))] })], per).by.get('A').replies === 1, '23a D1: a reply on a ticket that was merged later still counts');

    // D4: the person who replied gets it; Unassigned gets nothing and is outside the team line
    const un = tk({ agent: '', status: 'Closed', created: C('2026-12-22', '09:00'), resolvedAt: C('2026-12-22', '12:00'), history: [{ ts: C('2026-12-22', '09:00'), status: 'Open' }, { ts: C('2026-12-22', '12:00'), status: 'Closed' }], msgs: [em(C('2026-12-22', '10:00'), { by: 'B' })] });
    const w4 = W.workloadStats([un], per), b4 = w4.by.get('B');
    ok(b4 && b4.fr.length === 1 && b4.fr[0] === 36e5 && b4.frOk === 1 && b4.slaN === 1 && b4.slaOk === 1 && !w4.by.has('Unassigned') && w4.team.fr.length === 1, '23a D4: first reply and SLA of an unassigned ticket go to who really replied');
    const none = tk({ agent: '', status: 'Closed', created: C('2026-12-22', '09:00'), resolvedAt: C('2026-12-22', '12:00'), history: [{ ts: C('2026-12-22', '09:00'), status: 'Open' }] });
    ok(!W.workloadStats([none], per).by.size && W.workloadStats([none], per).team.slaN === 0 && W.workloadStats([none], per).nobody.slaN === 1, '23a D4: nobody replied and nobody owns it: outside every agent and the team line, counted as "nobody"');
    const mv = tk({ agent: 'B', created: C('2026-12-22', '09:00'), history: [{ ts: C('2026-12-22', '09:00'), status: 'Open' }], msgs: [em(C('2026-12-22', '09:10'))] });
    ok(W.workloadStats([mv], per).by.get('A').fr.length === 1 && !(W.workloadStats([mv], per).by.get('B') || { fr: [] }).fr.length, '23a D4: a reassigned ticket keeps its first reply with the agent who wrote it');

    // D3: a breached ticket shows in Overdue AND lowers SLA met; a late first reply shows too
    const late = tk({ created: C('2026-12-13'), msgs: [em(C('2026-12-13', '10:30'))] }), sl = W.slaOf(late), w3 = W.workloadStats([late], { from: 0, to: Date.now() + 1 });
    ok(sl.overdue === true && W.agentKind('overdue', 'A', late, sl) && w3.by.get('A').slaN === 1 && w3.by.get('A').slaOk === 0, '23a D3: an overdue ticket is in Overdue and counts as a miss in "SLA met"');
    const quiet = tk({ created: C('2026-12-13') }), sq = W.slaOf(quiet), wq = W.workloadStats([quiet], { from: 0, to: Date.now() + 1 }).by.get('A');
    ok(sq.frLate && W.agentKind('frlate', 'A', quiet, sq) && wq.frN === 1 && wq.frOk === 0, '23a D3: a ticket nobody answered in time is in "No reply – late" and lowers "On time"');
    const failFirst = tk({ created: C('2026-12-13'), firstResponseAt: C('2026-12-13', '10:05'), msgs: [em(C('2026-12-13', '10:05'), { state: 'error' })] });
    ok(W.slaOf(failFirst).frAt === null && W.slaOf(failFirst).frLate === true, '23a D3: an email that failed does not stop the first-reply clock');
    ok(W.slaOf(tk({ msgs: [em(C('2026-12-13', '10:05'), { state: 'queued' })] })).frAt === Date.parse(C('2026-12-13', '10:05')) && W.slaOf(tk({ msgs: [em(C('2026-12-13', '10:05'), { state: 'queued', sendAt: C('2026-12-30') })] })).frAt === null, '23a D3: a reply waiting for the mail PC is not shown as late; a scheduled one has not been sent');
    ok(W.slaOf(tk({ msgs: [em(C('2026-12-13'), { newEmail: true })] })).frPending === false, '23a D3: a ticket the team started itself owes no first reply');

    // D5: "Waiting for client" = open, and we wrote last (a failed reply is not an answer; a WhatsApp answer is)
    const w5 = (msgs) => W.agentKind('answered', 'A', tk({ lastIn: C('2026-12-13'), waThread: true, msgs }), {}, now);
    ok(w5([em(C('2026-12-14'))]) && !w5([em(C('2026-12-14'), { state: 'error' })]) && !w5([em(C('2026-12-14'), { state: 'cancelled' })]) && w5([{ kind: 'sms', at: C('2026-12-14'), by: 'A', channel: 'whatsapp', state: 'Sent' }]) && !w5([]) && W.AGENT_KINDS.answered === 'waiting for client', '23a D5: "Waiting for client" can be reached, and only by an answer that went out');
  }
  if (has) {   // found by the review before the release
    const inn = (at, o = {}) => ({ kind: 'in', at, ...o }), wa = (at, o = {}) => ({ kind: 'sms', id: 'w' + at, at, by: 'A', channel: 'whatsapp', state: 'Sent', ...o });
    const outb = tk({ source: 'outbound', msgs: [em(C('2026-12-13'), { newEmail: true }), inn(C('2026-12-22')), em(C('2026-12-22', '11:00'))] });
    ok(W.slaOf(outb).frLate === false && W.slaOf(outb).frAt > 0, '23a: a ticket the team started never shows a late first reply');
    const mixed = tk({ lastIn: C('2026-12-13'), msgs: [inn(C('2026-12-13')), wa(C('2026-12-13', '11:00'))] });
    ok(W.needsReply(mixed) && W.slaOf(mixed).frAt === null && W.repliesOf(mixed).length === 1, "23a: a WhatsApp to the member is counted as a reply sent, but the provider's email still needs an answer");
    ok(!W.needsReply(tk({ lastIn: C('2026-12-13'), msgs: [inn(C('2026-12-13'), { wa: true }), wa(C('2026-12-13', '11:00'))] })), '23a: a WhatsApp answers a WhatsApp');
    ok(W.repliesOf(tk({ msgs: [em(C('2026-12-13'), { outlook: true, subject: 'FW: case', to: 'x@y.com' }), em(C('2026-12-13'), { outlook: true, subject: 'RE: case', to: 'doctor@healpath.care' })] })).length === 0 && W.repliesOf(tk({ msgs: [em(C('2026-12-13'), { outlook: true, subject: 'RE: FW: case', to: 'Client' })] })).length === 1, '23a: an Outlook forward or an email to SMO is not a reply to the client');
    const M1 = load(app, [...TZF, 'DONE_ST', ...RPL, 'slaOf', ...AG], env.replace('hours: ' + JSON.stringify(H) + ', paused', 'hours: ' + JSON.stringify(H) + ', paused').replace('const DB = {', 'const DB = { tickets: new Map([["A1", { no: "A1", mergedInto: "B1", mergedFrom: ["B1"], created: "' + C('2026-12-13') + '", msgs: [{ kind: "out", id: "z", at: "' + C('2026-12-13', '10:30') + '", by: "A", state: "sent" }] }]]),'));
    const b1 = tk({ no: 'B1', agent: 'B', mergedFrom: ['A1'], msgs: [inn(C('2026-12-13'))] }), wm = M1.workloadStats([b1], { from: 0, to: Date.now() + 1 });
    ok(M1.slaOf(b1).frLate === false && wm.by.get('A').frOk === 1 && wm.team.frN === 1 && wm.team.replies === 0, '23a: a request answered before its ticket was merged was answered in time, and the reply is not counted twice');
    const b2 = tk({ no: 'B1', agent: 'B', created: C('2026-12-20'), history: [{ ts: C('2026-12-20'), status: 'Open' }], mergedFrom: ['A1'], msgs: [inn(C('2026-12-20'))] });
    ok(M1.slaOf(b2).frPending === true && M1.slaOf(b2).frAt === null, '23a: an answer from before the ticket existed does not hide a new request nobody answered');
    const fwd = tk({ lastIn: C('2026-12-13'), msgs: [inn(C('2026-12-13')), em(C('2026-12-13', '11:00'), { forward: true })] }), sf = W.slaOf(fwd);
    ok(W.agentKind('frlate', 'A', fwd, sf) && !W.agentKind('answered', 'A', fwd, sf), '23a: only forwarded = nobody answered: never in "Waiting for client" too');
    ok(W.repliesOf(tk({ msgs: [em(C('2026-12-13'), { by: 'B', writer: 'A' })] }))[0].by === 'A', '23a: a reply belongs to its writer, not to who pressed Try again');
    const ds = grab(app, 'dashboard'); ok(/pct\(slaOkC, closed\.length\) - pct\(slaOkPrev, closedPrev\.length\)/.test(ds) && /durW\(median\(a\.fr\)\)/.test(ds) && /open: defOpen/.test(ds) && /if \(c\.closedweek\) names\.add\(n\)/.test(ds) && /!names\.has\(n\)/.test(ds), '23a: the arrow compares like with like; working hours stay hours; the definitions stay open; one team total for 7 days');
  }
  // D6: every column has its own definition with window and zone
  const cols = safe(() => load(app, ['BIZ_TZ', 'WL_COLS'], ''));
  ok(cols.WL_COLS && cols.WL_COLS.length === 11 && cols.WL_COLS.every((c) => c.l && c.g && c.d && c.d.length > 40) && cols.WL_COLS.filter((c) => /period|today|7 days/i.test(c.d)).every((c) => /Cairo/.test(c.d)), '23a D6: a definition per column, with its window and the Cairo clock');
  ok(/replyId: d\.replyId/.test(app.slice(app.indexOf("case 'portal.queued'"), app.indexOf("case 'portal.status'"))), '23a D1: the portal copy of an answer keeps its reply id');

  // the false alarm: 14 requests "missing" while all had tickets – only 1,000 of 1,279 links were read
  const srvB = (name, extra) => new Function('db', 'getState', 'setState', 'log', extra + stripTypeScriptTypes(grab(srv, name)) + '\nreturn ' + name + ';');
  const links = [...Array(1300)].map((_, i) => ({ request_id: String(38000 + i), status_code: i >= 1280 ? 1 : 4 }));
  const mk = (broken) => { const q = (f) => ({ select: (c, o) => (o && o.head ? Object.assign(Promise.resolve({ count: links.length }), {}) : q(f)), in: (k, v) => q((r) => f(r) && v.map(String).includes(String(r[k]))), limit: () => q(f), order: () => q(f), range: (a, b) => { const p = q(f); p.r = [a, b]; p.then = (res) => res(broken ? { data: null, error: { message: 'down' } } : { data: links.filter(f).slice(a, Math.min(b + 1, a + 1000)), error: null }); return p; }, then: (res) => res(broken ? { data: null, error: { message: 'down' } } : { data: links.filter(f).slice(0, 1000), error: null }) }); return { from: () => q(() => true) }; };
  const run = async (broken, ids) => { let st = null; try { const pre = 'const papersWatch = async () => [];\n' + ['inChunks', 'allPages'].filter((x) => new RegExp('^async function ' + x + '\\b', 'm').test(srv)).map((x) => stripTypeScriptTypes(grab(srv, x)) + '\n').join(''); const f = srvB('bridgeReconcile', "const db0 = db;\n" + pre)(mk(broken), async () => ({}), async (k, v) => { st = v; }, async () => { }); const r = await f(ids, { portal_shown: ids.length, rows_read: ids.length }); return { r, st }; } catch (e) { return { err: e.message, st }; } };
  const a1 = await run(false, links.slice(1280).map((l) => l.request_id));
  ok(a1.r && a1.r.missing_tickets.length === 0 && a1.st.problem_since === null, '23a: portal requests that have a ticket are never "missing", with more than 1,000 links' + (a1.err ? ' – ' + a1.err : a1.r ? ' (' + a1.r.missing_tickets.length + ' missing)' : ''));
  const a2 = await run(false, ['38000', '99999']); ok(a2.r && a2.r.missing_tickets.join() === '99999', '23a: a request really without a ticket is still reported');
  const a3 = await run(true, ['38000']); ok(a3.err && !a3.st, '23a: when the links cannot be read, nothing is reported as missing');

  // Try again on a failed forward: goes out as the same forward, never as a Reply All to the client
  const RO = safe(() => { const calls = []; const m = load(app, ['retryOut'], 'const quoteOf = (m) => "Q:" + m.id; const DB = { tickets: new Map() }; let calls = []; const queueReply = async (t, o) => { calls.push(o); }; const take = () => calls;\n'); return { m }; });
  if (RO.err) ok(false, '23a: Try again on a forward (' + RO.err + ')');
  else {
    const R = new Function('const quoteOf = (m) => "Q:" + m.id; const calls = []; const DB = { tickets: new Map() }; const queueReply = async (t, o) => { calls.push(o); await 0; t.msgs.push({ kind: "out", state: "queued", at: new Date().toISOString(), outId: o.fixedId, by: "me", ...o }); };\n' + ['familyOf', 'retriesOf', 'retryLive', 'RETRYING', 'retryOut', 'retryOutNow'].map((x) => { try { return grab(app, x); } catch { return ''; } }).join('\n') + '\nreturn { retryOut, calls };')();
    const src = { kind: 'in', id: 'in1', mid: '<x>', atts: [{ path: 'orig.pdf' }] }, tt = { no: 'T', msgs: [src] };
    await R.retryOut(tt, { to: 'third@x.com', cc: '', subject: 'FW: a', html: 'internal', forward: true, fwdOf: 'in1', atts: [{ path: 'orig.pdf' }, { path: 'mine.pdf' }] });
    ok(R.calls[0].forward && R.calls[0].forward.msg === src && R.calls[0].forward.html === 'Q:in1' && R.calls[0].reuseAtts.map((a) => a.path).join() === 'mine.pdf' && R.calls[0].to === 'third@x.com', '23a: a failed forward is tried again as a forward, to the same person, each file once');
    let msg = ''; try { await R.retryOut(tt, { to: 'third@x.com', html: 'x', forward: true, fwdOf: 'gone' }); } catch (e) { msg = e.message; } ok(/nothing was sent/.test(msg) && R.calls.length === 1, '23a: the forwarded email is gone: nothing is sent, and it says so');
    await R.retryOut(tt, { to: 'c@x.com', cc: 'd@x.com', html: 'x', newEmail: true, exact: true, bcc: 'b@x.com', replyId: 'r1', auto: false, removed: ['z@x.com'] });
    // never twice: a second press, two presses at once, another PC (same fixed id), and again after it failed
    for (const [nm, x] of [['forward', { forward: true, fwdOf: 'in1' }], ['automatic', { auto: true }], ['documents request', { auto: true, docreq: true }], ['reply', {}]]) {
      const f = { kind: 'out', state: 'error', outId: 'o1', at: '2026-12-01T00:00:00Z', to: 'q@x.com', html: 'h', by: 'A', ...x }, t9 = { no: 'T', msgs: [src, f] }, c0 = R.calls.length; let said = 0;
      await Promise.all([1, 2].map(() => R.retryOut(t9, f).catch((e) => { said += /not sent twice/.test(e.message); }))); await R.retryOut(t9, f).catch((e) => { said += /not sent twice/.test(e.message); });
      const first = R.calls[c0].fixedId; ok(R.calls.length === c0 + 1 && said === 2 && first === 'o1_t1', '23a: Try again pressed three times sends one email – ' + nm);
      const r1 = t9.msgs[2]; r1.state = 'error'; await R.retryOut(t9, r1); ok(R.calls.length === c0 + 2 && R.calls[c0 + 1].fixedId === 'o1_t2' && R.calls[c0 + 1].retryOf === 'o1', '23a: a second try that failed too can be tried once more – ' + nm);
      let blocked = ''; await R.retryOut(t9, f).catch((e) => { blocked = e.message; }); ok(/not sent twice/.test(blocked), '23a: and the first failed email cannot start another – ' + nm); R.calls.length = c0;
    }
    let mg = ''; await R.retryOut({ no: 'T', mergedInto: 'T2', msgs: [src] }, { kind: 'out', outId: 'o5', to: 'q@x.com' }).catch((e) => { mg = e.message; }); ok(/merged into T2/.test(mg), '23a: a merged ticket sends nothing again – its target does');
    const tq = { no: 'T', msgs: [src, { kind: 'out', state: 'error', outId: 'o6', to: 'q@x.com', html: 'h' }, { kind: 'out', state: 'error', outId: 'o6_t1', retryOf: 'o6' }, { kind: 'out', state: 'error', outId: 'o6_t1', retryOf: 'o6' }] }, cq = R.calls.length; await R.retryOut(tq, tq.msgs[1]); ok(R.calls[cq].fixedId === 'o6_t2', '23a: the next try has the same id on every PC'); R.calls.length = cq;
    const mo = app.slice(app.indexOf("case 'msg.out': {"), app.indexOf("case 'out.status': {")); ok(mo.indexOf('x.outId === d.outId)) break;') > 0 && mo.indexOf('x.outId === d.outId)) break;') < mo.indexOf('Documents request ('), '23a: the same email written down by two PCs is one line');
    const RC = load(app, ['hasMailAddr', 'ticketHasEmail', 'replyCovered'], ''), fa = { kind: 'out', state: 'error', auto: true, at: '2026-12-01T00:00:00Z', to: 'q@x.com', html: 'h' };
    ok(/went out/.test(RC.replyCovered({ msgs: [fa, { ...fa, state: 'sent', at: '2026-12-02T00:00:00Z' }] }, fa)), '23a: an automatic email that went out on the second try is no longer "Not sent"');
    ok(R.calls[1].newEmail === true && R.calls[1].exact === true && R.calls[1].bcc === 'b@x.com' && R.calls[1].replyId === 'r1' && R.calls[1].removed.join() === 'z@x.com' && !R.calls[1].forward, '23a: a new email stays a new email on Try again (Bcc and removed people kept)');
  }
  ok((srv.match(/from\('mcc_(links|watch)'\)\.select\('request_no[^']*'\)\.order\('request_no'\)/g) || []).length === 4, '23a: the Info Desk lists are read page by page too');
  ok(/retryOut\(t, m\)/.test(app) && !/onclick: async \(\) => \{ await queueReply\(t, \{ to: m\.to/.test(app), '23a: the Try again button uses it');
}
// ===== STEP2-A START =====
// ---- 26 Dec 2026 (23b), area A: merges, the properties box, reminders, what counts as an answer, bulk changes. The real emit + reducer run here ----
{
  const has = (n) => { try { grab(app, n); return true; } catch { return false; } };
  // the real code with a small world around it; names the old code does not have are left out, so these tests fail by result there
  const world = () => {
    const names = ['PRESENCE_SINCE', 'PRES_STATES', 'CR_TAG', 'SMO_DOMAIN', 'isSmoAddr', 'mccStatusOnly', 'reopenKind', 'REOPEN_TEXT', 'lastAgentOut', 'isAutoSubject', 'normMid', 'threadKeys', 'setStatus', 'clearCR', 'agentGroupsOf', 'presenceOk', 'agentAway', 'applyOutState', 'finalOf', 'reopenFor', 'applyEv', 'emit',
      'BIZ_TZ', 'TZ_OFF', 'tzOff', 'bizParts', 'bizAt', 'bizDay0', 'nextStart', 'bizAdd', 'bizBetween', 'outlookAside', 'othersWait', 'answersTicket', 'replyWay', 'replyTime', 'msgsWithMerged', 'familyOf', 'mergeReopens', 'teamStarted', 'lastReplyAt', 'needsReply', 'NR_FROM', 'unanswered', 'noReplySaid', 'isDone', 'noReplyOpen', 'openT',
      'PORTAL_FINAL', 'isPortal', 'PENDING_REASONS', 'PR_CUSTOMER', 'PR_LEGACY', 'pendingReasonOf', 'PR_RULES', 'workDaysSince', 'remindersOf', 'pendingRestart', 'pendingStage', 'retriesOf', 'recipTokens', 'recipKey', 'recipText', 'ownMailbox', 'isOwnRecip', 'isAutoSubject', 'isAutomatedMail', 'isAutoIn', 'mailNorm', 'refusedOn', 'clientMails', 'replyAllOf'].filter((x, i, a) => has(x) && a.indexOf(x) === i);
    const W = new Function(`let NOW = ''; const setNow = (x) => { NOW = x; }; const nowIso = () => NOW; let SEQ = 0; const rand = () => String(++SEQ).padStart(6, '0'), me = () => 'Agent A', MACHINE = 'pc', toast = () => {}, canEOB = () => false, isPSP = () => false, scheduleRender = () => {}, FULL_FOLD_TYPES = new Set(), portalFollowMerge = () => {};
      const LOG = [], SB = { from: () => ({ insert: async (x) => { LOG.push(x); return { error: null }; } }) }, STORE = { events: new Map() };
      const DB = { tickets: new Map(), reqs: new Map(), ignored: new Map(), processed: new Set(), mids: new Set(), avail: {}, presence: {}, team: [], midTicket: new Map(), convTicket: new Map(), outState: new Map(), maxSeq: 0, settings: { general: { mailbox: 'chronic@sarwa.life' }, presence: { on: false }, agents: [], hours: { days: [0, 1, 2, 3, 4], start: 9, end: 17 } } };
      const dbApply = (e) => applyEv(DB, e);\n` + names.map((n) => grab(app, n)).join('\n') + '\nreturn { DB, LOG, setNow, ' + names.join(', ') + ' };')();
    let k = 0; W.ev = (type, t, d, ts, by = 'System') => W.applyEv(W.DB, { id: 'e' + (++k), ts, by, type, t, d });
    W.mk = (no, ts, x = {}) => W.ev('ticket.create', null, { no, subject: 'Request ' + no, status: 'Open', agent: '', requester: { email: 'c@client.example' }, createdAt: ts, ...x }, ts);
    W.in = (no, ts, x = {}) => W.ev('msg.in', no, { key: no + ts, date: ts, fromName: 'Client', fromEmail: 'c@client.example', to: 'chronic@sarwa.life', subject: 'Request', ...x }, ts);
    W.out = (no, ts, x = {}) => { const outId = 'o' + (++k); W.ev('msg.out', no, { outId, to: 'c@client.example', subject: 'RE: Request', html: 'answer ' + k, ...x }, ts, 'Agent A'); return outId; };
    W.st = (no, outId, status, ts) => W.ev('out.status', no, { outId, status, ...(status === 'sent' ? { sentAt: ts } : { error: 'refused' }) }, ts);
    W.g = (no) => W.DB.tickets.get(no); return W;
  };
  const T = (d, h = '10:00') => new Date('2026-12-' + String(d).padStart(2, '0') + 'T' + h + ':00+02:00').toISOString();
  const FIN = { Resolved: { status: 'Resolved' }, Closed: { status: 'Closed' }, Pending: { status: 'Pending', pendingReason: 'Missing documents' }, 'Waiting on provider': { status: 'Waiting on provider' } };
  // B: asked, answered and finished on 20 Dec. A: a new request on 21 Dec, nobody answered
  const two = (fin) => { const w = world(); w.mk('B', T(20)); w.in('B', T(20), { initial: true }); w.st('B', w.out('B', T(20, '11:00')), 'sent', T(20, '11:01')); w.ev('update', 'B', FIN[fin], T(20, '11:05'), 'Agent A'); w.mk('A', T(21)); w.in('A', T(21), { initial: true }); return w; };

  // A1
  for (const fin of Object.keys(FIN)) {
    const w = two(fin); w.setNow(T(21, '12:00')); await w.emit('merge', 'A', { into: 'B' }); const b = w.g('B');
    ok(b.status === 'Open' && b.custResp && b.custResp.from === fin && b.tags.includes('customer_response') && w.needsReply(b) && w.g('A').status === 'Closed', '23b A1: a merge with an unanswered client message reopens a ticket that was ' + fin + ', marked customer_response');
    const o = two(fin); o.ev('merge', 'A', { into: 'B' }, T(21, '12:00'), 'Agent A'); const c = o.g('B');
    ok(c.status === fin && !c.custResp && c.lastIn === T(20) && !(c.tags || []).length && c.mergedFrom.join() === 'A', '23b A1: an old merge event (without the new field) into a ' + fin + ' ticket folds as before');
    const srv = two(fin); srv.ev('merge', 'A', { into: 'B', auto: true, why: 'same file', reopen: true }, T(21, '12:00')); ok(srv.g('B').status === 'Open' && !!srv.g('B').custResp, '23b A1: the automatic merge with reopen: true does the same (' + fin + ')');
  }
  { const w = two('Resolved'); w.st('A', w.out('A', T(21, '11:00')), 'sent', T(21, '11:01')); w.setNow(T(21, '12:00')); await w.emit('merge', 'A', { into: 'B' });
    ok(w.g('B').status === 'Resolved' && !('reopen' in w.LOG[0].d), '23b A1: the merged ticket was answered: the target stays finished');
    const v = two('Resolved'); v.st('A', v.out('A', T(21, '11:00')), 'error', T(21, '11:01')); v.setNow(T(21, '12:00')); await v.emit('merge', 'A', { into: 'B' }); ok(v.g('B').status === 'Open', '23b A1: its only reply failed: that is no answer, the target opens');
    const u = two('Resolved'); u.ev('update', 'A', { status: 'Resolved', _noReplyWhy: 'Answered by phone', _noReplyAt: T(21, '11:30') }, T(21, '11:30'), 'Agent A'); u.setNow(T(21, '12:00')); await u.emit('merge', 'A', { into: 'B' }); ok(u.g('B').status === 'Resolved', '23b A1: somebody said why no reply was needed: the target stays finished');
    const p = two('Resolved'); p.st('B', p.out('B', T(21, '11:00')), 'sent', T(21, '11:01')); p.setNow(T(21, '12:00')); await p.emit('merge', 'A', { into: 'B' }); ok(p.g('B').status === 'Resolved', '23b A1: the target answered after that message: it stays finished'); }

  // A3: the reducer, then the importer
  { const mkA = () => { const w = two('Resolved'); w.st('A', w.out('A', T(21, '11:00')), 'sent', T(21, '11:01')); w.ev('merge', 'A', { into: 'B' }, T(21, '12:00')); return w; };
    const w = mkA(); w.in('A', T(21, '13:00'), { mergeAware: true });
    ok(w.g('A').status === 'Closed' && !w.g('A').custResp && w.g('B').status === 'Open' && !!w.g('B').custResp && w.needsReply(w.g('B')) && !!w.unanswered(w.g('B')), '23b A3: a client message that lands on a merged ticket marks the ticket it was merged into; the merged one stays closed');
    const a = mkA(); a.in('A', T(21, '13:00'), { mergeAware: true, automated: true }); ok(a.g('B').status === 'Resolved' && a.g('A').status === 'Closed', '23b A3: an automatic message reopens nothing');
    const o = mkA(); o.in('A', T(21, '13:00')); ok(o.g('A').status === 'Open' && o.g('A').mergedInto === 'B' && o.g('B').status === 'Resolved' && !o.g('B').custResp, '23b A3: an old message event (without the new field) folds as before'); }
  { const run = async () => { const w = two('Resolved'); w.mk('C', T(19)); const sent = []; let first = true;
      const f = new Function('w', 'sent', 'onSave', `const DB = w.DB, FS = { file: async () => ({ arrayBuffer: async () => new ArrayBuffer(1) }) }, parseEml = () => ({ subject: 'RE: Request', fromEmail: 'c@client.example', fromName: 'C', date: '${T(21, '13:00')}', messageId: '<n1>' }), flatten = () => ({ atts: [], bodies: ['x'] }), outlookInline = () => {}, classify = () => ({}), halfTicket = () => null, isAutomatedMail = () => false, isAutoIn = () => false,
        findThread = () => ({ t: DB.tickets.get('A'), how: 'reply chain' }), buildMsgIn = async () => { onSave(); return { key: 'k', date: '${T(21, '13:00')}' }; }, loadEvents = async () => 1, catchUp = () => {}, cloudAuto = () => {}, autoEOB = async (no) => { sent.push('eob ' + no); }, emit = async (type, no, d) => { sent.push(type + ' ' + no + ' ' + !!d.mergeAware); return {}; };\n` + grab(app, 'familyOf') + '\n' + (has('finalOf') ? grab(app, 'finalOf') + '\n' : '') + grab(app, 'importFile') + '\nreturn importFile;')(w, sent, () => { if (first) { first = false; w.ev('merge', 'A', { into: 'B' }, T(21, '12:59')); w.ev('merge', 'B', { into: 'C' }, T(21, '12:59')); } });
      await f('inbox/x.eml', { receivedAt: T(21, '13:00'), dir: 'in', meta: {} }); return sent.join(' | '); };
    const r = await run().catch((e) => e.message); ok(r === 'msg.in C true | eob C', '23b A3: the ticket is merged while the files are saved (A into B into C): the email is stored on C (' + r + ')'); }

  // A4
  { const w = world(); for (const [no, d] of [['A', 18], ['B', 19], ['C', 20]]) { w.mk(no, T(d)); w.in(no, T(d), { initial: true, cc: 'boss-' + no.toLowerCase() + '@client.example' }); }
    const oid = w.out('A', T(18, '12:00')); w.ev('merge', 'A', { into: 'B' }, T(20, '12:00')); w.ev('merge', 'B', { into: 'C' }, T(20, '12:01'));
    ok(/boss-a@/.test(w.replyAllOf(w.g('C')).cc) && /boss-b@/.test(w.replyAllOf(w.g('C')).cc), '23b A4: A into B, B into C: Reply All on C keeps the people of A in copy');
    w.ev('msg.out', 'B', { outId: oid + '_t1', retryOf: oid, to: 'x@y.example' }, T(20, '13:00')); ok(w.retriesOf(w.g('C'), { outId: 'zz', retryOf: oid }).length === 1 && w.retriesOf(w.g('B'), w.g('A').msgs[1]).length === 1, '23b A4: a second try is found through two merges (never sent twice)');
    w.g('A').mergedFrom.push('C'); ok(has('familyOf') && w.familyOf(w.g('C')).map((x) => x.no).join() === 'C,B,A', '23b A4: a loop in the data never hangs');
    ok(/for \(const st of familyOf\(t\)\.slice\(1\)\) all\.push/.test(app) && !/\[t, \.\.\.\(t\.mergedFrom \|\| \[\]\)\.map/.test(app), '23b A4: the conversation, the duplicate check and Forward read every level too'); }

  // A5: reminders that never went out
  { const day = (n) => new Date(Date.now() - n * 864e5).toISOString();
    const pend = (s1, s2) => { const w = world(); w.mk('P', day(40)); w.in('P', day(40), { initial: true }); w.ev('update', 'P', FIN.Pending, day(39), 'Agent A'); w.st('P', w.out('P', day(30), { reminder: true }), s1, day(30)); w.st('P', w.out('P', day(22), { reminder: true }), s2, day(22)); return w; };
    ok(pend('sent', 'sent').pendingStage(pend('sent', 'sent').g('P')) === 'close', '23b A5: two reminders that went out: the ticket may close by itself, as before');
    for (const [a, b, want] of [['error', 'error', 'remind1'], ['sent', 'error', 'remind2'], ['cancelled', 'sent', 'remind2'], ['dead', 'dead', 'remind1']]) { const w = pend(a, b), g = w.pendingStage(w.g('P')); ok(g === want && w.g('P').status === 'Pending' && w.g('P').remindersSent === 2, '23b A5: reminders ' + a + ' + ' + b + ': never closed, "' + want + '" is due (' + g + ')'); }
    const calls = []; const R = new Function('calls', 'const DB = { tickets: new Map() }, quoteOf = () => "", queueReply = async (t, o) => { calls.push(o); };\n' + ['familyOf', 'retriesOf', 'retryLive', 'RETRYING', 'retryOut', 'retryOutNow'].filter(has).map((n) => grab(app, n)).join('\n') + '\nreturn retryOut;')(calls);
    await R({ no: 'P', msgs: [] }, { kind: 'out', outId: 'r1', state: 'error', reminder: true, to: 'a@b.example', html: 'x' }); await R({ no: 'P', msgs: [] }, { kind: 'out', outId: 'r2', state: 'error', to: 'a@b.example', html: 'x' }); ok(calls[0].reminder === true && !('reminder' in calls[1]), '23b A5: Try again on a reminder is a reminder; on a reply it is not');

    // A6
    const w = world(); w.mk('Q', day(40)); w.in('Q', day(40), { initial: true }); w.ev('update', 'Q', { status: 'Pending', pendingReason: 'Awaiting medical team decision' }, day(39), 'Agent A'); w.setNow(day(1)); await w.emit('update', 'Q', { status: 'Pending', pendingReason: 'Missing documents' });
    ok(w.g('Q').pendingSince === day(1).slice(0, 10) + w.g('Q').pendingSince.slice(10) && Math.abs(Date.parse(w.g('Q').pendingSince) - Date.now() + 864e5) < 6e4 && w.g('Q').remindersSent === 0 && w.pendingStage(w.g('Q')) === '', '23b A6: another pending reason starts a new waiting period: no reminder is due at once');
    const s = w.g('Q').pendingSince; w.setNow(new Date().toISOString()); await w.emit('update', 'Q', { status: 'Pending', pendingReason: 'Missing documents', _pendingNote: 'x' }); ok(w.g('Q').pendingSince === s, '23b A6: the same reason saved again changes nothing');
    const o = world(); o.mk('Q', day(40)); o.ev('update', 'Q', { status: 'Pending', pendingReason: 'Awaiting medical team decision' }, day(39)); o.ev('update', 'Q', { pendingReason: 'Missing documents' }, day(20)); ok(o.g('Q').pendingSince === day(39).slice(0, 10) + o.g('Q').pendingSince.slice(10) && !o.g('Q').remindersSent, '23b A6: an old change of reason folds as before'); }
  { const sql = fs.readdirSync(path.join(root, 'supabase/migrations')).filter((x) => /failed_replies_do_not_close/.test(x)).map((x) => fs.readFileSync(path.join(root, 'supabase/migrations', x), 'utf8')).join('').replace(/--.*$/gm, ''), bal = (x) => { let d = 0; for (const c of x.replace(/'[^']*'/g, '')) { if (c === '(') d++; if (c === ')' && --d < 0) return false; } return d === 0; };
    const g = sql.slice(sql.indexOf('events_close_guard'), sql.indexOf('answered_due')), a = sql.slice(sql.indexOf('answered_due'));
    ok(/in \('error', 'cancelled', 'dead'\)/.test(g) && /v_n < 2/.test(g) && /auth\.uid\(\) is not null/.test(g) && /role in \('admin', 'supervisor'\)/.test(g) && /_pendingSince/.test(g), '23b A5 (database): a failed reminder does not count; who may close is unchanged');
    ok(/in \('error', 'cancelled', 'dead'\)/.test(a) && /g\.reopen and g\.ts > st\.ts/.test(a) && /mergeAware/.test(a) && /st\.ts < '2026-12-27 00:00:00\+02'/.test(a) && /revoke all on function public\.answered_due\(timestamptz, int\) from public, anon, authenticated;/.test(a) && bal(sql) && !/\b(delete|truncate|drop|insert|alter)\b/i.test(sql), '23b A5 (database): an Answered ticket whose reply failed, or that a merge reopened, does not close itself; nothing is deleted'); }

  // A7 / A8
  { const c = (x, o = {}) => { const w = world(); w.mk('T', T(20), o); w.in('T', T(20), { initial: true }); for (const m of x) typeof m === 'string' ? w.in('T', m, { fromEmail: 'smo@healpath.care' }) : w.out('T', m.at, m); return { w, t: w.g('T') }; };
    for (const [nm, m] of [['a forward', { at: T(20, '11:00'), forward: true, to: 'third@x.example' }], ['a new email to somebody else', { at: T(20, '11:00'), newEmail: true, exact: true, to: 'third@x.example' }], ['an email only to SMO', { at: T(20, '11:00'), to: 'smo@healpath.care' }]]) { const { w, t } = c([m]); ok(w.needsReply(t) && !!w.unanswered(t), '23b A7: ' + nm + ' is not the answer to the client (Unresolved, and "No reply was sent" is asked)'); }
    { const { w, t } = c([{ at: T(20, '11:00') }]); ok(!w.needsReply(t) && !w.unanswered(t), '23b A7: a reply to the client is'); }
    { const { w, t } = c([{ at: T(20, '11:00') }, T(20, '12:00')]); ok(w.needsReply(t), '23b A7: SMO wrote after our reply: something to do'); w.out('T', T(20, '13:00'), { to: 'smo@healpath.care' }); ok(!w.needsReply(t), '23b A7: and our answer to SMO settles that (the client already had a reply)'); }
    { const w = world(); w.mk('N', T(20), { source: 'outbound' }); w.out('N', T(20), { newEmail: true, exact: true, to: 'p@x.example' }); ok(!w.needsReply(w.g('N')), '23b A7: a ticket the team started waits for the other side, it does not "need our reply"'); w.in('N', T(21), {}); ok(w.needsReply(w.g('N')), '23b A7: until they write back'); }
    // finished before the new rule: never back in "Finished without a reply"; finished after it: shown
    const old = c([{ at: T(20, '11:00'), forward: true, to: 'third@x.example' }]), day = 864e5, rd = Date.now; try {
      Date.now = () => Date.parse(T(29)); old.w.ev('update', 'T', { status: 'Resolved' }, T(24)); ok(!old.w.noReplyOpen(old.t), '23b A7: a ticket answered before 27 Dec does not come back into "Finished without a reply"');
      old.w.ev('update', 'T', { status: 'Closed' }, T(28)); ok(!old.w.noReplyOpen(old.t), '23b A7: also not when it closes by itself after 27 Dec');
      const nw = c([{ at: T(20, '11:00'), forward: true, to: 'third@x.example' }]); nw.w.ev('update', 'T', { status: 'Resolved' }, T(28)); ok(nw.w.noReplyOpen(nw.t), '23b A7: one finished from 27 Dec on with only a forward is in the list'); } finally { Date.now = rd; }
    const line = (app.match(/\n  responded: \{ label: 'Provider responded', f: (t => [^\n]*) \},\n/) || [])[1], q = (t, w) => new Function('openT', 'needsReply', 'return ' + line)(w.openT, w.needsReply)(t);
    { const { w, t } = c([]); w.in('T', T(20, '12:00')); w.st('T', w.out('T', T(20, '13:00')), 'error', T(20, '13:01')); ok(!!q(t, w), '23b A8: "Provider responded" keeps a ticket whose reply failed');
      const x = world(); x.mk('W', T(20), { waThread: true }); x.in('W', T(20), { wa: true, initial: true }); x.in('W', T(20, '11:00'), { wa: true }); x.ev('msg.sms', 'W', { to: '0100', channel: 'whatsapp', state: 'Sent', waReply: true, text: 'x' }, T(20, '12:00'), 'Agent A'); ok(!q(x.g('W'), x), '23b A8: and drops one answered by WhatsApp'); } }

  // A2
  { const S = has('sideChanges') ? load(app, ['sideChanges']).sideChanges : (b, n, base, live) => ({ ch: Object.fromEntries(Object.keys(n).filter((k) => n[k] !== (live[k] || '')).map((k) => [k, n[k]])), clash: [] });   // the old comparison: boxes against the ticket now
    const drawn = { status: 'Open', agent: '', type: 'Inquiry' }, live = { status: 'Pending', agent: 'Agent B', type: 'Inquiry' };
    const a = S(drawn, { ...drawn, type: 'Renewal' }, drawn, live); ok(JSON.stringify(a) === '{"ch":{"type":"Renewal"},"clash":[]}', "23b A2: Update saves only what the agent changed – a colleague's status and agent stay");
    const b = S(drawn, { ...drawn, agent: 'Agent A', type: 'Renewal' }, drawn, live); ok(JSON.stringify(b) === '{"ch":{"type":"Renewal"},"clash":["agent"]}', '23b A2: the same field changed by a colleague is not overwritten, the agent is told');
    ok(JSON.stringify(S(drawn, { ...drawn, agent: 'Agent B' }, drawn, live)) === '{"ch":{},"clash":[]}', '23b A2: both chose the same: nothing to do');
    ok(JSON.stringify(S({ agent: '' }, { agent: '' }, { agent: 'Left the team' }, { agent: 'Left the team' })) === '{"ch":{},"clash":[]}', '23b A2: an agent who is not in the list any more is not wiped by Update');
    ok(/sideChanges\(before, vals, base, live\(\)\)/.test(app) && /before = read\(\);\n  \}/.test(app), '23b A2: the Update button uses it'); }

  // A9: the real Close dialog on three tickets, the second one refused
  { const tick = async (fnName, refuse) => { const did = [], LIST = { sel: new Set(['1', '2', '3']) }, dlg = []; const el = (tag, a, ...k) => ({ tag, a: a || {}, k, value: 'Other' });
      const f = new Function('did', 'LIST', 'dlg', 'el', 'refuse', `const canClose = () => true, DB = { tickets: new Map() }, unanswered = () => null, noReplySaid = () => false, opt = (x) => x, toast = (m) => dlg.push({ toast: m }), closeDialog = () => {}, openDialog = (t, b, a) => dlg.push({ t, b, a }), afterDone = () => {}, scheduleRender = () => {}, me = () => 'S', noReplyFields = () => ({}), emit = async (ty, no) => { if (refuse.includes(no)) throw new Error('EOB approval required'); did.push(no); };\n` + ['CLOSE_REASONS', 'bulkEach', 'bulkDone', 'closeTicketDialog'].filter(has).map((n) => grab(app, n)).join('\n') + '\nreturn closeTicketDialog;')(did, LIST, dlg, el, refuse);
      f(null, ['1', '2', '3']); const btn = dlg[0].a[1]; await btn.a.onclick({ target: {} }); return { did: did.join(), sel: [...LIST.sel].join(), last: dlg[dlg.length - 1] }; };
    const r = await tick('close', ['2']); ok(r.did === '1,3' && r.sel === '2' && /1 of 3 tickets not changed/.test(r.last.t || '') && /EOB approval required/.test(JSON.stringify(r.last.b)), '23b A9: one refused ticket does not stop the others; it is named with the reason and stays selected');
    const s = await tick('close', []); ok(s.did === '1,2,3' && s.sel === '' && /3 ticket\(s\) closed/.test(s.last.toast || ''), '23b A9: all changed: one short message');
    const bb = app.slice(app.indexOf('function bulkBar()'), app.indexOf('function drawFilters()')); ok(!/for \(const no of sel\)/.test(bb) && (bb.match(/bulkEach\(sel, /g) || []).length === 4, '23b A9: status, pending, priority, agent, group, folder and tag in bulk work the same way'); }
}
// ===== STEP2-A END =====

// ===== STEP2-B START =====
{ // 23b (26 Dec 2026): the server side of a reply, a merge and a WhatsApp message – the REAL server code runs against a small in-memory database
  const { stripTypeScriptTypes } = await import('node:module');
  // a small stand-in for the database client: filters (also d->>key), insert / update / upsert / delete, unique keys, files; fail(op) makes one write fail
  const mkDb = (T, H = {}) => {
    const col = (r, c) => { const p = c.split(/->>?/); let v = r[p[0]]; for (const k of p.slice(1)) v = v == null ? undefined : v[k]; return v == null ? null : c.includes('->>') && typeof v !== 'object' ? String(v) : v; };
    const cmp = (a, b) => { const x = Date.parse(a), y = Date.parse(b); return typeof a === 'string' && /^\d{4}-/.test(a) && !isNaN(x) && !isNaN(y) ? x - y : a < b ? -1 : a > b ? 1 : 0; };
    const one = (s) => { const m = /^([^.]+)\.(eq|is|lt|lte|gte|gt)\.(.*)$/.exec(s); return (r) => { const v = col(r, m[1]); if (m[2] === 'eq') return String(v) === m[3]; if (m[2] === 'is') return String(v) === m[3]; if (v == null) return false; const c = cmp(v, m[3]); return m[2] === 'lt' ? c < 0 : m[2] === 'lte' ? c <= 0 : m[2] === 'gt' ? c > 0 : c >= 0; }; };
    const or = (s) => { const P = []; let d = 0, x = ''; for (const c of s) { if (c === '(') d++; if (c === ')') d--; if (c === ',' && !d) { P.push(x); x = ''; } else x += c; } P.push(x); const F = P.map((p) => /^and\(/.test(p) ? p.slice(4, -1).split(',').map(one) : [one(p)]); return (r) => F.some((L) => L.every((f) => f(r))); };
    const UK = { events: 'id', wa_inbox: 'msg_id', wa_thread: 'phone', wa_outbox: 'ref', portal_state: 'key', dlv_case_wa: 'case_id' }; let seq = 1000;
    const from = (t) => {
      const rows = T[t] || (T[t] = []), F = [], q = {}; let op = 'select', val = null, ord = [], lim = 1e9, mode = '', head = false, sel = false;
      const add = (f) => { F.push(f); return q; };
      Object.assign(q, { select: (c, o) => { sel = true; if (o && o.head) head = true; return q; }, insert: (v) => { op = 'insert'; val = v; return q; }, update: (v) => { op = 'update'; val = v; return q; }, upsert: (v) => { op = 'upsert'; val = v; return q; }, delete: () => { op = 'delete'; return q; },
        eq: (c, v) => add((r) => String(col(r, c)) === String(v)), neq: (c, v) => add((r) => String(col(r, c)) !== String(v)), in: (c, L) => add((r) => L.map(String).includes(String(col(r, c)))), is: (c, v) => add((r) => col(r, c) === v),
        not: (c, o, v) => add((r) => o === 'is' ? col(r, c) !== v : !v.slice(1, -1).split(',').includes(String(col(r, c)))), or: (s) => add(or(s)), gt: (c, v) => add((r) => col(r, c) != null && cmp(col(r, c), v) > 0), gte: (c, v) => add((r) => col(r, c) != null && cmp(col(r, c), v) >= 0),
        lt: (c, v) => add((r) => col(r, c) != null && cmp(col(r, c), v) < 0), lte: (c, v) => add((r) => col(r, c) != null && cmp(col(r, c), v) <= 0), order: (c, o) => { ord.push([c, !(o && o.ascending === false)]); return q; }, limit: (n) => { lim = n; return q; },
        maybeSingle: () => { mode = 'maybe'; return q; }, single: () => { mode = 'one'; return q; } });
      const run = () => {
        const why = H.fail && H.fail({ t, op, val }); if (why) return { data: null, error: { message: why } };
        let out;
        if (op === 'insert' || op === 'upsert') { out = [];
          for (const v of [].concat(val)) { const k = UK[t], had = k && v[k] != null && rows.find((r) => r[k] === v[k]); if (had && op === 'insert') return { data: null, error: { message: 'duplicate key value violates unique constraint' } };
            if (had) { Object.assign(had, structuredClone(v)); out.push(had); } else { const n = { id: ++seq, created_at: new Date().toISOString(), inserted_at: new Date().toISOString(), ...(t === 'wa_outbox' ? { status: 'queued', tries: 0 } : {}), ...structuredClone(v) }; rows.push(n); out.push(n); } } }
        else { out = rows.filter((r) => F.every((f) => f(r))); if (op === 'update') for (const r of out) Object.assign(r, structuredClone(val)); if (op === 'delete') for (const r of out) rows.splice(rows.indexOf(r), 1);
          for (const [c, up] of [...ord].reverse()) out = [...out].sort((a, b) => (up ? 1 : -1) * cmp(col(a, c), col(b, c))); }
        const count = out.length; out = structuredClone(out.slice(0, lim)); if (head) return { data: null, error: null, count };
        return { data: mode ? out[0] || null : op === 'select' || sel ? out : null, error: null, count };
      };
      q.then = (a, b) => Promise.resolve().then(run).then(a, b); q.catch = (b) => q.then((x) => x, b); return q;
    };
    let tno = 900; const files = H.files || (H.files = new Map());
    return { from, rpc: async (n) => n === 'portal_next_ticket' ? { data: { no: 'CHR-' + (++tno), seq: tno }, error: null } : { data: true, error: null },
      storage: { from: () => ({ upload: async (p, b) => { if (H.noSave && H.noSave()) return { error: { message: 'storage is busy' } }; files.set(p, b); return { error: null }; }, download: async (p) => files.has(p) ? { data: { arrayBuffer: async () => new Uint8Array(files.get(p)).buffer }, error: null } : { data: null, error: { message: 'no file' } }, remove: async () => ({ data: [] }), createSignedUrl: async () => ({ data: { signedUrl: 'x' } }) }) } };
  };
  // the whole server file, as it is written, with that database in place of the real one
  const server = (file, names, T, H = {}) => {
    let src = fs.readFileSync(path.join(root, 'supabase/functions/' + file + '/index.ts'), 'utf8').replace(/\r\n/g, '\n').replace('constructor(public status: number, msg: string) { super(msg); }', 'constructor(status, msg) { super(msg); this.status = status; }').replace(/^import .*$/gm, '');
    const js = stripTypeScriptTypes(src).replace(/^export /gm, '');
    const Deno = { env: { get: () => 'x' }, serve: (f) => { H.serve = f; } };
    return new Function('createClient', 'Deno', 'pullMatch', 'pullHave', 'setTimeout', 'console', js + '\nreturn {' + names.map((n) => n + ': typeof ' + n + ' === "undefined" ? null : ' + n).join(',') + '};')(() => mkDb(T, H), Deno, null, null, (f) => { f(); return 0; }, { ...console, warn: () => {} });
  };
  const Tm = (m) => new Date(Date.parse('2026-12-20T08:00:00.000Z') + m * 60000).toISOString();
  let n = 0; const E = (type, t, d, at, actor = 'Someone') => ({ id: 'e' + String(++n).padStart(4, '0'), ts: at, inserted_at: at, actor, type, t, d });
  // the app's own reducer, to see what the ticket really becomes
  const A = load(app, ['PRESENCE_SINCE', 'PRES_STATES', 'CR_TAG', 'SMO_DOMAIN', 'isSmoAddr', 'mccStatusOnly', 'reopenKind', 'REOPEN_TEXT', 'lastAgentOut', 'isAutoSubject', 'normMid', 'threadKeys', 'setStatus', 'clearCR', 'agentGroupsOf', 'presenceOk', 'agentAway', 'applyOutState', 'finalOf', 'reopenFor', 'DOCREQ_STAGE', 'attKey', 'portalFollowMerge', 'portalApplyStatus', 'applyEv'].filter((x) => { try { grab(app, x); return true; } catch { return false; } }), 'const fmtDate = (x) => String(x), portalWhy = (x) => String(x || "");\n');
  const fold = (T) => { const S = { tickets: new Map(), reqs: new Map(), ignored: new Map(), processed: new Set(), mids: new Set(), avail: {}, presence: {}, team: [], midTicket: new Map(), convTicket: new Map(), outState: new Map(), maxSeq: 0, settings: { general: { mailbox: 'chronic@sarwa.life' }, presence: {}, agentGroups: {}, agents: [] } };
    for (const e of [...T.events].sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0))) A.applyEv(S, { ...e, by: e.actor }); return S.tickets; };
  const notes = (T, t) => T.events.filter((e) => e.t === t && e.type === 'note').map((e) => e.d.html).join('\n');

  // ---- B1: the portal confirms after the client wrote ----
  const mail = (o = {}) => ({ key: 'k' + (++n), fromEmail: 'client@example.com', subject: 'Re: request', text: 'here is the missing paper', ...o });
  const confirm = async ({ msgs = [], more = [], status = 'Resolved', job = {}, other } = {}) => {
    const T = { events: [E('ticket.create', 'CHR-1', { no: 'CHR-1', source: 'portal', status: 'Open', tags: ['portal'], portal: { requestId: '77' } }, Tm(0)), E('portal.queued', 'CHR-1', { jobId: 'pd_1', decision: 'Approved', text: 'Approved for 3 months, thank you' }, Tm(60), 'Agent A'), ...msgs, ...more], portal_links: [{ request_id: '77', ticket: 'CHR-1' }], portal_outbox: [] };
    const j = { id: 'pd_1', ticket: 'CHR-1', request_id: '77', created_at: Tm(60), job: { agent: 'Agent A', decision: 'Approved', text: 'Approved for 3 months, thank you', attachmentNames: ['letter.pdf'], ticketUpdate: { decision: 'Approved', status }, ...job } };
    T.portal_outbox.push(j); if (other) T.portal_outbox.push(other);
    const P = server('portal', ['recordSent'], T); await P.recordSent(j, T.portal_links[0], { status_code: 4, status_name: 'Approved' }, 200);
    if (other) await P.recordSent(other, T.portal_links[0], { status_code: 4, status_name: 'Approved' }, 200);
    const t = fold(T).get('CHR-1'); return { T, t, st: t.status, tag: (t.tags || []).includes('customer_response'), cr: t.custResp, sent: T.events.some((e) => e.type === 'portal.status' && e.d.status === 'sent') };
  };
  const wrote = (at, o, saved = at) => ({ ...E('msg.in', 'CHR-1', mail({ date: at, ...o }), saved), inserted_at: saved });
  const b1 = await confirm({ msgs: [wrote(Tm(70))] });
  ok(b1.st === 'Open' && b1.tag && b1.cr && b1.sent && b1.t.decision === 'Approved' && (b1.t.tags || []).includes('portal') && /stays <b>Open<\/b>/.test(notes(b1.T, 'CHR-1')), '23b: B1 the client wrote after the decision was queued → the portal confirmation is recorded, the ticket stays Open with customer_response (' + b1.st + ', tag ' + b1.tag + ')');
  const b1p = await confirm({ msgs: [wrote(Tm(70), { wa: true, fromEmail: '' })], status: 'Pending' });
  ok(b1p.st === 'Open' && b1p.tag, '23b: B1 the same for a WhatsApp of the member and for a "Pending" decision (' + b1p.st + ')');
  ok((await confirm({ msgs: [wrote(Tm(40))] })).st === 'Resolved', '23b: B1 a message that was there before the decision → Answered, as before');
  const late = await confirm({ msgs: [wrote(Tm(55), {}, Tm(70))] });
  ok(late.st === 'Open' && late.tag, '23b: B1 an email written before the decision but handed over after it (nobody had seen it) keeps the ticket Open');
  const autoM = await Promise.all([{ automated: true }, { subject: 'Automatic reply: request' }, { subject: 'Undeliverable: request' }, { noReopen: true, mcc: true }, { fromEmail: 'chronic@sarwa.life' }, { historical: true }].map(async (o) => (await confirm({ msgs: [wrote(Tm(70), o)] })).st));
  ok(autoM.every((x) => x === 'Resolved'), '23b: B1 out-of-office, delivery failure, status-only and own mail do not keep it open (' + autoM.join() + ')');
  const echo = await confirm({ msgs: [wrote(Tm(70), { portal: true, fromEmail: '', text: 'Approved for 3 months,  thank you', atts: [{ name: 'letter.pdf', path: 'x' }] })] });
  const echo2 = await confirm({ msgs: [wrote(Tm(70), { portal: true, fromEmail: '', text: 'Approved for 3 months, thank you\n\nbut the dose is wrong' })] });
  ok(echo.st === 'Resolved' && echo2.st === 'Open', '23b: B1 the portal showing our own reply back is not a client message; with real words after it, it is (' + echo.st + ', ' + echo2.st + ')');
  const two = await confirm({ msgs: [wrote(Tm(70))], more: [E('portal.queued', 'CHR-1', { jobId: 'pd_2', decision: 'Approved', text: 'Second answer' }, Tm(80), 'Agent A')], other: { id: 'pd_2', ticket: 'CHR-1', request_id: '77', created_at: Tm(80), job: { agent: 'Agent A', decision: 'Approved', text: 'Second answer', ticketUpdate: { status: 'Resolved' } } } });
  ok(two.st === 'Resolved' && !two.tag && two.T.events.filter((e) => e.type === 'update' && e.d.status).length === 1, '23b: B1 two decisions queued: only the one written after the client\'s message sets Answered');
  const setAfter = await confirm({ msgs: [wrote(Tm(70))], more: [E('update', 'CHR-1', { status: 'Resolved' }, Tm(75), 'Agent A')] });
  ok(setAfter.st === 'Resolved' && !setAfter.tag, '23b: B1 a person who set the status after reading the message keeps the last word');

  // ---- B2: the automatic merge into a ticket that is not open ----
  const FILE = new Uint8Array(30000).fill(7), att = (p) => [{ name: 'rx.pdf', size: 30000, path: p, mime: 'application/pdf' }];
  const dedupe = async ({ target = 'Resolved', fresh = {}, first = {}, extra = [], outbox = [] } = {}) => {
    const now = Date.now(), at = (m) => new Date(now + m * 60000).toISOString(), H = { files: new Map([['a', FILE], ['b', FILE]]) };
    const T = { portal_state: [{ key: 'dedupe', value: { since: at(-5000) } }], portal_outbox: outbox, events: [
      E('ticket.create', 'CHR-1', { no: 'CHR-1', member: '53911657', status: 'Open', source: 'email', tags: [] }, at(-1500)), E('msg.in', 'CHR-1', mail({ initial: true, mid: '<m1@x>', subject: 'Request', text: 'please approve', date: at(-1500), atts: att('a'), ...first }), at(-1500)),
      ...(target === 'Open' ? [] : [E('update', 'CHR-1', { status: target }, at(-1400), 'Agent A')]),
      E('ticket.create', 'CHR-2', { no: 'CHR-2', member: '53911657', status: 'Open', source: 'email', tags: [] }, at(-10)), E('msg.in', 'CHR-2', mail({ initial: true, mid: '<m2@x>', subject: 'Request again', text: 'any news? also add a new item', date: at(-10), atts: att('b'), ...fresh }), at(-10)), ...extra.map((f) => f(at))] };
    const P = server('portal', ['dedupe', 'ticketStatusOf'], T, H); const merged = await P.dedupe(now); const mg = T.events.find((e) => e.type === 'merge');
    return { merged, d: mg && mg.d, T, srv: await P.ticketStatusOf('CHR-1'), app: fold(T).get('CHR-1').status, P };
  };
  for (const target of ['Resolved', 'Closed', 'Pending']) { const r = await dedupe({ target }); ok(r.merged === 1 && r.d.into === 'CHR-1' && r.d.auto === true && r.d.reopen === true && r.srv === 'Open' && r.app === 'Open' && /open again/.test(notes(r.T, 'CHR-1')), '23b: B2 a new request merged into a ' + target + ' ticket opens it again (reopen on the merge; the server and the app both see Open: ' + r.srv + ', ' + r.app + ')'); }
  const twice = [await dedupe({ first: { mid: '<same@x>' }, fresh: { mid: '<SAME@x>' } }), await dedupe({ first: { mid: '', date: new Date(Date.now() - 12 * 60000).toISOString() }, fresh: { mid: '', subject: 'Request', text: 'please  approve' } })];
  ok(twice.every((r) => r.merged === 1 && !('reopen' in r.d) && r.app === 'Resolved' && r.srv === 'Resolved'), '23b: B2 the same email delivered twice (same Message-ID, or same sender, text and files within minutes) does not open it');
  ok(!('reopen' in (await dedupe({ target: 'Open' })).d) && !('reopen' in (await dedupe({ fresh: { automated: true } })).d) && !('reopen' in (await dedupe({ extra: [(at) => E('update', 'CHR-2', { status: 'Closed' }, at(-5), 'Agent A')] })).d), '23b: B2 an open target, automatic mail, or a ticket a person already closed → a plain merge as before');
  ok((await dedupe({ target: 'Open', outbox: [{ id: 'pd_9', ticket: 'CHR-1', status: 'queued' }] })).d.reopen === true, '23b: B2 a target whose decision is still on its way to the portal counts as not open (the confirmation would hide the new request)');
  { const T = { events: [E('ticket.create', 'CHR-1', { status: 'Open' }, Tm(0)), E('update', 'CHR-1', { status: 'Resolved' }, Tm(5)), E('merge', 'CHR-2', { into: 'CHR-1', reopen: true }, Tm(9))] }, P = server('portal', ['ticketStatusOf'], T);
    const a = await P.ticketStatusOf('CHR-1'); T.events.push(E('update', 'CHR-1', { status: 'Resolved' }, Tm(20))); const b = await P.ticketStatusOf('CHR-1'); T.events = [E('update', 'CHR-1', { status: 'Resolved' }, Tm(5)), E('merge', 'CHR-2', { into: 'CHR-1' }, Tm(9))];
    ok(a === 'Open' && b === 'Resolved' && (await P.ticketStatusOf('CHR-1')) === 'Resolved', '23b: B2 a person\'s merge that opened the ticket is not closed by the auto-close; a later answer counts; an old merge changes nothing'); }

  // ---- WhatsApp: B3 B4 B5 B6 ----
  const PH = '01011112222', cfgS = (o = {}) => [{ key: 'wa_config', value: { on: true, perHour: 50, perDay: 200, testNumbers: [], ...o } }, { key: 'wa_in_config', value: { replyAll: false, testCards: ['53911657'], botOn: false } }];
  const pc = { kind: 'token' }, agent = { kind: 'user', id: 'u1', name: 'Agent A', role: 'agent' };
  const wa = (T, H = {}) => { const P = server('portal', ['waAction'], T, H); return (body, who = pc) => P.waAction(who, body, who === pc); };
  const inMsg = (id, o = {}) => ({ action: 'wa_member_in', msg_id: id, chat_id: '201011112222@c.us', phone: PH, from: 'Sender', type: 'chat', text: 'where is my medicine', at: new Date().toISOString(), ...o });
  const pic = { name: 'rx.jpg', mime: 'image/jpeg', data: Buffer.from('picture').toString('base64') };
  {
    let down = true; const T = { events: [], portal_state: cfgS(), dlv_case: [{ id: 5, member: '53911657', member_name: 'Omar Test', mobile: PH, agent: 'Agent A', stage: 'offered', removed_at: null }] }, H = { noSave: () => down }, go = wa(T, H);
    const r = await go(inMsg('false_1@c.us_AA', { type: 'image', text: '', media: pic })), m = T.events.find((e) => e.type === 'msg.in');
    const p1 = load(app, ['attKey', 'attProblems']).attProblems({ kind: 'in', ...m.d });
    ok(r.ticket && r.media === 'again' && m.d.atts.length === 1 && m.d.atts[0].failed === true && !m.d.atts[0].path && p1.length === 1 && /open WhatsApp on the team phone/.test(p1[0].why), '23b: B3 a picture that could not be saved is shown on the ticket as missing, and the PC is asked for it again');
    const again = await go(inMsg('false_1@c.us_AA', { type: 'image', text: '', media: pic })); const r2 = await go({ action: 'wa_member_media', msg_id: 'false_1@c.us_AA', media: pic }).catch((e) => ({ error: e.message })) || {};
    ok(again.already && again.media === 'again' && r2.saved === false && T.events.filter((e) => e.type === 'msg.in').length === 1, '23b: B3 the same message handed over again: no second ticket line, the file is still asked for');
    down = false; const r3 = await go({ action: 'wa_member_media', msg_id: 'false_1@c.us_AA', media: pic }) || {}, r4 = await go({ action: 'wa_member_media', msg_id: 'false_1@c.us_AA', media: pic }) || {};
    const tm = fold(T).get(r.ticket).msgs.filter((x) => x.kind === 'in');
    ok(r3.saved && r4.already && T.events.filter((e) => e.type === 'att.fix').length === 1 && tm.length === 1 && tm[0].atts.length === 1 && tm[0].atts[0].path && !tm[0].atts[0].failed, '23b: B3 the file sent again fills the missing one, once; still one message');
    ok(!('media' in (await go(inMsg('false_1@c.us_BB', { type: 'image', text: '', media: pic })))) && !T.events.filter((e) => e.type === 'msg.in').pop().d.atts[0].failed, '23b: B3 a picture that is saved works as before');
    const wb = fs.readFileSync(path.join(root, 'tools/portal-bridge/wa-bridge.mjs'), 'utf8'); let calls = [], left = 1;
    const again1 = (() => { try { return new Function('call', 'sleep', 'log', 'safe', grab(wb, 'memberMediaAgain') + '\nreturn memberMediaAgain;')(async (a, b) => { calls.push([a, b.msg_id]); return left-- > 0 ? { ok: true, saved: false } : { ok: true, saved: true, ticket: 'CHR-1' }; }, async () => {}, () => {}, String); } catch { return null; } })();
    ok(!!again1 && await again1('ID1', pic) === true && calls.length === 2 && calls.every(([a, i]) => a === 'wa_member_media' && i === 'ID1') && /if \(r\.media === 'again' && media && media\.data\) memberMediaAgain\(/.test(wb), '23b: B3 (PC) only the file is sent again, until it is saved, at most 3 times');
  }
  {
    const old = new Date(Date.now() - 20 * 60000).toISOString(), row = (id, o) => ({ id, kind: 'ticket', purpose: 'wa_reply', ticket: 'CHR-1', ref: 'e_' + id, chat_id: '201011112222@c.us', text: 'hello', status: 'queued', tries: 0, taken_at: null, created_at: old, ...o });
    const line = (id) => E('msg.sms', 'CHR-1', { channel: 'whatsapp', via: 'team', to: '010•••••222', text: 'hello', state: 'Queued' }, old, 'Agent A');
    const T = { events: [E('ticket.create', 'CHR-1', { no: 'CHR-1', status: 'Open' }, old), { ...line(1), id: 'e_1' }, { ...line(2), id: 'e_2' }], portal_state: [...cfgS(), { key: 'wa_follow', value: { at: new Date().toISOString() } }], wa_outbox: [row(1, { status: 'sending', tries: 3, taken_at: old }), row(2)] }, go = wa(T);
    await go({ action: 'wa_cancel', id: 2 }, agent); await go({ action: 'wa_cancel', id: 2 }, agent); const nx = await go({ action: 'wa_next' }); await go({ action: 'wa_next' });
    const st = T.events.filter((e) => e.type === 'msg.sms.state').map((e) => e.d), F = fold(T).get('CHR-1').msgs.filter((x) => x.kind === 'sms');
    ok(st.length === 2 && st.filter((x) => x.ref === 'e_2' && x.state === 'Cancelled').length === 1 && st.filter((x) => x.ref === 'e_1' && x.state === 'Failed' && /may have reached the member/.test(x.error)).length === 1, '23b: B4 a cancelled message and one given up after 3 tries get their end state on the ticket, once each (' + st.map((x) => x.ref + ' ' + x.state).join(', ') + ')');
    ok(F.every((x) => x.state !== 'Queued') && nx.jobs.length === 0 && T.wa_outbox[0].status === 'failed' && /cancel\/i\.test\(m\.state \|\| ''\) \? \['Cancelled – not sent'/.test(app), '23b: B4 the ticket no longer says "Waiting for the Chronic PC", and the uncertain message is not sent again');
  }
  {
    const old = new Date(Date.now() - 3600000).toISOString(), mk = (member = '53911657') => ({ portal_state: cfgS(), dlv_case: [], events: ['CHR-1', 'CHR-2', 'CHR-3'].map((no) => E('ticket.create', no, { no, status: 'Open', tags: [] }, old)).concat([E('merge', 'CHR-1', { into: 'CHR-2' }, old), E('merge', 'CHR-2', { into: 'CHR-3' }, old)]), wa_thread: [{ phone: PH, ticket: 'CHR-1', member, last_at: old }], wa_outbox: [] });
    const T = mk(), go = wa(T), say = { action: 'wa_thread_reply', ticket: 'CHR-3', ref: 'e_r1', text: 'hello' }; const r = await go(say, agent), dup = await go(say, agent);
    ok(r.ok && r.to === '010•••••222' && T.wa_outbox.length === 1 && T.wa_outbox[0].ticket === 'CHR-3' && T.wa_outbox[0].chat_id === '201011112222@c.us' && dup.already, '23b: B5 the member is answered from the ticket the WhatsApp ticket was merged into (also through two merges), once per reference (' + (r.error || 'ok') + ')');
    const T2 = mk('54044325'), no2 = await wa(T2)(say, agent); const T3 = mk(); T3.events = T3.events.filter((e) => e.type !== 'merge'); const no3 = await wa(T3)(say, agent);
    ok(/test card/.test(no2.error || '') && !T2.wa_outbox.length && /no member WhatsApp number/.test(no3.error || '') && !T3.wa_outbox.length, '23b: B5 the test-card limit still holds after a merge; a ticket without a WhatsApp conversation still cannot answer');
    const m = await go(inMsg('false_1@c.us_CC')); ok(m.ticket === 'CHR-3' && !m.created && T.wa_thread[0].ticket === 'CHR-3', '23b: B5 the member\'s next message goes to the target ticket');
  }
  {
    const fam = () => [{ id: 9, member: '50000002', member_name: 'Mona Test', mobile: PH, agent: 'Agent B', stage: 'offered', removed_at: null }, { id: 5, member: '50000001', member_name: 'Omar Test', mobile: '01099998888', receiver_phone: PH, agent: 'Agent A', stage: 'offered', removed_at: null }];
    const T = { events: [], portal_state: cfgS(), dlv_case: fam(), wa_outbox: [] }, go = wa(T), r = await go(inMsg('false_1@c.us_D1')), c = T.events.find((e) => e.type === 'ticket.create').d, nt = notes(T, r.ticket);
    ok(!c.member && !c.agent && !c.dlvCase && c.group === 'Supervisors' && c.tags.includes('wa_unknown') && !(T.dlv_case_wa || []).length && !T.wa_thread[0].member, '23b: B6 a mobile on file for two cards: the ticket is linked to neither (was: the newest case, ' + (c.member || 'none now') + ')');
    ok(/50000001/.test(nt) && /50000002/.test(nt) && /Omar Test/.test(nt) && /Mona Test/.test(nt) && !/01011112222|01099998888|201011112222/.test(JSON.stringify(T.events)), '23b: B6 the ticket names both possibilities, without a full number anywhere');
    await go(inMsg('false_1@c.us_D2')); ok(T.events.filter((e) => e.type === 'note' && e.d.waShared).length === 1 && T.events.filter((e) => e.type === 'ticket.create').length === 1, '23b: B6 the note is written once per ticket');
    // the bot asks for the card (test number), links the typed card for the team only, and tells nothing about the order
    const B = { events: [], portal_state: cfgS({ testNumbers: [PH] }), dlv_case: fam(), wa_outbox: [] }; B.portal_state[1].value.botOn = true; const gb = wa(B); await gb(inMsg('false_1@c.us_E1')); const ask = B.wa_outbox.map((x) => x.text).join(); await gb(inMsg('false_1@c.us_E2', { text: '50000001' })); await gb(inMsg('false_1@c.us_E3', { text: '1' }));
    const no = B.events.find((e) => e.type === 'ticket.create').t, tk = fold(B).get(no);
    ok(/رقم الكارت/.test(ask) && !/50000001|Omar/.test(ask) && tk.member === '50000001' && B.wa_thread[0].member === '50000001' && !/حالة طلبك/.test(B.wa_outbox.map((x) => x.text).join()) && /on file for more than one card/.test(notes(B, no)), '23b: B6 the bot asks for the card number and links the typed card; the sender stays not verified (no order status)');
    B.wa_thread[0].last_at = new Date(Date.now() - 40 * 86400000).toISOString(); await gb(inMsg('false_1@c.us_E4')); ok(!B.events.filter((e) => e.type === 'ticket.create').pop().d.member, '23b: B6 a new conversation weeks later asks again – the card of the last one is not taken over');
    const one = async (extra) => { const X = { events: [], portal_state: cfgS(), wa_outbox: [], ...extra }; await wa(X)(inMsg('false_1@c.us_F1')); return X.events.find((e) => e.type === 'ticket.create').d; };
    const u1 = await one({ dlv_case: [{ ...fam()[0] }, { ...fam()[0], id: 4 }], member_contact: [{ member: '50000002', mobile: PH }] }), u2 = await one({ dlv_case: [], member_contact: [{ member: '50000003', mobile: PH }] }), u3 = await one({ dlv_case: [fam()[0]], member_contact: [{ member: '50000004', mobile: PH }], member_mobile_fix: [{ member: '50000004', mobile: '01055556666' }] });
    ok(u1.member === '50000002' && u1.dlvCase === 9 && u1.agent === 'Agent B' && u1.group === 'Chronic review' && u2.member === '50000003' && u3.member === '50000002', '23b: B6 one card with the number → linked as before; a card whose mobile the team corrected to another number does not count');
  }

  // ---- B7: the mail PC reports a reply as sent ----
  {
    const run = (H, status = 'queued') => { const T = { events: [], bridge_tokens: [{ id: 1, label: 'x' }], outbox: [{ id: 'out_1', ticket: 'CHR-1', status }] }; server('bridge', [], T, H); T.bridge_tokens[0].token_hash = crypto.createHash('sha256').update('chb_test').digest('hex');
      return { T, tell: async (o = {}) => { const r = await H.serve(new Request('http://x/', { method: 'POST', headers: { 'x-bridge-token': 'chb_test' }, body: JSON.stringify({ action: 'outbox_done', id: 'out_1', status: 'sent', ...o }) })); return r.status; }, ev: () => T.events.filter((e) => e.type === 'out.status') }; };
    let bad = true; const a = run({ fail: ({ t, op }) => bad && t === 'events' && op === 'insert' ? 'database is busy' : '' }); const s1 = await a.tell(), q1 = a.T.outbox[0].status; bad = false; const s2 = await a.tell(), s3 = await a.tell();
    ok(s1 >= 500 && q1 === 'queued' && s2 === 200 && s3 === 200 && a.ev().length === 1 && a.ev()[0].d.status === 'sent' && a.T.outbox[0].status === 'sent', '23b: B7 the "sent" line could not be written → an error, the reply stays reportable; the next report writes it, once (' + [s1, q1, s2, a.ev().length].join() + ')');
    let bad2 = true; const b = run({ fail: ({ t, op }) => bad2 && t === 'outbox' && op === 'update' ? 'database is busy' : '' }); const t1 = await b.tell(); bad2 = false; const t2 = await b.tell();
    ok(t1 >= 500 && t2 === 200 && b.ev().length === 1 && b.T.outbox[0].status === 'sent', '23b: B7 the queue row could not be written → an error; the next report closes it without a second line');
    const c = run({}, 'sent'); await c.tell(); await c.tell(); ok(c.ev().length === 1, '23b: B7 a row already "sent" whose ticket line is missing gets it from a second report, once');
    let bad3 = true; const d = run({ fail: ({ t, op }) => bad3 && t === 'events' && op === 'insert' ? 'database is busy' : '' }); const d1 = await d.tell({ status: 'error', error: 'no recipient' }), dq = d.T.outbox[0].status; bad3 = false; const d2 = await d.tell({ status: 'error', error: 'no recipient' });
    ok(d1 >= 500 && dq === 'queued' && d2 === 200 && d.T.outbox[0].status === 'error' && d.ev().length === 1, '23b: B7 the same for a reply that could not be sent');
    let first = true; const e = run({ fail: ({ t, op }) => { if (t === 'events' && op === 'insert' && first) { first = false; return 'time-out'; } return ''; } }); ok(await e.tell({ status: 'error', error: 'x' }) === 200 && e.ev().length === 1 && e.T.outbox[0].status === 'error', '23b: B7 a short database hiccup is tried again at once');
  }
}
// ===== STEP2-B END =====

// ===== STEP2-C START =====
// ---- 26 Dec 2026 (23b, area C): the WhatsApp sender – no second copy when only the report fails, no lost incoming message ----
// The WHOLE wa-bridge.mjs runs here with a make-believe WhatsApp, server and clock (nothing leaves this PC); a restart = a second run on the same folder.
{
  const os = await import('node:os'), nodeFs = fs, rd = (f) => fs.readFileSync(path.join(root, f), 'utf8').replace(/\r\n/g, '\n');
  const imp = async (f) => { try { return await import(new URL('../tools/portal-bridge/' + f, import.meta.url)); } catch { return null; } };
  const JM = await imp('wa-journal.mjs'), START = await imp('wa-start.mjs'), KEEPM = await imp('wa-keep.mjs'), src = rd('tools/portal-bridge/wa-bridge.mjs'), AsyncFn = (async () => { }).constructor;
  const MIN = 60000, TOK = 'chp_test', me = '201000000009@c.us', mem = '201000000001@c.us', grp = '1203630000001@g.us';
  function world() {
    const dir = nodeFs.mkdtempSync(path.join(os.tmpdir(), 'wa-23b-'));
    const w = { dir, now: Date.now(), up: true, refuse: new Set(), rows: [], chats: new Map(), got: [], seen: new Set(), votes: new Map(), calls: [], logs: [], n: 0, send: null, run: null, noReply: null };
    w.chat = (id) => { if (!w.chats.has(id)) w.chats.set(id, []); return w.chats.get(id); };
    w.mk = (chat, body, o = {}) => { const fromMe = !!o.fromMe, id = `${fromMe}_${chat}_M${++w.n}`; const m = { id: { _serialized: id, fromMe }, from: fromMe ? me : chat, fromMe, type: 'chat', body, ack: 1, timestamp: Math.floor((o.at || w.now) / 1000), hasMedia: false, getContact: async () => ({ number: '201000000001', pushname: 'TEST' }), ...o.x }; w.chat(chat).push(m); return m; };
    w.job = (o = {}) => { const r = { id: w.rows.length + 1, chat_id: mem, text: 'TEST MESSAGE ' + (w.rows.length + 1), status: 'queued', tries: 0, ...o }; w.rows.push(r); return r; };
    w.sent = (chat) => w.chat(chat).filter((m) => m.fromMe).length;
    // the server's own rules (wa_next / wa_result / wa_member_in), as in the portal function
    w.server = (b) => {
      const A = b.action; w.calls.push(b); if (w.refuse.has(A)) return [500, { error: 'refused' }];
      if (A === 'wa_next') { const st = (r) => r.status === 'sending' && w.now - r.taken > 10 * MIN; for (const r of w.rows) if (st(r) && r.tries >= 3) Object.assign(r, { status: 'failed', error: 'no answer from the PC after 3 tries' });
        const r = w.rows.find((x) => x.status === 'queued' || st(x)); if (!r) return [200, { ok: true, jobs: [] }]; Object.assign(r, { status: 'sending', taken: w.now, tries: r.tries + 1 }); return [200, { ok: true, jobs: [{ id: r.id, chat_id: r.chat_id, text: r.text, media: r.media || null, card: r.card || null, poll: r.poll || null }] }]; }
      if (A === 'wa_result') { const r = w.rows.find((x) => x.id === b.id); if (!r) return [404, { error: 'Unknown job' }]; if (r.status !== 'sending') return [200, { ok: true, ignored: r.status }]; if (b.ok) Object.assign(r, { status: 'sent', msg: b.msg_id, warn: b.warn || '' }); else Object.assign(r, { status: b.retry && r.tries < 3 ? 'queued' : 'failed', error: b.error }); return [200, { ok: true }]; }
      if (A === 'wa_member_in') { if (w.seen.has(b.msg_id)) return [200, { ok: true, already: true, ticket: 'T1' }]; w.seen.add(b.msg_id); w.got.push(b.text); return [200, { ok: true, ticket: 'T1' }]; }
      if (A === 'wa_inbound') { w.got.push(b.text); return [200, { ok: true, matched: 1 }]; }
      if (A === 'wa_vote') { w.got.push('vote:' + b.option); return [200, { ok: true, matched: 1 }]; }
      return [200, { ok: true, polls: [] }];
    };
    w.start = async () => {
      const g = { dead: false, timers: [], h: {}, seq: 0 }; w.run = g; const never = new Promise(() => { });
      class Client { constructor() { g.client = this; this.info = { wid: { user: '201000000009' } }; } on(e, f) { (g.h[e] ||= []).push(f); } async attachEventListeners() { } async initialize() { } async destroy() { } async getState() { return 'CONNECTED'; }
        async getNumberId(n) { return { _serialized: n + '@c.us' }; } async getChats() { return [{ isGroup: true, id: { _serialized: grp }, name: 'G' }]; } async getContactById() { return { pushname: 'P' }; }
        async getChatById(id) { return { id: { _serialized: id }, sendStateTyping: async () => { }, fetchMessages: async ({ limit }) => w.chat(id).slice(-limit) }; }
        async getMessageById(id) { return [...w.chats.values()].flat().find((m) => m.id._serialized === id) || null; } async getPollVotes(id) { return w.votes.get(id) || []; }
        async sendMessage(chat, c, o = {}) { const body = c && c.pollName ? c.pollName : c && c.mimetype ? o.caption || '' : String(c); const put = () => { const m = w.mk(chat, body, { fromMe: true }); for (const f of g.h.message_create || []) f(m); return m; }; if (w.send) return w.send(put, g, never); return put(); } }
      const D = { 'whatsapp-web.js': { default: { Client, LocalAuth: class { }, MessageMedia: class { constructor(m, d, f) { Object.assign(this, { mimetype: m, data: d, filename: f }); } }, Poll: class { constructor(q, op) { this.pollName = q; this.pollOptions = op; } } } },
        'node:path': path, 'node:fs': nodeFs, 'node:url': { fileURLToPath }, 'node:child_process': { execFile: (a, b, c, cb) => cb(null, 'AC=1;PCT=90') }, './wa-start.mjs': START, './wa-keep.mjs': KEEPM,
        './wa-journal.mjs': JM && { ...JM, openJobs: (f, o) => JM.openJobs(f, { ...o, now: () => w.now }), openInbox: (f, o) => JM.openInbox(f, { ...o, now: () => w.now }) } };
      const code = src.replace(/^import (.+?) from '(.+?)';$/gm, (m, n, f) => n.startsWith('{') ? `const ${n} = D[${JSON.stringify(f)}];` : `const ${n} = D[${JSON.stringify(f)}].default;`).replace(/import\.meta\.url/g, JSON.stringify(new URL('../tools/portal-bridge/wa-bridge.mjs', import.meta.url).href));
      class VDate extends Date { constructor(...a) { a.length ? super(...a) : super(w.now); } static now() { return w.now; } }
      const st = (f, ms) => { if (!g.dead) g.timers.push({ at: w.now + (ms || 0), f, k: g.seq++ }); };
      const fetchV = async (u, o) => { if (g.dead) return never; const b = JSON.parse((o && o.body) || 'null'); if (!b) return { ok: true, status: 200, arrayBuffer: async () => new TextEncoder().encode('%PDF').buffer };   // the PDF link
        if (!w.up) throw new Error('fetch failed'); const [s, j] = w.server(b); if (w.noReply && w.noReply(b)) throw new Error('fetch failed'); return { ok: s < 400, status: s, json: async () => j }; };
      const proc = { env: { SUPABASE_URL: 'http://test.invalid', PORTAL_TOKEN: TOK, BRIDGE_DIR: dir, CHROME_PATH: process.execPath, COMPUTERNAME: 'T' }, exit: (c) => { g.dead = true; g.exit = c; g.timers = []; throw new Error('exit ' + c); } };
      new AsyncFn('D', 'process', 'fetch', 'setTimeout', 'setInterval', 'Date', 'console', 'AbortSignal', code)(D, proc, fetchV, st, () => 0, VDate, { log: (...a) => w.logs.push(a.slice(1).join(' ')) }, { timeout: () => null }).catch((e) => { if (!g.dead) w.logs.push('CRASH ' + e.stack); });
      await w.go(1000); g.emit = (e, x) => { for (const f of g.h[e] || []) Promise.resolve(f(x)).catch(() => { }); }; g.emit('ready'); await w.go(1000);
    };
    const idle = async () => { for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r)); };
    w.go = async (ms) => { const end = w.now + ms, g = w.run; await idle(); for (let i = 0; i < 20000 && !g.dead; i++) { g.timers.sort((a, b) => a.at - b.at || a.k - b.k); if (!g.timers.length || g.timers[0].at > end) break; const t = g.timers.shift(); w.now = Math.max(w.now, t.at); t.f(); await idle(); } w.now = Math.max(w.now, end); };
    w.kill = () => { w.run.dead = true; w.run.timers = []; };
    w.end = () => { w.kill(); nodeFs.rmSync(dir, { recursive: true, force: true }); };
    return w;
  }
  const crashed = (w) => w.logs.filter((l) => /^CRASH/.test(l)).join('|').slice(0, 300);

  // C1: WhatsApp took it, the internet drops before the report – every kind of message
  const kinds = { text: {}, 'approval PDF': { media: { url: 'x', name: 'a.pdf' } }, 'group poll': { chat_id: grp, text: 'Q?', poll: { q: 'Q?', options: ['a', 'b'] } }, 'card with a PDF': { card: 'general', media: { url: 'x', name: 'a.pdf' } } };
  for (const [name, o] of Object.entries(kinds)) {
    const w = world(); await w.start(); const j = w.job(o), one = name === 'card with a PDF' ? 2 : 1; w.send = (put) => { const m = put(); w.up = w.sent(j.chat_id) < one; return m; };
    await w.go(3 * MIN); w.send = null; w.up = true; await w.go(30 * MIN);
    ok(w.sent(j.chat_id) === one && j.status === 'sent' && /_M/.test(j.msg || ''), `23b: ${name}: sent, the report failed for 3 min – one copy, then reported as sent (copies ${w.sent(j.chat_id) / one}, ${j.status}) ${crashed(w)}`); w.end();
  }
  {   // … and the PC restarts before the report
    const w = world(); await w.start(); const j = w.job(); w.send = (put) => { const m = put(); w.up = false; return m; };
    await w.go(MIN); w.kill(); w.send = null; w.now += 20 * MIN; w.up = true; await w.start(); await w.go(30 * MIN);
    ok(w.sent(mem) === 1 && j.status === 'sent', `23b: the report is repeated from the disk after a restart (copies ${w.sent(mem)}, ${j.status}) ${crashed(w)}`);
    const f = path.join(w.dir, 'wa-sent.json'), txt = nodeFs.existsSync(f) ? nodeFs.readFileSync(f, 'utf8') : ''; ok(txt && !/TEST MESSAGE|2010000/.test(txt) && !nodeFs.existsSync(f + '.tmp'), '23b: the send journal holds no text and no phone number'); w.end();
  }
  for (const went of [true, false]) {   // the link stops in the middle of a send; the same text went to this chat an hour before
    const w = world(); w.mk(mem, 'TEST MESSAGE 1', { fromMe: true, at: w.now - 60 * MIN }); await w.start(); const j = w.job(); w.send = (put, g, never) => { if (went) put(); w.kill(); return never; };
    await w.go(MIN); w.send = null; await w.start(); await w.go(40 * MIN);
    ok(w.sent(mem) === (went ? 2 : 1) && (went ? j.status === 'sent' : j.status === 'failed' && /may have been sent/.test(j.error)), `23b: cut off in the middle of a send, ${went ? 'found in the chat → reported as sent' : 'not found → a person is told'}, never sent again (${w.sent(mem) - 1}, ${j.status}: ${j.error || ''}) ${crashed(w)}`); w.end();
  }
  for (const [name, fn, st, n] of [['WhatsApp made the message', (put) => { put(); throw new Error('x is undefined'); }, 'sent', 1], ['no answer from the page', () => { throw new Error('Runtime.callFunctionOn timed out'); }, 'failed', 0]]) {
    const w = world(); await w.start(); const j = w.job(); w.send = fn; await w.go(MIN); w.send = null; await w.go(40 * MIN);
    ok(w.sent(mem) === n && j.status === st && (st === 'sent' || /^no answer from the PC.*may have been sent/.test(j.error)), `23b: the send stops with an error, ${name}: not sent again (${w.sent(mem)}, ${j.status}) ${crashed(w)}`); w.end();
  }
  {   // surely nothing went out: still tried again, as before
    const w = world(); w.chat(mem); await w.start(); const j = w.job(); w.send = () => { throw new Error('upload refused'); }; await w.go(15000); w.send = null; await w.go(5 * MIN);
    ok(w.sent(mem) === 1 && j.status === 'sent', `23b: an error before anything went out is still tried again (${w.sent(mem)}, ${j.status}) ${crashed(w)}`); w.end();
  }
  {   // a damaged journal: put aside; what is already in the chat is not sent again, a new message is
    const w = world(); nodeFs.writeFileSync(path.join(w.dir, 'wa-sent.json'), '{"since":1,"jo'); nodeFs.writeFileSync(path.join(w.dir, 'wa-in.json'), '\0\0\0'); w.mk(mem, 'TEST MESSAGE 1', { fromMe: true, at: w.now - 2 * MIN });
    const a = w.job(), b = w.job(); await w.start(); await w.go(10 * MIN);
    ok(w.sent(mem) === 2 && a.status === 'failed' && b.status === 'sent' && w.logs.some((l) => /wa-sent\.json was damaged/.test(l)) && w.logs.some((l) => /wa-in\.json was damaged/.test(l)) && nodeFs.existsSync(path.join(w.dir, 'wa-sent.json.bad')), `23b: damaged files are put aside and the link goes on (${w.sent(mem)}, ${a.status}, ${b.status}) ${crashed(w)}`); w.end();
  }

  // C2: the server cannot be reached when members, a provider group and a poll answer
  for (const restart of [false, true]) {
    const w = world(); await w.start(); w.up = false;
    w.run.emit('message', w.mk(mem, 'one')); await w.go(5000); w.run.emit('message', w.mk(mem, 'two')); w.run.emit('message', w.mk(grp, 'تم التواصل PSP-12'));
    const pid = 'true_' + grp + '_P1', v = { voter: 'x', selectedOptions: [{ name: 'opt' }], interractedAtTs: w.now, parentMessage: { id: { _serialized: pid }, fromMe: true } }; w.votes.set(pid, [v]); w.run.emit('vote_update', v);
    await w.go(4 * MIN); const f = path.join(w.dir, 'wa-in.json'), txt = nodeFs.existsSync(f) ? nodeFs.readFileSync(f, 'utf8') : '';
    if (restart) { w.kill(); w.now += 60 * MIN; await w.start(); }
    w.up = true; await w.go(1000); w.run.emit('message', w.mk(mem, 'three')); await w.go(15 * MIN);
    const mm = w.got.filter((x) => /^(one|two|three)$/.test(x)).join();
    ok(mm === 'one,two,three', `23b: member messages of an outage${restart ? ' (with a restart)' : ''} arrive later, once and in order (${mm}) ${crashed(w)}`);
    ok(w.got.filter((x) => /PSP-12/.test(x)).length === 1 && w.got.filter((x) => x === 'vote:opt').length === 1, `23b: a provider's group answer and a poll answer of an outage${restart ? ' (with a restart)' : ''} arrive later`);
    ok(txt && !/one|two|تم|2010000|120363/.test(txt) && JSON.parse(txt).list.length === 4 && JSON.parse(nodeFs.readFileSync(f, 'utf8')).list.length === 0, '23b: the waiting list holds no text and no number, and is empty at the end'); w.end();
  }
  {   // the server took it but its answer was lost: the server knows the id
    const w = world(); await w.start(); w.noReply = (b) => b.action === 'wa_member_in'; w.run.emit('message', w.mk(mem, 'one')); await w.go(MIN); w.noReply = null; await w.go(10 * MIN);
    ok(w.got.join() === 'one' && w.calls.filter((b) => b.action === 'wa_member_in' && b.late === true).length >= 1, `23b: an answer that got lost: passed on again, kept once (${w.got.join()})`); w.end();
  }
  {   // C3: a message the server keeps refusing holds up nothing: jobs go out, and later the rest of its chat too
    const w = world(); await w.start(); w.refuse.add('wa_member_in'); w.run.emit('message', w.mk(mem, 'one')); await w.go(1000); const t = w.now, j = w.job({ chat_id: '201000000002@c.us' }); await w.go(MIN);
    ok(j.status === 'sent' && w.now - t <= MIN, `23b: sending goes on while an incoming message waits (${j.status})`);
    w.now += 8 * 24 * 60 * MIN; await w.go(MIN); ok(JM && JSON.parse(nodeFs.readFileSync(path.join(w.dir, 'wa-in.json'), 'utf8')).list.length === 0 && w.logs.some((l) => /could not be delivered in 7 days – dropped/.test(l)), '23b: a message that could not be delivered in 7 days is dropped, with a line in the log'); w.end();
  }
  if (JM) {
    const dir = nodeFs.mkdtempSync(path.join(os.tmpdir(), 'wa-23bj-')), f = path.join(dir, 'a.json'), L = []; let t = 1e12; const o = { token: TOK, now: () => t, log: (...a) => L.push(a.join(' ')) };
    const J = JM.openJobs(f, o); J.start(1); J.sent(1, 'true_201000000001@c.us_X', 'w'); J.reported(1); J.start(2); J.sent(2, 'b');
    ok(JM.openJobs(f, o).get(1).msg === 'true_201000000001@c.us_X' && JM.openJobs(f, { ...o, token: 'other' }).get(1).s === 'sent' && JM.openJobs(f, { ...o, token: 'other' }).get(1).msg === '', '23b: with a new bridge token a sent job is still known as sent');
    t += 8 * 864e5; J.start(3); ok(J.size() === 1 && L.some((x) => /1 send report\(s\) older than 7 days/.test(x)), '23b: the send journal drops lines older than 7 days and says so when a report was lost');
    const B = JM.openJobs(path.join(dir, 'no', 'such', 'b.json'), o); let e1 = ''; try { B.start(9); } catch (e) { e1 = e.message; } ok(/nothing was sent/.test(e1) && B.get(9) === null, '23b: when the journal cannot be written the message is not sent');
    const q = path.join(dir, 'q.json'), I = JM.openInbox(q, o); I.add('msg', 'm1', 'A'); I.add('msg', 'm2', 'A'); for (let i = 0; i < 5; i++) I.fail('msg', 'm1', 'A', false); t += 6 * MIN; ok(!I.waits('msg', 'm2') && I.due().some((e) => e.id === 'm2'), '23b: a message the server refuses 5 times no longer holds up the rest of its chat');
    const D2 = JM.openInbox(q, o); D2.fail('msg', 'm1', 'A', true); ok(D2.size() === 2, '23b: the waiting list is read again after a restart'); nodeFs.rmSync(dir, { recursive: true, force: true });
  } else ok(false, '23b: the journal file exists');

  // the words must keep the database from sending it once more by itself (dlv_watch)
  const watch = fs.readdirSync(path.join(root, 'supabase/migrations')).sort().map((f) => rd('supabase/migrations/' + f)).filter((x) => /function public\.dlv_watch/.test(x)).pop(), rx = new RegExp(/!~\* '(\^\([^']+\))'/.exec(watch)[1], 'i');
  const srv3 = (/error: '(no answer from the PC after 3 tries[^']*)'/.exec(srv) || [])[1] || '';
  ok(JM && rx.test(JM.MAYBE) && rx.test(srv3) && /may have been sent/.test(srv3), '23b: "may have been sent" is never sent again by the database');
  // the server: a group answer that is passed on later never goes over a newer one, and no member is messaged hours later
  const { stripTypeScriptTypes } = await import('node:module');
  const S = srv.replace(/\r\n/g, '\n'), i0 = S.indexOf("case 'wa_inbound': {") + "case 'wa_inbound': {".length, body = S.slice(i0, S.indexOf('\n    }\n', i0));
  const cons = S.match(/const WA_SILENT_MS[^\n]*/)[0], run = async (b, row) => {
    const applied = [], q = { select: () => q, eq: () => q, or: () => q, in: () => q, limit: async () => ({ data: [row] }) };
    const js = stripTypeScriptTypes('async function f() {' + body + '\n}'); await new AsyncFn('body', 'db', 'allowedGroups', 'waApplyStatus', 'waStatusOfText', 'waCodes', 'str', 'nowIso', 'log', 'cfg', cons + '\n' + stripTypeScriptTypes(grab(S, 'waVoteKnown')) + '\n' + js + '\nreturn f();')(b, { from: () => q }, new Map([[grp, 'P']]), async (...a) => { applied.push(a); return { ok: true }; }, () => 'contacted', () => ({ ids: [1], nos: [] }), (x) => String(x ?? ''), () => new Date().toISOString(), async () => { }, {}); return applied; };
  const ago = (h) => new Date(Date.now() - h * 36e5).toISOString(), msg = (h, x = {}) => ({ chat_id: grp, text: 'تم التواصل PSP-1', at: ago(h), ...x });
  ok((await run(msg(5, { catchup: true }), { id: 1, provider_status: 'delivered', provider_status_at: ago(1) })).length === 0, '23b (server): an old group answer passed on later does not undo a newer status');
  const l5 = await run(msg(5, { catchup: true }), { id: 1, provider_status: null, provider_status_at: null }), l0 = await run(msg(0), { id: 1, provider_status: 'postponed', provider_status_at: ago(1) });
  ok(l5.length === 1 && !!l5[0][7] && l0.length === 1 && !l0[0][7], '23b (server): an answer read 5 h late is recorded without a member message; a normal one works as before');
  ok(/wi: body\.late === true && Date\.now\(\) - Date\.parse\(at\) > WA_LATE_MS \? \{ \.\.\.wi, botOn: false \} : wi/.test(S), '23b (server): the bot does not answer a message that was passed on more than 3 h late');
  ok(/'wa-journal\.mjs'/.test(rd('tools/portal-bridge/Install-WaBridgeTask.ps1')), '23b: the installer copies the new file');
}
// ===== STEP2-C END =====

// ===== STEP2-D START =====
{
  const D = '23b D', env = `
    const lsD = globalThis.__D23 = { store: {}, rows: new Map(), prows: new Map(), wa: new Map(), files: [], evs: [], failEmit: 0, failIns: 0, lostIns: 0, offline: false, toasts: [], n: 0 };
    const lsGet = (k, d) => k in lsD.store ? lsD.store[k] : d, lsSet = (k, v) => { lsD.store[k] = v; };
    const me = () => 'A', HD = 'hd', rand = () => String(++lsD.n), safeName = x => x, FS = { write: async p => { lsD.files.push(p); } }, rel = () => 'just now', toast = m => lsD.toasts.push(m), nowIso = () => new Date().toISOString();
    const htmlToPlain = h => String(h || '').replace(/<[^>]+>/g, ' ').trim(), withRef = (t, h) => h, textToHtml = x => x, portalCall = async () => ({}), scheduleRender = () => {}, loadEvents = async () => 0, catchUp = () => {};
    const isPortal = t => !!t.portal, portalBusy = () => false, PORTAL_FINAL = [], confirmSameText = () => true, PORTAL_DRY = false, portalLiveOk = () => true, portalRecipient = () => 'member', portalBytes = () => 1, MCC_DECISIONS = ['Approved'], MCC_COMMENT_MAX = 1000, mccWithCallCenter = () => false, isDone = () => false, ME = {};
    const DB = { tickets: new Map(), settings: { general: { mailbox: 'chronic@sarwa.life' } } };
    const q = m => ({ insert: async r => { if (lsD.failIns) { lsD.failIns--; return { error: { message: 'Failed to fetch' } }; } if (m.has(r.id)) return { error: { message: 'duplicate key value violates unique constraint' } }; m.set(r.id, r); if (lsD.lostIns) { lsD.lostIns--; return { error: { message: 'Failed to fetch' } }; } return { error: null }; },
      select: () => ({ eq: (c, v) => ({ maybeSingle: async () => lsD.offline ? { data: null, error: { message: 'offline' } } : { data: m.get(v) || null, error: null } }) }) });
    const SB = { from: n => q(n === 'outbox' ? lsD.rows : n === 'portal_outbox' ? lsD.prows : lsD.wa) };
    const emit = async (type, no, d) => { if (lsD.failEmit) { lsD.failEmit--; throw new Error('Failed to fetch'); } const id = 'ev' + (++lsD.n), e = { id, type, no, d }; lsD.evs.push(e); const t = DB.tickets.get(no);
      if (type === 'msg.out') t.msgs.push({ kind: 'out', id, at: new Date(0).toISOString(), state: 'queued', ...d }); if (type === 'portal.queued') t.msgs.push({ kind: 'out', portal: true, id, state: 'queued', ...d });
      if (type === 'msg.sms') t.msgs.push({ kind: 'sms', id, ...d }); if (type === 'msg.sms.state') t.msgs.find(m => m.id === d.ref).state = d.state; return e; };
  `;
  const names = ['familyOf', 'hashStr', 'isAutoSubject', 'isAutomatedMail', 'recipTokens', 'recipKey', 'recipText', 'ownMailbox', 'isOwnRecip', 'hasMailAddr', 'ticketHasEmail', 'isAutoIn', 'mailNorm', 'refusedOn', 'clientMails', 'replyAllOf', 'replySubject', 'sameReplySig', 'recentSameReply', 'PEND_KEY', 'pendAll', 'pendKey', 'pendGet', 'pendSet', 'pendFile', 'PEND_FRESH', 'pendResolve', 'normTxt', 'portalSameText', 'notSavedYet', 'upPath', 'saysAttached', 'confirmNoFile', 'MCC_NO_FILES', 'queueReply', 'quoteOf', 'portalQueueRow', 'queuePortal', 'queueMcc', 'waUnsure', 'waRowOf', 'waSendOnce'].filter((x) => new RegExp('(const|function) ' + x + '\\b').test(app));
  const mk = () => { const src = names.map((n) => { try { return grab(app, n); } catch { return ''; } }), have = names.filter((n, i) => src[i]); const X = new Function(env + src.join('\n') + '\nreturn { DB, S: lsD, emit, ' + have.join(',') + ' };')(); return X; };
  const tk = (o) => ({ no: 'CHR-000001', requester: { name: 'Client', email: 'client@co.com' }, subject: 'Request', msgs: [], mergedFrom: [], ...o });
  const inn = (at, o) => ({ kind: 'in', id: 'i' + at, at: '2026-12-0' + at + 'T10:00:00Z', fromName: 'Client', fromEmail: 'client@co.com', to: 'chronic@sarwa.life', cc: 'boss@co.com', subject: 'Medicines', mid: '<m' + at + '>', ...o });
  const run = async (f, m) => { try { ok(await f(), m); } catch (e) { ok(false, m + ' (' + e.message + ')'); } };
  const put = (X, t) => { X.DB.tickets.set(t.no, t); return t; };
  const last = (X) => [...X.S.rows.values()].pop().job;
  const say = async (p) => { try { await p; return ''; } catch (e) { return e.message; } };
  const base = { to: 'client@co.com', cc: '', subject: 'RE: x', html: '<p>Approved</p>', files: [] };

  // D1: automatic mail is never answered while a real email exists
  for (const [nm, bad] of [['delivery failure', inn(3, { fromEmail: 'postmaster@co.com', subject: 'Undeliverable: Medicines', automated: true, cc: '' })], ['out of office (saved before the mark existed)', inn(3, { fromEmail: 'other@co.com', subject: 'Automatic reply: Medicines', cc: '' })]]) {
    await run(async () => { const X = mk(), t = put(X, tk({ msgs: [inn(1), bad] })); const R = X.replyAllOf(t); await X.queueReply(t, { ...base, to: R.to, cc: R.cc, subject: X.replySubject(t) }); const j = last(X);
      return /client@co\.com/.test(R.to) && !/postmaster|other@/.test(R.to + R.cc) && /boss@co\.com/.test(R.cc) && j.replyToMid === '<m1>' && j.subject === 'RE: Medicines'; }, D + '1: ' + nm + ' – the reply, its subject and its thread stay with the client');
  }
  await run(async () => { const X = mk(); put(X, tk({ no: 'CHR-000002', mergedInto: 'CHR-000001', msgs: [inn(2, { mid: '<real>', fromEmail: 'second@co.com' }), inn(4, { fromEmail: 'mailer-daemon@co.com', subject: 'x' })] })); const t = put(X, tk({ mergedFrom: ['CHR-000002'], msgs: [inn(1)] })); const R = X.replyAllOf(t); await X.queueReply(t, base); return /^\S* ?<?second@co\.com|second@co\.com/.test(R.to) && !/mailer/.test(R.to) && last(X).replyToMid === '<real>'; }, D + '1: in merged tickets the newest real email is answered, in its own thread');
  await run(async () => { const X = mk(), a = put(X, tk({ msgs: [inn(1, { fromEmail: 'postmaster@co.com', subject: 'Undeliverable' })] })); const only = put(X, tk({ no: 'CHR-000003', requester: { name: '', email: 'noreply@x.com' }, msgs: [inn(1, { fromEmail: 'noreply@x.com', automated: true })] })); return X.replyAllOf(a).toList[0].email === 'client@co.com' && X.replyAllOf(only).toList[0].email === 'noreply@x.com'; }, D + '1: only a delivery failure came – the address on the ticket is used; a ticket with nothing else keeps its sender');
  // D2
  await run(async () => { const X = mk(), t = put(X, tk({ portal: { requestId: '9' }, msgs: [inn(1), inn(3, { portal: true, mid: undefined, fromEmail: '', subject: 'Chronic Attach #9 - answer' })] })); await X.queueReply(t, { ...base, subject: X.replySubject(t) }); const j = last(X); return j.replyToMid === '<m1>' && j.subject === 'RE: Medicines'; }, D + '2: email + portal ticket – the email reply stays in the email thread with its subject');
  await run(async () => { const X = mk(), t = tk({ msgs: [inn(3, { portal: true, fromEmail: '', mid: '', subject: 'Chronic Attach #9' })] }); return X.replySubject(t) === 'RE: Chronic Attach #9' && X.replyAllOf(t).toList[0].name === 'Client'; }, D + '2: a ticket with no email keeps its behaviour');
  // D3
  for (const [nm, reload] of [['same page', false], ['page reloaded', true]]) await run(async () => {
    let X = mk(), t = put(X, tk({ msgs: [inn(1)] })); X.S.failEmit = 1; const w = await say(X.queueReply(t, base)); if (reload) { const o = X.S; X = mk(); X.S.store = o.store; X.S.n = 500; for (const [k, v] of o.rows) X.S.rows.set(k, v); t = put(X, tk({ msgs: [inn(1)] })); }
    await X.queueReply(t, base); const one = X.S.rows.size === 1 && t.msgs.filter((m) => m.kind === 'out').length === 1 && t.msgs[1].outId === [...X.S.rows.keys()][0];
    await X.queueReply(t, base); return !!w && one && X.S.rows.size === 2; }, D + '3: the line was not saved, Send again – one email, the line is written; sent once more on purpose later it goes (' + nm + ')');
  await run(async () => { const X = mk(), t = put(X, tk({ msgs: [inn(1)] })); X.S.lostIns = 1; await say(X.queueReply(t, base)); await X.queueReply(t, base); return X.S.rows.size === 1 && t.msgs.length === 2; }, D + '3: the answer of the queue itself was lost – still one email');
  await run(async () => { const X = mk(), t = put(X, tk({ msgs: [inn(1)] })); const f = (n) => ({ name: n, size: 5, lastModified: 1 }); X.S.failEmit = 1; await say(X.queueReply(t, { ...base, files: [f('a.pdf')] })); await X.queueReply(t, { ...base, html: '<p>Rejected</p>', files: [f('a.pdf')] }); await X.queueReply(t, { ...base, files: [f('b.pdf')] }); await X.queueReply(t, { ...base, to: 'x@y.com', files: [f('a.pdf')] }); return X.S.rows.size === 4 && !JSON.stringify(X.S.store).includes('Approved'); }, D + '3: a changed text, file or recipient is a new email; no text is stored');
  // D5: new email / SMO / portal
  await run(async () => { const X = mk(), t = put(X, tk({})), o = { ...base, exact: true, newEmail: true, fixedId: 'out_n1' }; X.S.failEmit = 1; await say(X.queueReply(t, o)); const w = await say(X.queueReply(t, { ...o, html: '<p>Changed</p>' })); const m = t.msgs[0]; return X.S.rows.size === 1 && /before your change/.test(w) && m && /Approved/.test(m.html) && !t.msgs.some((x) => /Changed/.test(x.html)) && (await X.queueReply(t, o)) === 'out_n1'; }, D + '5: New email changed after a try that did go – the ticket shows the text really sent and the change is not called sent');
  await run(async () => { const X = mk(), t = put(X, tk({ msgs: [inn(1, { mid: '<smo>', fromEmail: 'smo@healpath.care' }), inn(3)] })); await X.queueReply(t, { ...base, exact: true, replyMid: '<smo>' }); return last(X).replyToMid === '<smo>' && t.msgs[2].replyMid === '<smo>'; }, D + "5: the SMO reminder goes in the SMO thread, not the client's newer one");
  for (const [nm, call, o] of [['portal message', 'queuePortal', { decision: 'Message', text: 'hello' }], ['Call Center reply', 'queueMcc', { teamStatus: 'Approved', text: 'hello' }]]) for (const k of ['failEmit', 'lostIns']) await run(async () => { const X = mk(), t = put(X, tk({ portal: { requestId: '9' }, mcc: { requestNo: 'M1' } })); X.S[k] = 1; await say(X[call](t, o)); if (!t.msgs.length) await X[call](t, o); const one = X.S.prows.size === 1 && t.msgs.length === 1; await X[call](t, o); return one && X.S.prows.size === 2; }, D + '5: ' + nm + ' – ' + (k === 'failEmit' ? 'line not saved' : 'answer lost') + ', sent again: one job');
  await run(async () => { const X = mk(), t = put(X, tk({ portal: { requestId: '9' } })); X.S.failIns = 1; const w = await say(X.queuePortal(t, { decision: 'Message', text: 'hi' })); return /^Not queued: Failed to fetch/.test(w) && !t.msgs.length && !X.S.prows.size; }, D + '5: a portal message that was not queued says so');
  ok(!/fixedId: 'out_smorem_'/.test(app) && !/'r' \+ Date\.now\(\)/.test(app) && /newEmail: !mid, replyMid: mid/.test(app) && !/if \(after\) await emit\('update', no, after\);\n        (fwdTo|toast\('Reply)/.test(app), D + '5: SMO emails have no new id at each press; a status that fails after the email never leaves the text in the box');
  // D4
  const W = (X, t, call, refused) => X.waSendOnce(t.no, '010', 'hi', { waits: [1, 1], line: () => X.emit('msg.sms', t.no, { channel: 'whatsapp', via: 'team', state: 'Queued', text: 'hi' }), call, refused: refused || ((ev, x) => X.emit('msg.sms.state', t.no, { ref: ev.id, state: 'Failed', error: x.message })) });
  const srvQ = (X, lost) => async (ev) => { X.S.calls = (X.S.calls || 0) + 1; if (!X.S.wa.has(ev.id)) X.S.wa.set(ev.id, { id: ev.id, status: 'queued' }); if (lost.n) { lost.n--; throw new Error('Failed to fetch'); } return { note: 'queued' }; };
  await run(async () => { const X = mk(), t = put(X, tk({})), r = await W(X, t, srvQ(X, { n: 1 })); return r.already && X.S.wa.size === 1 && t.msgs.length === 1 && t.msgs[0].state === 'Queued' && !X.waUnsure(t.msgs[0]); }, D + '4: the answer was lost but the server has the message – found, not Failed, not sent again');
  await run(async () => { const X = mk(), t = put(X, tk({})); X.S.offline = true; const lost = { n: 1 }, w = await say(W(X, t, srvQ(X, lost))); const mid = X.waUnsure(t.msgs[0]) && t.msgs[0].state === 'Queued'; await W(X, t, srvQ(X, lost)); return /Not confirmed yet/.test(w) && mid && X.S.wa.size === 1 && t.msgs.length === 1; }, D + '4: no connection – "Not confirmed yet", and the same text again has the same reference');
  await run(async () => { const X = mk(), t = put(X, tk({})); const w = await say(W(X, t, async () => { throw new Error('Failed to fetch'); })); const st = t.msgs[0].state; const lost = { n: 0 }; await W(X, t, srvQ(X, lost)); return /did not reach/.test(w) && st === 'Not confirmed' && t.msgs.length === 1 && t.msgs[0].state === 'Queued' && X.S.wa.has(t.msgs[0].id); }, D + '4: it never reached the server – said so, and Send again uses the same line');
  await run(async () => { const X = mk(), t = put(X, tk({})); const w = await say(W(X, t, async () => { throw Object.assign(new Error('Hourly limit'), { refused: true }); })); return w === 'Hourly limit' && t.msgs[0].state === 'Failed'; }, D + '4: a real refusal is Failed');
  await run(async () => { const X = mk(), t = put(X, tk({})); X.S.offline = true; await say(W(X, t, srvQ(X, { n: 1 }))); X.S.offline = false; [...X.S.wa.values()][0].status = 'failed'; await W(X, t, srvQ(X, { n: 0 })); await W(X, t, srvQ(X, { n: 0 })); return X.S.wa.size === 3; }, D + '4: failed on the Chronic PC, or a confirmed one repeated on purpose, is a new message');
  await run(async () => { const pc = (r) => new Function('SB', grab(app, 'portalCall') + '\nreturn portalCall;')({ functions: { invoke: async () => r } })({}).then(() => null, (e) => e); const c = (s) => ({ error: { message: 'm', context: { status: s, json: async () => ({ error: 'why' }) } } });
    const a = await pc(c(400)), b = await pc(c(500)), d = await pc({ error: { message: 'Failed to send a request', context: new Error('x') } }), e = await pc({ data: { error: 'no' } }); return a.refused === true && a.message === 'why' && b.refused === false && d.refused === false && e.refused === true; }, D + '4: only an answer of the server counts as a refusal');
  for (const f of ['waReplyPanel', 'msgDialog']) ok(/await waSendOnce\(no, /.test(grab(app, f)) && !/if \(ev\) \{ try/.test(grab(app, f)), D + '4: ' + f + ' sends through it');
  { const srv2 = fs.readFileSync(path.join(root, 'supabase/functions/portal/index.ts'), 'utf8'); const part = (a) => srv2.slice(srv2.indexOf("case '" + a + "': {"), srv2.indexOf("case '" + a + "': {") + 3500); ok(['wa_direct', 'wa_thread_reply'].every((a) => part(a).indexOf(".eq('ref', ref)") > 0 && part(a).indexOf(".eq('ref', ref)") < part(a).indexOf('waPut(')), D + '4: the server looks for the reference before it queues'); }
}
// ===== STEP2-D END =====

// ===== STEP2-E START =====
// ---- 26 Dec 2026 (23b), the review of step 2: what answers a ticket, the Update button, the kept id of a send, WhatsApp files and numbers. The real functions run here ----
{
  const has = (n) => { try { grab(app, n); return true; } catch { return false; } }, src = (L) => L.filter((x, i, a) => has(x) && a.indexOf(x) === i);
  const run = async (m, f) => { let r; try { r = await f(); } catch (e) { r = e.message; } ok(r === true, '23b ' + m + (r === true ? '' : ' (' + r + ')')); };
  const world = () => {
    const names = src(['PRESENCE_SINCE', 'PRES_STATES', 'CR_TAG', 'SMO_DOMAIN', 'isSmoAddr', 'mccStatusOnly', 'reopenKind', 'REOPEN_TEXT', 'lastAgentOut', 'isAutoSubject', 'normMid', 'threadKeys', 'setStatus', 'clearCR', 'agentGroupsOf', 'presenceOk', 'agentAway', 'applyOutState', 'finalOf', 'reopenFor', 'applyEv', 'emit', 'BIZ_TZ', 'TZ_OFF', 'tzOff', 'bizParts', 'bizAt', 'bizDay0', 'nextStart', 'bizAdd', 'bizBetween',
      'outlookAside', 'othersWait', 'answersTicket', 'replyWay', 'replyTime', 'repliesOf', 'msgsWithMerged', 'familyOf', 'mergeReopens', 'firstReplyAt', 'teamStarted', 'DONE_ST', 'slaOf', 'lastReplyAt', 'needsReply', 'NR_FROM', 'unanswered', 'noReplySaid', 'PORTAL_FINAL', 'isPortal', 'recipTokens', 'recipKey', 'recipText', 'ownMailbox', 'isOwnRecip', 'isAutomatedMail', 'isAutoIn', 'mailNorm', 'refusedOn', 'clientMails', 'replyAllOf'].filter((x) => new RegExp('(const|function) ' + x + '\\b').test(app)));
    const W = new Function(`let NOW = '', SEQ = 0; const setNow = (x) => { NOW = x; }, nowIso = () => NOW, rand = () => String(++SEQ), me = () => 'Agent A', MACHINE = 'pc', toast = () => {}, canEOB = () => false, isPSP = () => false, scheduleRender = () => {}, FULL_FOLD_TYPES = new Set(), portalFollowMerge = () => {};
      const LOG = [], SB = { from: () => ({ insert: async (x) => { LOG.push(x); return { error: null }; } }) }, STORE = { events: new Map() };
      const DB = { tickets: new Map(), reqs: new Map(), ignored: new Map(), processed: new Set(), mids: new Set(), avail: {}, presence: {}, team: [], midTicket: new Map(), convTicket: new Map(), outState: new Map(), maxSeq: 0, settings: { general: { mailbox: 'chronic@sarwa.life' }, presence: { on: false }, agents: [], paused: ['Pending'], sla: { Medium: { first: 4, resolve: 16 } }, hours: { days: [0, 1, 2, 3, 4], start: 9, end: 17 } } };
      const dbApply = (e) => applyEv(DB, e);\n` + names.map((n) => grab(app, n)).join('\n') + '\nreturn { DB, LOG, setNow, ' + names.join(', ') + ' };')();
    let k = 0; W.ev = (type, t, d, ts, by = 'System') => W.applyEv(W.DB, { id: 'e' + (++k), ts, by, type, t, d });
    W.mk = (no, ts, x = {}) => W.ev('ticket.create', null, { no, subject: 'Request ' + no, status: 'Open', agent: '', priority: 'Medium', requester: { email: 'c@client.example' }, createdAt: ts, ...x }, ts);
    W.in = (no, ts, x = {}) => W.ev('msg.in', no, { key: no + ts, date: ts, fromName: 'Client', fromEmail: 'c@client.example', to: 'chronic@sarwa.life', subject: 'Request', ...x }, ts);
    W.out = (no, ts, x = {}, st = 'sent') => { const outId = 'o' + (++k); W.ev('msg.out', no, { outId, to: 'c@client.example', subject: 'RE: Request', html: 'answer ' + k, ...x }, ts, 'Agent A'); if (st) W.ev('out.status', no, { outId, status: st, sentAt: ts }, ts); };
    W.wa = (no, ts) => W.ev('msg.sms', no, { to: '010…', channel: 'whatsapp', state: 'Sent', waReply: true, text: 'x' }, ts, 'Agent A');
    W.g = (no) => W.DB.tickets.get(no); return W;
  };
  const T = (d, h = '10:00') => new Date('2026-12-' + d + 'T' + h + ':00+02:00').toISOString(), AP = { fromEmail: 'approval@sarwa.life' }, toAP = { to: 'Approval@sarwa.life' }, SMO = { fromEmail: 'x@healpath.care' };

  // A7: a reply to the Approval team / SMO
  await run('E A7: the Approval team opened the ticket: the reply to them answers it, in time', () => { const w = world(); w.mk('T', T(20), { requester: { email: AP.fromEmail } }); w.in('T', T(20), { ...AP, initial: true }); const open = w.needsReply(w.g('T')); w.out('T', T(20, '11:00'), toAP); const t = w.g('T'), s = w.slaOf(t); return open && !w.needsReply(t) && !w.unanswered(t) && !s.frPending && !s.frLate; });
  await run('E A7: the client is answered, the Approval team writes, we answer them: nothing left to answer', () => { const w = world(); w.mk('T', T(20)); w.in('T', T(20), { initial: true }); w.out('T', T(20, '11:00')); w.in('T', T(20, '12:00'), AP); const open = w.needsReply(w.g('T')) && !!w.unanswered(w.g('T')); w.out('T', T(20, '13:00'), toAP); return open && !w.needsReply(w.g('T')) && !w.unanswered(w.g('T')); });
  await run('E A7: SMO opened the ticket: the first reply is not pending or late after we answered', () => { const w = world(); w.mk('T', T(20), { requester: { email: SMO.fromEmail } }); w.in('T', T(20), { ...SMO, initial: true }); w.out('T', T(20, '11:00'), { to: SMO.fromEmail }); const s = w.slaOf(w.g('T')); return !w.needsReply(w.g('T')) && !s.frPending && !s.frLate && s.frAt === Date.parse(T(20, '11:00')); });
  await run('E A7: a client who still waits is never hidden by an answer to the Approval team / SMO', () => { for (const [who, to] of [[AP, toAP], [SMO, { to: SMO.fromEmail }]]) { const w = world(); w.mk('T', T(20)); w.in('T', T(20), { initial: true }); w.in('T', T(20, '12:00'), who); w.out('T', T(20, '13:00'), to); const t = w.g('T'); if (!w.needsReply(t) || !w.unanswered(t) || w.firstReplyAt(t)) return 'hidden: ' + who.fromEmail; } return true; });
  await run('E A7: a new email that failed waits for nobody: not "Replied – awaiting"', () => { const f = (st) => { const w = world(); w.mk('N', T(20), { source: 'outbound' }); w.out('N', T(20), { newEmail: true, exact: true, to: 'p@x.example' }, st); return w.needsReply(w.g('N')); }; return f('error') === true && f('cancelled') === true && f('sent') === false && f('') === false; });
  { const sql = fs.readFileSync(path.join(root, 'supabase/migrations/20261231280100_failed_replies_do_not_close.sql'), 'utf8').replace(/--.*$/gm, ''), a = sql.slice(sql.indexOf('function public.answered_due')).replace(/\s+/g, ' ');
    ok(/and lower\(coalesce\(m\.d->>'fromEmail', ''\)\) not like '%approval@sarwa\.life%' and coalesce\(o\.d->>'to', ''\) ~ '\[\^;,\\s\]' and not exists \(select 1 from regexp_split_to_table/.test(a) && (() => { let d = 0; for (const c of sql.replace(/'[^']*'/g, '')) { if (c === '(') d++; if (c === ')' && --d < 0) return false; } return d === 0; })(), '23b E A7 (database): an email only to the Approval team answers what the Approval team wrote, never the client'); }

  await run('E A7: Reply All with Approval / SMO in To and the client in Cc answers the client; a Cc to a colleague does not', () => { for (const [who, to] of [[AP, toAP], [SMO, { to: SMO.fromEmail }]]) { const f = (cc) => { const w = world(); w.mk('T', T(20)); w.in('T', T(20), { initial: true }); w.in('T', T(20, '12:00'), who); w.out('T', T(20, '13:00'), { ...to, cc }); return w.g('T'); }, w = world(); const a = f('Client <c@client.example>; chronic@sarwa.life'), b = f('boss@sarwa.life; chronic@sarwa.life'); void w; const chk = (cc) => { const w2 = world(); w2.mk('T', T(20)); w2.in('T', T(20), { initial: true }); w2.in('T', T(20, '12:00'), who); w2.out('T', T(20, '13:00'), { ...to, cc }); return [w2.needsReply(w2.g('T')), !!w2.unanswered(w2.g('T'))].join(); }; if (!a || !b || chk('Client <c@client.example>; chronic@sarwa.life') !== 'false,false' || chk('boss@sarwa.life; chronic@sarwa.life') !== 'true,true') return who.fromEmail; } return true; });
  { const q = fs.readFileSync(path.join(root, 'supabase/migrations/20261231280100_failed_replies_do_not_close.sql'), 'utf8'); ok(/position\(lower\(m\.d->>'fromEmail'\) in lower\(coalesce\(o\.d->>'cc', ''\)\)\) = 0/.test(q), '23b E A7 (database): the client in Cc has the answer there too'); }

  // A1: WhatsApp after a merge
  const merged = (x = {}) => { const w = world(); w.mk('B', T(20)); w.in('B', T(20), { initial: true }); if (!x.openMail) { w.out('B', T(20, '11:00')); w.ev('update', 'B', { status: 'Resolved' }, T(20, '11:05'), 'Agent A'); } w.mk('A', T(21), { waThread: true, waPhone: '010…' }); w.in('A', T(21), { wa: true, fromEmail: '', initial: true }); if (x.before) w.wa('A', T(21, '11:00')); w.ev('merge', 'A', { into: 'B', reopen: true }, T(21, '12:00'), 'Agent A'); return w; };
  for (const on of ['A', 'B']) await run('E A1: a WhatsApp ticket merged into an email ticket, answered on WhatsApp (line kept on ' + (on === 'A' ? 'the merged ticket' : 'the target') + '): nothing left to answer', () => { const w = merged(), open = w.g('B').status === 'Open' && w.needsReply(w.g('B')); w.wa(on, T(21, '13:00')); return open && !w.needsReply(w.g('B')) && !w.unanswered(w.g('B')); });
  await run('E A1: the sender of an unanswered email still waits after that WhatsApp answer, and an answer from before the merge counts only for its own ticket', () => { const w = merged({ openMail: true }); w.wa('B', T(21, '13:00')); const v = merged({ openMail: true }); v.wa('A', T(21, '13:00')); const u = merged({ openMail: true, before: true }); return w.needsReply(w.g('B')) && !!w.unanswered(w.g('B')) && v.needsReply(v.g('B')) && u.needsReply(u.g('B')); });
  await run('E A1: a duplicate merged after "Answered by phone" does not reopen the ticket; one that came after the call does', async () => { const f = async (at) => { const w = world(); w.mk('B', T(20)); w.in('B', T(20), { initial: true }); w.mk('A', T(20, at)); w.in('A', T(20, at), { initial: true }); w.ev('update', 'B', { status: 'Resolved', _noReplyWhy: 'Answered by phone', _noReplyAt: T(20, '12:00') }, T(20, '12:00'), 'Agent A'); w.setNow(T(20, '13:00')); await w.emit('merge', 'A', { into: 'B' }); return w.g('B').status; }; return await f('10:30') === 'Resolved' && await f('12:30') === 'Open'; });

  // A2: the real Update button; a colleague changes a field while "No reply was sent" is open
  { const a = app.indexOf('onclick: async () => {\n        const vals = read(), live = ') + 9, code = app.slice(a, app.indexOf("\n      } }, 'Update')", a) + 8);
    const press = async (before, now, colleague, why = 'Answered by phone') => { before = { ...before }; const t = { ...before }, out = [], said = []; const f = new Function('t', 'before', 'now', 'colleague', 'out', 'said', 'why', `const no = 'T', DB = { tickets: new Map([['T', t]]) }, base = { ...before }, read = () => now, folders = () => [], stName = (x) => x, isDone = (s) => ['Resolved', 'Closed'].includes(s), replyGate = async () => { Object.assign(t, colleague); return why ? { why } : null; }, noReplyFields = (g) => g && g.why ? { _noReplyWhy: g.why } : {}, emit = async (ty, n, d) => { out.push(d); }, toast = (m) => said.push(m), drawSide = () => {}, queueAssignAfterMove = async () => {}, CARDS = { cache: new Map() }, afterDone = () => said.push('done'), pendingDialog = () => {}; let sideNote = '';\n` + grab(app, 'SIDE_LABEL') + '\n' + grab(app, 'sideChanges') + '\nreturn ' + code + ';')(t, before, now, colleague, out, said, why); await f(); return { out, said: said.join(' | ') }; };
    { const t = { status: 'Open', agent: '', priority: 'Medium' }, out = [], said = [], now = { ...t }; const go = new Function('t', 'now', 'out', 'said', `const no = 'T', DB = { tickets: new Map([['T', t]]) }, before = { ...t }, base = { ...t }, read = () => ({ ...now }), folders = () => [], stName = (x) => x, isDone = (s) => ['Resolved', 'Closed'].includes(s), replyGate = async () => ({ why: 'x' }), noReplyFields = () => ({}), emit = async (ty, n, d) => { out.push(d); Object.assign(t, d); }, toast = (m) => said.push(m), drawSide = () => {}, queueAssignAfterMove = async () => {}, CARDS = { cache: new Map() }, cardLearn = async () => {}, pendingDialog = () => {}, afterDone = () => {}; let sideNote = '';\n` + grab(app, 'sideChanges') + '\n' + grab(app, 'SIDE_LABEL') + '\nreturn ' + code.replace(/\}\s*$/, '}'))(t, now, out, said);
      now.agent = 'Sara'; await go(); now.agent = 'Omar'; now.priority = 'High'; await go(); now.priority = 'Medium'; await go();
      ok(JSON.stringify(out) === '[{"agent":"Sara"},{"agent":"Omar","priority":"High"},{"priority":"Medium"}]' && !said.some((x) => /colleague|Nothing/.test(x)), '23b: E A2 my own second change of the same field is saved, also back to the first value (' + JSON.stringify(out) + ')'); }
    const D0 = { status: 'Open', priority: 'Medium', type: '' }, N = { status: 'Resolved', priority: 'High', type: 'Renewal' };
    await run('E A2: only the field the colleague changed is left out; status, type and the reason are saved, and it is said', async () => { const r = await press(D0, N, { priority: 'Low' }); return r.out.length === 1 && JSON.stringify(r.out[0]) === '{"status":"Resolved","type":"Renewal","_noReplyWhy":"Answered by phone"}' && /Priority/.test(r.said) && /other changes are saved/.test(r.said) ? true : JSON.stringify(r); });
    await run('E A2: the status itself changed meanwhile: no reason is written; nothing left to save is said', async () => { const r = await press(D0, N, { status: 'Pending' }), q = await press(D0, { ...D0, status: 'Resolved' }, { status: 'Pending' }); return JSON.stringify(r.out) === '[{"priority":"High","type":"Renewal"}]' && !q.out.length && /Nothing was saved/.test(q.said) ? true : JSON.stringify([r, q]); });
    await run('E A2: nobody else changed anything: as before; "I will write the reply" saves nothing', async () => { const r = await press(D0, N, {}), q = await press(D0, N, {}, ''); return r.out.length === 1 && r.out[0].priority === 'High' && r.said === 'done' && !q.out.length; }); }

  // D3 / D5: the kept id. real = the clock the app sees
  const send = () => { const names = src(['familyOf', 'hashStr', 'isAutoSubject', 'isAutomatedMail', 'recipTokens', 'recipKey', 'recipText', 'ownMailbox', 'isOwnRecip', 'hasMailAddr', 'ticketHasEmail', 'isAutoIn', 'mailNorm', 'refusedOn', 'clientMails', 'replyAllOf', 'replySubject', 'sameReplySig', 'recentSameReply', 'PEND_KEY', 'pendAll', 'pendKey', 'pendGet', 'pendSet', 'pendFile', 'PEND_FRESH', 'pendResolve', 'notSavedYet', 'upPath', 'saysAttached', 'confirmNoFile', 'MCC_NO_FILES', 'queueReply', 'portalQueueRow', 'queuePortal', 'queueMcc', 'normTxt', 'portalSameText', 'confirmSameText', 'waUnsure', 'waRowOf', 'waSendOnce'].filter((x) => new RegExp('(const|function) ' + x + '\\b').test(app)));
    return new Function('RealDate', `const S = { store: {}, rows: new Map(), prows: new Map(), wa: new Map(), late: [], asks: [], yes: true, n: 0, now: RealDate.parse('2026-12-20T10:00:00Z') };
      class Date extends RealDate { constructor(...a) { if (a.length) super(...a); else super(S.now); } static now() { return S.now; } }
      const lsGet = (k, d) => k in S.store ? S.store[k] : d, lsSet = (k, v) => { S.store[k] = v; }, me = () => 'A', HD = 'hd', rand = () => String(++S.n), safeName = (x) => x, FS = { write: async () => {} }, rel = () => 'x', fmtDate = (x) => x, toast = () => {}, scheduleRender = () => {}, confirm = (m) => { S.asks.push(m); return S.yes; };
      const htmlToPlain = (h) => String(h || '').replace(/<[^>]+>/g, ' ').trim(), withRef = (t, h) => h, textToHtml = (x) => x, portalCall = async () => ({}), isPortal = (t) => !!t.portal, portalBusy = () => false, PORTAL_FINAL = [], PORTAL_DRY = false, portalLiveOk = () => true, portalRecipient = () => 'member', portalBytes = () => 1, MCC_DECISIONS = ['Approved'], MCC_COMMENT_MAX = 1000, mccWithCallCenter = () => false, isDone = () => false, ME = {};
      const DB = { tickets: new Map(), settings: { general: { mailbox: 'chronic@sarwa.life' } } };
      const q = (m) => ({ insert: async (r) => { if (m.has(r.id)) return { error: { message: 'duplicate key value violates unique constraint' } }; m.set(r.id, { ...r }); return { error: null }; }, select: () => ({ eq: (c, v) => ({ maybeSingle: async () => S.offline ? { data: null, error: { message: 'offline' } } : { data: m.get(v) || null, error: null } }) }) });
      const SB = { from: (n) => q(n === 'outbox' ? S.rows : n === 'portal_outbox' ? S.prows : S.wa) };
      const put = (type, no, d, id) => { const t = DB.tickets.get(no), at = new Date().toISOString(); if (type === 'msg.out') t.msgs.push({ kind: 'out', id, at, state: 'queued', ...d }); if (type === 'portal.queued') t.msgs.push({ kind: 'out', portal: true, id, at, state: 'queued', ...d }); if (type === 'msg.sms') t.msgs.push({ kind: 'sms', id, at, ...d }); if (type === 'msg.sms.state') t.msgs.find((m) => m.id === d.ref).state = d.state; if (type === 'note') t.msgs.push({ kind: 'note', id, at, ...d }); };
      // fail: 'lost' = saved, only the answer is lost (the line arrives with the next loadEvents); 'no' = not saved
      const emit = async (type, no, d) => { const id = 'ev' + (++S.n), f = S.fail; S.fail = ''; if (f === 'lost') S.late.push([type, no, d, id]); if (f) throw new Error('Failed to fetch'); put(type, no, d, id); return { id, d }; };
      const loadEvents = async () => S.late.length, catchUp = () => { for (const x of S.late.splice(0)) put(...x); };\n` + names.map((n) => grab(app, n)).join('\n') + '\nreturn { S, DB, emit, catchUp, ' + names.join(', ') + ' };')(Date); };
  const MAIL = { to: 'client@co.com', cc: '', subject: 'RE: x', html: '<p>Reminder</p>', files: [], reminder: true }, DAY = 864e5;
  const WAY = [['a reminder by email', (X, t) => X.queueReply(t, MAIL), 'rows', (t) => t.msgs.filter((m) => m.outId)], ['a portal message', (X, t) => X.queuePortal(t, { decision: 'Message', text: 'the same reminder text' }), 'prows', (t) => t.msgs.filter((m) => m.jobId)], ['a Call Center reply', (X, t) => X.queueMcc(t, { teamStatus: 'Approved', text: 'the same comment text' }), 'prows', (t) => t.msgs.filter((m) => m.jobId)]];
  const start = (o) => { const X = send(), t = { no: 'CHR-000001', requester: { name: 'C', email: 'client@co.com' }, subject: 'x', mergedFrom: [], msgs: [{ kind: 'in', id: 'i', at: '2026-12-19T10:00:00Z', fromEmail: 'client@co.com', subject: 'x', mid: '<m>' }], ...o }; X.DB.tickets.set(t.no, t); return { X, t }; };
  const say = (p) => p.then(() => '', (e) => e.message || String(e));
  for (const [nm, go, rows, lines] of WAY) { const P = rows === 'prows' ? { portal: { requestId: '9' }, mcc: nm.includes('Call') ? { requestNo: 'M1' } : undefined } : {};
    await run('E D3: ' + nm + ' whose line was saved but the answer lost: the same text 3 days later goes (asked once), never "queued" with nothing queued', async () => { const { X, t } = start(P); X.S.fail = 'lost'; const w = await say(go(X, t)); X.catchUp(); for (const r of X.S[rows].values()) r.status = 'sent'; t.msgs.forEach((m) => { if (m.kind === 'out') m.state = 'sent'; }); X.S.now += 3 * DAY; const e = await say(go(X, t)); return !!w && !e && X.S[rows].size === 2 && lines(t).length === 2 && X.S.asks.length === 1 ? true : JSON.stringify([w, e, X.S[rows].size, lines(t).length, X.S.asks]); });
    await run('E D3: ' + nm + ': the agent says no: nothing goes and it is said', async () => { const { X, t } = start(P); X.S.fail = 'lost'; await say(go(X, t)); X.catchUp(); X.S.now += 3 * DAY; X.S.yes = false; const e = await say(go(X, t)); return /not sent again/.test(e) && X.S[rows].size === 1 && lines(t).length === 1 ? true : e + X.S[rows].size; });
    await run('E D3: ' + nm + ' whose line was never saved, 3 days later: no reply line dated today – a note tells it, then the new one goes', async () => { const { X, t } = start(P); X.S.fail = 'no'; await say(go(X, t)); X.S.now += 3 * DAY; const e = await say(go(X, t)); const n = t.msgs.filter((m) => m.kind === 'note'); return !e && X.S[rows].size === 2 && lines(t).length === 1 && n.length === 1 && n[0].auto === true && /line was not saved/.test(n[0].html) && X.S.asks.length === 1 ? true : JSON.stringify([e, X.S[rows].size, t.msgs]); });
    await run('E D3: ' + nm + ' sent again within minutes: one message; sent again later on purpose: two', async () => { const { X, t } = start(P); X.S.fail = 'no'; await say(go(X, t)); X.S.now += 6e5; const e = await say(go(X, t)), one = X.S[rows].size === 1 && lines(t).length === 1 && !X.S.asks.length; X.S.now += DAY; const f = await say(go(X, t)); return !e && !f && one && X.S[rows].size === 2 && lines(t).length === 2; });
    await run('E D3: ' + nm + ': the first try cannot be checked: nothing new goes', async () => { const { X, t } = start(P); X.S.fail = 'no'; await say(go(X, t)); X.S.offline = true; const e = await say(go(X, t)); return /could not check/.test(e) && X.S[rows].size === 1 && lines(t).length === 0 ? true : e; }); }
  await run('E D3: the first try is on the ticket and failed on the mail PC ("check Sent Items"): the agent decides, it is not called queued', async () => { const { X, t } = start({}); X.S.fail = 'lost'; await say(X.queueReply(t, MAIL)); X.catchUp(); [...X.S.rows.values()][0].status = 'error'; X.S.now += 6e5; const e = await say(X.queueReply(t, MAIL)); return !e && X.S.rows.size === 2 && /did not go through/.test(X.S.asks[0] || '') && /did not arrive/.test(X.S.asks[0]); });
  await run('E D3: an automatic email never asks and never goes twice', async () => { const { X, t } = start({}), A = { ...MAIL, auto: true, reminder: false }; X.S.fail = 'no'; await say(X.queueReply(t, A)); X.S.now += 3 * DAY; await say(X.queueReply(t, A)); return X.S.rows.size === 1 && !X.S.asks.length && t.msgs.filter((m) => m.outId).length === 1; });
  { const wa = (X, t) => X.waSendOnce(t.no, '010', 'hello', { waits: [1], line: () => X.emit('msg.sms', t.no, { channel: 'whatsapp', state: 'Queued', text: 'hello' }), refused: async () => {}, call: async (ev) => { const had = X.S.wa.has(ev.id); if (!had) X.S.wa.set(ev.id, { id: ev.id, status: 'queued' }); if (X.S.cut) { X.S.cut = false; throw new Error('Failed to fetch'); } return had ? { ok: true, already: true } : { ok: true, note: 'queued' }; } });
    const first = async () => { const o = start({}); o.X.S.cut = true; o.X.S.offline = true; await say(wa(o.X, o.t)); o.X.S.offline = false; return o; };
    await run('E D3: WhatsApp – the same text days later is a new message (asked once), not swallowed', async () => { const { X, t } = await first(); [...X.S.wa.values()][0].status = 'sent'; X.S.now += 3 * DAY; const r = await wa(X, t); return X.S.wa.size === 2 && !r.already && X.S.asks.length === 1; });
    await run('E D3: WhatsApp – sent again within minutes stays one message, and nobody reads "queued" for it', async () => { const { X, t } = await first(); X.S.now += 6e5; const r = await wa(X, t); const b = await first(); b.X.S.offline = true; const s = await wa(b.X, b.t); return X.S.wa.size === 1 && b.X.S.wa.size === 1 && /not sent twice/.test(r.note) && /not sent twice/.test(s.note || ''); }); }

  // D3: Portal and Email ticked, the email part failed: Send again does only the email part. The real send() of the reply box
  { const a = app.indexOf('  async function send() {'), code = app.slice(a, app.indexOf('\n  function drawTop() {', a));
    const box = () => new Function(`const L = { portal: [], mail: [], said: [], failMail: 0 }, V = { text: 'Hello', mail: true, portal: true }; const no = 'T', t = { no, portal: { requestId: '9' }, msgs: [] }, DB = { tickets: new Map([['T', t]]), settings: { signature: {} } }, files = [], inlineImgs = new Map(), ce = { focus() {}, set innerHTML(x) { V.text = x; } }, sendBtn = {}, afterSel = { value: '' }, toIn = { value: 'c@x.example', focus() {} }, ccIn = { value: '' }, mccDec = {}, mode = 'reply'; let n = 0;
      let chMail = true, chPortal = true, portalWent = null; const set = (x) => { Object.assign(V, x); chMail = V.mail; chPortal = V.portal; };
      const drawFiles = () => {}, bodyForSend = () => ({ html: V.text, inline: [] }), htmlToPlain = (x) => String(x).trim(), me = () => 'A', toast = (m) => L.said.push(m), afterSplit = () => null, confirmOtherTicketNo = () => true, confirmLimitContradiction = () => true, fillRecipients = () => {}, isDual = () => true, isPortal = () => true, isDone = () => false, smoPortalBlocked = () => false, portalMailOverlap = () => '', isAr = () => false, fillPlaceholders = () => '', recentSameReply = () => null, PORTAL_FINAL = [], portalLetterAsk = () => false, replyIdNew = () => 'r' + (++n), portalRecipient = () => 'member', removedFrom = () => [], replyAllOf = () => ({}), recipTokens = () => [1], replySubject = () => 'RE', pendFile = (f) => f.name;
      const queuePortal = async (t, o) => { L.portal.push(o); return 'pd'; }, queueReply = async (t, o) => { if (L.failMail) { L.failMail--; throw Object.assign(new Error('it is queued, but its line is not on the ticket yet'), { queued: true }); } L.mail.push(o); };\n` + code + '\nreturn { L, V, set, send };')();
    await run('E D3: Portal + Email, the email line failed: Send again queues only the email, with the same reply id', async () => { const b = box(); b.L.failMail = 1; await b.send(); await b.send(); return b.L.portal.length === 1 && b.L.mail.length === 1 && b.L.mail[0].replyId === b.L.portal[0].replyId && /not sent twice/.test(b.L.said.join()) && !/not queued – it is queued/.test(b.L.said.join()) ? true : JSON.stringify(b.L); });
    await run('E D3: another text, only Portal ticked, or the same text later on purpose: the portal gets it again', async () => { const b = box(); b.L.failMail = 1; await b.send(); b.set({ text: 'Changed' }); await b.send(); const c = box(); c.L.failMail = 1; await c.send(); c.set({ mail: false }); await c.send(); const d = box(); await d.send(); d.set({ text: 'Hello' }); await d.send(); return [b, c, d].every((x) => x.L.portal.length === 2) ? true : [b, c, d].map((x) => x.L.portal.length).join(); }); }

  // D1: who the reply goes to
  await run('E D1: "Delivery status of card …" from a person is a client email (also one marked automatic before); the real notification is not', () => { const f = (x) => { const w = world(); w.mk('B', T(19)); w.in('B', T(19), { initial: true, fromEmail: 'client@co.com' }); w.in('B', T(20), x); return w.replyAllOf(w.g('B')).toList[0].email; };
    return f({ fromEmail: 'broker@b.com', subject: 'Delivery status of card 123' }) === 'broker@b.com' && f({ fromEmail: 'broker@b.com', subject: 'Delivery status of card 123', automated: true }) === 'broker@b.com' && f({ fromEmail: 'postmaster@b.com', subject: 'Delivery status of card 123' }) === 'client@co.com' && f({ fromEmail: 'mail@b.com', subject: 'Delivery Status Notification (Failure)' }) === 'client@co.com' && f({ fromEmail: 'broker@b.com', subject: 'Automatic reply: x', automated: true }) === 'client@co.com'; });
  await run('E D1: only the out-of-office of a copied person came: the reply goes to the client, not into that thread', () => { const w = world(); w.mk('N', T(20), { source: 'outbound', requester: { name: 'Client', email: 'client@co.com' } }); w.out('N', T(20), { newEmail: true, exact: true, to: 'client@co.com', cc: 'boss@co.com' }); w.in('N', T(20, '11:00'), { fromEmail: 'boss@co.com', subject: 'Automatic reply: x', automated: true }); const R = w.replyAllOf(w.g('N')); const own = world(); own.mk('N', T(20), { requester: { email: 'client@co.com' } }); own.in('N', T(20, '11:00'), { fromEmail: 'Client@co.com', subject: 'Automatic reply: x', automated: true });
    return R.toList.map((x) => x.email).join() === 'client@co.com' && R.ccList.map((x) => x.email).join() === 'boss@co.com' && !w.clientMails(w.g('N')).length && own.clientMails(own.g('N')).length === 1; });

  // B3 / B5: a page of plain objects
  const E = `const el = (tag, a, ...k) => { const n = { tag, ...(a || {}), kids: k.flat(9), value: (a && a.value) || '', dataset: {}, focus() {}, append(...x) { n.kids.push(...x); }, replaceChildren(...x) { n.kids = x.flat(9); } }; return n; }, opt = (v, l, s) => el('option', { value: v }, l);`;
  const all = (n) => n && n.kids ? [n, ...n.kids.flatMap(all)] : [n], text = (n) => all(n).filter((x) => typeof x === 'string').join(' ');
  await run('E B3: a missing WhatsApp file offers no "load it from the email"; an email file still does', () => { const f = new Function(E + 'const attProblems = () => [{ name: "voice.ogg", why: "x" }], fmtSize = () => "", retryAtts = () => {};\n' + grab(app, 'attProblemBox') + '\nreturn attProblemBox;')(); const w = f({ key: 'wa:1', wa: true }, {}), m = f({ key: 'inbox/1.msg' }, {}); return !all(w).some((x) => x && x.tag === 'button') && !/mailbox/.test(text(w)) && /team phone/.test(text(w)) && all(m).some((x) => x && x.tag === 'button') && /mailbox/.test(text(m)); });
  { const tick = () => new Promise((r) => setTimeout(r, 1)); const panel = async (answers) => { const X = new Function('answers', E + `const L = { lines: [], calls: [], said: [] }, t = { waPhone: '010•••222', memberName: 'Omar', member: '1' }, DB = { tickets: new Map([['T', t]]), settings: { messaging: {} } }, DEFAULTS = {}, me = () => 'A', toast = (m) => L.said.push(m);
        const portalCall = async (b) => { L.calls.push(b); if (b.check) return answers.length > 1 ? answers.shift() : answers[0]; return { ok: true, note: 'queued' }; }, emit = async (ty, no, d) => { L.lines.push(d); return { id: 'e1' }; }, waSendOnce = async (no, to, text, o) => { L.key = to; return o.call(await o.line()); };\n` + grab(app, 'waReplyPanel') + '\nreturn { L, root: waReplyPanel("T", null) };')(answers); X.nodes = () => all(X.root); X.send = X.nodes().find((x) => x && x.tag === 'button' && /Send on WhatsApp/.test(text(x))); X.nodes().find((x) => x && x.tag === 'textarea').value = 'hi'; X.press = async () => { if (!X.send.disabled) await X.send.onclick(); await tick(); }; await tick(); return X; };
    await run('E B5: the box shows and saves the number the server sends to', async () => { const X = await panel([{ ok: true, check: true, to: '011•••444' }]); const seen = text(X.root); await X.press(); return /011•••444/.test(seen) && !/010•••222|Omar/.test(seen) && X.L.lines.length === 1 && X.L.lines[0].to === '011•••444' && X.L.lines[0].toName === '' ? true : seen + JSON.stringify(X.L); });
    await run('E B5: the number changed since it was shown: nothing goes until Send is pressed again', async () => { const X = await panel([{ ok: true, to: '010•••222' }, { ok: true, to: '011•••444' }]); await X.press(); const none = !X.L.lines.length && /011•••444/.test(text(X.root)); await X.press(); return none && X.L.lines.length === 1 && X.L.lines[0].to === '011•••444'; });
    await run('E B5: two numbers: Send works only after a choice, and the choice is sent and saved', async () => { const X = await panel([{ ok: true, to: '010•••222', choices: [{ key: 'k1', masked: '010•••222', name: 'Omar' }, { key: 'k2', masked: '011•••444', name: 'Mona' }] }]); const off = X.send.disabled === true; await X.press(); const none = !X.L.lines.length; const sel = X.nodes().find((x) => x && x.tag === 'select' && x['aria-label'] === 'Send to'); sel.onchange({ target: { value: 'k2' } }); await X.press(); const c = X.L.calls.find((b) => !b.check); return off && none && c && c.pick === 'k2' && X.L.lines[0].to === '011•••444' && X.L.lines[0].toName === 'Mona' && X.L.key === 'k2'; });
    await run('E B5: a server that does not say the number: as before', async () => { const X = await panel([{ ok: true, check: true }]); const seen = text(X.root); await X.press(); const c = X.L.calls.find((b) => !b.check); return /To Omar \(010•••222\)/.test(seen) && X.L.lines[0].to === '010•••222' && c && !('pick' in c); }); }
}
// ===== STEP2-E END =====

// ===== STEP2-F START =====
{ // 23b (26 Dec 2026): what the review of step 2 found on the server (B1 B2 B5 B6) and on the mail PC (B7) – the real code runs, against the in-memory database of STEP2-B
  const { stripTypeScriptTypes } = await import('node:module'); const self = fs.readFileSync(fileURLToPath(import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const { server, Tm, E, fold, notes } = new Function('stripTypeScriptTypes', 'fs', 'path', 'root', 'load', 'grab', 'app', self.slice(self.indexOf('  const mkDb = (T, H = {}) => {'), self.indexOf('  // ---- B1: the portal confirms after')) + '\nreturn { server, Tm, E, fold, notes };')(stripTypeScriptTypes, fs, path, root, load, grab, app);
  let k = 0; const mail = (o = {}) => ({ key: 'f' + (++k), fromEmail: 'client@example.com', subject: 'Re: request', text: 'please answer', ...o });

  // ---- B1: answered on WhatsApp; Try again pressed after the message ----
  const confirm = async (more) => {
    const T = { events: [E('ticket.create', 'CHR-1', { no: 'CHR-1', source: 'portal', status: 'Open', tags: ['portal'], portal: { requestId: '77' } }, Tm(0)), E('portal.queued', 'CHR-1', { jobId: 'pd_1', decision: 'Approved', text: 'Approved' }, Tm(60), 'Agent A'), ...more], portal_links: [{ request_id: '77', ticket: 'CHR-1' }], portal_outbox: [] };
    const j = { id: 'pd_1', ticket: 'CHR-1', request_id: '77', created_at: Tm(60), job: { agent: 'Agent A', decision: 'Approved', text: 'Approved', ticketUpdate: { decision: 'Approved', status: 'Resolved' } } }; T.portal_outbox.push(j);
    await server('portal', ['recordSent'], T).recordSent(j, T.portal_links[0], { status_code: 4, status_name: 'Approved' }, 200); return fold(T).get('CHR-1').status;
  };
  const inW = (at, o = {}) => E('msg.in', 'CHR-1', mail({ wa: true, fromEmail: '', date: at, ...o }), at), sms = (at, o = {}) => ({ ...E('msg.sms', 'CHR-1', { channel: 'whatsapp', via: 'team', to: '010•••••222', text: 'done', state: 'Queued', waReply: true, ...o }, at, 'Agent A'), id: 'sms_1' }), smsSt = (at, state) => E('msg.sms.state', 'CHR-1', { ref: 'sms_1', state }, at, 'Team WhatsApp');
  const w1 = [await confirm([inW(Tm(70)), sms(Tm(75))]), await confirm([inW(Tm(70)), sms(Tm(75)), smsSt(Tm(76), 'Failed'), smsSt(Tm(77), 'Sent')])];
  ok(w1.every((x) => x === 'Resolved'), '23b: F-B1 a WhatsApp the agent answered with "Reply on WhatsApp" no longer forces the ticket Open (' + w1.join() + ')');
  const w2 = [await confirm([inW(Tm(70))]), await confirm([inW(Tm(70)), sms(Tm(75)), smsSt(Tm(76), 'Failed')]), await confirm([inW(Tm(70)), sms(Tm(75)), smsSt(Tm(76), 'Cancelled')]), await confirm([inW(Tm(70)), sms(Tm(75)), smsSt(Tm(76), 'Not confirmed')]), await confirm([inW(Tm(70)), sms(Tm(75)), inW(Tm(80))]), await confirm([inW(Tm(70)), sms(Tm(75), { waReply: false })]), await confirm([E('msg.in', 'CHR-1', mail({ date: Tm(68) }), Tm(68)), inW(Tm(70)), sms(Tm(75))])];
  ok(w2.every((x) => x === 'Open'), '23b: F-B1 not answered = still Open: no reply, a failed / cancelled / unconfirmed one, a newer message, another kind of message, an email that waits too (' + w2.join() + ')');
  const rq = (at, o = {}, by = 'Agent A') => E('portal.status', 'CHR-1', { jobId: 'pd_1', status: 'requeued', ...o }, at, by), msg = (at) => E('msg.in', 'CHR-1', mail({ date: at }), at);
  ok(await confirm([msg(Tm(70)), rq(Tm(80))]) === 'Resolved', '23b: F-B1 Try again pressed by a person after the client\'s message: the chosen status is applied');
  const r2 = [await confirm([msg(Tm(70)), rq(Tm(80), { auto: true }, 'Portal sync')]), await confirm([msg(Tm(70)), rq(Tm(80), {}, 'Portal token')]), await confirm([rq(Tm(65)), msg(Tm(70))]), await confirm([msg(Tm(70)), rq(Tm(80), { jobId: 'pd_other' })]), await confirm([msg(Tm(70)), rq(Tm(80)), msg(Tm(90))])];
  ok(r2.every((x) => x === 'Open'), '23b: F-B1 the automatic send again, another decision, or a message after the Try again: still Open (' + r2.join() + ')');

  // ---- B2 (and B1 in the duplicate check) ----
  const dedupe = async (extra, { first = {} } = {}) => {
    const now = Date.now(), at = (m) => new Date(now + m * 60000).toISOString(), FILE = new Uint8Array(30000).fill(7), att = (p) => [{ name: 'rx.pdf', size: 30000, path: p, mime: 'application/pdf' }], H = { files: new Map([['a', FILE], ['b', FILE], ['c', FILE]]) };
    const T = { portal_state: [{ key: 'dedupe', value: { since: at(-5000) } }], portal_outbox: [], events: [E('ticket.create', 'CHR-1', { no: 'CHR-1', member: '53911657', status: 'Open', source: 'email', tags: [] }, at(-1500)), E('msg.in', 'CHR-1', mail({ initial: true, mid: '<m1@x>', date: at(-1500), atts: att('a'), ...first }), at(-1500)), E('update', 'CHR-1', { status: 'Resolved' }, at(-1400), 'Agent A'),
      E('ticket.create', 'CHR-2', { no: 'CHR-2', member: '53911657', status: 'Open', source: 'email', tags: [] }, at(-60)), ...extra(at, att)] };
    const P = server('portal', ['dedupe', 'ticketStatusOf'], T, H); await P.dedupe(now); const mg = T.events.find((e) => e.type === 'merge'); return { mg: mg && mg.d, srv: await P.ticketStatusOf('CHR-1'), app: fold(T).get('CHR-1').status };
  };
  const noFile = (at) => E('msg.in', 'CHR-2', mail({ initial: true, mid: '<m2@x>', text: 'hello', date: at(-60) }), at(-60)), closed = (at, st, m = -40) => E('update', 'CHR-2', { status: st }, at(m), 'Agent A'), again = (at, att, m = -20, o = {}) => E('msg.in', 'CHR-2', mail({ mid: '<m3@x>', text: 'still waiting please', date: at(m), atts: att('b'), ...o }), at(m));
  for (const st of ['Closed', 'Resolved']) { const r = await dedupe((at, att) => [noFile(at), closed(at, st), again(at, att)]); ok(r.mg && r.mg.reopen === true && r.srv === 'Open' && r.app === 'Open', '23b: F-B2 the client wrote again on a ticket set ' + st + ' without a reply: the merge opens the target (' + r.srv + ', ' + r.app + ')'); }
  const b2 = [await dedupe((at, att) => [noFile(at), again(at, att), closed(at, 'Closed', -10)]), await dedupe((at, att) => [noFile(at), closed(at, 'Closed'), again(at, att, -20, { automated: true })]), await dedupe((at, att) => [noFile(at), closed(at, 'Closed'), again(at, att, -20, { mid: '<M1@x>' })]), await dedupe((at, att) => [noFile(at), closed(at, 'Closed'), { ...again(at, att), d: { ...again(at, att).d, date: at(-6 * 1440) } }])];
  ok(b2.every((r) => r.mg && !('reopen' in r.mg) && r.app === 'Resolved'), '23b: F-B2 closed after the last message, automatic mail, the same email again, or an old email found late: a plain merge as before');
  const wa1 = (at, att) => [E('msg.in', 'CHR-2', mail({ initial: true, wa: true, fromEmail: '', date: at(-60), atts: att('b') }), at(-60)), { ...E('msg.sms', 'CHR-2', { channel: 'whatsapp', state: 'Queued', waReply: true }, at(-30), 'Agent A'), id: 'sms_2' }];
  const d1 = await dedupe(wa1), d2 = await dedupe((at, att) => [...wa1(at, att), E('msg.sms.state', 'CHR-2', { ref: 'sms_2', state: 'Failed' }, at(-29))]);
  ok(!d1.mg && d1.app === 'Resolved' && d2.mg && d2.mg.reopen === true, '23b: F-B1 a WhatsApp ticket already answered on WhatsApp is left alone by the duplicate check, like one answered by email; a failed reply is no answer');

  // ---- B5: who gets the WhatsApp reply after a merge ----
  const OM = '01011112222', MO = '01133334444', cfgS = (o = {}) => [{ key: 'wa_config', value: { on: true, perHour: 50, perDay: 200, testNumbers: [] } }, { key: 'wa_in_config', value: { replyAll: true, testCards: ['53911657'], botOn: false, ...o } }];
  const pc = { kind: 'token' }, agent = { kind: 'user', id: 'u1', name: 'Agent A', role: 'agent' }, wa = (T, H = {}) => { const P = server('portal', ['waAction'], T, H); return (body, who = pc) => P.waAction(who, body, who === pc); };
  const old = new Date(Date.now() - 3600000).toISOString(), newer = new Date(Date.now() - 600000).toISOString(), world = (th, merges = [['CHR-2', 'CHR-1']], o) => ({ portal_state: cfgS(o), dlv_case: [{ id: 7, member: '50000009', member_name: 'Mona Test', mobile: MO, removed_at: null }], wa_outbox: [], wa_thread: th, events: ['CHR-1', 'CHR-2', 'CHR-3'].map((no) => E('ticket.create', no, { no, status: 'Open', tags: [] }, old)).concat(merges.map(([a, b]) => E('merge', a, { into: b }, old))) });
  const say = { action: 'wa_thread_reply', ticket: 'CHR-1', ref: 'e_r1', text: 'hello' }, chk = { action: 'wa_thread_reply', ticket: 'CHR-1', check: true };
  { const T = world([{ phone: OM, ticket: 'CHR-1', member: '53911657', last_at: old }, { phone: MO, ticket: 'CHR-2', member: '50000009', last_at: newer }]), go = wa(T), c = await go(chk, agent), r = await go(say, agent);
    ok(c.ok && c.check && c.to === '010•••••222' && !c.choices && r.ok && r.to === c.to && T.wa_outbox.length === 1 && T.wa_outbox[0].chat_id === '201011112222@c.us', '23b: F-B5 the ticket\'s own number gets the reply, not the merged ticket\'s newer one, and the check says which (' + c.to + ', ' + (T.wa_outbox[0] || {}).chat_id + ')'); }
  { const T = world([{ phone: OM, ticket: 'CHR-2', member: '53911657', last_at: old }, { phone: MO, ticket: 'CHR-3', member: '50000009', last_at: newer }], [['CHR-2', 'CHR-1'], ['CHR-3', 'CHR-1']]), go = wa(T), c = await go(chk, agent), no = await go(say, agent), bad = await go({ ...say, pick: 'nope' }, agent), n0 = T.wa_outbox.length;
    ok(c.ok && c.to === '' && c.choices.length === 2 && c.choices.map((x) => x.masked).sort().join() === '010•••••222,011•••••444' && c.choices.some((x) => x.name === 'Mona Test') && !/01011112222|01133334444|1011112222|1133334444/.test(JSON.stringify(c)) && new Set(c.choices.map((x) => x.key)).size === 2, '23b: F-B5 two numbers and none of its own: the check gives both, masked, with an opaque key');
    ok(/more than one WhatsApp number/.test(no.error || '') && no.status === 400 && /not on this ticket any more/.test(bad.error || '') && n0 === 0, '23b: F-B5 without a choice, or with an unknown one, nothing is queued');
    const key = (c.choices.find((x) => x.masked.startsWith('010')) || {}).key, c2 = await go({ ...chk, pick: key }, agent), r = await go({ ...say, pick: key }, agent), dup = await go({ ...say, pick: (c.choices.find((x) => x.key !== key) || {}).key }, agent);
    ok(c2.to === '010•••••222' && r.ok && r.to === '010•••••222' && T.wa_outbox.length === 1 && T.wa_outbox[0].chat_id === '201011112222@c.us' && dup.already, '23b: F-B5 the chosen number gets it, once per reference (' + (r.error || 'ok') + ')');
    const L = world(T.wa_thread, [['CHR-2', 'CHR-1'], ['CHR-3', 'CHR-1']], { replyAll: false }), gl = wa(L), cl = await gl(chk, agent), rl = await gl({ ...say, pick: (cl.choices.find((x) => x.masked.startsWith('011')) || {}).key }, agent);
    ok(cl.choices.length === 2 && /test card/.test(rl.error || '') && !L.wa_outbox.length, '23b: F-B5 the test-card limit holds for the chosen number'); }
  { const H = { fail: ({ t }) => t === 'wa_thread' ? 'time-out' : '' }, T = world([{ phone: MO, ticket: 'CHR-2', member: '50000009', last_at: newer }]); const r = await wa(T, H)(say, agent).catch((e) => ({ error: e.message })); ok(r.error && !T.wa_outbox.length, '23b: F-B5 the conversations could not be read: nothing is queued (no guess)'); }

  { const T = world([]), go = wa(T), a = await go({ action: 'wa_member_media', msg_id: 'M', media: { data: 'x' } }, agent), b = await go({ action: 'wa_member_in', msg_id: 'M', phone: OM, text: 'x' }, agent); ok(a.status === 403 && b.status === 403 && !T.events.some((e) => e.type === 'att.fix' || e.type === 'msg.in'), '23b: only the Chronic PC hands over a member message or its file'); }
  { const S = fs.readFileSync(path.join(root, 'supabase/functions/portal/index.ts'), 'utf8'), i = S.indexOf("if (r.kind === 'pharmacy' && r.status === 'sending')"), p = S.indexOf('text = await dlvPwForJob(r)'); ok(i > 0 && i < p && /await fail\('no answer from the PC [^']*'\); continue; \}/.test(S.slice(i, i + 260)), '23b: a pharmacy password message the PC already took never gets a second password (the one in the chat stays valid)'); }
  { const T = { events: [], portal_state: cfgS({ replyAll: false }), wa_outbox: [], dlv_case: Array.from({ length: 12 }, (_, k) => ({ id: 100 - k, member: k === 11 ? '53911657' : String(60000001 + k), member_name: 'M' + k, mobile: OM, agent: 'Agent B', stage: 'offered', removed_at: null })) }, go = wa(T), m = (id) => ({ action: 'wa_member_in', msg_id: id, chat_id: '201011112222@c.us', phone: OM, from: 'S', type: 'chat', text: 'hello', at: new Date().toISOString() });
    const a = await go(m('Q1')), note = notes(T, a.ticket); T.events.push(E('update', a.ticket, { member: '53911657' }, new Date(Date.now() + 5).toISOString(), 'Supervisor')); await go(m('Q2')); ok(/and 4 more/.test(note) && T.wa_thread[0].member === '53911657', '23b: a number on more than 8 cards: the note says how many more, and the card set by hand works whichever it is'); }

  // ---- B6: a person set the card on the ticket of a shared number ----
  { const mk = () => ({ events: [], portal_state: cfgS({ replyAll: false }), wa_outbox: [], dlv_case: [{ id: 9, member: '50000002', member_name: 'Mona Test', mobile: OM, agent: 'Agent B', stage: 'offered', removed_at: null }, { id: 5, member: '53911657', member_name: 'Omar Test', mobile: OM, agent: 'Agent A', stage: 'offered', removed_at: null }] });
    const inMsg = (id) => ({ action: 'wa_member_in', msg_id: id, chat_id: '201011112222@c.us', phone: OM, from: 'Sender', type: 'chat', text: 'where is my medicine', at: new Date().toISOString() }), set = (T, no, d) => { const at = new Date(Date.now() + 5).toISOString(); T.events.push(E('update', no, d, at, 'Supervisor')); };
    const T = mk(), go = wa(T), a = await go(inMsg('M1')), re = { ...say, ticket: a.ticket }, r0 = await go(re, agent); set(T, a.ticket, { member: '53911657', agent: 'Agent C' }); const r1 = await go(re, agent); const b = await go(inMsg('M2')), t = fold(T).get(a.ticket);
    ok(/unknown number/.test(r0.error || '') && r1.ok && T.wa_outbox.length === 1 && T.wa_outbox[0].chat_id === '201011112222@c.us', '23b: F-B6 the card set on the ticket opens the reply (test card), before the member writes again (' + (r1.error || 'ok') + ')');
    ok(b.ticket === a.ticket && T.wa_thread[0].member === '53911657' && (T.dlv_case_wa || []).length === 1 && T.dlv_case_wa[0].case_id === 5 && t.member === '53911657' && t.agent === 'Agent C' && !(t.tags || []).includes('wa_unknown') && /more than one card \(the bot gives no member data\)/.test(notes(T, a.ticket)), '23b: F-B6 the next message joins that card\'s conversation and delivery case; the sender stays not verified and the agent of the ticket keeps it');
    const N = mk(), gn = wa(N), c = await gn(inMsg('M3')); set(N, c.ticket, { member: '53900000' }); N.portal_state[1].value.testCards.push('53900000'); await gn(inMsg('M4')); const rn = await gn({ ...say, ticket: c.ticket }, agent);
    ok(!N.wa_thread[0].member && !(N.dlv_case_wa || []).length && /unknown number/.test(rn.error || '') && !N.wa_outbox.length, '23b: F-B6 a card this number is not on file for changes nothing (the number checks stay)'); }

  // ---- B7: the mail PC (the whole run of mail-web.mjs, with a pretended mail server and helpdesk; nothing leaves this process) ----
  {
    const os = await import('node:os'), src = fs.readFileSync(path.join(root, 'tools/mail-bridge/mail-web.mjs'), 'utf8').replace(/\r\n/g, '\n').replace(/^import .*$/gm, '').replace(/^export /gm, '').replace(/^if \(process\.argv\[1\].*$/m, '');
    const pcRun = (jobs, W = {}) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chb-')), home = path.join(dir, 'ChronicIntake'); fs.mkdirSync(home); fs.writeFileSync(path.join(home, 'bridge.json'), JSON.stringify({ url: 'http://helpdesk.test/', token: 't' }));
      const S = { sent: [], drafts: [], sends: 0, told: [], down: false, jobs, dir, home }, wrap = (x) => '<Envelope><Body><R ResponseClass="Success">' + x + '</R></Body></Envelope>', item = (id) => '<Items><Message><ItemId Id="' + id + '" ChangeKey="k"/></Message></Items>';
      const ews = (q) => {
        const box = /DistinguishedFolderId Id="(\w+)"/.exec(q), oid = (/Constant Value="(out_\w+)"/.exec(q) || [])[1];
        if (q.includes('<m:GetFolder>')) return wrap('<Folder><FolderId Id="in"/><DisplayName>Inbox</DisplayName></Folder>'); if (q.includes('<m:FindFolder')) return wrap('<Folders/>');
        if (q.includes('<m:FindItem')) { const hit = oid && (box[1] === 'sentitems' ? S.sent : S.drafts).includes(oid); return '<Envelope><Body><FindItemResponseMessage ResponseClass="Success"><RootFolder IncludesLastItemInRange="true">' + (hit ? item(oid) : '<Items/>') + '</RootFolder></FindItemResponseMessage></Body></Envelope>'; }
        if (q.includes('<m:CreateItem')) { const id = /<t:Value>(out_\w+)</.exec(q)[1]; S.drafts.push(id); return wrap(item(id)); }
        if (q.includes('<m:CreateAttachment')) { S.att = [...(S.att || []), ...[...q.matchAll(/<t:FileAttachment>([\s\S]*?)<\/t:FileAttachment>/g)].map((m) => ({ name: /<t:Name>(.*?)</.exec(m[1])[1], cid: (/<t:ContentId>(.*?)</.exec(m[1]) || [])[1] || '', body: Buffer.from(/<t:Content>(.*?)</.exec(m[1])[1], 'base64').toString() }))]; return wrap(''); }
        if (q.includes('<m:SendItem')) { const id = /ItemId Id="(out_\w+)"/.exec(q)[1]; S.sends++; S.drafts = S.drafts.filter((x) => x !== id); if (!W.lost) S.sent.push(id); return wrap(''); }
        if (q.includes('<m:GetItem')) { const id = /<t:ItemId Id="(out_\w+)"/.exec(q)[1]; return wrap('<Items><Message><ItemId Id="' + id + '" ChangeKey="k"/><InternetMessageId>&lt;' + id + '@x&gt;</InternetMessageId><ToRecipients><Mailbox><Name>A</Name><EmailAddress>a@example.com</EmailAddress></Mailbox></ToRecipients>' + ((S.att || []).length ? '<Attachments>' + S.att.filter((x) => x.name !== W.drop).map((x) => '<FileAttachment><Name>' + x.name + '</Name></FileAttachment>').join('') + '</Attachments>' : '') + '</Message></Items>'); }
        throw new Error('not expected: ' + q.slice(0, 200)); };
      const execFile = (f, a, o, cb) => { const q = fs.readFileSync(a[a.indexOf('--data-binary') + 1].slice(1), 'utf8').split('<soap:Body>')[1]; fs.writeFileSync(a[a.indexOf('-o') + 1], ews(q)); cb(null, '200'); };
      const fetch = async (u, o) => { if (/^http:\/\/files\.test/.test(u)) return new Response(W.files[u.slice(18)] ?? 'gone', { status: u.slice(18) in W.files ? 200 : 400 }); const b = JSON.parse(o.body); if (b.action === 'outbox_list') return new Response(JSON.stringify({ jobs: S.jobs })); if (b.action === 'outbox_done') { S.told.push(b); if (S.down) return new Response('{"error":"not recorded yet"}', { status: 500 }); S.jobs = S.jobs.filter((j) => j.id !== b.id); } return new Response('{"ok":true}'); };
      const main = new Function('fs', 'path', 'execFile', 'createHash', 'randomBytes', 'Resolver', 'os', 'tls', 'fetch', 'setTimeout', 'console', 'process', 'const { ' + Object.keys(fs).filter((x) => /^[a-z]\w*$/.test(x) && typeof fs[x] === 'function').join(', ') + ' } = fs, { join } = path;\n' + src + '\nreturn main;')(
        fs, path, execFile, crypto.createHash, crypto.randomBytes, class { setServers() {} async resolve4() { return []; } }, os, { getCACertificates: () => [], setDefaultCACertificates: () => {} }, fetch, (f) => { f(); return 0; }, { log: () => {}, error: () => {} }, { env: { LOCALAPPDATA: dir }, pid: process.pid, kill: () => {} });
      S.run = async (...a) => { S.told = []; S.code = await main(['--send-only', ...a]); return S.told; }; S.kept = () => { try { return Object.keys(JSON.parse(fs.readFileSync(path.join(home, 'web-saved.json'), 'utf8')).untold || {}); } catch { return []; } }; S.end = () => fs.rmSync(dir, { recursive: true, force: true }); return S;
    };
    const job = (id, o = {}) => ({ id, ticket: 'CHR-1', job: { to: 'a@example.com', subject: 's', html: 'h', exact: true, ...o }, files: [] });
    // 27 Dec 2026: the files of an email
    { const J = (id, paths, names, cids, files) => ({ ...job(id, { attachments: paths, attachmentNames: names, attachmentCids: cids }), files }), fl = (p, n, k) => ({ path: p, name: n, url: 'http://files.test/' + k }), W = { files: { a: 'AAA', b: 'BBB', e: '' } };
      const p = 'hd/outbox/x/scan.jpg'; let S = pcRun([J('out_7', [p, p, 'hd/outbox/x/r.pdf'], ['scan.jpg', 'scan.jpg', 'تقرير.pdf'], ['', '', ''], [fl(p, 'scan.jpg', 'a'), fl(p, 'scan.jpg', 'b'), fl('hd/outbox/x/r.pdf', 'تقرير.pdf', 'a')])], W), r = await S.run();
      ok(S.sends === 1 && S.att.map((x) => x.name + x.body).join() === 'scan.jpgAAA,scan.jpgBBB,تقرير.pdfAAA' && r[0].files.expected === 3 && !r[0].files.missing.length, 'email: two files with one name both go, and the sent copy is checked ' + JSON.stringify([S.att, r[0] && r[0].files])); S.end();
      S = pcRun([J('out_8', [p, 'q'], ['pic.png', 'r.pdf'], ['c1', ''], [fl(p, 'pic.png', 'a'), fl('q', 'r.pdf', 'b')])], { ...W, drop: 'r.pdf' }); r = await S.run();
      ok(S.att[0].cid === 'c1' && !S.att[1].cid && r[0].status === 'sent' && r[0].files.expected === 1 && r[0].files.missing.join() === 'r.pdf', 'email: a file that is not on the sent copy is reported by name; a picture inside the text is not counted ' + JSON.stringify(r[0] && r[0].files)); S.end();
      for (const [n, files] of [['fewer files than the reply has', [fl(p, 'a', 'a')]], ['an expired link', [fl(p, 'a', 'a'), fl('q', 'b', 'zz')]], ['an empty file', [fl(p, 'a', 'a'), fl('q', 'b', 'e')]], ['no link', [fl(p, 'a', 'a'), { path: 'q', name: 'b', url: '' }]]]) { S = pcRun([J('out_9', [p, 'q'], ['a', 'b'], ['', ''], files)], W); await S.run(); ok(S.sends === 0, 'email: ' + n + ': nothing is sent'); S.end(); } }
    { const S = pcRun([job('out_1', { to: '' })]); S.down = true; const a = await S.run(); S.jobs = []; /* the row is "error" at the helpdesk: not in the list any more */ const kept = S.kept().join(), b = await S.run(); S.down = false; const c = await S.run(), d = await S.run();
      ok(a.length === 1 && kept === 'out_1' && b.length === 1 && c.length === 1 && c[0].status === 'error' && c[0].error === 'Reply has no recipient.' && d.length === 0 && !S.kept().length && S.sends === 0, '23b: F-B7 a "not sent" report the helpdesk did not take is said again at every run until it answers, then never (' + [a, b, c, d].map((x) => x.length).join() + ')'); S.end(); }
    { const S = pcRun([job('out_2', { to: 'a@example.com', cc: 'b@example.com' })]); S.down = true; const a = await S.run(); S.down = false; const b = await S.run(), c = await S.run();
      ok(S.sends === 1 && a.length === 1 && b.length >= 1 && JSON.stringify(b[0]) === JSON.stringify(a[0]) && b[0].status === 'sent' && b[0].missing.length === 1 && b[0].missing[0].email === 'b@example.com' && b[0].mid === '<out_2@x>' && c.length === 0, '23b: F-B7 the second "sent" report is the same as the first, with the missed recipient; the email went once (' + S.sends + ')'); S.end(); }
    { const S = pcRun([job('out_3', { to: '' })]); S.down = true; await S.run(); S.down = false; S.jobs = [job('out_3')]; const o = await S.run('--no-send'), oc = S.code, b = await S.run();
      ok(o.length === 0 && oc === 10 && b.length === 1 && b[0].status === 'error' && S.sends === 0, '23b: F-B7 a reply given up before is never sent later by itself; while Outlook does the sending and still has it, nothing is said'); S.end(); }
    { const S = pcRun([job('out_4', { to: '' })]); S.down = true; await S.run(); S.sent.push('out_4'); const a = await S.run(); S.down = false; const b = await S.run();
      ok(a.every((x) => x.status === 'sent') && b.length >= 1 && b.every((x) => x.status === 'sent') && !S.kept().length && S.sends === 0, '23b: F-B7 found in Sent Items after all: "sent" is said, never "not sent"'); S.end(); }
  }
}
// ===== STEP2-F END =====

// ===== STEP2-G START =====
// ---- 26 Dec 2026 (23b, review of area C): the WhatsApp sender – the whole wa-bridge.mjs in the make-believe world of STEP2-C ----
{
  const os = await import('node:os'), rd = (f) => fs.readFileSync(path.join(root, f), 'utf8').replace(/\r\n/g, '\n'), me2 = rd('tests/regressions.mjs'), MIN = 60000;
  const JM = await import(new URL('../tools/portal-bridge/wa-journal.mjs', import.meta.url)), START = await import(new URL('../tools/portal-bridge/wa-start.mjs', import.meta.url)), KEEPM = await import(new URL('../tools/portal-bridge/wa-keep.mjs', import.meta.url));
  const mem = '201000000001@c.us', mem2 = '201000000002@c.us', grp = '1203630000001@g.us', a0 = me2.indexOf('\n  function world() {'), a1 = me2.indexOf('\n  }\n', a0) + 5;
  const world = new Function('os', 'nodeFs', 'path', 'JM', 'START', 'KEEPM', 'src', 'AsyncFn', 'MIN', 'TOK', 'me', 'mem', 'grp', 'fileURLToPath', me2.slice(a0, a1).replace(/import\.meta\.url/g, JSON.stringify(import.meta.url)) + '\nreturn world;')(os, fs, path, JM, START, KEEPM, rd('tools/portal-bridge/wa-bridge.mjs'), (async () => { }).constructor, MIN, 'chp_test', '201000000009@c.us', mem, grp, (await import('node:url')).fileURLToPath);
  const info = (w) => w.logs.filter((l) => /^CRASH/.test(l)).join('|').slice(0, 300), list = (w) => JSON.parse(fs.readFileSync(path.join(w.dir, 'wa-in.json'), 'utf8')).list;
  const rule = (w, f) => { const s = w.server; w.server = (b) => { const r = f(b); if (!r) return s(b); w.calls.push(b); return r; }; }, pic = (f) => ({ x: { type: 'image', hasMedia: true, downloadMedia: async () => { if (f) f(); return { data: 'QUJDRA==', mimetype: 'image/jpeg', filename: 'a.jpg' }; } } });

  // C2 HIGH: one picture that never gets through, the server answers everything else
  for (const how of ['timeout', '504']) for (const restart of [false, true]) {
    const w = world(); await w.start(); let noFile = null; const stop = () => { if (how === '504') return [504, {}]; throw new Error('The operation was aborted due to timeout'); };
    rule(w, (b) => { if (b.action !== 'wa_member_in') return null; if (b.media && b.media.data) return stop(); if (b.media) noFile = b.media; return null; });
    w.run.emit('message', w.mk(mem, 'big', pic())); await w.go(2000); w.run.emit('message', w.mk(mem, 'urgent')); w.run.emit('message', w.mk(mem2, 'other'));
    if (restart) { await w.go(20000); w.kill(); await w.start(); }
    await w.go(15 * MIN);
    ok(w.got.join() === 'other,big,urgent' && noFile && /could not be uploaded/.test(noFile.why) && list(w).length === 0, `23b: a picture that never gets through (${how}${restart ? ', a restart in between' : ''}) goes on without its file, the next message of the chat follows within minutes (${w.got.join()}) ${info(w)}`); w.end();
  }
  {   // a text that always times out: after 5 tries it no longer holds up its chat, and it is still kept
    const w = world(); await w.start(); rule(w, (b) => { if (b.action === 'wa_member_in' && b.text === 'one') throw new Error('timeout'); return null; });
    w.run.emit('message', w.mk(mem, 'one')); await w.go(2000); w.run.emit('message', w.mk(mem, 'urgent')); await w.go(20 * MIN);
    ok(w.got.join() === 'urgent' && list(w).length === 1, `23b: one message that always times out no longer holds up its chat, and is not lost (${w.got.join()}, ${list(w).length} waiting) ${info(w)}`); w.end();
  }
  {   // a real outage is not the picture's fault: order and file stay
    const w = world(); await w.start(); const files = []; rule(w, (b) => { if (b.action === 'wa_member_in' && b.media) files.push(!!b.media.data); return null; }); w.up = false;
    w.run.emit('message', w.mk(mem, 'pic', pic())); await w.go(2000); w.run.emit('message', w.mk(mem, 'two')); await w.go(3 * 60 * MIN); w.up = true; await w.go(15 * MIN);
    ok(w.got.join() === 'pic,two' && files.join() === 'true', `23b: after an outage of 3 h the picture still goes with its file, in order (${w.got.join()}, ${files.join()}) ${info(w)}`); w.end();
  }

  // C1: the page of WhatsApp Web is gone just before the send – nothing went out, so it is tried again
  for (const [name, err, where] of [['is reloading', "Cannot read properties of undefined (reading 'getChat')", 'chat'], ['is reloading (typing)', "Cannot read properties of undefined (reading 'sendChatstate')", 'typing'], ['is detached', 'Attempted to use detached Frame', 'chat']]) {
    const w = world(); await w.start(); await w.go(40 * MIN); let bad = true; const c = w.run.client, real = c.getChatById.bind(c), boom = () => { throw new Error(err); };
    c.getChatById = async (id) => { if (bad && where === 'chat') boom(); const x = await real(id); if (bad) x.sendStateTyping = async () => boom(); return x; }; w.send = (put) => { if (bad && w.run.client === c) boom(); return put(); };
    const j = w.job(); await w.go(7000); bad = false; const dead = w.run.dead; if (dead) { w.kill(); await w.start(); } await w.go(15 * MIN);
    ok(w.sent(mem) === 1 && j.status === 'sent' && dead === /detached/.test(err), `23b: the page ${name} just before a send: sent afterwards, one copy (${w.sent(mem)}, ${j.status}: ${j.error || ''}) ${info(w)}`); w.end();
  }
  {   // another error of the chat list does not stop a send that works
    const w = world(); await w.start(); await w.go(40 * MIN); w.run.client.getChatById = async () => { throw new Error('chat model error'); }; const j = w.job(); await w.go(MIN);
    ok(w.sent(mem) === 1 && j.status === 'sent', `23b: the "typing" sign that does not work alone never stops a message (${w.sent(mem)}, ${j.status})`); w.end();
  }

  // C2: a group answer whose PSP code is only in the message it answers
  for (const at of ['later', 'live']) {
    const w = world(); await w.start(); let n = 0; w.up = at === 'live'; const m = w.mk(grp, 'تم التواصل', { x: { hasQuotedMsg: true, getQuotedMessage: async () => { if (++n === (at === 'live' ? 1 : 2)) throw new Error('page still loading'); return { fromMe: true, body: 'PSP-12' }; } } });
    w.run.emit('message', m); await w.go(2 * MIN); w.up = true; await w.go(20 * MIN); const b = w.calls.filter((x) => x.action === 'wa_inbound').pop();
    ok(w.got.length === 1 && b && b.quoted === 'PSP-12' && list(w).length === 0, `23b: the message a provider answered could not be read once (${at}): read again, not dropped (${w.got.length}) ${info(w)}`); w.end();
  }
  {   // really no code: dropped as before
    const w = world(); await w.start(); w.run.emit('message', w.mk(grp, 'تم التواصل', { x: { hasQuotedMsg: true, getQuotedMessage: async () => ({ fromMe: true, body: 'hello' }) } })); await w.go(10 * MIN);
    ok(!w.got.length && !w.calls.some((b) => b.action === 'wa_inbound') && !(fs.existsSync(path.join(w.dir, 'wa-in.json')) && list(w).length), '23b: a group message without a code still never leaves the PC'); w.end();
  }

  // C2: the server knows a poll only after its "sent" report (its real rule)
  { let lost = 0, dbl = 0, run = 0; for (let s = 5; s <= 125; s += 8) for (const live of [false, true]) {
    const w = world(); await w.start(); rule(w, (b) => b.action === 'wa_vote' && !w.rows.some((r) => r.status === 'sent' && r.msg === b.poll_id) ? [200, { ok: true, matched: 0, ignored: 'not one of our polls' }] : null);
    const j = w.job({ chat_id: grp, text: 'Q?', poll: { q: 'Q?', options: ['a', 'b'] } }); let pm = null; w.send = (put) => { pm = put(); if (live) w.refuse.add('wa_result'); else w.up = false; return pm; }; await w.go(20000); w.send = null;
    const v = { voter: 'x', selectedOptions: [{ name: 'a' }], interractedAtTs: w.now, parentMessage: { id: pm.id, fromMe: true } }; w.votes.set(pm.id._serialized, [v]); w.run.emit('vote_update', v);
    await w.go(s * 1000); w.up = true; w.refuse.clear(); await w.go(40 * MIN); run++; const g = w.got.filter((x) => x === 'vote:a').length; if (j.status !== 'sent' || !g) lost++; if (g > 1) dbl++; if (list(w).length) lost++; w.end(); }
    ok(!lost && !dbl, `23b: a poll answer that comes before the poll's own "sent" report is kept and recorded once (${lost} lost, ${dbl} double of ${run})`); }
  {   // a poll that is really not ours is dropped at once
    const w = world(); await w.start(); rule(w, (b) => b.action === 'wa_vote' ? [200, { ok: true, matched: 0, ignored: 'not one of our polls' }] : null); const v = { voter: 'x', selectedOptions: [{ name: 'a' }], parentMessage: { id: { _serialized: 'true_' + grp + '_Z' }, fromMe: true } }; w.run.emit('vote_update', v); await w.go(MIN);
    ok(w.calls.filter((b) => b.action === 'wa_vote').length === 1 && list(w).length === 0, '23b: a vote on a poll that is not ours is not kept'); w.end();
  }

  {   // C-server: read after a start = marked late (the server itself leaves younger ones than 3 h to the bot)
    const w = world(); await w.start(); w.kill(); const m = w.mk(mem, 'old one'); w.now += 5 * 60 * MIN; const s0 = w.start; let p = s0(); for (let i = 0; i < 3; i++) await Promise.resolve(); w.run.client.getChats = async () => [{ isGroup: false, unreadCount: 1, id: { _serialized: mem }, fetchMessages: async () => [m] }]; await p; await w.go(MIN);
    const b = w.calls.filter((x) => x.action === 'wa_member_in'); ok(b.length === 1 && b[0].catchup === true && b[0].late === true, `23b: a message read again after a start is marked late, so the bot does not answer it hours later (${b.length}, ${b[0] && b[0].late}) ${info(w)}`);
    w.run.emit('message', w.mk(mem, 'now')); await w.go(5000); ok(!('late' in w.calls.filter((x) => x.action === 'wa_member_in').pop()), '23b: a message that comes in now is not marked late'); w.end();
  }

  // the file the server could not save (memberMediaAgain) together with the waiting list
  for (const restart of [false, true]) {
    const w = world(); await w.start(); let full = true, saved = 0, asked = 0; rule(w, (b) => { if (b.action === 'wa_member_in' && b.media && b.media.data) { if (!w.seen.has(b.msg_id)) { w.seen.add(b.msg_id); w.got.push(b.text); } return [200, { ok: true, ticket: 'T1', ...(saved ? {} : { media: 'again' }) }]; }
      if (b.action === 'wa_member_media') { asked++; if (!full) saved++; return [200, { ok: true, saved: !full, ticket: 'T1' }]; } return null; });
    const m = w.mk(mem, 'pic', pic()); w.run.emit('message', m); await w.go(1000); w.run.emit('message', m); w.run.emit('message', w.mk(mem, 'next')); await w.go(5000); const next = w.got.join();
    if (restart) { w.kill(); w.now += 10 * MIN; full = false; await w.start(); await w.go(5 * MIN); } else { await w.go(20000); const n1 = asked; await w.go(10000); ok(n1 === 0 && asked === 1, `23b: a file asked for twice is sent again only once at a time (${asked})`); full = false; await w.go(5 * MIN); }
    await w.go(60 * MIN); ok(next === 'pic,next' && saved === 1 && list(w).length === 0, `23b: a file that could not be saved holds up no message and is sent again${restart ? ' also after a restart' : ''}, once (${next}, ${saved}) ${info(w)}`); w.end();
  }
  {   // never saved: it stops after a while (the ticket shows it as missing)
    const w = world(); await w.start(); rule(w, (b) => b.action === 'wa_member_media' ? [200, { ok: true, saved: false }] : b.action === 'wa_member_in' && b.media ? [200, { ok: true, ticket: 'T1', media: 'again' }] : null); w.run.emit('message', w.mk(mem, 'pic', pic())); await w.go(4 * 60 * MIN); const n = w.calls.filter((b) => b.action === 'wa_member_media').length; await w.go(24 * 60 * MIN);
    ok(n > 3 && w.calls.filter((b) => b.action === 'wa_member_media').length === n && list(w).length === 0, `23b: a file that can never be saved is given up after some tries (${n}) ${info(w)}`); w.end();
  }
}
// ===== STEP2-G END =====

// ===== STEP3-SMO =====
{ // 26 Dec 2026: since 1 Dec a comment swallowed the redraw, so new SMO cases showed only after something else changed
  const run = async (sets) => { let n = 0, i = 0; const q = { select: () => q, is: () => q, order: () => q, range: async () => ({ data: sets[i++], error: null }) };
    const W = new Function('SB', 'STORE', 'SMO', 'SMO_FIELDS', 'scheduleRender', grab(app, 'allRows') + grab(app, 'loadSmo') + '\nreturn loadSmo;')({ from: () => q }, { connected: true }, { byTicket: new Map(), all: [], at: 0 }, '', () => { n++; }); const out = []; for (const _ of sets) { await W(true); out.push(n); } return out.join(); };
  const c = (st) => [{ id: 1, ticket: 'C1', status: st }];
  const res = await run([c('Draft'), c('Draft'), c('Closed')]); ok(res === '1,1,2', 'SMO: the screen is drawn again when the cases read are new or changed, and not when nothing changed (' + res + ')');
}
// ===== STEP3-SMO END =====
// ===== STEP3-MENU =====
{ // 24a (26 Dec 2026): the left menu – the real menuSections / folderPane run on made-up tickets
  const names = ['openT', 'folders', 'viewDef', 'viewMatch', 'roleOf', 'isMgr', 'canClose', 'MGR_VIEWS', 'canSeeView', 'menuSections', 'MENU', 'menuOpen', 'menuToggle', 'ICONS', 'ico', 'folderPane'];
  const mkEl = (tag, attrs, ...kids) => ({ tag, a: attrs || {}, k: kids.flat(Infinity).filter((x) => x != null && x !== false), hidden: !!(attrs || {}).hidden, setAttribute(n, v) { this.a[n] = v; } });
  const walk = (n, f, out = []) => { if (n && n.tag) { if (f(n)) out.push(n); n.k.forEach((c) => walk(c, f, out)); } return out; }, text = (n) => typeof n === 'string' ? n : n && n.tag ? n.k.map(text).join('') : String(n ?? '');
  const world = (role, tickets, o = {}) => new Function('el', 'store', 'tickets', 'o', 'const ME = ' + JSON.stringify({ id: 'u1', role }) + ', DB = { tickets: new Map(tickets.map((t) => [t.no, t])), settings: { folders: [{ id: "f1", name: "Queue one", color: "#111" }], groups: ["Main", "Team B"], general: { defaultGroup: "Main" } } }, lsGet = (k, d) => store[k] ?? d, lsSet = (k, v) => { store[k] = v; }, slaOf = (t) => t.sla || {}, me = () => "Agent A", isPortal = (t) => !!t.portal, inFolder = (f, t) => t.folder === f.id, agentGroupsOf = () => ["Team B"], pendingReasonOf = (t) => t.pr || "", MCC_WATCH_N = o.mcc === undefined ? 8 : o.mcc, PENDING_REASONS = ["Missing documents", "Other"], PR_CUSTOMER = ["Missing documents"], opened = [], mccWatchDialog = () => opened.push("mcc"), amlReportDialog = () => opened.push("aml"), folderDialog = (f) => opened.push(f ? f.id : "new"), AGENT_KINDS = {}, agentKind = () => false;\nconst VIEW_DEFS = new Proxy({}, { get: (_, k) => typeof k === "string" ? { label: k, desc: "about " + k, f: (t) => k === "all" ? true : (t.in || []).includes(k) } : undefined });\n'
    + names.map((n) => grab(app, n)).join('\n') + '\nreturn { menuSections, folderPane, MENU, ICONS, opened, vm: (k) => [...DB.tickets.values()].filter((t) => viewMatch(k, viewDef(k), t, slaOf(t))).length };')(mkEl, o.store || {}, tickets, o);
  let k = 0; const T = (o = {}) => ({ no: 'C' + (++k), status: 'Open', in: [], tags: [], msgs: [], ...o });
  const many = [T({ in: ['unresolved', 'unassigned', 'open'], portal: true }), T({ in: ['unresolved', 'overdue'] }), T({ in: ['custresp', 'noreply', 'pendall', 'onhold'], pr: 'Other' }), T({ in: ['notsent', 'portalfail', 'portalundone', 'portaldirect', 'recipmiss', 'attmiss', 'needid', 'docsug', 'docdup', 'docreq', 'chrtask', 'smoall', 'smoattn', 'smowait', 'smodiff', 'smohint', 'review', 'needidold', 'remind', 'today'], folder: 'f1' }), T({ mergedInto: 'C1' }), T({ status: 'Closed', in: ['closed'], group: 'Team B' })];
  const keysOf = (W) => W.menuSections().flatMap((x) => x.items.map((i) => i.key));
  // every entry of the menu before (2 Dec) is still there, once
  const agentKeys = ['unresolved', 'mine', 'awaiting', 'unassigned', 'today', 'overdue', 'custresp', 'responded', 'needid', 'docsug', 'docdup', 'docreq', 'chrtask', 'mygroups', 'notsent', 'recipmiss', 'attmiss', 'noreply', 'f:f1', 'g:Team B', 'smoall', 'smoattn', 'smowait', 'smodiff', 'smohint', '#/smo', '#/psp', '#/delivery', 'x:aml', 'portal', 'portalwait', 'portalfail', 'portalundone', 'infodesk', 'x:mcc', 'portaldirect', '#/ph', 'open', 'g:Main', 'onhold', 'unverified', 'resolved', 'closed', 'all'];
  const mgrKeys = ['review', 'needidold', '#/dashboard', '#/reports', '#/contacts', '#/ignored', 'pendall', 'pr:Missing documents', 'pr:Other', 'remind', 'pending', 'nodecision', 'approved', 'partial', 'rejected'];
  let A, M, err = ''; try { A = world('agent', many); M = world('supervisor', many); } catch (e) { err = e.message; }
  ok(!err && keysOf(A).slice().sort().join() === agentKeys.slice().sort().join(), '24a menu, agent: every entry of the old menu is there, once, and no management entry ' + err);
  ok(!err && keysOf(M).slice().sort().join() === [...agentKeys, ...mgrKeys].sort().join() && world('senior', many).menuSections().some((x) => x.id === 'manage'), '24a menu, Senior / Supervisor: the same plus Pending, Decisions and Management');
  if (!err) {
    const it = (W) => W.menuSections().flatMap((x) => x.items), n = (W, key) => (it(W).find((i) => i.key === key) || {}).n;
    ok(it(M).filter((i) => i.n != null && !i.key.startsWith('x:')).every((i) => i.n === M.vm(i.key)) && n(M, 'unresolved') === 2 && n(M, 'all') === 6 && n(M, 'f:f1') === 1, '24a menu: every number = its list (merged tickets left out; "All tickets" counts what its list shows)');
    ok(it(M).filter((i) => i.tone === 'bad').map((i) => i.key).sort().join() === 'notsent,overdue,portalfail,portalundone', '24a menu: red only for overdue, not sent, portal sync failed, decision not on the portal');
    const Q = world('supervisor', [T()]); ok(!Q.menuSections().some((x) => x.id === 'attention' || x.id === 'portal') && !keysOf(Q).includes('smoattn'), '24a menu: Needs attention is hidden when there is nothing; Portal only once there is a portal request');
    const secs = M.menuSections(); ok(secs.length === 9 && secs.filter((x) => x.open).map((x) => x.id).join() === 'work,attention,queues' && it(M).every((i) => i.icon ? !!M.ICONS[i.icon] : !!i.dot) && !/[\u{1F000}-\u{1FAFF}\u2600-\u27BF]/u.test(JSON.stringify(secs)), '24a menu: nine sections, three open, one line-icon set (no emoji)');
    // open / closed
    const store = {}, W = world('supervisor', many, { store }), sec = (p, id) => { const b = walk(p, (x) => x.a['data-k'] === 'sec:' + id)[0]; const i = p.k.findIndex((x) => walk(x, (y) => y === b).length); return { b, box: p.k[i + 1], al: walk(b, (x) => /^al /.test(x.a.class || ''))[0] }; };
    let p = W.folderPane('unresolved'), s1 = sec(p, 'smo'), q1 = sec(p, 'queues');
    ok(s1.box.hidden && s1.b.a['aria-expanded'] === 'false' && s1.al && !s1.al.hidden && !q1.box.hidden, '24a menu: a closed section is closed, says so to a screen reader, and shows a dot when something inside needs attention');
    s1.b.a.onclick(); q1.b.a.onclick(); ok(!s1.box.hidden && s1.al.hidden && q1.box.hidden, '24a menu: a click opens / closes it at once');
    p = W.folderPane('unresolved'); ok(!sec(p, 'smo').box.hidden && sec(p, 'queues').box.hidden && Object.keys(store).join() === 'hd-menu-u1', '24a menu: the choice is kept on this PC, per person');
    p = W.folderPane('closed'); ok(!sec(p, 'all').box.hidden && walk(p, (x) => x.a['aria-current'] === 'page').length === 1, '24a menu: the section of the list on screen is open by itself, its entry is marked');
    sec(p, 'all').b.a.onclick(); ok(sec(W.folderPane('closed'), 'all').box.hidden, '24a menu: and it can still be closed; a live update does not open it again');
    store['hd-menu-u1'] = '{broken'; let good = true; try { W.folderPane('mine'); } catch { good = false; } ok(good, '24a menu: a damaged saved choice never stops the menu');
    p = W.folderPane('mine'); const click = (key) => walk(p, (x) => x.a['data-k'] === key)[0].a.onclick({ preventDefault() { } }); click('x:mcc'); click('x:aml'); click('edit:f:f1'); click('add'); ok(W.opened.join() === 'mcc,aml,f1,new', '24a menu: Call Center working, AML, Edit queue and + New open their windows');
    ok(walk(p, (x) => x.tag === 'a').every((x) => !walk(x, (y) => y.tag === 'button').length) && walk(world('agent', many).folderPane('mine'), (x) => /^(edit:|add)/.test(x.a['data-k'] || '')).length === 0, '24a menu: the edit button is beside the link, not inside it; an agent has neither edit nor + New');
  }
  if (!err) {
    const nOf = (mcc) => world('agent', many, { mcc }).menuSections().flatMap((x) => x.items).find((i) => i.key === 'x:mcc').n; ok(nOf(null) === null && nOf(0) === 0, '24a menu: "Call Center working" shows no number while it is not known (not a false 0)');
    const late = many.map((t) => ({ ...t, in: t.in.filter((x) => x !== 'smoattn') })), W = world('agent', late), open = (p) => walk(p, (x) => x.a['data-k'] === 'sec:smo')[0].a['aria-expanded'];
    const a = open(W.folderPane('smoattn')); late[0].in.push('smoattn'); const b = W.folderPane('smoattn'); ok(a === 'false' && open(b) === 'true', '24a menu: a list whose entry appears later (SMO cases load after the tickets) opens its section then');
    walk(b, (x) => x.a['data-k'] === 'sec:smo')[0].a.onclick(); ok(open(W.folderPane('smoattn')) === 'false', '24a menu: and closing it by hand is still respected');
  }
  ok(/if \(DRAWER\) DRAWER\.d\.close\(\)/.test(grab(app, 'render')) && /if \(DRAWER\) DRAWER\.d\.close\(\)/.test(grab(app, 'showSetup')) && /DB && !DRAWER && !\$\('#dlg'\)\.open/.test(app), '24a: the drawer closes when the page changes (Back) or the session ends; C does not write under it');
  { const calls = []; const b = { setAttribute: (k, v) => calls.push(k + '=' + v), replaceChildren() { }, style: {} }; new Function('$', 'el', 'ME', 'DB', 'myAvail', grab(app, 'drawAvail') + '\ndrawAvail();')(() => b, () => ({}), {}, {}, () => true); ok(calls.includes('aria-label=Auto-assign: On') && /Auto-assign: On/.test(b.title || ''), '24a: the short Auto-assign button still says what it is and its state');
    ok((app.match(/setMe\(/g) || []).length === 3 && /aria-label/.test(grab(app, 'setMe')), '24a: the account button has a name when only the picture is shown'); }
  ok(/viewMatch\('unresolved', VIEW_DEFS\.unresolved, t\)/.test(grab(app, 'updateBadges')) && /classList\.toggle\('hot', late > 0\)/.test(grab(app, 'updateBadges')), '24a: the number on the Tickets icon = the list it opens, red only when one is overdue');
  const rail = app.slice(app.indexOf('<nav class="rail"'), app.indexOf('</nav>', app.indexOf('<nav class="rail"'))); ok((rail.match(/<a /g) || []).length === 8 && (rail.match(/aria-label="[^"]+"><svg aria-hidden/g) || []).length === 8, '24a: every icon of the rail has a name for a screen reader');
  ok(/pane = menuSwap\(pane, folderPane\(view\)\)/.test(app) && /np\.scrollTop = MENU\.top/.test(app) && /if \(old\.innerHTML === np\.innerHTML\) return old/.test(app), '24a: a live update keeps the menu where it was');
  ok(!/class: 'viewsel'/.test(app) && /\.menubtn\{display:inline-flex\}/.test(app) && /folderPane\(view\)/.test(grab(app, 'menuDrawer')), '24a: a narrow window opens the same menu as a drawer (no second, shorter list)');
}
// ===== STEP3-MENU END =====

// ===== STEP3-REST: the remaining audit findings (24b, 26 Dec 2026) =====
{
// ---- 24b dashboard harness: runs the REAL dashboard() (and the real list rule viewTickets) at a fixed Cairo time ----
var dashWorld = (tickets, NOW, range = 7, holder = '', mgr = true) => {
  const mk = (tag, a, ...k) => ({ tag, a: a || {}, k: k.flat(Infinity).filter((x) => x != null && x !== false), children: [], isConnected: true, append(...x) { this.k.push(...x); }, setAttribute(n, v) { this.a[n] = v; }, replaceChildren(...x) { this.k = x.flat(Infinity).filter((y) => y != null && y !== false); } });
  const FD = class extends Date { constructor(...a) { if (a.length) super(...a); else super(NOW); } static now() { return NOW; } };
  const has = (n) => { try { grab(app, n); return true; } catch { return false; } };
  const names = ['CAL_MODES', 'calMode', 'slaModeChanges', 'slaModeNote', 'BIZ_TZ', 'TZ_OFF', 'tzOff', 'bizParts', 'bizAt', 'bizDay0', 'bizYmd', 'nextStart', 'bizAdd', 'bizBetween', 'DONE_ST', 'SMO_DOMAIN', 'isSmoAddr', 'outlookAside', 'othersWait', 'familyOf', 'isAutoSubject', 'answersTicket', 'msgsWithMerged', 'replyWay', 'replyTime', 'repliesOf', 'firstReplyAt', 'teamStarted', 'slaOf', 'openT', 'WAIT_ST', 'lastReplyAt', 'needsReply', 'AGENT_KINDS', 'agentKind', 'workloadStats', 'WL_COLS', 'DASH_KINDS', 'decWhy', 'dashArg', 'dashKind', 'VIEW_DEFS', 'viewDef', 'viewMatch', 'viewTickets', 'dashboard'].filter(has);
  const W = new Function('el', 'tickets', 'range', 'holder', 'Date', 'const DAY = 864e5, SS = { hours: { days: [0, 1, 2, 3, 4], start: 9, end: 17 }, paused: ["Pending", "Waiting on provider"], sla: { Medium: { first: 4, resolve: 16 } }, agents: [], groups: [], folders: [] }, DB = { settings: SS, tickets: new Map(tickets.map((t) => [t.no, t])) }, STORE = { events: new Map() }, TEAM = [], ME = null, HOLDERS = { days: new Map([["x", {}]]), memberOf: new Map() }, SMO = { byTicket: new Map() }, DEC = {}, folders = () => [], queueOf = () => null, lsGet = (k, d) => k === "hd-dash-range" ? String(range) : k === "hd-dash-holder" ? holder : d, lsSet = () => {}, opt = () => null, holderOf = (t) => t.holder || "", memberNo = () => "", holderDay = () => null, canClose = () => true, isMgr = () => ' + mgr + ', me = () => "A", avatar = () => null, fmtDay = () => "", pendingReasonOf = () => "", dmy = String, cycleStart = String, document = { createElementNS: (n, t) => el(t), createTextNode: String };\n' + names.map((n) => grab(app, n)).join('\n') + '\nreturn { dashboard, viewTickets };')(mk, tickets, range, holder, FD);
  const root = W.dashboard().el, walk = (n, f, out = []) => { if (n && n.tag) { if (f(n)) out.push(n); n.k.forEach((c) => walk(c, f, out)); } return out; }, text = (n) => (n && n.tag ? n.k.map(text).join('') : String(n ?? ''));
  const listN = (href) => { const p = new URLSearchParams(String(href).split('?')[1] || ''); return W.viewTickets(p.get('view') || 'unresolved').length; };   // what the list shows before any search
  const cards = walk(root, (n) => /^kpi( |$)/.test(n.a.class || '')).map((n) => { const d = walk(n, (x) => /^delta /.test(x.a.class || ''))[0]; return { label: text(walk(n, (x) => x.a.class === 'klabel')[0]), v: text(walk(n, (x) => x.tag === 'b')[0]), tag: n.tag, href: n.a.href, title: n.a.title, tone: n.a.class.slice(4), delta: d ? text(d) : '', dcls: d ? d.a.class : '' }; });
  return { root, walk, text, listN, cards, card: (re) => cards.find((c) => re.test(c.label)) || {}, view: W.viewTickets };
};
var dashC = (d, h = '10:00') => new Date(d + 'T' + h + ':00+02:00').toISOString();   // Cairo wall time (winter)
var dashT = (no, o = {}) => ({ no, agent: 'A', status: 'Open', priority: 'Medium', created: dashC('2026-12-20'), history: [{ ts: o.created || dashC('2026-12-20'), status: 'Open' }], msgs: [], tags: [], requester: { email: 'x@one.com' }, mergedInto: '', ...o });
{ // 24b: every card of the dashboard = the list it opens
  const now = Date.parse(dashC('2026-12-23', '12:00')), done = (d, st) => ({ status: st, resolvedAt: dashC(d), history: [{ ts: dashC('2026-12-20'), status: 'Open' }, { ts: dashC(d), status: st }] });
  const L = [dashT('1'), dashT('2', { status: 'Pending' }), dashT('3', { status: 'Pending', agent: '' }), dashT('4', { agent: '', created: dashC('2026-12-23', '09:30'), requester: { email: 'y@two.com' } }), dashT('5', done('2026-12-22', 'Resolved')), dashT('6', done('2026-12-22', 'Closed')), dashT('7', { created: dashC('2026-11-01'), ...done('2026-11-02', 'Closed') }),
    dashT('8', { mergedInto: '1' }), dashT('9', { created: dashC('2026-12-10'), holder: 'Acme', agent: '' }), dashT('10', { holder: 'Acme', created: dashC('2026-12-22'), lastIn: dashC('2026-12-22'), msgs: [{ kind: 'in', at: dashC('2026-12-22'), fromEmail: 'x@one.com', initial: true }, { kind: 'in', at: dashC('2026-12-22', '11:00'), fromEmail: 'x@one.com' }] }),
    dashT('11', { status: 'Closed', historical: true, history: [{ ts: dashC('2026-12-21'), status: 'Closed' }], created: dashC('2026-12-21') })];
  for (const [r, h] of [[7, ''], [1, ''], [30, ''], [7, 'Acme']]) {
    let D, err = ''; try { D = dashWorld(L, now, r, h); } catch (e) { err = e.message; }
    const bad = D ? D.cards.filter((c) => c.tag === 'a' && D.listN(c.href) !== +c.v).map((c) => c.label + ' ' + c.v + ' opens ' + D.listN(c.href)) : [err];
    ok(D && D.cards.length === 10 && !bad.length, '24b: every dashboard card = its list (' + r + ' days' + (h ? ', one holder' : '') + ')' + (bad.length ? ': ' + bad.join('; ') : ''));
    if (!D) continue;
    const rows = D.walk(D.root, (n) => n.a.class === 'legend').slice(0, 9).flatMap((l) => l.k).filter((a) => a.tag === 'a' && /day/.test(D.text(a))), wrong = rows.filter((a) => D.listN(a.a.href) !== +D.text(a.k[a.k.length - 1]));
    ok(rows.length === 5 && !wrong.length, '24b: "Open tickets by age" opens the tickets of that age (' + r + (h ? ', one holder' : '') + ')' + (wrong.length ? ': ' + wrong.map((a) => D.text(a) + ' opens ' + D.listN(a.a.href)).join('; ') : ''));
    const dom = D.walk(D.root, (n) => /^hbar$/.test(n.a.class || '') && /\.com$/.test(D.text(n.k[0])));
    ok(dom.length && dom.every((n) => D.listN(n.a.href) === +D.text(n.k[2])), '24b: "Domains Open Requests" opens the tickets of that domain (' + r + (h ? ', one holder' : '') + ')');
  }
  let D; try { D = dashWorld(L, now, 7); } catch { D = null; }
  ok(D && D.card(/^SLA met/).tag === 'div' && D.card(/^First reply/).tag === 'div' && D.card(/^Resolution time/).tag === 'div', '24b: a card without a list (a percentage, a time) is not a link');
  ok(D && +D.card(/^Unassigned/).v === D.view('unassigned').length, '24b: Unassigned on the dashboard = Unassigned in the menu');
  ok(D && D.view('d:approved::').length === D.view('unresolved').length, '24b: an unknown "d:" link never opens a list the role may not see');
}
{ // 24b: the resolution card says it is calendar time (Reports shows working hours). Uses dashWorld (24b, ui 1)
  const D = dashWorld([dashT('1')], Date.parse(dashC('2026-12-23', '12:00'))), c = D.card(/^Resolution time/);
  ok(/calendar/.test(c.label) && /SLA hours/.test(c.title), '24b: "Resolution time" says calendar time, and that Reports uses SLA hours');
}
{ // 24b: the card said "Waiting for provider reply" when the provider had written and WE had not answered. Uses dashWorld (24b, ui 1)
  const inn = (h, o = {}) => ({ kind: 'in', at: dashC('2026-12-22', h), fromEmail: 'x@one.com', ...o }), now = Date.parse(dashC('2026-12-23', '12:00'));
  const D = dashWorld([dashT('1', { lastIn: dashC('2026-12-22', '11:00'), msgs: [inn('10:00', { initial: true }), inn('11:00')] })], now), c = D.cards.find((x) => /provider/i.test(x.label));
  const Z = dashWorld([dashT('1')], now).cards.find((x) => /provider/i.test(x.label));
  ok(c.v === '1' && /needs our answer/.test(c.label) && !/waiting for provider/i.test(c.label) && /warn/.test(c.tone) && Z.v === '0' && !/warn/.test(Z.tone), '24b: the provider card says that WE owe the answer, amber only above 0 (' + c.label + ')');
}
{ // 24b: an arrow compares the same length of time. Uses dashWorld (24b, ui 1)
  const now = Date.parse(dashC('2026-12-23', '10:00')), L = []; let k = 0;
  for (let d = 1; d <= 23; d++) for (const h of ['08:00', '15:00']) if (d < 23 || h === '08:00') L.push(dashT('T' + (++k), { created: dashC('2026-12-' + String(d).padStart(2, '0'), h) }));   // the same work every day
  const arrow = (r, l = L) => dashWorld(l, now, r).card(/^Received/).delta;
  ok(arrow(1) === '' && arrow(7) === '', '24b: the same work every day = no arrow, also in the morning (Today "' + arrow(1) + '", 7 days "' + arrow(7) + '")');
  const wk = [dashT('a', { created: dashC('2026-12-23', '08:00') }), dashT('b', { created: dashC('2026-12-23', '09:00') }), dashT('c', { created: dashC('2026-12-16', '08:00') }), dashT('d', { created: dashC('2026-12-16', '15:00') }), dashT('e', { created: dashC('2026-12-22', '08:00') }), dashT('f', { created: dashC('2026-12-22', '09:00') })];
  ok(arrow(1, wk) === '▲ 100%', '24b: Today is compared with the same weekday last week up to the same hour (' + arrow(1, wk) + ')');
}
{ // 24b: a ticket is in this number when it was answered (it closes by itself days later): the name says so. Uses dashWorld (24b, ui 1)
  const t = dashT('1', { status: 'Resolved', resolvedAt: dashC('2026-12-22'), history: [{ ts: dashC('2026-12-20'), status: 'Open' }, { ts: dashC('2026-12-22'), status: 'Resolved' }] });
  const D = dashWorld([t], Date.parse(dashC('2026-12-23', '12:00')), 7), c = D.card(/^Answered \/ closed/);
  ok(c.v === '1' && D.listN(c.href) === 1, '24b: an answered ticket is in "Answered / closed" and in its list');
}
{ // 24b: files, the accuracy chart and the PSP report use the Cairo day (after midnight it is not yesterday)
  const Z = ['BIZ_TZ', 'TZ_OFF', 'tzOff', 'bizYmd'].filter((n) => { try { grab(app, n); return true; } catch { return false; } }), NOW = Date.parse('2026-12-25T23:30:00Z');   // 01:30 on 26 Dec in Cairo
  const FD = class extends Date { constructor(...a) { if (a.length) super(...a); else super(NOW); } static now() { return NOW; } };
  let name = ''; new Function('Date', 'el', 'URL', 'Blob', 'document', 'setTimeout', Z.map((n) => grab(app, n)).join('\n') + '\n' + grab(app, 'downloadCsv') + '\ndownloadCsv("report", [["a"]]);')(FD, (t, a) => { name = a.download; return { click() { }, remove() { } }; }, { createObjectURL: () => 'x' }, class { }, { body: { append() { } } }, () => { });
  ok(name === 'report-2026-12-26.csv', '24b: the name of an exported file has the Cairo day (' + name + ')');
  ok(/bizYmd\(x\.at\)/.test(grab(app, 'accuracyReport')) && /bizYmd\(e\.at\)/.test(grab(app, 'pspReport')) && /bizYmd\(Date\.now\(\)\)\}\.xlsx/.test(app), '24b: the accuracy chart, the PSP report and the Excel files use the same day');
  if (Z.includes('bizYmd')) { const Y = load(app, Z); ok(Y.bizYmd('2026-07-10T21:30:00Z') === '2026-07-11' && Y.bizYmd('2026-01-10T21:30:00Z') === '2026-01-10' && Y.bizYmd('') === '' && Y.bizYmd('bad') === '', '24b: summer and winter time; no date = empty, never an error'); }
}
{ // 24b: the arrow points the way the number moved; the colour says if it is good. Uses dashWorld (24b, ui 1)
  const now = Date.parse(dashC('2026-12-23', '12:00')), fin = (no, d, h) => dashT(no, { created: dashC(d, '09:00'), status: 'Resolved', resolvedAt: dashC(d, h), history: [{ ts: dashC(d, '09:00'), status: 'Open' }, { ts: dashC(d, h), status: 'Resolved' }], msgs: [{ kind: 'out', id: no, at: dashC(d, h), by: 'A', state: 'sent' }] });
  const run = (h0, h1) => dashWorld([fin('p', '2026-12-14', h0), fin('n', '2026-12-21', h1)], now, 7);
  const less = run('13:00', '11:00'), more = run('11:00', '13:00');   // 4 h → 2 h, and back
  for (const re of [/^First reply/, /^Resolution time/]) { const a = less.card(re), b = more.card(re);
    ok(a.delta === '▼ 50%' && / up$/.test(a.dcls) && b.delta === '▲ 100%' && / down$/.test(b.dcls), '24b: ' + a.label + ': shorter = arrow down in green, longer = arrow up in red (' + a.delta + ' ' + a.dcls + ', ' + b.delta + ' ' + b.dcls + ')'); }
}
}
{
// 24b: the REAL portal server file on a small database that never gives more than 1,000 rows, like the real one (T = tables; H.rpc, H.fail, H.puts, H.serve)
const { stripTypeScriptTypes: strip24 } = await import('node:module');
var srv24 = (names, T, H = {}) => {
  const col = (r, c) => { const p = c.split(/->>?/); let v = r[p[0]]; for (const k of p.slice(1)) v = v == null ? undefined : v[k]; return v == null ? null : c.includes('->>') && typeof v !== 'object' ? String(v) : v; };
  const V = (v) => typeof v === 'string' && /^\d{4}-\d\d-\d\dT/.test(v) ? Date.parse(v) : v, cmp = (a, b) => (V(a) < V(b) ? -1 : V(a) > V(b) ? 1 : 0);
  const qry = (t, rows) => { const F = [], q = {}, ord = []; let op = '', val, a = 0, b = 999, head = false, one = false; const add = (f) => { F.push(f); return q; };
    Object.assign(q, { select: (c, o) => { if (o && o.head) head = true; return q; }, eq: (c, v) => add((r) => String(col(r, c)) === String(v)), neq: (c, v) => add((r) => String(col(r, c)) !== String(v)), in: (c, L) => add((r) => L.map(String).includes(String(col(r, c)))), is: (c, v) => add((r) => col(r, c) === v), not: (c, o, v) => add((r) => col(r, c) !== v),
      gte: (c, v) => add((r) => cmp(col(r, c), v) >= 0), gt: (c, v) => add((r) => cmp(col(r, c), v) > 0), lt: (c, v) => add((r) => cmp(col(r, c), v) < 0), lte: (c, v) => add((r) => cmp(col(r, c), v) <= 0), like: (c, v) => add((r) => String(col(r, c)).startsWith(v.replace(/%.*/, ''))), or: () => q,
      order: (c, o) => { ord.push([c, !(o && o.ascending === false), !!(o && o.nullsFirst === false)]); return q; }, limit: (n) => { b = Math.min(b, n - 1); return q; }, range: (x, y) => { a = x; b = Math.min(y, x + 999); return q; }, maybeSingle: () => { one = true; return q; }, single: () => { one = true; return q; }, catch: (f) => q.then((x) => x, f) });
    for (const k of ['insert', 'upsert', 'update', 'delete']) q[k] = (v) => { op = k; val = v; return q; };
    q.then = (yes, no) => Promise.resolve().then(() => { const why = H.fail && H.fail(t, op); if (why) return { data: null, error: { message: why } };
      if (op === 'insert' || op === 'upsert') { for (const v of [].concat(val)) { const had = t === 'portal_state' && rows.find((r) => r.key === v.key); if (had) Object.assign(had, v); else rows.push({ id: rows.length + 1, ...structuredClone(v) }); } return { data: null, error: null }; }
      let out = rows.filter((r) => F.every((f) => f(r))); if (op === 'update') { out.forEach((r) => Object.assign(r, val)); return { data: null, error: null }; } if (op === 'delete') { out.forEach((r) => rows.splice(rows.indexOf(r), 1)); return { data: null, error: null }; }
      out.sort((x, y) => { for (const [c, up, nl] of ord) { const m = col(x, c), n = col(y, c); if (m == null || n == null) { if (m == n) continue; return (m == null) === (up || nl) ? 1 : -1; } const d = cmp(m, n); if (d) return up ? d : -d; } return 0; });
      const count = out.length; out = out.slice(a, b + 1); return head ? { data: null, error: null, count } : { data: one ? out[0] || null : out, error: null, count }; }).then(yes, no); return q; };
  const db = { from: (t) => qry(t, T[t] || (T[t] = [])), rpc: (n, p) => { const r = H.rpc && H.rpc(n, p); return Array.isArray(r) ? qry('rpc ' + n, r) : Promise.resolve({ data: true, error: (r && r.error) || null }); }, auth: { getUser: async () => ({ data: { user: { id: 'u1' } } }) }, storage: { from: () => ({ upload: async (p, x) => { (H.puts || (H.puts = [])).push([p, new TextDecoder().decode(x)]); return { error: null }; } }) } };
  const js = strip24(fs.readFileSync(path.join(root, 'supabase/functions/portal/index.ts'), 'utf8').replace(/\r\n/g, '\n').replace('constructor(public status: number, msg: string) { super(msg); }', 'constructor(status, msg) { super(msg); this.status = status; }').replace(/^import .*$/gm, '')).replace(/^export /gm, '');
  return new Function('createClient', 'Deno', 'pullMatch', 'pullHave', js + '\nreturn {' + names.join(',') + '};')(() => db, { env: { get: () => 'x' }, serve: (f) => { H.serve = f; } });
};
const at24 = (now, min) => new Date(now + min * 60000).toISOString();
{ // 24b security 1: decided tickets do not take the 40 places of the missing-documents check; the duplicate check sees the newest tickets
  const now = Date.now(), T = { events: [], portal_state: [{ key: 'docreq', value: { mode: 'suggest', since: at24(now, -5000) } }] }; let n = 0;
  const ev = (type, t, min, d) => T.events.push({ id: 'e' + String(++n).padStart(5, '0'), ts: at24(now, min), actor: 'x', type, t, d });
  const mk = (no, min) => { ev('ticket.create', no, min, { source: 'email', subject: 'Request', status: 'Open', requester: { name: 'Client ' + no, email: no.toLowerCase() + '@example.com' }, intake: { empty: true } }); ev('msg.in', no, min, { initial: true, date: at24(now, min), fromEmail: no.toLowerCase() + '@example.com', atts: [] }); };
  for (let i = 1; i <= 45; i++) { mk('CHR-' + i, -2500 + i); ev('docreq', 'CHR-' + i, -2400 + i, { stage: i % 2 ? 'skipped' : 'suggest' }); }
  mk('CHR-99', -60);
  await srv24(['docRequestJobs'], T, { rpc: (f) => f === 'docreq_related' ? [] : null }).docRequestJobs({}, now);
  ok(T.events.some((e) => e.type === 'docreq' && e.t === 'CHR-99'), '24b: a new ticket is checked for missing documents even after 45 decided ones in 3 days');
  ok(T.events.filter((e) => e.type === 'docreq').length === 46 && !(T.outbox || []).length, '24b: the decided ones are not decided again, and suggest-only mode sends nothing');
  const D = { portal_state: [{ key: 'dedupe', value: { since: at24(now, -5000) } }], events: [] }, seen = [];
  for (let i = 1; i <= 70; i++) D.events.push({ id: 'c' + i, ts: at24(now, -300 + i), type: 'ticket.create', t: 'CHR-' + i, d: { member: '5' + i, source: 'email' } });
  for (const e of D.events) Object.defineProperty(e.d, 'member', { enumerable: true, get() { if (!seen.includes(e.t)) seen.push(e.t); return ''; } });
  await srv24(['dedupe'], D).dedupe(now); ok(seen.includes('CHR-70') && seen.indexOf('CHR-60') < seen.indexOf('CHR-70'), '24b: the duplicate check reaches the newest ticket when more than 60 came in 6 hours, older ones first');
}
{ // 24b security 2: the SMO report counts everything, not the first 1,000 rows
  const T = { smo_cases: [...Array(1100)].map((_, i) => ({ id: i + 1, joined_into: null, created_at: '2026-11-10T10:00:00.000Z', sent_at: '2026-11-10T10:00:00.000Z', attachments: [] })), events: [...Array(2300)].map((_, i) => ({ id: 'd' + String(i).padStart(5, '0'), ts: '2026-11-12T10:00:00.000Z', type: 'update', t: 'CHR-' + i, d: { decision: i % 2 ? 'Approved' : 'Rejected' } })) };
  const R = await srv24(['smoReport'], T, { rpc: () => [...Array(1200)].map((_, i) => ({ ticket: 'CHR-' + i, code: 'C', item: 'x', amount: 10 })) }).smoReport('2026-11-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z');
  ok(R.smo.length === 1100 && R.costAvoided.length === 1200 && R.decisions['2026-11'].Approved + R.decisions['2026-11'].Rejected === 2300, '24b: SMO report: 1,100 cases, 1,200 cost lines and 2,300 decisions are all counted');
  let err = ''; try { await srv24(['smoReport'], T, { rpc: () => [], fail: (t) => t === 'events' ? 'down' : '' }).smoReport('2026-11-01', '2026-12-01'); } catch (e) { err = e.message; } ok(/down/.test(err), '24b: SMO report: a failed read is an error, never "0 decisions"');
}
{ // 24b security 3: errors are judged on the whole log, not on 1,000 rows of it
  const now = Date.now(), L = [...Array(1500)].map((_, i) => ({ id: i + 1, ok: false, at: at24(now, -9000 + i), action: 'reconcile', error: null })); const add = (min, error) => L.push({ id: L.length + 1, ok: false, at: at24(now, min), action: 'save', error, ticket: 'CHR-1' });
  for (let i = 0; i < 1200; i++) add(-6000 + i, 'known problem A'); add(-3000, 'known problem B'); add(-5, 'known problem B'); add(-4, 'never seen before');
  const K = await srv24(['errorKinds'], { portal_sync_log: L }).errorKinds(now, 15 * 60000), f = (s) => K.find((k) => k.kind.includes(s));
  ok(f('never seen') && f('never seen').fresh === true, '24b: a new kind of error is found behind 2,700 older failed rows'); ok(f('problem B') && f('problem B').fresh === false, '24b: an error known since days is not called new');
  const html = (await srv24(['healthHtml'], {}, { fail: (t, op) => t === 'portal_sync_log' && !op ? 'log down' : '' }).healthHtml(now).catch((e) => ({ html: 'threw ' + e.message }))).html;
  ok(/The error list could not be read/.test(html) && !/No errors in the last 24 hours/.test(html), '24b: an unreadable log is said in the daily check, never "No errors"');
}
{ // 24b security 8: the monthly i-CARE night reads take the 1,500 costliest members not read for 25 days
  const now = Date.parse('2026-12-02T10:00:00Z'), id = (i) => String(50000000 + i);
  const T = { portal_state: [{ key: 'icare_health', value: { at: 'x' } }], member_cost: [...Array(5000)].map((_, i) => ({ member: id(i), monthly_cost: i < 10 ? null : 100000 - i })), member_icare: [...Array(2000)].map((_, i) => ({ member: id(10 + i), read_at: at24(now, -1440) })), icare_queue: [] };
  await srv24(['monthlyLimitJobs'], T).monthlyLimitJobs({}, now); const q = T.icare_queue.map((x) => x.member);
  ok(q.length === 1500 && q[0] === id(2010) && q[1499] === id(3509), '24b: night reads: 1,500 members, the costliest first, nobody read in the last 25 days (' + q.length + ')');
}
{ // 24b security 9: the daily figures count a day with more than 1,000 events
  const now = Date.now(), T = { events: [...Array(1400)].map((_, i) => ({ id: 'u' + String(i).padStart(5, '0'), ts: at24(now, -1000 + i / 2), type: 'update', t: 'CHR-' + i, d: { _taskDismissed: true } })) };
  for (let i = 0; i < 1300; i++) T.events.push({ id: 's' + String(i).padStart(5, '0'), ts: at24(now, -900 + i / 2), type: 'out.status', t: 'CHR-' + i, d: { recips: [{ email: 'a@example.com' }] } });
  const S = srv24(['teamHealth', 'replyAllHealth'], T); ok(/marked "not a task": 1400 /.test(await S.teamHealth(now)), '24b: daily check: 1,400 changes in a day are all counted'); ok(/1300 sent replies checked/.test(await S.replyAllHealth(now)), '24b: daily check: 1,300 sent replies are all checked');
  const src = fs.readFileSync(path.join(root, 'supabase/functions/portal/index.ts'), 'utf8'); ok(/outs = await evSince\('msg\.out'/.test(src) && /Duplicate sends could not be checked/.test(src), '24b: daily check: duplicate sends are looked for in all replies of the day; a failed read is said');
}
{ // 24b security 10: text from an email never becomes a formula in an exported file
  const { stripTypeScriptTypes: st } = await import('node:module'); const src = fs.readFileSync(path.join(root, 'supabase/functions/portal/index.ts'), 'utf8'), cell = new Function(st(grab(src, 'csvCell')) + '\nreturn csvCell;')();
  let out = ''; new Function('rec', 'const el = () => ({ click() {}, remove() {} }), document = { body: { append() {} } }, URL = { createObjectURL: () => "", revokeObjectURL() {} }, setTimeout = () => 0, bizYmd = () => "2026-12-26", Blob = class { constructor(p) { rec(p[0]); } };\n' + grab(app, 'downloadCsv') + '\nreturn downloadCsv;')((x) => { out = x.slice(1); })('t', [['=1+1', '@x', '+cmd', '-5', '-5.5', '+201001234567', '-', 'RE: a', -7, null]]);
  ok(cell('=HYPERLINK("http://x.example","Open")') === '"\'=HYPERLINK(""http://x.example"",""Open"")"' && ['+cmd', '-2+3', '@x', '\tx'].every((x) => cell(x) === "'" + x), '24b: report files: text that starts like a formula stays text');
  ok(cell(-5) === '-5' && cell('-1,250.5') === '"-1,250.5"' && cell('+201001234567') === '+201001234567' && cell('-') === '-' && cell('a=b') === 'a=b' && cell(null) === '', '24b: report files: numbers and normal text are not touched');
  ok(out === "'=1+1,'@x,'+cmd,-5,-5.5,+201001234567,-,RE: a,-7,", '24b: Export CSV in the app does the same (' + out + ')');
}
{ // 24b security 12: months and hours of the jobs in Cairo time, summer too
  const mail = [{ key: 'smo_report', value: { to: 'a@sarwa.life' } }], calls = [], H = { rpc: (n, p) => { if (n === 'cost_avoided') { calls.push(p); return []; } return null; } };
  const T = { portal_state: structuredClone(mail), events: [['a', '2026-11-30T22:30:00.000Z'], ['b', '2026-10-31T22:30:00.000Z']].map(([t, ts]) => ({ id: t, t, ts, type: 'update', d: { decision: 'Approved' } })) };
  const S = srv24(['monthlySmoReport', 'smoReport'], T, H); await S.monthlySmoReport({}, Date.parse('2026-12-01T05:30:00Z'));
  ok(calls[0] && calls[0].p_from === '2026-10-31T22:00:00.000Z' && calls[0].p_to === '2026-11-30T22:00:00.000Z' && (T.outbox || []).length === 1 && / 2026-11$/.test(T.outbox[0].job.subject) && /Approved 1</.test(T.outbox[0].job.html), '24b: the SMO month is the Cairo month: 1 Dec 00:30 Cairo is December, 1 Nov 00:30 is November');
  ok(Object.entries((await S.smoReport('2026-10-01T00:00:00Z', '2026-12-31T00:00:00Z')).decisions).map(([m, o]) => m + '=' + o.Approved).sort().join() === '2026-11=1,2026-12=1', '24b: decisions by month use the Cairo month');
  const sent = async (iso) => { const X = { portal_state: structuredClone(mail) }; await srv24(['monthlySmoReport'], X, { rpc: (n) => n === 'cost_avoided' ? [] : null }).monthlySmoReport({}, Date.parse(iso)); return (X.outbox || []).length; };
  ok(await sent('2026-07-01T04:30:00Z') === 1 && await sent('2026-07-01T03:30:00Z') === 0 && await sent('2026-12-01T04:30:00Z') === 0, '24b: "from 07:00 Cairo" is 07:00 in summer and in winter');
  const src = fs.readFileSync(path.join(root, 'supabase/functions/portal/index.ts'), 'utf8'); ok(!/new Date\((?:now)?\)\.getUTCHours\(\)/.test(src) && !/now \+ 2 \* 3600000/.test(src) && /h = cairoHour\(Date\.now\(\)\); return h >= 20 \|\| h < 7/.test(src), '24b: no job uses a fixed UTC+2 any more (night reads 20:00–07:00 Cairo)');
}
{ // 24b security 15: a raw database error is not shown to a person; it is in the log under a reference
  const call = async (msg) => { const T = { profiles: [{ id: 'u1', name: 'Agent A', role: 'admin', active: true }] }, H = { rpc: (n) => n === 'cost_avoided' ? { error: { message: msg } } : null, fail: (t, op) => t === 'smo_cases' && !op ? msg : '' }; srv24([], T, H);
    const r = await H.serve(new Request('https://x.example/portal', { method: 'POST', headers: { Authorization: 'Bearer t' }, body: JSON.stringify({ action: 'smo_report' }) })); return { status: r.status, error: (await r.json()).error, log: T.portal_sync_log || [] }; };
  const a = await call('new row violates row-level security policy for table "events"'), ref = (/E-[a-z0-9]{6}/.exec(a.error) || [''])[0], row = a.log.find((x) => x.action === 'user_error');
  ok(a.status === 500 && !/row-level|events/.test(a.error) && ref && row && row.detail.ref === ref && /row-level security/.test(row.error), '24b: a raw database error becomes a plain message with a reference; the full text is in the log');
  const b = await call('Only a Supervisor or Admin can close a ticket'); ok(/Only a Supervisor or Admin can close a ticket/.test(b.error), '24b: a message our own rules raise is still shown as written');
}
}
// ui:ui 5
{
{ // 24b ui5: the real list page with a small fake page: a live update leaves the box in use alone, the person's own action redraws
  const doc = { activeElement: null }, timers = []; let now = 1e12; const D2 = class extends Date { static now() { return now; } };
  const el = (tag, a = {}, ...kids) => { const n = { tagName: tag.toUpperCase(), a: a || {}, kids: [], par: null, ls: {}, isConnected: true, classList: { toggle() { }, remove() { } }, dataset: {}, scrollTop: 0, append(...k) { for (const x of k.flat(Infinity)) if (x && x.a) { x.par = n; n.kids.push(x); } }, replaceChildren(...k) { for (const x of n.kids) x.par = null; n.kids = []; n.append(...k); }, contains(x) { for (; x; x = x.par) if (x === n) return true; return false; }, querySelector: () => null, addEventListener(k, f) { (n.ls[k] = n.ls[k] || []).push(f); } }; n.append(...kids); return n; };
  const all = (n) => [n, ...n.kids.flatMap(all)], fire = (n, k) => { for (let x = n; x; x = x.par) (x.ls[k] || []).forEach((f) => f({ target: n })); };
  const t = { no: 'T1', subject: 's', status: 'Open', priority: 'Low', agent: '', tags: [], msgs: [], requester: { name: 'N', email: '' }, member: '', created: '2026-12-01', updated: '2026-12-01' }, F = {};
  const env = { el, dashHolders() { }, isMgr: () => true, document: doc, Date: D2, setTimeout: (f) => timers.push(f), LIST: { filters: F, sel: new Set() }, DB: { tickets: new Map([['T1', t]]), reqs: new Map(), settings: { priorities: ['Low'], groups: [], types: [], statuses: ['Open', 'Resolved'], paused: [] } }, viewDef: () => ({ label: 'x', f: () => true }), canSeeView: () => true, setOrigin() { }, lsSet() { }, slaOf: () => ({ resDue: 0 }), viewMatch: () => true, normDigits: (x) => x, opt: (v) => el('option', { value: v }), stName: (x) => x, queueOf: () => null, openT: () => true, needsReply: () => false, VIEW_DEFS: { responded: { f: () => false }, noreply: {} }, DECISIONS: {}, notEligible: () => false, avatar: () => el('i'), ico: () => el('i'), rel: () => '', fmtDate: () => '', isDone: () => false, replyFailed: () => false, statusChoices: () => ['Open'], agentsList: () => [], canClose: () => false, folders: () => [], menuSwap: (a) => a, folderPane: () => el('nav'), menuPlace() { }, requestAnimationFrame() { }, DRAWER: null, DAY: 864e5 };
  const ticketList = new Function(...Object.keys(env), grab(app, 'ticketList') + '\nreturn ticketList;')(...Object.values(env)), v = ticketList({ params: new URLSearchParams('view=all') });
  const pick = (label) => all(v.el).find((n) => n.a['aria-label'] === label), tag = () => all(v.el).find((n) => n.a.placeholder === 'contains…');
  const use = (n) => { doc.activeElement = n; fire(n, 'pointerdown'); fire(n, 'focusin'); };
  const st = pick('status of T1'); ok(!!st, '24b ui5: the test page has the status box of the row'); use(st); v.update(); ok(pick('status of T1') === st, '24b ui5: a live update does not close the status box somebody has open');
  { const s0 = pick('Sort by'); use(st); v.update(); ok(pick('Sort by') !== s0, '24b ui5: … while the rest of the list (header) still follows'); }
  fire(st, 'change'); v.update(); ok(pick('status of T1') !== st, '24b ui5: after the choice the row follows again');
  const so = pick('Sort by'); use(so); v.update(); ok(pick('Sort by') === so, '24b ui5: an open Sort box stays'); now += 31000; v.update(); ok(pick('Sort by') !== so, '24b ui5: a box only left focused holds the list 30 seconds at most');
  const tg = tag(); use(tg); now += 600000; v.update(); ok(tag() === tg, '24b ui5: a half-typed tag in Filters is never wiped'); tg.a.onchange({ target: { value: 'abc' } }); ok(F.tag === 'abc' && tag() !== tg, '24b ui5: Enter in the tag box filters at once');
  F.tag = ''; doc.activeElement = null; timers.splice(0).forEach((f) => f());
  { const s2 = pick('status of T1'); use(s2); v.update(); doc.activeElement = null; ok(timers.length > 0, '24b ui5: a held part is drawn later'); timers.splice(0).forEach((f) => f()); ok(pick('status of T1') !== s2, '24b ui5: … as soon as the box is left'); }
}
}
// ui:ui 6
{
{ // 24b ui6: one status, one name
  const W = new Function(grab(app, 'stName') + '\n' + (/^const evText\b/m.test(app) ? grab(app, 'evText') : 'const evText = (x) => x;') + '\nreturn { stName, evText };')();
  ok(W.evText('Status Open → Resolved') === 'Status Open → Answered' && W.evText('Reopened: client replied (was Resolved)') === 'Reopened: client replied (was Answered)', '24b ui6: the ticket history says Answered');
  ok(W.evText('Subject: Resolved → x') === 'Subject: Resolved → x', '24b ui6: other lines of the history are not touched');
  const line = app.split('\n').find((l) => /const f = \{\}; const sel = \(k, vals, none\)/.test(l)); const sel = new Function('t', 'el', 'opt', 'stName', line + '\nreturn sel;')({ status: 'Resolved', priority: 'Low' }, (g, a, ...k) => k.flat().filter(Boolean), (v, l) => v + '|' + (l ?? v), W.stName);
  ok(sel('status', ['Open', 'Resolved']).join() === 'Open|Open,Resolved|Answered', '24b ui6: the Status box of a ticket shows Answered and still saves Resolved'); ok(sel('priority', ['Low']).join() === 'Low|Low', '24b ui6: the other boxes are as before');
  ok(!/'Then set ' \+ s,/.test(app) && !/' \(' \+ h\.o\.status/.test(app) && !/ticket was ' \+ t\.custResp\.from/.test(app) && !/opt\(v, v, r\.set\[k\]\)/.test(app), '24b ui6: reply box, duplicate banner, customer response and automation rules use the same name');
}
}
// ui:ui 12
{
{ // 24b ui12: a long table says how much of it is shown, and the rest can be reached
  const el = (tag, a = {}, ...kids) => { const n = { tag, a: a || {}, kids: [], replaceChildren(...k) { n.kids = []; n.append(...k); }, append(...k) { n.kids.push(...k.flat(Infinity).filter((x) => x != null && x !== false)); } }; n.append(...kids); return n; };
  const all = (n) => n && n.kids ? [n, ...n.kids.flatMap(all)] : [], text = (n) => n && n.kids ? n.kids.map(text).join('') : String(n), rows = (r) => all(r).filter((n) => n.tag === 'tr').length - 1;
  const base = { el, normDigits: (x) => x, fmtDate: String, canClose: () => true, importFile() { }, toast() { } }, cut = /^const cutNote\b/m.test(app) ? grab(app, 'cutNote') + '\n' : '';
  const mk = (n) => new Function(...Object.keys(base), 'DB', cut + grab(app, 'ignoredView') + '\nreturn ignoredView();')(...Object.values(base), { reqs: new Map(), ignored: new Map(Array.from({ length: n }, (_, i) => ['k' + i, { file: 'f' + i, subject: i === 0 ? 'OLDEST needle' : 'mail ' + i, why: 'no attachments', date: String(1000 + i) }])) }).el;
  const r = mk(420), more = () => all(r).find((n) => n.tag === 'button' && text(n) === 'Show more');
  ok(rows(r) === 300 && /Showing 300 of 420/.test(text(r)), '24b ui12: 420 emails not turned into tickets: the page says 300 of 420'); if (more()) more().a.onclick(); ok(rows(r) === 420 && !more(), '24b ui12: Show more brings the rest');
  const r2 = mk(420), s = all(r2).find((n) => n.a.type === 'search'); if (s) s.a.oninput({ target: { value: 'needle' } }); ok(!!s && rows(r2) === 1 && all(r2).includes(s), '24b ui12: an old email is found with the search box, which stays while typing');
  ok(!/Showing/.test(text(mk(10))), '24b ui12: a short list has no note');
  const T = new Map(Array.from({ length: 620 }, (_, i) => ['T' + i, { no: 'T' + i, requester: { name: 'n' + i, email: 'a' + i + '@x.example' }, created: '2026-12-01', status: 'Open' }]));
  const c = new Function(...Object.keys(base), 'DB', 'ME', 'domainOf', 'openT', 'senderGroupOf', 'isFreeMail', 'opt', cut + grab(app, 'contactsView') + '\nreturn contactsView({ params: new URLSearchParams("") });')(...Object.values(base), { tickets: T, settings: { groups: [], senderGroups: {} } }, { role: 'admin' }, (e) => e.split('@')[1], () => true, () => '', () => false, () => null).el;
  ok(/Showing 500 of 620/.test(text(c)) && all(c).some((n) => n.a['aria-label'] === 'Select the 500 shown'), '24b ui12: Contacts says 500 of 620 and the box says it selects the 500 shown');
  all(c).filter((n) => n.tag === 'button' && text(n) === 'Show more').forEach((b) => b.a.onclick()); ok(rows(c) === 620 && all(c).some((n) => n.a['aria-label'] === 'Select all'), '24b ui12: Contacts: Show more brings the rest');
  ok(/cutNote\(Math\.min\(shown, S\.length\)/.test(grab(app, 'smoView')) && /cutNote\(Math\.min\(shown, rows\.length\)/.test(grab(app, 'pspReport')) && !/slice\(0, 300\)/.test(grab(app, 'smoView')) && !/slice\(0, 200\)/.test(grab(app, 'pspReport')), '24b ui12: the SMO register and the EOB list too');
}
}
// ui:ui 13
{
{ // 24b ui13: the activity log in words, no field names of the program
  const names = ['stName', 'SIDE_LABEL', ...['EV_FIELD', 'EV_SKIP', 'evField', 'evValue'].filter((n) => new RegExp('^(const|function) ' + n + '\\b', 'm').test(app)), 'describeEv'];
  const D = new Function(names.map((n) => grab(app, n)).join('\n') + '\nconst folders = () => [{ id: "f_x1", name: "Glow" }], fmtDate = (x) => "<" + x.slice(0, 10) + ">", clip = (x) => x;\nreturn describeEv;')(), up = (d) => D({ type: 'update', d });
  ok(up({ agent: 'Agent A', _claimOf: '' })[1] === 'Changed: Agent' && up({ agent: 'Agent A', _claimOf: '' })[2] === 'Agent: Agent A', '24b ui13: Assign to me = "Changed: Agent", no claimOf');
  { const k = up({ _noReplyWhy: 'By phone', _noReplyAt: '2026-12-26T10:00:00Z', _noReplyBy: 'Agent A' }); ok(k[1] === 'Changed: No reply needed' && k[2] === 'No reply needed: By phone', '24b ui13: the reason no reply was needed, without raw fields'); }
  ok(up({ folder: 'f_x1' })[2] === 'Folder: Glow' && up({ folder: '' })[2] === 'Folder: —', '24b ui13: a folder has its name'); ok(up({ status: 'Resolved' })[1] === 'Status → Answered' && up({ status: 'Resolved' })[2] === 'Status: Answered', '24b ui13: the status name of the screens');
  ok(up({ _crAck: '2026-12-26T10:00:00Z' })[2] === 'Customer response seen: <2026-12-26>', '24b ui13: a time is written as a date'); ok(up({ _memberConfirm: { no: '123', by: 'Agent A', at: 'x' } })[2] === 'Member card confirmed: 123 · by Agent A', '24b ui13: no JSON in the log');
  ok(up({ _someNewField: 1 })[1] === 'Changed: Some new field' && up({ tags: ['a', 'b'] })[2] === 'Tags: a, b', '24b ui13: a field without a label is still shown');
}
}
// ui:ui 15
{
{ // 24b ui15: the amber warnings can be read on the dark page (at least 4.5:1)
  const lum = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16) / 255).map((c) => c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4).reduce((s, c, i) => s + c * [0.2126, 0.7152, 0.0722][i], 0), cr = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
  const css = app.slice(app.indexOf('<style>'), app.indexOf('</style>')), theme = (s) => { const b = css.slice(css.indexOf(s)); return (n) => b.match(new RegExp('--' + n + ':(#[0-9a-f]{6}|#fff)'))[1].replace(/^#fff$/, '#ffffff'); }, dark = theme(':root[data-theme="dark"]{'), light = theme(':root{');
  const rule = /\[style\*="color:#8a5200"\][^{}]*\{color:var\(--warn\)!important\}/.test(css), seen = (th) => rule ? th('warn') : '#8a5200';
  ok(['warn-bg', 'surface', 'bg'].every((b) => cr(seen(dark), dark(b)) >= 4.5), '24b ui15: amber text on the dark page and the dark warning box is at least 4.5:1'); ok(seen(light) === '#8a5200', '24b ui15: the light page looks as before');
}
}
// ui:security 14
{
{ // 24b sec14: the database gives at most 1,000 rows per request: the long lists are read page by page, in a fixed order
  const N = 2500, asked = []; const SB = { from: (tbl) => { let lo = 0, hi = 1e9, ord = []; const q = { select: () => q, is: () => q, gte: () => q, in: () => q, order: (k) => { ord.push(k); return q; }, range: (a, b) => { lo = a; hi = b; return q; }, limit: (n) => { hi = lo + n - 1; return q; }, then: (a, b) => { asked.push(tbl + ':' + ord.join('+')); return Promise.resolve({ data: Array.from({ length: Math.max(0, Math.min(N, hi + 1, lo + 1000) - lo) }, (_, i) => ({ id: lo + i, etag: 'e' + (lo + i), ticket: 'T' + (lo + i), member: 'm' + (lo + i), agent: 'A' })), error: null }).then(a, b); } }; return q; } };
  const pg = /^async function allRows\b/m.test(app) ? grab(app, 'allRows') + '\n' : '';
  const L = new Function('SB', 'const IMGLIB = new Map(); let IMGLIB_AT = 0;\n' + pg + grab(app, 'loadImgLib') + '\nreturn loadImgLib(true).then(() => IMGLIB.size);'); ok(await L(SB) === N, '24b sec14: all 2,500 known signature pictures are loaded, not 1,000');
  const S = { byTicket: new Map(), all: [], at: 0 }; await new Function('SB', 'STORE', 'SMO', 'SMO_FIELDS', 'scheduleRender', pg + grab(app, 'loadSmo') + '\nreturn loadSmo(true);')(SB, { connected: true }, S, '', () => { }); ok(S.all.length === N && S.byTicket.has('T2499'), '24b sec14: all SMO cases are loaded');
  const DLV = { owners: null }; await new Promise((done) => new Function('SB', 'DLV', 'el', 'draw', pg + grab(app, 'dlvAgentsTab') + '\ndlvAgentsTab([], "", null, draw, {});')(SB, DLV, () => ({}), done)); ok(DLV.owners.length === N, '24b sec14: the members of every agent are counted');
  ok(asked.every((x) => /:.+/.test(x)), '24b sec14: every page is asked in a fixed order'); ok(!/\.limit\((2000|3000|20000)\)/.test(['loadImgLib', 'loadSmo', 'dlvAgentsTab', 'portalHealthBox'].map((n) => grab(app, n)).join('')) && /allRows\(/.test(grab(app, 'portalHealthBox')), '24b sec14: the portal health box too');
}
}
// ui:security 14b
{
{ // 24b sec14b: a card with its GlobeMed lines after row 1,000 was taken as "not in the files"
  const R = Array.from({ length: 1500 }, (_, i) => ({ member: i < 1499 ? '1000001' : '1000002', member_name: 'N' + i, last_dist: '2026-01-01' })); const SB = { from: () => { let lo = 0, hi = 1e9; const q = { select: () => q, in: () => q, order: () => q, range: (a, b) => { lo = a; hi = b; return q; }, limit: (n) => { hi = n - 1; return q; }, then: (a, b) => Promise.resolve({ data: R.slice(lo, Math.min(hi + 1, lo + 1000)), error: null }).then(a, b) }; return q; } };
  const CARDS = { known: new Map() }; await new Function('SB', 'CARDS', (/^async function allRows\b/m.test(app) ? grab(app, 'allRows') + '\n' : '') + grab(app, 'loadKnown') + '\nreturn loadKnown(["1000001", "1000002"]);')(SB, CARDS); ok(!!CARDS.known.get('1000002'), '24b sec14b: a card past the first 1,000 lines is still known');
  ok(!/\.limit\(5000\)/.test(grab(app, 'dlvCycleLoad')) && /allRows\(\(\) => SB\.from\('member_meds'\)\.select\(cols\)/.test(grab(app, 'dlvCycleLoad')), '24b sec14b: the medicines of a new delivery cycle are read to the last line');
}
}
// admin:admin 1
{
{
  const W = new Function('performance', "const STORE = { pend: [], events: new Map() }, SPEED = { folds: 0 }; let TEAM = []; const DEFAULTS = { general: { mailbox: 'chronic@sarwa.life' }, presence: { on: true, since: '2026-12-12T12:00:00.000Z', awayUnassigns: true }, agentGroups: {}, agents: [] }, clone = (x) => JSON.parse(JSON.stringify(x));\n"
    + ['PRES_STATES', 'CR_TAG', 'SMO_DOMAIN', 'isSmoAddr', 'mccStatusOnly', 'reopenKind', 'REOPEN_TEXT', 'lastAgentOut', 'isAutoSubject', 'normMid', 'threadKeys', 'setStatus', 'clearCR', 'agentGroupsOf', 'presenceOk', 'agentAway', 'finalOf', 'reopenFor', 'applyEv', 'newState', 'evKey', 'splitParts', 'fold'].map((n) => grab(app, n)).join('\n') + '\nreturn { fold, STORE, team: (x) => { TEAM = x; } };')(performance);
  let k = 0; const add = (type, t, d, ts) => { const id = 'e' + String(++k).padStart(3, '0'); W.STORE.events.set(id, { id, ts, by: 'X', type, t, d }); };
  for (const [no, day] of [['T1', '15'], ['T2', '28']]) { add('ticket.create', null, { no, subject: 'R', status: 'Resolved', agent: 'Agent A', requester: {}, createdAt: '2026-12-14T09:00:00.000Z' }, '2026-12-14T09:00:00.000Z'); add('msg.in', no, { key: no, date: '2026-12-' + day + 'T10:00:00.000Z', fromEmail: 'c@client.example', subject: 'again' }, '2026-12-' + day + 'T10:00:00.000Z'); }
  add('agent.presence', null, { id: 'a', state: 'online' }, '2026-12-14T08:00:00.000Z');
  const who = (active) => { W.team([{ id: 'a', name: 'Agent A', active }]); const D = W.fold(); return D.tickets.get('T1').agent + '|' + D.tickets.get('T2').agent; };
  ok(who(true) === 'Agent A|Agent A' && who(false) === '|', '24b: disabled with no date on record: as before');
  add('agent.presence', null, { id: 'a', state: 'offline', off: true, why: 'account disabled' }, '2026-12-20T10:00:00.000Z');
  ok(who(false) === 'Agent A|', '24b: an account disabled on 20 Dec keeps its ticket of 15 Dec; a reply on 28 Dec goes to Unassigned (' + who(false) + ')');
  ok(/if \(body2\.active === false\) await memberOff\(body2\.user_id\)/.test(app), '24b: Disable puts its date on record');
}
}
// admin:admin 3
{
{
  const F = load(app, ['BIZ_TZ', 'TZ_OFF', 'tzOff', 'bizParts', 'bizAt', 'bizDay0', 'nextStart', 'bizAdd', 'bizBetween', 'inWorkHours']);
  const H = { days: [0, 1, 2, 3, 4], start: 9, end: 17 }, X = { ...H, holidays: ['2027-01-07'] }, C = (d, h) => Date.parse(d + 'T' + h + ':00+02:00');
  ok(F.bizAdd(C('2027-01-06', '16:00'), 4, H) === C('2027-01-07', '12:00') && F.bizAdd(C('2027-01-06', '16:00'), 4, { ...H, holidays: [] }) === C('2027-01-07', '12:00'), '24b: an empty holiday list changes nothing');
  ok(F.bizAdd(C('2027-01-06', '16:00'), 4, X) === C('2027-01-10', '12:00') && F.bizBetween(C('2027-01-06', '16:00'), C('2027-01-10', '10:00'), X) === 2 * 36e5, '24b: Thursday 7 Jan is a holiday: the 4 hours end on Sunday 12:00');
  ok(F.inWorkHours({ hours: H }, C('2027-01-07', '12:00')) === true && F.inWorkHours({ hours: X }, C('2027-01-07', '12:00')) === false, '24b: a holiday is outside working hours');
}
}
// admin:admin 5
{
{
  let G = null; try { G = load(app, ['openT', 'groupUses']); } catch { }
  const S = { agents: [{ name: 'A', groups: ['Pharmacy'] }], general: { defaultGroup: 'Pharmacy' }, folders: [{ name: 'F', group: 'Pharmacy' }], rules: [{ name: 'R', set: { group: 'Pharmacy' } }] };
  const tk = [{ group: 'Pharmacy', status: 'Open' }, { group: 'Pharmacy', status: 'Closed' }];
  ok(!!G && G.groupUses(S, tk, 'Pharmacy', { Pharmacy: { domains: ['x.example'] } }).length === 6 && G.groupUses(S, tk, 'Old', {}).length === 0 && G.groupUses({}, [], 'Supervisors', {}).length === 1, '24b: a group in use is found everywhere (people, senders, default, folder, rule, open tickets)');
  const a = grab(app, 'adminView'); ok(a.indexOf('groupUses(S,') > 0 && a.indexOf('groupUses(S,') < a.indexOf("save('groups'"), '24b: a group in use is not removed: checked before anything is saved');
}
}
// admin:admin 11
{
{
  const g = app.slice(app.indexOf('    general() {'), app.indexOf('    ai() {')), box = (v) => { let got = null; const mk = (tag, a, ...k) => { if (tag === 'input' && a.type === 'checkbox' && got === null) got = a; return {}; };
    const gen = new Function('el', 'S', 'save', 'cloudOn', 'opt', 'clone', 'return ({' + g + '}).general();'); const S = { general: v, priorities: [], types: [], groups: [] }; let copy = null; gen(mk, S, () => {}, () => true, () => {}, (x) => (copy = { ...x })); return { got, copy }; };
  const a = box({}); ok(a.got.checked === true, '24b: emails without attachments become tickets today, so the box shows ticked');
  a.got.onchange({ target: { checked: false } }); ok(a.copy.skipNoAttach === true && box({ skipNoAttach: true }).got.checked === false, '24b: unticking it writes the value the importer reads');
}
}
// admin:admin 15
{
{
  const F = load(app, ['BIZ_TZ', 'TZ_OFF', 'tzOff', 'bizParts', 'inWorkHours']), S = { hours: { days: [0, 1, 2, 3, 4], start: 9, end: 17 } }, tz = process.env.TZ;
  const r = ['Asia/Dubai', 'America/New_York', 'Africa/Cairo'].map((z) => { process.env.TZ = z; return ['2026-12-28T06:59:00Z', '2026-12-28T07:00:00Z', '2026-12-28T14:59:00Z', '2026-12-28T15:00:00Z', '2026-12-25T10:00:00Z'].map((x) => +F.inWorkHours(S, Date.parse(x))).join(''); });
  if (tz === undefined) delete process.env.TZ; else process.env.TZ = tz;
  ok(r.every((x) => x === '01100'), '24b: queue working hours are 09:00-17:00 Cairo on a PC in any time zone (' + r.join(' ') + ')');
}
}
// rights:security 15
{
// ---- 26 Dec 2026: a raw database error is not shown to the team (security 15) ----
{
  const has = (n) => { try { return grab(app, n) + '\n'; } catch { return ''; } }, line = app.split('\n').find((x) => x.startsWith('let toastT; function toast('));
  const show = (m) => { const t = { classList: { add() { }, remove() { } } }; new Function('$', 'console', 'setTimeout', 'clearTimeout', has('DB_RAW') + has('RAW_PARTS') + has('rawWords') + has('plainErr') + line + '\nreturn toast;')(() => t, { warn() { } }, () => 0, () => { })(m); return t.textContent; };
  const a = show('Could not save: new row violates row-level security policy for table "events"'), b = show('Could not save: canceling statement due to statement timeout'), c = show('dlv_case: duplicate key value violates unique constraint "dlv_case_open"');
  ok(/^Could not save: /.test(a) && /sign in again/.test(a) && !/row-level|table/.test(a) && /^Could not save: the server is busy/.test(b) && /^there is already one/.test(c), 'a database error on the screen says what to do, without table names (' + [a, b, c].map((x) => x.slice(0, 45)).join(' | ') + ')');
  const own = 'Could not save: Only a Supervisor or Admin can close a ticket – send the decision instead (it closes by itself)'; ok(show(own) === own && show('Saved') === 'Saved', 'a message written for the team is shown as it is');
}
}
// rights:admin 10
{
// ---- 26 Dec 2026: every export of tickets is in the audit log (admin 10) ----
{
  const run = (fn, call) => { const log = [], files = []; new Function('downloadCsv', 'emit', 'location', 'slaOf', 'fmtDate', 'firstReplyAt', 'repliesOf', 'DB', 'toast', 'dmy', grab(app, fn) + '\n' + call)((n, r) => files.push([n, r.length]), async (type, t, d) => { log.push([type, d]); }, { hash: '#/tickets?view=mine' }, () => ({}), () => '', () => '', () => [], { tickets: new Map([[1, { no: 'CHR-1', status: 'Closed', member: '1', validation: { result: [{ final: 'APPROVED', finalQty: 1 }] } }]]) }, () => {}, () => ''); return { log, files }; };
  const t = "{ no: 'CHR-1', seq: 1, requester: {}, tags: [], msgs: [] }", a = run('exportCsv', 'exportCsv([' + t + ', ' + t + ']);'), b = run('globemedExport', 'globemedExport(false);');
  ok(a.files.length === 1 && a.log.length === 1 && a.log[0][0] === 'audit' && a.log[0][1].rows === 2 && a.log[0][1].from === '#/tickets?view=mine', 'an export of tickets writes who, how many and from which list');
  ok(b.files.length === 1 && b.log.length === 1 && b.log[0][1].rows === 1, 'the GlobeMed upload file too');
}
}
// rights:admin 12
{
// ---- 26 Dec 2026: Admin › Audit log (admin 12) ----
{
  let X = null; try { X = load(app, ['auditText', 'settingsDiff', 'auditRows', 'auditDetail'], "const DEFAULTS = { sla: { High: { first: 2 } } }, TEAM = [{ id: '11111111-2222-3333-4444-555555555555', name: 'Agent B' }];\n"); } catch { }
  ok(!!X, 'audit log: the page exists');
  if (X) {
    const ev = (id, type, d, by = 'Admin A') => ({ id, ts: '2026-12-26T10:00:0' + id + '.000Z', by, type, d });
    const R = X.auditRows(new Map([ev(3, 'audit', { what: 'Tickets exported (CSV)', rows: 5 }, 'Agent B'), ev(1, 'settings', { section: 'sla', value: { High: { first: 3 } } }), ev(2, 'settings', { section: 'sla', value: { High: { first: 4 } } }), ev(4, 'note', {})].map((e) => [e.id, e])).values());
    ok(R.length === 3 && R[0].by === 'Agent B' && X.auditDetail(R[0]).join() === 'rows: 5', 'audit log: settings and audit events only, newest first, with who and the details');
    ok(X.auditDetail(R[1]).join() === 'High › first: 3 → 4' && X.auditDetail(R[2]).join() === 'High › first: 2 → 3', 'audit log: the value before and after (the first change is compared with the default)');
    ok(X.settingsDiff([{ id: 1, name: 'Q', on: false }, { id: 2, name: 'Z' }], [{ id: 1, name: 'Q', on: true }, { id: 3, name: 'N' }]).join('|') === 'removed Z|Q › on: false → true|added N', 'audit log: a list says what was added, removed or changed');
    ok(X.auditDetail({ kind: 'settings', was: {}, now: { '11111111-2222-3333-4444-555555555555': ['G'] } }).join() === 'Agent B: (empty) → ["G"]', 'audit log: a person is shown by name');
    const page = (role) => new Function('ME', 'el', grab(app, 'auditAdmin') + '; return auditAdmin();')({ role }, (...a) => JSON.stringify(a)); ok(/Only an admin/.test(String(page('agent'))) && /ME\.role === 'admin' \? \[\['audit', 'Audit log'\]\]/.test(app), 'audit log: for an admin only');
  }
  const { stripTypeScriptTypes } = await import('node:module'); const src = fs.readFileSync(path.join(root, 'supabase/functions/team/index.ts'), 'utf8').replace(/^import .*$/m, '');
  const run = async (body) => {
    const P = [{ id: 'u1', role: 'admin', active: true, name: 'Admin A', email: 'a@x.example' }, { id: 'u2', role: 'agent', active: true, name: 'Agent B', email: 'b@x.example' }], log = []; let serve;
    const from = (t) => { let f = null, ch = null; const q = { select: () => q, eq: (k, v) => { f = v; if (ch) Object.assign(P.find((p) => p.id === v), ch); return q; }, maybeSingle: async () => ({ data: { ...P.find((p) => p.id === f) } }), update: (c) => { ch = c; return q; }, insert: (r) => { if (t === 'events') log.push(r); return Promise.resolve({ error: null }); }, then: (r, j) => Promise.resolve({ count: P.length, error: null }).then(r, j) }; return q; };
    const db = { from, auth: { getUser: async () => ({ data: { user: { id: 'u1' } } }), admin: { signOut: async () => ({}), updateUserById: async () => ({ error: null }), createUser: async () => ({ data: { user: { id: 'u3' } } }) } } };
    new Function('createClient', 'Deno', stripTypeScriptTypes(src))(() => db, { env: { get: () => 'x' }, serve: (f) => { serve = f; } });
    await serve(new Request('http://x/', { method: 'POST', headers: { Authorization: 'Bearer t' }, body: JSON.stringify({ user_id: 'u2', ...body }) })); return log;
  };
  const a = await run({ action: 'update', role: 'supervisor' }), b = await run({ action: 'set_password', password: 'test-pass-1' }), c = await run({ action: 'create', email: 'n@x.example', name: 'New N', password: 'test-pass-1' }), d = await run({ action: 'update', role: 'agent' });
  ok(a.length === 1 && a[0].type === 'audit' && a[0].actor === 'Admin A' && a[0].d.what === 'Account changed: Agent B – role agent → supervisor', 'audit log: a role change is recorded with who, before and after');
  ok(b.length === 1 && b[0].d.what === 'Password reset: Agent B' && c.length === 1 && c[0].d.what === 'Account added: New N (agent)' && !/test-pass/.test(JSON.stringify([b, c])) && !d.length, 'audit log: a new account and a password reset are recorded, never the password; no change = no line');
}
}
// rights:admin 14
{
// ---- 26 Dec 2026: switching an account off ends its sign-in (admin 14 / security 11) ----
{
  const { stripTypeScriptTypes } = await import('node:module'); const src = fs.readFileSync(path.join(root, 'supabase/functions/team/index.ts'), 'utf8').replace(/^import .*$/m, '');
  const run = async (body, banFails) => {
    const P = [{ id: 'u1', role: 'admin', active: true, name: 'Admin A', email: 'a@x.example' }, { id: 'u2', role: 'agent', active: body.active === false, name: 'Agent B', email: 'b@x.example' }], bans = []; let serve;
    const from = (t) => { let f = null, ch = null; const q = { select: () => q, eq: (k, v) => { f = v; if (ch) Object.assign(P.find((p) => p.id === v), ch); return q; }, maybeSingle: async () => ({ data: t === 'profiles' ? { ...P.find((p) => p.id === f) } : null }), update: (c) => { ch = c; return q; }, insert: () => Promise.resolve({ error: null }), then: (r, j) => Promise.resolve({ count: P.length, error: null }).then(r, j) }; return q; };
    const db = { from, auth: { getUser: async () => ({ data: { user: { id: 'u1' } } }), admin: { signOut: async () => ({ error: { message: 'invalid JWT' } }), updateUserById: async (id, x) => { if (banFails) return { error: { message: 'busy' } }; bans.push([id, x.ban_duration].join()); return { error: null }; } } } };
    new Function('createClient', 'Deno', stripTypeScriptTypes(src))(() => db, { env: { get: () => 'x' }, serve: (f) => { serve = f; } });
    const r = await serve(new Request('http://x/', { method: 'POST', headers: { Authorization: 'Bearer t' }, body: JSON.stringify({ action: 'update', user_id: 'u2', ...body }) })); return { st: r.status, j: await r.json(), bans };
  };
  const off = await run({ active: false }), on = await run({ active: true }), role = await run({ role: 'senior' }), bad = await run({ active: false }, true);
  ok(off.st === 200 && off.bans.join() === 'u2,876000h', 'team: switching an account off also ends its sign-in (' + off.bans.join() + ')');
  ok(on.st === 200 && on.bans.join() === 'u2,none' && role.st === 200 && !role.bans.length, 'team: switching it on again lifts that; a role change does not touch the sign-in');
  ok(bad.st === 500 && /press the button again/.test(bad.j.error || ''), 'team: when the sign-in could not be ended the admin is told, not "Access removed"');
}
}
// ===== STEP3-REST END =====

// ===== STEP3-REVIEW (findings of the independent review of 24b, and the parts the owner approved on 26 Dec) =====
{ // review: only the raw database text is replaced; "do not send again", counts and names around it stay
  const has = (n) => { try { return grab(app, n) + '\n'; } catch { return ''; } };
  const pe = new Function('console', ['DB_RAW', 'RAW_PARTS', 'rawWords', 'plainErr'].map(has).join('') + 'return plainErr;')({ warn() { } });
  const a = pe('Sent – but the status was not changed (canceling statement due to statement timeout). Set it by hand; do not send again');
  ok(/^Sent – but the status was not changed \(the server is busy/.test(a) && /Set it by hand; do not send again$/.test(a) && !/canceling/.test(a), '24b review: "Sent … do not send again" keeps its words (' + a + ')');
  const b = pe('Portal: queued. Email: not queued – canceling statement due to statement timeout (send it from the reply box)');
  ok(/^Portal: queued\. Email: not queued – the server is busy/.test(b) && /\(send it from the reply box\)$/.test(b), '24b review: "Portal: queued" is never shown as failed (' + b + ')');
  const c = pe('12 case(s) created for 01/2027 – nothing was sent yet · 1 not: 123: new row violates row-level security policy for table "dlv_case"');
  ok(/^12 case\(s\) created/.test(c) && /123: the server did not accept it/.test(c) && !/row-level|dlv_case/.test(c), '24b review: a partial success keeps its count (' + c + ')');
  const raw = ['new row violates row-level security policy "p x" for table "events"', 'null value in column "a" of relation "b" violates not-null constraint', 'insert or update on table "secret_t" violates foreign key constraint "fk"', 'update or delete on table "secret_t" violates foreign key constraint "fk" on table "secret_u"', 'duplicate key value violates unique constraint "secret_k"', 'new row for relation "secret_t" violates check constraint "c"', 'permission denied for table secret_t', 'relation "public.secret_t" does not exist', 'column secret_t.x does not exist', 'function public.secret_f(text, integer) does not exist', "Could not find the function public.secret_f(a, b) in the schema cache", "Could not find the 'secret_c' column of 'secret_t' in the schema cache", 'invalid input syntax for type uuid: "secret"', 'canceling statement due to lock timeout', 'deadlock detected'];
  const left = raw.filter((m) => { const x = pe('Could not save: ' + m); return !/^Could not save: \S/.test(x) || /secret|constraint|violates|relation|schema|deadlock|canceling|syntax|policy/.test(x); });
  ok(!left.length, '24b review: every kind of raw database text is replaced as a whole' + (left.length ? ': ' + left.map((m) => pe('Could not save: ' + m)).join(' | ') : ''));
}
{ // review: every link of the dashboard opens exactly its number
  const now = Date.parse(dashC('2026-12-23', '12:00')), dec = (decision, o = {}) => ({ decision, decisionAt: dashC('2026-12-22'), icare: { x: 1 }, ...o });
  const L = [dashT('1', dec('Approved')), dashT('2', dec('Approved', { decisionAt: dashC('2026-11-02') })), dashT('3', dec('Approved', { holder: 'Acme' })), dashT('4', dec('Partially approved')), dashT('5', dec('Rejected', { decisionReason: 'Not covered' })), dashT('6', dec('Rejected', { decisionReason: 'Other: x 50%', status: 'Closed', resolvedAt: dashC('2026-12-22') })),
    dashT('7', dec('Pending', { decisionReason: 'Missing documents (x)', status: 'Pending' })), dashT('8', dec('Pending', { decisionReason: 'Missing documents', status: 'Pending', decisionAt: dashC('2026-11-02') })), dashT('9', dec('Pending', { decisionReason: 'Other: y', status: 'Pending', holder: 'Acme' })), dashT('10'), dashT('11', { holder: 'Acme' }), dashT('12', dec('Approved', { historical: true, status: 'Closed' })), dashT('13', dec('Approved', { mergedInto: '1' }))];
  for (const [r, h] of [[7, ''], [90, ''], [7, 'Acme']]) {
    let D; try { D = dashWorld(L, now, r, h); } catch (e) { ok(false, '24b review: dashboard runs: ' + e.message); continue; }
    const links = D.walk(D.root, (n) => n.tag === 'a' && /^#\/tickets\?view=/.test(n.a.href || '') && !/^kpi/.test(n.a.class || '')), num = (n) => { const m = D.text(n).match(/\d+/g) || []; return !D.text(n) ? +n.a.title.split(': ').pop() : n.a.class === 'hbar' ? +D.text(n.k[2]).match(/\d+/)[0] : /open without a decision/.test(D.text(n)) ? +m[0] : +m[m.length - 1]; };
    const wl = links.filter((n) => !/view=a%3A|view=a:/.test(n.a.href)), bad = wl.filter((n) => D.listN(n.a.href) !== num(n));
    ok(wl.length >= 6 && !bad.length, '24b review: every dashboard link = its list (' + r + (h ? ', one holder' : '') + ', ' + wl.length + ' links)' + (bad.length ? ': ' + bad.map((n) => D.text(n) + ' opens ' + D.listN(n.a.href)).join('; ') : ''));
  }
  const D = dashWorld(L, now, 7); ok(D.walk(D.root, (n) => n.a.href && /view=(unverified|approved|partial|pending|rejected|nodecision)$/.test(n.a.href)).length === 0, '24b review: no dashboard number opens a list of other tickets');
}
{ // review: a list with a policy holder asks again for tickets that came later, one read at a time, with a pause after a failure
  const run = async (fail) => { let calls = 0, now = 1e12; const H = { memberOf: new Map() }, T = new Map([['1', { no: '1', m: '1234567' }]]); const D2 = class extends Date { static now() { return now; } };
    const f = new Function('HOLDERS', 'DB', 'Date', 'memberNo', 'loadMemberHolders', 'scheduleRender', 'console', grab(app, 'dashHolders') + '\nreturn dashHolders;')(H, { tickets: T }, D2, (t) => t.m, async (n) => { calls++; if (fail) throw new Error('x'); n.forEach((m) => H.memberOf.set(m, 'A')); }, () => { }, { warn() { } });
    f('d:open::A'); f('d:open::A'); const one = calls; await new Promise((r) => setTimeout(r, 0)); f('d:open::A'); const soon = calls; now += 60000; T.set('2', { no: '2', m: '7654321' }); f('d:open::A'); await new Promise((r) => setTimeout(r, 0)); return [one, soon, calls].join(); };
  const a = await run(false), b = await run(true); ok(a === '1,1,2' && b === '1,1,2', '24b review: holders of later tickets are read too, one read at a time, a failure waits (' + a + ' / ' + b + ')');
  ok(/update: \(\) => \{ dashHolders\(view\); draw\(true\); \}/.test(grab(app, 'ticketList')) && /const unknown = \[\.\.\.DB\.tickets\.values\(\)\]\.filter\(t => !t\.mergedInto\)/.test(grab(app, 'dashboard')), '24b review: the open list and the dashboard ask for the same tickets');
}
{ // review: a box in the list never overwrites what a colleague chose while it was open
  const src = grab(app, 'ticketList'), i = src.indexOf('function chipSel('), body = src.slice(i, src.indexOf('// whose turn it is', i));
  const run = async (liveAgent, pick) => { const out = [], t = { no: 'T1', agent: '', status: 'Open' }, el = (tag, a) => ({ a }), DB = { tickets: new Map([['T1', t]]) };
    const s = new Function('el', 'DB', 'emit', 'toast', 'draw', 'opt', 'stName', 'pendingDialog', 'closeTicketDialog', 'replyGate', body + '\nreturn chipSel;')(el, DB, async (k, no, d) => out.push('save ' + d.agent), (m) => out.push('say'), () => out.push('draw'), () => null, (x) => x)(t, 'agent', ['A', 'B'], 'Unassigned');
    t.agent = liveAgent; const e = { target: { value: pick } }; await s.a.onchange(e); return out.join(); };
  const a = await run('B', 'A'), b = await run('', 'A'), c = await run('A', 'A'); ok(a === 'say,draw' && /^save A/.test(b) && !/^save/.test(c), '24b review: a colleague\'s choice made meanwhile is shown, not replaced (' + [a, b, c].join(' | ') + ')');
}
{ // review: holidays can be removed again on the same page; a disabled member keeps the group in use; the disable date is not lost silently
  const a = grab(app, 'adminView'); ok(/old = \(DB\.settings\.hours \|\| \{\}\)\.holidays \|\| \[\]/.test(a) && /if \(HD2\.days\.length \|\| old\.length \|\| h\.holidays\) h\.holidays = HD2\.days/.test(a), '24b review: an emptied holiday box is saved as empty, also right after the first save');
  const G = load(app, ['openT', 'groupUses']).groupUses({ agents: [{ name: 'B', active: false, groups: ['Old'] }] }, [], 'Old', {}); ok(G.length === 1 && /disabled/.test(G[0]), '24b review: a group of a disabled member counts as in use');
  const run = async (fails) => { let n = 0; const said = []; await new Function('TEAM', 'emit', 'DB', 'openT', 'confirm', 'bulkEach', 'toast', 'alert', grab(app, 'memberOff') + '\nreturn memberOff("1");')([{ id: '1', name: 'B' }], async () => { if (n++ < fails) throw new Error('x'); }, { tickets: new Map() }, () => true, () => true, async () => [], (m) => said.push(m), (m) => said.push(m)); return n + ':' + said.length; };
  const x = [await run(0), await run(1), await run(9)].join(' '); ok(x === '1:0 2:0 2:1', '24b review: the disable date is tried twice, then the admin is told (' + x + ')');
}
{ // review: sign-in first, profile second: a failed call never leaves a half-disabled account
  const s = fs.readFileSync(path.join(root, 'supabase/functions/team/index.ts'), 'utf8'), u = s.slice(s.indexOf("action === 'update'"), s.indexOf("action === 'bridge_token'"));
  ok(u.indexOf('ban_duration') > 0 && u.indexOf('ban_duration') < u.indexOf(".update(ch)"), '24b review: the sign-in is ended before the account is marked off');
  ok(/if \(error\) \{[^}]*ban_duration/.test(u.slice(u.indexOf('.update(ch)'))), '24b review: when the profile cannot be saved the sign-in is put back');
}
{ // review, server
  const F = fs.readFileSync(path.join(root, 'supabase/functions/portal/index.ts'), 'utf8'), m = grab(F, 'monthlyLimitJobs');
  ok(/x\.detail && x\.detail\.ref/.test(grab(app, 'portalAdmin')), '24b review: the reference given to staff is shown in the Portal log');
  ok(/kErr \? 'error list not read'/.test(F) && (F.match(/errorKinds\(now, DAY\)/g) || []).length === 1, '24b review: the daily subject says when the error list was not read, and the report reads it once');
  ok(/\.in\('status', \['queued', 'taken'\]\)/.test(m) && /queued: done \+ added/.test(m) && !/queued: pick\.length/.test(m), '24b review: members already waiting are skipped and the number really added is stored');
  const v = app.slice(app.indexOf("bars('SMO cases by month'"), app.indexOf("bars('Cost avoided by month (validation)'") + 160); ok((v.match(/bizYmd\(/g) || []).length === 3, '24b review: the three month charts of SMO & savings use Cairo months, as the table beside them');
}
{ // approved: Reports shows how many times tickets came back
  let R; try { R = load(app, ['DONE_ST', 'reopensIn']).reopensIn; } catch { R = () => -1; }
  const a = Date.parse('2026-12-15T00:00:00Z'), b = Date.parse('2026-12-22T00:00:00Z'), h = (ts, status) => ({ ts: ts + 'T10:00:00Z', status });
  const t = { history: [h('2026-12-01', 'Open'), h('2026-12-02', 'Resolved'), h('2026-12-05', 'Closed'), h('2026-12-16', 'Open'), h('2026-12-17', 'Pending'), h('2026-12-18', 'Open'), h('2026-12-19', 'Resolved'), h('2026-12-20', 'Open')] };
  ok(R(t, a, b) === 2 && R(t, 0, a) === 0 && R({ history: [h('2026-12-16', 'Open')] }, a, b) === 0, '24b: only Answered / Closed → open again counts as reopened, in the period it happened');
  ok((grab(app, 'reportsView').match(/'Reopened \(times\)'/g) || []).length === 2, '24b: Reopened is in the table and in the CSV');
}
{
  let L = null; try { L = load(app, ['BIZ_TZ', 'TZ_OFF', 'tzOff', 'bizParts', 'QA_DEFAULT', 'inWorkHours', 'queueAssignee', 'queueAutoAssign', 'pickAgent', 'PORTAL_FINAL', 'assignLater'], 'const inFolder = (f, t) => f.group === t.group;\n'); } catch { }
  ok(!!L, '24b: tickets made by the server can be auto-assigned');
  if (L) {
    const NOW = Date.parse('2026-12-28T08:00:00Z'), ago = (m) => new Date(NOW - m * 60000).toISOString();   // Monday 10:00 Cairo
    const tk = (no, m, o = {}) => ({ no, source: 'portal', status: 'Open', agent: '', group: 'Chronic review', tags: [], created: ago(m + 99), timeline: [{ ts: ago(m), text: 'Ticket created' }], ...o });
    const D = (C, ts, q = true) => ({ settings: { assignMore: C, hours: { days: [0, 1, 2, 3, 4], start: 9, end: 17 }, agents: [{ name: 'A', active: true, avail: true, online: true, groups: ['Chronic review'] }], folders: q ? [{ id: 'q', name: 'Q', group: 'Chronic review', assign: { on: true, members: ['A'], hours: true } }] : [] }, tickets: new Map(ts.map((t) => [t.no, t])) });
    const C = { channels: true, waiting: false, sinceChannels: ago(6000), sinceWaiting: ago(6000) }, W = { channels: true, waiting: true, sinceChannels: ago(6000), sinceWaiting: ago(6000) }, no = (c, ts, q) => { const x = L.assignLater(D(c, ts, q), NOW); return x ? x.t.no + '>' + x.qa.agent : ''; };
    ok(no(undefined, [tk('T1', 5)]) === '' && no({ channels: false, waiting: false, sinceChannels: ago(6000), sinceWaiting: ago(6000) }, [tk('T1', 5)]) === '', '24b: off until an admin switches it on');
    ok(no(C, [tk('T1', 5)]) === 'T1>A' && no(C, [tk('T1', 5, { source: 'callcenter' })]) === 'T1>A' && no(C, [tk('T1', 5, { source: 'whatsapp' })], false) === 'T1>A', '24b: new Portal / Info Desk / WhatsApp tickets go to the queue, else the group');
    ok(no(W, [tk('T1', 1)]) === '' && no(W, [tk('T1', 5, { agent: 'B' })]) === '' && no(W, [tk('T1', 5, { mergedInto: 'X' })]) === '' && no(W, [tk('T1', 5, { portal: { statusCode: 4 } })]) === '' && no(W, [tk('T1', 9000)]) === '' && no(W, [tk('T1', 5, { timeline: [{ ts: ago(5), text: 'Ticket created' }, { ts: ago(3), text: 'Agent: A → —' }] })]) === '', '24b: too new, taken, merged, decided, older than the switch, or taken off by hand: left alone');
    ok(no(C, [tk('T1', 900)]) === '' && no(W, [tk('T1', 900)]) === 'T1>A' && no(W, [tk('T1', 900, { source: 'email' })]) === 'T1>A', '24b: waiting tickets only with the second switch');
    ok(no(W, [tk('T0', 950, { agent: 'A', qAssign: { late: true, agent: 'A', at: ago(1) } }), tk('T1', 900)]) === '' && no(W, [tk('T0', 950, { agent: 'A', qAssign: { late: true, agent: 'A', at: ago(4) } }), tk('T1', 900)]) === 'T1>A', '24b: one waiting ticket per person every 3 minutes');
    const a = L.assignLater(D(C, [tk('T1', 5)]), NOW), b = L.assignLater(D(C, [tk('T1', 5)]), NOW + 9000); ok(a.id === b.id && /_claimOf: '', _qAssign: x\.qa/.test(grab(app, 'assignTick')), '24b: every device writes the same event id, and the first take wins');
  }
}
{ // the event of the automatic assignment is told apart from a person's, and a live run never gives a ticket twice
  ok(/actor: 'System'/.test((() => { try { return grab(app, 'assignTick'); } catch { return ''; } })()), '24b: the automatic assignment is written as System');
}
{
  const run = async (pr, at) => { const out = [], src = ['BIZ_TZ', 'TZ_OFF', 'tzOff', 'bizParts', 'bizAt', 'bizDay0', 'presHeld', 'presenceTick'].filter((n) => { try { grab(app, n); return true; } catch { return false; } }).map((n) => grab(app, n)).join('\n');
    await new Function('out', 'pr', 'T', "const RD = Date, ME = { id: 'a' }, DB = { settings: { presence: { on: true } } }, STORE = { connected: true }, SB = { rpc: async () => ({}) }, PRES = { lastInput: T, lastEmit: 0, real: true }, myPresence = () => pr, drawPresence = () => {}, emit = async (a, b, d) => { out.push(d.state); };\n{ const Date = class extends RD { static now() { return T; } };\n" + src + '\nreturn presenceTick(); }')(out, pr, Date.parse(at)); return out.join(); };
  const off = { state: 'offline', manual: true, ts: '2026-12-27T15:00:00.000Z' };
  ok(await run(off, '2026-12-27T16:00:00Z') === '', '24b: Offline chosen today stays, also when the person clicks');
  ok(await run(off, '2026-12-28T07:00:00Z') === 'online', '24b: the next day working makes them Online again');
}
{
  const run = (evs) => { const names = ['BIZ_TZ', 'TZ_OFF', 'tzOff', 'bizParts', 'bizAt', 'bizDay0', 'nextStart', 'bizAdd', 'bizBetween', 'DONE_ST', 'SLA_LOG_FROM', 'applyEv', 'slaOf'].filter((n) => { try { grab(app, n); return true; } catch { return false; } });
    const W = new Function("const firstReplyAt = () => '', teamStarted = () => false; const DB = { tickets: new Map(), settings: { hours: { days: [0, 1, 2, 3, 4], start: 9, end: 17 }, paused: ['Pending'], sla: { Medium: { first: 4, resolve: 16 } } } };\n" + names.map((n) => grab(app, n)).join('\n') + '\nreturn { DB, applyEv, slaOf };')();
    for (const [ts, v] of evs) W.applyEv(W.DB, { id: ts, ts, by: 'x', type: 'settings', d: { section: 'sla', value: { Medium: { first: 4, resolve: v } } } });
    return (created, end) => W.slaOf({ priority: 'Medium', status: 'Resolved', created, resolvedAt: end, history: [{ ts: created, status: 'Open' }, { ts: end, status: 'Resolved' }], msgs: [] }).resLate; };
  const q = run([['2026-12-01T08:00:00.000Z', 16], ['2026-12-31T08:00:00.000Z', 8]]);   // 16 h, from 31 Dec 8 h; both tickets took 12 working hours
  ok(q('2026-12-28T07:00:00.000Z', '2026-12-29T11:00:00.000Z') === false, '24b: a ticket created before the change keeps the target it was promised');
  ok(q('2027-01-03T07:00:00.000Z', '2027-01-04T11:00:00.000Z') === true, '24b: a ticket created after the change has the new target');
  ok(run([['2026-12-10T08:00:00.000Z', 8]])('2026-12-01T07:00:00.000Z', '2026-12-02T11:00:00.000Z') === true, '24b: changes made before this version: the figures stay as they are today');
}
{ // 27 Dec 2026: the SLA calendar – one setting (hours.calendar_mode): business_hours (missing = this) | every_day | 24_7. Holidays stay stored and can be used again
  const names = ['BIZ_TZ', 'TZ_OFF', 'tzOff', 'bizParts', 'bizAt', 'bizDay0', 'nextStart', 'bizAdd', 'bizBetween', 'DONE_ST', 'SLA_LOG_FROM', 'applyEv', 'slaOf', 'inWorkHours', 'workDaysSince', 'CAL_MODES', 'calMode', 'slaModeChanges', 'slaModeNote'].filter((n) => { try { grab(app, n); return true; } catch { return false; } });
  const H = { days: [0, 1, 2, 3, 4], start: 9, end: 17, holidays: ['2027-01-07'] }, D = (iso) => new Date(iso).getTime();   // Thu 7 Jan 2027 = a holiday; Fri 8, Sat 9 = weekend
  const world = (evs, now = '2027-02-01T10:00:00.000Z', hours = H) => { const W = new Function('RD', "const Date = class extends RD { constructor(...a) { super(...(a.length ? a : [RD.parse('" + now + "')])); } static now() { return RD.parse('" + now + "'); } };\nconst firstReplyAt = (t) => t.fr || '', teamStarted = () => false, fmtDate = (x) => new RD(x).toISOString().slice(0, 16); const DB = { tickets: new Map(), settings: { hours: " + JSON.stringify(hours) + ", paused: ['Pending', 'Waiting on provider'], sla: { Medium: { first: 4, resolve: 16 } } } };\n" + names.map((n) => grab(app, n)).join('\n') + '\nreturn { DB, applyEv, slaOf, inWorkHours, workDaysSince, slaModeNote: typeof slaModeNote === "function" ? slaModeNote : () => "", slaModeChanges: typeof slaModeChanges === "function" ? slaModeChanges : () => [] };')(Date);
    for (const [ts, v] of evs) W.applyEv(W.DB, { id: ts, ts, by: 'Admin', type: 'settings', d: { section: 'hours', value: v } }); return W; };
  const T = (created, x = {}) => ({ priority: 'Medium', status: 'Open', created, history: [{ ts: created, status: 'Open' }], msgs: [], ...x }), iso = (ms) => new Date(ms).toISOString().slice(0, 16), ON = '2027-01-01T08:00:00.000Z';
  const biz = world([]), day = world([[ON, { ...H, calendar_mode: 'every_day' }]]), all = world([[ON, { ...H, calendar_mode: '24_7' }]]);
  const wed = '2027-01-06T14:00:00.000Z';   // Wed 16:00 Cairo, the day before the holiday; then the weekend
  ok(iso(biz.slaOf(T(wed)).frDue) === '2027-01-10T10:00' && iso(day.slaOf(T(wed)).frDue) === '2027-01-07T10:00' && iso(all.slaOf(T(wed)).frDue) === '2027-01-06T18:00', 'SLA calendar: the day before a holiday – business hours wait until Sunday, every day counts the holiday, 24/7 counts the night');
  const thu = '2027-01-14T14:00:00.000Z';   // Thu 16:00, a weekend follows
  ok(iso(biz.slaOf(T(thu)).resDue) === '2027-01-18T14:00' && iso(day.slaOf(T(thu)).resDue) === '2027-01-16T14:00' && iso(all.slaOf(T(thu)).resDue) === '2027-01-15T06:00', 'SLA calendar: the weekend counts in every day and in 24/7');
  ok(day.slaOf(T(wed, { fr: '2027-01-07T11:00:00.000Z' })).frLate === true && biz.slaOf(T(wed, { fr: '2027-01-07T11:00:00.000Z' })).frLate === false, 'SLA calendar: answered during the holiday – its hours count');
  { const p = T(thu, { history: [{ ts: thu, status: 'Open' }, { ts: '2027-01-15T07:00:00.000Z', status: 'Pending' }, { ts: '2027-01-16T07:00:00.000Z', status: 'Open' }] }); ok(iso(day.slaOf(p).resDue) === '2027-01-17T14:00' && iso(all.slaOf(p).resDue) === '2027-01-16T06:00', 'SLA calendar: Pending still stops the clock, in its own calendar'); }
  ok(iso(day.slaOf(T('2026-12-31T14:00:00.000Z')).frDue) === iso(biz.slaOf(T('2026-12-31T14:00:00.000Z')).frDue) && iso(all.slaOf(T('2026-12-31T14:00:00.000Z')).resDue) === iso(biz.slaOf(T('2026-12-31T14:00:00.000Z')).resDue), 'SLA calendar: a ticket created before the change keeps its result (history is not rewritten)');
  { const back = world([[ON, { ...H, calendar_mode: 'every_day' }], ['2027-01-12T08:00:00.000Z', { ...H, calendar_mode: 'business_hours' }]]); ok(iso(back.slaOf(T(thu)).resDue) === iso(biz.slaOf(T(thu)).resDue) && iso(back.slaOf(T(wed)).frDue) === iso(day.slaOf(T(wed)).frDue), 'SLA calendar – REVERSIBILITY: the one setting back to business_hours brings the weekend and the holidays back for new tickets, no code change');
    const hb = world([[ON, { ...H, calendar_mode: 'every_day' }], ['2027-01-05T08:00:00.000Z', { ...H, calendar_mode: 'business_hours' }]]); ok(iso(hb.slaOf(T(wed)).frDue) === '2027-01-10T10:00', 'SLA calendar – REVERSIBILITY: the stored holiday stops the clock again'); }
  ok([day, all].every((W) => W.DB.settings.hours.holidays.length === 1 && W.DB.settings.hours.days.length === 5 && W.inWorkHours(W.DB.settings, D('2027-01-08T10:00:00Z')) === false && W.inWorkHours(W.DB.settings, D('2027-01-07T10:00:00Z')) === false && W.workDaysSince(thu) === biz.workDaysSince(thu)), 'SLA calendar: the office days and holidays stay stored; auto-assign and the clients’ reminders keep using them');
  { const n = day.slaModeNote(D('2026-12-25T00:00:00Z'), D('2027-01-31T00:00:00Z')), m = day.slaModeNote(D('2027-01-05T00:00:00Z'), D('2027-01-31T00:00:00Z')); ok(/2027-01-01T08:00/.test(n) && /every day/i.test(n) && /created before/i.test(n) && m === '' && biz.slaModeNote(0, D('2028-01-01T00:00:00Z')) === '', 'SLA calendar: a report that crosses the change says when it changed; one that does not says nothing');
    const same = world([[ON, { ...H, calendar_mode: 'every_day' }], ['2027-01-03T08:00:00.000Z', { ...H, calendar_mode: 'every_day', holidays: [] }]]); ok(same.slaModeChanges().length === 1 && biz.slaModeChanges().length === 0, 'SLA calendar: another change of the hours is not a change of the calendar'); }
  { const old = world([[ON, { ...H, calendar_mode: 'every_day' }], ['2027-01-04T08:00:00.000Z', { ...H, end: 18 }]]); ok(old.DB.settings.hours.calendar_mode === 'every_day' && old.DB.settings.hours.end === 18 && old.slaModeChanges().length === 1, 'SLA calendar: a save from an old open tab (it does not know the setting) never undoes it');
    const mix = day.slaModeNote(D('2027-01-05T00:00:00Z'), D('2027-01-31T00:00:00Z'), [T('2026-12-30T08:00:00.000Z')]), clean = day.slaModeNote(D('2027-01-05T00:00:00Z'), D('2027-01-31T00:00:00Z'), [T('2027-01-06T08:00:00.000Z')]); ok(/created before/.test(mix) && clean === '', 'SLA calendar: a later period with a ticket from before the change says so too');
    ok(day.slaOf(T(wed)).clock === 'every_day' && day.slaOf(T('2026-12-31T14:00:00.000Z')).clock === 'business_hours' && /'SLA clock'\]\]/.test(app) && /lastNote \? \[\[\], \[lastNote\]\]/.test(app), 'SLA calendar: the exports say which clock was used'); }
  const adm = app.slice(app.indexOf('\n    sla() {'), app.indexOf('\n    canned() {'));
  ok(/Holidays are currently not applied to SLA/.test(adm) && /hours\.calendar_mode/.test(adm) && /'Public holidays'/.test(adm) && /DB\.settings\.hours[^\n]*calendar_mode/.test(adm) && /confirm\(/.test(adm) && /ME\.role !== 'admin'/.test(adm) && /clone\(h\)/.test(adm) && /render\(true\)/.test(adm), 'SLA calendar (Admin): the holiday list stays, the banner names the setting, a change is confirmed, an old form does not undo it');
  ok((app.match(/slaModeNote\(/g) || []).length >= 3, 'SLA calendar: the Dashboard and the Reports show the note');
  { const sv = fs.readFileSync(path.join(root, 'supabase/functions/portal/index.ts'), 'utf8'); ok(/await slaModeHealth\(\)/.test(sv), 'SLA calendar: a line in the daily report'); }
}
ok((app.match(/isMgr\(\) \? el\('button', \{ class: 'btn(?: sm)?', type: 'button', onclick: \(\) => exportCsv\(/g) || []).length === 2 && !/^\s*el\('button'[^\n]{0,90}exportCsv\(/m.test(app), 'an agent has no Export button on the ticket list or in Admin › Data');
{
  const f = path.join(root, 'supabase/migrations/20261231300000_events_actor_guard.sql'), sql = fs.existsSync(f) ? fs.readFileSync(f, 'utf8').replace(/--.*$/gm, '') : '';
  ok(/before insert on public\.events/.test(sql) && /new\.by_uid := auth\.uid\(\)/.test(sql) && /security invoker/.test(sql) && /current_user <> 'authenticated' then return new/.test(sql) && /new\.actor := v_name/.test(sql) && !/raise exception|\b(delete|truncate|drop table)\b|update public/i.test(sql), 'migration: the database writes who saved an event; nothing is refused, no old event changed');
}
{ const f = path.join(root, 'supabase/migrations/20261231300000_events_actor_guard.sql'), sql = fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : ''; ok(/new\.type = 'update' and new\.d \? '_qAssign'/.test(sql), 'migration: the automatic assignment stays System in the history'); }
{
  const f = path.join(root, 'supabase/migrations/20261231310000_close_guard_sent_reminders.sql'), sql = fs.existsSync(f) ? fs.readFileSync(f, 'utf8').replace(/--.*$/gm, '') : '';
  ok(/join outbox o on o\.id = r\.d->>'outId' and o\.ticket = r\.t and o\.status = 'sent'/.test(sql) && /interval '4 days'/.test(sql) && /_pendingSince/.test(sql) && /role in \('admin', 'supervisor'\)/.test(sql) && !/\b(delete|truncate|drop table)\b/i.test(sql), 'migration: an automatic close needs two reminders the mail PC really sent; who may close is unchanged');
}
{
  const f = path.join(root, 'supabase/migrations/20261231290000_active_members_read.sql'), sql = fs.existsSync(f) ? fs.readFileSync(f, 'utf8').replace(/--.*$/gm, '') : '';
  ok((sql.match(/for select to authenticated using \(\(select public\.is_member\(\)\)\)/g) || []).length === 3 && !/using \(true\)|\b(delete|update|truncate|drop table)\b/i.test(sql), 'migration: presence and WhatsApp marks are readable by active members only, no data changed');
}
{ // approved: public holidays are not working days in the automatic close either
  const f = path.join(root, 'supabase/migrations/20261231320000_answered_due_holidays.sql'), sql = fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '', old = fs.readFileSync(path.join(root, 'supabase/migrations/20261231280100_failed_replies_do_not_close.sql'), 'utf8'), fn = (s) => { const i = s.indexOf('create or replace function public.answered_due'); return i < 0 ? '' : s.slice(i, s.indexOf('$$;', i)); };
  const n = fn(sql); ok(/hol as materialized/.test(n) && /not in \(select d from hol\)/.test(n) && /'holidays'/.test(n), 'migration: the days of Admin › SLA are skipped in the 3 working days before closing');
  const back = n.replace(/\n  hol as materialized \([\s\S]*?\n  \),/, '').replace(" and to_char(g.day, 'YYYY-MM-DD') not in (select d from hol)", ''); ok(n && back === fn(old), 'migration: nothing else in answered_due is changed');
  ok(/revoke all on function public\.answered_due\(timestamptz, int\) from public, anon, authenticated/.test(sql), 'migration: only the server may call it, as before');
}
{ // second review: automatic assignment – only somebody available gets a waiting ticket, everybody available gets one, each switch has its own start
  let L = null; try { L = load(app, ['BIZ_TZ', 'TZ_OFF', 'tzOff', 'bizParts', 'QA_DEFAULT', 'inWorkHours', 'queueAssignee', 'queueAutoAssign', 'pickAgent', 'PORTAL_FINAL', 'assignLater'], 'const inFolder = (f, t) => f.group === t.group;\n'); } catch { }
  const NOW = Date.parse('2026-12-28T08:00:00Z'), ago = (m) => new Date(NOW - m * 60000).toISOString(), ag = (name, o = {}) => ({ name, active: true, avail: true, online: true, groups: ['G'], ...o });
  const tk = (no, m, o = {}) => ({ no, source: 'email', status: 'Open', agent: '', group: 'G', tags: [], created: ago(m), timeline: [{ ts: ago(m), text: 'Ticket created' }], ...o });
  const go = (C, agents, ts, assign) => { const x = L && L.assignLater({ settings: { assignMore: C, hours: { days: [0, 1, 2, 3, 4], start: 9, end: 17 }, agents, folders: assign ? [{ id: 'q', name: 'Q', group: 'G', assign: { on: true, members: ['A'], fallback: 'M', ...assign } }] : [] }, tickets: new Map(ts.map((t) => [t.no, t])) }, NOW); return x ? x.t.no + '>' + x.qa.agent : ''; };
  const W = { waiting: true, sinceWaiting: ago(9000) }, back = tk('T1', 900, { unassignedFrom: { agent: 'M', at: ago(10) } });
  ok(go(W, [ag('A', { online: false }), ag('M', { online: false })], [back], {}) === '' && go(W, [ag('A'), ag('M', { online: false })], [back], {}) === 'T1>A', '24b review: a waiting ticket never goes back to somebody who is away');
  const late = tk('T0', 950, { agent: 'A', qAssign: { late: true, agent: 'A', at: ago(1) } }), busy = [...Array(4)].map((_, i) => tk('B' + i, 950, { agent: 'B' }));
  ok(go(W, [ag('A'), ag('B')], [late, ...busy, tk('T1', 900)]) === 'T1>B' && go(W, [ag('A')], [late, tk('T1', 900)]) === '', '24b review: while one person has the 3-minute pause the others get theirs');
  ok(go({ ...W, channels: true, sinceChannels: ago(1) }, [ag('A')], [tk('T1', 900)]) === 'T1>A' && go({ channels: true, sinceChannels: ago(9), waiting: true, sinceWaiting: ago(1) }, [ag('A')], [tk('T1', 5, { source: 'portal' })]) === 'T1>A', '24b review: each switch has its own start time');
  const v = grab(app, 'adminView'); ok(/save\('assignMore', \{ channels: /.test(v) && /cur = DB\.settings\.assignMore/.test(v) && !/save\('assignMore', M\)/.test(v), '24b review: a tick that was not saved changes nothing; saving again keeps the start time');
}
{ // second review: a reload by itself is not "working again"
  const run = async (real) => { const out = [], src = ['BIZ_TZ', 'TZ_OFF', 'tzOff', 'bizParts', 'bizAt', 'bizDay0', 'presHeld', 'presenceTick'].map((n) => grab(app, n)).join('\n'), T = Date.parse('2026-12-28T07:00:00Z');
    await new Function('out', 'T', "const RD = Date, ME = { id: 'a' }, DB = { settings: { presence: { on: true } } }, STORE = { connected: true }, SB = { rpc: async () => ({}) }, PRES = { lastInput: T, lastEmit: 0, real: " + real + " }, myPresence = () => ({ state: 'offline', manual: true, ts: '2026-12-27T15:00:00.000Z' }), drawPresence = () => {}, emit = async (a, b, d) => { out.push(d.state); };\n{ const Date = class extends RD { static now() { return T; } };\n" + src + '\nreturn presenceTick(); }')(out, T); return out.join(); };
  const a = await run(false), b = await run(true); ok(a === '' && b === 'online' && /PRES\.real = true/.test(app), '24b review: Offline by hand ends on a later day only when the person really touches the app (' + a + '|' + b + ')');
}
{ // second review: roles
  const C = (role) => new Function('roleOf', ['isMgr', 'MGR_VIEWS', 'canSeeView'].map((n) => grab(app, n)).join('\n') + '\nreturn canSeeView;')(() => role), K = ['d:dec:7|Approved:', 'd:rej:7|x:', 'd:pend:x:', 'd:nodec::'];
  ok(K.every((k) => !C('agent')(k) && C('senior')(k)) && C('agent')('d:open::') && C('agent')('d:icare::'), '24b review: an agent cannot open the decision lists by the new links either');
  const now = Date.parse(dashC('2026-12-23', '12:00')), D = dashWorld([dashT('1', { decision: 'Approved', decisionAt: dashC('2026-12-22') }), dashT('2')], now, 7, '', false), h = D.walk(D.root, (n) => /d%3A(dec|rej|pend|nodec)/.test(n.a.href || '')), st = D.walk(D.root, (n) => n.a.class === 'legend' && /Approved/.test(D.text(n)))[0];
  ok(!h.length && st && !D.walk(st, (n) => n.tag === 'a').length, '24b review: agents see these numbers without a link');
}
{ // second review: my own quick second choice is not a colleague's
  const src = grab(app, 'ticketList'), i = src.indexOf('function chipSel('), body = src.slice(i, src.indexOf('// whose turn it is', i)), out = [], t = { no: 'T1', priority: 'Medium', status: 'Open' }, el = (tag, a) => ({ a }), wait = [];
  const s = new Function('el', 'DB', 'emit', 'toast', 'draw', 'opt', 'stName', 'pendingDialog', 'closeTicketDialog', 'replyGate', body + '\nreturn chipSel;')(el, { tickets: new Map([['T1', t]]) }, (k, no, d) => { out.push(d.priority); return new Promise((r) => wait.push(() => { t.priority = d.priority; r(); })); }, () => out.push('say'), () => out.push('draw'), () => null, (x) => x)(t, 'priority', ['Medium', 'High', 'Urgent']);
  const p = s.a.onchange({ target: { value: 'High' } }); wait[0](); await p; const q = s.a.onchange({ target: { value: 'Urgent' } }); (wait[1] || (() => { }))(); await q; out.splice(0, out.length, ...out.filter((x) => x !== 'say' || true)); ok(out.includes('Urgent') && !out.includes('draw'), '24b review: a second choice in the same box is saved (' + out.join() + ')');
}
{ // second review: one calendar for the time and the verdict, honest daily counts, the monthly limit
  const F = fs.readFileSync(path.join(root, 'supabase/functions/portal/index.ts'), 'utf8'), m = grab(F, 'monthlyLimitJobs');
  ok(/bizBetween\(Date\.parse\(t\.created\), Date\.parse\(fr\.at\), s\.cal \|\| cal\)/.test(grab(app, 'workloadStats')) && (grab(app, 'reportsView').match(/calOf\(t\)\)/g) || []).length === 2 && /\n    cal,/.test(grab(app, 'slaOf')), '24b review: response times use the same working hours as the SLA verdict beside them');
  ok(/given out automatically/.test(F) && /startsWith\('aa_'\)/.test(F), '24b review: the daily email tells automatic assignments from tickets moved into a queue');
  ok(/slice\(0, Math\.max\(0, 1500 - done\)\)/.test(m) && /partial: month, queued: done \+ added/.test(m), '24b review: a night read that broke off goes on with the rest, never above 1,500 a month');
}
{ // last review before the release
  let L = null; try { L = load(app, ['BIZ_TZ', 'TZ_OFF', 'tzOff', 'bizParts', 'QA_DEFAULT', 'inWorkHours', 'queueAssignee', 'queueAutoAssign', 'pickAgent', 'PORTAL_FINAL', 'assignLater'], 'const inFolder = (f, t) => f.group === t.group;\n'); } catch { }
  const NOW = Date.parse('2026-12-28T08:00:00Z'), ago = (m) => new Date(NOW - m * 60000).toISOString(), ag = (name, o = {}) => ({ name, active: true, avail: true, online: true, groups: ['G'], ...o });
  const tk = (no, m, o = {}) => ({ no, source: 'email', status: 'Open', agent: '', group: 'G', tags: [], created: ago(m), timeline: [{ ts: ago(m), text: 'Ticket created' }], ...o });
  const go = (C, agents, ts, assign) => { const x = L && L.assignLater({ settings: { assignMore: C, hours: { days: [0, 1, 2, 3, 4], start: 9, end: 17 }, agents, folders: assign ? [{ id: 'q', name: 'Q', group: 'G', assign: { on: true, hours: true, ...assign } }] : [] }, tickets: new Map(ts.map((t) => [t.no, t])) }, NOW); return x ? x.t.no + '>' + x.qa.agent : ''; };
  const C = { channels: true, sinceChannels: ago(10), waiting: true, sinceWaiting: ago(4320) }, old = tk('T1', 2880, { source: 'portal' });
  ok(go(C, [ag('A')], [old]) === '' && go({ ...C, sinceChannels: ago(4320) }, [ag('A')], [old]) === 'T1>A' && go(C, [ag('A')], [tk('T1', 2880)]) === 'T1>A', '24b last review: the Portal switch turned on later leaves the older Portal tickets alone');
  const W = { waiting: true, sinceWaiting: ago(9000) }, late = tk('T0', 950, { agent: 'A', qAssign: { late: true, agent: 'A', at: ago(1) } }), M = ag('M', { groups: [] }), w = tk('T1', 900);
  ok(go(W, [ag('A'), M], [late, w]) === '' && go(W, [ag('A', { avail: false }), M], [late, w]) === 'T1>M' && go(W, [ag('A'), ag('B'), M], [late, w]) === 'T1>B', '24b last review: the 3-minute pause never sends a ticket outside its group');
  ok(go(W, [ag('A'), ag('B')], [late, w], { owner: 'A', members: ['A', 'B'] }) === '' && go(W, [ag('A', { online: false }), ag('B')], [late, w], { owner: 'A', members: ['A', 'B'] }) === 'T1>B' && go(W, [ag('A'), ag('B')], [late, w], { members: ['A', 'B'] }) === 'T1>B', '24b last review: nor past the default owner of the queue');
  const src = grab(app, 'ticketList'), i = src.indexOf('function chipSel('), body = src.slice(i, src.indexOf('// whose turn it is', i));
  for (const v of ['Closed', 'Pending', 'Resolved']) {
    const out = [], t = { no: 'T1', status: 'Open' }, s = new Function('el', 'DB', 'emit', 'toast', 'draw', 'opt', 'stName', 'pendingDialog', 'closeTicketDialog', 'replyGate', body + '\nreturn chipSel;')((g, a) => ({ a }), { tickets: new Map([['T1', t]]) }, async (k, no, d) => { out.push('save ' + d.status); }, () => out.push('say'), () => out.push('draw'), () => null, (x) => x, () => { }, () => { }, async () => null)(t, 'status', ['Open', 'On hold', v]);
    await s.a.onchange({ target: { value: v } }); t.status = v; await s.a.onchange({ target: { value: 'On hold' } });
    ok(out.join() === 'say,draw', '24b last review: a cancelled "' + v + '" does not hide a colleague\'s ' + v + ' (' + out.join() + ')');
  }
}
{ // my own Pending, saved in its dialog, is not a colleague's
  const src = grab(app, 'ticketList'), i = src.indexOf('function chipSel('), body = src.slice(i, src.indexOf('// whose turn it is', i)), out = [], t = { no: 'T1', status: 'Open' }; let opts = null;
  const s = new Function('el', 'DB', 'emit', 'toast', 'draw', 'opt', 'stName', 'pendingDialog', 'closeTicketDialog', 'replyGate', body + '\nreturn chipSel;')((g, a) => ({ a }), { tickets: new Map([['T1', t]]) }, async (k, no, d) => { out.push('save ' + d.status); }, () => out.push('say'), () => out.push('draw'), () => null, (x) => x, (x, p, o) => { opts = o; }, () => { }, async () => null)(t, 'status', ['Open', 'Pending', 'On hold']);
  await s.a.onchange({ target: { value: 'Pending' } }); t.status = 'Pending'; if (opts && opts.after) opts.after(); await s.a.onchange({ target: { value: 'On hold' } });
  ok(out[0] === 'save On hold' && !out.includes('draw'), '24b last review: after my own Pending the next choice in the box is saved (' + out.join() + ')');
  ok(/if \(opts\.after\) opts\.after\(\)/.test(grab(app, 'pendingDialog')) && /if \(opts\.after\) opts\.after\(\)/.test(grab(app, 'portalDecisionDialog')), '24b last review: both Pending windows say when it is saved');
}
{ // App speed never saved a reading: a variable of the function was written as app_speed_report.pc, which only works for its parameters
  const dir = path.join(root, 'supabase/migrations'), last = fs.readdirSync(dir).sort().map((f) => fs.readFileSync(path.join(dir, f), 'utf8')).filter((s) => /function public\.app_speed_report\(/.test(s)).pop(), code = last.replace(/--[^\n]*/g, ''), body = code.slice(code.indexOf('as $$'), code.indexOf('end $$'));
  ok(!/app_speed_report\./.test(body) && /app_speed\.pc = v_pc/.test(body) && /values \(auth\.uid\(\), v_pc,/.test(body), 'App speed: the report compares the PC with its own variable, so a reading is saved');
}
// ===== 26 Dec 2026 – one ticket, one conversation (CHR-003700: two strangers in one ticket). All names and numbers are invented =====
{
  const has = (n) => { try { grab(app, n); return true; } catch { return false; } };
  const names = ['PRESENCE_SINCE', 'PRES_STATES', 'CR_TAG', 'SMO_DOMAIN', 'isSmoAddr', 'mccStatusOnly', 'reopenKind', 'REOPEN_TEXT', 'lastAgentOut', 'isAutoSubject', 'normMid', 'threadKeys', 'setStatus', 'clearCR', 'agentGroupsOf', 'presenceOk', 'agentAway', 'applyOutState', 'finalOf', 'reopenFor', 'applyEv', 'familyOf', 'mergeReopens',
    'normDigits', 'TICKET_RE', 'DAY', 'normSubj', 'emailsIn', 'isReplySubj', 'splitQuoted', 'FREE_MAIL', 'domainOf', 'isFreeMail', 'isAutomatedMail', 'isAutoIn', 'CARD_W', 'CARD_SRC', 'CARD_PHONE_BEFORE', 'CARD_NOT_BEFORE', 'CARD_YES_BEFORE', 'cardIsDate', 'cardCandidates', 'cardIgnoreFor',
    'mailNorm', 'ourMail', 'WEAK_JOIN', 'newPerson', 'joinPeople', 'senderLevel', 'oldConv', 'offTicket', 'personWaits', 'bareSubj', 'SHARED_MAIL', 'otherCard', 'findThread', 'outlookCopyOf', 'plainKey', 'recipTokens', 'recipKey', 'recipText', 'ownMailbox', 'isOwnRecip', 'refusedOn', 'clientMails', 'replyAllOf', 'mergeStrangers', 'mergeOdd', 'importFile', 'PORTAL_FINAL', 'isPortal', 'hasMailAddr', 'outlookAside', 'othersWait', 'answersTicket', 'replyWay', 'teamStarted', 'lastReplyAt', 'needsReply', 'noReplySaid', 'unanswered', 'isDone'].filter((x, i, a) => has(x) && a.indexOf(x) === i);
  const world = () => {
    const W = new Function(`let NOW = '2026-12-26T09:00:00.000Z', SEQ = 100, K = 0, MAIL = null; const LOG = [], ACK = [], CARDS = { known: new Map(), notMember: new Set() };
      const nowIso = () => NOW, rand = () => String(++K).padStart(6, '0'), toast = () => {}, rel = () => '', isPSP = () => false, portalFollowMerge = () => {}, esc = (s) => String(s), console = { warn() { }, error() { } };
      const DB = { tickets: new Map(), reqs: new Map(), ignored: new Map(), processed: new Set(), mids: new Set(), avail: {}, presence: {}, team: [], midTicket: new Map(), convTicket: new Map(), outState: new Map(), maxSeq: 0, settings: { general: { mailbox: 'chronic@sarwa.life', defaultPriority: 'Normal', defaultType: 'x', defaultGroup: 'g' }, presence: { on: false }, agents: [], cardIgnore: {}, autoAck: {} } };
      const emit = async (type, t, d) => { const e = { id: 'n' + (++K), ts: NOW, by: 'System', type, t, d }; LOG.push(e); applyEv(DB, e); return e; };
      const FS = { file: async () => ({ arrayBuffer: async () => new ArrayBuffer(1) }) }, parseEml = () => ({ atts: [], html: '', ...MAIL }), parseMsg = parseEml, flatten = (m) => ({ atts: [], bodies: [m.body || ''] }), outlookInline = () => {}, classify = () => ({}), halfTicket = () => null, cloudAuto = () => {}, autoEOB = async () => {}, HOOK = { f: null }, loadEvents = async () => { if (HOOK.f) { HOOK.f(); HOOK.f = null; return 1; } return 0; }, catchUp = () => {}, loadContracts = async () => {}, loadKnown = async () => {},
        detectLang = () => 'EN', detectMember = () => '', senderGroupOf = () => '', applyRules = (b) => b, intakeOf = () => null, maybeAutoAck = async (no) => { ACK.push(no); }, nextNo = async () => { SEQ++; return { seq: SEQ, no: 'CHR-000' + SEQ }; };
      const buildMsgIn = async (no, key, m) => ({ key, mid: m.messageId || '', fromName: m.fromName || '', fromEmail: m.fromEmail, to: m.to || '', cc: m.cc || '', date: m.date, subject: m.subject, text: m.body || '', atts: [] });\n`
      + names.map((n) => grab(app, n)).join('\n') + '\nreturn { DB, LOG, ACK, onLoad: (f) => { HOOK.f = f; }, setMail: (m) => { MAIL = m; }, ' + names.join(', ') + ' };')();
    let k = 0; W.ev = (type, t, d, ts) => W.applyEv(W.DB, { id: 'e' + (++k), ts, by: 'x', type, t, d }); W.g = (no) => W.DB.tickets.get(no);
    // a ticket with its first email; W.we = our sent answer
    W.mk = (no, from, x = {}, m = {}) => { const ts = x.at || '2026-12-22T08:00:00.000Z'; W.ev('ticket.create', null, { no, subject: 'Chronic medication', status: 'Open', requester: { name: 'R', email: from }, createdAt: ts, fromKey: no, ...x }, ts); W.ev('msg.in', no, { key: no, initial: true, date: ts, fromEmail: from, to: 'chronic@sarwa.life', subject: 'Chronic medication', mid: '<in-' + no + '@x>', conv: 'C1', ...m }, ts); return W.g(no); };
    W.we = (no, to, x = {}) => { const id = 'o' + (++k), ts = '2026-12-23T08:00:00.000Z'; W.ev('msg.out', no, { outId: id, to, subject: 'RE: Chronic medication', html: 'answer', ...x }, ts); W.ev('out.status', no, { outId: id, status: 'sent', sentAt: ts, mid: '<out-' + no + '@sarwa>' }, ts); };
    // one email through the real import; returns the ticket it is on
    W.mail = async (m, opts = {}) => { const key = 'inbox/' + (++k) + '.msg', n = W.LOG.length; W.setMail({ subject: 'RE: Chronic medication', date: '2026-12-25T08:00:00.000Z', messageId: '<m' + k + '@x>', to: 'chronic@sarwa.life', body: 'Hello', fromName: 'S', ...m }); await W.importFile(key, { receivedAt: '', dir: 'in', meta: {}, ...opts }); const L = W.LOG.slice(n), e = L.find((x) => x.type === 'msg.in' || x.type === 'msg.out'); return { no: e ? e.t : '', d: e ? e.d : {}, made: L.some((x) => x.type === 'ticket.create'), notes: L.filter((x) => x.type === 'note').map((x) => x.t), noteText: L.filter((x) => x.type === 'note').map((x) => x.d.html).join(' '), ign: (L.find((x) => x.type === 'email.ignored') || {}).d }; };
    return W;
  };
  const J = async (name, f) => { let r; try { r = await f(); } catch (e) { r = e.message; } ok(r === true, 'joining: ' + name + (r === true ? '' : ' [' + r + ']')); };
  const A = 'client.a@gmail.com', B = 'client.b@gmail.com', H = 'hr@client.example', conv = { meta: { conv: 'C1' } }, no = 'CHR-000050';
  const isNew = (r) => r.made && r.no !== no || JSON.stringify([r.no, r.made]), on = (r) => !r.made && r.no === no || JSON.stringify([r.no, r.made]);

  // the incident
  await J('CHR-003700: another person, same subject, same Outlook conversation, no reply headers: its own ticket', async () => { const w = world(); w.mk(no, A); return isNew(await w.mail({ fromEmail: B }, conv)); });
  await J('CHR-003700: the same when the first email is not even a reply', async () => { const w = world(); w.mk(no, A); return isNew(await w.mail({ fromEmail: B, subject: 'Chronic medication' }, conv)); });
  await J('both tickets get a note that names the other one, and nothing is sent to the client', async () => { const w = world(); w.mk(no, A); const r = await w.mail({ fromEmail: B }, conv); return r.notes.includes(no) && r.notes.includes(r.no) && !w.ACK.length || JSON.stringify(r.notes); });
  await J('the note does not say it is the same sender when it is not', async () => { const w = world(); w.mk(no, A); const r = await w.mail({ fromEmail: B }, conv); return !!r.noteText && !/same sender|and sender/.test(r.noteText) || r.noteText.slice(0, 90); });
  await J('two people with the same subject and no conversation: two tickets', async () => { const w = world(); w.mk(no, A); return isNew(await w.mail({ fromEmail: B })); });
  await J('the second person writes again: the mail joins the second ticket, the first person\'s mail the first', async () => { const w = world(); w.mk(no, A); const r = await w.mail({ fromEmail: B }, conv), b = await w.mail({ fromEmail: B, date: '2026-12-25T09:00:00.000Z' }, conv), a = await w.mail({ fromEmail: A, date: '2026-12-25T10:00:00.000Z' }, conv); return !b.made && b.no === r.no && on(a) === true || [r.no, b.no, a.no].join(); });
  // numbers
  await J('a stranger who writes our ticket number in the subject: a new ticket with a note', async () => { const w = world(); w.mk(no, A); const r = await w.mail({ fromEmail: B, subject: 'RE: request [CHR-000050]' }); return isNew(r) === true && r.notes.includes(no) || JSON.stringify(r.notes); });
  await J('a stranger who quotes "Our reference": a new ticket', async () => { const w = world(); w.mk(no, A); return isNew(await w.mail({ fromEmail: B, body: 'Hi\n> Our reference: CHR-000050' })); });
  await J('a stranger with a ticket number in the text: a new ticket', async () => { const w = world(); w.mk(no, A); return isNew(await w.mail({ fromEmail: B, body: 'About CHR-000050 please' })); });
  await J('a display name or an address inside the name proves nothing', async () => { const w = world(); w.mk(no, A); return isNew(await w.mail({ fromEmail: B, fromName: A, subject: 'RE: x CHR-000050' })); });
  await J('the client writes the ticket number: joins', async () => { const w = world(); w.mk(no, A); return on(await w.mail({ fromEmail: A, subject: 'Question CHR-000050' })); });
  await J('the client quotes our reference line: joins', async () => { const w = world(); w.mk(no, A); return on(await w.mail({ fromEmail: A, subject: 'Something else', body: 'Hi\n> رقم الطلب لدينا: CHR-000050' })); });
  await J('a longer number (CHR-0000501) is not ticket CHR-000050', async () => { const w = world(); w.mk(no, A); return isNew(await w.mail({ fromEmail: A, subject: 'Order CHR-0000501' })); });
  // reply headers
  await J('the client answers our email (headers): joins, whatever the subject', async () => { const w = world(); w.mk(no, A); w.we(no, A); const r = await w.mail({ fromEmail: A, subject: 'thanks', inReplyTo: '<out-CHR-000050@sarwa>' }); return on(r) === true && !r.d.senderNew || JSON.stringify(r.d.join); });
  await J('headers win over a number of another ticket quoted in the text', async () => { const w = world(); w.mk(no, A); w.we(no, A); w.mk('CHR-000060', A, { subject: 'Other' }, { conv: 'C9' }); return on(await w.mail({ fromEmail: A, inReplyTo: '<out-CHR-000050@sarwa>', body: 'ok\n> Our reference: CHR-000060' })); });
  await J('a person who was never on the ticket answers with real headers (forwarded to them): joins, marked as a new person', async () => { const w = world(); w.mk(no, A); w.we(no, A); const r = await w.mail({ fromEmail: B, refs: '<out-CHR-000050@sarwa>' }); return on(r) === true && r.d.senderNew === true || JSON.stringify([r.no, r.d.senderNew]); });
  await J('a person in copy (Cc) of the ticket: joins without a mark', async () => { const w = world(); w.mk(no, A, {}, { cc: 'Boss <Boss@other.example>' }); const r = await w.mail({ fromEmail: 'boss@other.example', subject: 'RE: x CHR-000050' }); return on(r) === true && !r.d.senderNew || JSON.stringify(r.d); });
  await J('a person we wrote to from the ticket: joins without a mark', async () => { const w = world(); w.mk(no, A); w.we(no, A, { cc: B }); const r = await w.mail({ fromEmail: B, inReplyTo: '<out-CHR-000050@sarwa>' }); return on(r) === true && !r.d.senderNew || JSON.stringify(r.d); });
  await J('somebody we wrote to only in an email that failed is not on the ticket', async () => { const w = world(); w.mk(no, A); w.ev('msg.out', no, { outId: 'z', to: B, html: 'x' }, '2026-12-23T08:00:00.000Z'); w.ev('out.status', no, { outId: 'z', status: 'error', error: 'x' }, '2026-12-23T08:01:00.000Z'); return isNew(await w.mail({ fromEmail: B, subject: 'RE: x CHR-000050' })); });
  await J('capital letters, spaces and +tags are the same address', async () => { const w = world(); w.mk(no, A); return on(await w.mail({ fromEmail: ' Client.A+chronic@GMAIL.com ' }, conv)); });
  await J('a colleague of the client (same company) with our number: joins; on the subject alone: a new ticket', async () => { const w = world(); w.mk(no, H); const a = await w.mail({ fromEmail: 'b@client.example', subject: 'RE: x CHR-000050' }), b = await w.mail({ fromEmail: 'c@client.example' }, conv); return on(a) === true && !a.d.senderNew && isNew(b) === true || JSON.stringify([a.no, b.no]); });
  await J('two gmail addresses are not "the same company"', async () => { const w = world(); w.mk(no, A); return isNew(await w.mail({ fromEmail: B, subject: 'RE: x CHR-000050' })); });
  await J('a Sarwa colleague with our number or headers: joins without a mark; by the conversation alone: a new ticket', async () => { const w = world(); w.mk(no, A); w.we(no, A); const a = await w.mail({ fromEmail: 'x@sarwa.life', subject: 'RE: x CHR-000050' }), b = await w.mail({ fromEmail: 'x@sarwa.life', inReplyTo: '<out-CHR-000050@sarwa>' }), w2 = world(); w2.mk(no, A); const c = await w2.mail({ fromEmail: 'x@sarwa.life' }, conv); return on(a) === true && on(b) === true && !b.d.senderNew && isNew(c) === true || JSON.stringify([a.no, b.no, c.no]); });
  await J('a person who came in only through the old conversation rule is not a person of the ticket', async () => { const w = world(); w.mk(no, A); w.ev('msg.in', no, { key: 'old', date: '2026-12-22T09:00:00.000Z', fromEmail: B, subject: 'RE: Chronic medication', threadBy: 'Outlook conversation', mid: '<b1@x>' }, '2026-12-22T09:00:00.000Z'); return isNew(await w.mail({ fromEmail: B }, conv)); });
  await J('the people of a merged ticket count on the ticket it went into', async () => { const w = world(); w.mk(no, A); w.mk('CHR-000051', B, { subject: 'Other' }, { conv: 'C2' }); w.ev('merge', 'CHR-000051', { into: no }, '2026-12-24T08:00:00.000Z'); const r = await w.mail({ fromEmail: B, subject: 'RE: Other', inReplyTo: '<in-CHR-000051@x>' }); return on(r) === true && !r.d.senderNew || JSON.stringify([r.no, r.d.senderNew]); });
  // the same sender, another member
  const T1 = { member: '51000001' };
  await J('the same broker, same subject, another card number: a new ticket with a note', async () => { const w = world(); w.mk(no, H, T1); const r = await w.mail({ fromEmail: H, body: 'Please approve card no. 52000002' }, conv); return isNew(r) === true && r.notes.includes(no) || JSON.stringify([r.no, r.notes]); });
  await J('the same broker, same subject, the same card or no card: joins', async () => { const w = world(); w.mk(no, H, T1); const a = await w.mail({ fromEmail: H, body: 'card no. 51000001' }, conv), b = await w.mail({ fromEmail: H, body: 'any news?' }, conv); return on(a) === true && on(b) || JSON.stringify([a.no, b.no]); });
  await J('two open tickets with one subject: the mail goes to the one with its card', async () => { const w = world(); w.mk(no, H, T1, { conv: '' }); w.mk('CHR-000052', H, { member: '52000002', at: '2026-12-23T08:00:00.000Z' }, { conv: '' }); return on(await w.mail({ fromEmail: H, body: 'card no. 51000001' })); });
  // closed tickets – the rule in words: headers, our reference or the number open the old ticket again; subject and conversation never do
  await J('closed ticket: the client answers our email: the same ticket, open again', async () => { const w = world(); w.mk(no, A); w.we(no, A); w.ev('update', no, { status: 'Closed' }, '2026-12-24T08:00:00.000Z'); const r = await w.mail({ fromEmail: A, inReplyTo: '<out-CHR-000050@sarwa>' }); return on(r) === true && w.g(no).status === 'Open' || JSON.stringify([r.no, w.g(no).status]); });
  await J('closed ticket: only the conversation or the subject is the same: a new ticket with a note, the old one stays closed', async () => { const w = world(); w.mk(no, A); w.ev('update', no, { status: 'Closed' }, '2026-12-24T08:00:00.000Z'); const r = await w.mail({ fromEmail: A }, conv); return isNew(r) === true && r.notes.includes(no) && w.g(no).status === 'Closed' || JSON.stringify([r.no, w.g(no).status]); });
  // other ways in
  await J('our own Outlook reply to the client joins; one in the same conversation to somebody else does not, and says so', async () => { const w = world(); w.mk(no, A); const o = { dir: 'out', meta: { conv: 'C1' } }, a = await w.mail({ fromEmail: 'chronic@sarwa.life', to: A }, o), b = await w.mail({ fromEmail: 'chronic@sarwa.life', to: B }, o); return a.no === no && !b.no && b.ign && !b.ign.silent && b.ign.why.includes(no) || JSON.stringify([a.no, b.no, b.ign]); });
  await J('our Outlook reply with real headers joins, also to a new person', async () => { const w = world(); w.mk(no, A); return (await w.mail({ fromEmail: 'chronic@sarwa.life', to: B, inReplyTo: '<in-CHR-000050@x>' }, { dir: 'out' })).no === no; });
  await J('history import: a stranger in the same conversation is kept apart, without notes', async () => { const w = world(); w.mk(no, A); const r = await w.mail({ fromEmail: B }, { historical: true, meta: { conv: 'C1', folder: 'Done' } }); return isNew(r) === true && !r.notes.length || JSON.stringify([r.no, r.notes]); });
  await J('a delivery failure of our reply still comes to the ticket, and is no new person', async () => { const w = world(); w.mk(no, A); w.we(no, A); const r = await w.mail({ fromEmail: 'postmaster@mx.example', subject: 'Undeliverable: RE: x', inReplyTo: '<out-CHR-000050@sarwa>' }); return on(r) === true && !r.d.senderNew || JSON.stringify([r.no, r.d]); });
  await J('every decision is written down: how, how well we know the sender, and the ticket it was kept apart from', async () => { const w = world(); w.mk(no, A); w.we(no, A); const a = await w.mail({ fromEmail: A, inReplyTo: '<out-CHR-000050@sarwa>' }), b = await w.mail({ fromEmail: B }, conv); return a.d.join && a.d.join.how === 'reply chain' && a.d.join.sender === 'known' && a.d.join.id === 'out-chr-000050@sarwa' && b.d.join && b.d.join.how === 'new' && b.d.join.near === no && !!b.d.join.why || JSON.stringify([a.d.join, b.d.join]); });

  // replies
  const np = async (w) => { w.mk(no, A, {}, { cc: 'boss@other.example' }); w.we(no, A); return w.mail({ fromEmail: B, fromName: 'client.a', cc: 'friend@else.example', inReplyTo: '<out-CHR-000050@sarwa>' }); };
  const all = (R) => [...R.toList, ...R.ccList].map((x) => x.email).sort().join();
  await J('reply: a new person and the people they copied are not written to, and the reply answers the client\'s email', async () => { const w = world(); await np(w); const R = w.replyAllOf(w.g(no)); return all(R) === 'boss@other.example,' + A && w.clientMails(w.g(no)).pop().mid === '<in-CHR-000050@x>' || all(R); });
  await J('reply: after an agent confirms the person, they are in the reply; "not this request" keeps them out', async () => { const w = world(); await np(w); w.ev('sender.check', no, { email: B, ok: true }, '2026-12-26T10:00:00.000Z'); const y = all(w.replyAllOf(w.g(no))), next = await w.mail({ fromEmail: B, date: '2026-12-26T11:00:00.000Z', inReplyTo: '<out-CHR-000050@sarwa>' }); const v = world(); await np(v); v.ev('sender.check', no, { email: B, ok: false }, '2026-12-26T10:00:00.000Z'); return y.includes(B) && !next.d.senderNew && !all(v.replyAllOf(v.g(no))).includes(B) || y; });
  await J('merge: different people and cards ask first; the same person or the same card does not', async () => { const w = world(); w.mk(no, A, { member: '51000001' }); w.mk('CHR-000051', B, { member: '52000002' }); w.mk('CHR-000052', B, { member: '51000001' }); w.mk('CHR-000053', A); w.mk('CHR-000054', A, { member: '52000002' }); const f = (x) => w.mergeStrangers(w.g(no), w.g(x)); return !!f('CHR-000051') && !f('CHR-000052') && !f('CHR-000053') && !!f('CHR-000054') || JSON.stringify(['1', '2', '3', '4'].map((x) => f('CHR-00005' + x))); });
  ok(/mergeOdd\(/.test(grab(app, 'mergeDialog')) && /confirm\(/.test(grab(app, 'mergeDialog')), 'joining: the merge window asks before it puts two people in one ticket');
  ok(/if \(!force && recipFor && writing\(\)\)/.test(app), 'joining: a new email that arrives while an agent writes does not change To / Cc by itself');

  // ---- found by the independent review of 26 Dec ----
  const T2 = { member: '51000001' }, stranger = (r) => isNew(r) === true && r.notes.includes(no) || JSON.stringify([r.no, r.made, r.notes, r.ign && r.ign.why]);
  await J('a person who writes "Delivery status of my medicine" is no machine: a stranger gets an own ticket', async () => { const w = world(); w.mk(no, A, { subject: 'Delivery status of my medicine' }); return stranger(await w.mail({ fromEmail: B, subject: 'Delivery status of my medicine' }, conv)); });
  await J('a no-reply address of somebody else is not let in by the conversation, and not hidden in a closed ticket', async () => { const w = world(); w.mk(no, A); w.ev('update', no, { status: 'Closed' }, '2026-12-24T08:00:00.000Z'); const r = await w.mail({ fromEmail: 'noreply@hospital-b.example', subject: 'Chronic medication', body: 'card no. 52000002', cc: 'friend@else.example' }, conv); return r.no !== no && !!r.ign || JSON.stringify([r.no, r.ign]); });
  await J('the people copied on an automatic mail are not added to our replies', async () => { const w = world(); w.mk(no, A); w.we(no, A); await w.mail({ fromEmail: 'noreply@hospital-b.example', cc: 'friend@else.example', inReplyTo: '<out-CHR-000050@sarwa>' }); const R = w.replyAllOf(w.g(no)); return ![...R.toList, ...R.ccList].some((x) => x.email === 'friend@else.example'); });
  await J('two people in one conversation: an out-of-office goes to its own person\'s ticket, a delivery failure to the ticket it names', async () => { const w = world(); w.mk(no, A); const r = await w.mail({ fromEmail: B }, conv); const a = await w.mail({ fromEmail: A, subject: 'Automatic reply: Chronic medication' }, conv), f = await w.mail({ fromEmail: 'postmaster@mx.example', subject: 'Undeliverable: RE: Chronic medication', body: 'could not reach ' + A }, conv); return a.no === no && f.no === no && r.no !== no || JSON.stringify([a.no, f.no, r.no]); });
  await J('two people in one conversation: the first one\'s reply finds the first ticket, also when it is old or its subject is short', async () => { const w = world(); w.mk(no, A, { at: '2026-11-05T08:00:00.000Z', subject: 'دواء' }); w.we(no, A); w.mk('CHR-000060', B, { subject: 'دواء' }); return on(await w.mail({ fromEmail: A, subject: 'RE: دواء' }, conv)); });
  await J('the note goes to the ticket of the sender, not to the stranger\'s', async () => { const w = world(); w.mk(no, A); w.ev('update', no, { status: 'Closed' }, '2026-12-24T08:00:00.000Z'); w.mk('CHR-000060', B); return stranger(await w.mail({ fromEmail: A }, conv)); });
  const O = { dir: 'out', meta: { conv: 'C1' } }, own = 'chronic@sarwa.life';
  await J('our Outlook answer goes to the ticket of the person it was sent to, not to a colleague\'s or to one that shares only the Cc', async () => { const w = world(); w.mk('CHR-000060', 'emp2@bigco.example', { subject: 'Other name' }); w.mk(no, 'emp1@bigco.example'); const a = await w.mail({ fromEmail: own, to: 'emp2@bigco.example' }, O); const v = world(); v.mk(no, A, {}, { cc: 'broker@brk.example' }); const b = await v.mail({ fromEmail: own, to: B, cc: 'broker@brk.example' }, O); return a.no === 'CHR-000060' && !b.no && !b.ign.silent || JSON.stringify([a.no, b.no, b.ign]); });
  await J('our Outlook answer to the client is kept on a closed ticket and when it names another card', async () => { const w = world(); w.mk(no, A, T2); const a = await w.mail({ fromEmail: own, to: A, body: 'Correct card no. 52000002 is now used' }, O); w.ev('update', no, { status: 'Closed' }, '2026-12-25T09:00:00.000Z'); const b = await w.mail({ fromEmail: own, to: A }, O); return a.no === no && b.no === no || JSON.stringify([a.ign, b.ign]); });
  await J('a forwarded request that names another card only in the forwarded part: an own ticket; an older card in a normal reply: joins', async () => { const w = world(), v = world(); w.mk(no, H, T2); v.mk(no, H, T2); const q = 'Please approve\nFrom: emp2@client.example\nMy card no. 52000002, please renew', a = await w.mail({ fromEmail: H, body: q }, conv), b = await v.mail({ fromEmail: H, subject: 'FW: Chronic medication', body: q }, conv); return on(a) === true && stranger(b) || JSON.stringify([a.no, b.no]); });
  await J('two addresses of a public mail provider are never one company; a look-alike domain is not SMO', async () => { const out = []; for (const d of ['yandex.com', 'mail.com', 'gmx.com', 'zoho.com', 'link.net', 'tedata.net.eg']) { const w = world(); w.mk(no, 'one@' + d); const r = await w.mail({ fromEmail: 'two@' + d, subject: 'RE: x CHR-000050' }); if (r.no === no) out.push(d); } const w = world(); w.mk(no, A); if ((await w.mail({ fromEmail: 'x@healpath.care.example', subject: 'RE: x CHR-000050' })).no === no) out.push('look-alike'); return !out.length || out.join(); });
  await J('a reply is seen with [EXTERNAL], an invisible direction mark, or اعادة توجيه in front', async () => { const out = []; for (const s of ['[EXTERNAL] RE: Chronic medication', '\u200fRE: Chronic medication', 'اعادة توجيه: Chronic medication', 'توجيه: Chronic medication']) { const w = world(); w.mk(no, A); if ((await w.mail({ fromEmail: A, subject: s }, conv)).no !== no) out.push(s); } return !out.length || out.join(' | '); });
  await J('a ticket mixed by the old rule: the stranger is not answered, the banner asks, and an agent can confirm them', async () => { const w = world(); w.mk(no, A); w.ev('msg.in', no, { key: 'old', date: '2026-12-24T09:00:00.000Z', fromEmail: B, cc: 'wife@else.example', subject: 'RE: Chronic medication', threadBy: 'Outlook conversation', mid: '<b1@x>' }, '2026-12-24T09:00:00.000Z'); w.ev('msg.out', no, { outlook: true, date: '2026-12-24T10:00:00.000Z', to: B, threadBy: 'Outlook conversation', subject: 'RE: Chronic medication' }, '2026-12-24T10:00:00.000Z'); const x = all(w.replyAllOf(w.g(no))), b = w.g(no).msgs.some((m) => w.offTicket(w.g(no), m)); w.ev('sender.check', no, { email: B, ok: true }, '2026-12-26T10:00:00.000Z'); return x === A && b && all(w.replyAllOf(w.g(no))).includes(B) || x; });
  await J('a confirmed person is in the reply also when somebody else wrote last', async () => { const w = world(); await np(w); await w.mail({ fromEmail: A, date: '2026-12-25T11:00:00.000Z', inReplyTo: '<out-CHR-000050@sarwa>' }); w.ev('sender.check', no, { email: B, ok: true }, '2026-12-26T10:00:00.000Z'); const s = all(w.replyAllOf(w.g(no))); return s.includes(B) && s.includes(A) || s; });
  await J('an answer to the client does not count as an answer to the new person: the ticket still waits, until they are answered, refused or explained', async () => { const mk = async () => { const w = world(); await np(w); w.ev('msg.out', no, { outId: 'q1', to: A, html: 'x', subject: 'RE: y' }, '2026-12-26T10:00:00.000Z'); w.ev('out.status', no, { outId: 'q1', status: 'sent', sentAt: '2026-12-26T10:00:00.000Z' }, '2026-12-26T10:00:00.000Z'); return w; }; const st = (w) => w.needsReply(w.g(no)) + '/' + !!w.unanswered(w.g(no)); const a = await mk(), r1 = st(a); a.ev('msg.out', no, { outId: 'q2', to: A, cc: 'X <' + B + '>', html: 'x', subject: 'RE: y' }, '2026-12-26T11:00:00.000Z'); a.ev('out.status', no, { outId: 'q2', status: 'sent', sentAt: '2026-12-26T11:00:00.000Z' }, '2026-12-26T11:00:00.000Z'); const b = await mk(); b.ev('sender.check', no, { email: B, ok: false }, '2026-12-26T11:00:00.000Z'); const c = await mk(); c.ev('update', no, { _noReplyWhy: 'x', _noReplyAt: '2026-12-26T11:00:00.000Z' }, '2026-12-26T11:00:00.000Z'); const s = [r1, st(a), st(b), st(c)].join(' '); return s === 'true/true false/false false/false false/false' || s; });
  await J('merge: strangers are found also when the ticket they go into has no person or card', async () => { const w = world(); w.mk(no, '', {}, { fromEmail: '' }); w.mk('CHR-000051', A, { member: '51000001' }); w.mk('CHR-000052', B, { member: '52000002' }); return w.mergeOdd([w.g('CHR-000051'), w.g('CHR-000052')], w.g(no)).length === 1 && w.mergeOdd([w.g('CHR-000051')], w.g(no)).length === 0; });
  ok(/const writing = \(\) => mode === 'forward' \|\|/.test(app) && /querySelector\('img'\)/.test((app.match(/const writing = [^\n]*/) || [''])[0]), 'joining: an open forward and a pasted picture count as writing: To / Cc stay');
  ok(/newPerson\(m\)|offTicket\(/.test(grab(app, 'participantsOf')) && /sort\(/.test(grab(app, 'newPersonBanners')) && /senderNew/.test((app.match(/const sigOf = [^\n]*/) || [''])[0].split('familyOf')[1] || ''), 'joining: the side panel leaves a new person out, the newest email decides the banner, and a merged ticket redraws');

  // ---- found by the second review of 26 Dec ----
  const tc = (w) => { const R = w.replyAllOf(w.g(no)); return 'to ' + R.toList.map((x) => x.email).join() + ' cc ' + R.ccList.map((x) => x.email).join(); }, sentTo = (w, id, at, d) => { w.ev('msg.out', no, { outId: id, html: 'x', subject: 'RE: y', ...d }, at); w.ev('out.status', no, { outId: id, status: 'sent', sentAt: at }, at); };
  await J('"Undelivered medicine" and "Delivery failure of my medicine" are written by people; the texts of mail servers stay automatic', async () => { const out = []; for (const s of ['Undelivered medicine', 'Delivery failure of my medicine', 'Undelivered medicine ' + no]) { const w = world(); w.mk(no, A); const r = await w.mail({ fromEmail: B, subject: s }, conv); if (r.no === no) out.push(s); } for (const s of ['Undeliverable: x', 'Undelivered Mail Returned to Sender', 'Undelivered  message', 'Delivery Status Notification (Failure)', 'Delivery has failed to these recipients']) { const w = world(); w.mk(no, A); const r = await w.mail({ fromEmail: 'x@mx.example', subject: s }, conv); if (r.no !== no) out.push('server: ' + s); } return !out.length || out.join(' | '); });
  await J('a new request "Delivery status of …" of a known client is not hidden in an answered ticket; its reply opens the ticket again', async () => { const mk = () => { const w = world(); w.mk(no, A, { subject: 'Delivery status of my medicine' }); w.ev('update', no, { status: 'Resolved' }, '2026-12-24T08:00:00.000Z'); return w; }; const w = mk(), v = mk(), a = await w.mail({ fromEmail: A, subject: 'Delivery status of my medicine' }, conv); await v.mail({ fromEmail: A, subject: 'RE: Delivery status of my medicine' }, conv); return stranger(a) === true && v.g(no).status !== 'Resolved' || JSON.stringify([a.no, v.g(no).status]); });
  await J('a forward with nothing typed above it: a number in the forwarded part is a quoted number and opens no closed ticket', async () => { const w = world(); w.mk(no, H, T2); w.ev('update', no, { status: 'Closed' }, '2026-12-24T08:00:00.000Z'); const r = await w.mail({ fromEmail: H, subject: 'FW: renewal for a new employee', body: 'From: emp@client.example\nSent: Monday\nSubject: RE: old case ' + no + '\n\nMy card no. 52000002, please renew' }); return r.no !== no && w.g(no).status === 'Closed' || JSON.stringify([r.no, w.g(no).status]); });
  await J('"Not this request" keeps the person out also after we wrote to them and they wrote again; "Belongs here" undoes it', async () => { const w = world(); await np(w); sentTo(w, 'q1', '2026-12-26T09:00:00.000Z', { to: A, cc: B }); w.ev('sender.check', no, { email: B, ok: false }, '2026-12-26T10:00:00.000Z'); const x = tc(w); await w.mail({ fromEmail: B, date: '2026-12-26T11:00:00.000Z', inReplyTo: '<out-CHR-000050@sarwa>' }); const y = tc(w); w.ev('sender.check', no, { email: B, ok: true }, '2026-12-26T12:00:00.000Z'); const z = tc(w); return !x.includes(B) && !y.includes(B) && y.startsWith('to ' + A) && z.includes(B) || [x, y, z].join(' | '); });
  await J('"Belongs here" adds the person and never takes the client out of the reply', async () => { const w = world(); await np(w); w.ev('sender.check', no, { email: B, ok: true }, '2026-12-26T10:00:00.000Z'); const s = tc(w); return s.includes(B) && s.includes(A) || s; });
  const oldMix = () => { const w = world(); w.mk(no, A); w.ev('msg.in', no, { key: 'old', date: '2026-12-24T09:00:00.000Z', fromEmail: B, subject: 'RE: Chronic medication', threadBy: 'Outlook conversation', mid: '<b1@x>' }, '2026-12-24T09:00:00.000Z'); return w; };
  await J('a ticket mixed by the old rule still waits for the stranger after the client was answered, until they are answered or refused', async () => { const st = (w) => w.needsReply(w.g(no)) + '/' + !!w.unanswered(w.g(no)); const w = oldMix(); sentTo(w, 'q1', '2026-12-26T09:00:00.000Z', { to: A }); const a = st(w); w.ev('sender.check', no, { email: B, ok: false }, '2026-12-26T10:00:00.000Z'); const b = st(w), v = oldMix(); sentTo(v, 'q1', '2026-12-26T09:00:00.000Z', { to: A }); v.ev('sender.check', no, { email: B, ok: true }, '2026-12-26T10:00:00.000Z'); const c = st(v); sentTo(v, 'q2', '2026-12-26T11:00:00.000Z', { to: B }); const s = [a, b, c, st(v)].join(' '); return s === 'true/true false/false true/true false/false' || s; });
  await J('the reason "no reply needed" for a new person is kept after a merge', async () => { const w = world(); await np(w); w.mk('CHR-000060', A); sentTo(w, 'q1', '2026-12-26T09:00:00.000Z', { to: A }); w.ev('update', no, { _noReplyWhy: 'x', _noReplyAt: '2026-12-26T11:00:00.000Z' }, '2026-12-26T11:00:00.000Z'); w.ev('merge', no, { into: 'CHR-000060' }, '2026-12-26T12:00:00.000Z'); const u = w.unanswered(w.g('CHR-000060')); return !u || u.fromEmail !== B || u.fromEmail; });
  await J('an email about a delivery that the old rule marked automatic: the stranger is not answered', async () => { const w = world(); w.mk(no, A, { subject: 'Delivery status of my medicine' }); w.ev('msg.in', no, { key: 'old', automated: true, date: '2026-12-24T09:00:00.000Z', fromEmail: B, subject: 'Delivery status of my medicine', threadBy: 'Outlook conversation' }, '2026-12-24T09:00:00.000Z'); const s = tc(w); return !s.includes(B) && w.offTicket(w.g(no), w.g(no).msgs.find((m) => m.fromEmail === B)) || s; });
  await J('an old Outlook email to a stranger adds nobody to our reply; one to the client keeps its Cc', async () => { const f = (to, cc) => { const w = world(); w.mk(no, A); w.ev('msg.out', no, { outlook: true, date: '2026-12-24T10:00:00.000Z', to, cc, threadBy: 'Outlook conversation', subject: 'RE: x' }, '2026-12-24T10:00:00.000Z'); return tc(w); }; const x = f(B, 'wife.b@else.example'), y = f(A, 'boss@else.example'); return !x.includes('wife.b') && y.includes('boss@else') || x + ' | ' + y; });

  // server
  const portalSrc = fs.readFileSync(path.join(root, 'supabase/functions/portal/index.ts'), 'utf8');
  const bs = portalSrc.slice(portalSrc.indexOf('function ticketBrief('), portalSrc.indexOf('// why a ticket can no longer get'));
  ok(/senderNew/.test(bs), 'joining: the missing-documents check does not take a new person for the sender of the ticket');
  const mig = fs.readdirSync(path.join(root, 'supabase/migrations')).filter((f) => /mail_join_guard/.test(f)).map((f) => fs.readFileSync(path.join(root, 'supabase/migrations', f), 'utf8')).join('\n').replace(/--[^\n]*/g, '');
  ok(/create trigger events_mail_join_guard before insert on public\.events/.test(mig) && /raise exception/.test(mig) && /senderNew/.test(mig), 'joining: the database refuses a weak join of a stranger and marks a strong one');
  ok(!/timeout/.test((mig.match(/raise exception '[^']*'/) || ['timeout'])[0]) && /cron\.schedule\('mail_join_retry'/.test(mig) && /interval '2 hours'/.test(mig), 'joining: a refused email waits 10 minutes for an updated PC, not five tries at once in the same tab');
  ok(/'msg\.recips'/.test(mig) && /v_how in \('Outlook conversation', 'same subject'\) and v_level <> 'known'/.test(mig), 'joining: the database knows the late addresses, and the conversation or subject counts only for a person of the ticket');
  { const js = (app.match(/PERSON_SUBJ = \/(.*)\/i;/) || [])[1]; ok(!!js && mig.split(js.replace(/\\b/g, '\\y')).length === 3, 'joining: a person writing about a delivery is no mail server, in the app and in the database guard and report'); }
  { const js = (app.match(/const SHARED_MAIL = \/\^(.*)\$\/i;/) || [])[1]; ok(!!js && mig.includes(js), 'joining: the list of public mail providers is the same in the app and in the database'); }
  ok(/mail_join_report/.test(mig) && /mailJoinHealth\(now\)/.test(portalSrc), 'joining: the daily health email counts the joins and names a ticket where a stranger got in');
  // ---- splitting a mixed ticket: the other person's part is shown on its own ticket; every original row stays as it is ----
  const splitWorld = () => {
    const more = ['evKey', 'FULL_FOLD_TYPES', 'splitParts', 'splitAway', 'dbApply', 'catchUp', 'newState', 'fold', 'describeEv', 'ticketEvs'].filter(has);
    const W = new Function(`let DB = null; const TEAM = [], DEFAULTS = { general: { mailbox: 'chronic@sarwa.life', defaultPriority: 'Normal' }, presence: { on: false }, agents: [], cardIgnore: {}, autoAck: {} }, clone = (x) => structuredClone(x), SPEED = { full: 0, folds: 0, inc: 0, incMs: 0 }, STORE = { events: new Map(), pend: [] }, CARDS = { known: new Map(), notMember: new Set() }, SLA_LOG_FROM = '9';
      const nowIso = () => '2026-12-26T12:00:00.000Z', rand = () => 'aaaaaa', toast = () => {}, rel = () => '', isPSP = () => false, portalFollowMerge = () => {}, esc = String, fmtDate = String, stripHtml = String, clip = String, detectLang = () => 'EN';\n`
      + names.map((n) => grab(app, n)).join('\n') + '\n' + more.map((n) => grab(app, n)).join('\n')
      + '\nreturn { STORE, SPEED, get DB() { return DB; }, catchUp, findThread, replyAllOf, needsReply, ' + ['splitAway', 'ticketEvs', 'describeEv'].map((n) => n + ': ' + (more.includes(n) ? n : 'null')).join(', ') + ' };')();
    W.put = (...L) => { for (const e of L) { W.STORE.events.set(e.id, e); W.STORE.pend.push(e); } return W.catchUp(); };
    W.find = (m, x = {}, dir = 'in') => { const r = W.findThread({ subject: 'RE: Chronic medication', date: '2026-12-27T08:00:00.000Z', ...m }, x, [m.subject, m.body].join('\n'), dir, true); return (r && r.t && r.t.no) || ''; };
    return W;
  };
  const o1 = 'CHR-000050', o2 = 'CHR-000051', X = (id, ts, type, t, d) => ({ id: '2026122' + id, ts: '2026-12-' + ts + ':00.000Z', by: 'x', type, t, d });
  const MIX = [
    X('01_aaaaaa', '20T08:00', 'ticket.create', o1, { no: o1, subject: 'Chronic medication', status: 'Open', requester: { name: 'A', email: A }, createdAt: '2026-12-20T08:00:00.000Z', fromKey: 'ka' }),
    X('02_aaaaaa', '20T08:00', 'msg.in', o1, { key: 'ka', initial: true, date: '2026-12-20T08:00:00.000Z', fromEmail: A, to: 'chronic@sarwa.life', subject: 'Chronic medication', mid: '<a1@x>', conv: 'C1' }),
    X('03_aaaaaa', '20T09:00', 'msg.out', o1, { outId: 'o1', to: A, subject: 'RE: Chronic medication', html: 'x' }),
    X('04_aaaaaa', '20T09:01', 'out.status', o1, { outId: 'o1', status: 'sent', sentAt: '2026-12-20T09:01:00.000Z', mid: '<oa@s>' }),
    X('05_aaaaaa', '20T09:02', 'update', o1, { status: 'Resolved', decision: 'Approved' }),
    X('06_aaaaaa', '21T08:00', 'msg.in', o1, { key: 'kb', date: '2026-12-21T08:00:00.000Z', fromEmail: B, to: 'chronic@sarwa.life', subject: 'Chronic medication', mid: '<b1@x>', conv: 'C1', threadBy: 'Outlook conversation', atts: [{ name: 'rx.pdf', path: 'p/rx.pdf', cls: 'readable', size: 9999 }] }),
    X('07_aaaaaa', '21T08:30', 'update', o1, { member: '900001', memberName: 'Card of B' }),
    X('08_aaaaaa', '21T09:00', 'msg.out', o1, { outId: 'o2', to: B, subject: 'RE: Chronic medication', html: 'refused' }),
    X('09_aaaaaa', '21T09:01', 'out.status', o1, { outId: 'o2', status: 'sent', sentAt: '2026-12-21T09:01:00.000Z', mid: '<ob@s>' }),
    X('10_aaaaaa', '21T09:02', 'update', o1, { status: 'Resolved', decision: 'Rejected' }),
    X('11_aaaaaa', '22T08:00', 'msg.in', o1, { key: 'kc', date: '2026-12-22T08:00:00.000Z', fromEmail: B, to: 'chronic@sarwa.life', subject: 'RE: Chronic medication', mid: '<b2@x>', conv: 'C1', threadBy: 'Outlook conversation' }),
    X('12_aaaaaa', '22T09:00', 'update', o1, { status: 'Resolved', _noReplyAt: '2026-12-22T09:00:00.000Z', _noReplyWhy: 'No answer needed (thanks / information only)' })];
  // what split_ticket() writes: a new ticket, copies with the original time (id + "s"), the split event, an empty card on the old ticket
  const SID = '202612260_split1', moved = MIX.slice(5, 11), SPLIT = [
    X('05_newtkt', '21T07:59', 'ticket.create', o2, { no: o2, subject: 'Chronic medication', status: 'Open', requester: { name: 'B', email: B }, createdAt: '2026-12-21T08:00:00.000Z', fromKey: 'kb', splitFrom: o1 }),
    ...moved.map((e, i) => ({ ...e, id: e.id + 's', t: o2, d: { ...e.d, ...(i ? {} : { initial: true }), split: SID, splitOf: e.id } })),
    { id: '202612260_blank1', ts: '2026-12-26T10:00:00.000Z', by: 'x', type: 'update', t: o1, d: { member: '', memberName: '' } },
    { id: SID, ts: '2026-12-26T10:00:01.000Z', by: 'x', type: 'split', t: o1, d: { to: o2, ids: MIX.slice(5).map((e) => e.id), blank: ['202612260_blank1'], why: 'two people' } }];
  const UNDO = [{ id: '202612261_undo01', ts: '2026-12-26T11:00:00.000Z', by: 'x', type: 'split.undo', t: o1, d: { ref: SID } }, { id: '202612261_undo02', ts: '2026-12-26T11:00:01.000Z', by: 'x', type: 'merge', t: o2, d: { into: o1 } }];
  const SW = (...L) => { const w = splitWorld(); w.put(...MIX); for (const l of L) w.put(...l); return w; }, tk = (w, n) => w.DB.tickets.get(n), from = (t) => (t ? t.msgs : []).filter((m) => m.kind === 'in').map((m) => m.fromEmail).join();
  await J('split: each ticket shows only its own person', async () => { const w = SW(SPLIT); return from(tk(w, o1)) === A && from(tk(w, o2)) === [B, B].join() || [from(tk(w, o1)), from(tk(w, o2))].join(' / '); });
  await J('split: the old ticket is as before the stranger came: Resolved then, its own decision, no foreign card', async () => { const w = SW(SPLIT), t = tk(w, o1); return t.status === 'Resolved' && t.resolvedAt === '2026-12-20T09:02:00.000Z' && t.decision === 'Approved' && !t.member && !t.noReplyAt || JSON.stringify([t.status, t.resolvedAt, t.decision, t.member]); });
  await J('split: the new ticket is open since the last email and waits for an answer; the hidden "no answer needed" is not on it', async () => { const w = SW(SPLIT), t = tk(w, o2); return t.status === 'Open' && w.needsReply(t) && !t.noReplyAt && t.member === '900001' && t.created === '2026-12-21T08:00:00.000Z' || JSON.stringify([t.status, t.noReplyAt, t.member]); });
  await J('split: Reply All goes to the ticket\'s own person only', async () => { const w = SW(SPLIT), r = (n) => { const x = w.replyAllOf(tk(w, n)); return [...x.toList, ...x.ccList].map((y) => y.email).join(); }; return r(o1) === A && r(o2) === B || [r(o1), r(o2)].join(' / '); });
  await J('split: a page that is already open shows the same as a fresh one', async () => { const w = SW(SPLIT), f = splitWorld(); f.put(...[...MIX, ...SPLIT].reverse()); const s = (x) => JSON.stringify([...x.DB.tickets.values()]); return s(w) === s(f); });
  await J('split: a row of the other person that arrives late stays hidden on the old ticket', async () => { const w = splitWorld(); w.put(...MIX.filter((e) => e !== MIX[5]), ...SPLIT); w.put(MIX[5]); return from(tk(w, o1)) === A || from(tk(w, o1)); });
  await J('split: no email counts as lost: the keys and Message-IDs stay known', async () => { const w = SW(SPLIT), t = (m) => w.DB.midTicket.get(m); return t('b1@x') === o2 && t('ob@s') === o2 && t('a1@x') === o1 && ['ka', 'kb', 'kc'].every((k) => w.DB.processed.has(k)); });
  await J('split: an old page that does not know "split" still sends the next reply to the new ticket (copy id = id + "s")', async () => { const w = splitWorld(); w.put(...MIX, ...SPLIT.filter((e) => e.type !== 'split')); return w.DB.midTicket.get('ob@s') === o2; });
  await J('split: Activity of the old ticket has none of the moved rows', async () => { const w = SW(SPLIT); if (!w.ticketEvs) return 'no ticketEvs'; const L = w.ticketEvs(o1).map((e) => e.id); return !MIX.slice(5).some((e) => L.includes(e.id)) && L.includes(SID) && w.ticketEvs(o2).length === 7; });
  await J('split: Activity names the other ticket, never the person', async () => { const w = SW(SPLIT, UNDO); const a = w.describeEv(SPLIT[SPLIT.length - 1]).join(' '), b = w.describeEv(UNDO[0]).join(' '); return a.includes(o2) && /split/i.test(a) && !a.includes('ids') && /undone/i.test(b) || a + ' | ' + b; });
  ok(/ticketEvs\(no\)/.test(grab(app, 'activityDialog')) && !/STORE\.events\.values\(\)\]\.filter\(e => e\.t === no\)/.test(app), 'joining: split: Activity and its counter read the ticket through the same filter');
  ok(/STORE\.events\.values\(\)\]\.filter\(e => e\.t && !splitAway\(e\)/.test(app) && (app.match(/e\.type === 'validation' && !splitAway\(e\)|e\.type === 'validation' && e\.t && !splitAway\(e\)/g) || []).length === 2, 'joining: split: the home feed and the earlier validations leave the moved rows out');
  // the next emails
  await J('split: the other person answers our email: the new ticket', async () => SW(SPLIT).find({ fromEmail: B, inReplyTo: '<ob@s>' }) === o2);
  await J('split: the other person writes only the OLD number: the new ticket', async () => { const r = SW(SPLIT).find({ fromEmail: B, subject: 'Question ' + o1 }); return r === o2 || r; });
  await J('split: the other person quotes the old number below: the new ticket', async () => { const r = SW(SPLIT).find({ fromEmail: B, subject: 'RE: something', body: 'Hi\nFrom: chronic@sarwa.life\nSent: x\nTo: y\nSubject: ' + o1 }); return r === o2 || r; });
  await J('split: the team writes from Outlook to the other person with the old number: the new ticket', async () => { const r = SW(SPLIT).find({ fromEmail: 'chronic@sarwa.life', to: B, subject: 'RE: ' + o1 }, {}, 'out'); return r === o2 || r; });
  await J('split: the first person with the old number, and the team writing to them: the old ticket', async () => { const w = SW(SPLIT), a = w.find({ fromEmail: A, subject: 'Question ' + o1 }), b = w.find({ fromEmail: 'chronic@sarwa.life', to: A, subject: 'RE: ' + o1 }, {}, 'out'); return a === o1 && b === o1 || [a, b].join(); });
  await J('split: both people in "To" with the old number: not moved to the new ticket', async () => { const r = SW(SPLIT).find({ fromEmail: 'chronic@sarwa.life', to: A + '; ' + B, subject: 'RE: ' + o1 }, {}, 'out'); return r !== o2 || r; });
  await J('split: a third person with the old number is still a stranger', async () => SW(SPLIT).find({ fromEmail: 'third@gmail.com', subject: 'Question ' + o1 }) === '');
  const SMOM = 'case@healpath.care', ours = (from, k) => X(k + '_aaaaaa', '26T10:3' + k[1], 'msg.in', o2, { key: 'k' + k, date: '2026-12-26T10:30:00.000Z', fromEmail: from, to: 'chronic@sarwa.life', subject: 'Report', mid: '<s' + k + '@x>', conv: 'C9' });
  for (const [who, a] of [['SMO', SMOM], ['a colleague', 'agent.x@sarwa.life']]) await J('split: ' + who + ' wrote on the new ticket; their mail with the old number, or answering a message of the old ticket, stays on the old one', async () => { const w = SW(SPLIT, [ours(a, '81')]); const x = w.find({ fromEmail: a, subject: 'About ' + o1 }), y = w.find({ fromEmail: a, inReplyTo: '<oa@s>' }), z = w.find({ fromEmail: a, subject: 'About ' + o2 }); return x === o1 && y === o1 && z === o2 || [x, y, z].join(); });
  await J('split: two people of one company: the second one with the old number goes to the new ticket', async () => { const w = splitWorld(), f = (e) => JSON.parse(JSON.stringify(e).split(A).join('one@firm.example').split(B).join('two@firm.example')); w.put(...MIX.map(f)); w.put(...SPLIT.map(f)); const a = w.find({ fromEmail: 'two@firm.example', subject: 'Question ' + o1 }), b = w.find({ fromEmail: 'one@firm.example', subject: 'Question ' + o1 }), c = w.find({ fromEmail: 'three@firm.example', subject: 'Question ' + o1 }); return a === o2 && b === o1 && c === o1 || [a, b, c].join(); });
  await J('split: the old ticket is merged into another one later: the second person with the old number still finds the new ticket', async () => { const w = SW(SPLIT, [X('83_aaaaaa', '26T10:40', 'ticket.create', 'CHR-000052', { no: 'CHR-000052', subject: 'Other', status: 'Open', requester: { name: 'A', email: A } }), X('84_aaaaaa', '26T10:41', 'merge', o1, { into: 'CHR-000052' })]); const a = w.find({ fromEmail: B, subject: 'Question ' + o1 }), b = w.find({ fromEmail: A, subject: 'Question ' + o1 }); return a === o2 && b === 'CHR-000052' || [a, b].join(); });
  await J('split while an email is being saved: it is written to the right ticket', async () => {
    const w = world(); w.mk(no, A); w.we(no, A); w.ev('msg.in', no, { key: 'kb', fromEmail: B, to: 'chronic@sarwa.life', date: '2026-12-24T08:00:00.000Z', subject: 'x', mid: '<b1@x>', join: { how: 'reply chain' } }, '2026-12-24T08:00:00.000Z'); w.ev('sender.check', no, { email: B, ok: true }, '2026-12-24T08:01:00.000Z');
    w.onLoad(() => { const t = w.g(no); t.msgs = t.msgs.filter((m) => m.fromEmail !== B); w.mk('CHR-000070', B, { subject: 'x' }, { mid: '<b1@x>' }); w.ev('split', no, { to: 'CHR-000070', ids: [] }, '2026-12-25T08:00:00.000Z'); });
    const r = await w.mail({ fromEmail: B, subject: 'Question ' + no }); return r.no === 'CHR-000070' && !r.d.senderNew || JSON.stringify([r.no, r.d.join]); });
  // undo
  const NEWIN = X('99_aaaaaa', '26T10:30', 'msg.in', o2, { key: 'kd', date: '2026-12-26T10:30:00.000Z', fromEmail: B, to: 'chronic@sarwa.life', subject: 'RE: Chronic medication', mid: '<b3@x>', conv: 'C1' });
  await J('undo: every message shows once, also one that came after the split', async () => { const w = SW(SPLIT, [NEWIN], UNDO), a = from(tk(w, o1)), b = from(tk(w, o2)); return a === [A, B, B].join() && b === B && tk(w, o2).mergedInto === o1 || [a, b].join(' / '); });
  await J('undo: an email nobody answered opens the old ticket; without one it is as it was', async () => { const re = [UNDO[0], { ...UNDO[1], d: { into: o1, reopen: true } }], a = tk(SW(SPLIT, [NEWIN], re), o1).status, b = tk(SW(SPLIT, UNDO), o1).status; return a === 'Open' && b === 'Resolved' || [a, b].join(); });
  await J('undo: the old ticket has its values back', async () => { const w = SW(SPLIT, UNDO), t = tk(w, o1); return t.member === '900001' && t.decision === 'Rejected' && !!t.noReplyAt || JSON.stringify([t.member, t.decision]); });
  await J('undo: the next answer goes to the old ticket', async () => { const w = SW(SPLIT, [NEWIN], UNDO); return w.find({ fromEmail: B, inReplyTo: '<ob@s>' }) === o1 && w.find({ fromEmail: B, inReplyTo: '<b3@x>' }) === o1; });
  await J('without a split nothing is different: the same rows are added one by one', async () => { const w = SW(), n = w.SPEED.folds; w.put(X('98_aaaaaa', '25T10:30', 'note', o1, { html: 'x' })); return w.SPEED.folds === n && w.SPEED.inc === 1; });

  // the server reads the same rows: one shared rule (split_skip)
  const smig = fs.readdirSync(path.join(root, 'supabase/migrations')).filter((f) => /ticket_split/.test(f)).map((f) => fs.readFileSync(path.join(root, 'supabase/migrations', f), 'utf8')).join('\n').replace(/--[^\n]*/g, '');
  for (const f of ['answered_due', 'cost_avoided', 'mail_sender_level', 'mail_join_report', 'icare_due']) ok(new RegExp('function public\\.' + f + '\\([\\s\\S]*?split_skip\\([\\s\\S]*?\\$\\$;').test(smig), 'joining: split: ' + f + ' leaves the moved rows out');
  ok(/function public\.img_lib_learn[\s\S]*?not \(m\.d \? 'splitOf'\)/.test(smig), 'joining: split: a copied picture is not counted as a second ticket');
  ok(/revoke all on function public\.split_ticket\([^)]*\) from public, anon, authenticated, service_role/.test(smig) && !/\b(delete from|update) (public\.)?events\b/i.test(smig), 'joining: split: no browser and no server function can call it, and no event is changed or deleted');
  const SK = { rpc: (n) => n === 'split_skip' ? MIX.slice(5).map((e) => ({ t: o1, id: e.id })) : null };
  const Tq = () => ({ events: [...MIX, ...SPLIT].map((e) => ({ ...e, actor: e.by, inserted_at: e.ts, d: structuredClone(e.d) })) });
  await J('split: server: the status of the old ticket is its own', async () => { const T = Tq(); T.events.find((e) => e.id === MIX[9].id).d.status = 'Pending'; T.events.find((e) => e.id === MIX[11].id).d.status = 'Pending'; const s = await srv24(['ticketStatusOf'], T, SK).ticketStatusOf(o1); return s === 'Resolved' || s; });
  await J('split: server: the missing-documents check does not know the other person on the old ticket', async () => { const L = (await srv24(['ticketEvents'], Tq(), SK).ticketEvents([o1])).get(o1); return !L.some((e) => e.d.fromEmail === B); });
  await J('split: server: the decisions of the SMO report: one per person', async () => { const d = (await srv24(['smoReport'], Tq(), { rpc: (n) => SK.rpc(n) || [] }).smoReport('2026-12-01T00:00:00Z', '2027-01-01T00:00:00Z')).decisions['2026-12']; return d.Approved === 1 && d.Rejected === 1 || JSON.stringify(d); });
  await J('split: server: card, name and mobile of the old ticket are never those of the other person', async () => { const T = Tq(); T.events.find((e) => e.id === MIX[6].id).d.mobile = '01000000000'; const S = srv24(['ticketMember', 'ticketVal'], T, SK), m = await S.ticketMember(o1), v = await S.ticketVal(o1, 'memberName'); return !m.member && !m.member_name && !m.mobile && !v || JSON.stringify([m, v]); });
  await J('split: server: after an undo the old card counts again, not the emptied one', async () => { const T = Tq(), S = srv24(['ticketMember', 'ticketVal'], T, { rpc: () => [{ t: o1, id: '202612260_blank1' }] }), m = await S.ticketMember(o1); return m.member === '900001' && await S.ticketVal(o1, 'member') === '900001' || JSON.stringify(m); });
  await J('split: server: a card row that stays on both tickets: the emptied card counts for name and mobile too', async () => { const T = Tq(); T.events.push({ id: 'zz1', ts: '2026-12-21T10:00:00.000Z', inserted_at: '', actor: 'x', type: 'update', t: o1, d: { member: '900001', memberName: 'Card of B', mobile: '01000000000' } }); const b = T.events.find((e) => e.id === '202612260_blank1'); b.pc = 'split'; b.d.mobile = ''; const m = await srv24(['ticketMember'], T, SK).ticketMember(o1); return !m.member && !m.member_name && !m.mobile || JSON.stringify(m); });
  await J('without a split: a name emptied by an agent is read as before', async () => { const m = await srv24(['ticketMember'], { events: [{ id: 'q1', ts: '2026-12-21T10:00:00.000Z', type: 'update', t: 'Q', d: { member: '5', memberName: 'N' } }, { id: 'q2', ts: '2026-12-21T11:00:00.000Z', type: 'update', pc: 'PC1', t: 'Q', d: { member: '', memberName: '' } }] }, { rpc: () => [] }).ticketMember('Q'); return m.member === '' && m.member_name === 'N' || JSON.stringify(m); });
  { const br = fs.readFileSync(path.join(root, 'supabase/functions/bridge/index.ts'), 'utf8'), au = br.slice(br.indexOf("case 'att_audit_list'"), br.indexOf("case 'att_upload'")); ok(/e\.pc === 'split' && e\.member === ''\) \{ t\.member = ''/.test(br), 'joining: split: the file reader takes no medicine history from the emptied card'); ok(/split_skip/.test(au) && /filter\(\(r\) => !skip\.has/.test(au), 'joining: split: the attachment check looks at a moved email once'); }
  { const sv = grab(fs.readFileSync(path.join(root, 'supabase/functions/portal/index.ts'), 'utf8').replace(/\r/g, ''), 'ticketVal'); ok(/splitSkip/.test(sv) && /order\('seq', \{ ascending: true \}\), skip = await splitSkip\(\[ticket\]\)/.test(portalSrc), 'joining: split: the i-CARE reader compares with the ticket\'s own name and mobile'); }
  await J('split: server: the daily numbers do not count a copy again', async () => { const S = srv24(['evSince'], Tq(), SK), n = (await S.evSince('msg.in', '2026-12-01T00:00:00.000Z')).length; return n === 3 || n; });
  await J('split: server: a check that cannot read the split says so, it never guesses', async () => { try { await srv24(['ticketStatusOf'], Tq(), { rpc: () => ({ error: { message: 'down' } }) }).ticketStatusOf(o1); return 'no error'; } catch (e) { return /down/.test(e.message) || e.message; } });
  { const br = fs.readFileSync(path.join(root, 'supabase/functions/bridge/index.ts'), 'utf8'), rl = br.slice(br.indexOf('async function readerList('), br.indexOf('type T0 =')); ok(/rpc\('split_skip'/.test(rl) && /skip\.has\(id\)/.test(rl), 'joining: split: the file reader never gets the other person\'s emails, files or card'); }
}
// ===== 27 Dec 2026: attachments of replies =====
{
  const M = load(app, ['saysAttached', 'portalFilesState', 'portalFilesLeft', 'portalFilesFail', 'mailFilesFail', 'attKey', 'attProblems']);
  ok(['مرفق لسيادتكم الموافقة', 'Please find attached the approval', 'The report is attached.'].every(M.saysAttached) && ['تم رفض الطلب', 'Please attach the lab report', 'نرجو ارفاق التقرير', ''].every((s) => !M.saysAttached(s)), 'text that says "attached" is recognised, a request to attach something is not');
  const A = [{ name: 'a.pdf', path: '1' }, { name: 'a.pdf', path: '2' }, { name: 'b.pdf', path: '3' }], m = (o) => ({ kind: 'out', portal: true, jobId: 'j1', state: 'sent', atts: A, ...o }), S = (o) => M.portalFilesState(m(o));
  ok(S({ state: 'queued' }) === 'way' && S({ state: 'dead' }) === 'not' && S({}) === 'unknown' && S({ files: { checked: false } }) === 'unknown' && S({ files: { checked: true, missing: [] } }) === 'all' && S({ files: { checked: true, missing: ['a.pdf'] } }) === 'some' && S({ atts: [] }) === '' && S({ state: 'cancelled' }) === '', 'each reply with files says where its files are');
  const x = m({ files: { checked: true, missing: ['a.pdf'] } }), again = m({ jobId: 'j2', filesOf: 'j1', atts: [A[0]], state: 'queued' }), T = (...L) => ({ status: 'Open', msgs: L });
  ok(M.portalFilesLeft(T(x), x).length === 1 && M.portalFilesFail(T(x)) && !M.portalFilesFail(T(x, again)) && M.portalFilesFail(T(x, { ...again, state: 'dead' })), 'only the missing file is offered; sent again = no longer waiting; that one failed = waiting again');
  const e = { kind: 'out', at: '1', files: { expected: 1, missing: ['r.pdf'] } }; ok(M.mailFilesFail(T(e)) && !M.mailFilesFail(T(e, { kind: 'out', at: '2', atts: [{ name: 'r.pdf' }] })) && !M.mailFilesFail(T({ ...e, files: { expected: 1, missing: [] } })), 'an email that lost a file waits until a later reply carries it');
  const bad = { kind: 'in', portal: true, atts: [{ name: 'r.pdf', failed: true, portalId: '9', why: 'x' }] }; ok(M.attProblems(bad, T(bad)).length === 1 && !M.attProblems(bad, T(bad, { kind: 'in', atts: [{ name: 'r.pdf', path: 'p', portalId: '9' }] })).length, 'a portal file that came later is no problem any more');
  ok(/if \(files && files\.length\) throw new Error\(MCC_NO_FILES\)/.test(grab(app, 'queueMcc')) || /MCC_NO_FILES/.test(grab(app, 'queueMcc')), 'Info Desk: a reply with files is refused with a reason, never sent without them');
  const br = fs.readFileSync(path.join(root, 'tools/portal-bridge/bridge.mjs'), 'utf8').replace(/\r\n/g, '\n'), B = load(br, ['fileNames', 'filesMissing', 'keepFiles']);
  ok(B.fileNames({ files: [{ name: 'a.pdf' }, { name: 'A.pdf' }, { name: 'x/y:z.pdf' }, { name: '' }] }).join('|') === 'a.pdf|A (2).pdf|x_y_z.pdf|file-4', 'names for the portal: clean, no two alike ' + B.fileNames({ files: [{ name: 'a.pdf' }, { name: 'A.pdf' }, { name: 'x/y:z.pdf' }, { name: '' }] }).join('|'));
  ok(B.filesMissing(['a.pdf', 'b.pdf'], ['1'], [{ id: '1', name: 'a.pdf' }, { id: '2', name: 'b.pdf' }]).join() === 'a.pdf' && !B.filesMissing(['تقرير 1.pdf'], [], [{ id: '5', name: 'renamed_by_portal.pdf' }]).length && B.filesMissing(['a.pdf', 'b.pdf'], [], []).length === 2, 'files on the portal: an old file with the same name does not count; a new one under another name does');
  const s = { files: ['1'] }; B.keepFiles(s, [{ id: '2', staged: 'x' }, { id: '3' }, { id: '4', content_base64: 'x' }], { need: ['4'] }); ok(s.files.join() === '1,2', 'a file the helpdesk still needs is downloaded again');
}
// ===== 27 Dec 2026: Pending closes the portal request, the papers come in a new one =====
{
  const A = load(app, ['PRESENCE_SINCE', 'PRES_STATES', 'CR_TAG', 'SMO_DOMAIN', 'isSmoAddr', 'mccStatusOnly', 'reopenKind', 'REOPEN_TEXT', 'lastAgentOut', 'isAutoSubject', 'normMid', 'threadKeys', 'setStatus', 'clearCR', 'agentGroupsOf', 'presenceOk', 'agentAway', 'applyOutState', 'finalOf', 'reopenFor', 'DOCREQ_STAGE', 'attKey', 'portalFollowMerge', 'portalApplyStatus', 'applyEv'].filter((x) => { try { grab(app, x); return true; } catch { return false; } }), 'const fmtDate = (x) => String(x), portalWhy = (x) => String(x || "");\n');
  const mk = () => ({ tickets: new Map(), reqs: new Map(), ignored: new Map(), processed: new Set(), mids: new Set(), avail: {}, presence: {}, team: [], midTicket: new Map(), convTicket: new Map(), outState: new Map(), maxSeq: 0, settings: { general: {}, presence: { on: false }, agents: [] } });
  let S, k = 0; const ev = (type, t, d, by = 'Portal sync') => A.applyEv(S, { id: 'e' + (++k), ts: new Date(Date.parse('2026-12-28T08:00:00Z') + k * 60000).toISOString(), by, type, t, d }), g = (n) => S.tickets.get(n);
  const make = (no, id) => ev('ticket.create', null, { no, subject: 's', status: 'Open', source: 'portal', member: '90000001', createdAt: '2026-12-28T08:00:00Z', requester: {}, portal: { requestId: id, statusCode: 3, statusName: 'Pending' } });
  const close = (no, id) => { ev('portal.queued', no, { jobId: 'j' + id, requestId: id, decision: 'Pending', text: 'x' }, 'A'); ev('portal.status', no, { jobId: 'j' + id, status: 'sent', statusCode: 8, statusName: 'Rejected', sentAt: '2026-12-28T08:30:00Z', papers: { at: '2026-12-28T08:30:00Z', by: 'A', list: ['HbA1c'] } }); ev('update', no, { status: 'Pending', pendingReason: 'Missing documents' }, 'A (via portal)'); };
  S = mk(); make('T1', '1'); close('T1', '1'); let t = g('T1');
  ok(t.status === 'Pending' && t.portal.statusCode === 8 && t.portal.papers.list[0] === 'HbA1c', 'Pending closes: our ticket is Pending, the request is marked "waiting for papers" ' + JSON.stringify([t.status, t.portal]));
  ev('portal.link', 'T1', { requestId: '2', replaces: '1', portal: { statusCode: 1, statusName: 'Opened', mobile: 'm' } }); ev('msg.in', 'T1', { key: 'p2', portal: true, fromName: 'M', date: '2026-12-28T09:30:00Z', subject: 'x', text: 'papers', atts: [] }); ev('update', 'T1', { status: 'Open' }, 'System (portal sync)');
  ok(t.status === 'Open' && t.custResp && t.portal.requestId === '2' && !t.portal.papers && t.portalPrev[0].requestId === '1' && !t.portalSync, 'the new request joins: open again, the agent is told, the answer goes to the new request ' + JSON.stringify([t.status, t.custResp, t.portal, t.portalSync]));
  ev('portal.update', 'T1', { requestId: '1', statusCode: 5, statusName: 'Approved' }); ok(t.portal.statusCode === 1, 'news of the old request never changes the new one'); ev('portal.update', 'T1', { requestId: '2', statusCode: 3, statusName: 'Pending' }); ok(t.portal.statusCode === 3, '… its own news do');
  ev('portal.queued', 'T1', { jobId: 'late', requestId: '1', decision: 'Message', text: 'x' }, 'A'); ev('portal.status', 'T1', { jobId: 'late', status: 'sent', statusCode: 8, statusName: 'Rejected' }); ok(t.portal.statusCode === 3, 'a late answer of the old request does not close the new one');
  S = mk(); make('T1', '1'); close('T1', '1'); make('T2', '2'); ev('merge', 'T2', { into: 'T1' }, 'A'); ok(g('T1').portal.requestId === '2' && g('T1').portalPrev.length === 1, 'merged by hand into the waiting ticket: the new request is the one to answer');
  S = mk(); make('T1', '1'); make('T2', '2'); ev('merge', 'T2', { into: 'T1' }, 'A'); ok(g('T1').portal.requestId === '1', 'two open requests merged: as before');
  // who closes, and what the client reads
  const M = () => load(app, ['papersEnd', 'papersText', 'portalStName', 'PAPERS']), H = (mode, cards = []) => new Function(['PR_CUSTOMER', 'PORTAL_FINAL', 'isPortal', 'portalPendingCloses'].map((n) => grab(app, n)).join('\n') + '\nlet PORTAL_PCLOSE = ' + JSON.stringify({ mode, cards }) + '; return portalPendingCloses;')();
  const T = (o = {}) => ({ source: 'portal', member: '90000001', lang: 'AR', portal: { requestId: '77', statusCode: 3 }, ...o }), R = 'Missing documents';
  ok(!H('off')(T(), R) && H('on')(T(), R) && H('test', ['90000001'])(T(), R) && !H('test', ['5'])(T(), R), 'the switch: off, test cards, on');
  ok(!H('on')(T(), 'Awaiting medical team decision') && !H('on')(T({ member: '' }), R) && !H('on')(T({ portal: { requestId: '77', statusCode: 8 } }), R) && !H('on')(T({ mcc: { requestNo: 'x' } }), R), 'never for our own reasons, without a card, on a decided request, or on Info Desk');
  ok(/let PORTAL_PCLOSE = \{ mode: 'off'/.test(app), 'off until the server says otherwise');
  const P = M(), a = P.papersText(T(), '- HbA1c\n- تقرير', ''), e = P.papersText(T({ lang: 'EN' }), 'HbA1c', '');
  ok(/طلب رقم 77/.test(a) && /- HbA1c\n- تقرير/.test(a) && /تم إغلاق الطلب/.test(a) && /Request 77:/.test(e) && /- HbA1c/.test(e) && /closed until/.test(e) && /same card number/.test(e), 'Arabic and English: the number, the list, closed until it comes ' + a);
  const own = P.papersText(T(), 'HbA1c\nتقرير', 'محتاجين HbA1c'); ok(own.startsWith('محتاجين HbA1c') && (own.match(/HbA1c/g) || []).length === 1 && /- تقرير/.test(own) && /تم إغلاق الطلب/.test(own) && P.papersText(T(), 'HbA1c\nتقرير', own) === own, 'the own text of the agent stays; only what it does not say is added, once');
  ok(P.portalStName({ statusCode: 8, statusName: 'Rejected', papers: {} }) === 'Closed – waiting for papers' && P.portalStName({ statusCode: 8, statusName: 'Rejected' }) === 'Rejected', 'never shown as "Rejected" when we only asked for papers');
  const dl = grab(app, 'portalDecisionDialog'); ok(/text: own, close, reason/.test(dl) && /finalText\(\)/.test(dl) && /and close the request/.test(dl), 'the decision dialog sends exactly the text it shows, and says that it closes'); ok(/close: true, member: String\(t\.member/.test(grab(app, 'queuePortal')), 'the job carries the card, for the join');
}
// ===== STEP3-REVIEW END =====

console.log(`${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
