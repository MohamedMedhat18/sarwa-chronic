-- 26 Dec 2026 (CHR-003700: two strangers in one ticket): the app checks the sender before an email joins a ticket. This is the second
-- lock, for an old browser tab or a mistake in the app. For an email that a signed-in browser adds to an EXISTING ticket:
--   * sender not on the ticket + only a weak sign (Outlook conversation, a quoted number, the same subject): refused. The email is not
--     lost: it is listed as a failed import, and mail_join_retry puts it back in the queue every 10 minutes during its first 2 hours, so
--     a PC with the new version takes it. After that a person presses "Try again" on it. Apply this only after the new app is live.
--   * sender not on the ticket + our Message-ID, reference or number: saved, marked senderNew (in no reply until an agent confirms).
-- The check is a little wider than the one in the app, so it never refuses what the app allows. If the check itself fails, the email is
-- saved with joinCheck = 'failed' (counted in the daily health email). Server events and old events are not touched.
-- Undo: drop trigger events_mail_join_guard on public.events; select cron.unschedule('mail_join_retry');   (the functions can stay)

-- the same address: lower case, without "+tag"
create or replace function public.mail_addr(p text) returns text language sql immutable set search_path = public as $$
  select regexp_replace(lower(btrim(coalesce(p, ''))), '^([^@+[:space:]]+)\+[^@[:space:]]*@', '\1@')
$$;

-- known (on the ticket or a ticket merged with it) · ours (Sarwa, SMO, GlobeMed) · company (same company, never gmail & co) · new
create or replace function public.mail_sender_level(p_ticket text, p_from text, p_key text default '', p_before timestamptz default null)
returns text language plpgsql stable security invoker set search_path = public as $$
declare v_from text := mail_addr(p_from); v_dom text := split_part(v_from, '@', 2); v_known boolean; v_company boolean;
begin
  with recursive up(no) as (
      select p_ticket union select m.d->>'into' from events m join up on m.t = up.no where m.type = 'merge' and m.d->>'into' is not null),
    fam(no) as (select no from up union select m.t from events m join fam on m.d->>'into' = fam.no where m.type = 'merge'),
    seen as (
      select concat_ws(' ', e.d->'requester'->>'email', e.d->>'fromEmail', e.d->>'to', e.d->>'cc', e.d->>'bcc', (e.d->'recips')::text) as txt,
             mail_addr(e.d->'requester'->>'email') as r, mail_addr(e.d->>'fromEmail') as f
        from events e where e.t in (select no from fam) and e.type in ('ticket.create', 'msg.in', 'msg.out', 'out.status', 'msg.recips')
         and (p_before is null or e.ts < p_before)
         and not (e.type = 'msg.in' and (coalesce(e.d->>'key', '') = p_key and p_key <> ''
                  or coalesce(e.d->>'automated', '') = 'true'
                  or (coalesce(e.d->>'senderNew', '') = 'true' or (coalesce(e.d->>'threadBy', '') = 'Outlook conversation' and not (e.d ? 'join')))
                       and not exists (select 1 from events k where k.t = e.t and k.type = 'sender.check'
                       and coalesce(k.d->>'ok', '') = 'true' and mail_addr(k.d->>'email') = mail_addr(e.d->>'fromEmail'))))
         and not (e.type = 'msg.out' and coalesce(e.d->>'outlook', '') = 'true'
                  and coalesce(e.d->>'threadBy', '') in ('Outlook conversation', 'quoted ticket number', 'same subject'))),
    addr as (
      select mail_addr(x[1]) as a from seen, regexp_matches(lower(txt), '[a-z0-9_.+''%-]+@[a-z0-9_-]+(?:\.[a-z0-9_-]+)+', 'g') as x
      union select r from seen where r like '%@%' union select f from seen where f like '%@%')
  select coalesce(bool_or(a = v_from), false), coalesce(bool_or(split_part(a, '@', 2) = v_dom), false) into v_known, v_company from addr;
  if v_known then return 'known'; end if;
  if v_from ~ '@(sarwa\.(life|insurance)|globemedegypt\.com|healpath\.care)$' then return 'ours'; end if;
  if v_company and v_dom !~ '^(gmail|googlemail|yahoo|ymail|hotmail|outlook|live|msn|icloud|me|aol|proton|protonmail)\.[a-z.]+$'
     and v_dom !~ '^((rocketmail|yandex|gmx|zoho|zohomail|tutanota)\.[a-z.]+|(mail|mac|pm|hey|qq|163|naver|link|menanet)\.(com|net|me|ru)|(tedata|internetegypt|soficom)\.(net|com)(\.eg)?)$' then return 'company'; end if;
  return 'new';
end $$;

create or replace function public.events_mail_join_guard() returns trigger language plpgsql security invoker set search_path = public as $$
declare v_level text; v_how text;
begin
  if new.type <> 'msg.in' or auth.uid() is null or current_user <> 'authenticated' then return new; end if;
  v_how := coalesce(new.d->'join'->>'how', new.d->>'threadBy', '');
  if position('@' in coalesce(new.d->>'fromEmail', '')) = 0 then return new; end if;
  -- an automatic mail: fine with our number or headers; by a weak sign only a delivery failure (there is no person to check)
  if coalesce(new.d->>'automated', '') = 'true' and (v_how not in ('Outlook conversation', 'quoted ticket number', 'same subject')
     or new.d->>'fromEmail' ~* '^\s*(mailer-daemon|postmaster)@' or coalesce(new.d->>'subject', '') ~* '^\s*(undeliver|delivery (status|failure|has failed)|mail delivery|returned mail)'
        and coalesce(new.d->>'subject', '') !~* '^\s*(delivery status\y(?!\s*notification)|undelivered\y(?!\s*((e-?)?mail|message))|delivery failure\s+(of|for|in)\y)') then return new; end if;   -- a person writing about a medicine is no mail server
  begin
    -- the email that opened the ticket is its first person
    if exists (select 1 from events where t = new.t and type = 'ticket.create' and d->>'fromKey' = new.d->>'key') then return new; end if;
    v_level := mail_sender_level(new.t, new.d->>'fromEmail', coalesce(new.d->>'key', ''));
  exception when others then
    new.d := new.d || jsonb_build_object('joinCheck', 'failed'); return new;
  end;
  if (v_how in ('Outlook conversation', 'same subject') and v_level <> 'known') or (v_how = 'quoted ticket number' and v_level = 'new') then
    raise exception 'Not added to %: the sender is not a person of that ticket (joined only by %). It is tried again by itself – reload the helpdesk page if this stays', new.t, v_how;
  end if;
  if v_level <> 'new' then return new; end if;
  new.d := new.d || jsonb_build_object('senderNew', true);
  return new;
end $$;
drop trigger if exists events_mail_join_guard on public.events;
create trigger events_mail_join_guard before insert on public.events for each row when (new.type = 'msg.in') execute function public.events_mail_join_guard();

-- the daily check: how emails joined, and every joined email whose sender was not on the ticket and is not marked (must be none)
create or replace function public.mail_join_report(p_since timestamptz) returns jsonb
language sql stable security definer set search_path = public as $$
  with m as (select t, ts, d, coalesce(d->'join'->>'how', case when coalesce(d->>'initial', '') = 'true' then 'new' else nullif(d->>'threadBy', '') end, 'ticket number') as how
               from events where type = 'msg.in' and ts >= p_since and coalesce(d->>'fromEmail', '') like '%@%'
                and coalesce(d->>'portal', '') in ('', 'false') and coalesce(d->>'historical', '') <> 'true'),
    j as (select * from m where how <> 'new' and coalesce(d->>'initial', '') <> 'true' 
           and (coalesce(d->>'automated', '') <> 'true' or (coalesce(d->>'subject', '') ~* '^\s*(delivery status\y(?!\s*notification)|undelivered\y(?!\s*((e-?)?mail|message))|delivery failure\s+(of|for|in)\y)'
                and coalesce(d->>'fromEmail', '') !~* '^\s*(no-?reply|do-?not-?reply|mailer-daemon|postmaster|microsoftexchange[0-9a-f]+)@')))
  select jsonb_build_object(
    'joined', (select coalesce(jsonb_object_agg(how, n), '{}'::jsonb) from (select how, count(*) as n from j group by how) x),
    'apart', (select count(*) from m where d->'join' ? 'near'),
    'waiting', (select coalesce(jsonb_agg(distinct t), '[]'::jsonb) from j where coalesce(d->>'senderNew', '') = 'true'
                 and not exists (select 1 from events k where k.t = j.t and k.type = 'sender.check' and lower(k.d->>'email') = lower(j.d->>'fromEmail'))),
    'strangers', (select coalesce(jsonb_agg(distinct t), '[]'::jsonb) from
                 (select t, how, mail_sender_level(t, d->>'fromEmail', coalesce(d->>'key', ''), ts) as lv from j where coalesce(d->>'senderNew', '') <> 'true') x
                 where lv = 'new' or (how in ('Outlook conversation', 'same subject') and lv <> 'known')),
    'failed', (select count(*) from m where d->>'joinCheck' = 'failed'))
$$;
revoke all on function public.mail_join_report(timestamptz) from public, anon, authenticated;
grant execute on function public.mail_join_report(timestamptz) to service_role;
revoke all on function public.mail_sender_level(text, text, text, timestamptz) from public, anon;
grant execute on function public.mail_sender_level(text, text, text, timestamptz) to authenticated, service_role;

-- a refused email goes back in the queue for a PC with the new version (first 2 hours only; then it stays in the list of failed imports)
create index if not exists events_t_type on public.events (t, type);
create index if not exists events_merge_into on public.events ((d->>'into')) where type = 'merge';
do $do$ begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    perform cron.schedule('mail_join_retry', '*/10 * * * *', $c$update public.mail_inbox set status = 'new', error = null, claimed_by = null, claimed_at = null
      where status = 'error' and error like 'Not added to %' and created_at > now() - interval '2 hours'$c$);
  end if;
end $do$;
