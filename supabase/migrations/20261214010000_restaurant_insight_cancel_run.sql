-- A cancelled run is terminal, not a retryable failure. Existing retry, dispatch,
-- refresh and regeneration RPCs only accept running or failed parents.
alter table public.restaurant_insight_runs
  drop constraint restaurant_insight_runs_status_check,
  add constraint restaurant_insight_runs_status_check check (status in ('running','done','failed','cancelled'));

create function public.restaurant_insight_cancel_run(p_run_id uuid, p_user_id uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  r public.restaurant_insight_runs%rowtype;
  stopped_at timestamptz;
begin
  perform pg_advisory_xact_lock(hashtextextended('restaurant_insight_queue:' || p_user_id::text, 0));
  select * into r from public.restaurant_insight_runs where id=p_run_id and user_id=p_user_id for update;
  if not found then raise exception '分析が見つかりません。'; end if;
  -- Finish locks the same parent first. Never overwrite a completed/deleted report.
  if r.status='done' or r.report_deleted_at is not null or exists(
    select from public.restaurant_insight_reports where run_id=r.id
  ) then return jsonb_build_object('runId',r.id,'status','done'); end if;
  if r.status <> 'cancelled' then
    stopped_at := clock_timestamp();
    update public.restaurant_insight_jobs set status='failed',lease_token=null,lease_until=null,
      dispatch_token_hash=null,dispatched_at=null,finished_at=stopped_at,updated_at=stopped_at,
      error_message='利用者が中止しました。'
      where run_id=r.id and status in ('pending','running');
    update public.restaurant_insight_runs set status='cancelled',progress_stage='failed',
      error_code='user_cancelled',error_message='利用者が中止しました。',finished_at=stopped_at where id=r.id;
  end if;
  return jsonb_build_object('runId',r.id,'status','cancelled');
end $$;
revoke all on function public.restaurant_insight_cancel_run(uuid,uuid) from public,anon,authenticated;
grant execute on function public.restaurant_insight_cancel_run(uuid,uuid) to service_role;

-- Every paid job POST must first commit a cost reservation. Serialize this
-- boundary with cancellation, but allow UPDATE of previously reserved usage.
create function public.restaurant_insight_guard_job_reservation()
returns trigger language plpgsql security definer set search_path = '' as $$
declare parent_status text;
begin
  select status into parent_status from public.restaurant_insight_runs
    where id=new.run_id and user_id=new.user_id for share;
  if not found or parent_status='cancelled' then
    raise exception '中止済みの解析では追加のAI処理を開始できません。' using errcode='55000';
  end if;
  return new;
end $$;
revoke all on function public.restaurant_insight_guard_job_reservation() from public,anon,authenticated,service_role;
create trigger restaurant_insight_guard_job_reservation before insert on public.restaurant_insight_cost_events
  for each row when (new.job_id is not null) execute function public.restaurant_insight_guard_job_reservation();
