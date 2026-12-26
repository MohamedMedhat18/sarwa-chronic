-- 26 Dec 2026 (help desk audit): three small tables could be read by any signed-in account, also one an admin had switched off.
-- They now follow the same rule as every other team table: an active team member. No data is changed.
-- Before running, check that is_member() looks at profiles.active:  select pg_get_functiondef('public.is_member()'::regprocedure);
-- Undo: the same three policies with "using (true)".
drop policy if exists agent_presence_read on public.agent_presence;
create policy agent_presence_read on public.agent_presence for select to authenticated using ((select public.is_member()));
drop policy if exists presence_config_read on public.presence_config;
create policy presence_config_read on public.presence_config for select to authenticated using ((select public.is_member()));
drop policy if exists dlv_case_wa_read on public.dlv_case_wa;
create policy dlv_case_wa_read on public.dlv_case_wa for select to authenticated using ((select public.is_member()));
