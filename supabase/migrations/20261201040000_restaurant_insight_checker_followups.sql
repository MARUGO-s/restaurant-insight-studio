-- Keep user_id as the questioner for history/RLS. The report may belong to
-- another user when the service saves an answer on an active checker report.
alter table public.restaurant_insight_followups add column report_owner_id uuid;

-- The previous composite FK guarantees that every existing questioner is also
-- the owner of its parent report.
update public.restaurant_insight_followups set report_owner_id = user_id;

alter table public.restaurant_insight_followups
  alter column report_owner_id set not null,
  drop constraint restaurant_insight_followups_report_id_user_id_fkey,
  add constraint restaurant_insight_followups_report_id_report_owner_id_fkey
    foreign key (report_id, report_owner_id)
    references public.restaurant_insight_reports(id, user_id) on delete cascade;

-- Preserve the service-only ACL, active-report check and lock, and RPC receipt.
create or replace function public.restaurant_insight_save_followup(
  p_user_id uuid, p_report_id uuid, p_question text, p_answer text, p_sources jsonb
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_report public.restaurant_insight_reports%rowtype;
  v_row public.restaurant_insight_followups%rowtype;
begin
  select * into v_report from public.restaurant_insight_reports
    where id = p_report_id
      and deleted_at is null
      and (user_id = p_user_id or source = 'gourmet_checker')
    for update;
  if not found then raise exception 'レポートがゴミ箱へ移動または削除されたため、回答を保存できませんでした。API利用量は料金画面で確認できます。'; end if;
  insert into public.restaurant_insight_followups(report_id, report_owner_id, user_id, question, answer, sources)
    values(p_report_id, v_report.user_id, p_user_id, p_question, p_answer, p_sources) returning * into v_row;
  return to_jsonb(v_row) - 'report_owner_id';
end;
$$;
