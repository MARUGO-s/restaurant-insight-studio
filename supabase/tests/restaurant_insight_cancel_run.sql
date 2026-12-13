-- Isolated database only. No real dispatch or provider calls.
begin;
do $$
declare
  owner_id uuid := gen_random_uuid(); other_id uuid := gen_random_uuid();
  rid uuid; next_id uuid; jid uuid; lease uuid := gen_random_uuid(); cid uuid;
  payload jsonb := '{"storeName":"Sample","storeUrl":"https://example.test","selectedSites":[{}]}';
  result jsonb; client_role text; job_kind text;
begin
  if to_regprocedure('public.restaurant_insight_cancel_run(uuid,uuid)') is null then raise exception 'cancel RPC missing'; end if;
  insert into auth.users(id) values(owner_id),(other_id);
  rid := public.restaurant_insight_queue_run(owner_id,payload);
  update public.restaurant_insight_jobs set status='done',output='{"text":"keep"}' where run_id=rid and job_key='market';
  update public.restaurant_insight_jobs set status='running',attempts=1,lease_token=lease,lease_until=now()+interval '1 minute',
    output='{"text":"draft"}' where run_id=rid and job_key='gourmet' returning id into jid;
  update public.restaurant_insight_jobs set dispatch_token_hash=encode(extensions.digest('fixture','sha256'),'hex'),dispatched_at=now()
    where run_id=rid and job_key='social_recent';
  insert into public.restaurant_insight_cost_events(user_id,run_id,job_id,attempt_number,operation,provider,model,request_status,measurement_status,pricing_as_of)
    values(owner_id,rid,jid,1,'gourmet','Google Gemini','test','unknown','unknown',current_date) returning id into cid;
  begin
    perform public.restaurant_insight_cancel_run(rid, other_id);
    raise exception 'foreign owner allowed';
  exception when raise_exception then if sqlerrm <> '分析が見つかりません。' then raise; end if; end;
  set local role service_role;
  result := public.restaurant_insight_cancel_run(rid,owner_id);
  reset role;
  if result is distinct from jsonb_build_object('runId',rid,'status','cancelled') or
    public.restaurant_insight_cancel_run(rid,owner_id) is distinct from result then raise exception 'missing or non-idempotent receipt'; end if;
  if exists(select from public.restaurant_insight_jobs where run_id=rid and
    (status in ('pending','running') or dispatch_token_hash is not null or dispatched_at is not null or lease_token is not null or lease_until is not null))
    or public.restaurant_insight_checkpoint_job(jid,lease,'{"text":"overwrite"}')
    or (public.restaurant_insight_finish_job(jid,lease,'{}',null,true)->>'accepted')::boolean
    or public.restaurant_insight_claim_job((select id from public.restaurant_insight_jobs where run_id=rid and job_key='social_recent'),'fixture') is not null
    then raise exception 'stale worker'; end if;
  perform public.restaurant_insight_retry_run(rid,owner_id);
  perform public.restaurant_insight_refresh_run(rid);
  if not exists(select from public.restaurant_insight_runs where id=rid and status='cancelled')
    or not exists(select from public.restaurant_insight_jobs where run_id=rid and status='done' and output->>'text'='keep')
    or not exists(select from public.restaurant_insight_jobs where id=jid and output->>'text'='draft')
    or not exists(select from public.restaurant_insight_cost_events where id=cid and request_status='unknown' and list_price_usd is null)
    then raise exception 'lost output or unexpected revival'; end if;
  update public.restaurant_insight_cost_events set request_status='succeeded' where id=cid;
  if not found then raise exception 'settlement blocked'; end if;
  begin
    insert into public.restaurant_insight_cost_events(user_id,run_id,job_id,attempt_number,operation,provider,model,request_status,measurement_status,pricing_as_of)
      values(owner_id,rid,jid,2,'gourmet','Google Gemini','test','unknown','unknown',current_date);
    raise exception 'reservation after stop';
  exception when sqlstate '55000' then null; end;
  next_id := public.restaurant_insight_queue_run(owner_id,payload);
  perform public.restaurant_insight_cancel_run(rid,owner_id);
  if not exists(select from public.restaurant_insight_runs where id=next_id and status='running') then raise exception 'wrong target'; end if;
  update public.restaurant_insight_runs set status='failed' where id=next_id;
  perform public.restaurant_insight_cancel_run(next_id,owner_id);
  if not exists(select from public.restaurant_insight_runs where id=next_id and status='cancelled') then raise exception 'failed run stuck'; end if;
  next_id := public.restaurant_insight_queue_run(owner_id,payload);
  update public.restaurant_insight_runs set status='done' where id=next_id;
  if public.restaurant_insight_cancel_run(next_id,owner_id)->>'status' is distinct from 'done' then raise exception 'completion lost'; end if;
  foreach job_kind in array array['merge_reports','merge_selected_hermes_v1','synthesis'] loop
    insert into public.restaurant_insight_runs(user_id,input) values(owner_id,payload) returning id into rid;
    insert into public.restaurant_insight_jobs(run_id,job_key,status,lease_token,lease_until,output)
      values(rid,job_kind,'running',lease,now()+interval '1 minute','{"backgroundSynthesisPending":true}') returning id into jid;
    perform public.restaurant_insight_cancel_run(rid,owner_id);
    if public.restaurant_insight_defer_synthesis(jid,lease) or
      (public.restaurant_insight_finish_job(jid,lease,'{}',null,true)->>'accepted')::boolean or
      exists(select from public.restaurant_insight_reports where run_id=rid) then raise exception 'late synthesis or merge'; end if;
  end loop;
  foreach client_role in array array['anon','authenticated'] loop
    execute format('set local role %I',client_role);
    begin
      perform public.restaurant_insight_cancel_run(rid,owner_id);
      raise exception 'client RPC access';
    exception when insufficient_privilege then null; end;
    reset role;
  end loop;
end $$;
rollback;
