-- 9 Dec 2026: the picture-library job read every email of the last 120 days (with their full content) every hour.
-- On the project's small disk that used up the daily disk-speed allowance and helped take the helpdesk down twice.
-- It now runs once a night (02:20 UTC = 04:20 Cairo); the library is the same, only updated daily instead of hourly.
-- Undo: select cron.schedule('img_lib_learn', '20 * * * *', $$set statement_timeout = '5min'; select public.img_lib_learn();$$);
do $do$ begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    perform cron.unschedule('img_lib_learn') where exists (select 1 from cron.job where jobname = 'img_lib_learn');
    perform cron.schedule('img_lib_learn', '20 2 * * *', $$set statement_timeout = '5min'; select public.img_lib_learn();$$);
  end if;
end $do$;
