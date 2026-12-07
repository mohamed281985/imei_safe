begin;

create or replace function public.fn_trigger_copy_ad()
returns trigger
language plpgsql
security definer
set search_path = ''
as $function$
begin
  if old.is_active = false
    and new.is_active = true
    and (
      new.status = 'approved'
      or new.transaction = 'admin_publish'
    ) then
    insert into public.publish_ad (
      ad_id,
      image_url,
      expires_at,
      user_id,
      latitude,
      longitude,
      whatsapp,
      is_active,
      phone,
      transaction
    )
    values (
      new.id,
      new.image_url,
      new.expires_at,
      new.user_id,
      new.latitude,
      new.longitude,
      new.whatsapp,
      new.is_active,
      new.phone,
      new.transaction
    )
    on conflict (ad_id) do update
    set image_url = new.image_url,
        expires_at = new.expires_at,
        user_id = new.user_id,
        latitude = new.latitude,
        longitude = new.longitude,
        whatsapp = new.whatsapp,
        is_active = new.is_active,
        phone = new.phone,
        transaction = excluded.transaction;
  end if;

  if old.is_active = true and new.is_active = false then
    update public.publish_ad
    set is_active = false,
        transaction = new.transaction
    where ad_id = new.id;
  end if;

  return new;
end;
$function$;

commit;
