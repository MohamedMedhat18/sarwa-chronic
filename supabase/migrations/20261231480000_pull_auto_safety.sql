-- Before automatic withdrawal: what needs a person stops it (28 Dec 2026)
-- 1. icare_pull_flags: the same red lines the agent sees beside ✓ (do not contact, limits used up, blacklisted, cover ended, old or missing read). One of them = never automatic.
-- 2. a start list: automatic only for the cards in Admin (icarePull.autoCards), or for every member (icarePull.autoAll). Empty list = nobody.
-- 3. the name i-CARE shows for the pharmacy's code: confirmed once by a person, compared every time. Another name = a person. A code can be on one pharmacy only.
-- Asked twice: when the withdrawal starts (then it waits for 09:00–20:00 and an agent) and at the last question before ✓.
-- No row is deleted or changed by this file: new empty columns, functions, one trigger.
-- Undo: re-run icare_pull_take (20261231240000), icare_pull_gate (20261231370000), icare_pull_decide (20261231470000); drop trigger dlv_provider_icare on public.dlv_provider;
--   drop function public.dlv_provider_icare(), public.icare_pull_prov_ok(bigint, text), public.icare_pull_auto_stop(text, public.dlv_provider, jsonb), public.icare_pull_flags(text, timestamptz), public.icare_limit_up(jsonb), public.icare_name_key(text). The columns may stay.
begin;
alter table public.dlv_provider add column if not exists icare_name text, add column if not exists icare_name_by text, add column if not exists icare_name_at timestamptz;
alter table public.icare_pull add column if not exists prov_name text, add column if not exists auto_no text;

-- a name as it is, only spaces and capitals do not count
create or replace function public.icare_name_key(p text) returns text language sql immutable set search_path = public as $$
  select nullif(upper(btrim(regexp_replace(coalesce(p, ''), '\s+', ' ', 'g'))), '')
$$;

-- the same lines as dlvPullFlags in index.html (compared line by line on made-up members)
create or replace function public.icare_pull_flags(p_member text, p_now timestamptz default now()) returns text[] language plpgsql stable security definer set search_path = public as $$
declare o text[] := '{}'; f record; m record; l jsonb; aml jsonb; chl jsonb; prex jsonb; acute jsonb; lv text; ds text; a boolean; x text; e text; g text[];
begin
  select reason into f from dlv_optout where member = p_member and removed_at is null limit 1;
  if found then o := o || case coalesce(f.reason, 'member_asked') when 'member_asked' then 'The member asked not to be contacted' else 'The member is on the do-not-contact list: ' || case f.reason when 'wrong_number' then 'Wrong number' when 'deceased' then 'Deceased' when 'complaint' then 'Complaint' when 'other' then 'Other' else f.reason end end; end if;
  select d, read_at into m from member_icare where member = p_member limit 1;
  if not found or jsonb_typeof(m.d) is distinct from 'object' then return o || 'No i-CARE read of this member: the limits and the cover are not known'::text; end if;
  for l in select v from jsonb_array_elements(case when jsonb_typeof(m.d->'limits') = 'array' then m.d->'limits' else '[]'::jsonb end) with ordinality t(v, n) order by n loop
    lv := coalesce(l->>'level', ''); ds := coalesce(l->>'desc', ''); a := lv ~* '^AML' or ds ~* 'annual maximum';
    if a then aml := coalesce(aml, l);
    elsif lv ~* 'disease' and ds ~* 'chronic|مزمن' then
      if ds ~* 'pre-?\s*existing|سابق' then if chl is null or not (chl ? '_both') then chl := l || '{"_both": true}'; end if;
      else chl := coalesce(chl, l); end if;
    end if;
    if lv !~* 'disease' and ds ~* 'prescription\s*medicine' then
      if ds ~* 'acute' then acute := coalesce(acute, l); else prex := coalesce(prex, l); end if;
    end if;
  end loop;
  if icare_limit_up(aml) then o := o || 'The annual limit (AML) is used up'::text; end if;
  if icare_limit_up(chl) then o := o || 'The chronic limit is used up'::text; end if;
  if icare_limit_up(prex) then o := o || 'The prescription medicine limit is used up'::text; end if;
  if icare_limit_up(acute) then o := o || 'The acute prescription medicine limit is used up'::text; end if;
  if aml is null and chl is null then o := o || 'The i-CARE read has no annual or chronic limit'::text; end if;
  if coalesce(m.d#>>'{admin,blacklistDate}', '') <> '' then o := o || ('The member is blacklisted in i-CARE since ' || (m.d#>>'{admin,blacklistDate}'));
  elsif jsonb_typeof(m.d->'admin') is distinct from 'object' or not (m.d->'admin' ? 'blacklistDate') then o := o || 'The i-CARE read does not say if the member is blacklisted'::text; end if;
  x := btrim(coalesce(nullif(m.d#>>'{cover,expiry}', ''), m.d#>>'{admin,expiry}', '')); g := regexp_match(x, '^(\d{1,2})/(\d{1,2})/(\d{4})');
  e := case when g is not null then g[3] || '-' || lpad(g[2], 2, '0') || '-' || lpad(g[1], 2, '0') when x ~ '^\d{4}-\d{2}-\d{2}' then left(x, 10) end;
  if e is null then o := o || 'The end of the cover is not known'::text;
  elsif e collate "C" < to_char(p_now at time zone 'Africa/Cairo', 'YYYY-MM-DD') collate "C" then o := o || ('The cover ended on ' || substr(e, 9, 2) || '/' || substr(e, 6, 2) || '/' || left(e, 4)); end if;
  if m.read_at is null or m.read_at < p_now - interval '24 hours' then o := o || ('The i-CARE read is old (' || coalesce(to_char(m.read_at at time zone 'Africa/Cairo', 'DD/MM/YYYY HH24:MI'), 'no date') || '): the limits may have changed'); end if;
  return o;
end $$;
create or replace function public.icare_limit_up(l jsonb) returns boolean language sql immutable set search_path = public as $$
  select coalesce(case when l->>'balance' ~ '^\s*-?\d+(\.\d+)?\s*$' then (l->>'balance')::numeric <= 0 end, false)
$$;

-- why this withdrawal may not be automatic; null = it may
create or replace function public.icare_pull_auto_stop(p_member text, pv public.dlv_provider, cfg jsonb) returns text language plpgsql stable security definer set search_path = public as $$
declare f text[];
begin
  if cfg->'autoAll' is distinct from 'true'::jsonb and not (jsonb_typeof(cfg->'autoCards') is not distinct from 'array' and coalesce(cfg->'autoCards' @> to_jsonb(p_member), false)) then return 'the card is not on the start list for automatic'; end if;
  if icare_name_key(pv.icare_name) is null then return 'the pharmacy’s name in i-CARE was not confirmed yet'; end if;
  f := icare_pull_flags(p_member);
  return nullif(left(array_to_string(f, ' · '), 600), '');
end $$;

-- a person says once: the name i-CARE shows for this code is our pharmacy
create or replace function public.icare_pull_prov_ok(p_id bigint, p_name text) returns text language plpgsql security definer set search_path = public as $$
declare r icare_pull; c dlv_case; pv dlv_provider; me text;
begin
  if not public.is_member() then raise exception 'Team members only'; end if;
  select name into me from profiles where id = auth.uid();
  select * into r from icare_pull where id = p_id;
  if r.id is null then raise exception 'Pull not found'; end if;
  select * into c from dlv_case where id = r.case_id;
  if not public.dlv_is_manager() and (c.agent is null or c.agent is distinct from me) then raise exception 'Only the case’s agent (%) or a manager / admin answers this', coalesce(c.agent, 'none yet – assign one'); end if;
  if r.status <> 'waiting' then raise exception 'This pull is not waiting for a check (%)', r.status; end if;
  if icare_name_key(r.prov_name) is null then raise exception 'i-CARE showed no pharmacy name'; end if;
  if icare_name_key(p_name) is distinct from icare_name_key(r.prov_name) then raise exception 'The pharmacy on the i-CARE screen changed meanwhile – look again'; end if;   -- what the person saw, not what is there now
  select * into pv from dlv_provider where id = r.pharmacy_id for update;
  if pv.id is null or upper(btrim(pv.icare_code)) is distinct from upper(btrim(r.icare_code)) then raise exception 'The pharmacy or its i-CARE code changed – cancel this withdrawal and ask again'; end if;
  if icare_name_key(pv.icare_name) is not distinct from icare_name_key(r.prov_name) then return pv.icare_name; end if;
  update dlv_provider set icare_name = btrim(r.prov_name), icare_name_by = coalesce(me, '?'), icare_name_at = now() where id = pv.id;
  perform dlv_pull_event(r.case_id, coalesce(me, '?') || ' confirmed: ' || pv.name || ' (' || r.icare_code || ') is “' || left(btrim(r.prov_name), 80) || '” in i-CARE' || coalesce(' – before: “' || left(pv.icare_name, 80) || '”', ''));
  return btrim(r.prov_name);
end $$;

-- one i-CARE code = one pharmacy; a new code = its name must be confirmed again
create or replace function public.dlv_provider_icare() returns trigger language plpgsql security definer set search_path = public as $$
declare nm text;
begin
  if tg_op = 'UPDATE' and upper(btrim(coalesce(new.icare_code, ''))) = upper(btrim(coalesce(old.icare_code, ''))) then return new; end if;
  new.icare_name := null; new.icare_name_by := null; new.icare_name_at := null;
  if btrim(coalesce(new.icare_code, '')) <> '' then
    perform pg_advisory_xact_lock(hashtext('dlv_provider_icare'));
    select name into nm from dlv_provider where id is distinct from new.id and upper(btrim(icare_code)) = upper(btrim(new.icare_code)) limit 1;
    if nm is not null then raise exception 'This i-CARE code is already on %', nm; end if;
  end if;
  return new;
end $$;
drop trigger if exists dlv_provider_icare on public.dlv_provider;
create trigger dlv_provider_icare before insert or update of icare_code on public.dlv_provider for each row execute function public.dlv_provider_icare();

create or replace function public.icare_pull_take(p_pc text, p_v int) returns jsonb language plpgsql security definer set search_path = public as $$
declare cfg jsonb := icare_pull_cfg(); is_dry boolean := coalesce((cfg->>'dry')::boolean, true) is not false; x record; r icare_pull; c dlv_case; pv dlv_provider; its jsonb; md text; since date; done_today int; w_no text;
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
    -- (28 Dec 2026) automatic only when nothing about this member or pharmacy needs a person; otherwise the reason is kept and an agent checks (09:00–20:00)
    md := 'assisted'; w_no := null;
    if not r.dry and coalesce((cfg->>'auto')::boolean, false) and icare_pull_pilot_done() >= 20 then
      w_no := case when coalesce(p_v, 0) < 29 then 'the program on the Chronic PC is an old one' else icare_pull_auto_stop(c.member, pv, cfg) end;
      if w_no is null then md := 'auto'; end if;
    end if;
    -- (22p) the agent presses ✓ (pilot / assisted): only from 09:00 to 20:00 Cairo, when someone is there; at night it waits for 09:00
    if md = 'assisted' and not r.dry and not icare_pull_open_hours(now()) then
      update icare_pull set due_at = icare_pull_next_open(now()), auto_no = w_no where id = r.id;
      perform dlv_pull_event(r.case_id, 'waits for ' || to_char(icare_pull_next_open(now()) at time zone 'Africa/Cairo', 'DD/MM HH24:MI') || ' – the agent presses ✓ (09:00–20:00)' || coalesce(' · not automatic: ' || w_no, ''));
      continue;
    end if;
    -- an approval since the day we prepared the case counts (they may dispense by themselves days before their day), at most 15 days back
    since := coalesce(c.cycle_start, c.cycle); since := greatest(since - 15, least(since, (c.created_at at time zone 'Africa/Cairo')::date));
    update icare_pull set status = 'preparing', taken_at = now(), tries = tries + 1, pc = left(p_pc, 40), mode = md, auto_no = w_no, prov_name = null, items = its, others = icare_pull_others(c), pharmacy_id = pv.id, icare_code = pv.icare_code, code = null, error = null where id = r.id returning * into r;
    perform dlv_pull_event(r.case_id, 'the PC started (try ' || (jsonb_array_length(r.hist) + 1) || ')' || case when r.dry then ' – dry run' when md = 'auto' then ' – automatic' else ' – the agent checks' || coalesce(' (not automatic: ' || w_no || ')', '') end);
    return jsonb_build_object('ok', true, 'job', jsonb_build_object('id', r.id, 'member', r.member, 'code', r.icare_code, 'items', r.items, 'others', r.others, 'mtype', r.mtype, 'dry', r.dry, 'auto', md = 'auto', 'since', since, 'waitMin', 10));
  end loop;
  return jsonb_build_object('ok', true, 'job', null);
end $$;

create or replace function public.icare_pull_gate(p_id bigint, p_fp text, p_qty jsonb) returns jsonb language plpgsql security definer set search_path = public as $$
declare r icare_pull; c dlv_case; cfg jsonb := icare_pull_cfg(); bad text; its jsonb; w text; k_code text; pv dlv_provider; w_no text;
begin
  select * into c from dlv_case where id = (select case_id from icare_pull where id = p_id) for update;
  select * into r from icare_pull where id = p_id for update;
  its := case when c.id is not null then icare_pull_left(c, false) end;
  if r.id is null then k_code := 'changed'; w := 'no such pull';
  elsif r.dry then k_code := 'dry'; w := 'dry run';
  elsif coalesce((cfg->>'on')::boolean, false) is not true or coalesce((cfg->>'dry')::boolean, true) then k_code := 'agent'; w := 'the withdrawal was switched off';
  elsif not (r.status = 'approved' or (r.status = 'preparing' and r.mode = 'auto')) then k_code := coalesce(r.code, 'changed'); w := 'not approved (' || r.status || ')';
  elsif not dlv_pull_alive(c) then k_code := 'case_closed'; w := 'the case is ' || case when c.removed_at is not null then 'removed' else c.stage end;
  elsif coalesce(c.pharmacy_id, c.pref_pharmacy) is distinct from r.pharmacy_id then k_code := 'changed'; w := 'the pharmacy changed';
  elsif exists (select 1 from jsonb_array_elements(r.items) i where not exists (select 1 from jsonb_array_elements(its) o where o->>'n' = i->>'n' and o->>'medicine' is not distinct from i->>'medicine')) then k_code := 'changed'; w := 'the member’s items changed';
  elsif p_fp is distinct from r.fp or jsonb_typeof(p_qty) is distinct from 'array' or jsonb_array_length(p_qty) <> jsonb_array_length(coalesce(r.rows, '[]'::jsonb)) then k_code := 'changed'; w := 'the i-CARE screen changed';
  elsif r.status = 'approved' and p_qty is distinct from r.qty then k_code := 'changed'; w := 'not the approved quantities';
  elsif r.mode = 'auto' and r.status = 'preparing' and coalesce((cfg->>'auto')::boolean, false) is not true then k_code := 'changed'; w := 'automatic was switched off – an agent checks';
  else
    -- (28 Dec 2026) automatic: once more, at this moment – the member, the cover, the pharmacy’s name in i-CARE. 'changed' = asked again, then with a person
    if r.mode = 'auto' and r.status = 'preparing' then
      select * into pv from dlv_provider where id = r.pharmacy_id;
      w_no := coalesce(icare_pull_auto_stop(c.member, pv, cfg), case when icare_name_key(r.prov_name) is distinct from icare_name_key(pv.icare_name) then 'i-CARE shows another pharmacy name' end);
      if w_no is not null then return jsonb_build_object('ok', false, 'code', 'changed', 'why', 'a person must check it: ' || left(w_no, 300)); end if;
    end if;
    select string_agg(x->>'name', ', ') into bad from jsonb_array_elements(r.rows) with ordinality t(x, k)
      where (p_qty->>(k::int - 1))::numeric > 0 and (x->>'m' = 'other' or (r.mode = 'auto' and (x->>'m' is distinct from 'agreed' or (p_qty->>(k::int - 1))::numeric > coalesce((x->>'want')::numeric, 0)
        or not exists (select 1 from jsonb_array_elements(r.items) i where i->>'n' = x->>'n' and btrim(coalesce(i->>'med_code', '')) <> '' and upper(btrim(i->>'med_code')) = upper(btrim(x->>'code'))
          and case when i->>'qty' ~ '^[0-9]{1,6}(\.[0-9]+)?$' then (i->>'qty')::numeric end = (p_qty->>(k::int - 1))::numeric))));
    if bad is not null then k_code := 'not_agreed'; w := 'not agreed by the member, or not the agreed quantity: ' || left(bad, 120); end if;
  end if;
  if k_code is not null then return jsonb_build_object('ok', false, 'code', k_code, 'why', w); end if;
  if r.status = 'preparing' then update icare_pull set status = 'approved', decided_by = 'automatic', decided_at = now(), qty = p_qty where id = r.id; end if;
  return jsonb_build_object('ok', true);
end $$;

create or replace function public.icare_pull_decide(p_id bigint, p_ok boolean, p_fp text, p_qty jsonb, p_pick jsonb default null) returns public.icare_pull
language plpgsql security definer set search_path = public as $$
declare r icare_pull; me text; c dlv_case; bad text; said text; w_row jsonb; w_pick jsonb; w_qty numeric; w_no int; nr jsonb;
begin
  if not public.is_member() then raise exception 'Team members only'; end if;
  select name into me from profiles where id = auth.uid();
  select * into c from dlv_case where id = (select case_id from icare_pull where id = p_id) for update;
  select * into r from icare_pull where id = p_id for update;
  if r.id is null then raise exception 'Pull not found'; end if;
  if p_ok and c.removed_at is not null then raise exception 'This case was removed'; end if;
  if not public.dlv_is_manager() and (c.agent is null or c.agent is distinct from me) then
    raise exception 'Only the case’s agent (%) or a manager / admin answers this pull', coalesce(c.agent, 'none yet – assign one');
  end if;
  if r.status <> 'waiting' then raise exception 'This pull is not waiting for a check (%)', r.status; end if;
  if p_ok then
    if r.dry then raise exception 'Dry run: ✓ is never pressed in a dry run'; end if;
    if p_fp is distinct from r.fp then raise exception 'The i-CARE screen changed – open it again'; end if;
    -- 28 Dec 2026: the name i-CARE shows for the code must have been confirmed as our pharmacy (icare_pull_prov_ok). A PC that sends no name works as before
    if r.prov_name is not null and exists (select 1 from dlv_provider p where p.id = r.pharmacy_id and icare_name_key(p.icare_name) is distinct from icare_name_key(r.prov_name)) then
      raise exception 'Say first that “%” in i-CARE is the right pharmacy – refresh the page (F5) if you do not see the question', left(r.prov_name, 80); end if;
    if jsonb_typeof(p_qty) <> 'array' or jsonb_array_length(p_qty) <> jsonb_array_length(coalesce(r.rows, '[]'::jsonb)) then raise exception 'One quantity per medicine'; end if;
    if exists (select 1 from jsonb_array_elements(p_qty) q where jsonb_typeof(q) <> 'number' or (q)::numeric < 0
               or (q)::numeric > 9999) then raise exception 'Quantities must be 0 or more'; end if;
    -- 22a: only what the member agreed to
    select string_agg(x->>'name', ', ') into bad from jsonb_array_elements(r.rows) with ordinality t(x, k) where x->>'m' = 'other' and (p_qty->>(k::int - 1))::numeric > 0;
    if bad is not null then raise exception 'The member did not agree to: % – leave it at 0', left(bad, 150); end if;
    -- 28 Dec 2026: a row no code places: the person says which agreed item it is (its number), 'none' of them, or 'unsure'. Nothing is taken from the name
    if exists (select 1 from jsonb_array_elements(r.rows) y where y->>'m' = 'check' and jsonb_typeof(y->'n') is distinct from 'number') then
      if jsonb_typeof(p_pick) is distinct from 'array' or jsonb_array_length(p_pick) <> jsonb_array_length(r.rows) then raise exception 'Say which agreed item each “check” row is – refresh the page (F5) first'; end if;
      nr := '[]'::jsonb;
      for w_row, w_no in select y, o::int from jsonb_array_elements(r.rows) with ordinality t(y, o) order by o loop
        if w_row->>'m' = 'check' and jsonb_typeof(w_row->'n') is distinct from 'number' then
          w_pick := p_pick->(w_no - 1); w_qty := (p_qty->>(w_no - 1))::numeric;
          if jsonb_typeof(w_pick) = 'number' then
            if not exists (select 1 from jsonb_array_elements(r.items) i where i->'n' = w_pick) or (jsonb_typeof(w_row->'can') = 'array' and not w_row->'can' @> w_pick) then raise exception '“%”: this is not an agreed item that can be chosen here', left(w_row->>'name', 80); end if;
            if w_qty > 0 then w_row := w_row || jsonb_build_object('n', w_pick, 'pick', w_pick, 'pick_by', coalesce(me, '?'));
              said := concat_ws(' · ', said, '“' || left(w_row->>'name', 80) || '” is the agreed “' || (select left(i->>'medicine', 80) from jsonb_array_elements(r.items) i where i->'n' = w_pick limit 1) || '”');
            else raise exception '“%” is at 0: choose “none of them” or “not sure”, or write its quantity', left(w_row->>'name', 80); end if;
          elsif w_pick = '"none"'::jsonb or w_pick = '"unsure"'::jsonb then
            if w_qty > 0 then raise exception '“%”: only a medicine the member agreed to can be above 0', left(w_row->>'name', 80); end if;
            w_row := w_row || jsonb_build_object('pick', w_pick, 'pick_by', coalesce(me, '?'));
            if w_pick = '"none"'::jsonb then w_row := w_row || jsonb_build_object('m', 'other', 'want', 0, 'why', coalesce(me, '?') || ': none of the agreed items'); said := concat_ws(' · ', said, '“' || left(w_row->>'name', 80) || '” is none of the agreed items');
            else said := concat_ws(' · ', said, '“' || left(w_row->>'name', 80) || '”: not sure which agreed item it is, left at 0'); end if;
          else raise exception 'Say which agreed item “%” is, or none of them', left(w_row->>'name', 80); end if;
        end if;
        nr := nr || jsonb_build_array(w_row);
      end loop;
      -- one agreed item is not approved twice under two names
      select string_agg(distinct y->>'name', ' + ') into bad from jsonb_array_elements(nr) with ordinality t(y, o)
        where jsonb_typeof(y->'n') = 'number' and (p_qty->>(o::int - 1))::numeric > 0
          and exists (select 1 from jsonb_array_elements(nr) with ordinality t2(z, o2) where o2 <> o and z->'n' = y->'n' and (p_qty->>(o2::int - 1))::numeric > 0 and (y ? 'pick' or z ? 'pick'));
      if bad is not null then raise exception 'Two rows are the same agreed item: % – leave one at 0', left(bad, 200); end if;
      r.rows := nr;
    end if;
    update icare_pull set status = 'approved', decided_by = coalesce(me, '?'), decided_at = now(), qty = p_qty, rows = r.rows where id = r.id returning * into r;
  else
    update icare_pull set status = 'cancel', code = 'agent', decided_by = coalesce(me, '?'), decided_at = now() where id = r.id returning * into r;
  end if;
  perform dlv_pull_event(r.case_id, case when p_ok then '✓ approved by ' || coalesce(me, '?') || coalesce(' · ' || said, '') else 'cancelled by ' || coalesce(me, '?') end);
  return r;
end $$;

revoke all on function public.icare_name_key(text), public.icare_limit_up(jsonb), public.icare_pull_flags(text, timestamptz), public.icare_pull_auto_stop(text, public.dlv_provider, jsonb), public.icare_pull_prov_ok(bigint, text), public.dlv_provider_icare() from public, anon, authenticated;
grant execute on function public.icare_pull_prov_ok(bigint, text) to authenticated;
revoke all on function public.icare_pull_take(text, int), public.icare_pull_gate(bigint, text, jsonb) from public, anon, authenticated;
grant execute on function public.icare_pull_take(text, int), public.icare_pull_gate(bigint, text, jsonb) to service_role;
revoke all on function public.icare_pull_decide(bigint, boolean, text, jsonb, jsonb) from public, anon;
grant execute on function public.icare_pull_decide(bigint, boolean, text, jsonb, jsonb) to authenticated;
notify pgrst, 'reload schema';
commit;
