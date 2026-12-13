begin;

-- Managed Supabase provides pg_cron. Database-only test runners exercise the processor directly.
do $$
begin
  if exists (select 1 from pg_available_extensions where name = 'pg_cron') then
    create extension if not exists pg_cron;
    perform cron.schedule('ondo-deadline-alerts', '*/5 * * * *', 'select ondo_private.deliver_due_notices()');
  end if;
end;
$$;

commit;
