-- 6 Dec 2026 – price list per GlobeMed item and provider, offer as a net price, lines learned from the approvals
--   item_code    the GlobeMed item code (same item written differently = one item)
--   provider     the provider the price / offer is for; empty = every provider (a provider's own line wins)
--   offer_price  offer kind 'net_price': the price per unit after the offer
--   source       'manual' (typed by a manager) or 'learned' (created from the amounts of the approvals, then checked)
-- Additive only: existing lines keep working unchanged (provider empty = every provider, source 'manual'). Audit trigger unchanged.
alter table public.psp_price add column if not exists item_code   text;
alter table public.psp_price add column if not exists provider    text;
alter table public.psp_price add column if not exists offer_price numeric check (offer_price is null or offer_price >= 0);
alter table public.psp_price add column if not exists source      text not null default 'manual';
alter table public.psp_price drop constraint if exists psp_price_source_check;
alter table public.psp_price add constraint psp_price_source_check check (source in ('manual', 'learned'));
alter table public.psp_price drop constraint if exists psp_price_offer_kind_check;
alter table public.psp_price add constraint psp_price_offer_kind_check check (offer_kind in ('none', 'discount', 'free_units', 'net_price'));
create index if not exists psp_price_item on public.psp_price (item_code, valid_from desc) where item_code is not null;
