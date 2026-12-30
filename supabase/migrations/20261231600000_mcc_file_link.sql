-- 30h (30 Dec 2026): files on a Call Center (Info Desk) reply go as a protected link.
-- The portal's Team Status form has only a status and a comment, no place for a file. The agent attaches as usual, the files stay in our storage,
-- and one short link goes at the end of the comment. It opens m.html (#f.<token>), asks for the last 4 digits of the card of the request,
-- works 14 days, and every opening and every wrong try is kept in mcc_file_open. Only the SHA-256 of the link is stored.
-- 5 wrong tries in a row = closed for 30 minutes; 20 since it was made = stopped until the team opens it again.
-- Nothing here sends a message or touches the portal. Undo: drop function mcc_link_open(text, text, text), mcc_link_set(bigint, text);
-- the two tables hold the log and can stay.
create table if not exists public.mcc_file_link (
  id              bigserial primary key,
  job_id          text not null unique,              -- the reply (portal_outbox.id): one link for one reply, also when it is sent again
  ticket          text not null,
  request_no      text not null,
  member          text not null,                     -- the card of the request, read by the server from mcc_links (never from the page)
  token_hash      text not null unique,
  files           jsonb not null,                    -- [{ name, size, mime, path }]
  created_at      timestamptz not null default now(),
  created_by_name text,
  expires_at      timestamptz not null,
  revoked_at      timestamptz,
  revoked_by      text,
  opens           int not null default 0,
  first_open_at   timestamptz,
  last_open_at    timestamptz,
  wrong_row       int not null default 0,            -- wrong tries since the last good one
  wrong_all       int not null default 0,
  locked_until    timestamptz,
  constraint mcc_file_link_files check (jsonb_typeof(files) = 'array' and jsonb_array_length(files) between 1 and 50),
  constraint mcc_file_link_member check (member ~ '^\d{8,}$')
);
create index if not exists mcc_file_link_ticket on public.mcc_file_link (ticket);
create table if not exists public.mcc_file_open (
  id      bigserial primary key,
  link_id bigint not null references public.mcc_file_link(id),
  at      timestamptz not null default now(),
  what    text not null check (what in ('opened', 'wrong', 'locked', 'stopped', 'renewed')),
  who     text                                       -- the team member (stopped / renewed), or the browser that opened it
);
create index if not exists mcc_file_open_link on public.mcc_file_open (link_id, at desc);
alter table public.mcc_file_link enable row level security;
alter table public.mcc_file_open enable row level security;
revoke all on public.mcc_file_link, public.mcc_file_open from public, anon, authenticated;
grant all on public.mcc_file_link, public.mcc_file_open to service_role;
grant usage, select on sequence public.mcc_file_link_id_seq, public.mcc_file_open_id_seq to service_role;
-- the ticket shows the team how often the link was opened: everything except the hash and the card
grant select (id, job_id, ticket, request_no, created_at, created_by_name, expires_at, revoked_at, revoked_by, opens, first_open_at, last_open_at, wrong_all, locked_until) on public.mcc_file_link to authenticated;
drop policy if exists mcc_file_link_read on public.mcc_file_link;
create policy mcc_file_link_read on public.mcc_file_link for select to authenticated using ((select public.is_member()));

-- the page: called by the server function `member` only. One row lock, so tries at the same moment are counted one by one.
create or replace function public.mcc_link_open(p_hash text, p_last4 text, p_who text default '') returns jsonb
language plpgsql security definer set search_path = public as $$
declare l mcc_file_link; d text := translate(regexp_replace(coalesce(p_last4, ''), '\s', '', 'g'), '٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹', '01234567890123456789');
begin
  select * into l from mcc_file_link where token_hash = p_hash for update;
  if l.id is null or l.revoked_at is not null or l.expires_at <= now() then return jsonb_build_object('state', 'gone'); end if;
  if l.locked_until > now() then return jsonb_build_object('state', 'locked', 'minutes', greatest(1, ceil(extract(epoch from l.locked_until - now()) / 60))::int); end if;
  if d = '' then return jsonb_build_object('state', 'ask', 'request', l.request_no, 'count', jsonb_array_length(l.files)); end if;
  if d !~ '^\d{4}$' then return jsonb_build_object('state', 'digits'); end if;   -- not a try: four digits were not typed
  if d <> right(l.member, 4) then
    update mcc_file_link set wrong_row = case when wrong_row >= 4 then 0 else wrong_row + 1 end, wrong_all = wrong_all + 1,
      locked_until = case when wrong_row >= 4 then now() + interval '30 minutes' else locked_until end,
      revoked_at = case when wrong_all >= 19 then now() else revoked_at end, revoked_by = case when wrong_all >= 19 then '20 wrong tries' else revoked_by end
      where id = l.id returning * into l;
    insert into mcc_file_open (link_id, what, who) values (l.id, case when l.revoked_at is not null then 'stopped' when l.locked_until > now() then 'locked' else 'wrong' end, left(coalesce(p_who, ''), 200));
    if l.revoked_at is not null then return jsonb_build_object('state', 'gone'); end if;
    if l.locked_until > now() then return jsonb_build_object('state', 'locked', 'minutes', 30); end if;
    return jsonb_build_object('state', 'wrong', 'left', 5 - l.wrong_row);
  end if;
  update mcc_file_link set wrong_row = 0, opens = opens + 1, first_open_at = coalesce(first_open_at, now()), last_open_at = now() where id = l.id returning * into l;
  insert into mcc_file_open (link_id, what, who) values (l.id, 'opened', left(coalesce(p_who, ''), 200));
  return jsonb_build_object('state', 'ok', 'request', l.request_no, 'files', l.files, 'until', l.expires_at);
end $$;
revoke all on function public.mcc_link_open(text, text, text) from public, anon, authenticated;
grant execute on function public.mcc_link_open(text, text, text) to service_role;

-- the team: stop the link now, or let the same link work 14 more days (it is already in the comment on the portal)
create or replace function public.mcc_link_set(p_id bigint, p_do text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare l mcc_file_link; me text;
begin
  if not public.is_member() then raise exception 'Team members only'; end if;
  if p_do is null or p_do not in ('stop', 'renew') then raise exception 'Unknown action'; end if;
  select name into me from profiles where id = auth.uid();
  select * into l from mcc_file_link where id = p_id for update;
  if l.id is null then raise exception 'Link not found'; end if;
  if p_do = 'stop' then
    if l.revoked_at is null then update mcc_file_link set revoked_at = now(), revoked_by = coalesce(me, 'the team') where id = l.id returning * into l; insert into mcc_file_open (link_id, what, who) values (l.id, 'stopped', me); end if;
  else
    update mcc_file_link set revoked_at = null, revoked_by = null, locked_until = null, wrong_row = 0, wrong_all = 0, expires_at = now() + interval '14 days' where id = l.id returning * into l;
    insert into mcc_file_open (link_id, what, who) values (l.id, 'renewed', me);
  end if;
  return jsonb_build_object('id', l.id, 'job_id', l.job_id, 'created_at', l.created_at, 'expires_at', l.expires_at, 'revoked_at', l.revoked_at, 'revoked_by', l.revoked_by, 'opens', l.opens, 'last_open_at', l.last_open_at, 'wrong_all', l.wrong_all, 'locked_until', l.locked_until);
end $$;
revoke all on function public.mcc_link_set(bigint, text) from public, anon;
grant execute on function public.mcc_link_set(bigint, text) to authenticated;
