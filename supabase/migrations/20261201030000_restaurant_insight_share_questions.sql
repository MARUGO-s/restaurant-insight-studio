-- All bearer links (including existing ones) require a password to OPEN. No
-- verifier provisioned by this migration: a trusted operator separately stores
-- a salted pgcrypto bcrypt verifier ($2a$, cost 10..12) in encrypted Vault.
-- Execute atomically. No Auth changes, backfill, or changes to legacy management.
alter table public.restaurant_insight_report_shares
  add column question_enabled boolean not null default false,
  add column question_store_url text collate "C",
  add constraint ris_share_gate_branch_required check (question_enabled = (question_store_url is not null));

-- Old Edge versions still call this RPC via service_role. Never return a body.
-- CREATE OR REPLACE retains its existing ACL, owner, signature and OID.
create or replace function public.restaurant_insight_read_report_share(p_token text)
returns jsonb language sql stable security invoker set search_path = '' as $$select null::jsonb$$;

create schema ris_share_gate;
revoke all on schema ris_share_gate from public, anon, authenticated, service_role;

create table ris_share_gate.open_grants (
  grant_digest bytea primary key,
  report_id uuid not null references public.restaurant_insight_report_shares(report_id) on delete cascade,
  link_digest bytea not null,
  verifier_version bytea not null,
  expires_at timestamptz not null
);
create index on ris_share_gate.open_grants(report_id);
create index on ris_share_gate.open_grants(expires_at);
-- One fixed ten-minute UTC bucket per active link, plus the empty global key.
-- Count every verification, not only failures: success cannot reset throttles.
create table ris_share_gate.open_attempts (
  bucket timestamptz not null, link_digest bytea not null, attempts smallint not null,
  primary key(bucket,link_digest)
);
-- No FK: revoke/trash/delete must not refund capacity or erase receipts.
create table ris_share_gate.reservations (
  request_id uuid primary key, jst_day date not null, link_digest bytea not null
);
create index on ris_share_gate.reservations(jst_day,link_digest);
revoke all on all tables in schema ris_share_gate from public, anon, authenticated, service_role;

-- Private implementation detail, not addressable by any API role. Fingerprint
-- the encrypted entry's identity, revision timestamp and hash; rotating Vault
-- invalidates existing grants, without running bcrypt again or copying its hash.
create function ris_share_gate.verifier() returns table(verifier text, version bytea)
language sql stable security invoker set search_path = '' as $$
  select v.decrypted_secret, extensions.digest(uuid_send(v.id) || timestamptz_send(v.updated_at) ||
      convert_to(v.decrypted_secret,'UTF8'),'sha256')
  from vault.decrypted_secrets v where v.name = 'ris_share_qa_verifier_v1'
    and octet_length(v.decrypted_secret) = 60
    and v.decrypted_secret collate "C" ~ '^\$2a\$(10|11|12)\$[./A-Za-z0-9]{53}$';
$$;

create function public.restaurant_insight_create_question_share(p_report_id uuid)
returns jsonb language plpgsql volatile security definer set search_path = '' set lock_timeout='2s' as $$
declare actor uuid := auth.uid(); v_token text; enabled boolean;
begin
  if actor is null or not exists(select from public.restaurant_insight_reports where id=p_report_id and user_id=actor and deleted_at is null) then return null; end if;
  perform pg_advisory_xact_lock(hashtextextended('restaurant_insight_report:' || p_report_id::text, 0));
  perform from public.restaurant_insight_reports where id=p_report_id and user_id=actor and deleted_at is null for share;
  if not found then return null; end if;
  select token,question_enabled into v_token,enabled from public.restaurant_insight_report_shares where report_id=p_report_id;
  if not found then
    insert into public.restaurant_insight_report_shares(report_id,token,question_enabled)
      values(p_report_id,encode(extensions.gen_random_bytes(32),'hex'),true)
      returning token,question_enabled into v_token,enabled;
  end if;
  return jsonb_build_object('token',v_token,'questionEnabled',enabled);
end;$$;
revoke all on function public.restaurant_insight_create_question_share(uuid) from public, anon, authenticated, service_role;
grant execute on function public.restaurant_insight_create_question_share(uuid) to authenticated;

-- Mutating entry points lock in one order: active report, then matching share,
-- then operation-specific global advisory key. No waiting on unrelated report
-- rows under a global lock. Mutations recheck state using locked row versions.
create function ris_share_gate.lock_link(p_token text, need_questions boolean)
returns uuid language plpgsql volatile security invoker set search_path='' as $$
declare rid uuid;
begin
  select s.report_id into rid from public.restaurant_insight_report_shares s where s.token=p_token and (not need_questions or s.question_enabled);
  if not found then return null; end if;
  perform from public.restaurant_insight_reports where id=rid and deleted_at is null for share;
  if not found then return null; end if;
  perform from public.restaurant_insight_report_shares where report_id=rid and token=p_token and (not need_questions or question_enabled) for share;
  if not found then return null; end if;
  return rid;
end;$$;

create function public.restaurant_insight_open_share(p_token text,p_password text)
returns jsonb language plpgsql volatile security definer set search_path='' set lock_timeout='2s' as $$
declare rid uuid; key bytea; bucket_at timestamptz; hash text; version_key bytea; ticket text;
begin
  if current_setting('transaction_isolation') not in ('read committed','read uncommitted') then return '{"status":"unavailable"}'; end if;
  if p_token is null or octet_length(p_token)<>64 or p_token collate "C" !~ '^[0-9a-f]{64}$' or
     p_password is null or octet_length(p_password) not between 1 and 72 then return '{"status":"denied"}'; end if;
  rid := ris_share_gate.lock_link(p_token,false);
  if rid is null then return '{"status":"denied"}'; end if;
  key := extensions.digest(p_token,'sha256');
  perform pg_advisory_xact_lock(7329164,1);
  bucket_at := date_bin(interval '10 minutes',clock_timestamp(),timestamptz '2000-01-01 00:00+00');
  if exists(select from ris_share_gate.open_attempts a where a.bucket=bucket_at and
    ((a.link_digest=''::bytea and a.attempts>=40) or (a.link_digest=key and a.attempts>=8))) then return '{"status":"limited"}'; end if;
  select v.verifier,v.version into hash,version_key from ris_share_gate.verifier() v;
  if not found then return '{"status":"unavailable"}'; end if;
  insert into ris_share_gate.open_attempts as a(bucket,link_digest,attempts) values (bucket_at,''::bytea,1),(bucket_at,key,1)
    on conflict(bucket,link_digest) do update set attempts=a.attempts+1;
  -- A malformed/unusable Vault value must not roll back the admitted attempt.
  begin
    if extensions.crypt(p_password,hash) is distinct from hash then return '{"status":"denied"}'; end if;
  exception when others then return '{"status":"unavailable"}'; end;
  ticket := encode(extensions.gen_random_bytes(32),'hex');
  insert into ris_share_gate.open_grants(grant_digest,report_id,link_digest,verifier_version,expires_at)
    values(extensions.digest(ticket,'sha256'),rid,key,version_key,clock_timestamp()+interval '30 minutes');
  return jsonb_build_object('status','ok','grant',ticket);
exception when others then return '{"status":"unavailable"}';
end;$$;

create function public.restaurant_insight_read_open_share(p_token text,p_grant text)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
begin
  if current_setting('transaction_isolation') not in ('read committed','read uncommitted') then return null; end if;
  if p_token is null or octet_length(p_token)<>64 or p_grant is null or octet_length(p_grant)<>64 then return null; end if;
  return (select jsonb_build_object('storeName',r.store_name,'createdAt',r.created_at,'report',r.report,
                                    'reportSources',r.report_sources,'questionEnabled',s.question_enabled)
    from ris_share_gate.open_grants g join public.restaurant_insight_report_shares s on s.report_id=g.report_id
    join public.restaurant_insight_reports r on r.id=s.report_id join ris_share_gate.verifier() v on v.version=g.verifier_version
    where s.token=p_token and r.deleted_at is null and g.link_digest=extensions.digest(p_token,'sha256')
      and g.grant_digest=extensions.digest(p_grant,'sha256') and g.expires_at>clock_timestamp());
exception when others then return null;
end;$$;

-- A trusted branch registry, not a URL/name-derived estimate of store count.
-- The authenticated owner Edge and offline compiler share one WHATWG/IDNA parser.
-- SQL binds the parser's saved-row snapshot and serializes evidence resolution.
-- The final share trigger needs only the exact spelling, not another URL parser.
create table ris_share_gate.store_alias (
  canonical_digest bytea primary key, canonical_url text collate "C" not null,
  branch_id text collate "C" not null check(branch_id ~ '^[-a-zA-Z0-9:_.]{1,100}$')
);
create table ris_share_gate.store_spelling (
  saved_url text collate "C" primary key check(char_length(saved_url)<=600),
  canonical_digest bytea not null references ris_share_gate.store_alias
);
revoke all on ris_share_gate.store_alias,ris_share_gate.store_spelling from public,anon,authenticated,service_role;

-- Private operator worklist, one pending first-choice per saved report. Operators
-- inspect the current row; there is no extra copy of the report, URL or owner.
create table ris_share_gate.identity_review (
  report_id uuid primary key references public.restaurant_insight_reports(id) on delete cascade,
  requested_at timestamptz not null default now()
);
revoke all on ris_share_gate.identity_review from public,anon,authenticated,service_role;

-- Negative match evidence only (never use fuzzy names/addresses to merge stores).
create table ris_share_gate.branch_signal (
  branch_id text collate "C" primary key, label text collate "C" not null, address text collate "C"
);
revoke all on ris_share_gate.branch_signal from public,anon,authenticated,service_role;

-- Operator-only, additive. A NULL branch is an observation: it can bind a
-- historical spelling, but cannot introduce or replace a canonical alias.
create function ris_share_gate.install_aliases(groups jsonb) returns void
language plpgsql volatile security invoker set search_path='' as $$
declare item jsonb; branch text; canonical text; d bytea; spelling text;
begin
  perform pg_advisory_xact_lock(7329164,3); -- same serialization fence as automatic admission
  for item in select value from jsonb_array_elements(groups) loop
    branch:=item->>0; canonical:=item->>1; d:=extensions.digest(canonical,'sha256');
    if branch is not null then
      insert into ris_share_gate.store_alias values(d,canonical,branch) on conflict do nothing;
      if item->>3 is not null then
        insert into ris_share_gate.branch_signal(branch_id,label) values(branch,item->>3) on conflict do nothing;
      end if;
    end if;
    if not exists(select from ris_share_gate.store_alias a where a.canonical_digest=d
                  and a.canonical_url=canonical and (branch is null or branch=a.branch_id)) then
      raise exception 'Store alias is unapproved or ambiguous';
    end if;
    for spelling in select value from jsonb_array_elements_text(item->2) loop
      insert into ris_share_gate.store_spelling values(spelling,d) on conflict do nothing;
      if not exists(select from ris_share_gate.store_spelling s where s.saved_url=spelling and s.canonical_digest=d) then
        raise exception 'Store spelling is ambiguous';
      end if;
    end loop;
  end loop;
end;$$;
-- BEGIN generated seed: node scripts/share-store-identity.cjs --catalog
select ris_share_gate.install_aliases(E'[
["ris-jp:13019866","bar-maru5.com",["https://bar-maru5.com/","https://bar-maru5.com","http://bar-maru5.com","http://bar-maru5.com/"],"マルゴ"],
["ris-jp:13019866","tabelog.com/tokyo/A1304/A130401/13019866",["https://tabelog.com/tokyo/A1304/A130401/13019866/","https://tabelog.com/tokyo/A1304/A130401/13019866","http://tabelog.com/tokyo/A1304/A130401/13019866","http://tabelog.com/tokyo/A1304/A130401/13019866/"],"マルゴ"],
["ris-jp:13019866","google.co.jp/maps/place/MARUGO/@35.690922,139.705925,18z/data=!3m1!4b1!4m2!3m1!1s0x60188cdb64edfa93:0xdedb49f96ace6287?hl=ja",["https://www.google.co.jp/maps/place/MARUGO/@35.690922,139.705925,18z/data=!3m1!4b1!4m2!3m1!1s0x60188cdb64edfa93:0xdedb49f96ace6287?hl=ja","https://google.co.jp/maps/place/MARUGO/@35.690922,139.705925,18z/data=!3m1!4b1!4m2!3m1!1s0x60188cdb64edfa93:0xdedb49f96ace6287?hl=ja","http://google.co.jp/maps/place/MARUGO/@35.690922,139.705925,18z/data=!3m1!4b1!4m2!3m1!1s0x60188cdb64edfa93:0xdedb49f96ace6287?hl=ja"],"マルゴ"],
["ris-jp:13045280","bar-052.com",["https://www.bar-052.com/","https://bar-052.com","https://bar-052.com/","http://bar-052.com","http://bar-052.com/"],"マルゴセカンド"],
["ris-jp:13045280","tabelog.com/tokyo/A1304/A130401/13045280",["https://tabelog.com/tokyo/A1304/A130401/13045280/","https://tabelog.com/tokyo/A1304/A130401/13045280","http://tabelog.com/tokyo/A1304/A130401/13045280","http://tabelog.com/tokyo/A1304/A130401/13045280/"],"マルゴセカンド"],
["ris-jp:13045280","google.co.jp/maps/place/MARUGO%E2%85%A1/@35.69126,139.706671,18z/data=!3m1!4b1!4m2!3m1!1s0x60188cdc9c4265bb:0x4e74da75650b236?hl=ja",["https://www.google.co.jp/maps/place/MARUGO%E2%85%A1/@35.69126,139.706671,18z/data=!3m1!4b1!4m2!3m1!1s0x60188cdc9c4265bb:0x4e74da75650b236?hl=ja","https://www.google.co.jp/maps/place/MARUGOⅡ/@35.69126,139.706671,18z/data=!3m1!4b1!4m2!3m1!1s0x60188cdc9c4265bb:0x4e74da75650b236?hl=ja","https://google.co.jp/maps/place/MARUGO%E2%85%A1/@35.69126,139.706671,18z/data=!3m1!4b1!4m2!3m1!1s0x60188cdc9c4265bb:0x4e74da75650b236?hl=ja","http://google.co.jp/maps/place/MARUGO%E2%85%A1/@35.69126,139.706671,18z/data=!3m1!4b1!4m2!3m1!1s0x60188cdc9c4265bb:0x4e74da75650b236?hl=ja"],"マルゴセカンド"],
["ris-jp:13085280","marugo-s.com/g",["https://marugo-s.com/g/","https://marugo-s.com/g","http://marugo-s.com/g","http://marugo-s.com/g/"],"マルゴグランデ"],
["ris-jp:13085280","tabelog.com/tokyo/A1304/A130401/13085280",["https://tabelog.com/tokyo/A1304/A130401/13085280/","https://tabelog.com/tokyo/A1304/A130401/13085280","http://tabelog.com/tokyo/A1304/A130401/13085280","http://tabelog.com/tokyo/A1304/A130401/13085280/"],"マルゴグランデ"],
["ris-jp:13085280","google.co.jp/maps/place/MARUGO+GRANDE/@35.690911,139.705776,17z/data=!3m1!4b1!4m2!3m1!1s0x60188cdc9eb3a197:0x5d8bc9b17d810961?hl=ja",["https://www.google.co.jp/maps/place/MARUGO+GRANDE/@35.690911,139.705776,17z/data=!3m1!4b1!4m2!3m1!1s0x60188cdc9eb3a197:0x5d8bc9b17d810961?hl=ja","https://google.co.jp/maps/place/MARUGO+GRANDE/@35.690911,139.705776,17z/data=!3m1!4b1!4m2!3m1!1s0x60188cdc9eb3a197:0x5d8bc9b17d810961?hl=ja","http://google.co.jp/maps/place/MARUGO+GRANDE/@35.690911,139.705776,17z/data=!3m1!4b1!4m2!3m1!1s0x60188cdc9eb3a197:0x5d8bc9b17d810961?hl=ja"],"マルゴグランデ"],
["ris-jp:13181196","371-bar.com",["https://www.371-bar.com/","https://371-bar.com","https://371-bar.com/","http://371-bar.com","http://371-bar.com/"],"サンナナイチバル"],
["ris-jp:13181196","tabelog.com/tokyo/A1304/A130401/13181196",["https://tabelog.com/tokyo/A1304/A130401/13181196/","https://tabelog.com/tokyo/A1304/A130401/13181196","http://tabelog.com/tokyo/A1304/A130401/13181196","http://tabelog.com/tokyo/A1304/A130401/13181196/"],"サンナナイチバル"],
["ris-jp:13181196","google.co.jp/maps/place/371+SAN+NANA+ICHI+BAR/@35.690776,139.7057027,19z/data=!4m7!1m4!3m3!1s0x0:0x0!2zMzXCsDQxJzI2LjgiTiAxMznCsDQyJzIyLjUiRQ!3b1!3m1!1s0x0000000000000000:0x3dcb576cd3459397?hl=ja",["https://www.google.co.jp/maps/place/371+SAN+NANA+ICHI+BAR/@35.690776,139.7057027,19z/data=!4m7!1m4!3m3!1s0x0:0x0!2zMzXCsDQxJzI2LjgiTiAxMznCsDQyJzIyLjUiRQ!3b1!3m1!1s0x0000000000000000:0x3dcb576cd3459397?hl=ja","https://google.co.jp/maps/place/371+SAN+NANA+ICHI+BAR/@35.690776,139.7057027,19z/data=!4m7!1m4!3m3!1s0x0:0x0!2zMzXCsDQxJzI2LjgiTiAxMznCsDQyJzIyLjUiRQ!3b1!3m1!1s0x0000000000000000:0x3dcb576cd3459397?hl=ja","http://google.co.jp/maps/place/371+SAN+NANA+ICHI+BAR/@35.690776,139.7057027,19z/data=!4m7!1m4!3m3!1s0x0:0x0!2zMzXCsDQxJzI2LjgiTiAxMznCsDQyJzIyLjUiRQ!3b1!3m1!1s0x0000000000000000:0x3dcb576cd3459397?hl=ja"],"サンナナイチバル"],
["ris-jp:13266555","claudia-shinjuku.com",["https://claudia-shinjuku.com/","https://claudia-shinjuku.com","http://claudia-shinjuku.com","http://claudia-shinjuku.com/"],"xcシェンロンクラウディア"],
["ris-jp:13266555","tabelog.com/tokyo/A1304/A130401/13266555",["https://tabelog.com/tokyo/A1304/A130401/13266555/","https://tabelog.com/tokyo/A1304/A130401/13266555","http://tabelog.com/tokyo/A1304/A130401/13266555","http://tabelog.com/tokyo/A1304/A130401/13266555/"],"xcシェンロンクラウディア"],
["ris-jp:13266555","google.com/maps/place/%E3%82%82%E3%81%A4%E7%84%BC%E3%81%8D+%E8%A1%97%E4%B8%AD%E8%8F%AFX%EF%BC%86C/@35.690714,139.706421,17z/data=!3m1!5s0x60188cdb5ff82cb9:0x2786ca8594385898!4m6!3m5!1s0x60188daf3acd18ef:0xc01df665d6d1b087!8m2!3d35.6907211!4d139.7064247!16s%2Fg%2F11pdyb2p5n?entry=ttu&g_ep=EgoyMDI1MDQxMy4wIKXMDSoJLDEwMjExNDUzSAFQAw%3D%3D&hl=ja",["https://www.google.com/maps/place/%E3%82%82%E3%81%A4%E7%84%BC%E3%81%8D+%E8%A1%97%E4%B8%AD%E8%8F%AFX%EF%BC%86C/@35.690714,139.706421,17z/data=!3m1!5s0x60188cdb5ff82cb9:0x2786ca8594385898!4m6!3m5!1s0x60188daf3acd18ef:0xc01df665d6d1b087!8m2!3d35.6907211!4d139.7064247!16s%2Fg%2F11pdyb2p5n?hl=ja&entry=ttu&g_ep=EgoyMDI1MDQxMy4wIKXMDSoJLDEwMjExNDUzSAFQAw%3D%3D","https://www.google.com/maps/place/もつ焼き+街中華X＆C/@35.690714,139.706421,17z/data=!3m1!5s0x60188cdb5ff82cb9:0x2786ca8594385898!4m6!3m5!1s0x60188daf3acd18ef:0xc01df665d6d1b087!8m2!3d35.6907211!4d139.7064247!16s%2Fg%2F11pdyb2p5n?hl=ja&entry=ttu&g_ep=EgoyMDI1MDQxMy4wIKXMDSoJLDEwMjExNDUzSAFQAw%3D%3D","https://google.com/maps/place/%E3%82%82%E3%81%A4%E7%84%BC%E3%81%8D+%E8%A1%97%E4%B8%AD%E8%8F%AFX%EF%BC%86C/@35.690714,139.706421,17z/data=!3m1!5s0x60188cdb5ff82cb9:0x2786ca8594385898!4m6!3m5!1s0x60188daf3acd18ef:0xc01df665d6d1b087!8m2!3d35.6907211!4d139.7064247!16s%2Fg%2F11pdyb2p5n?entry=ttu&g_ep=EgoyMDI1MDQxMy4wIKXMDSoJLDEwMjExNDUzSAFQAw%3D%3D&hl=ja","http://google.com/maps/place/%E3%82%82%E3%81%A4%E7%84%BC%E3%81%8D+%E8%A1%97%E4%B8%AD%E8%8F%AFX%EF%BC%86C/@35.690714,139.706421,17z/data=!3m1!5s0x60188cdb5ff82cb9:0x2786ca8594385898!4m6!3m5!1s0x60188daf3acd18ef:0xc01df665d6d1b087!8m2!3d35.6907211!4d139.7064247!16s%2Fg%2F11pdyb2p5n?entry=ttu&g_ep=EgoyMDI1MDQxMy4wIKXMDSoJLDEwMjExNDUzSAFQAw%3D%3D&hl=ja"],"xcシェンロンクラウディア"],
["ris-jp:13161411","claudia2.com",["https://www.claudia2.com/","https://claudia2.com","https://claudia2.com/","http://claudia2.com","http://claudia2.com/"],"クラウディア2"],
["ris-jp:13161411","tabelog.com/tokyo/A1304/A130401/13161411",["https://tabelog.com/tokyo/A1304/A130401/13161411/","https://tabelog.com/tokyo/A1304/A130401/13161411","http://tabelog.com/tokyo/A1304/A130401/13161411","http://tabelog.com/tokyo/A1304/A130401/13161411/"],"クラウディア2"],
["ris-jp:13161411","google.co.jp/maps/place/Claudia2/@35.6912121,139.7052271,18z/data=!3m2!4b1!5s0x60188cdc9d703d15:0x79eff76246dcdd8a!4m6!3m5!1s0x60188cdb6279348b:0x36e7e52c4211851d!8m2!3d35.6912121!4d139.7065146!16s%2Fg%2F1yglqbc0r?entry=ttu&g_ep=EgoyMDI1MDQxNi4xIKXMDSoJLDEwMjExNDUzSAFQAw%3D%3D",["https://www.google.co.jp/maps/place/Claudia2/@35.6912121,139.7052271,18z/data=!3m2!4b1!5s0x60188cdc9d703d15:0x79eff76246dcdd8a!4m6!3m5!1s0x60188cdb6279348b:0x36e7e52c4211851d!8m2!3d35.6912121!4d139.7065146!16s%2Fg%2F1yglqbc0r?entry=ttu&g_ep=EgoyMDI1MDQxNi4xIKXMDSoJLDEwMjExNDUzSAFQAw%3D%3D","https://google.co.jp/maps/place/Claudia2/@35.6912121,139.7052271,18z/data=!3m2!4b1!5s0x60188cdc9d703d15:0x79eff76246dcdd8a!4m6!3m5!1s0x60188cdb6279348b:0x36e7e52c4211851d!8m2!3d35.6912121!4d139.7065146!16s%2Fg%2F1yglqbc0r?entry=ttu&g_ep=EgoyMDI1MDQxNi4xIKXMDSoJLDEwMjExNDUzSAFQAw%3D%3D","http://google.co.jp/maps/place/Claudia2/@35.6912121,139.7052271,18z/data=!3m2!4b1!5s0x60188cdc9d703d15:0x79eff76246dcdd8a!4m6!3m5!1s0x60188cdb6279348b:0x36e7e52c4211851d!8m2!3d35.6912121!4d139.7065146!16s%2Fg%2F1yglqbc0r?entry=ttu&g_ep=EgoyMDI1MDQxNi4xIKXMDSoJLDEwMjExNDUzSAFQAw%3D%3D"],"クラウディア2"],
["ris-jp:13235855","soba-ju.com",["https://soba-ju.com/","https://soba-ju.com","http://soba-ju.com","http://soba-ju.com/"],"sobajuソバージュ"],
["ris-jp:13235855","tabelog.com/tokyo/A1304/A130401/13235855",["https://tabelog.com/tokyo/A1304/A130401/13235855/","https://tabelog.com/tokyo/A1304/A130401/13235855","http://tabelog.com/tokyo/A1304/A130401/13235855","http://tabelog.com/tokyo/A1304/A130401/13235855/"],"sobajuソバージュ"],
["ris-jp:13235855","google.co.jp/maps/place/SOBA-JU(%E3%82%BD%E3%83%90%E3%83%BC%E3%82%B8%E3%83%A5)/@35.6911514,139.705071,18z/data=!3m2!4b1!5s0x60188c5808949e7d:0x6962b5183ec876a7!4m6!3m5!1s0x60188d1963662979:0x8b7868b10e56602d!8m2!3d35.6911514!4d139.7063585!16s%2Fg%2F11fm4j8lrv?entry=ttu&g_ep=EgoyMDI1MDQxNi4xIKXMDSoASAFQAw%3D%3D&hl=ja",["https://www.google.co.jp/maps/place/SOBA-JU(%E3%82%BD%E3%83%90%E3%83%BC%E3%82%B8%E3%83%A5)/@35.6911514,139.705071,18z/data=!3m2!4b1!5s0x60188c5808949e7d:0x6962b5183ec876a7!4m6!3m5!1s0x60188d1963662979:0x8b7868b10e56602d!8m2!3d35.6911514!4d139.7063585!16s%2Fg%2F11fm4j8lrv?hl=ja&entry=ttu&g_ep=EgoyMDI1MDQxNi4xIKXMDSoASAFQAw%3D%3D","https://www.google.co.jp/maps/place/SOBA-JU(ソバージュ)/@35.6911514,139.705071,18z/data=!3m2!4b1!5s0x60188c5808949e7d:0x6962b5183ec876a7!4m6!3m5!1s0x60188d1963662979:0x8b7868b10e56602d!8m2!3d35.6911514!4d139.7063585!16s%2Fg%2F11fm4j8lrv?hl=ja&entry=ttu&g_ep=EgoyMDI1MDQxNi4xIKXMDSoASAFQAw%3D%3D","https://google.co.jp/maps/place/SOBA-JU(%E3%82%BD%E3%83%90%E3%83%BC%E3%82%B8%E3%83%A5)/@35.6911514,139.705071,18z/data=!3m2!4b1!5s0x60188c5808949e7d:0x6962b5183ec876a7!4m6!3m5!1s0x60188d1963662979:0x8b7868b10e56602d!8m2!3d35.6911514!4d139.7063585!16s%2Fg%2F11fm4j8lrv?entry=ttu&g_ep=EgoyMDI1MDQxNi4xIKXMDSoASAFQAw%3D%3D&hl=ja","http://google.co.jp/maps/place/SOBA-JU(%E3%82%BD%E3%83%90%E3%83%BC%E3%82%B8%E3%83%A5)/@35.6911514,139.705071,18z/data=!3m2!4b1!5s0x60188c5808949e7d:0x6962b5183ec876a7!4m6!3m5!1s0x60188d1963662979:0x8b7868b10e56602d!8m2!3d35.6911514!4d139.7063585!16s%2Fg%2F11fm4j8lrv?entry=ttu&g_ep=EgoyMDI1MDQxNi4xIKXMDSoASAFQAw%3D%3D&hl=ja"],"sobajuソバージュ"],
["ris-jp:13130671","bar-pelota.com",["https://www.bar-pelota.com/","https://bar-pelota.com","https://bar-pelota.com/","http://bar-pelota.com","http://bar-pelota.com/"],"ペロタ"],
["ris-jp:13130671","tabelog.com/tokyo/A1304/A130402/13130671",["https://tabelog.com/tokyo/A1304/A130402/13130671/","https://tabelog.com/tokyo/A1304/A130402/13130671","http://tabelog.com/tokyo/A1304/A130402/13130671","http://tabelog.com/tokyo/A1304/A130402/13130671/"],"ペロタ"],
["ris-jp:13130671","google.co.jp/maps/place/%E3%83%90%E3%83%AB+%E3%83%9A%E3%83%AD%E3%82%BF/@35.689227,139.70731,17z/data=!3m1!4b1!4m2!3m1!1s0x0:0x60d5cdcabf1e15b4",["https://www.google.co.jp/maps/place/%E3%83%90%E3%83%AB+%E3%83%9A%E3%83%AD%E3%82%BF/@35.689227,139.70731,17z/data=!3m1!4b1!4m2!3m1!1s0x0:0x60d5cdcabf1e15b4","https://www.google.co.jp/maps/place/バル+ペロタ/@35.689227,139.70731,17z/data=!3m1!4b1!4m2!3m1!1s0x0:0x60d5cdcabf1e15b4","https://google.co.jp/maps/place/%E3%83%90%E3%83%AB+%E3%83%9A%E3%83%AD%E3%82%BF/@35.689227,139.70731,17z/data=!3m1!4b1!4m2!3m1!1s0x0:0x60d5cdcabf1e15b4","https://google.co.jp/maps/place/%E3%83%90%E3%83%AB+%E3%83%9A%E3%83%AD%E3%82%BF/@35.689227,139.70731,17z/data=!3m1!4b1!4m2!3m1!1s0x0:0x60d5cdcabf1e15b4/","http://google.co.jp/maps/place/%E3%83%90%E3%83%AB+%E3%83%9A%E3%83%AD%E3%82%BF/@35.689227,139.70731,17z/data=!3m1!4b1!4m2!3m1!1s0x0:0x60d5cdcabf1e15b4","http://google.co.jp/maps/place/%E3%83%90%E3%83%AB+%E3%83%9A%E3%83%AD%E3%82%BF/@35.689227,139.70731,17z/data=!3m1!4b1!4m2!3m1!1s0x0:0x60d5cdcabf1e15b4/"],"ペロタ"],
["ris-jp:13038992","trattoria-briccola.com",["https://trattoria-briccola.com/","https://trattoria-briccola.com","http://trattoria-briccola.com","http://trattoria-briccola.com/"],"トラットリアブリッコラ"],
["ris-jp:13038992","tabelog.com/tokyo/A1304/A130401/13038992",["https://tabelog.com/tokyo/A1304/A130401/13038992/","https://tabelog.com/tokyo/A1304/A130401/13038992","http://tabelog.com/tokyo/A1304/A130401/13038992","http://tabelog.com/tokyo/A1304/A130401/13038992/"],"トラットリアブリッコラ"],
["ris-jp:13038992","google.com/maps/place/%E3%83%88%E3%83%A9%E3%83%83%E3%83%88%E3%83%AA%E3%82%A2%E3%83%BB%E3%83%96%E3%83%AA%E3%83%83%E3%82%B3%E3%83%A9/@35.6900271,139.7036051,15z/data=!3m1!5s0x60188cdc80ff653d:0x7ca932c965dec642!4m6!3m5!1s0x60188cdc805386ed:0xeb936b3901239811!8m2!3d35.6918428!4d139.7066256!16s%2Fg%2F1tfchrng?entry=ttu&g_ep=EgoyMDI1MDUwNy4wIKXMDSoJLDEwMjExNDUzSAFQAw%3D%3D",["https://www.google.com/maps/place/%E3%83%88%E3%83%A9%E3%83%83%E3%83%88%E3%83%AA%E3%82%A2%E3%83%BB%E3%83%96%E3%83%AA%E3%83%83%E3%82%B3%E3%83%A9/@35.6900271,139.7036051,15z/data=!3m1!5s0x60188cdc80ff653d:0x7ca932c965dec642!4m6!3m5!1s0x60188cdc805386ed:0xeb936b3901239811!8m2!3d35.6918428!4d139.7066256!16s%2Fg%2F1tfchrng?entry=ttu&g_ep=EgoyMDI1MDUwNy4wIKXMDSoJLDEwMjExNDUzSAFQAw%3D%3D","https://www.google.com/maps/place/トラットリア・ブリッコラ/@35.6900271,139.7036051,15z/data=!3m1!5s0x60188cdc80ff653d:0x7ca932c965dec642!4m6!3m5!1s0x60188cdc805386ed:0xeb936b3901239811!8m2!3d35.6918428!4d139.7066256!16s%2Fg%2F1tfchrng?entry=ttu&g_ep=EgoyMDI1MDUwNy4wIKXMDSoJLDEwMjExNDUzSAFQAw%3D%3D","https://google.com/maps/place/%E3%83%88%E3%83%A9%E3%83%83%E3%83%88%E3%83%AA%E3%82%A2%E3%83%BB%E3%83%96%E3%83%AA%E3%83%83%E3%82%B3%E3%83%A9/@35.6900271,139.7036051,15z/data=!3m1!5s0x60188cdc80ff653d:0x7ca932c965dec642!4m6!3m5!1s0x60188cdc805386ed:0xeb936b3901239811!8m2!3d35.6918428!4d139.7066256!16s%2Fg%2F1tfchrng?entry=ttu&g_ep=EgoyMDI1MDUwNy4wIKXMDSoJLDEwMjExNDUzSAFQAw%3D%3D","http://google.com/maps/place/%E3%83%88%E3%83%A9%E3%83%83%E3%83%88%E3%83%AA%E3%82%A2%E3%83%BB%E3%83%96%E3%83%AA%E3%83%83%E3%82%B3%E3%83%A9/@35.6900271,139.7036051,15z/data=!3m1!5s0x60188cdc80ff653d:0x7ca932c965dec642!4m6!3m5!1s0x60188cdc805386ed:0xeb936b3901239811!8m2!3d35.6918428!4d139.7066256!16s%2Fg%2F1tfchrng?entry=ttu&g_ep=EgoyMDI1MDUwNy4wIKXMDSoJLDEwMjExNDUzSAFQAw%3D%3D"],"トラットリアブリッコラ"],
["ris-jp:13039572","bar-violet.com",["https://www.bar-violet.com/","https://bar-violet.com","https://bar-violet.com/","http://bar-violet.com","http://bar-violet.com/"],"ヴィオレット"],
["ris-jp:13039572","tabelog.com/tokyo/A1304/A130401/13039572",["https://tabelog.com/tokyo/A1304/A130401/13039572/","https://tabelog.com/tokyo/A1304/A130401/13039572","http://tabelog.com/tokyo/A1304/A130401/13039572","http://tabelog.com/tokyo/A1304/A130401/13039572/"],"ヴィオレット"],
["ris-jp:13039572","google.co.jp/maps/place/Bar+Violet/@35.6917911,139.7061683,19z/data=!3m1!4b1!4m2!3m1!1s0x60188cdc813ecc3b:0xdd581b210cf77836?hl=ja",["https://www.google.co.jp/maps/place/Bar+Violet/@35.6917911,139.7061683,19z/data=!3m1!4b1!4m2!3m1!1s0x60188cdc813ecc3b:0xdd581b210cf77836?hl=ja","https://google.co.jp/maps/place/Bar+Violet/@35.6917911,139.7061683,19z/data=!3m1!4b1!4m2!3m1!1s0x60188cdc813ecc3b:0xdd581b210cf77836?hl=ja","http://google.co.jp/maps/place/Bar+Violet/@35.6917911,139.7061683,19z/data=!3m1!4b1!4m2!3m1!1s0x60188cdc813ecc3b:0xdd581b210cf77836?hl=ja"],"ヴィオレット"],
["ris-jp:13198112","marugo-otto.com",["https://marugo-otto.com/","https://marugo-otto.com","http://marugo-otto.com","http://marugo-otto.com/"],"マルゴオット"],
["ris-jp:13198112","tabelog.com/tokyo/A1304/A130401/13198112",["https://tabelog.com/tokyo/A1304/A130401/13198112/","https://tabelog.com/tokyo/A1304/A130401/13198112","http://tabelog.com/tokyo/A1304/A130401/13198112","http://tabelog.com/tokyo/A1304/A130401/13198112/"],"マルゴオット"],
["ris-jp:13198112","google.co.jp/maps/place/MARUGO+OTTO+%E3%83%9E%E3%83%AB%E3%82%B4%E3%83%BB%E3%82%AA%E3%83%83%E3%83%88/@35.6929341,139.7011695,18z/data=!3m1!5s0x60188cd9f276b195:0x3e80e3e7739766c6!4m15!1m8!3m7!1s0x60188cd9f23e5d4b:0x875e3c75159166aa!2z44CSMTYwLTAwMjIg5p2x5Lqs6YO95paw5a6_5Yy65paw5a6_77yT5LiB55uu77yS77yR4oiS77yXIOadseaWsOODk-ODqw!3b1!8m2!3d35.6930779!4d139.7023497!16s%2Fg%2F12hl74qps!3m5!1s0x60188cdcffffffff:0xb29c4031263ee4c2!8m2!3d35.6930779!4d139.7023497!16s%2Fg%2F11pz0ktchn?entry=ttu&g_ep=EgoyMDI1MDUxNS4wIKXMDSoASAFQAw%3D%3D",["https://www.google.co.jp/maps/place/MARUGO+OTTO+%E3%83%9E%E3%83%AB%E3%82%B4%E3%83%BB%E3%82%AA%E3%83%83%E3%83%88/@35.6929341,139.7011695,18z/data=!3m1!5s0x60188cd9f276b195:0x3e80e3e7739766c6!4m15!1m8!3m7!1s0x60188cd9f23e5d4b:0x875e3c75159166aa!2z44CSMTYwLTAwMjIg5p2x5Lqs6YO95paw5a6_5Yy65paw5a6_77yT5LiB55uu77yS77yR4oiS77yXIOadseaWsOODk-ODqw!3b1!8m2!3d35.6930779!4d139.7023497!16s%2Fg%2F12hl74qps!3m5!1s0x60188cdcffffffff:0xb29c4031263ee4c2!8m2!3d35.6930779!4d139.7023497!16s%2Fg%2F11pz0ktchn?entry=ttu&g_ep=EgoyMDI1MDUxNS4wIKXMDSoASAFQAw%3D%3D","https://www.google.co.jp/maps/place/MARUGO+OTTO+マルゴ・オット/@35.6929341,139.7011695,18z/data=!3m1!5s0x60188cd9f276b195:0x3e80e3e7739766c6!4m15!1m8!3m7!1s0x60188cd9f23e5d4b:0x875e3c75159166aa!2z44CSMTYwLTAwMjIg5p2x5Lqs6YO95paw5a6_5Yy65paw5a6_77yT5LiB55uu77yS77yR4oiS77yXIOadseaWsOODk-ODqw!3b1!8m2!3d35.6930779!4d139.7023497!16s%2Fg%2F12hl74qps!3m5!1s0x60188cdcffffffff:0xb29c4031263ee4c2!8m2!3d35.6930779!4d139.7023497!16s%2Fg%2F11pz0ktchn?entry=ttu&g_ep=EgoyMDI1MDUxNS4wIKXMDSoASAFQAw%3D%3D","https://google.co.jp/maps/place/MARUGO+OTTO+%E3%83%9E%E3%83%AB%E3%82%B4%E3%83%BB%E3%82%AA%E3%83%83%E3%83%88/@35.6929341,139.7011695,18z/data=!3m1!5s0x60188cd9f276b195:0x3e80e3e7739766c6!4m15!1m8!3m7!1s0x60188cd9f23e5d4b:0x875e3c75159166aa!2z44CSMTYwLTAwMjIg5p2x5Lqs6YO95paw5a6_5Yy65paw5a6_77yT5LiB55uu77yS77yR4oiS77yXIOadseaWsOODk-ODqw!3b1!8m2!3d35.6930779!4d139.7023497!16s%2Fg%2F12hl74qps!3m5!1s0x60188cdcffffffff:0xb29c4031263ee4c2!8m2!3d35.6930779!4d139.7023497!16s%2Fg%2F11pz0ktchn?entry=ttu&g_ep=EgoyMDI1MDUxNS4wIKXMDSoASAFQAw%3D%3D","http://google.co.jp/maps/place/MARUGO+OTTO+%E3%83%9E%E3%83%AB%E3%82%B4%E3%83%BB%E3%82%AA%E3%83%83%E3%83%88/@35.6929341,139.7011695,18z/data=!3m1!5s0x60188cd9f276b195:0x3e80e3e7739766c6!4m15!1m8!3m7!1s0x60188cd9f23e5d4b:0x875e3c75159166aa!2z44CSMTYwLTAwMjIg5p2x5Lqs6YO95paw5a6_5Yy65paw5a6_77yT5LiB55uu77yS77yR4oiS77yXIOadseaWsOODk-ODqw!3b1!8m2!3d35.6930779!4d139.7023497!16s%2Fg%2F12hl74qps!3m5!1s0x60188cdcffffffff:0xb29c4031263ee4c2!8m2!3d35.6930779!4d139.7023497!16s%2Fg%2F11pz0ktchn?entry=ttu&g_ep=EgoyMDI1MDUxNS4wIKXMDSoASAFQAw%3D%3D"],"マルゴオット"],
["ris-jp:13292284","donaiya-shinjuku3chome.com",["https://donaiya-shinjuku3chome.com/","https://donaiya-shinjuku3chome.com","http://donaiya-shinjuku3chome.com","http://donaiya-shinjuku3chome.com/"],"元祖どないや新宿三丁目店"],
["ris-jp:13292284","tabelog.com/tokyo/A1304/A130401/13292284",["https://tabelog.com/tokyo/A1304/A130401/13292284/","https://tabelog.com/tokyo/A1304/A130401/13292284","http://tabelog.com/tokyo/A1304/A130401/13292284","http://tabelog.com/tokyo/A1304/A130401/13292284/"],"元祖どないや新宿三丁目店"],
["ris-jp:13292284","google.com/maps/place/%E5%85%83%E7%A5%96%E3%81%A9%E3%81%AA%E3%81%84%E3%82%84+%E6%96%B0%E5%AE%BF%E4%B8%89%E4%B8%81%E7%9B%AE%E5%BA%97/@35.6911279,139.7066842,21z/data=!4m6!3m5!1s0x60188d000c9e4389:0xd5efa5eac6146faf!8m2!3d35.6911279!4d139.7066842!16s%2Fg%2F11vjxw56p6?entry=ttu&g_ep=EgoyMDI1MDYyMi4wIKXMDSoASAFQAw%3D%3D",["https://www.google.com/maps/place/%E5%85%83%E7%A5%96%E3%81%A9%E3%81%AA%E3%81%84%E3%82%84+%E6%96%B0%E5%AE%BF%E4%B8%89%E4%B8%81%E7%9B%AE%E5%BA%97/@35.6911279,139.7066842,21z/data=!4m6!3m5!1s0x60188d000c9e4389:0xd5efa5eac6146faf!8m2!3d35.6911279!4d139.7066842!16s%2Fg%2F11vjxw56p6?entry=ttu&g_ep=EgoyMDI1MDYyMi4wIKXMDSoASAFQAw%3D%3D","https://www.google.com/maps/place/元祖どないや+新宿三丁目店/@35.6911279,139.7066842,21z/data=!4m6!3m5!1s0x60188d000c9e4389:0xd5efa5eac6146faf!8m2!3d35.6911279!4d139.7066842!16s%2Fg%2F11vjxw56p6?entry=ttu&g_ep=EgoyMDI1MDYyMi4wIKXMDSoASAFQAw%3D%3D","https://google.com/maps/place/%E5%85%83%E7%A5%96%E3%81%A9%E3%81%AA%E3%81%84%E3%82%84+%E6%96%B0%E5%AE%BF%E4%B8%89%E4%B8%81%E7%9B%AE%E5%BA%97/@35.6911279,139.7066842,21z/data=!4m6!3m5!1s0x60188d000c9e4389:0xd5efa5eac6146faf!8m2!3d35.6911279!4d139.7066842!16s%2Fg%2F11vjxw56p6?entry=ttu&g_ep=EgoyMDI1MDYyMi4wIKXMDSoASAFQAw%3D%3D","http://google.com/maps/place/%E5%85%83%E7%A5%96%E3%81%A9%E3%81%AA%E3%81%84%E3%82%84+%E6%96%B0%E5%AE%BF%E4%B8%89%E4%B8%81%E7%9B%AE%E5%BA%97/@35.6911279,139.7066842,21z/data=!4m6!3m5!1s0x60188d000c9e4389:0xd5efa5eac6146faf!8m2!3d35.6911279!4d139.7066842!16s%2Fg%2F11vjxw56p6?entry=ttu&g_ep=EgoyMDI1MDYyMi4wIKXMDSoASAFQAw%3D%3D"],"元祖どないや新宿三丁目店"],
["ris-jp:13245349","marugo-s.com/yotsuya",["https://marugo-s.com/yotsuya/","https://marugo-s.com/yotsuya","http://marugo-s.com/yotsuya","http://marugo-s.com/yotsuya/"],"マルゴ四谷"],
["ris-jp:13245349","tabelog.com/tokyo/A1309/A130902/13245349",["https://tabelog.com/tokyo/A1309/A130902/13245349/","https://tabelog.com/tokyo/A1309/A130902/13245349","http://tabelog.com/tokyo/A1309/A130902/13245349","http://tabelog.com/tokyo/A1309/A130902/13245349/"],"マルゴ四谷"],
["ris-jp:13245349","google.com/maps/place/%E3%83%9E%E3%83%AB%E3%82%B4%E5%9B%9B%E8%B0%B7%EF%BC%88MARUGO+YOTSUYA%EF%BC%89/@35.6878861,139.7266763,17z/data=!3m2!4b1!5s0x60188c8b05c6fc41:0xa01e1a6a43ca9313!4m6!3m5!1s0x60188d6fd68898dd:0x43598da9eae7640a!8m2!3d35.6878818!4d139.7292512!16s%2Fg%2F11k69b9mlc?entry=ttu&g_ep=EgoyMDI1MDQxNC4xIKXMDSoJLDEwMjExNDUzSAFQAw%3D%3D&hl=ja",["https://www.google.com/maps/place/%E3%83%9E%E3%83%AB%E3%82%B4%E5%9B%9B%E8%B0%B7%EF%BC%88MARUGO+YOTSUYA%EF%BC%89/@35.6878861,139.7266763,17z/data=!3m2!4b1!5s0x60188c8b05c6fc41:0xa01e1a6a43ca9313!4m6!3m5!1s0x60188d6fd68898dd:0x43598da9eae7640a!8m2!3d35.6878818!4d139.7292512!16s%2Fg%2F11k69b9mlc?hl=ja&entry=ttu&g_ep=EgoyMDI1MDQxNC4xIKXMDSoJLDEwMjExNDUzSAFQAw%3D%3D","https://www.google.com/maps/place/マルゴ四谷（MARUGO+YOTSUYA）/@35.6878861,139.7266763,17z/data=!3m2!4b1!5s0x60188c8b05c6fc41:0xa01e1a6a43ca9313!4m6!3m5!1s0x60188d6fd68898dd:0x43598da9eae7640a!8m2!3d35.6878818!4d139.7292512!16s%2Fg%2F11k69b9mlc?hl=ja&entry=ttu&g_ep=EgoyMDI1MDQxNC4xIKXMDSoJLDEwMjExNDUzSAFQAw%3D%3D","https://google.com/maps/place/%E3%83%9E%E3%83%AB%E3%82%B4%E5%9B%9B%E8%B0%B7%EF%BC%88MARUGO+YOTSUYA%EF%BC%89/@35.6878861,139.7266763,17z/data=!3m2!4b1!5s0x60188c8b05c6fc41:0xa01e1a6a43ca9313!4m6!3m5!1s0x60188d6fd68898dd:0x43598da9eae7640a!8m2!3d35.6878818!4d139.7292512!16s%2Fg%2F11k69b9mlc?entry=ttu&g_ep=EgoyMDI1MDQxNC4xIKXMDSoJLDEwMjExNDUzSAFQAw%3D%3D&hl=ja","http://google.com/maps/place/%E3%83%9E%E3%83%AB%E3%82%B4%E5%9B%9B%E8%B0%B7%EF%BC%88MARUGO+YOTSUYA%EF%BC%89/@35.6878861,139.7266763,17z/data=!3m2!4b1!5s0x60188c8b05c6fc41:0xa01e1a6a43ca9313!4m6!3m5!1s0x60188d6fd68898dd:0x43598da9eae7640a!8m2!3d35.6878818!4d139.7292512!16s%2Fg%2F11k69b9mlc?entry=ttu&g_ep=EgoyMDI1MDQxNC4xIKXMDSoJLDEwMjExNDUzSAFQAw%3D%3D&hl=ja"],"マルゴ四谷"],
["ris-jp:13285110","sushi-koruri.com",["https://sushi-koruri.com/","https://sushi-koruri.com","http://sushi-koruri.com","http://sushi-koruri.com/"],"鮨こるり"],
["ris-jp:13285110","tabelog.com/tokyo/A1309/A130902/13285110",["https://tabelog.com/tokyo/A1309/A130902/13285110/","https://tabelog.com/tokyo/A1309/A130902/13285110","http://tabelog.com/tokyo/A1309/A130902/13285110","http://tabelog.com/tokyo/A1309/A130902/13285110/"],"鮨こるり"],
["ris-jp:13285110","google.com/maps/place/%E9%AE%A8%E3%81%93%E3%82%8B%E3%82%8A/@35.6875964,139.7267064,17z/data=!3m2!4b1!5s0x60188c8b05c6fc41:0xa01e1a6a43ca9313!4m15!1m8!3m7!1s0x60188d9f495b8bd3:0x214188809de3c576!2z6a6o44GT44KL44KK!8m2!3d35.6875921!4d139.7292813!10e2!16s%2Fg%2F11v0bqh790!3m5!1s0x60188d9f495b8bd3:0x214188809de3c576!8m2!3d35.6875921!4d139.7292813!16s%2Fg%2F11v0bqh790?entry=ttu&g_ep=EgoyMDI1MDUyNi4wIKXMDSoJLDEwMjExNDUzSAFQAw%3D%3D&hl=ja",["https://www.google.com/maps/place/%E9%AE%A8%E3%81%93%E3%82%8B%E3%82%8A/@35.6875964,139.7267064,17z/data=!3m2!4b1!5s0x60188c8b05c6fc41:0xa01e1a6a43ca9313!4m15!1m8!3m7!1s0x60188d9f495b8bd3:0x214188809de3c576!2z6a6o44GT44KL44KK!8m2!3d35.6875921!4d139.7292813!10e2!16s%2Fg%2F11v0bqh790!3m5!1s0x60188d9f495b8bd3:0x214188809de3c576!8m2!3d35.6875921!4d139.7292813!16s%2Fg%2F11v0bqh790?hl=ja&entry=ttu&g_ep=EgoyMDI1MDUyNi4wIKXMDSoJLDEwMjExNDUzSAFQAw%3D%3D","https://www.google.com/maps/place/鮨こるり/@35.6875964,139.7267064,17z/data=!3m2!4b1!5s0x60188c8b05c6fc41:0xa01e1a6a43ca9313!4m15!1m8!3m7!1s0x60188d9f495b8bd3:0x214188809de3c576!2z6a6o44GT44KL44KK!8m2!3d35.6875921!4d139.7292813!10e2!16s%2Fg%2F11v0bqh790!3m5!1s0x60188d9f495b8bd3:0x214188809de3c576!8m2!3d35.6875921!4d139.7292813!16s%2Fg%2F11v0bqh790?hl=ja&entry=ttu&g_ep=EgoyMDI1MDUyNi4wIKXMDSoJLDEwMjExNDUzSAFQAw%3D%3D","https://google.com/maps/place/%E9%AE%A8%E3%81%93%E3%82%8B%E3%82%8A/@35.6875964,139.7267064,17z/data=!3m2!4b1!5s0x60188c8b05c6fc41:0xa01e1a6a43ca9313!4m15!1m8!3m7!1s0x60188d9f495b8bd3:0x214188809de3c576!2z6a6o44GT44KL44KK!8m2!3d35.6875921!4d139.7292813!10e2!16s%2Fg%2F11v0bqh790!3m5!1s0x60188d9f495b8bd3:0x214188809de3c576!8m2!3d35.6875921!4d139.7292813!16s%2Fg%2F11v0bqh790?entry=ttu&g_ep=EgoyMDI1MDUyNi4wIKXMDSoJLDEwMjExNDUzSAFQAw%3D%3D&hl=ja","http://google.com/maps/place/%E9%AE%A8%E3%81%93%E3%82%8B%E3%82%8A/@35.6875964,139.7267064,17z/data=!3m2!4b1!5s0x60188c8b05c6fc41:0xa01e1a6a43ca9313!4m15!1m8!3m7!1s0x60188d9f495b8bd3:0x214188809de3c576!2z6a6o44GT44KL44KK!8m2!3d35.6875921!4d139.7292813!10e2!16s%2Fg%2F11v0bqh790!3m5!1s0x60188d9f495b8bd3:0x214188809de3c576!8m2!3d35.6875921!4d139.7292813!16s%2Fg%2F11v0bqh790?entry=ttu&g_ep=EgoyMDI1MDUyNi4wIKXMDSoJLDEwMjExNDUzSAFQAw%3D%3D&hl=ja"],"鮨こるり"],
["ris-jp:13245351","bistro-cavacava.com",["https://www.bistro-cavacava.com/","https://bistro-cavacava.com","https://bistro-cavacava.com/","http://bistro-cavacava.com","http://bistro-cavacava.com/"],"ビストロサヴァサヴァ"],
["ris-jp:13245351","tabelog.com/tokyo/A1309/A130903/13245351",["https://tabelog.com/tokyo/A1309/A130903/13245351/","https://tabelog.com/tokyo/A1309/A130903/13245351","http://tabelog.com/tokyo/A1309/A130903/13245351","http://tabelog.com/tokyo/A1309/A130903/13245351/"],"ビストロサヴァサヴァ"],
["ris-jp:13245351","google.com/maps/place/%E3%83%93%E3%82%B9%E3%83%88%E3%83%AD+%E3%82%B5%E3%83%B4%E3%82%A1%E3%83%BB%E3%82%B5%E3%83%B4%E3%82%A1/@35.6903701,139.7196531,17z/data=!3m2!4b1!5s0x60188cf20c4ebabf:0xb1f39a458cbb81be!4m6!3m5!1s0x60188d62f0d58f53:0x78fb05ead4a25b20!8m2!3d35.6903658!4d139.722228!16s%2Fg%2F11jr9nd0g_?entry=ttu&g_ep=EgoyMDI1MDYwMS4wIKXMDSoASAFQAw%3D%3D",["https://www.google.com/maps/place/%E3%83%93%E3%82%B9%E3%83%88%E3%83%AD+%E3%82%B5%E3%83%B4%E3%82%A1%E3%83%BB%E3%82%B5%E3%83%B4%E3%82%A1/@35.6903701,139.7196531,17z/data=!3m2!4b1!5s0x60188cf20c4ebabf:0xb1f39a458cbb81be!4m6!3m5!1s0x60188d62f0d58f53:0x78fb05ead4a25b20!8m2!3d35.6903658!4d139.722228!16s%2Fg%2F11jr9nd0g_?entry=ttu&g_ep=EgoyMDI1MDYwMS4wIKXMDSoASAFQAw%3D%3D","https://www.google.com/maps/place/ビストロ+サヴァ・サヴァ/@35.6903701,139.7196531,17z/data=!3m2!4b1!5s0x60188cf20c4ebabf:0xb1f39a458cbb81be!4m6!3m5!1s0x60188d62f0d58f53:0x78fb05ead4a25b20!8m2!3d35.6903658!4d139.722228!16s%2Fg%2F11jr9nd0g_?entry=ttu&g_ep=EgoyMDI1MDYwMS4wIKXMDSoASAFQAw%3D%3D","https://google.com/maps/place/%E3%83%93%E3%82%B9%E3%83%88%E3%83%AD+%E3%82%B5%E3%83%B4%E3%82%A1%E3%83%BB%E3%82%B5%E3%83%B4%E3%82%A1/@35.6903701,139.7196531,17z/data=!3m2!4b1!5s0x60188cf20c4ebabf:0xb1f39a458cbb81be!4m6!3m5!1s0x60188d62f0d58f53:0x78fb05ead4a25b20!8m2!3d35.6903658!4d139.722228!16s%2Fg%2F11jr9nd0g_?entry=ttu&g_ep=EgoyMDI1MDYwMS4wIKXMDSoASAFQAw%3D%3D","http://google.com/maps/place/%E3%83%93%E3%82%B9%E3%83%88%E3%83%AD+%E3%82%B5%E3%83%B4%E3%82%A1%E3%83%BB%E3%82%B5%E3%83%B4%E3%82%A1/@35.6903701,139.7196531,17z/data=!3m2!4b1!5s0x60188cf20c4ebabf:0xb1f39a458cbb81be!4m6!3m5!1s0x60188d62f0d58f53:0x78fb05ead4a25b20!8m2!3d35.6903658!4d139.722228!16s%2Fg%2F11jr9nd0g_?entry=ttu&g_ep=EgoyMDI1MDYwMS4wIKXMDSoASAFQAw%3D%3D"],"ビストロサヴァサヴァ"],
["ris-jp:13316863","marugo-s.com/s",["https://marugo-s.com/s/","https://marugo-s.com/s","http://marugo-s.com/s","http://marugo-s.com/s/"],"マルゴエス"],
["ris-jp:13316863","tabelog.com/tokyo/A1310/A131003/13316863",["https://tabelog.com/tokyo/A1310/A131003/13316863/","https://tabelog.com/tokyo/A1310/A131003/13316863","http://tabelog.com/tokyo/A1310/A131003/13316863","http://tabelog.com/tokyo/A1310/A131003/13316863/"],"マルゴエス"],
["ris-jp:13316863","google.com/maps/place/%E3%83%9E%E3%83%AB%E3%82%B4%E3%82%A8%E3%82%B9+%2F+MARUGO+S/@35.7036834,139.7494073,17z/data=!3m2!4b1!5s0x60188c474e5cccbb:0xb18e9c9d57bbc29c!4m6!3m5!1s0x60188d7233cfde01:0xc83b462f38dab4c2!8m2!3d35.7036834!4d139.7519822!16s%2Fg%2F11ms3ddn0z?entry=ttu&g_ep=EgoyMDI2MTAyOC4wIKXMDSoASAFQAw%3D%3D",["https://www.google.com/maps/place/%E3%83%9E%E3%83%AB%E3%82%B4%E3%82%A8%E3%82%B9+%2F+MARUGO+S/@35.7036834,139.7494073,17z/data=!3m2!4b1!5s0x60188c474e5cccbb:0xb18e9c9d57bbc29c!4m6!3m5!1s0x60188d7233cfde01:0xc83b462f38dab4c2!8m2!3d35.7036834!4d139.7519822!16s%2Fg%2F11ms3ddn0z?entry=ttu&g_ep=EgoyMDI2MTAyOC4wIKXMDSoASAFQAw%3D%3D","https://www.google.com/maps/place/マルゴエス+%2F+MARUGO+S/@35.7036834,139.7494073,17z/data=!3m2!4b1!5s0x60188c474e5cccbb:0xb18e9c9d57bbc29c!4m6!3m5!1s0x60188d7233cfde01:0xc83b462f38dab4c2!8m2!3d35.7036834!4d139.7519822!16s%2Fg%2F11ms3ddn0z?entry=ttu&g_ep=EgoyMDI2MTAyOC4wIKXMDSoASAFQAw%3D%3D","https://google.com/maps/place/%E3%83%9E%E3%83%AB%E3%82%B4%E3%82%A8%E3%82%B9+%2F+MARUGO+S/@35.7036834,139.7494073,17z/data=!3m2!4b1!5s0x60188c474e5cccbb:0xb18e9c9d57bbc29c!4m6!3m5!1s0x60188d7233cfde01:0xc83b462f38dab4c2!8m2!3d35.7036834!4d139.7519822!16s%2Fg%2F11ms3ddn0z?entry=ttu&g_ep=EgoyMDI2MTAyOC4wIKXMDSoASAFQAw%3D%3D","http://google.com/maps/place/%E3%83%9E%E3%83%AB%E3%82%B4%E3%82%A8%E3%82%B9+%2F+MARUGO+S/@35.7036834,139.7494073,17z/data=!3m2!4b1!5s0x60188c474e5cccbb:0xb18e9c9d57bbc29c!4m6!3m5!1s0x60188d7233cfde01:0xc83b462f38dab4c2!8m2!3d35.7036834!4d139.7519822!16s%2Fg%2F11ms3ddn0z?entry=ttu&g_ep=EgoyMDI2MTAyOC4wIKXMDSoASAFQAw%3D%3D"],"マルゴエス"],
["ris-jp:13096436","marugo-s.com/m",["https://marugo-s.com/m/","https://marugo-s.com/m","http://marugo-s.com/m","http://marugo-s.com/m/"],"マルゴ丸の内"],
["ris-jp:13096436","tabelog.com/tokyo/A1302/A130201/13096436",["https://tabelog.com/tokyo/A1302/A130201/13096436/","https://tabelog.com/tokyo/A1302/A130201/13096436","http://tabelog.com/tokyo/A1302/A130201/13096436","http://tabelog.com/tokyo/A1302/A130201/13096436/"],"マルゴ丸の内"],
["ris-jp:13096436","google.co.jp/maps/place/%E3%83%9E%E3%83%AB%E3%82%B4%E4%B8%B8%E3%81%AE%E5%86%85/@35.678814,139.763246,17z/data=!3m1!4b1!4m2!3m1!1s0x0:0x5d2f64a7c901d10a",["https://www.google.co.jp/maps/place/%E3%83%9E%E3%83%AB%E3%82%B4%E4%B8%B8%E3%81%AE%E5%86%85/@35.678814,139.763246,17z/data=!3m1!4b1!4m2!3m1!1s0x0:0x5d2f64a7c901d10a","https://www.google.co.jp/maps/place/マルゴ丸の内/@35.678814,139.763246,17z/data=!3m1!4b1!4m2!3m1!1s0x0:0x5d2f64a7c901d10a","https://google.co.jp/maps/place/%E3%83%9E%E3%83%AB%E3%82%B4%E4%B8%B8%E3%81%AE%E5%86%85/@35.678814,139.763246,17z/data=!3m1!4b1!4m2!3m1!1s0x0:0x5d2f64a7c901d10a","https://google.co.jp/maps/place/%E3%83%9E%E3%83%AB%E3%82%B4%E4%B8%B8%E3%81%AE%E5%86%85/@35.678814,139.763246,17z/data=!3m1!4b1!4m2!3m1!1s0x0:0x5d2f64a7c901d10a/","http://google.co.jp/maps/place/%E3%83%9E%E3%83%AB%E3%82%B4%E4%B8%B8%E3%81%AE%E5%86%85/@35.678814,139.763246,17z/data=!3m1!4b1!4m2!3m1!1s0x0:0x5d2f64a7c901d10a","http://google.co.jp/maps/place/%E3%83%9E%E3%83%AB%E3%82%B4%E4%B8%B8%E3%81%AE%E5%86%85/@35.678814,139.763246,17z/data=!3m1!4b1!4m2!3m1!1s0x0:0x5d2f64a7c901d10a/"],"マルゴ丸の内"],
["ris-jp:13228595","yakiniku05.com",["https://yakiniku05.com/","https://yakiniku05.com","http://yakiniku05.com","http://yakiniku05.com/"],"焼肉marugo"],
["ris-jp:13228595","tabelog.com/tokyo/A1301/A130102/13228595",["https://tabelog.com/tokyo/A1301/A130102/13228595/","https://tabelog.com/tokyo/A1301/A130102/13228595","http://tabelog.com/tokyo/A1301/A130102/13228595","http://tabelog.com/tokyo/A1301/A130102/13228595/"],"焼肉marugo"],
["ris-jp:13228595","google.co.jp/maps/place/%E7%84%BC%E8%82%89MARUGO/@35.6777636,139.7589031,17z/data=!3m2!4b1!5s0x343e5ff46a30eebd:0x4fa0a371bb6a6ae3!4m6!3m5!1s0x60188b21119bd1a5:0xe8f60bb4278a64de!8m2!3d35.6777593!4d139.761478!16s%2Fg%2F11fggxlmhn?entry=ttu&g_ep=EgoyMDI1MDYwNC4wIKXMDSoASAFQAw%3D%3D",["https://www.google.co.jp/maps/place/%E7%84%BC%E8%82%89MARUGO/@35.6777636,139.7589031,17z/data=!3m2!4b1!5s0x343e5ff46a30eebd:0x4fa0a371bb6a6ae3!4m6!3m5!1s0x60188b21119bd1a5:0xe8f60bb4278a64de!8m2!3d35.6777593!4d139.761478!16s%2Fg%2F11fggxlmhn?entry=ttu&g_ep=EgoyMDI1MDYwNC4wIKXMDSoASAFQAw%3D%3D","https://www.google.co.jp/maps/place/焼肉MARUGO/@35.6777636,139.7589031,17z/data=!3m2!4b1!5s0x343e5ff46a30eebd:0x4fa0a371bb6a6ae3!4m6!3m5!1s0x60188b21119bd1a5:0xe8f60bb4278a64de!8m2!3d35.6777593!4d139.761478!16s%2Fg%2F11fggxlmhn?entry=ttu&g_ep=EgoyMDI1MDYwNC4wIKXMDSoASAFQAw%3D%3D","https://google.co.jp/maps/place/%E7%84%BC%E8%82%89MARUGO/@35.6777636,139.7589031,17z/data=!3m2!4b1!5s0x343e5ff46a30eebd:0x4fa0a371bb6a6ae3!4m6!3m5!1s0x60188b21119bd1a5:0xe8f60bb4278a64de!8m2!3d35.6777593!4d139.761478!16s%2Fg%2F11fggxlmhn?entry=ttu&g_ep=EgoyMDI1MDYwNC4wIKXMDSoASAFQAw%3D%3D","http://google.co.jp/maps/place/%E7%84%BC%E8%82%89MARUGO/@35.6777636,139.7589031,17z/data=!3m2!4b1!5s0x343e5ff46a30eebd:0x4fa0a371bb6a6ae3!4m6!3m5!1s0x60188b21119bd1a5:0xe8f60bb4278a64de!8m2!3d35.6777593!4d139.761478!16s%2Fg%2F11fggxlmhn?entry=ttu&g_ep=EgoyMDI1MDYwNC4wIKXMDSoASAFQAw%3D%3D"],"焼肉marugo"],
["ris-jp:13214489","erics-marunouchi.com",["https://erics-marunouchi.com/","https://erics-marunouchi.com","http://erics-marunouchi.com","http://erics-marunouchi.com/"],"エリックスバイエリックトロション"],
["ris-jp:13214489","tabelog.com/tokyo/A1302/A130201/13214489",["https://tabelog.com/tokyo/A1302/A130201/13214489/","https://tabelog.com/tokyo/A1302/A130201/13214489","http://tabelog.com/tokyo/A1302/A130201/13214489","http://tabelog.com/tokyo/A1302/A130201/13214489/"],"エリックスバイエリックトロション"],
["ris-jp:13214489","google.co.jp/maps/place/eric%E2%80%99S+by+Eric+Trochon/@35.6822897,139.7620287,17z/data=!3m2!4b1!5s0x60188bf9b158dbad:0x50960e978fb27134!4m6!3m5!1s0x60188bf9b1ec7fd9:0x34c63b86b6090b42!8m2!3d35.6822854!4d139.7646036!16s%2Fg%2F11fztw890z?entry=ttu&g_ep=EgoyMDI1MDYxMS4wIKXMDSoASAFQAw%3D%3D",["https://www.google.co.jp/maps/place/eric%E2%80%99S+by+Eric+Trochon/@35.6822897,139.7620287,17z/data=!3m2!4b1!5s0x60188bf9b158dbad:0x50960e978fb27134!4m6!3m5!1s0x60188bf9b1ec7fd9:0x34c63b86b6090b42!8m2!3d35.6822854!4d139.7646036!16s%2Fg%2F11fztw890z?entry=ttu&g_ep=EgoyMDI1MDYxMS4wIKXMDSoASAFQAw%3D%3D","https://www.google.co.jp/maps/place/eric’S+by+Eric+Trochon/@35.6822897,139.7620287,17z/data=!3m2!4b1!5s0x60188bf9b158dbad:0x50960e978fb27134!4m6!3m5!1s0x60188bf9b1ec7fd9:0x34c63b86b6090b42!8m2!3d35.6822854!4d139.7646036!16s%2Fg%2F11fztw890z?entry=ttu&g_ep=EgoyMDI1MDYxMS4wIKXMDSoASAFQAw%3D%3D","https://google.co.jp/maps/place/eric%E2%80%99S+by+Eric+Trochon/@35.6822897,139.7620287,17z/data=!3m2!4b1!5s0x60188bf9b158dbad:0x50960e978fb27134!4m6!3m5!1s0x60188bf9b1ec7fd9:0x34c63b86b6090b42!8m2!3d35.6822854!4d139.7646036!16s%2Fg%2F11fztw890z?entry=ttu&g_ep=EgoyMDI1MDYxMS4wIKXMDSoASAFQAw%3D%3D","http://google.co.jp/maps/place/eric%E2%80%99S+by+Eric+Trochon/@35.6822897,139.7620287,17z/data=!3m2!4b1!5s0x60188bf9b158dbad:0x50960e978fb27134!4m6!3m5!1s0x60188bf9b1ec7fd9:0x34c63b86b6090b42!8m2!3d35.6822854!4d139.7646036!16s%2Fg%2F11fztw890z?entry=ttu&g_ep=EgoyMDI1MDYxMS4wIKXMDSoASAFQAw%3D%3D"],"エリックスバイエリックトロション"],
["ris-jp:13214494","mitan-marunouchi.com",["https://mitan-marunouchi.com/","https://mitan-marunouchi.com","http://mitan-marunouchi.com","http://mitan-marunouchi.com/"],"ミタン"],
["ris-jp:13214494","tabelog.com/tokyo/A1302/A130201/13214494",["https://tabelog.com/tokyo/A1302/A130201/13214494/","https://tabelog.com/tokyo/A1302/A130201/13214494","http://tabelog.com/tokyo/A1302/A130201/13214494","http://tabelog.com/tokyo/A1302/A130201/13214494/"],"ミタン"],
["ris-jp:13214494","google.co.jp/maps/place/MITAN/@35.6827014,139.7614344,16z/data=!3m2!4b1!5s0x60188bf9b158dbad:0x1342ed45d4558396!4m6!3m5!1s0x60188bf9b6177bb3:0x82a2ea59923d4a99!8m2!3d35.6827014!4d139.7640147!16s%2Fg%2F11fj4bvl8m?entry=ttu&g_ep=EgoyMDI1MDYxNi4wIKXMDSoASAFQAw%3D%3D",["https://www.google.co.jp/maps/place/MITAN/@35.6827014,139.7614344,16z/data=!3m2!4b1!5s0x60188bf9b158dbad:0x1342ed45d4558396!4m6!3m5!1s0x60188bf9b6177bb3:0x82a2ea59923d4a99!8m2!3d35.6827014!4d139.7640147!16s%2Fg%2F11fj4bvl8m?entry=ttu&g_ep=EgoyMDI1MDYxNi4wIKXMDSoASAFQAw%3D%3D","https://google.co.jp/maps/place/MITAN/@35.6827014,139.7614344,16z/data=!3m2!4b1!5s0x60188bf9b158dbad:0x1342ed45d4558396!4m6!3m5!1s0x60188bf9b6177bb3:0x82a2ea59923d4a99!8m2!3d35.6827014!4d139.7640147!16s%2Fg%2F11fj4bvl8m?entry=ttu&g_ep=EgoyMDI1MDYxNi4wIKXMDSoASAFQAw%3D%3D","http://google.co.jp/maps/place/MITAN/@35.6827014,139.7614344,16z/data=!3m2!4b1!5s0x60188bf9b158dbad:0x1342ed45d4558396!4m6!3m5!1s0x60188bf9b6177bb3:0x82a2ea59923d4a99!8m2!3d35.6827014!4d139.7640147!16s%2Fg%2F11fj4bvl8m?entry=ttu&g_ep=EgoyMDI1MDYxNi4wIKXMDSoASAFQAw%3D%3D"],"ミタン"],
["ris-jp:13324500","blu-nero.com",["https://blu-nero.com/","https://blu-nero.com","http://blu-nero.com","http://blu-nero.com/"],"bluneroブルネロ"],
["ris-jp:13324500","tabelog.com/tokyo/A1302/A130201/13324500",["https://tabelog.com/tokyo/A1302/A130201/13324500/","https://tabelog.com/tokyo/A1302/A130201/13324500","http://tabelog.com/tokyo/A1302/A130201/13324500","http://tabelog.com/tokyo/A1302/A130201/13324500/"],"bluneroブルネロ"],
["ris-jp:13324500","google.com/maps/place/BLU+NERO/@35.6808746,139.7683135,17z/data=!3m2!4b1!5s0x60188bfd00bcd115:0xd00ed6bbeff5b27c!4m6!3m5!1s0x60188b9bba72f5d5:0x3aaf4298abd2ed12!8m2!3d35.6808703!4d139.7708884!16s%2Fg%2F11zdq88b3n?entry=ttu&g_ep=EgoyMDI2MDkyMi4wIKXMDSoASAFQAw%3D%3D&hl=ja",["https://www.google.com/maps/place/BLU+NERO/@35.6808746,139.7683135,17z/data=!3m2!4b1!5s0x60188bfd00bcd115:0xd00ed6bbeff5b27c!4m6!3m5!1s0x60188b9bba72f5d5:0x3aaf4298abd2ed12!8m2!3d35.6808703!4d139.7708884!16s%2Fg%2F11zdq88b3n?hl=ja&entry=ttu&g_ep=EgoyMDI2MDkyMi4wIKXMDSoASAFQAw%3D%3D","https://google.com/maps/place/BLU+NERO/@35.6808746,139.7683135,17z/data=!3m2!4b1!5s0x60188bfd00bcd115:0xd00ed6bbeff5b27c!4m6!3m5!1s0x60188b9bba72f5d5:0x3aaf4298abd2ed12!8m2!3d35.6808703!4d139.7708884!16s%2Fg%2F11zdq88b3n?entry=ttu&g_ep=EgoyMDI2MDkyMi4wIKXMDSoASAFQAw%3D%3D&hl=ja","http://google.com/maps/place/BLU+NERO/@35.6808746,139.7683135,17z/data=!3m2!4b1!5s0x60188bfd00bcd115:0xd00ed6bbeff5b27c!4m6!3m5!1s0x60188b9bba72f5d5:0x3aaf4298abd2ed12!8m2!3d35.6808703!4d139.7708884!16s%2Fg%2F11zdq88b3n?entry=ttu&g_ep=EgoyMDI2MDkyMi4wIKXMDSoASAFQAw%3D%3D&hl=ja"],"bluneroブルネロ"],
["ris-jp:13228615","marugo-s.com/shinbashi",["https://marugo-s.com/shinbashi/","https://marugo-s.com/shinbashi","http://marugo-s.com/shinbashi","http://marugo-s.com/shinbashi/"],"マルゴ新橋"],
["ris-jp:13228615","tabelog.com/tokyo/A1301/A130103/13228615",["https://tabelog.com/tokyo/A1301/A130103/13228615/","https://tabelog.com/tokyo/A1301/A130103/13228615","http://tabelog.com/tokyo/A1301/A130103/13228615","http://tabelog.com/tokyo/A1301/A130103/13228615/"],"マルゴ新橋"],
["ris-jp:13228615","google.co.jp/maps/place/%E3%83%9E%E3%83%AB%E3%82%B4/@35.665814,139.7564337,17z/data=!3m2!4b1!5s0x60188bea35817e09:0x7dd4f21926d8aa32!4m6!3m5!1s0x60188bc66f06aaa7:0x18b7dc63b457cebc!8m2!3d35.665814!4d139.7564337!16s%2Fg%2F11h271hn8l?entry=ttu&g_ep=EgoyMDI1MDYxNy4wIKXMDSoASAFQAw%3D%3D",["https://www.google.co.jp/maps/place/%E3%83%9E%E3%83%AB%E3%82%B4/@35.665814,139.7564337,17z/data=!3m2!4b1!5s0x60188bea35817e09:0x7dd4f21926d8aa32!4m6!3m5!1s0x60188bc66f06aaa7:0x18b7dc63b457cebc!8m2!3d35.665814!4d139.7564337!16s%2Fg%2F11h271hn8l?entry=ttu&g_ep=EgoyMDI1MDYxNy4wIKXMDSoASAFQAw%3D%3D","https://www.google.co.jp/maps/place/マルゴ/@35.665814,139.7564337,17z/data=!3m2!4b1!5s0x60188bea35817e09:0x7dd4f21926d8aa32!4m6!3m5!1s0x60188bc66f06aaa7:0x18b7dc63b457cebc!8m2!3d35.665814!4d139.7564337!16s%2Fg%2F11h271hn8l?entry=ttu&g_ep=EgoyMDI1MDYxNy4wIKXMDSoASAFQAw%3D%3D","https://google.co.jp/maps/place/%E3%83%9E%E3%83%AB%E3%82%B4/@35.665814,139.7564337,17z/data=!3m2!4b1!5s0x60188bea35817e09:0x7dd4f21926d8aa32!4m6!3m5!1s0x60188bc66f06aaa7:0x18b7dc63b457cebc!8m2!3d35.665814!4d139.7564337!16s%2Fg%2F11h271hn8l?entry=ttu&g_ep=EgoyMDI1MDYxNy4wIKXMDSoASAFQAw%3D%3D","http://google.co.jp/maps/place/%E3%83%9E%E3%83%AB%E3%82%B4/@35.665814,139.7564337,17z/data=!3m2!4b1!5s0x60188bea35817e09:0x7dd4f21926d8aa32!4m6!3m5!1s0x60188bc66f06aaa7:0x18b7dc63b457cebc!8m2!3d35.665814!4d139.7564337!16s%2Fg%2F11h271hn8l?entry=ttu&g_ep=EgoyMDI1MDYxNy4wIKXMDSoASAFQAw%3D%3D"],"マルゴ新橋"],
["ris-jp:23091696","marugo-d.com",["https://marugo-d.com/","https://marugo-d.com","http://marugo-d.com","http://marugo-d.com/"],"マルゴd"],
["ris-jp:23091696","tabelog.com/aichi/A2305/A230503/23091696",["https://tabelog.com/aichi/A2305/A230503/23091696/","https://tabelog.com/aichi/A2305/A230503/23091696","http://tabelog.com/aichi/A2305/A230503/23091696","http://tabelog.com/aichi/A2305/A230503/23091696/"],"マルゴd"],
["ris-jp:23091696","google.com/maps/place/MARUGO-D/@34.9921637,137.0096263,17z/data=!3m1!5s0x60049cf109f7dde9:0x4296c1bd85bc787f!4m15!1m8!3m7!1s0x60049d5ac9cf498d:0x57a957f3bb74b1b8!2sMARUGO-D!8m2!3d34.9921637!4d137.0122012!10e2!16s%2Fg%2F11m5cnsycp!3m5!1s0x60049d5ac9cf498d:0x57a957f3bb74b1b8!8m2!3d34.9921637!4d137.0122012!16s%2Fg%2F11m5cnsycp?entry=ttu&g_ep=EgoyMDI1MDYyMi4wIKXMDSoASAFQAw%3D%3D",["https://www.google.com/maps/place/MARUGO-D/@34.9921637,137.0096263,17z/data=!3m1!5s0x60049cf109f7dde9:0x4296c1bd85bc787f!4m15!1m8!3m7!1s0x60049d5ac9cf498d:0x57a957f3bb74b1b8!2sMARUGO-D!8m2!3d34.9921637!4d137.0122012!10e2!16s%2Fg%2F11m5cnsycp!3m5!1s0x60049d5ac9cf498d:0x57a957f3bb74b1b8!8m2!3d34.9921637!4d137.0122012!16s%2Fg%2F11m5cnsycp?entry=ttu&g_ep=EgoyMDI1MDYyMi4wIKXMDSoASAFQAw%3D%3D","https://google.com/maps/place/MARUGO-D/@34.9921637,137.0096263,17z/data=!3m1!5s0x60049cf109f7dde9:0x4296c1bd85bc787f!4m15!1m8!3m7!1s0x60049d5ac9cf498d:0x57a957f3bb74b1b8!2sMARUGO-D!8m2!3d34.9921637!4d137.0122012!10e2!16s%2Fg%2F11m5cnsycp!3m5!1s0x60049d5ac9cf498d:0x57a957f3bb74b1b8!8m2!3d34.9921637!4d137.0122012!16s%2Fg%2F11m5cnsycp?entry=ttu&g_ep=EgoyMDI1MDYyMi4wIKXMDSoASAFQAw%3D%3D","http://google.com/maps/place/MARUGO-D/@34.9921637,137.0096263,17z/data=!3m1!5s0x60049cf109f7dde9:0x4296c1bd85bc787f!4m15!1m8!3m7!1s0x60049d5ac9cf498d:0x57a957f3bb74b1b8!2sMARUGO-D!8m2!3d34.9921637!4d137.0122012!10e2!16s%2Fg%2F11m5cnsycp!3m5!1s0x60049d5ac9cf498d:0x57a957f3bb74b1b8!8m2!3d34.9921637!4d137.0122012!16s%2Fg%2F11m5cnsycp?entry=ttu&g_ep=EgoyMDI1MDYyMi4wIKXMDSoASAFQAw%3D%3D"],"マルゴd"]
]'::jsonb);
-- END generated seed

create function ris_share_gate.store_key(u text) returns text
language sql stable strict security invoker set search_path='' as $$
  select a.branch_id from ris_share_gate.store_spelling s
    join ris_share_gate.store_alias a using(canonical_digest) where s.saved_url=u;
$$;

-- Owner Edge preflight: read the stored URL plus only the identity fields from a
-- completed service-written capture for THAT report's owner/run. No report prose,
-- input targets, source claims, or client-supplied IDs qualify as evidence.
create function public.restaurant_insight_question_source(p_user_id uuid,p_report_id uuid)
returns jsonb language sql stable security definer set search_path='' as $$
  select jsonb_build_object('saved',r.store_url,'pages',coalesce((
    select jsonb_agg(jsonb_build_object('url',p->>'url','homepage',p->>'officialHomepage',
      'name',substring(p->>'text' from '(?n)^店名：([^\n]{1,180})$'),
      'address',substring(p->>'text' from '(?n)^住所：([^\n]{1,240})$')) order by ord)
    from public.restaurant_insight_runs run join public.restaurant_insight_jobs j on j.run_id=run.id
    cross join lateral jsonb_array_elements(case when jsonb_typeof(j.output->'directPages')='array'
      then j.output->'directPages' else '[]'::jsonb end) with ordinality as pages(p,ord)
    where run.id=r.run_id and run.user_id=r.user_id and run.status='done' and j.job_key='gourmet' and j.status='done'
      and p->>'kind'='tabelog-store' and p->>'status'='retrieved'), '[]'::jsonb))
  from public.restaurant_insight_reports r where r.id=p_report_id and r.user_id=p_user_id and r.deleted_at is null;
$$;

-- Conservative review for near/overlapping labels. Never allocate a branch from
-- a name or from a host alone. One omission, substitution or adjacent swap
-- shares a one-character-deletion variant; contains catches brand/branch suffixes.
create function ris_share_gate.near(a text,b text) returns boolean
language sql immutable strict set search_path='' as $$
  select a=b or (least(length(a),length(b))>=3 and (strpos(a,b)>0 or strpos(b,a)>0)) or
    (abs(length(a)-length(b))<=1 and exists (
    select left(a,i)||substr(a,i+2) from generate_series(0,length(a)) i
    intersect select left(b,j)||substr(b,j+2) from generate_series(0,length(b)) j));
$$;

-- Private transactional resolution. Service Edge provides a WHATWG parse of the
-- exact snapshot checked below, not an owner-supplied branch ID or store count.
create function ris_share_gate.resolve_observation(saved text, proof jsonb) returns boolean
language plpgsql volatile security invoker set search_path='' as $$
declare k text:=proof->>'key'; listing text:=proof->>'listing'; tid text:=proof->>'id';
  label_key text:=proof->>'name'; addr text:=proof->>'address'; site text:=proof->>'site';
  branch text; matches text[]; groups jsonb;
begin
  perform pg_advisory_xact_lock(7329164,3);
  if ris_share_gate.store_key(saved) is not null then return true; end if;
  if k is null or octet_length(k)>8000 then return false; end if;
  select branch_id into branch from ris_share_gate.store_alias where canonical_digest=extensions.digest(k,'sha256') and canonical_url=k;
  if branch is not null then
    perform ris_share_gate.install_aliases(jsonb_build_array(jsonb_build_array(null,k,jsonb_build_array(saved))));
    return true;
  end if;
  if listing is null or tid is null or tid !~ '^[0-9]{8}$' or listing !~ ('^tabelog\.com/[a-z][a-z0-9-]*/A[0-9]{4}/A[0-9]{6}/'||tid||'$') or
     (k<>listing and k is distinct from proof->>'official') or label_key is null or addr is null then return false; end if;
  select array_agg(distinct branch_id) into matches from ris_share_gate.store_alias
    where canonical_url ~ ('^tabelog\.com/[a-z][a-z0-9-]*/A[0-9]{4}/A[0-9]{6}/'||tid||'$');
  if cardinality(matches)>1 then return false; end if;
  branch:=coalesce(matches[1],'ris-jp:'||tid);
  if exists(select from ris_share_gate.branch_signal where branch_id<>branch and
    ((matches is null and ris_share_gate.near(label,label_key)) or address=addr)) then return false; end if;
  if exists(select from ris_share_gate.branch_signal where branch_id=branch and
    ((address is not null and (address<>addr or label<>label_key)) or
     (address is null and not ris_share_gate.near(label,label_key)))) then return false; end if;
  if site is not null and exists(select from ris_share_gate.store_alias a
    cross join lateral (select split_part(split_part(split_part(a.canonical_url,'/',1),'?',1),'#',1) host) h
    where a.branch_id<>branch and (ris_share_gate.near(h.host,site) or right(h.host,length(site)+1)='.'||site or right(site,length(h.host)+1)='.'||h.host)) then return false; end if;
  groups:=jsonb_build_array(jsonb_build_array(branch,listing,'[]'::jsonb),jsonb_build_array(branch,k,jsonb_build_array(saved)));
  if proof->>'official' is not null then groups:=groups||jsonb_build_array(jsonb_build_array(branch,proof->>'official','[]'::jsonb)); end if;
  perform ris_share_gate.install_aliases(groups);
  insert into ris_share_gate.branch_signal as prior values(branch,label_key,addr) on conflict(branch_id) do update
    set address=excluded.address where prior.address is null and prior.label=excluded.label;
  return true;
end;$$;

create function public.restaurant_insight_issue_question_share(p_user_id uuid,p_report_id uuid,p_snapshot jsonb,p_proof jsonb)
returns jsonb language plpgsql volatile security definer set search_path='' set lock_timeout='2s' as $$
declare r public.restaurant_insight_reports%rowtype; s public.restaurant_insight_report_shares%rowtype;
begin
  if current_setting('transaction_isolation')<>'read committed' then raise exception 'fresh transaction required'; end if;
  perform pg_advisory_xact_lock(hashtextextended('restaurant_insight_report:'||p_report_id::text,0));
  select * into r from public.restaurant_insight_reports where id=p_report_id and user_id=p_user_id and deleted_at is null for share;
  if not found then return null; end if;
  select * into s from public.restaurant_insight_report_shares where report_id=r.id;
  if not found then
    perform from public.restaurant_insight_runs where id=r.run_id for share;
    perform from public.restaurant_insight_jobs where run_id=r.run_id and job_key='gourmet' for share;
    if p_snapshot is distinct from public.restaurant_insight_question_source(p_user_id,r.id) then
      raise exception 'Saved report changed; reload before issuing';
    end if;
    if not ris_share_gate.resolve_observation(r.store_url,p_proof) then
      insert into ris_share_gate.identity_review(report_id) values(r.id) on conflict do nothing;
      return '{"reviewRequired":true}'::jsonb;
    end if;
    insert into public.restaurant_insight_report_shares(report_id,token,question_enabled)
      values(r.id,encode(extensions.gen_random_bytes(32),'hex'),true) returning * into s;
  end if;
  return jsonb_build_object('token',s.token,'questionEnabled',s.question_enabled);
end;$$;
revoke all on function public.restaurant_insight_question_source(uuid,uuid),
  public.restaurant_insight_issue_question_share(uuid,uuid,jsonb,jsonb) from public,anon,authenticated,service_role;
grant execute on function public.restaurant_insight_question_source(uuid,uuid),
  public.restaurant_insight_issue_question_share(uuid,uuid,jsonb,jsonb) to service_role;

-- The two FKs guarantee that every enabled share references its current
-- saved report URL and exactly one approved spelling. CASCADE follows URL
-- edits (including fixed-snapshot writers, using PG's RI cross-check), not
-- a best-effort AFTER trigger that may not see a concurrently issued share.
alter table public.restaurant_insight_reports add constraint ris_share_gate_report_url unique(id,store_url);
alter table public.restaurant_insight_report_shares
  add constraint ris_share_gate_report_url_fk foreign key(report_id,question_store_url)
    references public.restaurant_insight_reports(id,store_url) on update cascade on delete cascade,
  add constraint ris_share_gate_spelling_fk foreign key(question_store_url)
    references ris_share_gate.store_spelling(saved_url);

create function ris_share_gate.bind_question_branch() returns trigger
language plpgsql security definer set search_path='' set lock_timeout='2s' as $$
declare saved text; trashed boolean;
begin
  if new.question_enabled then
    select r.store_url,r.deleted_at is not null into saved,trashed
      from public.restaurant_insight_reports r where r.id=new.report_id for share;
    if trashed or ris_share_gate.store_key(saved) is null then
      if tg_op='UPDATE' and old.question_enabled and saved is not null and
         old.question_store_url is distinct from saved and new.question_store_url=saved then
        -- A source URL edit cascaded to an active share: retain the token and
        -- readable report, but withdraw questions. Never auto-upgrade later.
        new.question_enabled:=false;
      else
        raise exception using errcode='23514',message='質問付きリンクには店舗の確認が必要です。';
      end if;
    end if;
  end if;
  if new.question_enabled then delete from ris_share_gate.identity_review where report_id=new.report_id; end if;
  -- Ignore caller-supplied bindings, including on direct trusted writes.
  new.question_store_url:=case when new.question_enabled then saved end;
  return new;
end;$$;
create trigger ris_share_gate_bind before insert or update on public.restaurant_insight_report_shares
  for each row execute function ris_share_gate.bind_question_branch();

-- Fence changes to the active store set with the same key as reservations.
-- Existing non-opt-in issuance/removal takes no budget lock. For report edits
-- the parent report row is already locked; trash's existing trigger deletes
-- the share (whose own trigger fences the removal).
create function ris_share_gate.population_changed() returns trigger language plpgsql
security definer set search_path='' set lock_timeout='2s' as $$
begin
  perform pg_advisory_xact_lock(7329164,2); return null;
end;$$;
create trigger ris_share_gate_add after insert on public.restaurant_insight_report_shares for each row when(new.question_enabled) execute function ris_share_gate.population_changed();
create trigger ris_share_gate_remove after delete on public.restaurant_insight_report_shares for each row when(old.question_enabled) execute function ris_share_gate.population_changed();
create trigger ris_share_gate_update after update on public.restaurant_insight_report_shares for each row when(old.question_enabled or new.question_enabled) execute function ris_share_gate.population_changed();

create function public.restaurant_insight_reserve_shared_question(p_token text,p_grant text,p_request_id uuid)
returns jsonb language plpgsql volatile security definer set search_path='' set lock_timeout='2s' as $$
declare rid uuid; uid uuid; key bytea; version_key bytea; today_jst date; global_used bigint; link_used bigint; store_count bigint; daily_per_link constant integer := 10;
begin
  -- A fixed transaction snapshot cannot observe a preceding winner after waiting.
  if current_setting('transaction_isolation') not in ('read committed','read uncommitted') then return '{"status":"unavailable"}'; end if;
  if p_request_id is null or p_token is null or octet_length(p_token)<>64 or p_grant is null or octet_length(p_grant)<>64 then return '{"status":"denied"}'; end if;
  rid := ris_share_gate.lock_link(p_token,true);
  if rid is null then return '{"status":"denied"}'; end if;
  key := extensions.digest(p_token,'sha256');
  perform pg_advisory_xact_lock(7329164,2);
  select v.version into version_key from ris_share_gate.verifier() v;
  if not found then return '{"status":"unavailable"}'; end if;
  if not exists(select from ris_share_gate.open_grants where report_id=rid and link_digest=key and
    grant_digest=extensions.digest(p_grant,'sha256') and verifier_version=version_key and expires_at>clock_timestamp()) then return '{"status":"denied"}'; end if;
  today_jst := (clock_timestamp() at time zone 'Asia/Tokyo')::date;
  if exists(select from ris_share_gate.reservations where request_id=p_request_id and jst_day>=today_jst-6) then return '{"status":"duplicate"}'; end if;
  select count(*),count(*) filter(where link_digest=key) into global_used,link_used from ris_share_gate.reservations where jst_day=today_jst;
  if link_used>=daily_per_link then return '{"status":"limited"}'; end if;
  select count(distinct a.branch_id) into store_count
    from public.restaurant_insight_report_shares s join public.restaurant_insight_reports r on r.id=s.report_id
    join ris_share_gate.store_spelling sp on sp.saved_url=s.question_store_url
    join ris_share_gate.store_alias a using (canonical_digest)
    where s.question_enabled and r.deleted_at is null;
  if global_used>=daily_per_link*store_count then return '{"status":"limited"}'; end if;
  delete from ris_share_gate.reservations where request_id=p_request_id and jst_day<today_jst-6;
  insert into ris_share_gate.reservations values(p_request_id,today_jst,key);
  select user_id into strict uid from public.restaurant_insight_reports where id=rid;
  return jsonb_build_object('status','ok','userId',uid,'reportId',rid);
exception when others then return '{"status":"unavailable"}';
end;$$;

-- Already-required pg_cron; also reaps inactive links' state while there is no traffic.
-- Seven JST calendar days of idempotency; no question, password, grant, token,
-- report body, usage subject or answer in the request ledger.
create function ris_share_gate.prune() returns void language plpgsql volatile security invoker set search_path='' as $$
begin
  delete from ris_share_gate.open_grants where expires_at<=clock_timestamp();
  delete from ris_share_gate.open_attempts where bucket < date_bin(interval '10 minutes',clock_timestamp(),timestamptz '2000-01-01 00:00+00');
  delete from ris_share_gate.reservations where jst_day < (clock_timestamp() at time zone 'Asia/Tokyo')::date-6;
end;$$;
revoke all on all functions in schema ris_share_gate from public, anon, authenticated, service_role;
revoke all on function public.restaurant_insight_open_share(text,text),public.restaurant_insight_read_open_share(text,text),
  public.restaurant_insight_reserve_shared_question(text,text,uuid) from public, anon, authenticated, service_role;
grant execute on function public.restaurant_insight_open_share(text,text),public.restaurant_insight_read_open_share(text,text),
  public.restaurant_insight_reserve_shared_question(text,text,uuid) to service_role;
select cron.schedule('ris-share-gate-prune','*/10 * * * *','select ris_share_gate.prune();');
