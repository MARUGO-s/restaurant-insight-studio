-- A display snapshot, not an admission: only reserve_shared_question spends capacity.
create function public.restaurant_insight_shared_question_remaining(p_token text, p_grant text)
returns jsonb language sql stable security definer set search_path = '' as $$
  with authorized as (
    select g.link_digest
    from ris_share_gate.open_grants g
    join public.restaurant_insight_report_shares s on s.report_id = g.report_id
    join public.restaurant_insight_reports r on r.id = s.report_id
    join ris_share_gate.verifier() v on v.version = g.verifier_version
    where current_setting('transaction_isolation') in ('read committed','read uncommitted')
      and octet_length(p_token) = 64 and octet_length(p_grant) = 64
      and g.grant_digest = extensions.digest(p_grant,'sha256')
      and g.link_digest = extensions.digest(p_token,'sha256') and s.token = p_token
      and s.question_enabled and r.deleted_at is null and g.expires_at > statement_timestamp()
  )
  select coalesce((
    select jsonb_build_object('remaining', greatest(0, least(10 - used.link_used, 10 * (
      -- Keep this population identical to restaurant_insight_reserve_shared_question.
      select count(distinct a.branch_id)
      from public.restaurant_insight_report_shares s join public.restaurant_insight_reports r on r.id=s.report_id
      join ris_share_gate.store_spelling sp on sp.saved_url=s.question_store_url
      join ris_share_gate.store_alias a using (canonical_digest)
      where s.question_enabled and r.deleted_at is null
    ) - used.global_used)))
    from authorized authz cross join lateral (
      select count(*) as global_used, count(*) filter (where q.link_digest = authz.link_digest) as link_used
      from ris_share_gate.reservations q where q.jst_day = (statement_timestamp() at time zone 'Asia/Tokyo')::date
    ) used
  ), '{"status":"denied"}'::jsonb);
$$;
revoke all on function public.restaurant_insight_shared_question_remaining(text,text) from public, anon, authenticated, service_role;
grant execute on function public.restaurant_insight_shared_question_remaining(text,text) to service_role;
