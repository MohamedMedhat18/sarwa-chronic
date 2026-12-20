// Sarwa Chronic – one-off READ-ONLY study of the i-CARE pages (20 Dec 2026), loaded by icare-bridge.mjs when a person puts
// study-request.json in the bridge folder on the Chronic PC. It learns the LAYOUT of the claim pages so the assisted approval
// pull can be designed. Rules: GET requests only (fetch in the signed-in page), never a click, never a form submit, never a
// POST; the answer keeps page structure only (labels, field names, link targets) with every run of 4+ digits masked.
const mask = (s) => String(s == null ? '' : s).replace(/\d{4,}/g, '#').replace(/\s+/g, ' ').trim().slice(0, 200);
const WORDS = /claim|approv|prior|request|snapshot|pharm|provider|dispens|enter|issue|service|medic|item/i;

// the structure of one HTML page: links, buttons, forms and their fields, script functions and the URLs they call
function structure(html) {
  const out = { links: [], buttons: [], forms: [], fields: [], scriptUrls: [], functions: [] };
  const attr = (tag, a) => { const m = tag.match(new RegExp('\\b' + a + '\\s*=\\s*("([^"]*)"|\'([^\']*)\'|([^\\s>]+))', 'i')); return m ? (m[2] ?? m[3] ?? m[4] ?? '') : ''; };
  const text = (s) => s.replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ');
  for (const m of html.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi)) {
    const t = text(m[2]), href = attr(m[0], 'href'), oc = attr(m[0], 'onclick');
    if (WORDS.test(t + ' ' + href + ' ' + oc)) out.links.push({ text: mask(t).slice(0, 60), href: mask(href), onclick: mask(oc) });
  }
  for (const m of html.matchAll(/<(button|input)\b[^>]*>/gi)) {
    const type = attr(m[0], 'type').toLowerCase(), tag = m[1].toLowerCase();
    if (tag === 'button' || ['button', 'submit', 'image', 'reset'].includes(type))
      out.buttons.push({ tag, type, id: mask(attr(m[0], 'id')), name: mask(attr(m[0], 'name')), value: mask(attr(m[0], 'value')).slice(0, 40), onclick: mask(attr(m[0], 'onclick')), title: mask(attr(m[0], 'title')).slice(0, 60) });
    else if (tag === 'input') out.fields.push({ tag, type: type || 'text', id: mask(attr(m[0], 'id')), name: mask(attr(m[0], 'name')), readonly: /\breadonly\b/i.test(m[0]), hasValue: !!attr(m[0], 'value') });
  }
  for (const m of html.matchAll(/<(select|textarea)\b([^>]*)>([\s\S]*?)<\/\1>/gi))
    out.fields.push({ tag: m[1].toLowerCase(), id: mask(attr(m[0], 'id')), name: mask(attr(m[0], 'name')), options: m[1].toLowerCase() === 'select' ? (m[3].match(/<option/gi) || []).length : undefined, onchange: mask(attr(m[0], 'onchange')) });
  for (const m of html.matchAll(/<form\b[^>]*>/gi)) out.forms.push({ id: mask(attr(m[0], 'id')), name: mask(attr(m[0], 'name')), method: attr(m[0], 'method').toUpperCase() || 'GET', action: mask(attr(m[0], 'action')) });
  for (const m of html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)) {
    for (const u of m[1].matchAll(/['"]([^'"]*\.cfm[^'"]*|[^'"]*\.cfc[^'"]*)['"]/gi)) out.scriptUrls.push(mask(u[1]));
    for (const fn of m[1].matchAll(/function\s+([A-Za-z_$][\w$]*)\s*\(/g)) out.functions.push(fn[1]);
  }
  // the visible labels next to fields (table cells / labels ending with ':'), structure only
  out.labels = [...new Set([...html.matchAll(/>([^<>]{2,50}?)\s*:?\s*<\/(td|th|label|span|b)>/gi)].map((m) => mask(m[1])).filter((t) => /[a-z]{3}/i.test(t) && !/\d{2}/.test(t)))].slice(0, 120);
  out.scriptUrls = [...new Set(out.scriptUrls)].slice(0, 80); out.functions = [...new Set(out.functions)].slice(0, 120);
  out.links = out.links.slice(0, 80); out.buttons = out.buttons.slice(0, 80); out.fields = out.fields.slice(0, 150);
  return out;
}
// GET a same-origin page from inside the signed-in page (no click, no POST)
async function get(page, url) {
  if (!/^\/[A-Za-z0-9_\-./]+\.cfm(\?[^#]*)?$/.test(url)) throw new Error('study: refused URL ' + mask(url));
  if (/save|submit|insert|update|delete|cancel|post|approve|confirm/i.test(url.split('?')[0])) throw new Error('study: refused (looks like an action) ' + mask(url));
  return await page.evaluate(async (u) => { const r = await fetch(u, { method: 'GET', credentials: 'same-origin' }); return { status: r.status, html: (await r.text()).slice(0, 400000) }; }, url);
}

export async function run(page, req, { search, lastMember }) {
  const step = String(req.step || '');
  if (step === 'menu') {
    // 1. the main page and the Patient Information area: where the claim / approval pages are (menu entries, links)
    const main = await page.content();
    const assist = await get(page, '/Assistance/Index.cfm');
    const res = { step, at: new Date().toISOString(), main: structure(main), assistance: { status: assist.status, ...structure(assist.html) } };
    const member = String(req.member === 'last' ? lastMember || '' : req.member || '').replace(/\D/g, '');
    if (member) {
      const html = await search(page, member);
      if (html && typeof html === 'string') {
        res.result = structure(html);
        const m = html.match(/AdministrativeInfo\.cfm\?indnbr=(\d+)&(?:amp;)?contnbr=(\d+)/i);
        if (m) { const sn = await get(page, '/common/snapshot_new.cfm?indnbr=' + m[1] + '&contnbr=' + m[2]); res.snapshot = { status: sn.status, ...structure(sn.html) }; }
      } else res.result = { none: true };
    }
    return res;
  }
  if (step === 'page') {
    // 2. one page found in step 1, opened with GET only (the address comes from step 1; the numbers from the request)
    const r = await get(page, String(req.url || ''));
    return { step, at: new Date().toISOString(), url: mask(req.url), status: r.status, ...structure(r.html) };
  }
  if (step === 'script') {
    // 3. (20 Dec 2026) the page's own scripts and click handlers (GET only), digits masked – how Provider search / Next work
    const r = await get(page, String(req.url || ''));
    const h = r.html;
    const scripts = [...h.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1].replace(/\d{4,}/g, '#')).filter((s) => s.trim()).join('\n/* ---- */\n').slice(0, 60000);
    const handlers = [...h.matchAll(/<(img|a|input|button|span|div|td)\b[^>]*\bon(click|change|blur)\s*=\s*("[^"]*"|'[^']*')[^>]*>/gi)].map((m) => String(m[0]).replace(/\d{4,}/g, '#').replace(/\s+/g, ' ').slice(0, 700)).slice(0, 80);
    return { step, at: new Date().toISOString(), url: mask(req.url), status: r.status, scripts, handlers };
  }
  return { error: 'unknown step' };
}
