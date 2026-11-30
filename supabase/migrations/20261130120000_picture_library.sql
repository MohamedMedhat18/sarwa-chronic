-- 30 Nov 2026 (CHR-001212): a pasted screenshot (10.7 KB, inline) was hidden by the rule "inline picture under 60 KB = signature".
-- Now a picture is hidden only when its FINGERPRINT (the stored file's MD5, storage eTag) is a known signature / logo:
--   auto: the same file in 3+ different tickets of 3+ different members (award badge: 127 tickets, Sarwa logo: 32), or
--   manual: a person marked it "This is a signature". A person's "This is content" always wins. Anything else stays visible.
create table if not exists public.img_lib (
  etag text primary key,                 -- the storage MD5 of the file
  kind text not null check (kind in ('signature', 'content')),
  source text not null default 'auto' check (source in ('auto', 'manual')),
  size bigint, name text, tickets int, members int,
  by text not null default '', at timestamptz not null default now()
);
alter table public.img_lib enable row level security;
drop policy if exists "members read img_lib" on public.img_lib;
create policy "members read img_lib" on public.img_lib for select to authenticated using (is_member());
drop policy if exists "members mark img_lib" on public.img_lib;
create policy "members mark img_lib" on public.img_lib for insert to authenticated with check (is_member() and source = 'manual');
drop policy if exists "members remark img_lib" on public.img_lib;
create policy "members remark img_lib" on public.img_lib for update to authenticated using (is_member()) with check (is_member() and source = 'manual');

-- the fingerprint and the library verdict of stored files (the app asks at import and when a ticket is opened)
create or replace function public.att_kinds(p_paths text[])
returns table (path text, etag text, kind text, source text) language sql stable security definer set search_path = public, storage as $$
  select o.name, replace(o.metadata->>'eTag', '"', ''), l.kind, l.source
  from storage.objects o left join public.img_lib l on l.etag = replace(o.metadata->>'eTag', '"', '')
  where o.bucket_id = 'chronic' and o.name = any(p_paths[1:300]) and is_member()
$$;
grant execute on function public.att_kinds(text[]) to authenticated;

-- learn signatures: pictures (inline, up to 400 KB) whose identical file is in 3+ tickets of 3+ different members / senders
create or replace function public.img_lib_learn() returns int language plpgsql security definer set search_path = public, storage as $$
declare n int;
begin
  with a as (
    select replace(o.metadata->>'eTag', '"', '') etag, (x->>'size')::bigint size, x->>'name' name, m.t,
           coalesce(nullif(c.d->>'member', ''), lower(c.d->'requester'->>'email'), m.t) who
    from events m cross join lateral jsonb_array_elements(coalesce(m.d->'atts', '[]')) x
    join storage.objects o on o.bucket_id = 'chronic' and o.name = x->>'path'
    left join events c on c.t = m.t and c.type = 'ticket.create'
    where m.type in ('msg.in', 'msg.out') and m.ts > now() - interval '120 days' and coalesce(x->>'mime', '') like 'image/%'
      and coalesce((x->>'size')::bigint, 0) between 1 and 400000),
  g as (select etag, max(size) size, min(name) name, count(distinct t) tickets, count(distinct who) members from a group by etag having count(distinct t) >= 3 and count(distinct who) >= 3)
  insert into img_lib (etag, kind, source, size, name, tickets, members, by)
  select etag, 'signature', 'auto', size, name, tickets, members, 'auto (repeated in ' || tickets || ' tickets)' from g
  on conflict (etag) do update set tickets = excluded.tickets, members = excluded.members, at = now()
    where img_lib.source = 'auto';   -- a person's mark is never changed
  get diagnostics n = row_count; return n;
end $$;
revoke all on function public.img_lib_learn() from public, anon, authenticated;

-- text read from a picture (AI reader), one read per file fingerprint, shared by every ticket that has the same picture
create table if not exists public.img_ocr (
  etag text primary key, state text not null default 'reading', text text, card text, medicines text, pharmacy text,
  by text not null default '', at timestamptz not null default now(), error text);
alter table public.img_ocr enable row level security;
drop policy if exists "members read img_ocr" on public.img_ocr;
create policy "members read img_ocr" on public.img_ocr for select to authenticated using (is_member());
drop policy if exists "members claim img_ocr" on public.img_ocr;
create policy "members claim img_ocr" on public.img_ocr for insert to authenticated with check (is_member());
drop policy if exists "members write img_ocr" on public.img_ocr;
create policy "members write img_ocr" on public.img_ocr for update to authenticated using (is_member()) with check (is_member());

do $do$ begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    perform cron.unschedule('img_lib_learn') where exists (select 1 from cron.job where jobname = 'img_lib_learn');
    perform cron.schedule('img_lib_learn', '20 * * * *', $$set statement_timeout = '5min'; select public.img_lib_learn();$$);
  end if;
end $do$;
