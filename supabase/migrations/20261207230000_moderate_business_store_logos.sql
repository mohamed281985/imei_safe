begin;

alter table public.businesses
  add column if not exists pending_store_logo_path text,
  add column if not exists store_logo_review_status text not null default 'approved',
  add column if not exists store_logo_submitted_at timestamptz,
  add column if not exists store_logo_reviewed_at timestamptz,
  add column if not exists store_logo_reviewed_by uuid references public.users(id) on delete set null;

do $$
begin
  if not exists (
    select 1
    from pg_constraint
    where conname = 'businesses_store_logo_review_status_check'
      and conrelid = 'public.businesses'::regclass
  ) then
    alter table public.businesses
      add constraint businesses_store_logo_review_status_check
      check (store_logo_review_status in ('approved', 'pending', 'rejected'));
  end if;
end;
$$;

create index if not exists businesses_pending_store_logo_review_idx
  on public.businesses (store_logo_submitted_at desc)
  where store_logo_review_status = 'pending'
    and pending_store_logo_path is not null;

commit;
