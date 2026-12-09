// Team accounts for the Sarwa Chronic helpdesk.
// Roles: admin (team + settings), supervisor (closes / reopens tickets, reviews Rejected / Partial, SMO & savings reports – 29 Nov
// 2026), assessor (medical review, uploads PSP EOB approvals), agent (works tickets, sends decisions; cannot close).
// Only an active admin can create/update users. The very first account (when no team exists yet) becomes admin,
// and needs the one-time setup code (its SHA-256 is stored in bridge_tokens with label 'setup').
import { createClient } from 'npm:@supabase/supabase-js@2';

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { ...cors, 'Content-Type': 'application/json; charset=utf-8' } });
const admin = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, { auth: { persistSession: false, autoRefreshToken: false } });
const ROLES = ['admin', 'supervisor', 'senior', 'assessor', 'agent'];

async function caller(req: Request) {
  const token = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
  if (!token) return null;
  const { data } = await admin.auth.getUser(token);
  if (!data?.user) return null;
  const { data: p } = await admin.from('profiles').select('*').eq('id', data.user.id).maybeSingle();
  return p && p.active ? p : null;
}
const okPassword = (p: unknown) => typeof p === 'string' && p.length >= 8;
const okEmail = (e: unknown) => typeof e === 'string' && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e);

async function createUser(email: string, password: string, name: string, role: string) {
  const { data, error } = await admin.auth.admin.createUser({ email: email.toLowerCase(), password, email_confirm: true, user_metadata: { name } });
  if (error) throw new Error(error.message);
  const { error: e2 } = await admin.from('profiles').insert({ id: data.user.id, email: email.toLowerCase(), name, role, active: true });
  if (e2) { await admin.auth.admin.deleteUser(data.user.id); throw new Error(e2.message); }
  return data.user.id;
}

async function sha256(s: string) {
  const b = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('');
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  try {
    const body = await req.json().catch(() => ({}));
    const action = body.action;
    // 9 Dec 2026: when the database could not be reached the count was empty and read as "no users yet" – the app then offered
    // the first-time "Set up the helpdesk" form to the whole team. An unknown count is now "server busy", never "no users".
    const { count, error: cErr } = await admin.from('profiles').select('id', { count: 'exact', head: true });
    if (cErr || typeof count !== 'number') return json({ error: 'The helpdesk server is busy or cannot be reached – please try again in a minute.', down: true }, 503);
    const hasUsers = count > 0;

    if (action === 'status') return json({ hasUsers });

    if (action === 'bootstrap') {
      if (hasUsers) return json({ error: 'The team already has an admin. Ask them to add you.' }, 403);
      const code = String(body.code || '').trim().toUpperCase();
      const { data: sc } = await admin.from('bridge_tokens').select('id').eq('label', 'setup').eq('token_hash', await sha256(code)).maybeSingle();
      if (!sc) return json({ error: 'Wrong setup code.' }, 403);
      if (!okEmail(body.email) || !okPassword(body.password)) return json({ error: 'Enter a valid email and a password of at least 8 characters.' }, 400);
      await createUser(body.email, body.password, String(body.name || ''), 'admin');
      await admin.from('bridge_tokens').delete().eq('id', sc.id);
      return json({ ok: true });
    }

    const me = await caller(req);
    if (!me) return json({ error: 'Please sign in again.' }, 401);
    if (me.role !== 'admin') return json({ error: 'Only an admin can manage the team.' }, 403);

    if (action === 'create') {
      if (!okEmail(body.email) || !okPassword(body.password)) return json({ error: 'Enter a valid email and a password of at least 8 characters.' }, 400);
      const role = ROLES.includes(body.role) ? body.role : 'agent';
      const id = await createUser(body.email, body.password, String(body.name || ''), role);
      return json({ ok: true, id });
    }
    if (action === 'set_password') {
      if (!okPassword(body.password)) return json({ error: 'Password must be at least 8 characters.' }, 400);
      const { error } = await admin.auth.admin.updateUserById(String(body.user_id), { password: body.password });
      if (error) return json({ error: error.message }, 400);
      return json({ ok: true });
    }
    if (action === 'update') {
      const ch: Record<string, unknown> = {};
      if (typeof body.name === 'string') ch.name = body.name;
      if (ROLES.includes(body.role)) ch.role = body.role;
      if (typeof body.active === 'boolean') ch.active = body.active;
      if (String(body.user_id) === me.id && (ch.active === false || (ch.role && ch.role !== 'admin'))) return json({ error: 'You cannot remove your own admin access.' }, 400);
      const { error } = await admin.from('profiles').update(ch).eq('id', String(body.user_id));
      if (error) return json({ error: error.message }, 400);
      if (ch.active === false) await admin.auth.admin.signOut(String(body.user_id)).catch(() => {});
      return json({ ok: true });
    }
    if (action === 'bridge_token') {
      const raw = crypto.getRandomValues(new Uint8Array(32));
      const token = 'chb_' + [...raw].map((x) => x.toString(16).padStart(2, '0')).join('');
      const { error } = await admin.from('bridge_tokens').insert({ token_hash: await sha256(token), label: String(body.label || 'Outlook PC') });
      if (error) return json({ error: error.message }, 400);
      return json({ ok: true, token });
    }
    return json({ error: 'Unknown action' }, 400);
  } catch (e) {
    return json({ error: (e as Error).message }, 500);
  }
});
