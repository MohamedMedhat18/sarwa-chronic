-- 22p (23 Dec 2026), case 160: a "posted" member (the medicine is put on i-CARE on the dispense day) was asked at once when the
-- pharmacy was chosen (no dispense day known): 4 tries "not on i-CARE yet"; then at 01:24 i-CARE was ready, but in the pilot the
-- agent must press ✓ – nobody was there, so ✗ after 10 minutes. Now:
--   1. the dispense day of a posted / partial member is the GlobeMed dispense date of the case's medicines (inside the member's
--      period; outside it, the same day of the month inside the period) – the pull is planned for 00:01 that day.
--   2. a pull the agent must check (pilot / assisted, not a dry run) starts only 09:00–20:00 Cairo; at night it waits for 09:00.
--      An automatic pull (after the pilot) still runs at 00:01.
-- As 20261231130000: dlv_dispense_day and icare_pull_take, with these changes.
--
-- Undo: run dlv_dispense_day and icare_pull_take again from 20261231130000_scheduled_pull.sql;
--       drop function public.dlv_globemed_day(public.dlv_case), public.icare_pull_open_hours(timestamptz), public.icare_pull_next_open(timestamptz);

-- the GlobeMed dispense date of the case's medicines, inside the member's period (null = not known)
create or replace function public.dlv_globemed_day(c public.dlv_case) returns date language sql stable security definer set search_path = public as $$
  with codes as (select i->>'med_code' code from jsonb_array_elements(case when jsonb_typeof(c.items) = 'array' then c.items else '[]'::jsonb end) i where coalesce(i->>'med_code', '') <> ''),
       g as (select max(l.last_dist) d from member_meds l
              where l.member = c.member and l.last_dist is not null and (not exists (select 1 from codes) or l.med_code in (select code from codes))),
       w as (select coalesce(c.cycle_start, c.cycle) s, (coalesce(c.cycle_start, c.cycle) + interval '1 month')::date - 1 e)
  select case when g.d is null then null
              when g.d between w.s and w.e then g.d
              else (select x::date from generate_series(w.s::timestamp, w.e::timestamp, interval '1 day') x
                     where extract(day from x) = least(extract(day from g.d), extract(day from (date_trunc('month', x) + interval '1 month - 1 day'))) order by x limit 1) end
    from g, w
$$;
revoke all on function public.dlv_globemed_day(public.dlv_case) from public, anon;
grant execute on function public.dlv_globemed_day(public.dlv_case) to authenticated, service_role;   -- called inside the case triggers (any signed-in team member)

create or replace function public.dlv_dispense_day(c public.dlv_case) returns date language sql stable set search_path = public as $$
  select coalesce(c.dispense_date, case coalesce(c.mtype, dlv_member_type(c.member))
                                    when 'dispensed' then c.cycle_start
                                    when 'posted' then dlv_globemed_day(c)
                                    when 'partial' then dlv_globemed_day(c) end)
$$;

-- 09:00–20:00 Cairo: someone is there to press ✓
create or replace function public.icare_pull_open_hours(p_now timestamptz default now()) returns boolean language sql stable set search_path = public as $$
  select extract(hour from p_now at time zone 'Africa/Cairo') between 9 and 19
$$;
create or replace function public.icare_pull_next_open(p_now timestamptz default now()) returns timestamptz language sql stable set search_path = public as $$
  select case when public.icare_pull_open_hours(p_now) then p_now
              when extract(hour from p_now at time zone 'Africa/Cairo') < 9 then ((p_now at time zone 'Africa/Cairo')::date::timestamp + interval '9 hours') at time zone 'Africa/Cairo'
              else (((p_now at time zone 'Africa/Cairo')::date + 1)::timestamp + interval '9 hours') at time zone 'Africa/Cairo' end
$$;

create or replace function public.icare_pull_take(p_pc text, p_v int) returns jsonb language plpgsql security definer set search_path = public as $$
declare cfg jsonb := icare_pull_cfg(); is_dry boolean := coalesce((cfg->>'dry')::boolean, true) is not false; x record; r icare_pull; c dlv_case; pv dlv_provider; its jsonb; md text; since date; done_today int;
begin
  if coalesce((cfg->>'on')::boolean, false) is not true then return jsonb_build_object('ok', true, 'off', true, 'job', null); end if;
  perform icare_pull_timeouts();
  select count(*) into done_today from icare_pull where status = 'done' and done_at >= ((now() at time zone 'Africa/Cairo')::date)::timestamp at time zone 'Africa/Cairo';
  if done_today >= greatest(1, least(500, coalesce((cfg->>'cap')::int, 150))) then return jsonb_build_object('ok', true, 'capped', true, 'job', null); end if;
  if exists (select 1 from icare_pull where status in ('preparing', 'waiting', 'approved', 'cancel')) then return jsonb_build_object('ok', true, 'busy', true, 'job', null); end if;   -- one at a time
  for x in select id, case_id from icare_pull where status = 'queued' and due_at <= now() and (dry or not is_dry) order by dry, due_at, id limit 10 loop
    select * into c from dlv_case where id = x.case_id for update;
    select * into r from icare_pull where id = x.id for update;
    if r.status <> 'queued' then continue; end if;
    if not dlv_pull_alive(c) then
      update icare_pull set status = 'cancelled', code = 'case_closed', error = 'the case is ' || case when c.removed_at is not null then 'removed' else c.stage end, done_at = now() where id = r.id; continue; end if;
    select * into pv from dlv_provider where id = coalesce(c.pharmacy_id, c.pref_pharmacy);
    if pv.id is null then update icare_pull set status = 'cancelled', code = 'taken_back', error = 'the case has no pharmacy', done_at = now() where id = r.id; continue; end if;
    if coalesce(pv.icare_code, '') = '' then update icare_pull set status = 'failed', code = 'no_code', error = pv.name || ' has no i-CARE code (Admin › Pharmacy portal)', done_at = now() where id = r.id; continue; end if;
    its := icare_pull_left(c, r.dry);
    if r.rest then select coalesce(jsonb_agg(i), '[]'::jsonb) into its from jsonb_array_elements(its) i where exists (select 1 from jsonb_array_elements(r.items) o where o->>'n' = i->>'n'); end if;
    if jsonb_array_length(its) = 0 then update icare_pull set status = 'cancelled', code = 'no_items', error = 'nothing left to withdraw', done_at = now() where id = r.id; continue; end if;
    md := case when not r.dry and coalesce((cfg->>'auto')::boolean, false) and coalesce(p_v, 0) >= 22 and icare_pull_pilot_done() >= 20 then 'auto' else 'assisted' end;
    -- (22p) the agent presses ✓ (pilot / assisted): only from 09:00 to 20:00 Cairo, when someone is there; at night it waits for 09:00
    if md = 'assisted' and not r.dry and not icare_pull_open_hours(now()) then
      update icare_pull set due_at = icare_pull_next_open(now()) where id = r.id;
      perform dlv_pull_event(r.case_id, 'waits for ' || to_char(icare_pull_next_open(now()) at time zone 'Africa/Cairo', 'DD/MM HH24:MI') || ' – the agent presses ✓ (09:00–20:00)');
      continue;
    end if;
    -- an approval since the day we prepared the case counts (they may dispense by themselves days before their day), at most 15 days back
    since := coalesce(c.cycle_start, c.cycle); since := greatest(since - 15, least(since, (c.created_at at time zone 'Africa/Cairo')::date));
    update icare_pull set status = 'preparing', taken_at = now(), tries = tries + 1, pc = left(p_pc, 40), mode = md, items = its, others = icare_pull_others(c), pharmacy_id = pv.id, icare_code = pv.icare_code, code = null, error = null where id = r.id returning * into r;
    perform dlv_pull_event(r.case_id, 'the PC started (try ' || (jsonb_array_length(r.hist) + 1) || ')' || case when r.dry then ' – dry run' when md = 'auto' then ' – automatic' else ' – the agent checks' end);
    return jsonb_build_object('ok', true, 'job', jsonb_build_object('id', r.id, 'member', r.member, 'code', r.icare_code, 'items', r.items, 'others', r.others, 'mtype', r.mtype, 'dry', r.dry, 'auto', md = 'auto', 'since', since, 'waitMin', 10));
  end loop;
  return jsonb_build_object('ok', true, 'job', null);
end $$;

