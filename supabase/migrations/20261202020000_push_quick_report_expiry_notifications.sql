-- Create an in-app notification at quick-report expiry and dispatch FCM
-- through the application server, which owns the Firebase credentials.
create extension if not exists pg_cron;
create extension if not exists pg_net;

create or replace function public.try_parse_notification_metadata(value text)
returns jsonb
language plpgsql
immutable
strict
set search_path = pg_catalog
as $function$
begin
  return value::jsonb;
exception
  when invalid_text_representation then
    return '{}'::jsonb;
end;
$function$;

create or replace function public.expire_quick_phone_reports()
returns integer
language plpgsql
security definer
set search_path = pg_catalog, public, net, vault
as $function$
declare
  updated_count integer := 0;
  pending_notification_ids jsonb := '[]'::jsonb;
  webhook_url text;
  webhook_secret text;
begin
  with expired_candidates as materialized (
    select report.id
    from public.phone_reports as report
    where report.status = 'active'
      and report.report_mode = 'quick'
      and coalesce(
        public.try_parse_report_timestamp(to_jsonb(report)->>'expiry'),
        public.try_parse_report_timestamp(to_jsonb(report)->>'report_date') + interval '48 hours',
        public.try_parse_report_timestamp(to_jsonb(report)->>'created_at') + interval '48 hours'
      ) <= statement_timestamp()
    order by coalesce(
      public.try_parse_report_timestamp(to_jsonb(report)->>'expiry'),
      public.try_parse_report_timestamp(to_jsonb(report)->>'report_date') + interval '48 hours',
      public.try_parse_report_timestamp(to_jsonb(report)->>'created_at') + interval '48 hours'
    ), report.id
    limit 100
    for update skip locked
  ),
  expired_reports as (
    update public.phone_reports as report
    set status = 'rejected'
    from expired_candidates as candidate
    where report.id = candidate.id
      and report.status = 'active'
    returning report.id, report.user_id
  ),
  notification_candidates as (
    select
      expired.id as report_id,
      expired.user_id,
      case lower(left(coalesce(owner.language, 'ar'), 2))
        when 'en' then 'Quick report expired'
        when 'fr' then 'Signalement rapide expiré'
        when 'hi' then 'त्वरित रिपोर्ट की अवधि समाप्त'
        else 'انتهت مدة البلاغ السريع'
      end as title,
      case lower(left(coalesce(owner.language, 'ar'), 2))
        when 'en' then 'The quick-report period has ended. To complete the report, please upload the documents and create a permanent report.'
        when 'fr' then 'La période du signalement rapide est terminée. Pour compléter le signalement, veuillez téléverser les documents et créer un signalement permanent.'
        when 'hi' then 'त्वरित रिपोर्ट की अवधि समाप्त हो गई है। रिपोर्ट पूरी करने के लिए कृपया दस्तावेज़ अपलोड करें और स्थायी रिपोर्ट बनाएँ।'
        else 'انتهت مهلة البلاغ السريع. لتكملة البلاغ، برجاء رفع المستندات وإنشاء بلاغ دائم.'
      end as body
    from expired_reports as expired
    left join public.users as owner on owner.id::text = expired.user_id::text
    where expired.user_id is not null
  ),
  created_notifications as (
    insert into public.notifications (
      user_id,
      title,
      body,
      type,
      notification_type,
      is_read,
      created_at,
      metadata
    )
    select
      candidate.user_id,
      candidate.title,
      candidate.body,
      'quick_report_expired',
      'quick_report_expired',
      false,
      statement_timestamp(),
      jsonb_build_object(
        'source', 'quick_report_expiry',
        'report_id', candidate.report_id::text,
        'push_sent', false,
        'push_attempts', 0
      )::text
    from notification_candidates as candidate
    returning id, metadata
  )
  select count(distinct expired.id)
  into updated_count
  from expired_reports as expired
  left join created_notifications as created
    on public.try_parse_notification_metadata(created.metadata)->>'report_id' = expired.id::text;

  select coalesce(jsonb_agg(pending.id::text), '[]'::jsonb)
  into pending_notification_ids
  from (
    select notification.id
    from public.notifications as notification
    where notification.notification_type = 'quick_report_expired'
      and public.try_parse_notification_metadata(notification.metadata)->>'source' = 'quick_report_expiry'
      and public.try_parse_notification_metadata(notification.metadata)->>'push_sent' is distinct from 'true'
      and coalesce(
        nullif(public.try_parse_notification_metadata(notification.metadata)->>'push_attempts', '')::integer,
        0
      ) < 10
      and notification.created_at >= statement_timestamp() - interval '7 days'
    order by notification.created_at, notification.id
    limit 100
  ) as pending;

  if jsonb_array_length(pending_notification_ids) > 0 then
    select secret.decrypted_secret
    into webhook_url
    from vault.decrypted_secrets as secret
    where secret.name = 'quick_report_expiry_webhook_url'
    limit 1;

    select secret.decrypted_secret
    into webhook_secret
    from vault.decrypted_secrets as secret
    where secret.name = 'quick_report_expiry_webhook_secret'
    limit 1;

    if webhook_url is null or webhook_secret is null then
      raise warning 'Quick-report push webhook is not configured in Supabase Vault.';
    else
      perform net.http_post(
        url := webhook_url,
        body := jsonb_build_object('notification_ids', pending_notification_ids),
        headers := jsonb_build_object(
          'Content-Type', 'application/json',
          'x-quick-report-expiry-secret', webhook_secret
        ),
        timeout_milliseconds := 10000
      );
    end if;
  end if;

  return updated_count;
end;
$function$;

revoke all on function public.expire_quick_phone_reports() from public, anon, authenticated;
revoke all on function public.try_parse_notification_metadata(text) from public, anon, authenticated;

-- Re-register the existing job so it also retries notifications not yet pushed.
do $block$
declare
  existing_job record;
begin
  for existing_job in
    select jobid
    from cron.job
    where jobname = 'expire-quick-phone-reports'
  loop
    perform cron.unschedule(existing_job.jobid);
  end loop;

  perform cron.schedule(
    'expire-quick-phone-reports',
    '* * * * *',
    'select public.expire_quick_phone_reports();'
  );
end;
$block$;

select public.expire_quick_phone_reports();
