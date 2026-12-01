-- Disposable DB only. All fixtures, including the Vault verifier, roll back.
begin;
do $$
declare
  v_role text;
begin
  foreach v_role in array array['anon','authenticated'] loop
    if has_table_privilege(v_role, 'public.restaurant_insight_report_shares', 'SELECT')
      or has_function_privilege(v_role, 'public.restaurant_insight_read_report_share(text)', 'EXECUTE')
      or has_function_privilege(v_role, 'public.restaurant_insight_manage_report_share(uuid,uuid,text,text)', 'EXECUTE')
      or has_function_privilege(v_role, 'public.restaurant_insight_open_share(text,text)', 'EXECUTE')
      or has_function_privilege(v_role, 'public.restaurant_insight_read_open_share(text,text)', 'EXECUTE')
      or has_function_privilege(v_role, 'public.restaurant_insight_reserve_shared_question(text,text,uuid)', 'EXECUTE')
    then raise exception 'Share tokens or service RPCs are exposed to %', v_role; end if;
  end loop;

  perform set_config('test.share_password', gen_random_uuid()::text, true);
  perform vault.create_secret(extensions.crypt(current_setting('test.share_password'), extensions.gen_salt('bf',10)),
                             'ris_share_qa_verifier_v1');
end;
$$;

insert into auth.users(id) values ('4257d73b-e8f4-48a7-a868-0e2191671929'), ('94c9562f-c7a3-4a2b-a1e9-f049e16c547a');
insert into public.restaurant_insight_reports(id, user_id, store_name, store_url, selected_sites, agents, critique, report, report_sources)
values ('dce913cd-908a-415a-8032-c33cf561f9f7', '4257d73b-e8f4-48a7-a868-0e2191671929', '共有テスト店', 'https://example.test/store',
  '[{"id":"tabelog"}]', '[{"text":"private expert draft"}]', 'private critique', '統合レポート', '["https://example.test/source"]'),
  ('c0ac4401-3ecb-46a0-a2bb-d22ca81c4b52', '94c9562f-c7a3-4a2b-a1e9-f049e16c547a', '別のテスト店', 'https://example.test/other',
  '[{"id":"tabelog"}]', '[]', 'private critique', '別のレポート', '[]');

set local role service_role;
do $$
declare
  v_owner uuid := '4257d73b-e8f4-48a7-a868-0e2191671929';
  v_other uuid := '94c9562f-c7a3-4a2b-a1e9-f049e16c547a';
  v_report uuid := 'dce913cd-908a-415a-8032-c33cf561f9f7';
  v_other_report uuid := 'c0ac4401-3ecb-46a0-a2bb-d22ca81c4b52';
  v_old_token text := repeat('a', 64);
  v_new_token text := repeat('b', 64);
  v_other_token text := repeat('c', 64);
  v_password text := current_setting('test.share_password');
  v_grant text;
  v_other_grant text;
  v_expected jsonb := jsonb_build_object('storeName','共有テスト店','createdAt',now(),'report','統合レポート',
    'reportSources','["https://example.test/source"]'::jsonb,'questionEnabled',false);
  v_action text;
  v_value jsonb;
begin
  if public.restaurant_insight_manage_report_share(v_owner,v_report,'status') is distinct from '{"token":null}'::jsonb
  then raise exception 'New report must have no share'; end if;
  foreach v_action in array array['status','create','revoke'] loop
    if public.restaurant_insight_manage_report_share(v_other,v_report,v_action,v_new_token) is not null
    then raise exception 'Another owner accessed share settings'; end if;
  end loop;
  if public.restaurant_insight_manage_report_share(v_owner,v_report,'create',v_old_token)->>'token' is distinct from v_old_token
  then raise exception 'Share creation did not return the token'; end if;
  if public.restaurant_insight_manage_report_share(v_owner,v_report,'create',v_new_token)->>'token' is distinct from v_old_token
    or public.restaurant_insight_read_report_share(v_new_token) is not null
  then raise exception 'Create or repeat-create generated incorrect share state'; end if;

  if public.restaurant_insight_read_report_share(v_old_token) is not null
    or public.restaurant_insight_read_open_share(v_old_token,null) is not null
  then raise exception 'Live token alone disclosed the report'; end if;
  if public.restaurant_insight_open_share(v_old_token,'incorrect') is distinct from '{"status":"denied"}'::jsonb
  then raise exception 'Wrong password did not return a denial'; end if;
  v_value := public.restaurant_insight_open_share(v_old_token,v_password);
  v_grant := v_value->>'grant';
  if v_grant is null or v_value is distinct from jsonb_build_object('status','ok','grant',v_grant)
  then raise exception 'Authorized open did not return only a grant'; end if;
  if public.restaurant_insight_read_open_share(v_old_token,v_grant) is distinct from v_expected
  then raise exception 'Authorized projection is missing, incorrect, or contains private columns'; end if;
  if public.restaurant_insight_reserve_shared_question(v_old_token,v_grant,gen_random_uuid()) is distinct from '{"status":"denied"}'::jsonb
  then raise exception 'Read-only share permitted a question'; end if;

  perform public.restaurant_insight_manage_report_share(v_other,v_other_report,'create',v_other_token);
  v_other_grant := public.restaurant_insight_open_share(v_other_token,v_password)->>'grant';
  if public.restaurant_insight_read_open_share(v_other_token,v_other_grant)->>'report' is distinct from '別のレポート'
    or public.restaurant_insight_read_open_share(v_other_token,v_grant) is not null
    or public.restaurant_insight_read_open_share(v_old_token,v_other_grant) is not null
  then raise exception 'Grant must read only its own live link'; end if;

  -- Expire just the second ticket as the trusted fixture owner. Do not sleep or
  -- grant service_role access to the private table; exercise the reader as usual.
  reset role;
  update ris_share_gate.open_grants set expires_at=clock_timestamp()-interval '1 second'
    where grant_digest=extensions.digest(v_other_grant,'sha256') and report_id=v_other_report;
  if not found then raise exception 'Expiry fixture missing'; end if;
  set local role service_role;
  if public.restaurant_insight_read_open_share(v_other_token,v_other_grant) is not null
    or public.restaurant_insight_manage_report_share(v_other,v_other_report,'status')->>'token' is distinct from v_other_token
  then raise exception 'Expired grant must not read a still-active link'; end if;

  if public.restaurant_insight_manage_report_share(v_other,v_report,'revoke') is not null
    or public.restaurant_insight_read_open_share(v_old_token,v_grant) is distinct from v_expected
  then raise exception 'Another owner revoked share'; end if;
  if public.restaurant_insight_manage_report_share(v_owner,v_report,'revoke') is distinct from '{"token":null}'::jsonb
  then raise exception 'Revocation did not return empty state'; end if;
  if public.restaurant_insight_read_open_share(v_old_token,v_grant) is not null
    or public.restaurant_insight_open_share(v_old_token,v_password) is distinct from '{"status":"denied"}'::jsonb
  then raise exception 'Revocation did not remove the share'; end if;

  perform public.restaurant_insight_manage_report_share(v_owner,v_report,'create',v_new_token);
  if public.restaurant_insight_read_open_share(v_new_token,v_grant) is not null
  then raise exception 'Old grant read a replacement link'; end if;
  v_grant := public.restaurant_insight_open_share(v_new_token,v_password)->>'grant';
  if public.restaurant_insight_read_open_share(v_new_token,v_grant) is distinct from v_expected
  then raise exception 'Replacement link was not readable before trash'; end if;
  perform public.restaurant_insight_manage_report(v_owner,v_report,'trash',false);
  if public.restaurant_insight_read_open_share(v_new_token,v_grant) is not null
    or public.restaurant_insight_open_share(v_new_token,v_password) is distinct from '{"status":"denied"}'::jsonb
    or public.restaurant_insight_manage_report_share(v_owner,v_report,'create',v_old_token) is not null
  then raise exception 'Trashed report still permits sharing'; end if;
  perform public.restaurant_insight_manage_report(v_owner,v_report,'restore',false);
  if public.restaurant_insight_read_open_share(v_new_token,v_grant) is not null
    or public.restaurant_insight_manage_report_share(v_owner,v_report,'status') is distinct from '{"token":null}'::jsonb
  then raise exception 'Restoring report reactivated its old share'; end if;
end;
$$;
reset role;
rollback;
