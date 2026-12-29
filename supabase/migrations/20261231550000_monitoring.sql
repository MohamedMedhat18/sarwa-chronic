-- 30a (29 Dec 2026): live monitoring. Every 2 minutes the database looks at what every program already reports, keeps ONE open
-- incident per problem, tells the managers at once, and closes it by itself when the problem is really over.
-- It only reads. It never withdraws, never presses ✓, never sends anything to a member or a pharmacy.
begin;

create table if not exists public.incident (
  id         bigint generated always as identity primary key,
  key        text not null,                              -- the same problem = the same key
  kind       text not null,
  area       text not null,
  level      text not null check (level in ('warn', 'bad')),
  title      text not null,
  cause      text,
  step       text,                                       -- what to do
  case_id    bigint,
  pull_id    bigint,
  ticket     text,
  ref        text,                                       -- the row it is about (a message, a reply)
  n          int not null default 1,                     -- how many things / members
  opened_at  timestamptz not null default now(),
  last_at    timestamptz not null default now(),
  again      int not null default 0,                     -- came back within 30 minutes
  reopened_at timestamptz,
  told_at    timestamptz,                                -- in the app
  wa_at      timestamptz,                                -- on WhatsApp
  taken_by   text,
  taken_at   timestamptz,
  closed_at  timestamptz,
  closed_by  text,                                       -- a person, or 'system'
  how        text
);
create unique index if not exists incident_open on public.incident (key) where closed_at is null;
create index if not exists incident_opened on public.incident (opened_at desc);
create index if not exists incident_key on public.incident (key, id desc);
create table if not exists public.incident_wait (key text primary key, first_at timestamptz not null);   -- seen once, not sure yet
alter table public.incident enable row level security;
alter table public.incident_wait enable row level security;
revoke all on public.incident, public.incident_wait from public, anon, authenticated;
grant select on public.incident to authenticated;
drop policy if exists "managers read incidents" on public.incident;
create policy "managers read incidents" on public.incident for select using (public.is_psp_mgr());

-- the notices and the WhatsApp alerts of an incident are the managers' too: nobody else reads them or marks them as read
drop policy if exists "team reads notices" on public.dlv_notice;
create policy "team reads notices" on public.dlv_notice for select using ((select public.is_member()) and (kind <> 'incident' or (select public.is_psp_mgr())));
drop policy if exists "members read wa_outbox" on public.wa_outbox;
create policy "members read wa_outbox" on public.wa_outbox for select using ((select public.is_member()) and (coalesce(ref, '') not like 'inc:%' or (select public.is_psp_mgr())));
create or replace function public.dlv_notice_seen(p_ids bigint[]) returns int language plpgsql security definer set search_path = public as $$
declare me text; n int;
begin
  if not public.is_member() then raise exception 'Team members only'; end if;
  select name into me from profiles where id = auth.uid();
  update dlv_notice set seen_at = now(), seen_by = me where audience = 'team' and seen_at is null and id = any (coalesce(p_ids, '{}')) and (kind <> 'incident' or public.is_psp_mgr());
  get diagnostics n = row_count; return n;
end $$;

-- the setting (Admin › Pharmacy portal › Monitoring). WhatsApp is OFF until an Admin turns it on
create or replace function public.incident_cfg() returns jsonb language plpgsql stable security definer set search_path = public as $$
declare v jsonb; f int; t int;
begin
  select e.d->'value' into v from events e where e.type = 'settings' and e.d->>'section' = 'monitor' order by e.seq desc limit 1;
  v := coalesce(v, '{}'::jsonb);
  f := case when v->>'from' ~ '^\d{1,2}$' then least((v->>'from')::int, 23) else 9 end;
  t := case when v->>'to' ~ '^\d{1,2}$' then least((v->>'to')::int, 24) else 21 end;
  if t <= f then f := 9; t := 21; end if;
  return jsonb_build_object('on', coalesce(v->>'on', 'true') <> 'false', 'wa', coalesce(v->>'wa', '') = 'true', 'from', f, 'to', t,
    'people', case when jsonb_typeof(v->'people') = 'object' then v->'people' else '{}'::jsonb end);   -- {"<profile id>": "always" | "duty"}
end $$;

-- who hears it: the chosen people; nobody chosen = every active Admin and Supervisor. “duty” = only while online in the app
-- (if nobody would hear it, all the chosen ones do)
create or replace function public.incident_people(p_wa boolean) returns table (id uuid, name text, mobile text) language sql stable security definer set search_path = public as $$
  with c0 as (select incident_cfg()->'people' as pp),
  -- a chosen person who left or changed role does not count: with nobody left, it is the default again
  c as (select coalesce((select jsonb_object_agg(v.id::text, c0.pp->>v.id::text) from profiles v where v.active and v.name is not null and v.role in ('admin', 'supervisor', 'senior') and c0.pp ? v.id::text), '{}'::jsonb) as pp from c0),
  l as (select p.id, p.name, a.mobile, coalesce(c.pp->>p.id::text, 'always') as how, coalesce(s.state, '') = 'online' as here
          from profiles p cross join c left join dlv_agent_phone a on a.profile_id = p.id and a.on_wa left join agent_presence s on s.id = p.id
         where p.active and p.name is not null and p.role in ('admin', 'supervisor', 'senior')
           and case when c.pp = '{}'::jsonb then p.role in ('admin', 'supervisor') else c.pp ? p.id::text end)
  select l.id, l.name, l.mobile from l
   where not p_wa or (l.mobile is not null and (l.how = 'always' or l.here or not exists (select 1 from l x where x.mobile is not null and (x.how = 'always' or x.here))))
$$;

create or replace function public.incident_t(t timestamptz) returns text language sql stable set search_path = public as $$
  select coalesce(to_char(t at time zone 'Africa/Cairo', case when (t at time zone 'Africa/Cairo')::date = (now() at time zone 'Africa/Cairo')::date then 'HH24:MI' else 'DD/MM HH24:MI' end), 'never')
$$;
create or replace function public.incident_ts(p text) returns timestamptz language plpgsql stable set search_path = public as $$
begin return nullif(p, '')::timestamptz; exception when others then return null; end $$;
create or replace function public.incident_is_open(p_key text) returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from incident where key = p_key and closed_at is null)
$$;

-- the planned jobs of the database: when each one last ended well. Only the newest run rows are read
create or replace function public.incident_jobs(p_now timestamptz default now()) returns table (job text, ok_at timestamptz, max_age interval, state text, error text)
language plpgsql stable security definer set search_path = public as $$
begin
  if to_regclass('cron.job') is null or to_regclass('cron.job_run_details') is null then return; end if;
  return query execute $q$
    with lim(j, a) as (values ('dlv_watch', interval '12 minutes'), ('dlv_digest', '12 minutes'), ('presence_sweep', '12 minutes'), ('incident_tick', '12 minutes'), ('mail_join_retry', '35 minutes'),
      ('chronic_member_refresh', '50 minutes'), ('refill_copy', '13 hours'), ('refill_tick', '25 hours'), ('member_cost_nightly', '26 hours'), ('med_cost_nightly', '26 hours'), ('img_lib_learn', '26 hours')),
    d as (select x.jobid, x.status, x.start_time, x.return_message from cron.job_run_details x where x.runid > (select coalesce(max(runid), 0) - 12000 from cron.job_run_details)),
    g as (select d.jobid, max(d.start_time) filter (where d.status = 'succeeded') as ok, max(d.start_time) filter (where d.status = 'failed') as bad, min(d.start_time) as first from d group by d.jobid),
    al as (select min(start_time) as first from d)
    select lim.j, g.ok, lim.a, case when c.jobid is null then 'missing' when not c.active then 'off'
        when g.ok is null and coalesce(g.first, $1) > $1 - lim.a and al.first < $1 - lim.a then 'new'    -- just planned: it has not had its first turn yet
        when g.ok is null and (al.first is null or al.first > $1 - lim.a) then 'unknown'
        when coalesce(g.ok, '-infinity') < $1 - lim.a then 'late' else 'ok' end,
      case when g.bad > coalesce(g.ok, '-infinity') then (select left(e.return_message, 200) from d e where e.jobid = g.jobid and e.start_time = g.bad limit 1) end
    from lim cross join al left join cron.job c on c.jobname = lim.j left join g on g.jobid = c.jobid $q$ using p_now;
end $$;

do $$ begin
  if to_regtype('public.incident_found') is null then
    create type public.incident_found as (key text, kind text, area text, level text, wait interval, once boolean, at timestamptz, title text, cause text, step text, case_id bigint, pull_id bigint, ticket text, ref text, n int);
  end if;
end $$;

-- EVERYTHING that is wrong at this moment. once = about one row (a person's “solved” is final); otherwise a state that comes and goes.
-- A part that cannot be read says so and never closes its own open incidents (kind = 'check').
create or replace function public.incident_find(p_now timestamptz default now()) returns setof public.incident_found language plpgsql stable security definer set search_path = public as $$
declare
  wa jsonb; wc jsonb; wf jsonb; ic jsonb; ph jsonb; ml jsonb; pc jsonb; rc jsonb; mc jsonb; otp jsonb; cfg jsonb; hb timestamptz; at_ timestamptz; since timestamptz; off boolean; busy boolean; due boolean; day boolean; wa_ok boolean; k int; k2 int; t text;
  hr int := extract(hour from p_now at time zone 'Africa/Cairo')::int; f incident_found; x record;
begin
  select value into wa from portal_state where portal_state.key = 'wa_link';       select value into wc from portal_state where portal_state.key = 'wa_config';
  select value into wf from portal_state where portal_state.key = 'wa_follow';     select value into ic from portal_state where portal_state.key = 'icare_health';
  select value into ph from portal_state where portal_state.key = 'health';        select value into ml from portal_state where portal_state.key = 'mail_health';
  select value into pc from portal_state where portal_state.key = 'pc_health';     select value into rc from portal_state where portal_state.key = 'reconcile';
  select value into mc from portal_state where portal_state.key = 'mcc_reconcile'; select value into otp from portal_state where portal_state.key = 'icare_otp';
  cfg := icare_pull_cfg(); day := hr between 9 and 19;
  hb := greatest(incident_ts(wa->>'at'), incident_ts(ic->>'at'), incident_ts(ph->>'at'), incident_ts(ml->>'at'), incident_ts(pc->>'at'));
  off := hb is not null and hb < p_now - interval '10 minutes';
  select exists (select 1 from icare_pull p where p.status in ('preparing', 'waiting', 'approved', 'cancel')) into busy;
  select coalesce((cfg->>'on')::boolean, false) and exists (select 1 from icare_pull p where p.status = 'queued' and not p.dry and p.due_at < p_now + interval '5 hours') into due;

  -- 1. the Chronic PC itself: all its programs are silent. Then their own alarms are not said one by one
  if off then
    f := ('pc_off', 'pc_off', 'pc', 'bad', interval '0', false, hb, 'The Chronic PC is offline',
      'Nothing was heard from any of its programs since ' || incident_t(hb) || case when wa->'power'->>'ac' = 'false' then '. It was on battery (' || coalesce(wa->'power'->>'pct', '?') || ' %) when last seen' else '' end,
      'Turn the PC on, plug in the charger and check its internet. The programs start by themselves', null, null, null, null, 1)::incident_found; return next f;
  else
    -- 2. i-CARE
    begin
      at_ := incident_ts(ic->>'at'); since := coalesce(incident_ts(ic->>'since'), at_); f := null;
      if ic is not null then
        -- a refused sign-in is said first: its program then waits an hour on purpose (a restart would try the refused password again)
        if ic->>'state' in ('login_failed', 'no_account', 'layout_changed') and at_ > p_now - interval '75 minutes' then
          if since < p_now - interval '5 minutes' then
          f := ('icare', 'icare_signin', 'icare', 'bad', interval '3 minutes', false, since, case ic->>'state' when 'layout_changed' then 'The i-CARE screen changed' else 'i-CARE did not accept the sign-in' end,
            left(coalesce(nullif(ic->>'detail', ''), ic->>'state'), 250), case ic->>'state' when 'layout_changed' then 'The program needs an update – call support' else 'Check the i-CARE account; it tries again once an hour. Do not restart the PC for this' end, null, null, null, null, 1)::incident_found;
          end if;
        elsif at_ < p_now - interval '20 minutes' and (not busy or incident_is_open('icare')) then
          f := ('icare', 'icare_silent', 'icare', case when day or due then 'bad' else 'warn' end, interval '3 minutes', false, at_, 'The i-CARE reader stopped answering',
            'Last seen ' || incident_t(at_) || case when coalesce(ic->>'state', 'ok') <> 'ok' then ' – ' || left(coalesce(nullif(ic->>'detail', ''), ic->>'state'), 200) else '' end, 'It starts again by itself. If this stays for an hour, restart the Chronic PC', null, null, null, null, 1)::incident_found;
        elsif ic->>'state' = 'otp_needed' and since < p_now - interval '2 minutes' then
          f := ('icare', 'icare_code', 'icare', case when day or due then 'bad' else 'warn' end, interval '3 minutes', false, since, 'i-CARE asks for the verification code',
            'Signed out since ' || incident_t(since) || case when otp->>'status' in ('expired', 'failed') then ' – the last code was ' || case otp->>'status' when 'expired' then 'too old' else 'not accepted' end else '' end, 'Enter the code in the yellow bar at the top of Sarwa Chronic', null, null, null, null, 1)::incident_found;
        elsif ic->>'state' not in ('ok', 'otp_needed', 'login_failed', 'no_account', 'layout_changed') and since < p_now - interval '15 minutes' then
          f := ('icare', 'icare_down', 'icare', case when day or due then 'bad' else 'warn' end, interval '3 minutes', false, since, 'i-CARE does not open',
            'Since ' || incident_t(since) || ' – ' || left(split_part(coalesce(nullif(ic->>'detail', ''), ic->>'state'), 'Call log', 1), 160), 'It is tried again every few minutes. Open i-CARE by hand to see if the site itself is down', null, null, null, null, 1)::incident_found;
        end if;
        if f.key is not null then return next f; end if;
      end if;
    exception when others then f := ('check:icare', 'check', 'icare', 'bad', interval '5 minutes', false, p_now, 'The i-CARE check did not run', sqlerrm, 'Call support', null, null, null, null, 1)::incident_found; return next f; end;

    -- 3. WhatsApp: the link, its drops, the sending
    begin
      wa_ok := true;
      if coalesce((wc->>'on')::boolean, false) and wa->>'at' is not null then
        at_ := incident_ts(wa->>'at'); since := least(coalesce(incident_ts(wa->>'downSince'), at_), at_); wa_ok := wa->>'state' = 'ready' and at_ > p_now - interval '3 minutes';
        if not wa_ok and since < p_now - interval '5 minutes' then
          f := ('wa_link', 'wa_link', 'wa', case when since < p_now - interval '10 minutes' then 'bad' else 'warn' end, interval '0', false, since, 'The team WhatsApp is not connected',
            'Since ' || incident_t(since) || ' – ' || case when at_ < p_now - interval '3 minutes' then 'its program stopped answering' when wa->>'state' = 'qr' then 'WhatsApp asks for the QR code again' when wa->>'state' = 'stopped' then 'it was stopped on the PC' else left(coalesce(nullif(wa->>'detail', ''), wa->>'state'), 160) end,
            case when wa->>'state' = 'qr' then 'Scan the QR in Admin › WhatsApp & SMS with the team phone' else 'It connects again by itself. If it stays, open Admin › WhatsApp & SMS' end, null, null, null, null, 1)::incident_found; return next f;
        end if;
        select count(*) into k from portal_sync_log l where l.action = 'wa_state' and l.ok and l.at > p_now - interval '1 hour';
        if k >= 4 then f := ('wa_flap', 'wa_flap', 'wa', 'warn', interval '0', false, p_now, 'The team WhatsApp keeps dropping', k || ' times in the last hour', 'Check the internet and the memory of the Chronic PC', null, null, null, null, k)::incident_found; return next f; end if;
        if (wa_ok or incident_is_open('wa_loop')) and incident_ts(wa->>'readyAt') < p_now - interval '25 minutes' and incident_ts(wf->>'at') < p_now - interval '25 minutes' then
          f := ('wa_loop', 'wa_loop', 'wa', 'bad', interval '3 minutes', false, incident_ts(wf->>'at'), 'WhatsApp is connected but nothing is sent', 'It has not asked for the next message since ' || incident_t(incident_ts(wf->>'at')), 'Restart the WhatsApp program on the Chronic PC', null, null, null, null, 1)::incident_found; return next f;
        end if;
        if wa_ok or incident_is_open('wa_queue') then
          -- the offers, the reminders, the summaries and the night messages wait on purpose: not counted
          select count(*) into k from wa_outbox w where w.status = 'queued' and coalesce(w.taken_at, w.created_at) < p_now - interval '20 minutes' and coalesce(w.ref, '') not like 'inc:%'
             and coalesce(w.purpose, '') not in ('dlv_offer', 'dlv_remind', 'dlv_agent', 'dlv_digest', 'dlv_summary', 'dlv_pulled', 'dlv_sent', 'dlv_ready', 'dlv_dispensed', 'dlv_delivered', 'dlv_rating', 'followup');
          select count(*) into k2 from wa_outbox w where w.status = 'sent' and w.sent_at > p_now - interval '1 hour';
          if k > 0 then
            f := ('wa_queue', 'wa_queue', 'wa', case when k2 >= coalesce((wc->>'perHour')::int, 20) then 'warn' else 'bad' end, interval '3 minutes', false, p_now, 'WhatsApp messages are waiting too long',
              k || ' message(s) wait for more than 20 minutes' || case when k2 >= coalesce((wc->>'perHour')::int, 20) then ' – the limit of an hour is reached (' || k2 || ')' else '' end, 'They go by themselves. If the number grows, open Admin › WhatsApp & SMS', null, null, null, null, k)::incident_found; return next f;
          end if;
        end if;
      end if;
    exception when others then f := ('check:wa', 'check', 'wa', 'bad', interval '5 minutes', false, p_now, 'The WhatsApp check did not run', sqlerrm, 'Call support', null, null, null, null, 1)::incident_found; return next f; end;

    -- 4. the Portal bridge
    begin
      at_ := incident_ts(ph->>'at');
      if at_ > p_now - interval '30 days' then
        if at_ < p_now - interval '10 minutes' or ph->>'ok' = 'false' then
          f := ('portal', 'portal_down', 'portal', 'bad', interval '6 minutes', false, at_, 'The Portal is not connected',
            case when at_ < p_now - interval '10 minutes' then 'Last seen ' || incident_t(at_) else 'Checked ' || incident_t(at_) end || coalesce(' – ' || left(nullif(ph->>'error', ''), 200), ''), 'It signs in again by itself. Replies wait and are not lost', null, null, null, null, 1)::incident_found; return next f;
        else
          if incident_ts(rc->>'problem_since') < p_now - interval '10 minutes' then
            k := case when jsonb_typeof(rc->'missing') = 'array' then jsonb_array_length(rc->'missing') else 0 end;
            f := ('portal_missing', 'portal_missing', 'portal', 'bad', interval '0', false, incident_ts(rc->>'problem_since'), 'Portal requests did not become tickets', greatest(k, 1) || ' request(s), since ' || incident_t(incident_ts(rc->>'problem_since')), 'They are read again every 10 minutes. If they stay, open them on the Portal', null, null, null, null, greatest(k, 1))::incident_found; return next f;
          end if;
          -- the bridge said a fault itself and then went on (a column or a form of the Portal changed): its last words, not only “not compared”
          select min(l.at) as a, max(l.at) as b, (array_agg(l.error order by l.id desc))[1] as error into x from portal_sync_log l where l.action = 'health' and not l.ok and l.at > p_now - interval '15 minutes';
          if x.b > p_now - interval '10 minutes' and x.b - x.a >= interval '4 minutes' then
            f := ('portal_report', 'portal_report', 'portal', 'bad', interval '0', false, x.a, 'The Portal program reports a fault', left(coalesce(x.error, '?'), 250), 'If it names a column or a form, the Portal changed – call support', null, null, null, null, 1)::incident_found; return next f;
          elsif incident_ts(rc->>'at') < p_now - interval '20 minutes' and incident_ts(rc->>'problem_since') is null then
            f := ('portal_check', 'portal_check', 'portal', 'bad', interval '3 minutes', false, incident_ts(rc->>'at'), 'The Portal is not compared with the tickets', 'The last full reading was ' || incident_t(incident_ts(rc->>'at')), 'Restart the Portal program on the Chronic PC', null, null, null, null, 1)::incident_found; return next f;
          end if;
        end if;
        if jsonb_typeof(mc->'missing') = 'array' and jsonb_array_length(mc->'missing') > 0 then
          f := ('desk_missing', 'desk_missing', 'portal', 'warn', interval '12 minutes', false, p_now, 'Info Desk requests did not become tickets', jsonb_array_length(mc->'missing') || ' request(s)', 'They are read again by themselves. If they stay, open them on the Portal', null, null, null, null, jsonb_array_length(mc->'missing'))::incident_found; return next f;
        end if;
      end if;
    exception when others then f := ('check:portal', 'check', 'portal', 'bad', interval '5 minutes', false, p_now, 'The Portal check did not run', sqlerrm, 'Call support', null, null, null, null, 1)::incident_found; return next f; end;

    -- 5. the mail program
    begin
      at_ := incident_ts(ml->>'at'); since := coalesce(incident_ts(ml->>'since'), at_);
      if ml is not null and (at_ < p_now - interval '10 minutes' or coalesce(ml->>'web', '') like 'mailbox_access%' or (ml->>'state' <> 'ok' and since < p_now - interval '5 minutes')) then
        f := ('mail_pc', 'mail_pc', 'mailpc', 'bad', interval '3 minutes', false, least(at_, since), 'Email is not working',
          case when coalesce(ml->>'web', '') like 'mailbox_access%' then 'The account lost its access to the Chronic mailbox' when at_ < p_now - interval '10 minutes' then 'The mail program was last seen ' || incident_t(at_) else 'Since ' || incident_t(since) || ' – ' || left(coalesce(nullif(ml->>'detail', ''), ml->>'state'), 200) end,
          case when coalesce(ml->>'web', '') like 'mailbox_access%' then 'Ask IT to give Full Access and Send As back' else 'It tries again by itself. If it stays, look at the Chronic PC' end, null, null, null, null, 1)::incident_found; return next f;
      end if;
    exception when others then f := ('check:mailpc', 'check', 'mailpc', 'bad', interval '5 minutes', false, p_now, 'The mail check did not run', sqlerrm, 'Call support', null, null, null, null, 1)::incident_found; return next f; end;

    -- 6. the PC: battery, memory, its watchdog
    begin
      if wa->'power'->>'ac' = 'false' and incident_ts(wa->'power'->>'at') > p_now - interval '4 minutes' then
        k := coalesce((wa->'power'->>'pct')::numeric::int, 100);
        f := ('pc_power', 'pc_power', 'pc', case when k <= 25 then 'bad' else 'warn' end, interval '3 minutes', false, p_now, 'The Chronic PC is on battery', k || ' % left', 'Plug in the charger', null, null, null, null, 1)::incident_found; return next f;
      end if;
      if incident_ts(pc->>'at') > p_now - interval '10 minutes' and pc->>'low' = 'true' and incident_ts(pc->>'lowSince') < p_now - interval '4 minutes' then
        f := ('pc_memory', 'pc_memory', 'pc', 'bad', interval '0', false, incident_ts(pc->>'lowSince'), 'The memory of the Chronic PC is full', 'Since ' || incident_t(incident_ts(pc->>'lowSince')) || coalesce(' – the biggest is ' || (pc->'top'->0->>'name'), ''), 'Close big programs on that PC', null, null, null, null, 1)::incident_found; return next f;
      elsif incident_ts(pc->>'at') < p_now - interval '1 hour' then
        f := ('pc_guard', 'pc_guard', 'pc', 'warn', interval '10 minutes', false, incident_ts(pc->>'at'), 'The guard of the Chronic PC does not run', 'The program that frees a frozen bridge was last seen ' || incident_t(incident_ts(pc->>'at')), 'Start the task ChronicPcHealth on that PC (IT, if the antivirus stopped it)', null, null, null, null, 1)::incident_found; return next f;
      end if;
    exception when others then f := ('check:pc', 'check', 'pc', 'bad', interval '5 minutes', false, p_now, 'The PC check did not run', sqlerrm, 'Call support', null, null, null, null, 1)::incident_found; return next f; end;
  end if;

  -- 7. withdrawals. After ✓ nothing here is ever tried again: a person looks at i-CARE
  begin
    for x in select p.id, p.case_id, p.status, p.alert, p.code, p.error, p.due_at, p.done_at, p.taken_at, p.now_at, jsonb_array_length(case when jsonb_typeof(p.hist) = 'array' then p.hist else '[]'::jsonb end) as tries, c.id as cid from icare_pull p join dlv_case c on c.id = p.case_id
              where not p.dry and c.removed_at is null and (
                (p.status = 'done' and p.alert in ('unconfirmed', 'wrong_pharmacy', 'items_differ', 'items_changed'))
                or (p.status = 'failed' and (p.done_at > p_now - interval '7 days' or incident_is_open('pull:' || p.id || ':failed:')) and c.approval_path is null and dlv_pull_alive(c) and c.stage <> 'closed'
                    and not exists (select 1 from icare_pull q where q.case_id = p.case_id and q.id > p.id and not q.dry and q.status not in ('failed', 'cancelled')))
                or (p.status in ('preparing', 'approved', 'cancel') and p.taken_at < p_now - interval '40 minutes')
                or (p.status = 'queued' and coalesce((cfg->>'on')::boolean, false) and p.code in ('icare_down', 'net', 'pc_lost') and jsonb_array_length(case when jsonb_typeof(p.hist) = 'array' then p.hist else '[]'::jsonb end) >= 3))
              order by exists (select 1 from incident i where i.closed_at is null and i.pull_id = p.id) desc, p.id desc limit 400 loop
      f := case
        -- unsaved = ✓ was pressed and i-CARE signed out: never “nothing was approved”
        when x.status = 'done' or x.code = 'unsaved' then ('pull:' || x.id || ':' || x.status || ':' || coalesce(x.alert, ''), 'pull_check', 'pull', 'bad', interval '0', true, x.done_at, case coalesce(x.alert, 'unconfirmed') when 'unconfirmed' then 'Not sure the approval was made' when 'wrong_pharmacy' then 'The approval is on the wrong pharmacy' when 'items_differ' then 'i-CARE approved something else' else 'The items changed after ✓' end,
          left(coalesce(x.error, 'After ✓ was pressed'), 250), 'Open the case and look at the i-CARE Snapshot before anything else – never ask again first', x.case_id, x.id, null, null, 1)::incident_found
        when x.status = 'failed' then ('pull:' || x.id || ':failed:', 'pull_failed', 'pull', 'bad', interval '0', true, x.done_at, 'The i-CARE withdrawal failed', left(coalesce(x.error, x.code, '?'), 250), 'Nothing was approved. Open the case, then press “Try again”', x.case_id, x.id, null, null, 1)::incident_found
        when x.status = 'queued' then ('pull_try:' || x.id, 'pull_tries', 'pull', 'warn', interval '0', false, p_now, 'A withdrawal keeps stopping', x.tries || ' tries – ' || left(coalesce(x.error, x.code), 200), 'Next try ' || incident_t(x.due_at) || ', by itself', x.case_id, x.id, null, null, 1)::incident_found
        else ('pull_stuck:' || x.id, 'pull_stuck', 'pull', 'bad', interval '0', false, x.taken_at, 'A withdrawal is stuck', 'It has not moved since ' || incident_t(x.taken_at), 'Look at the i-CARE Snapshot; do not ask again before that', x.case_id, x.id, null, null, 1)::incident_found end;
      return next f;
    end loop;
    -- the line of withdrawals does not move although i-CARE is open: ONE problem, however many wait (one at a time with 10 minutes for the ✓ is normal)
    select count(*) as n, min(p.due_at) as due, min(p.case_id) as case_id, min(p.id) as pid into x from icare_pull p where p.status = 'queued' and not p.dry and p.due_at < p_now - interval '30 minutes';
    if x.n > 0 and coalesce((cfg->>'on')::boolean, false)
       and (incident_is_open('pull_late') or (not off and ic->>'state' = 'ok' and incident_ts(ic->>'at') > p_now - interval '20 minutes'
         and (select count(*) from icare_pull q where q.status = 'done' and q.done_at >= ((p_now at time zone 'Africa/Cairo')::date)::timestamp at time zone 'Africa/Cairo') < greatest(1, least(500, coalesce((cfg->>'cap')::int, 150)))))
       and coalesce((select greatest(max(q.taken_at), max(q.done_at)) from icare_pull q), '-infinity') < p_now - interval '30 minutes' then
      f := ('pull_late', 'pull_late', 'pull', 'bad', interval '5 minutes', false, x.due, 'A withdrawal did not start', x.n || ' waiting, planned since ' || incident_t(x.due) || case when coalesce((cfg->>'dry')::boolean, true) then ' – the withdrawal is on “dry run”' else '' end, 'Restart the i-CARE program on the Chronic PC', case when x.n = 1 then x.case_id end, case when x.n = 1 then x.pid end, null, null, x.n)::incident_found; return next f;
    end if;
  exception when others then f := ('check:pull', 'check', 'pull', 'bad', interval '5 minutes', false, p_now, 'The withdrawals check did not run', sqlerrm, 'Call support', null, null, null, null, 1)::incident_found; return next f; end;

  -- 8. WhatsApp messages that did not arrive (the automatic second try is over). A wrong number alone is a warning
  begin
    for x in select w.id, w.purpose, w.error, w.ticket, w.ref, coalesce(w.taken_at, w.created_at) as at, 'wa:' || w.id || ':' || extract(epoch from coalesce(w.taken_at, w.created_at))::bigint as key from wa_outbox w
              where w.status = 'failed' and (w.created_at > p_now - interval '24 hours' or incident_is_open('wa:' || w.id || ':' || extract(epoch from coalesce(w.taken_at, w.created_at))::bigint)) and coalesce(w.taken_at, w.created_at) < p_now - interval '15 minutes' and coalesce(w.ref, '') not like 'inc:%' and coalesce(w.kind, '') <> 'test' and coalesce(w.ref, '') !~ ':offer@'   -- a newer offer took its place
                and (w.resent > 0 or coalesce(w.ref, '') !~ '^dlv[gadlm]?:' or w.error ~* '^(not sent|no answer from the PC|not a|group no longer)' or coalesce(w.taken_at, w.created_at) < p_now - interval '30 minutes') order by exists (select 1 from incident i where i.closed_at is null and i.kind = 'msg_failed' and i.ref = w.id::text) desc, w.id desc limit 400 loop
      f := (x.key, 'msg_failed', 'msg', case when x.error ~* 'not on WhatsApp' then 'warn' else 'bad' end, interval '0', true, x.at, 'A WhatsApp message was not delivered', coalesce(x.purpose, 'message') || ' – ' || left(coalesce(x.error, '?'), 200),
        case when x.error ~* 'not on WhatsApp' then 'Correct the mobile, or call' when x.error ~* 'no answer from the PC' then 'It may have been sent: look at the chat first' else 'Send it again, or call' end, substring(x.ref from '^dlv:(\d+)')::bigint, null, x.ticket, x.id::text, 1)::incident_found; return next f;
    end loop;
    select count(*) into k from wa_outbox w where w.status = 'sending' and w.taken_at < p_now - interval '25 minutes';
    if k > 0 and (not off and coalesce(wa_ok, true) or incident_is_open('wa_sending')) then f := ('wa_sending', 'wa_sending', 'msg', 'bad', interval '3 minutes', false, p_now, 'WhatsApp messages without an answer', k || ' message(s) were taken and nothing came back', 'Look at the chats before sending again', null, null, null, null, k)::incident_found; return next f; end if;
  exception when others then f := ('check:msg', 'check', 'msg', 'bad', interval '5 minutes', false, p_now, 'The messages check did not run', sqlerrm, 'Call support', null, null, null, null, 1)::incident_found; return next f; end;

  -- 9. replies to the Portal, and their files
  begin
    for x in select o.id, o.ticket, o.status, o.error, o.created_at, o.http_code, 'reply:' || o.id || ':' || extract(epoch from coalesce(o.waiting_since, o.created_at))::bigint as key from portal_outbox o
              where o.status in ('error', 'dead', 'conflict') and (o.created_at > p_now - interval '7 days' or incident_is_open('reply:' || o.id || ':' || extract(epoch from coalesce(o.waiting_since, o.created_at))::bigint)) and o.created_at < p_now - interval '8 minutes' order by exists (select 1 from incident i where i.closed_at is null and i.kind = 'reply_failed' and i.ref = o.id) desc, o.created_at desc limit 400 loop
      f := (x.key, 'reply_failed', 'reply', case when x.status = 'conflict' then 'warn' else 'bad' end, interval '0', true, x.created_at, case when x.status = 'conflict' then 'The request changed on the Portal before our reply' else 'A reply did not reach the Portal' end, left(coalesce(x.error, x.http_code::text, x.status), 250), 'Open the ticket: “Try again”, or “Mark as resolved” after looking on the Portal', null, null, x.ticket, x.id, 1)::incident_found; return next f;
    end loop;
    for x in select o.id, o.ticket, o.sent_at from portal_outbox o
              where o.status = 'sent' and (o.sent_at > p_now - interval '2 days' or incident_is_open('files:' || o.id)) and jsonb_typeof(o.result #> '{files,missing}') = 'array' and jsonb_array_length(o.result #> '{files,missing}') > 0
                -- a later reply that carried the same file(s) and all of them arrived
                and not exists (select 1 from portal_outbox n where n.ticket = o.ticket and n.status = 'sent' and n.sent_at > o.sent_at and n.result #>> '{files,checked}' = 'true' and coalesce(n.result #> '{files,missing}', '[]'::jsonb) = '[]'::jsonb
                  and jsonb_typeof(n.job->'attachmentNames') = 'array' and n.job->'attachmentNames' @> (o.result #> '{files,missing}')) order by incident_is_open('files:' || o.id) desc, o.sent_at desc limit 300 loop
      f := ('files:' || x.id, 'reply_files', 'reply', 'bad', interval '0', true, x.sent_at, 'A Portal reply went without its file', 'The reply was saved and the file was not', 'Open the ticket and press “Send the missing file(s)”', null, null, x.ticket, x.id, 1)::incident_found; return next f;
    end loop;
    select count(*) into k from portal_outbox o where o.status in ('queued', 'sending') and o.created_at < p_now - interval '20 minutes';
    if k > 0 and (incident_is_open('reply_queue') or not off and ph->>'ok' = 'true' and incident_ts(ph->>'at') > p_now - interval '10 minutes') then f := ('reply_queue', 'reply_queue', 'reply', 'bad', interval '3 minutes', false, p_now, 'Portal replies are waiting too long', k || ' reply(ies) wait for more than 20 minutes', 'They go by themselves. If the number grows, look at the Chronic PC', null, null, null, null, k)::incident_found; return next f; end if;
  exception when others then f := ('check:reply', 'check', 'reply', 'bad', interval '5 minutes', false, p_now, 'The Portal replies check did not run', sqlerrm, 'Call support', null, null, null, null, 1)::incident_found; return next f; end;

  -- 10. emails out and in
  begin
    for x in select o.id, o.ticket, o.error, o.created_at from outbox o where o.status = 'error' and (o.created_at > p_now - interval '24 hours' or incident_is_open('mail:' || o.id))
              -- over only when THIS email went: its own “Try again” (<id>_t2), or the same text to the same people. Another mail of the ticket is not that
              and not exists (select 1 from outbox n where n.id <> o.id and n.created_at > o.created_at and (n.status in ('sent', 'error') and regexp_replace(n.id, '_t\d+$', '') = regexp_replace(o.id, '_t\d+$', '')
                or n.status = 'sent' and n.ticket is not distinct from o.ticket and n.job->>'to' = o.job->>'to' and n.job->>'subject' = o.job->>'subject')) order by incident_is_open('mail:' || o.id) desc, o.created_at desc limit 300 loop
      f := ('mail:' || x.id, 'mail_failed', 'mail', 'bad', interval '0', true, x.created_at, 'An email was not sent', left(coalesce(x.error, '?'), 250), 'Open the ticket and press “Try again”', null, null, x.ticket, x.id, 1)::incident_found; return next f;
    end loop;
    if incident_is_open('mail_queue') or not off and ml->>'state' = 'ok' and incident_ts(ml->>'at') > p_now - interval '10 minutes' then
      select count(*) into k from outbox o where o.status = 'queued' and greatest(o.created_at, coalesce(incident_ts(o.job->>'sendAt'), o.created_at)) < p_now - interval '15 minutes';
      if k > 0 then f := ('mail_queue', 'mail_queue', 'mail', 'bad', interval '3 minutes', false, p_now, 'Emails are waiting too long', k || ' email(s) wait for more than 15 minutes', 'They go by themselves. If the number grows, look at the Chronic PC', null, null, null, null, k)::incident_found; return next f; end if;
    end if;
    -- emails are taken in only by an open app: a night without anybody is normal, so the wait is counted from 09:00
    select count(*), count(*) filter (where m.status = 'error' or greatest(m.created_at, ((p_now at time zone 'Africa/Cairo')::date + time '09:00') at time zone 'Africa/Cairo') < p_now - interval '30 minutes') into k, k2 from mail_inbox m where m.created_at > p_now - interval '7 days' and ((m.status in ('new', 'claimed') and m.created_at < p_now - interval '20 minutes') or (m.status = 'error' and m.created_at < p_now - interval '10 minutes' and not (m.error like 'Not added to %' and m.created_at > p_now - interval '2 hours')));
    if k > 0 then f := ('mail_in', 'mail_in', 'mail', case when day and k2 > 0 then 'bad' else 'warn' end, interval '3 minutes', false, p_now, 'Emails did not become tickets', k || ' email(s). They are taken in only while someone has Sarwa Chronic open', 'Open Sarwa Chronic; if they stay, open the list of failed emails', null, null, null, null, k)::incident_found; return next f; end if;
  exception when others then f := ('check:mail', 'check', 'mail', 'bad', interval '5 minutes', false, p_now, 'The emails check did not run', sqlerrm, 'Call support', null, null, null, null, 1)::incident_found; return next f; end;

  -- 11. the planned jobs, and a part of a job that said it could not finish
  begin
    for x in select * from incident_jobs(p_now) j where j.state in ('missing', 'off', 'late') loop
      f := ('job:' || x.job, 'job', 'job', 'bad', interval '3 minutes', false, coalesce(x.ok_at, p_now), 'A planned job did not run on time', x.job || case x.state when 'missing' then ' is not planned any more' when 'off' then ' is switched off' else ' – last good run ' || incident_t(x.ok_at) end || coalesce(' – ' || x.error, ''), 'It is tried again at its next time. If it stays, call support', null, null, null, x.job, 1)::incident_found; return next f;
    end loop;
    for x in select d.once_key, max(d.at) as at, max(d.title) as title, max(d.body) as body from dlv_notice d where d.kind = 'automation_error' and d.at > p_now - interval '1 day' group by d.once_key loop
      f := ('auto:' || coalesce(x.once_key, '?'), 'automation', 'job', 'bad', interval '0', true, x.at, coalesce(x.title, 'An automatic job stopped'), left(coalesce(x.body, ''), 250), 'It is tried again by itself. Close this when it works; if it comes back tomorrow, call support', null, null, null, null, 1)::incident_found; return next f;
    end loop;
  exception when others then f := ('check:job', 'check', 'job', 'bad', interval '5 minutes', false, p_now, 'The planned jobs check did not run', sqlerrm, 'Call support', null, null, null, null, 1)::incident_found; return next f; end;

  -- 12. the member list and the GlobeMed file: a warning only (a day without a new file looks the same)
  begin
    select s.last_at as last, incident_ts(s.file->>'at') as fat, coalesce(s.file->>'check_bad', '0') as bad into x from chronic_member_state s where s.id = 1;
    if found and x.last < p_now - interval '30 hours' then f := ('members', 'members', 'data', 'warn', interval '0', false, x.last, 'The member list was not refreshed', 'Last time ' || incident_t(x.last), 'Check that the GlobeMed file is saved and the Chronic PC is on', null, null, null, null, 1)::incident_found; return next f; end if;
    if found and x.fat < p_now - interval '36 hours' then f := ('globemed', 'globemed', 'data', 'warn', interval '0', false, x.fat, 'No new GlobeMed file', 'The last one came ' || incident_t(x.fat), 'Save the new export in its folder', null, null, null, null, 1)::incident_found; return next f; end if;
  exception when others then f := ('check:data', 'check', 'data', 'bad', interval '5 minutes', false, p_now, 'The member list check did not run', sqlerrm, 'Call support', null, null, null, null, 1)::incident_found; return next f; end;
end $$;

-- the short Arabic line of the WhatsApp alert (nothing about the member: only the case or ticket number)
create or replace function public.incident_ar(p_kind text) returns text language sql immutable set search_path = public as $$
  select case p_kind
    when 'pc_off' then 'جهاز الـ Chronic فاصل – شغّله ووصّل الشاحن والنت' when 'pc_power' then 'جهاز الـ Chronic شغال على البطارية – وصّل الشاحن' when 'pc_memory' then 'ذاكرة جهاز الـ Chronic مليانة – اقفل البرامج الكبيرة'
    when 'icare_silent' then 'برنامج i-CARE مش بيرد' when 'icare_code' then 'i-CARE عايز كود التحقق – اكتبه في الشريط الأصفر' when 'icare_signin' then 'i-CARE رفض الدخول أو شاشته اتغيرت' when 'icare_down' then 'موقع i-CARE مش بيفتح'
    when 'wa_link' then 'واتساب الفريق كان فاصل' when 'wa_loop' then 'واتساب متصل بس مش بيبعت' when 'wa_queue' then 'رسايل واتساب مستنية بقالها كتير' when 'wa_sending' then 'رسايل واتساب من غير رد – راجع المحادثات قبل الإعادة' when 'msg_failed' then 'رسالة واتساب ما وصلتش'
    when 'portal_down' then 'الـ Portal مش متصل' when 'portal_report' then 'برنامج الـ Portal بيبلّغ عن عطل' when 'portal_missing' then 'طلبات على الـ Portal ما بقتش تذاكر' when 'portal_check' then 'مقارنة الـ Portal بالتذاكر واقفة' when 'desk_missing' then 'طلبات Info Desk ما بقتش تذاكر'
    when 'reply_failed' then 'رد ما وصلش للـ Portal' when 'reply_files' then 'رد راح للـ Portal من غير الملف' when 'reply_queue' then 'ردود الـ Portal مستنية بقالها كتير'
    when 'mail_pc' then 'الإيميل واقف' when 'mail_failed' then 'إيميل ما اتبعتش' when 'mail_queue' then 'إيميلات مستنية بقالها كتير' when 'mail_in' then 'إيميلات وصلت وما بقتش تذاكر'
    when 'pull_failed' then 'صرف الموافقة من i-CARE فشل – ما اتوافقش على حاجة' when 'pull_check' then 'موافقة محتاجة مراجعة في i-CARE Snapshot قبل أي حاجة' when 'pull_late' then 'صرف موافقة ما بدأش في ميعاده' when 'pull_stuck' then 'صرف موافقة واقف – راجع الـ Snapshot'
    when 'job' then 'شغلانة مجدولة ما اشتغلتش في ميعادها' when 'automation' then 'شغلانة أوتوماتيك وقفت' when 'check' then 'جزء من المراقبة نفسها مش شغال' else 'مشكلة في النظام' end
$$;

create or replace function public.incident_tick(p_now timestamptz default now()) returns jsonb language plpgsql security definer set search_path = public as $$
declare cfg jsonb := incident_cfg(); l incident_found[]; f incident_found; o incident; bl text[]; many text[]; x record; p record; n_new int := 0; n_closed int := 0; n_app int := 0; n_wa int := 0; shown int := 0; hr int := extract(hour from p_now at time zone 'Africa/Cairo')::int; t text; ids bigint[]; night boolean; pc_is_off boolean; g int;
begin
  if not pg_try_advisory_xact_lock(hashtext('incident_tick')) then return jsonb_build_object('busy', true); end if;
  if not ((cfg->>'on')::boolean and (cfg->>'wa')::boolean) then   -- switched off: what still waits does not go either
    update wa_outbox set status = 'cancelled', error = 'the alerts were switched off' where status = 'queued' and ref like 'inc:%';
  end if;
  if not (cfg->>'on')::boolean then
    insert into portal_state (key, value, updated_at) values ('monitor', jsonb_build_object('at', p_now, 'on', false), p_now) on conflict (key) do update set value = excluded.value, updated_at = excluded.updated_at;
    return jsonb_build_object('off', true);
  end if;
  select array_agg(z) into l from incident_find(p_now) z; l := coalesce(l, '{}');
  select coalesce(array_agg(z.area), '{}') into bl from unnest(l) z where z.kind = 'check';           -- these parts could not be read now
  select coalesce(bool_or(z.kind = 'pc_off'), false) into pc_is_off from unnest(l) z;
  -- the same trouble for more than one member within an hour is never a small thing
  select coalesce(array_agg(q.kind), '{}') into many from (select z.kind from unnest(l) z where z.once and z.at > p_now - interval '1 hour' group by z.kind having count(distinct coalesce(z.case_id::text, z.ticket, z.key)) > 1) q;
  delete from incident_wait w where not exists (select 1 from unnest(l) z where z.key = w.key);

  foreach f in array l loop
    if f.kind = any (many) and f.at > p_now - interval '1 hour' then f.level := 'bad'; end if;
    select * into o from incident i where i.key = f.key and i.closed_at is null;
    if found then
      update incident set last_at = p_now, kind = f.kind, title = f.title, cause = f.cause, step = f.step, n = f.n, level = case when level = 'bad' then 'bad' else f.level end where id = o.id; continue;
    end if;
    select * into o from incident i where i.key = f.key order by i.id desc limit 1;
    if found and o.closed_by <> 'system' and o.how is distinct from 'Sent again' and (f.once or o.closed_at > p_now - interval '1 hour') then continue; end if;   -- a person said it is solved (a message sent again that failed again is NOT solved)
    insert into incident_wait (key, first_at) values (f.key, p_now) on conflict (key) do nothing;
    if (select w.first_at from incident_wait w where w.key = f.key) + f.wait > p_now then continue; end if;
    if o.id is not null and o.closed_by = 'system' and o.closed_at > p_now - interval '30 minutes' then   -- it came back: the same incident, not a new alarm
      update incident set closed_at = null, closed_by = null, how = null, again = again + 1, reopened_at = p_now, last_at = p_now, kind = f.kind, title = f.title, cause = f.cause, step = f.step, n = f.n, level = case when level = 'bad' then 'bad' else f.level end where id = o.id;
    else
      insert into incident (key, kind, area, level, title, cause, step, case_id, pull_id, ticket, ref, n, opened_at, last_at) values (f.key, f.kind, f.area, f.level, left(f.title, 200), left(f.cause, 600), left(f.step, 300), f.case_id, f.pull_id, f.ticket, f.ref, f.n, p_now, p_now);
    end if;
    n_new := n_new + 1;
  end loop;

  -- over: it is not found any more, and its part could be read
  for x in select i.id, i.area, i.taken_by, i.kind, i.ref, i.pull_id from incident i where i.closed_at is null and not (i.area = any (bl) and i.kind <> 'check') and not exists (select 1 from unnest(l) z where z.key = i.key) loop
    update incident set closed_at = p_now, closed_by = 'system', how = case when pc_is_off and x.area in ('icare', 'wa', 'portal', 'mailpc', 'pc') and x.kind <> 'pc_off' then 'Now part of “The Chronic PC is offline”'
      when x.ref is not null and x.area <> 'job' or x.area = 'pull' and x.pull_id is not null then 'Solved or tried again on its own page' || case when x.taken_by is not null then ' (' || x.taken_by || ' was on it)' else '' end
      when x.kind = 'automation' then 'Not seen again for a day'
      when x.taken_by is not null then 'Works again (' || x.taken_by || ' was on it)' else 'Works again by itself' end where id = x.id;
    update dlv_notice set seen_at = p_now, seen_by = '(no longer waiting)' where kind = 'incident' and seen_at is null and once_key like 'inc:' || x.id || ':%'; n_closed := n_closed + 1;
  end loop;

  -- in the app, at once: one line per person; more than five together = one line for the rest
  select array_agg(i.id order by i.id) into ids from incident i where i.closed_at is null and i.level = 'bad'
     and (i.told_at is null or i.reopened_at > i.told_at and i.reopened_at < p_now - interval '10 minutes' and i.told_at < p_now - interval '30 minutes');   -- it came back and stays: told again
  if ids is not null and exists (select 1 from incident_people(false)) then
    for p in select * from incident_people(false) loop
      insert into dlv_notice (audience, agent, kind, level, title, body, once_key)
      select 'team', p.name, 'incident', 'bad', '🚨 ' || left(i.title, 180) || case when i.case_id is not null then ' (case #' || i.case_id || ')' when i.ticket is not null then ' (' || i.ticket || ')' else '' end, left(coalesce(i.cause || E'\n', '') || '→ ' || coalesce(i.step, ''), 1000), 'inc:' || i.id || ':' || i.again || ':' || p.id
        from incident i where i.id = any (ids[1:5]) on conflict (once_key) do nothing;
      get diagnostics g = row_count; n_app := n_app + g;
      if cardinality(ids) > 5 then
        insert into dlv_notice (audience, agent, kind, level, title, body, once_key) values ('team', p.name, 'incident', 'bad', '🚨 ' || (cardinality(ids) - 5) || ' more problems', 'Dashboard › System health shows them all', 'inc:' || ids[6] || ':more:' || to_char(p_now, 'YYYYMMDDHH24MI') || ':' || p.id) on conflict (once_key) do nothing;
      end if;
    end loop;
    update incident set told_at = p_now where id = any (ids);
  end if;

  -- on WhatsApp (the switch, the hours, at most one message in 10 minutes). At night only what cannot wait for the morning
  update wa_outbox w set status = 'cancelled', error = 'the problem is over' where w.status = 'queued' and w.ref like 'inc:%' and not exists (select 1 from incident i where i.closed_at is null and w.doc->'incidents' @> to_jsonb(i.id));
  -- an alert that could not leave in 30 minutes is old: one new message with everything that is still open takes its place
  update wa_outbox w set status = 'cancelled', error = 'too late – a new one is written' where w.status = 'queued' and w.ref like 'inc:%' and w.created_at < p_now - interval '30 minutes';
  update incident i set wa_at = null where i.closed_at is null and i.wa_at is not null
    and exists (select 1 from wa_outbox w where w.ref like 'inc:%' and w.doc->'incidents' @> to_jsonb(i.id))
    and not exists (select 1 from wa_outbox w where w.ref like 'inc:%' and w.doc->'incidents' @> to_jsonb(i.id) and (w.status in ('queued', 'sending', 'sent') or w.error ~* 'no answer from the PC|not on WhatsApp'))
    and (select count(distinct w.created_at) from wa_outbox w where w.ref like 'inc:%' and w.doc->'incidents' @> to_jsonb(i.id) and w.status = 'failed' and w.created_at > p_now - interval '1 hour') < 3;
  -- only while the link is up (nothing piles up during an outage) and the team's WhatsApp is not switched off
  if (cfg->>'wa')::boolean and exists (select 1 from portal_state s where s.key = 'wa_config' and s.value->>'on' = 'true')
     and exists (select 1 from portal_state s where s.key = 'wa_link' and s.value->>'state' = 'ready' and incident_ts(s.value->>'at') > p_now - interval '3 minutes')
     and coalesce((select e.d->'value'->>'on' from events e where e.type = 'settings' and e.d->>'section' = 'dlvAgentWa' order by e.seq desc limit 1), 'true') <> 'false' and coalesce(greatest((select max(i.wa_at) from incident i), (select max(w.created_at) from wa_outbox w where w.ref like 'inc:%')), '-infinity') <= p_now - interval '10 minutes' then
    night := not (hr >= (cfg->>'from')::int and hr < (cfg->>'to')::int);
    select array_agg(i.id order by i.id) into ids from incident i where i.closed_at is null and i.level = 'bad' and (i.wa_at is null or i.reopened_at > i.wa_at and i.reopened_at < p_now - interval '10 minutes' and i.wa_at < p_now - interval '30 minutes')
       and (not night or i.kind = 'pc_power' or i.area = 'icare' and exists (select 1 from icare_pull q where q.status = 'queued' and not q.dry and q.due_at < p_now + interval '5 hours'));
    if ids is not null then
      t := '🚨 تنبيه من النظام – Sarwa Chronic';
      for x in select i.kind, count(*) as n, min(i.case_id) as c, min(i.ticket) as tk, max(i.cause) as cause, count(distinct coalesce(i.case_id::text, i.ticket)) as mem from incident i where i.id = any (ids) group by i.kind order by min(i.id) loop
        shown := shown + 1; if shown > 8 then continue; end if;
        t := t || E'\n\n🔴 ' || incident_ar(x.kind) || case when x.n > 1 then ' (' || x.n || ')' when x.c is not null then ' – حالة #' || x.c when x.tk is not null then ' – ' || x.tk else '' end
          || case when x.n = 1 and x.cause is not null then E'\nالسبب: ' || left(x.cause, 160) else '' end
          || case when x.n = 1 and x.c is not null then E'\nافتح الحالة: https://mohamedmedhat18.github.io/sarwa-chronic/#/delivery?tab=board&case=' || x.c else '' end;
      end loop;
      if shown > 8 then t := t || E'\n\n+ ' || (shown - 8) || ' أنواع تانية'; end if;
      t := t || E'\n\nكل المشاكل والحلول: https://mohamedmedhat18.github.io/sarwa-chronic/#/delivery?tab=dash&dv=health';
      insert into wa_outbox (kind, purpose, ref, chat_id, chat_name, text, doc, created_by_name, auto, created_at)
      select 'team', 'dlv_agent_now', 'inc:' || ids[1] || ':' || to_char(p_now, 'YYYYMMDDHH24MI') || ':' || q.id, '20' || substr(q.mobile, 2) || '@c.us', 'agent ' || q.name, t, jsonb_build_object('agent', q.name, 'what', 'incident', 'incidents', to_jsonb(ids)), 'monitoring', true, p_now
        from incident_people(true) q on conflict do nothing;
      get diagnostics n_wa = row_count;
      if n_wa > 0 then update incident set wa_at = p_now where id = any (ids); end if;
    end if;
  end if;
  insert into portal_state (key, value, updated_at) values ('monitor', jsonb_build_object('at', p_now, 'on', true, 'open', (select count(*) from incident where closed_at is null), 'bad', (select count(*) from incident where closed_at is null and level = 'bad')), p_now)
    on conflict (key) do update set value = excluded.value, updated_at = excluded.updated_at;
  return jsonb_build_object('found', cardinality(l), 'new', n_new, 'closed', n_closed, 'app', n_app, 'wa', n_wa);
end $$;

-- the few numbers behind the red chip at the top (managers only; null for the others)
create or replace function public.incident_now() returns jsonb language sql stable security definer set search_path = public as $$
  select case when is_psp_mgr() then coalesce((select value from portal_state where key = 'monitor'), '{}'::jsonb) || jsonb_build_object('now', now()) end
$$;

-- the health panel: the state of every program, in one read
create or replace function public.incident_health() returns jsonb language plpgsql stable security definer set search_path = public as $$
declare s jsonb; wa jsonb;
begin
  if not is_psp_mgr() then raise exception 'An Admin, a Supervisor or a Senior opens this page'; end if;
  select coalesce(jsonb_object_agg(key, value), '{}'::jsonb) into s from portal_state where key in ('monitor', 'wa_link', 'wa_config', 'icare_health', 'health', 'mail_health', 'pc_health', 'reconcile');
  wa := s->'wa_link';
  return jsonb_build_object('monitor', s->'monitor', 'cfg', incident_cfg(), 'now', now(),
    'pc', jsonb_build_object('at', greatest(incident_ts(wa->>'at'), incident_ts(s->'icare_health'->>'at'), incident_ts(s->'health'->>'at'), incident_ts(s->'mail_health'->>'at'), incident_ts(s->'pc_health'->>'at')), 'power', wa->'power', 'guard', s->'pc_health'->>'at', 'low', s->'pc_health'->>'low'),
    'wa', jsonb_build_object('on', s->'wa_config'->>'on' = 'true', 'state', wa->>'state', 'at', wa->>'at', 'down', wa->>'downSince',
      'errors', (select count(*) from wa_outbox w where w.status = 'failed' and coalesce(w.taken_at, w.created_at) > now() - interval '1 hour'), 'sent', (select count(*) from wa_outbox w where w.status = 'sent' and w.sent_at > now() - interval '1 hour'),
      'waiting', (select count(*) from wa_outbox w where w.status in ('queued', 'sending')), 'last', (select max(w.sent_at) from wa_outbox w where w.status = 'sent')),
    'icare', jsonb_build_object('state', s->'icare_health'->>'state', 'at', s->'icare_health'->>'at', 'since', s->'icare_health'->>'since',
      'pull', (select max(p.done_at) from icare_pull p where p.status = 'done' and not p.dry and p.alert is null), 'today', (select count(*) from icare_pull p where p.status = 'done' and not p.dry and p.alert is null and p.done_at > date_trunc('day', now() at time zone 'Africa/Cairo') at time zone 'Africa/Cairo'),
      'next', (select min(p.due_at) from icare_pull p where p.status = 'queued' and not p.dry)),
    'portal', jsonb_build_object('ok', s->'health'->>'ok' = 'true', 'at', s->'health'->>'at', 'read', s->'reconcile'->>'at', 'last', (select max(o.sent_at) from portal_outbox o where o.status = 'sent'), 'waiting', (select count(*) from portal_outbox o where o.status in ('queued', 'sending'))),
    'mail', jsonb_build_object('state', s->'mail_health'->>'state', 'at', s->'mail_health'->>'at', 'web', coalesce(s->'mail_health'->>'web', ''), 'last', (select max(o.sent_at) from outbox o where o.status = 'sent' and o.sent_at > now() - interval '7 days'), 'waiting', (select count(*) from outbox o where o.status in ('queued', 'sending'))),
    'jobs', (select jsonb_agg(jsonb_build_object('job', j.job, 'ok', j.ok_at, 'state', j.state) order by j.job) from incident_jobs() j));
end $$;

create or replace function public.incident_take(p_id bigint) returns jsonb language plpgsql security definer set search_path = public as $$
declare me text; o incident;
begin
  if not is_psp_mgr() then raise exception 'An Admin, a Supervisor or a Senior does this'; end if;
  select name into me from profiles where id = auth.uid();
  update incident set taken_by = me, taken_at = now() where id = p_id and closed_at is null returning * into o;
  if o.id is null then raise exception 'It is closed already'; end if;
  return to_jsonb(o);
end $$;

create or replace function public.incident_close(p_id bigint, p_how text) returns jsonb language plpgsql security definer set search_path = public as $$
declare me text; o incident;
begin
  if not is_psp_mgr() then raise exception 'An Admin, a Supervisor or a Senior does this'; end if;
  if length(btrim(coalesce(p_how, ''))) < 3 then raise exception 'Write how it was solved'; end if;
  select name into me from profiles where id = auth.uid();
  update incident set closed_at = now(), closed_by = coalesce(me, 'a manager'), how = left(btrim(p_how), 500), taken_by = coalesce(taken_by, me) where id = p_id and closed_at is null returning * into o;
  if o.id is null then raise exception 'It is closed already'; end if;
  update dlv_notice set seen_at = now(), seen_by = me where kind = 'incident' and seen_at is null and once_key like 'inc:' || p_id || ':%';
  return to_jsonb(o);
end $$;

-- “Send again” of ONE failed message: only what surely did not go, is still about an open case, is of the last day, and once
create or replace function public.incident_retry(p_id bigint) returns jsonb language plpgsql security definer set search_path = public as $$
declare me text; o incident; w wa_outbox; c dlv_case;
begin
  if not is_psp_mgr() then raise exception 'An Admin, a Supervisor or a Senior does this'; end if;
  select name into me from profiles where id = auth.uid();
  select * into o from incident where id = p_id and closed_at is null for update;
  if o.id is null then raise exception 'It is closed already'; end if;
  if o.kind <> 'msg_failed' or o.ref !~ '^\d+$' then raise exception 'This one is solved from its own case or ticket'; end if;
  select * into w from wa_outbox where id = o.ref::bigint for update;
  if w.id is null or w.status <> 'failed' then raise exception 'The message is not waiting for a retry any more'; end if;
  if coalesce(w.ref, '') !~ '^dlv:\d+' then raise exception 'Send it again from its own page'; end if;
  if exists (select 1 from incident i where i.ref = o.ref and i.kind = 'msg_failed' and i.id <> o.id and i.how = 'Sent again') then raise exception 'It was sent again once already – call, or write from the case'; end if;
  if w.ref ~ ':offer@' then raise exception 'A newer offer was made for this case'; end if;
  if w.error ~* 'no answer from the PC|may have been sent' then raise exception 'It may have been sent already – look at the chat'; end if;
  if w.error ~* 'not on WhatsApp|not in this group|not a |group no longer|^not sent' then raise exception 'It would fail again – correct the number or the group first'; end if;
  if w.created_at < now() - interval '24 hours' then raise exception 'It is older than a day – write to the member from the case'; end if;
  select * into c from dlv_case where id = substring(w.ref from '^dlv:(\d+)')::bigint;
  if c.id is null or c.removed_at is not null or c.stage in ('cancelled', 'not_needed', 'closed') then raise exception 'The case is closed – the message is old'; end if;
  -- the mobile was corrected meanwhile: the member's medicines never go to the old number
  if w.kind = 'member' and not coalesce(dlv_test_card(c.member), false) and right(regexp_replace(w.chat_id, '\D', '', 'g'), 10) is distinct from right(dlv_member_to(c), 10) then raise exception 'The mobile of the case is not the one of this message – send it again from the case'; end if;
  update wa_outbox set status = 'queued', tries = 0, resent = 1, taken_at = null, error = 'sent again by ' || coalesce(me, '?') || ': ' || left(coalesce(w.error, ''), 150) where id = w.id;
  update incident set closed_at = now(), closed_by = coalesce(me, 'a manager'), how = 'Sent again', taken_by = coalesce(taken_by, me) where id = p_id;
  update dlv_notice set seen_at = now(), seen_by = me where kind = 'incident' and seen_at is null and once_key like 'inc:' || p_id || ':%';
  return jsonb_build_object('ok', true);
end $$;

-- the day before, for the morning summary: how many, solved by whom, what stays
create or replace function public.incident_day_line(p_now timestamptz default now()) returns text language sql stable security definer set search_path = public as $$
  with d as (select ((p_now at time zone 'Africa/Cairo')::date - 1)::timestamp at time zone 'Africa/Cairo' as a, ((p_now at time zone 'Africa/Cairo')::date)::timestamp at time zone 'Africa/Cairo' as b),
  y as (select i.* from incident i, d where i.opened_at >= d.a and i.opened_at < d.b),
  c as (select (select count(*) from y) as n, (select count(*) from y where closed_at is not null and closed_by = 'system') as auto, (select count(*) from y where closed_at is not null and closed_by <> 'system') as man, (select count(*) from incident where closed_at is null) as open)
  select case when c.n + c.open > 0 then E'\n\nمشاكل النظام امبارح: ' || c.n || case when c.n > 0 then ' (رجعت لوحدها ' || c.auto || ' · حلّها موظف ' || c.man || ')' else '' end || ' · مفتوح دلوقتي: ' || c.open
    || coalesce((select string_agg(E'\n• ' || incident_ar(q.kind) || case when q.k > 1 then ' ×' || q.k else '' end, '' order by q.k desc) from (select y.kind, count(*) as k from y where level = 'bad' group by y.kind order by 2 desc limit 5) q), '') end
  from c
$$;

-- (30a) the morning summary of the managers says the system problems of the day before
create or replace function public.dlv_summary_text(p_now timestamptz default now()) returns text language sql stable security definer set search_path = public as $$
  with t as (select (p_now at time zone 'Africa/Cairo')::date as today),
  o as (select * from dlv_case where removed_at is null and stage not in ('delivered', 'rated', 'closed', 'cancelled', 'not_needed') and created_at > p_now - interval '90 days'),
  ev as (select e.to_stage as st, count(distinct e.case_id) as n from dlv_event e, t where e.to_stage in ('delivered', 'agreed') and e.from_stage is distinct from e.to_stage and (e.at at time zone 'Africa/Cairo')::date = t.today - 1 group by 1),
  nd as (select * from dlv_need_rows(null, p_now)),
  c as (select (select count(*) from o) as open, (select count(*) from o where agent is null) as nobody, (select coalesce(sum(n), 0) from ev where st = 'delivered') as deliv, (select coalesce(sum(n), 0) from ev where st = 'agreed') as agreed,
          (select count(*) from wa_outbox w where w.status = 'failed' and w.ref like 'dlv%' and w.created_at > p_now - interval '24 hours') as failed)
  select '📋 ملخص الصبح ' || to_char(t.today, 'DD/MM') || ' – Chronic delivery' || E'\nمفتوح: ' || c.open || ' · وافق امبارح: ' || c.agreed || ' · اتسلم امبارح: ' || c.deliv
    || coalesce(E'\n\nمحتاج متابعة:' || nullif(concat(
         (select E'\n• صنف ناقص أو توصيل فشل: ' || count(*) from nd where rank in (1, 2) having count(*) > 0), (select E'\n• موافقات محتاجة مراجعة: ' || count(*) from nd where rank = 3 having count(*) > 0),
         (select E'\n• عدّى ميعادها: ' || count(*) from nd where rank = 4 having count(*) > 0), (select E'\n• عند الصيدلية أكتر من يومين: ' || count(*) from nd where rank = 5 having count(*) > 0),
         case when c.failed > 0 then E'\n• رسايل ما وصلتش (24 ساعة): ' || c.failed end, case when c.nobody > 0 then E'\n• حالات من غير موظف: ' || c.nobody end), ''), E'\n\nمفيش مشاكل مفتوحة.')
    || coalesce(E'\n\nالموظفين:' || (select string_agg(E'\n• ' || a.agent || ' – مفتوح ' || a.n || '، محتاج خطوة ' || a.k, '' order by a.k desc, a.agent) from (select o.agent, count(*) as n, (select count(*) from nd where nd.agent = o.agent) as k from o where o.agent is not null group by o.agent order by 3 desc, 1 limit 15) a), '')
    || coalesce(incident_day_line(p_now), '')   -- (30a) yesterday's system problems
    || E'\n\nافتح القايمة: https://mohamedmedhat18.github.io/sarwa-chronic/#/delivery?tab=board&g=need'
  from t, c
$$;

revoke all on function public.incident_cfg(), public.incident_people(boolean), public.incident_t(timestamptz), public.incident_ts(text), public.incident_is_open(text), public.incident_jobs(timestamptz), public.incident_find(timestamptz), public.incident_ar(text), public.incident_tick(timestamptz), public.incident_day_line(timestamptz) from public, anon, authenticated;
revoke all on function public.incident_now(), public.incident_health(), public.incident_take(bigint), public.incident_close(bigint, text), public.incident_retry(bigint) from public, anon;
grant execute on function public.incident_now(), public.incident_health(), public.incident_take(bigint), public.incident_close(bigint, text), public.incident_retry(bigint) to authenticated;

do $do$ begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    perform cron.unschedule('incident_tick') where exists (select 1 from cron.job where jobname = 'incident_tick');
    perform cron.schedule('incident_tick', '*/2 * * * *', $c$set statement_timeout = '60s'; select public.incident_tick();$c$);
  end if;
end $do$;
notify pgrst, 'reload schema';
commit;
