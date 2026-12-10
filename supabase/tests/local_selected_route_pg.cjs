// Local PGlite only. The net shim captures dispatch JSON; it cannot send HTTP.
// Full matrix: set RIS_EDGE_OVERLAY to the frozen edge-overlay folder, NODE_PATH to its deps/node_modules,
// and RIS_EDGE_DEPS to a scratch directory containing the two exact Edge dependencies. Populate offline there:
// deno run --no-config --no-lock --cached-only --node-modules-dir=auto 'data:text/javascript,import "npm:cheerio@1.1.2/slim";import "npm:@supabase/supabase-js@2.116.0";'
const assert = require('node:assert/strict');
const {randomUUID} = require('node:crypto');
const {readFileSync,readdirSync} = require('node:fs');
const path = require('node:path');
const {PGlite} = require('@electric-sql/pglite');
const {pgcrypto} = require('@electric-sql/pglite/contrib/pgcrypto');
const contract='merge_selected_hermes_v1', migration='20261210020000_restaurant_insight_selected_route_v1.sql';
(async()=>{
  const db=new PGlite({extensions:{pgcrypto}});
  const one=async(sql,params=[]) => (await db.query(sql,params)).rows[0];
  const rpc=async(name,...args)=>(await one(`select public.restaurant_insight_${name}(${args.map((_,i)=>'$'+(i+1)).join(',')}) v`,args)).v;
  try {
    await db.exec(`create role anon; create role authenticated; create role service_role bypassrls;
      create schema auth; create table auth.users(id uuid primary key,email text,email_confirmed_at timestamptz,deleted_at timestamptz,is_anonymous boolean,banned_until timestamptz);
      create function auth.uid() returns uuid language sql stable as $$select null::uuid$$;
      create schema extensions; create extension pgcrypto with schema extensions;
      create schema cron; create function cron.schedule(text,text,text) returns bigint language sql as $$select 1::bigint$$;
      create schema net; create table net.http_request_queue(id bigint); create table net._http_response(id bigint);
      create table net.fixture_dispatch(seq bigserial, body jsonb);
      create function net.http_post(url text,body jsonb,headers jsonb,timeout_milliseconds integer) returns bigint language sql as $$insert into net.fixture_dispatch(body) values($2) returning seq$$;
      create schema vault; create view vault.decrypted_secrets as select null::uuid id,null::timestamptz updated_at,null::text name,null::text decrypted_secret where false;`);
    const dir=path.join(__dirname,'../migrations');
    const apply=async name=>{let sql=readFileSync(path.join(dir,name),'utf8'); if(name.startsWith('20261031070000')) sql=sql.replace('create extension if not exists pg_net;','').replace('create extension if not exists pg_cron;','');await db.exec(sql);};
    const files=readdirSync(dir).filter(n=>n.endsWith('.sql')).sort();
    const first='20261210010000_restaurant_insight_selected_hermes_merge.sql';
    for(const f of files.filter(f=>f<first)) await apply(f);
    await assert.rejects(apply(migration),/Selected Hermes source migration is required/);
    const owner=randomUUID(),a=randomUUID(),b=randomUUID(),h=randomUUID();
    await db.query('insert into auth.users(id) values($1)',[owner]);
    for(const id of [a,b]) await db.query(`insert into public.restaurant_insight_reports (id,user_id,store_name,store_url,selected_sites,agents,critique,report) values ($1,$2,'fixture','https://marugo-s.com/yotsuya/','[{}]','[]','','fixture')`,[id,owner]);
    await db.query(`insert into public.restaurant_insight_hermes_reports(id,owner_id,store_slug,store_name,report_date,revision,content_sha256,report_html) values($1,$2,'marugo-yotsuya','マルゴ四谷 / MARUGO YOTSUYA','2020-01-01',1,repeat('a',64),'<p>週次テスト本文</p>')`,[h,owner]);
    const normal={mode:'merge',storeName:'fixture',storeUrl:'https://marugo-s.com/yotsuya/',selectedSites:[{id:'official'}],reportIds:[a,b]}, typed={...normal,mergeContract:contract,hermesReportIds:[h]};
    await assert.rejects(rpc('queue_selected_hermes_v1',owner,typed),{code:'42883'});
    assert.equal((await one('select count(*)::int n from public.restaurant_insight_runs')).n,0);
    const matrix=process.env.RIS_EDGE_OVERLAY && await require('./selected_route_mixed_edge.cjs')({db,one,owner,a,b,h,normal,root:process.env.RIS_EDGE_OVERLAY});
    if(matrix) await matrix.before('old');
    await apply(first);
    if(matrix) await matrix.before('source-only');
    await apply(migration);
    if(matrix) await matrix.after();
    await db.exec('set role service_role');
    await assert.rejects(rpc('queue_merge_run',owner,typed),{code:'22023'},'legacy queue must not accept a selected payload');
    for(const bad of [{...typed,mergeContract:'v0'},{...typed,hermesReportIds:[]},{...typed,internalSource:{}},{...typed,extra:true},{...typed,hermesReportIds:[null]},{...typed,hermesReportIds:[a]}]) await assert.rejects(rpc('queue_selected_hermes_v1',owner,bad));
    const run=await rpc('queue_selected_hermes_v1',owner,typed);
    const job=(await one('select * from public.restaurant_insight_jobs where run_id=$1',[run]));
    assert.equal(job.job_key,contract);
    const dispatch=async()=>{assert.equal(await rpc('dispatch_jobs'),1);await db.exec('reset role'); const {body}=await one('select body from net.fixture_dispatch order by seq desc limit 1');await db.exec('set role service_role');return body;};
    const d=await dispatch();assert.deepEqual(Object.keys(d).sort(),['contract','dispatchToken','jobId']);assert.equal(d.contract,contract);assert.equal(d.jobId,job.id);
    const claim=(d)=>rpc('claim_selected_hermes_v1',d.jobId,d.dispatchToken);
    const oldClaim=(d)=>rpc('claim_job',d.jobId,d.dispatchToken);
    assert.equal(await oldClaim(d),null);
    assert.deepEqual(await one('select status,attempts,lease_token from public.restaurant_insight_jobs where id=$1',[job.id]),{status:'pending',attempts:0,lease_token:null});
    const c=await claim(d);assert.deepEqual(c.run.input,typed);assert.equal(c.job.job_key,contract);
    const finish=(lease,out,err=null,retry=true)=>rpc('finish_job',job.id,lease,out,err,retry);
    const source=(lease)=>rpc('selected_hermes_source',job.id,lease,h);
    assert.equal((await source(c.job.lease_token)).id,h);
    await db.exec('reset role;begin');
    const ancestor=randomUUID();
    await db.query(`insert into public.restaurant_insight_reports(id,user_id,store_name,store_url,selected_sites,agents,critique,report,source,source_report_ids) values($1,$2,'fixture','https://marugo-s.com/yotsuya/','[{}]','[]','','fixture','merged',$3)`,[ancestor,owner,[b,h]]);
    await db.query("update public.restaurant_insight_reports set source='merged',source_report_ids=$2 where id=$1",[a,[b,ancestor]]);
    await db.exec('set role service_role');
    assert.equal(await source(c.job.lease_token),null,'changed multi-level ancestry must block the leased source on the current route');
    await db.exec('rollback;set role service_role');
    assert.equal(await source(randomUUID()),null);assert.equal(await oldClaim(d),null);
    assert.equal((await finish(c.job.lease_token,null,'fixture pause',false)).status,'failed');
    assert.equal((await rpc('retry_run',run,owner)).reset_jobs,1);
    const d2=await dispatch();assert.equal(await oldClaim(d2),null);const c2=await claim(d2);
    assert.equal(c2.job.job_key,contract);assert.deepEqual(c2.run.input,typed);
    await rpc('checkpoint_job',job.id,c2.job.lease_token,{backgroundSynthesisPending:true});
    assert.equal(await rpc('defer_synthesis',job.id,c2.job.lease_token),true);
    await db.exec('reset role');await db.query('update public.restaurant_insight_jobs set next_attempt_at=now(),max_attempts=attempts where id=$1',[job.id]);await db.exec('set role service_role');
    const d3=await dispatch();assert.equal(await oldClaim(d3),null);const c3=await claim(d3);assert.equal(c3.job.attempts,c2.job.attempts);
    const row={store_name:normal.storeName,store_url:normal.storeUrl,selected_sites:normal.selectedSites,agents:[],critique:'fixture',report_sources:[],source:'merged',source_report_ids:[a,b,h],report:JSON.stringify({merge:{reportIds:[a,b],hermesReportIds:[h],sourceReportIds:[a,b,h]}})};
    const lease=c3.job.lease_token;
    assert.equal((await finish(c.job.lease_token,{report_row:row})).accepted,false);
    for(const bad of [{...row,source_report_ids:[a,b]},{...row,report:'{}'}]) await assert.rejects(finish(lease,{report_row:bad}));
    assert.equal((await one('select count(*)::int n from public.restaurant_insight_reports where run_id=$1',[run])).n,0);
    const receipt=await finish(lease,{report_row:row});assert.equal(receipt.status,'done');assert.equal(await source(lease),null);
    assert.deepEqual((await one('select source_report_ids from public.restaurant_insight_reports where id=$1',[receipt.report_id])).source_report_ids,[a,b,h]);
    const regular=await rpc('queue_merge_run',owner,normal);const ordinary=await dispatch();assert.deepEqual(Object.keys(ordinary).sort(),['dispatchToken','jobId']);
    assert.equal(await claim(ordinary),null);const prior=await oldClaim(ordinary);assert.equal(prior.run.id,regular);assert.equal(prior.job.job_key,'merge_reports');assert.deepEqual(prior.run.input,normal);
    for(const role of ['anon','authenticated']) {await db.exec('reset role;set role '+role);await assert.rejects(claim(d),{code:'42501'});await assert.rejects(rpc('queue_selected_hermes_v1',owner,typed),{code:'42501'});}
    console.log('PASS: old DB missing selected RPC; selected/legacy queue and claim separation; old claim consumes no attempts/lease; retry and max-attempt poll; incomplete provenance cannot save; exact readback; unchanged normal dispatch/claim; role denials');
  } finally {await db.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
