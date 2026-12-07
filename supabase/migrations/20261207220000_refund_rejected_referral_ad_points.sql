begin;

alter table public.business_referral_ad_redemptions
  add column if not exists refunded_at timestamptz;

create or replace function public.admin_reject_ad_and_refund_referral_points(
  p_ad_payment_id text,
  p_update_data jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ad public.ads_payment%rowtype;
  v_updated_ad public.ads_payment%rowtype;
  v_redemption public.business_referral_ad_redemptions%rowtype;
  v_balance integer;
  v_refunded_points integer := 0;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'Service role required' using errcode = '42501';
  end if;

  if p_ad_payment_id is null
    or p_update_data is null
    or lower(coalesce(p_update_data->>'status', '')) <> 'rejected' then
    raise exception 'A rejected ad update is required';
  end if;

  select *
  into v_ad
  from public.ads_payment
  where id::text = p_ad_payment_id
  for update;

  if not found then
    return jsonb_build_object('success', false, 'reason', 'ad_not_found');
  end if;

  v_updated_ad := jsonb_populate_record(
    v_ad,
    p_update_data || jsonb_build_object('status', 'rejected')
  );

  update public.ads_payment
  set is_active = false,
      status = 'rejected',
      amount = v_updated_ad.amount,
      paymob_order_id = v_updated_ad.paymob_order_id,
      ads_payment_id = v_updated_ad.ads_payment_id
  where id = v_ad.id
  returning * into v_ad;

  if v_ad.transaction = 'referral_points_publish' then
    select *
    into v_redemption
    from public.business_referral_ad_redemptions
    where ad_payment_id = v_ad.id::text
    for update;

    if not found then
      raise exception 'Referral ad redemption record not found';
    end if;

    if v_redemption.refunded_at is null then
      update public.business_points
      set points = points + v_redemption.points_cost,
          updated_at = now()
      where business_id = v_redemption.business_id
      returning points into v_balance;

      if not found then
        raise exception 'Referral points balance not found';
      end if;

      update public.business_referral_ad_redemptions
      set refunded_at = now()
      where id = v_redemption.id;

      v_refunded_points := v_redemption.points_cost;
    end if;
  end if;

  return jsonb_build_object(
    'success', true,
    'ad', to_jsonb(v_ad),
    'refunded_points', v_refunded_points
  );
end;
$$;

revoke all on function public.admin_reject_ad_and_refund_referral_points(text, jsonb) from public, anon, authenticated;
grant execute on function public.admin_reject_ad_and_refund_referral_points(text, jsonb) to service_role;

notify pgrst, 'reload schema';
commit;
