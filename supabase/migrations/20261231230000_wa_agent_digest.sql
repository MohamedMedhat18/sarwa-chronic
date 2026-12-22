-- 22o (22 Dec 2026): the team WhatsApp number's hour filled up (31 messages, 17 of them agent notices) and a pharmacy portal
-- password was refused. Now an agent notice joins the agent's notice that is still waiting (same chat, made in the last
-- 15 minutes, no file, not "send now"): one message with every step instead of one message per step. The new row keeps its ref
-- (so the same event is never sent twice) and is closed as 'cancelled' with "joined into message #N" – it does not count in the limit.
-- (The portal function sends the agents' notices only after 2 minutes and only while the hour has room beyond the reserve.)
--
-- Undo:
--   drop trigger if exists wa_outbox_zz_agent_digest on public.wa_outbox;
--   drop function if exists public.wa_agent_digest();

create or replace function public.wa_agent_digest() returns trigger language plpgsql security definer set search_path = public as $$
declare o bigint;
begin
  if new.purpose is distinct from 'dlv_agent' or coalesce(new.send_now, false) or new.media_path is not null or coalesce(new.status, 'queued') <> 'queued'
     or coalesce(new.text, '') = '' or new.chat_id is null then return new; end if;
  -- the same event again (its ref is known): the insert is skipped by "on conflict" – nothing may be added before that
  if new.ref is not null and exists (select 1 from wa_outbox w where w.ref = new.ref) then return new; end if;
  select w.id into o from wa_outbox w
   where w.purpose = 'dlv_agent' and w.chat_id = new.chat_id and w.status = 'queued' and not w.send_now and w.media_path is null
     and w.created_at > now() - interval '15 minutes' and length(coalesce(w.text, '')) + length(new.text) < 3500
   order by w.id desc limit 1 for update skip locked;
  if o is null then return new; end if;
  update wa_outbox set text = text || E'\n\n— — —\n\n' || new.text where id = o;
  new.status := 'cancelled'; new.error := 'joined into message #' || o || ' (one message per agent)';
  return new;
exception when others then
  raise warning 'agent notice not joined: %', sqlerrm;   -- never blocks a notice: it is then sent on its own
  return new;
end $$;
revoke all on function public.wa_agent_digest() from public, anon, authenticated;
drop trigger if exists wa_outbox_zz_agent_digest on public.wa_outbox;   -- "zz": after wa_outbox_test_card (the test card's chat first)
create trigger wa_outbox_zz_agent_digest before insert on public.wa_outbox for each row execute function public.wa_agent_digest();
