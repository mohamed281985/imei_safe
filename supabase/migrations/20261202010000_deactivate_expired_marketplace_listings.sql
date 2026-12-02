-- Deactivate expired phone and accessory listings independently of the web server.
create extension if not exists pg_cron;

create or replace function public.deactivate_expired_marketplace_listings()
returns integer
language plpgsql
security definer
set search_path = pg_catalog, public
as $function$
declare
  deactivated_count integer := 0;
  affected_count integer;
begin
  update public.phones
  set status = 'inactive'
  where status = 'active'
    and expires_at is not null
    and expires_at <= statement_timestamp();
  get diagnostics affected_count = row_count;
  deactivated_count := deactivated_count + affected_count;

  update public.accessories
  set status = 'inactive'
  where status = 'active'
    and expires_at is not null
    and expires_at <= statement_timestamp();
  get diagnostics affected_count = row_count;
  deactivated_count := deactivated_count + affected_count;

  return deactivated_count;
end;
$function$;

revoke all on function public.deactivate_expired_marketplace_listings() from public, anon, authenticated;

-- Fix already-expired listings now, then check every minute.
select public.deactivate_expired_marketplace_listings();

do $block$
declare
  existing_job record;
begin
  for existing_job in
    select jobid
    from cron.job
    where jobname = 'deactivate-expired-marketplace-listings'
  loop
    perform cron.unschedule(existing_job.jobid);
  end loop;

  perform cron.schedule(
    'deactivate-expired-marketplace-listings',
    '* * * * *',
    'select public.deactivate_expired_marketplace_listings();'
  );
end;
$block$;
