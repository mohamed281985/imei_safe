begin;

alter table public.businesses
  add column if not exists referral_code text,
  add column if not exists referral_enabled boolean not null default true,
  add column if not exists referral_phone_points integer not null default 50,
  add column if not exists website_url text;

update public.businesses
set referral_code = 'STORE-' || replace(id::text, '-', '')::text
where referral_code is null or btrim(referral_code) = '';

alter table public.businesses
  alter column referral_code set not null;

create unique index if not exists businesses_referral_code_idx
  on public.businesses (referral_code);

create table if not exists public.business_points (
  business_id uuid primary key references public.businesses(id) on delete cascade,
  points integer not null default 0 check (points >= 0),
  updated_at timestamptz not null default now()
);

create table if not exists public.store_referral_rewards (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  user_id uuid not null references public.users(id) on delete cascade,
  phone_registration_id bigint not null,
  referral_code text not null,
  points integer not null check (points > 0),
  status text not null default 'active'
    check (status in ('active', 'reversed')),
  reversal_reason text,
  reversed_at timestamptz,
  created_at timestamptz not null default now(),
  unique (phone_registration_id)
);

create index if not exists store_referral_rewards_business_created_idx
  on public.store_referral_rewards (business_id, created_at desc);

create or replace function public.ensure_store_referral_code(p_business_id uuid)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_code text;
begin
  if auth.role() is distinct from 'service_role'
    and auth.uid() is distinct from (
      select business.user_id
      from public.businesses as business
      where business.id = p_business_id
    ) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;

  select business.referral_code
  into v_code
  from public.businesses as business
  where business.id = p_business_id
  for update;

  if not found then
    raise exception 'Business not found' using errcode = 'P0002';
  end if;

  if v_code is null or btrim(v_code) = '' then
    v_code := 'STORE-' || replace(p_business_id::text, '-', '');
    update public.businesses
    set referral_code = v_code
    where id = p_business_id;
  end if;

  insert into public.business_points (business_id, points)
  values (p_business_id, 0)
  on conflict (business_id) do nothing;

  return v_code;
end;
$$;

revoke all on function public.ensure_store_referral_code(uuid) from public, anon, authenticated;
grant execute on function public.ensure_store_referral_code(uuid) to service_role;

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

  select business.id, business.referral_code, business.referral_phone_points,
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

  v_points := greatest(coalesce(v_business.referral_phone_points, 0), 0);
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

create or replace function public.reverse_store_phone_referral(
  p_phone_registration_id bigint,
  p_reason text default 'phone_sold_or_removed'
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_reward public.store_referral_rewards%rowtype;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'Service role required' using errcode = '42501';
  end if;

  select *
  into v_reward
  from public.store_referral_rewards
  where phone_registration_id = p_phone_registration_id
  for update;

  if not found or v_reward.status <> 'active' then
    return jsonb_build_object('success', true, 'reversed', false);
  end if;

  if v_reward.created_at < now() - interval '24 hours' then
    return jsonb_build_object('success', true, 'reversed', false, 'reason', 'reward_window_elapsed');
  end if;

  update public.store_referral_rewards
  set status = 'reversed',
      reversal_reason = coalesce(nullif(btrim(p_reason), ''), 'phone_sold_or_removed'),
      reversed_at = now()
  where id = v_reward.id;

  update public.business_points
  set points = greatest(points - v_reward.points, 0),
      updated_at = now()
  where business_id = v_reward.business_id;

  return jsonb_build_object(
    'success', true,
    'reversed', true,
    'points', v_reward.points,
    'business_id', v_reward.business_id
  );
end;
$$;

revoke all on function public.reverse_store_phone_referral(bigint, text) from public, anon, authenticated;
grant execute on function public.reverse_store_phone_referral(bigint, text) to service_role;

create or replace function public.reverse_store_phone_referral_trigger(
  p_phone_registration_id bigint,
  p_reason text
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_reward public.store_referral_rewards%rowtype;
begin
  select *
  into v_reward
  from public.store_referral_rewards
  where phone_registration_id = p_phone_registration_id
    and status = 'active'
  for update;

  if not found or v_reward.created_at < now() - interval '24 hours' then
    return;
  end if;

  update public.store_referral_rewards
  set status = 'reversed',
      reversal_reason = p_reason,
      reversed_at = now()
  where id = v_reward.id;

  update public.business_points
  set points = greatest(points - v_reward.points, 0),
      updated_at = now()
  where business_id = v_reward.business_id;
end;
$$;

revoke all on function public.reverse_store_phone_referral_trigger(bigint, text) from public, anon, authenticated;

create or replace function public.handle_registered_phone_referral_reversal()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if tg_op = 'DELETE' then
    perform public.reverse_store_phone_referral_trigger(old.id, 'phone_removed');
    return old;
  end if;

  if tg_op = 'UPDATE'
    and lower(coalesce(new.status, '')) in ('transferred', 'sold', 'rejected', 'deleted')
    and lower(coalesce(old.status, '')) is distinct from lower(coalesce(new.status, '')) then
    perform public.reverse_store_phone_referral_trigger(
      new.id,
      case
        when lower(coalesce(new.status, '')) = 'rejected' then 'phone_registration_rejected'
        else 'phone_sold_or_removed'
      end
    );
  end if;

  return new;
end;
$$;

revoke all on function public.handle_registered_phone_referral_reversal() from public, anon, authenticated;

drop trigger if exists registered_phone_referral_reversal_trigger on public.registered_phones;
create trigger registered_phone_referral_reversal_trigger
after update or delete on public.registered_phones
for each row execute function public.handle_registered_phone_referral_reversal();

alter table public.business_points enable row level security;
alter table public.store_referral_rewards enable row level security;

revoke all on table public.business_points from public, anon, authenticated;
revoke all on table public.store_referral_rewards from public, anon, authenticated;

notify pgrst, 'reload schema';
commit;
