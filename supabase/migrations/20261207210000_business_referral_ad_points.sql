begin;

create table if not exists public.business_referral_ad_prices (
  duration_days integer primary key check (duration_days in (3, 7, 15)),
  points_cost integer not null check (points_cost > 0),
  is_active boolean not null default true,
  updated_at timestamptz not null default now(),
  updated_by uuid references public.users(id) on delete set null
);

insert into public.business_referral_ad_prices (duration_days, points_cost)
values (3, 50), (7, 100), (15, 150)
on conflict (duration_days) do nothing;

create table if not exists public.business_referral_ad_redemptions (
  id uuid primary key default gen_random_uuid(),
  request_id uuid not null unique,
  business_id uuid not null references public.businesses(id) on delete cascade,
  user_id uuid not null references public.users(id) on delete cascade,
  ad_payment_id text not null,
  duration_days integer not null check (duration_days in (3, 7, 15)),
  points_cost integer not null check (points_cost > 0),
  created_at timestamptz not null default now()
);

create index if not exists business_referral_ad_redemptions_business_created_idx
  on public.business_referral_ad_redemptions (business_id, created_at desc);

alter table public.business_referral_ad_prices enable row level security;
alter table public.business_referral_ad_redemptions enable row level security;

revoke all on table public.business_referral_ad_prices from public, anon, authenticated;
revoke all on table public.business_referral_ad_redemptions from public, anon, authenticated;
grant select, update on table public.business_referral_ad_prices to service_role;
grant select, insert on table public.business_referral_ad_redemptions to service_role;

create or replace function public.publish_business_ad_with_referral_points(
  p_user_id uuid,
  p_business_id uuid,
  p_request_id uuid,
  p_ad_data jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_business public.businesses%rowtype;
  v_duration integer;
  v_points_cost integer;
  v_balance integer;
  v_ad_id text;
  v_existing public.business_referral_ad_redemptions%rowtype;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'Service role required' using errcode = '42501';
  end if;

  if p_user_id is null or p_business_id is null or p_request_id is null or p_ad_data is null then
    raise exception 'User, business, request, and ad data are required';
  end if;

  select *
  into v_business
  from public.businesses
  where id = p_business_id and user_id = p_user_id
  for update;

  if not found then
    raise exception 'Business does not belong to user' using errcode = '42501';
  end if;

  insert into public.business_points (business_id, points)
  values (p_business_id, 0)
  on conflict (business_id) do nothing;

  select points
  into v_balance
  from public.business_points
  where business_id = p_business_id
  for update;

  select *
  into v_existing
  from public.business_referral_ad_redemptions
  where request_id = p_request_id;

  if found then
    if v_existing.user_id is distinct from p_user_id
      or v_existing.business_id is distinct from p_business_id then
      raise exception 'Request id already belongs to another user' using errcode = '42501';
    end if;

    return jsonb_build_object(
      'success', true,
      'already_processed', true,
      'ad_id', v_existing.ad_payment_id,
      'duration_days', v_existing.duration_days,
      'points_cost', v_existing.points_cost,
      'remaining_points', v_balance
    );
  end if;

  v_duration := nullif(p_ad_data->>'duration_days', '')::integer;
  if v_duration is null or v_duration not in (3, 7, 15) then
    return jsonb_build_object('success', false, 'reason', 'invalid_duration');
  end if;

  select points_cost
  into v_points_cost
  from public.business_referral_ad_prices
  where duration_days = v_duration and is_active = true;

  if not found then
    return jsonb_build_object('success', false, 'reason', 'duration_unavailable');
  end if;

  if v_balance < v_points_cost then
    return jsonb_build_object(
      'success', false,
      'reason', 'insufficient_points',
      'required_points', v_points_cost,
      'remaining_points', v_balance
    );
  end if;

  insert into public.ads_payment (
    user_id,
    store_name,
    image_url,
    whatsapp,
    duration_days,
    latitude,
    longitude,
    phone,
    country_code,
    upload_date,
    expires_at,
    is_paid,
    payment_status,
    type,
    amount,
    is_active,
    status,
    transaction,
    merchant_order_id
  )
  values (
    p_user_id,
    v_business.store_name,
    p_ad_data->>'image_url',
    coalesce((p_ad_data->>'whatsapp')::boolean, false),
    v_duration,
    nullif(p_ad_data->>'latitude', '')::double precision,
    nullif(p_ad_data->>'longitude', '')::double precision,
    p_ad_data->>'phone',
    p_ad_data->>'country_code',
    now(),
    now() + make_interval(days => v_duration),
    true,
    'paid',
    'publish',
    0,
    false,
    'pending',
    'referral_points_publish',
    'REFERRAL-' || p_request_id::text
  )
  returning id::text into v_ad_id;

  update public.business_points
  set points = points - v_points_cost,
      updated_at = now()
  where business_id = p_business_id;

  insert into public.business_referral_ad_redemptions (
    request_id,
    business_id,
    user_id,
    ad_payment_id,
    duration_days,
    points_cost
  )
  values (
    p_request_id,
    p_business_id,
    p_user_id,
    v_ad_id,
    v_duration,
    v_points_cost
  );

  return jsonb_build_object(
    'success', true,
    'already_processed', false,
    'ad_id', v_ad_id,
    'duration_days', v_duration,
    'points_cost', v_points_cost,
    'remaining_points', v_balance - v_points_cost
  );
end;
$$;

revoke all on function public.publish_business_ad_with_referral_points(uuid, uuid, uuid, jsonb) from public, anon, authenticated;
grant execute on function public.publish_business_ad_with_referral_points(uuid, uuid, uuid, jsonb) to service_role;

notify pgrst, 'reload schema';
commit;
