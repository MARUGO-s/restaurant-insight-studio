-- Private predicate: no bodies, new table grants or browsable ancestry RPC.
-- Root types are explicit; legacy parent UUIDs must resolve unambiguously.
create function ris_hermes_cloud_ingest.independent_selection(p_owner uuid, p_input jsonb)
returns boolean language sql stable security invoker set search_path = '' as $$
  with recursive roots(id,kind) as (
    select id::uuid,'report' from jsonb_array_elements_text(p_input->'reportIds') a(id)
    union all
    select id::uuid,'weekly' from jsonb_array_elements_text(p_input->'hermesReportIds') a(id)
  ), walk(root,id,kind,path,cycle) as (
    select id,id,kind,array[id],false from roots
    union all
    select w.root,e.id,null::text,w.path || e.id,e.id=any(w.path)
    from walk w join public.restaurant_insight_reports r on r.id=w.id
      and r.user_id=p_owner and r.deleted_at is null and r.source='merged'
    cross join lateral unnest(r.source_report_ids) e(id)
    where w.kind is distinct from 'weekly' and not w.cycle and cardinality(w.path)<=33
  ), bounded as materialized (select * from walk limit 4097),
  resolved as materialized (
    select w.root,w.id,h.store_slug,h.report_date,
      w.cycle or cardinality(w.path)>33 or (r.id is null)=(h.id is null)
      or (h.id is not null and h.owner_id is distinct from p_owner)
      or (r.id is not null and (r.deleted_at is not null or (r.user_id is distinct from p_owner and r.source<>'gourmet_checker')
        or (r.source='merged' and coalesce(cardinality(r.source_report_ids),0) not between 2 and 8)
        or (reg.report_id is not null and (r.source<>'merged' or r.source_report_ids is distinct from array[reg.prior_id,reg.hermes_id])))) as bad
    from bounded w
    left join public.restaurant_insight_reports r on r.id=w.id and w.kind is distinct from 'weekly'
    left join public.restaurant_insight_hermes_reports h on h.id=w.id and w.kind is distinct from 'report'
    left join ris_hermes_cloud_ingest.hermes_merge_registrations reg on reg.report_id=r.id and reg.owner_id=p_owner
  )
  select (select count(*) between 2 and 4096 from bounded)
    and not exists (select from resolved where bad is not false)
    and not exists (select from resolved group by id having count(distinct root)>1)
    and not exists (select from resolved where store_slug is not null group by store_slug,report_date having count(distinct root)>1)
$$;
revoke all on function ris_hermes_cloud_ingest.independent_selection(uuid,jsonb) from public,anon,authenticated,service_role;

-- Preserve the existing queue, quota, job and ACL. New input kinds stay separate in the run.
CREATE OR REPLACE FUNCTION public.restaurant_insight_queue_merge_run(p_user_id uuid, p_input jsonb)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_run_id uuid;
  v_h jsonb := coalesce(p_input->'hermesReportIds', '[]'::jsonb);
  v_all jsonb;
begin
  if p_user_id is null or p_input is null or jsonb_typeof(p_input) <> 'object'
    or coalesce(p_input->>'mode', '') is distinct from 'merge'
    or char_length(coalesce(p_input->>'storeName', '')) not between 1 and 120
    or char_length(coalesce(p_input->>'storeUrl', '')) not between 8 and 600
    or jsonb_typeof(p_input->'selectedSites') is distinct from 'array'
    or jsonb_typeof(p_input->'reportIds') is distinct from 'array'
    or jsonb_typeof(v_h) is distinct from 'array'
  then raise exception '統合するレポートの指定が不正です。'; end if;
  if jsonb_array_length(p_input->'selectedSites') not between 1 and 12 then
    raise exception '統合元レポートの調査媒体を確認できません。';
  end if;
  v_all := (p_input->'reportIds') || v_h;
  if jsonb_array_length(v_all) not between 2 and 8 then
    raise exception '統合するレポートを2件以上選んでください。';
  end if;
  if jsonb_array_length(v_h) > 0 then
    if exists (select from jsonb_array_elements_text(v_all) a(id)
      where a.id is null or a.id collate "C" !~ '^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$')
      or (select count(distinct id) from jsonb_array_elements_text(v_all) a(id)) <> jsonb_array_length(v_all)
    then raise exception '統合元のレポートIDが不正です。' using errcode='22023'; end if;
    if exists (select from jsonb_array_elements_text(v_h) a(id) where not exists (
      select from public.restaurant_insight_hermes_reports h where h.id = a.id::uuid and h.owner_id = p_user_id))
      or exists (select from jsonb_array_elements_text(p_input->'reportIds') a(id) where not exists (
      select from public.restaurant_insight_reports r where r.id = a.id::uuid and r.deleted_at is null
        and (r.user_id = p_user_id or r.source = 'gourmet_checker')))
      or exists (select from public.restaurant_insight_hermes_reports h
        where h.owner_id = p_user_id and h.id in (select id::uuid from jsonb_array_elements_text(v_h) a(id))
        group by h.store_slug, h.report_date having count(*) > 1)
      or not ris_hermes_cloud_ingest.independent_selection(p_user_id,p_input)
    then raise exception '統合元のレポートまたは来歴を確認できません。' using errcode='22023'; end if;
  end if;
  perform pg_advisory_xact_lock(hashtextextended('restaurant_insight_queue:' || p_user_id::text, 0));
  if (select count(*) from public.restaurant_insight_runs where user_id = p_user_id and started_at > now() - interval '1 hour') >= 10 then
    raise exception '新規分析は1時間あたり10回までです。保存済みの分析は未完了の調査から再開できます。';
  end if;
  if exists (select 1 from public.restaurant_insight_runs where user_id = p_user_id and status = 'running' and deadline_at > now()) then
    raise exception '進行中の分析があります。完了を待ってから新しい統合を開始してください。';
  end if;
  insert into public.restaurant_insight_runs(user_id, input, deadline_at)
    values (p_user_id, p_input, now() + interval '45 minutes') returning id into v_run_id;
  insert into public.restaurant_insight_jobs(run_id, job_key, max_attempts)
    values (v_run_id, 'merge_reports', 4);
  return v_run_id;
end;
$function$;

-- Neither table SELECT for service_role nor browser access to this RPC is necessary.
-- The owner and selected IDs come from the claimed run, not caller-supplied scope.
create function public.restaurant_insight_selected_hermes_source(p_job_id uuid, p_lease_token uuid, p_report_id uuid)
returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object('id',h.id,'owner_id',h.owner_id,'store_slug',h.store_slug,'store_name',h.store_name,
    'report_date',h.report_date,'revision',h.revision,'report_html',h.report_html)
  from public.restaurant_insight_jobs j join public.restaurant_insight_runs r on r.id=j.run_id
  join public.restaurant_insight_hermes_reports h on h.id=p_report_id and h.owner_id=r.user_id
  where j.id=p_job_id and j.job_key='merge_reports' and j.status='running'
    and j.lease_token=p_lease_token and j.lease_until>now() and r.status='running' and r.deadline_at>now()
    and r.input->>'mode'='merge' and (r.input->'hermesReportIds') @> jsonb_build_array(p_report_id::text)
    and ris_hermes_cloud_ingest.independent_selection(r.user_id,r.input)
$$;
revoke all on function public.restaurant_insight_selected_hermes_source(uuid,uuid,uuid) from public, anon, authenticated, service_role;
grant execute on function public.restaurant_insight_selected_hermes_source(uuid,uuid,uuid) to service_role;
