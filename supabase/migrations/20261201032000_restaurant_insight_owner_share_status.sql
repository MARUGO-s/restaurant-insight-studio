-- Read one active owner's link and its persisted mode from the same snapshot.
-- A missing/deleted/foreign report returns SQL NULL; an unshared report has no token.
create function public.restaurant_insight_owner_share_status(p_user_id uuid, p_report_id uuid)
returns jsonb language sql stable security invoker set search_path = '' as $$
  select case when s.token is null then '{"token":null}'::jsonb
         else jsonb_build_object('token', s.token, 'questionEnabled', s.question_enabled) end
  from public.restaurant_insight_reports r
  left join public.restaurant_insight_report_shares s on s.report_id = r.id
  where r.id = p_report_id and r.user_id = p_user_id and r.deleted_at is null;
$$;
revoke all on function public.restaurant_insight_owner_share_status(uuid,uuid) from public, anon, authenticated;
grant execute on function public.restaurant_insight_owner_share_status(uuid,uuid) to service_role;
