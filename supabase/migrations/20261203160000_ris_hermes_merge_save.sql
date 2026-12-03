-- Apply as postgres in one migration transaction. Reuse the existing binding;
-- do not change app report permissions, jobs, shares, or the Hermes importer.
do $$
begin
  if current_user <> 'postgres' then
    raise exception 'Apply Hermes merge migration as postgres' using errcode = '42501';
  end if;
end;
$$;

-- Remember registrations even when the normal trash UI permanently purges the
-- app row. Bind the original input and output digests at first save; retain no
-- report bodies and no FK to an input or output report.
-- Account deletion removes the corresponding private registration metadata.
create table ris_hermes_cloud_ingest.hermes_merge_registrations (
  owner_id uuid not null references auth.users(id) on delete cascade,
  prior_id uuid not null,
  hermes_id uuid not null,
  report_id uuid not null,
  prior_sha256 text collate "C" not null check (prior_sha256 ~ '^[0-9a-f]{64}$'),
  hermes_sha256 text collate "C" not null check (hermes_sha256 ~ '^[0-9a-f]{64}$'),
  report_sha256 text collate "C" not null check (report_sha256 ~ '^[0-9a-f]{64}$'),
  primary key (owner_id,prior_id,hermes_id),
  unique (owner_id,report_id)
);
revoke all on table ris_hermes_cloud_ingest.hermes_merge_registrations
  from public, anon, authenticated, service_role;

create function ris_hermes_cloud_ingest.hermes_merge_official_url(p_slug text)
returns text language sql immutable security invoker set search_path = '' as $$
  select case p_slug collate "C"
    when 'bistro-cavacava' then 'https://www.bistro-cavacava.com/'
    when 'marugo-shinjuku' then 'https://bar-maru5.com/'
    when 'marugo-yotsuya' then 'https://marugo-s.com/yotsuya/'
    when 'sushi-koruri' then 'https://sushi-koruri.com/'
    when 'marugo-s' then 'https://marugo-s.com/s/'
  end
$$;
revoke all on function ris_hermes_cloud_ingest.hermes_merge_official_url(text)
  from public, anon, authenticated, service_role;

create function ris_hermes_cloud_ingest.check_hermes_merge_target(
  p_prior_id uuid, p_hermes_id uuid, p_prior_sha256 text, p_hermes_sha256 text, p_report_sha256 text
) returns void language plpgsql immutable security invoker set search_path = '' as $$
begin
  if p_prior_id is null or p_hermes_id is null or p_prior_id = p_hermes_id or exists (
    select from unnest(array[p_prior_sha256, p_hermes_sha256, p_report_sha256]) h(sha)
    where sha is null or octet_length(sha) <> 64 or sha collate "C" !~ '^[0-9a-f]{64}$'
  ) then
    raise exception 'Invalid Hermes merge target' using errcode = '22023';
  end if;
end;
$$;
revoke all on function ris_hermes_cloud_ingest.check_hermes_merge_target(uuid,uuid,text,text,text)
  from public, anon, authenticated, service_role;

create function ris_hermes_cloud_ingest.check_hermes_merge_body(
  p_prior_id uuid, p_hermes_id uuid, p_report_sha256 text, p_report text
) returns void language plpgsql immutable security invoker set search_path = '' as $$
declare
  v_body jsonb;
begin
  if p_report is null or octet_length(p_report) not between 1 and 1048576 then
    raise exception 'Invalid Hermes merge body or SHA-256' using errcode = '22023';
  end if;
  if encode(extensions.digest(convert_to(p_report,'UTF8'),'sha256'),'hex') collate "C" is distinct from p_report_sha256 then
    raise exception 'Invalid Hermes merge body or SHA-256' using errcode = '22023';
  end if;
  begin
    if p_report is json object with unique keys then
      v_body := p_report::jsonb;
    end if;
  exception when data_exception or program_limit_exceeded then
    raise exception 'Invalid Hermes merge JSON' using errcode = '22023';
  end;
  -- Accept only the direct document; the renderer can prefer a report envelope.
  if v_body is null
    or jsonb_typeof(v_body->'merge') is distinct from 'object'
    or v_body #> '{merge,sourceReportIds}' is distinct from jsonb_build_array(p_prior_id,p_hermes_id)
    or jsonb_typeof(v_body->'keyFindings') is distinct from 'array'
    or jsonb_typeof(v_body->'actionPlan') is distinct from 'array'
    or jsonb_typeof(v_body->'detailSections') is distinct from 'array'
    or v_body ? 'report'
    or v_body ? 'referenceFiles' then
    raise exception 'Invalid Hermes merge JSON structure' using errcode = '22023';
  end if;
  if jsonb_array_length(v_body->'detailSections') not between 1 and 128 or exists (
    select from jsonb_array_elements((v_body->'keyFindings') || (v_body->'actionPlan') || (v_body->'detailSections')) e(value)
    where jsonb_typeof(e.value) <> 'object'
  ) or (
    select count(*) from jsonb_array_elements(v_body->'detailSections') s(section)
    where section->'id' = '"owner-merge-lineage-v1"'::jsonb
  ) <> 1 then
    raise exception 'Invalid Hermes merge lineage section' using errcode = '22023';
  end if;
end;
$$;
revoke all on function ris_hermes_cloud_ingest.check_hermes_merge_body(uuid,uuid,text,text)
  from public, anon, authenticated, service_role;

-- Save has already acquired both direct SHARE row locks before invoking this
-- check. Verify instead uses the caller's one statement snapshot, without locks.
create function ris_hermes_cloud_ingest.check_hermes_merge_sources(
  p_owner uuid, p_prior_id uuid, p_hermes_id uuid, p_prior_sha256 text, p_hermes_sha256 text
) returns text language plpgsql stable security invoker set search_path = '' as $$
declare
  v_prior public.restaurant_insight_reports%rowtype;
  v_hermes public.restaurant_insight_hermes_reports%rowtype;
  v_official text;
  v_invalid_ancestry boolean;
begin
  select r.* into v_prior from public.restaurant_insight_reports r
    where r.id = p_prior_id and r.user_id = p_owner and r.source = 'merged' and r.deleted_at is null;
  if not found then
    raise exception 'Invalid Hermes merge originals' using errcode = '22023';
  end if;
  select h.* into v_hermes from public.restaurant_insight_hermes_reports h
    where h.id = p_hermes_id and h.owner_id = p_owner;
  if not found then
    raise exception 'Invalid Hermes merge originals' using errcode = '22023';
  end if;
  v_official := ris_hermes_cloud_ingest.hermes_merge_official_url(v_hermes.store_slug);
  -- Admit only the pinned HTTPS top path, with exact www/no-www and one
  -- trailing slash/no trailing slash forms. No name inference, path prefix,
  -- query, fragment, port, percent encoding or mutable alias registry.
  if v_official is null or regexp_replace(v_prior.store_url collate "C", '^https://www\.', 'https://') collate "C"
    not in (regexp_replace(v_official collate "C", '^https://www\.', 'https://'),
      rtrim(regexp_replace(v_official collate "C", '^https://www\.', 'https://'), '/'))
    or v_hermes.store_name collate "C" is distinct from
      ris_hermes_cloud_ingest.validate_target(v_hermes.store_slug,v_hermes.report_date,p_hermes_sha256) then
    raise exception 'Invalid Hermes merge branch or label' using errcode = '22023';
  end if;
  if octet_length(v_prior.report) not between 1 and 4194304
    or v_hermes.content_sha256 collate "C" is distinct from p_hermes_sha256
    or encode(extensions.digest(convert_to(v_prior.report,'UTF8'),'sha256'),'hex') collate "C" is distinct from p_prior_sha256
    or encode(extensions.digest(convert_to(v_hermes.report_html,'UTF8'),'sha256'),'hex') collate "C" is distinct from p_hermes_sha256 then
    raise exception 'Hermes merge original SHA-256 or size mismatch' using errcode = '22000';
  end if;
  -- Traverse same-owner merge rows (even trashed ones) and previously
  -- registered edges (even purged ones). Opaque sources are terminal, not
  -- authorization to read another account. Track the path, not global visits:
  -- a DAG may legitimately contain multiple routes to one original.
  with recursive walk(id,path,depth,cycle) as (
    select p_prior_id,array[p_prior_id],0,false
    union all
    select edge.id,w.path || edge.id,w.depth+1,edge.id = any(w.path)
    from walk w
    left join public.restaurant_insight_reports r
      on r.id = w.id and r.user_id = p_owner and r.source = 'merged'
    left join ris_hermes_cloud_ingest.hermes_merge_registrations reg
      on reg.report_id = w.id and reg.owner_id = p_owner
    cross join lateral unnest(case when reg.report_id is not null
      then array[reg.prior_id,reg.hermes_id] else r.source_report_ids end) edge(id)
    where w.depth < 33 and not w.cycle and w.id <> p_hermes_id
  )
  select count(*) > 4096 or bool_or(id is null or id = p_hermes_id or cycle or depth > 32)
    into v_invalid_ancestry from (select * from walk limit 4097) bounded;
  if v_invalid_ancestry then
    raise exception 'Invalid Hermes merge ancestry' using errcode = '22023';
  end if;
  return v_hermes.store_name;
end;
$$;
revoke all on function ris_hermes_cloud_ingest.check_hermes_merge_sources(uuid,uuid,uuid,text,text)
  from public, anon, authenticated, service_role;

create function ris_hermes_cloud_ingest.find_hermes_merge(
  p_owner uuid, p_prior_id uuid, p_hermes_id uuid, p_prior_sha256 text, p_hermes_sha256 text, p_report_sha256 text
) returns jsonb language plpgsql stable security invoker set search_path = '' as $$
declare
  v_row public.restaurant_insight_reports%rowtype;
  v_registration ris_hermes_cloud_ingest.hermes_merge_registrations%rowtype;
  v_receipt jsonb;
begin
  select reg.* into v_registration from ris_hermes_cloud_ingest.hermes_merge_registrations reg
    where reg.owner_id = p_owner and reg.prior_id = p_prior_id and reg.hermes_id = p_hermes_id;
  if found then
    if v_registration.prior_sha256 collate "C" is distinct from p_prior_sha256
      or v_registration.hermes_sha256 collate "C" is distinct from p_hermes_sha256 then
      raise exception 'Hermes merge pair has different original digests' using errcode = '23505';
    end if;
    if v_registration.report_sha256 collate "C" is distinct from p_report_sha256 then
      raise exception 'Hermes merge pair has a different report' using errcode = '23505';
    end if;
  end if;
  for v_row in select r.* from public.restaurant_insight_reports r
    where r.user_id = p_owner and r.source = 'merged' and r.source_report_ids = array[p_prior_id,p_hermes_id]
    limit 2
  loop
    -- Only this RPC's first save attests a pair; do not adopt legacy rows.
    if v_receipt is not null or v_row.deleted_at is not null
      or v_registration.report_id is distinct from v_row.id then
      raise exception 'Hermes merge pair already registered or deleted' using errcode = '23505';
    end if;
    if octet_length(v_row.report) not between 1 and 1048576
      or encode(extensions.digest(convert_to(v_row.report,'UTF8'),'sha256'),'hex') collate "C" is distinct from p_report_sha256 then
      raise exception 'Hermes merge pair has a different report' using errcode = '23505';
    end if;
    perform ris_hermes_cloud_ingest.check_hermes_merge_body(p_prior_id,p_hermes_id,p_report_sha256,v_row.report);
    v_receipt := jsonb_build_object('id',v_row.id,'created_at',v_row.created_at,'report_sha256',p_report_sha256);
  end loop;
  if v_receipt is null and v_registration.report_id is not null then
    raise exception 'Hermes merge pair already registered or deleted' using errcode = '23505';
  end if;
  return v_receipt;
end;
$$;
revoke all on function ris_hermes_cloud_ingest.find_hermes_merge(uuid,uuid,uuid,text,text,text)
  from public, anon, authenticated, service_role;

create function public.restaurant_insight_cloud_save_hermes_merge(
  p_prior_id uuid, p_hermes_id uuid, p_prior_sha256 text, p_hermes_sha256 text, p_report_sha256 text, p_report text
) returns jsonb language plpgsql volatile security definer set search_path = '' set timezone = 'UTC' as $$
declare
  v_owner uuid;
  v_store_name text;
  v_official text;
  v_receipt jsonb;
  v_inserted boolean := false;
begin
  perform ris_hermes_cloud_ingest.check_hermes_merge_target(p_prior_id,p_hermes_id,p_prior_sha256,p_hermes_sha256,p_report_sha256);
  perform ris_hermes_cloud_ingest.check_hermes_merge_body(p_prior_id,p_hermes_id,p_report_sha256,p_report);
  -- The post-advisory-lock check must see commits made while waiting. A
  -- caller's repeatable-read snapshot cannot supply that guarantee.
  if current_setting('transaction_isolation') not in ('read committed','read uncommitted') then
    raise exception 'Hermes merge save requires read committed' using errcode = '25000';
  end if;
  v_owner := ris_hermes_cloud_ingest.require_owner();
  perform pg_advisory_xact_lock(hashtextextended('ris:hermes-merge:' || v_owner::text || ':' || p_prior_id::text || ':' || p_hermes_id::text,0));
  -- Same lock order as the existing cloud ingest. Do not switch owners if
  -- the original binding or account stopped qualifying while queued.
  perform from auth.users u where u.id = v_owner for share;
  perform from ris_hermes_cloud_ingest.owner_binding b where b.singleton and b.owner_id = v_owner for share;
  if not found or ris_hermes_cloud_ingest.require_owner() is distinct from v_owner then
    raise exception 'Hermes cloud ingest is disabled' using errcode = '55000';
  end if;
  perform from public.restaurant_insight_reports r
    where r.id = p_prior_id and r.user_id = v_owner and r.source = 'merged' and r.deleted_at is null for share;
  if not found then
    raise exception 'Invalid Hermes merge originals' using errcode = '22023';
  end if;
  perform from public.restaurant_insight_hermes_reports h
    where h.id = p_hermes_id and h.owner_id = v_owner for share;
  if not found then
    raise exception 'Invalid Hermes merge originals' using errcode = '22023';
  end if;
  v_store_name := ris_hermes_cloud_ingest.check_hermes_merge_sources(v_owner,p_prior_id,p_hermes_id,p_prior_sha256,p_hermes_sha256);
  -- Also hold any existing receipt row through commit; don't replay a row
  -- which was trashed or edited while waiting for its row lock.
  perform from public.restaurant_insight_reports r
    where r.user_id = v_owner and r.source = 'merged' and r.source_report_ids = array[p_prior_id,p_hermes_id]
    limit 2 for share;
  v_receipt := ris_hermes_cloud_ingest.find_hermes_merge(v_owner,p_prior_id,p_hermes_id,p_prior_sha256,p_hermes_sha256,p_report_sha256);
  if v_receipt is null then
    -- Do not copy any JSON-supplied metadata, source links, shares or references
    -- into separately exposed columns. Only the pinned public site is listed;
    -- store the checked report verbatim.
    select ris_hermes_cloud_ingest.hermes_merge_official_url(h.store_slug) into strict v_official
      from public.restaurant_insight_hermes_reports h where h.id = p_hermes_id and h.owner_id = v_owner;
    insert into public.restaurant_insight_reports as r
      (user_id,store_name,store_url,source,source_report_ids,selected_sites,agents,critique,report)
    values (v_owner,v_store_name || '｜統合版＋Hermes',v_official,'merged',array[p_prior_id,p_hermes_id],
      jsonb_build_array(jsonb_build_object('id','official','name','公式サイト','url',v_official)),'[]'::jsonb,'',p_report)
    returning jsonb_build_object('id',r.id,'created_at',r.created_at,'report_sha256',p_report_sha256) into v_receipt;
    insert into ris_hermes_cloud_ingest.hermes_merge_registrations
      (owner_id,prior_id,hermes_id,report_id,prior_sha256,hermes_sha256,report_sha256)
    values (v_owner,p_prior_id,p_hermes_id,(v_receipt->>'id')::uuid,p_prior_sha256,p_hermes_sha256,p_report_sha256);
    v_inserted := true;
  end if;
  return v_receipt || jsonb_build_object('inserted',v_inserted);
end;
$$;
revoke all on function public.restaurant_insight_cloud_save_hermes_merge(uuid,uuid,text,text,text,text)
  from public, anon, authenticated, service_role;
grant execute on function public.restaurant_insight_cloud_save_hermes_merge(uuid,uuid,text,text,text,text) to service_role;

create function public.restaurant_insight_cloud_verify_hermes_merge(
  p_prior_id uuid, p_hermes_id uuid, p_prior_sha256 text, p_hermes_sha256 text, p_report_sha256 text
) returns jsonb language plpgsql stable security definer set search_path = '' set timezone = 'UTC' as $$
declare
  v_owner uuid;
begin
  perform ris_hermes_cloud_ingest.check_hermes_merge_target(p_prior_id,p_hermes_id,p_prior_sha256,p_hermes_sha256,p_report_sha256);
  v_owner := ris_hermes_cloud_ingest.require_owner();
  perform ris_hermes_cloud_ingest.check_hermes_merge_sources(v_owner,p_prior_id,p_hermes_id,p_prior_sha256,p_hermes_sha256);
  return ris_hermes_cloud_ingest.find_hermes_merge(v_owner,p_prior_id,p_hermes_id,p_prior_sha256,p_hermes_sha256,p_report_sha256);
end;
$$;
revoke all on function public.restaurant_insight_cloud_verify_hermes_merge(uuid,uuid,text,text,text)
  from public, anon, authenticated, service_role;
grant execute on function public.restaurant_insight_cloud_verify_hermes_merge(uuid,uuid,text,text,text) to service_role;
