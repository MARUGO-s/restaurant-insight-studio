-- Apply as postgres in one migration transaction. The trusted importer resolves
-- the single authorized existing account; no account identifier belongs here.
create table public.restaurant_insight_hermes_reports (
  id uuid primary key default pg_catalog.gen_random_uuid(),
  owner_id uuid not null references auth.users (id) on delete cascade,
  store_slug text collate "C" not null check (
    octet_length(store_slug) between 1 and 80 and store_slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'
  ),
  store_name text not null check (char_length(store_name) between 1 and 120 and store_name ~ '[^[:space:]]'),
  report_date date not null check (report_date between date '0001-01-01' and date '9999-12-31'),
  revision integer not null check (revision > 0),
  content_sha256 text collate "C" not null check (content_sha256 ~ '^[0-9a-f]{64}$'),
  report_html text not null check (octet_length(report_html) between 1 and 4194304),
  created_at timestamptz not null default now(),
  unique (owner_id, store_slug, report_date, revision),
  unique (owner_id, store_slug, report_date, content_sha256)
);

alter table public.restaurant_insight_hermes_reports enable row level security;
revoke all on table public.restaurant_insight_hermes_reports from public, anon, authenticated, service_role;
grant select on table public.restaurant_insight_hermes_reports to authenticated;
create policy restaurant_insight_hermes_reports_select_own
  on public.restaurant_insight_hermes_reports for select to authenticated
  using (owner_id = (select auth.uid()));

-- Only the trusted postgres Management writer calls this function, after binding
-- the configured email and UUID in the same SQL statement. No API role may call it.
create function public.restaurant_insight_import_hermes_report(
  p_owner_id uuid, p_store_slug text, p_store_name text, p_report_date date,
  p_report_html text, p_content_sha256 text
) returns jsonb
language plpgsql volatile security definer set search_path = ''
as $$
declare
  v_id uuid;
  v_revision integer;
  v_inserted boolean := false;
begin
  if p_owner_id is null or p_store_slug is null or octet_length(p_store_slug) not between 1 and 80
     or p_store_slug collate "C" !~ '^[a-z0-9]+(-[a-z0-9]+)*$'
     or p_store_name is null or char_length(p_store_name) not between 1 and 120 or p_store_name !~ '[^[:space:]]'
     or p_report_date is null or p_report_date not between date '0001-01-01' and date '9999-12-31'
     or p_report_html is null or octet_length(p_report_html) not between 1 and 4194304
     or p_content_sha256 is null or octet_length(p_content_sha256) <> 64 then
    raise exception 'Invalid Hermes report input' using errcode = '22023';
  end if;
  if p_content_sha256 collate "C" <> encode(extensions.digest(convert_to(p_report_html, 'UTF8'), 'sha256'), 'hex') then
    raise exception 'Hermes report SHA-256 mismatch' using errcode = '22023';
  end if;

  -- Serialize even the first insert when no row exists to lock. DateStyle and
  -- timezone cannot change this key; a hash collision only serializes extra work.
  perform pg_advisory_xact_lock(hashtextextended('ris:hermes:' || p_owner_id::text || ':' || p_store_slug || ':' ||
    (p_report_date - date '2000-01-01')::text, 0));
  select r.id, r.revision into v_id, v_revision
    from public.restaurant_insight_hermes_reports r
    where r.owner_id = p_owner_id and r.store_slug = p_store_slug and r.report_date = p_report_date
      and r.content_sha256 = p_content_sha256;
  if not found then
    select coalesce(max(r.revision), 0) + 1 into v_revision from public.restaurant_insight_hermes_reports r
      where r.owner_id = p_owner_id and r.store_slug = p_store_slug and r.report_date = p_report_date;
    insert into public.restaurant_insight_hermes_reports
      (owner_id, store_slug, store_name, report_date, revision, content_sha256, report_html)
      values (p_owner_id, p_store_slug, p_store_name, p_report_date, v_revision, p_content_sha256, p_report_html)
      returning id into v_id;
    v_inserted := true;
  end if;
  return jsonb_build_object('id', v_id, 'revision', v_revision, 'content_sha256', p_content_sha256, 'inserted', v_inserted);
end;
$$;
revoke all on function public.restaurant_insight_import_hermes_report(uuid,text,text,date,text,text)
  from public, anon, authenticated, service_role;
grant execute on function public.restaurant_insight_import_hermes_report(uuid,text,text,date,text,text)
  to postgres;
