-- Optional, at-most-once Firecrawl fallback for the existing gourmet job.
-- The only persisted units are provider-reported credits, not an estimated price.
alter table public.restaurant_insight_cost_events
  drop constraint restaurant_insight_cost_events_provider_check,
  add constraint restaurant_insight_cost_events_provider_check
    check (provider in ('OpenAI', 'Google Gemini', 'xAI', 'Firecrawl'));

create unique index restaurant_insight_firecrawl_once_per_run
  on public.restaurant_insight_cost_events (run_id)
  where provider = 'Firecrawl' and operation = 'firecrawl_scrape';

create function public.restaurant_insight_reserve_firecrawl(p_job_id uuid, p_lease_token uuid)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  v_run_id uuid;
  v_run public.restaurant_insight_runs%rowtype;
  v_job public.restaurant_insight_jobs%rowtype;
  v_cost_id uuid;
begin
  if p_job_id is null or p_lease_token is null then return null; end if;
  select run_id into v_run_id from public.restaurant_insight_jobs where id = p_job_id;
  if not found then return null; end if;
  -- Same parent-then-job lock order as finish/cancel.
  select * into v_run from public.restaurant_insight_runs where id = v_run_id for update;
  if not found or v_run.status <> 'running' then return null; end if;
  select * into v_job from public.restaurant_insight_jobs where id = p_job_id for update;
  if not found or v_job.run_id is distinct from v_run.id or v_job.job_key <> 'gourmet'
    or v_job.status <> 'running' or v_job.lease_token is distinct from p_lease_token
    or v_job.lease_until is null or v_job.lease_until <= clock_timestamp()
    or v_run.deadline_at <= clock_timestamp() or v_job.attempts < 1 then return null; end if;

  insert into public.restaurant_insight_cost_events
    (user_id, run_id, job_id, attempt_number, operation, provider, model, request_status,
      measurement_status, usage, list_price_usd, pricing_as_of, request_metadata)
    values (v_run.user_id, v_run.id, v_job.id, v_job.attempts, 'firecrawl_scrape', 'Firecrawl', 'v2/scrape',
      'unknown', 'unknown', '{"firecrawl_credits":null}'::jsonb, null, current_date, '{"request_phase":"reserved"}'::jsonb)
    on conflict (run_id) where provider = 'Firecrawl' and operation = 'firecrawl_scrape' do nothing
    returning id into v_cost_id;
  return v_cost_id;
end;
$$;

revoke all on function public.restaurant_insight_reserve_firecrawl(uuid, uuid) from public, anon, authenticated;
grant execute on function public.restaurant_insight_reserve_firecrawl(uuid, uuid) to service_role;
