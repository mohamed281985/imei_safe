begin;

create table if not exists public.store_referral_settings (
  id smallint primary key default 1 check (id = 1),
  phone_registration_points integer not null default 50
    check (phone_registration_points between 0 and 1000000),
  updated_at timestamptz not null default now(),
  updated_by uuid references public.users(id) on delete set null
);

insert into public.store_referral_settings (id, phone_registration_points)
values (1, 50)
on conflict (id) do nothing;

alter table public.store_referral_settings enable row level security;
revoke all on table public.store_referral_settings from public, anon, authenticated;
grant select, update on table public.store_referral_settings to service_role;

create or replace function public.complete_store_phone_referral(
  p_user_id uuid,
  p_phone_registration_id bigint,
  p_referral_code text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_business record;
  v_role text;
  v_phone record;
  v_reward public.store_referral_rewards%rowtype;
  v_points integer;
begin
  if auth.role() is distinct from 'service_role'
    and auth.uid() is distinct from p_user_id then
    raise exception 'Not allowed' using errcode = '42501';
  end if;

  select role
  into v_role
  from public.users
  where id = p_user_id;

  if coalesce(v_role, '') ~ '(business|admin|seller)' then
    return jsonb_build_object('success', false, 'reason', 'business_account');
  end if;

  select business.id, business.referral_code,
         business.referral_enabled, business.status
  into v_business
  from public.businesses as business
  where business.referral_code = btrim(p_referral_code)
  for update;

  if not found
    or v_business.referral_enabled is distinct from true
    or v_business.status is distinct from 'approved' then
    return jsonb_build_object('success', false, 'reason', 'invalid_referral');
  end if;

  select id, user_id, status, registration_date, created_at
  into v_phone
  from public.registered_phones
  where id = p_phone_registration_id
  for update;

  if not found or v_phone.user_id is distinct from p_user_id then
    return jsonb_build_object('success', false, 'reason', 'phone_not_found');
  end if;

  select greatest(coalesce(phone_registration_points, 0), 0)
  into v_points
  from public.store_referral_settings
  where id = 1;

  v_points := coalesce(v_points, 0);
  if v_points <= 0 then
    return jsonb_build_object('success', false, 'reason', 'points_disabled');
  end if;

  begin
    insert into public.store_referral_rewards (
      business_id,
      user_id,
      phone_registration_id,
      referral_code,
      points,
      status
    ) values (
      v_business.id,
      p_user_id,
      p_phone_registration_id,
      v_business.referral_code,
      v_points,
      'active'
    ) returning * into v_reward;
  exception
    when unique_violation then
      select *
      into v_reward
      from public.store_referral_rewards
      where phone_registration_id = p_phone_registration_id;

      return jsonb_build_object(
        'success', true,
        'already_awarded', true,
        'points', v_reward.points,
        'business_id', v_reward.business_id
      );
  end;

  insert into public.business_points (business_id, points)
  values (v_business.id, v_points)
  on conflict (business_id)
  do update set
    points = public.business_points.points + excluded.points,
    updated_at = now();

  return jsonb_build_object(
    'success', true,
    'already_awarded', false,
    'points', v_points,
    'business_id', v_business.id
  );
end;
$$;

revoke all on function public.complete_store_phone_referral(uuid, bigint, text) from public, anon, authenticated;
grant execute on function public.complete_store_phone_referral(uuid, bigint, text) to service_role;

commit;
