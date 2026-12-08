begin;

alter table public.businesses
  add column if not exists reviewed_store_logo_path text;

commit;
