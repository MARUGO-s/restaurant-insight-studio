-- Apply as postgres in one migration transaction. Do not seed an owner here.
-- The postgres operator separately calls ris_hermes_cloud_ingest.bind_owner(uuid,text)
-- with an independently verified expected UUID and email. A postgres-only DELETE
-- of the singleton disables both RPCs. No caller can choose a report owner or label.
do $$
begin
  if current_user <> 'postgres' then
    raise exception 'Apply Hermes cloud ingest migration as postgres' using errcode = '42501';
  end if;
end;
$$;
create schema ris_hermes_cloud_ingest authorization postgres;
revoke all on schema ris_hermes_cloud_ingest from public, anon, authenticated, service_role;

create table ris_hermes_cloud_ingest.owner_binding (
  singleton boolean primary key default true check (singleton),
  owner_id uuid not null references auth.users (id) on delete cascade,
  verified_email text collate "C" not null check (octet_length(verified_email) between 1 and 320)
);
revoke all on table ris_hermes_cloud_ingest.owner_binding from public, anon, authenticated, service_role;

-- Reuse the same account eligibility predicate for provisioning and every request.
create function ris_hermes_cloud_ingest.eligible_owner(p_owner_id uuid, p_expected_email text)
returns uuid
language sql stable security invoker set search_path = ''
as $$
  select u.id from auth.users u
    where u.id = p_owner_id
      and octet_length(p_expected_email) between 1 and 320
      and p_expected_email collate "C" ~ '^[^[:space:]@]+@[^[:space:]@]+$'
      and lower(u.email collate "C") = lower(p_expected_email collate "C")
      and u.email_confirmed_at is not null
      and u.deleted_at is null
      and not coalesce(u.is_anonymous, false)
      and (u.banned_until is null or u.banned_until <= statement_timestamp());
$$;
revoke all on function ris_hermes_cloud_ingest.eligible_owner(uuid,text) from public, anon, authenticated, service_role;

create function ris_hermes_cloud_ingest.bind_owner(p_owner_id uuid, p_expected_email text)
returns void
language plpgsql volatile security invoker set search_path = ''
as $$
begin
  if current_user <> 'postgres' then
    raise exception 'Only postgres may bind the Hermes cloud owner' using errcode = '42501';
  end if;
  insert into ris_hermes_cloud_ingest.owner_binding (singleton, owner_id, verified_email)
    select true, u.id, lower(p_expected_email collate "C")
    from ris_hermes_cloud_ingest.eligible_owner(p_owner_id, p_expected_email) u(id)
    where u.id is not null
    on conflict (singleton) do update
      set owner_id = excluded.owner_id, verified_email = excluded.verified_email;
  if not found then
    raise exception 'Invalid Hermes cloud owner binding' using errcode = '22023';
  end if;
end;
$$;
revoke all on function ris_hermes_cloud_ingest.bind_owner(uuid,text) from public, anon, authenticated, service_role;

create function ris_hermes_cloud_ingest.require_owner()
returns uuid
language plpgsql stable security invoker set search_path = ''
as $$
declare
  v_owner_id uuid;
begin
  select ris_hermes_cloud_ingest.eligible_owner(b.owner_id, b.verified_email) into v_owner_id
    from ris_hermes_cloud_ingest.owner_binding b where b.singleton;
  if v_owner_id is null then
    raise exception 'Hermes cloud ingest is disabled' using errcode = '55000';
  end if;
  return v_owner_id;
end;
$$;
revoke all on function ris_hermes_cloud_ingest.require_owner() from public, anon, authenticated, service_role;

-- The same exact target validation guards save and status. Accept historical
-- issues since 2000 up to the current calendar day in Japan, independent of
-- the connection TimeZone, DateStyle or the scheduling host's clock zone.
create function ris_hermes_cloud_ingest.validate_target(p_store_slug text, p_report_date date, p_content_sha256 text)
returns text
language plpgsql stable security invoker set search_path = ''
as $$
declare
  v_store_name text;
begin
  if p_store_slug is null or octet_length(p_store_slug) not between 1 and 80
    or p_report_date is null
    or p_report_date not between date '2000-01-01' and (statement_timestamp() at time zone 'Asia/Tokyo')::date
    or p_content_sha256 is null or octet_length(p_content_sha256) <> 64
    or p_content_sha256 collate "C" !~ '^[0-9a-f]{64}$' then
    raise exception 'Invalid Hermes cloud report target' using errcode = '22023';
  end if;
  v_store_name := case p_store_slug collate "C"
    when 'bistro-cavacava' then 'BISTRO CAVA CAVA（ビストロ サヴァサヴァ）'
    when 'marugo-shinjuku' then 'MARUGO 新宿三丁目 1号店'
    when 'marugo-yotsuya' then 'マルゴ四谷 / MARUGO YOTSUYA'
    when 'sushi-koruri' then '鮨こるり / SUSHI KORURI'
    when 'marugo-s' then 'マルゴエス / MARUGO S'
  end;
  if v_store_name is null then
    raise exception 'Invalid Hermes cloud report target' using errcode = '22023';
  end if;
  return v_store_name;
end;
$$;
revoke all on function ris_hermes_cloud_ingest.validate_target(text,date,text) from public, anon, authenticated, service_role;

create function public.restaurant_insight_cloud_ingest_hermes(
  p_store_slug text, p_report_date date, p_report_html text, p_content_sha256 text
) returns jsonb
language plpgsql volatile security definer set search_path = ''
as $$
declare
  v_store_name text := ris_hermes_cloud_ingest.validate_target(p_store_slug, p_report_date, p_content_sha256);
  v_owner_id uuid;
begin
  if p_report_html is null or octet_length(p_report_html) not between 1 and 4194304 then
    raise exception 'Invalid Hermes cloud report body' using errcode = '22023';
  end if;
  if p_report_html collate "C" !~ '[^[:space:]]' then
    raise exception 'Invalid Hermes cloud report body' using errcode = '22023';
  end if;
  v_owner_id := ris_hermes_cloud_ingest.require_owner();
  -- Take the exact legacy series lock before revalidating admission. This
  -- prevents a queued upload from surviving a committed disable/rebinding.
  perform pg_advisory_xact_lock(hashtextextended('ris:hermes:' || v_owner_id::text || ':' || p_store_slug || ':' ||
    (p_report_date - date '2000-01-01')::text, 0));
  -- Lock account, then binding, through commit so a later operator action
  -- waits for an already-admitted save. A stale upload may not change owner.
  perform 1 from auth.users where id = v_owner_id for share;
  perform 1 from ris_hermes_cloud_ingest.owner_binding where singleton and owner_id = v_owner_id for share;
  if not found or ris_hermes_cloud_ingest.require_owner() is distinct from v_owner_id then
    raise exception 'Hermes cloud ingest is disabled' using errcode = '55000';
  end if;
  -- The legacy importer reuses the held lock and verifies the actual bytes.
  return public.restaurant_insight_import_hermes_report(
    v_owner_id, p_store_slug, v_store_name, p_report_date, p_report_html, p_content_sha256
  );
end;
$$;
revoke all on function public.restaurant_insight_cloud_ingest_hermes(text,date,text,text)
  from public, anon, authenticated, service_role;
grant execute on function public.restaurant_insight_cloud_ingest_hermes(text,date,text,text) to service_role;

create function public.restaurant_insight_cloud_verify_hermes(
  p_store_slug text, p_report_date date, p_content_sha256 text
) returns jsonb
language plpgsql stable security definer set search_path = ''
as $$
declare
  v_owner_id uuid;
  v_id uuid;
  v_revision integer;
  v_actual_sha256 text;
begin
  perform ris_hermes_cloud_ingest.validate_target(p_store_slug, p_report_date, p_content_sha256);
  v_owner_id := ris_hermes_cloud_ingest.require_owner();
  select r.id, r.revision, encode(extensions.digest(convert_to(r.report_html, 'UTF8'), 'sha256'), 'hex')
    into v_id, v_revision, v_actual_sha256
    from public.restaurant_insight_hermes_reports r
    where r.owner_id = v_owner_id and r.store_slug = p_store_slug and r.report_date = p_report_date
      and r.content_sha256 = p_content_sha256;
  if not found then
    return null;
  end if;
  if v_actual_sha256 collate "C" is distinct from p_content_sha256 then
    raise exception 'Stored Hermes report SHA-256 mismatch' using errcode = '22000';
  end if;
  return jsonb_build_object('id', v_id, 'revision', v_revision, 'content_sha256', v_actual_sha256);
end;
$$;
revoke all on function public.restaurant_insight_cloud_verify_hermes(text,date,text)
  from public, anon, authenticated, service_role;
grant execute on function public.restaurant_insight_cloud_verify_hermes(text,date,text) to service_role;
