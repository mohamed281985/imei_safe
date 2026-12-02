-- Keep quick-report expiry reliable when the web server is asleep or restarting.
create extension if not exists pg_cron;

create or replace function public.try_parse_report_timestamp(value text)
returns timestamptz
language plpgsql
immutable
strict
set search_path = pg_catalog
as $function$
begin
  return value::timestamptz;
exception
  when invalid_datetime_format or datetime_field_overflow then
    return null;
end;
$function$;

create or replace function public.expire_quick_phone_reports()
returns integer
language plpgsql
security definer
set search_path = pg_catalog, public
as $function$
declare
  updated_count integer;
begin
  update public.phone_reports as report
  set status = 'rejected'
  where report.status = 'active'
    and report.report_mode = 'quick'
    and coalesce(
      public.try_parse_report_timestamp(to_jsonb(report)->>'expiry'),
      public.try_parse_report_timestamp(to_jsonb(report)->>'report_date') + interval '48 hours',
      public.try_parse_report_timestamp(to_jsonb(report)->>'created_at') + interval '48 hours'
    ) <= statement_timestamp();

  get diagnostics updated_count = row_count;
  return updated_count;
end;
$function$;

revoke all on function public.try_parse_report_timestamp(text) from public, anon, authenticated;
revoke all on function public.expire_quick_phone_reports() from public, anon, authenticated;

-- Immediately reconcile already-expired reports, then keep checking every minute.
select public.expire_quick_phone_reports();

do $block$
declare
  existing_job_id bigint;
begin
  select jobid
  into existing_job_id
  from cron.job
  where jobname = 'expire-quick-phone-reports';

  if existing_job_id is not null then
    perform cron.unschedule(existing_job_id);
  end if;

  perform cron.schedule(
    'expire-quick-phone-reports',
    '* * * * *',
    'select public.expire_quick_phone_reports();'
  );
end;
$block$;
