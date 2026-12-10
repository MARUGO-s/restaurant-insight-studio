-- Apply atomically AFTER 20261210010000. Do not expose a partially upgraded queue.
-- No existing jobs are relabeled. Retry keeps the immutable-at-queue job key and run input.
do $$ begin
  if to_regprocedure('public.restaurant_insight_selected_hermes_source(uuid,uuid,uuid)') is null then
    raise exception 'Selected Hermes source migration is required';
  end if;
end $$;

alter table public.restaurant_insight_jobs drop constraint restaurant_insight_jobs_job_key_check;
alter table public.restaurant_insight_jobs add constraint restaurant_insight_jobs_job_key_check
  check (job_key in ('market','gourmet','social_recent','social_history','synthesis','merge_reports','merge_selected_hermes_v1'));

-- Keep the predecessor's authoritative source/ancestry checks, common quota, owner lock and deadline.
-- Only the two wrappers may invoke this helper; before commit, a selected job is given its own key.
alter function public.restaurant_insight_queue_merge_run(uuid,jsonb) rename to restaurant_insight_queue_merge_checked;
revoke all on function public.restaurant_insight_queue_merge_checked(uuid,jsonb) from public,anon,authenticated,service_role;
create function public.restaurant_insight_queue_merge_run(p_user_id uuid,p_input jsonb)
returns uuid language plpgsql security definer set search_path='' as $$
begin
  if p_input ? 'mergeContract' or (p_input ? 'hermesReportIds' and p_input->'hermesReportIds' <> '[]'::jsonb) then
    raise exception '選択したHermes原本には専用の統合操作が必要です。' using errcode='22023';
  end if;
  return public.restaurant_insight_queue_merge_checked(p_user_id,p_input);
end $$;
create function public.restaurant_insight_queue_selected_hermes_v1(p_user_id uuid,p_input jsonb)
returns uuid language plpgsql security definer set search_path='' as $$
declare rid uuid;
begin
  if p_input->>'mergeContract' is distinct from 'merge_selected_hermes_v1'
    or jsonb_typeof(p_input->'hermesReportIds') is distinct from 'array'
    or p_input->'hermesReportIds'='[]'::jsonb
    or (p_input - array['mode','storeName','storeUrl','groupName','selectedSites','reportIds','hermesReportIds','mergeContract','confirmMixedStores','referencePrompt','referenceFilesUsed']) <> '{}'::jsonb
  then raise exception '選択原本の統合形式が不正です。' using errcode='22023'; end if;
  rid := public.restaurant_insight_queue_merge_checked(p_user_id,p_input);
  update public.restaurant_insight_jobs set job_key='merge_selected_hermes_v1' where run_id=rid and job_key='merge_reports';
  if not found then raise exception 'Selected merge job missing'; end if;
  return rid;
end $$;
revoke all on function public.restaurant_insight_queue_merge_run(uuid,jsonb),public.restaurant_insight_queue_selected_hermes_v1(uuid,jsonb) from public,anon,authenticated,service_role;
grant execute on function public.restaurant_insight_queue_merge_run(uuid,jsonb),public.restaurant_insight_queue_selected_hermes_v1(uuid,jsonb) to service_role;

-- The normal worker does not send a capability. Even a valid dispatch token cannot give it a selected lease.
create function public.restaurant_insight_claim_routed_job(p_job_id uuid,p_dispatch_token text,p_selected boolean)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
  rid uuid; j public.restaurant_insight_jobs%rowtype; r public.restaurant_insight_runs%rowtype;
  long_job boolean; poll boolean; first_long boolean;
begin
  if p_dispatch_token is null or p_dispatch_token !~ '^[0-9a-f]{64}$' then return null; end if;
  select run_id into rid from public.restaurant_insight_jobs where id=p_job_id;
  if not found then return null; end if;
  select * into r from public.restaurant_insight_runs where id=rid for update;
  select * into j from public.restaurant_insight_jobs where id=p_job_id for update;
  if not found or (j.job_key='merge_selected_hermes_v1') is distinct from p_selected then return null; end if;
  if p_selected then
    if r.input->>'mode' is distinct from 'merge' or r.input->>'mergeContract' is distinct from j.job_key
      or jsonb_typeof(r.input->'hermesReportIds') is distinct from 'array' or r.input->'hermesReportIds'='[]'::jsonb
      or r.input ?| array['internalSource','internalSourceAuth'] then return null; end if;
  elsif r.input ? 'mergeContract' or (r.input ? 'hermesReportIds' and r.input->'hermesReportIds' <> '[]'::jsonb) then
    return null; -- Also quarantine ambiguous pre-contract jobs instead of guessing their meaning.
  end if;
  long_job := j.job_key in ('synthesis','merge_reports','merge_selected_hermes_v1');
  poll := long_job and j.output @> '{"backgroundSynthesisPending":true}'::jsonb;
  if r.status <> 'running' or r.deadline_at <= now() or j.status <> 'pending'
    or (not poll and j.attempts >= j.max_attempts) or j.next_attempt_at > now()
    or j.dispatched_at is null or j.dispatched_at <= now()-interval '120 seconds'
    or j.dispatch_token_hash is null or j.dispatch_token_hash <> encode(extensions.digest(p_dispatch_token,'sha256'),'hex') then return null; end if;
  if j.job_key='synthesis' and (select count(*) from public.restaurant_insight_jobs where run_id=rid and job_key<>'synthesis' and status='done')<>4 then return null; end if;
  first_long := long_job and j.attempts=0 and not poll and not (j.output ? 'regenerationId');
  update public.restaurant_insight_jobs set status='running',attempts=case when poll then attempts else attempts+1 end,
    lease_token=gen_random_uuid(),lease_until=now()+interval '360 seconds',dispatch_token_hash=null,
    started_at=case when poll then started_at else now() end,updated_at=now(),finished_at=null where id=p_job_id returning * into j;
  update public.restaurant_insight_runs set progress_stage=case when long_job then 'checking' else 'researching' end,
    deadline_at=case when first_long then now()+interval '60 minutes' else deadline_at end where id=rid returning * into r;
  return jsonb_build_object('job',to_jsonb(j)-'dispatch_token_hash','run',to_jsonb(r));
end $$;
revoke all on function public.restaurant_insight_claim_routed_job(uuid,text,boolean) from public,anon,authenticated,service_role;
create or replace function public.restaurant_insight_claim_job(p_job_id uuid,p_dispatch_token text)
returns jsonb language sql security definer set search_path='' as $$select public.restaurant_insight_claim_routed_job($1,$2,false)$$;
create function public.restaurant_insight_claim_selected_hermes_v1(p_job_id uuid,p_dispatch_token text)
returns jsonb language sql security definer set search_path='' as $$select public.restaurant_insight_claim_routed_job($1,$2,true)$$;
revoke all on function public.restaurant_insight_claim_selected_hermes_v1(uuid,text) from public,anon,authenticated,service_role;
grant execute on function public.restaurant_insight_claim_selected_hermes_v1(uuid,text) to service_role;

create or replace function public.restaurant_insight_selected_hermes_source(p_job_id uuid,p_lease_token uuid,p_report_id uuid)
returns jsonb language sql stable security definer set search_path='' as $$
  select jsonb_build_object('id',h.id,'owner_id',h.owner_id,'store_slug',h.store_slug,'store_name',h.store_name,
    'report_date',h.report_date,'revision',h.revision,'created_at',h.created_at,'report_html',h.report_html)
  from public.restaurant_insight_jobs j join public.restaurant_insight_runs r on r.id=j.run_id
  join public.restaurant_insight_hermes_reports h on h.id=p_report_id and h.owner_id=r.user_id
  where j.id=p_job_id and j.job_key='merge_selected_hermes_v1' and j.status='running'
    and j.lease_token=p_lease_token and j.lease_until>now() and r.status='running' and r.deadline_at>now()
    and r.input->>'mode'='merge' and r.input->>'mergeContract'=j.job_key and (r.input->'hermesReportIds') @> jsonb_build_array(p_report_id::text)
    and ris_hermes_cloud_ingest.independent_selection(r.user_id,r.input)
$$;

-- Preserve the previous dispatch timing, readiness, lock ordering and same worker URL.
-- Only selected jobs carry an extra dispatch field (it selects an RPC, not authorization).
create or replace function public.restaurant_insight_dispatch_jobs()
returns integer language plpgsql security definer set search_path='' as $$
declare r public.restaurant_insight_runs%rowtype; j public.restaurant_insight_jobs%rowtype; token text; n integer:=0;
begin
  if not pg_try_advisory_xact_lock(hashtextextended('restaurant_insight_dispatch',0)) then return 0; end if;
  for r in select x.* from public.restaurant_insight_runs x
    where (x.status='running' or exists(select from public.restaurant_insight_jobs y where y.run_id=x.id and y.status='running'))
      and exists(select from public.restaurant_insight_jobs y where y.run_id=x.id)
    order by x.started_at for update skip locked loop
    update public.restaurant_insight_jobs set
      status=case when (attempts<max_attempts or (job_key in ('synthesis','merge_reports','merge_selected_hermes_v1') and output @> '{"backgroundSynthesisPending":true}')) and r.status='running' and r.deadline_at>now() then 'pending' else 'failed' end,
      lease_token=null,lease_until=null,dispatch_token_hash=null,dispatched_at=null,next_attempt_at=now()+interval '20 seconds',updated_at=now(),
      error_message=case when job_key in ('synthesis','merge_reports','merge_selected_hermes_v1') and output @> '{"backgroundSynthesisPending":true}' and r.status='running' and r.deadline_at>now() then null else '処理の実行枠が終了しました。途中結果は保存されています。' end,
      finished_at=case when (attempts<max_attempts or (job_key in ('synthesis','merge_reports','merge_selected_hermes_v1') and output @> '{"backgroundSynthesisPending":true}')) and r.status='running' and r.deadline_at>now() then null else now() end
      where run_id=r.id and status='running' and lease_until<=now();
    perform public.restaurant_insight_refresh_run(r.id);
    if not exists(select from public.restaurant_insight_runs where id=r.id and status='running') then continue; end if;
    for j in select y.* from public.restaurant_insight_jobs y where y.run_id=r.id and y.status='pending' and y.next_attempt_at<=now()
      and (y.attempts<y.max_attempts or (y.job_key in ('synthesis','merge_reports','merge_selected_hermes_v1') and y.output @> '{"backgroundSynthesisPending":true}'))
      and (y.dispatched_at is null or y.dispatched_at<=now()-interval '120 seconds')
      and (y.job_key<>'synthesis' or (select count(*) from public.restaurant_insight_jobs d where d.run_id=r.id and d.job_key<>'synthesis' and d.status='done')=4)
      order by y.created_at,y.job_key for update skip locked loop
      token:=encode(extensions.gen_random_bytes(32),'hex');
      update public.restaurant_insight_jobs set dispatch_token_hash=encode(extensions.digest(token,'sha256'),'hex'),dispatched_at=now(),updated_at=now() where id=j.id;
      perform net.http_post(url:='https://ycsqfajidusuibqljjwr.supabase.co/functions/v1/restaurant-analysis-worker',
        body:=jsonb_build_object('jobId',j.id,'dispatchToken',token) || case when j.job_key='merge_selected_hermes_v1' then jsonb_build_object('contract',j.job_key) else '{}'::jsonb end,
        headers:='{"Content-Type":"application/json"}'::jsonb,timeout_milliseconds:=10000);
      n:=n+1;
    end loop;
  end loop;
  return n;
end $$;

create or replace function public.restaurant_insight_defer_synthesis(p_job_id uuid,p_lease_token uuid)
returns boolean language plpgsql security definer set search_path='' as $$
declare rid uuid; r public.restaurant_insight_runs%rowtype; j public.restaurant_insight_jobs%rowtype; t timestamptz;
begin
  select run_id into rid from public.restaurant_insight_jobs where id=p_job_id and job_key in ('synthesis','merge_reports','merge_selected_hermes_v1');
  if not found then return false; end if;
  select * into r from public.restaurant_insight_runs where id=rid for update;
  if not found then return false; end if;
  select * into j from public.restaurant_insight_jobs where id=p_job_id for update;
  if not found then return false; end if;
  t:=clock_timestamp();
  if r.status<>'running' or r.deadline_at<=t or j.status<>'running' or j.lease_until<=t or j.lease_token is distinct from p_lease_token
    or not (j.output @> '{"backgroundSynthesisPending":true}') then return false; end if;
  update public.restaurant_insight_jobs set status='pending',lease_token=null,lease_until=null,dispatch_token_hash=null,dispatched_at=null,
    next_attempt_at=greatest(next_attempt_at,t+interval '20 seconds'),error_message=null,updated_at=t,finished_at=null where id=p_job_id;
  return true;
end $$;

-- Keep the original finish implementation for every other job. Selected success requires a fresh
-- report_row with exact typed provenance, never an older checkpoint or an ordinary-only result.
alter function public.restaurant_insight_finish_job(uuid,uuid,jsonb,text,boolean) rename to restaurant_insight_finish_ordinary_job;
revoke all on function public.restaurant_insight_finish_ordinary_job(uuid,uuid,jsonb,text,boolean) from public,anon,authenticated,service_role;
create function public.restaurant_insight_finish_job(p_job_id uuid,p_lease_token uuid,p_output jsonb,p_error text,p_retryable boolean default true)
returns jsonb language plpgsql security definer set search_path='' as $$
declare rid uuid; r public.restaurant_insight_runs%rowtype; j public.restaurant_insight_jobs%rowtype; row_data jsonb; meta jsonb; ids jsonb; saved uuid;
begin
  select run_id into rid from public.restaurant_insight_jobs where id=p_job_id;
  if not found then return jsonb_build_object('accepted',false,'reason','not_found'); end if;
  select * into r from public.restaurant_insight_runs where id=rid for update;
  select * into j from public.restaurant_insight_jobs where id=p_job_id for update;
  if j.status<>'running' or j.lease_token is distinct from p_lease_token then
    return jsonb_build_object('accepted',false,'reason','stale_lease','status',j.status);
  end if;
  if j.job_key<>'merge_selected_hermes_v1' then
    if nullif(p_error,'') is null and (r.input ? 'mergeContract' or (r.input ? 'hermesReportIds' and r.input->'hermesReportIds'<>'[]'::jsonb)) then
      raise exception 'Cannot finish selected input as an ordinary job' using errcode='22023';
    end if;
    return public.restaurant_insight_finish_ordinary_job(p_job_id,p_lease_token,p_output,p_error,p_retryable);
  end if;
  if nullif(p_error,'') is not null then
    return public.restaurant_insight_finish_ordinary_job(p_job_id,p_lease_token,p_output,p_error,p_retryable);
  end if;
  if r.status<>'running' or r.deadline_at<=clock_timestamp() or j.lease_until<=clock_timestamp() then
    return jsonb_build_object('accepted',false,'reason','stale_lease','status',j.status);
  end if;
  row_data:=p_output->'report_row'; meta:=(row_data->>'report')::jsonb->'merge'; ids:=(r.input->'reportIds')||(r.input->'hermesReportIds');
  if r.input->>'mergeContract' is distinct from j.job_key or r.input->>'mode' is distinct from 'merge'
    or jsonb_typeof(r.input->'reportIds') is distinct from 'array' or jsonb_typeof(r.input->'hermesReportIds') is distinct from 'array'
    or r.input->'hermesReportIds'='[]'::jsonb or row_data->>'source' is distinct from 'merged' or row_data->'source_report_ids' is distinct from ids
    or meta->'reportIds' is distinct from r.input->'reportIds' or meta->'hermesReportIds' is distinct from r.input->'hermesReportIds'
    or meta->'sourceReportIds' is distinct from ids then raise exception 'Selected merge provenance mismatch' using errcode='22023'; end if;
  insert into public.restaurant_insight_reports(user_id,run_id,store_name,store_url,group_name,selected_sites,agents,critique,critique_sources,report,report_sources,source,source_report_ids)
    values(r.user_id,r.id,row_data->>'store_name',row_data->>'store_url',nullif(row_data->>'group_name',''),row_data->'selected_sites',row_data->'agents',row_data->>'critique',
      coalesce(row_data->'critique_sources','[]'::jsonb),row_data->>'report',coalesce(row_data->'report_sources','[]'::jsonb),'merged',array(select jsonb_array_elements_text(ids)::uuid)) returning id into saved;
  update public.restaurant_insight_cost_events set report_id=saved where run_id=rid and report_id is null;
  update public.restaurant_insight_runs set status='done',progress_stage='done',error_code=null,error_message=null,finished_at=now() where id=rid;
  update public.restaurant_insight_jobs set status='done',output=j.output||p_output,error_message=null,lease_token=null,lease_until=null,dispatch_token_hash=null,updated_at=now(),finished_at=now() where id=p_job_id;
  return jsonb_build_object('accepted',true,'status','done','report_id',saved);
end $$;
revoke all on function public.restaurant_insight_finish_job(uuid,uuid,jsonb,text,boolean) from public,anon,authenticated,service_role;
grant execute on function public.restaurant_insight_finish_job(uuid,uuid,jsonb,text,boolean) to service_role;
