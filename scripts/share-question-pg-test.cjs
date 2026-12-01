/* Isolated integration test: PG_BIN=<private PostgreSQL bin> NODE_PATH=<pg 8 modules>
 * TMPDIR=<private scratch> node scripts/share-question-pg-test.cjs
 * Accepts no database URL. Real local PostgreSQL, pgcrypto, historical app SQL;
 * synthetic Auth/Vault, no-op cron, empty pg_net queues. No paid I/O.
 * Set RIS_FIRST_CHOICE_BROWSER=1 and PLAYWRIGHT_MODULE to drive the first opt-in
 * through the real owner dialog; Auth and HTTP transports are offline fixtures.
 */
'use strict';
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const net = require('node:net'), crypto = require('node:crypto'), cp = require('node:child_process');
// pg and its defaults can inspect libpq-style environment settings at require time.
// Keep the explicitly selected binary directory, then remove all connection overrides.
const bin=path.resolve(process.env.PG_BIN);
for(const name of Object.keys(process.env)) if(/^PG/.test(name)) delete process.env[name];
const {Client} = require('pg');
const {canonical,compile,catalogManifest}=require('./share-store-identity.cjs');
const migrations = path.resolve(__dirname,'../supabase/migrations');
const candidate = '20261201030000_restaurant_insight_share_questions.sql';
const migrationEnd = '20261201021000_restaurant_insight_costs_tab.sql';
let checks = 0;
function check(ok,label){if(!ok) throw new Error(label); ++checks;}
const clientOptions = {host:'/unused',port:5432,user:'postgres',database:'postgres',ssl:false,
  connectionTimeoutMillis:2500,stream:()=> new class extends net.Socket{connect(){return super.connect('./.s.PGSQL.5432');}}};
const scratch = fs.mkdtempSync(path.join(os.tmpdir(),'ris-share-'));
process.env.HOME=scratch;
const data = path.join(scratch,'data'), safe = {HOME:scratch,TMPDIR:scratch,LC_ALL:'C',PATH:'/usr/bin:/bin'};
const pg = (name,args)=>cp.execFileSync(path.join(bin,name),args,{cwd:scratch,env:safe,timeout:30000,stdio:'pipe'});
const owner = crypto.randomUUID(), stranger = crypto.randomUUID();
const legacy = 'public.restaurant_insight_manage_report_share';
const read = 'public.restaurant_insight_read_report_share';
const create = 'public.restaurant_insight_create_question_share';
async function session(role,fn,uid){const c = new Client(clientOptions); await c.connect();
  try{if(role) await c.query(`set role ${role}`);
    if(uid) await c.query("select set_config('request.jwt.claim.sub',$1,false)",[uid]);
    return await fn(c);
  }finally{await c.end();}}
async function scalar(c,sql,args){return Object.values((await c.query(sql,args)).rows[0])[0];}
async function report(c,source='insight_studio'){return scalar(c,`insert into public.restaurant_insight_reports(user_id,store_name,store_url,selected_sites,agents,critique,report,source)
  values ($1,'Fixture','https://example.invalid','["fixture"]','[]','private','test report',$2) returning id`,[owner,source]);}
const boot = `create role anon; create role authenticated; create role service_role bypassrls;
  create schema auth; create table auth.users(id uuid primary key,email text,email_confirmed_at timestamptz,deleted_at timestamptz,is_anonymous boolean,banned_until timestamptz);
  create function auth.uid() returns uuid language sql stable as $$select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;
  grant usage on schema auth to authenticated,service_role;
  ${process.env.RIS_FIXTURE_TABLE_ACL==='explicit'?'':'alter default privileges in schema public grant all on tables to anon,authenticated,service_role;'}
  alter default privileges in schema public grant execute on functions to anon,authenticated,service_role;
  create schema extensions; create extension pgcrypto with schema extensions;
  create schema net; create table net.http_request_queue(id int); create table net._http_response(id int);
  create schema cron; create table cron.fixture_jobs(id bigint generated always as identity,name text,schedule text,command text);
  create function cron.schedule(text,text,text) returns bigint language sql as $$insert into cron.fixture_jobs(name,schedule,command) values($1,$2,$3) returning id$$;
  create schema vault; create table vault.fixture_secret(id uuid default gen_random_uuid(),name text primary key,cipher bytea,updated_at timestamptz default clock_timestamp());
  create view vault.decrypted_secrets as select id,name,updated_at,extensions.pgp_sym_decrypt(cipher,'disposable-fixture-key') as decrypted_secret from vault.fixture_secret;`;
async function test(c){
  check(await scalar(c,'show listen_addresses') === '', 'fixture must have TCP disabled');
  await c.query(boot);
  const files=fs.readdirSync(migrations).filter(x=>x.endsWith('.sql') && x<=migrationEnd).sort();
  for(const file of files){let s=fs.readFileSync(path.join(migrations,file),'utf8');
    if(file==='20261031070000_restaurant_insight_durable_jobs.sql')s=s.replace('create extension if not exists pg_cron;','').replace('create extension if not exists pg_net;','');
    try{await c.query(s);}catch(e){throw new Error(`baseline ${file} SQLSTATE ${e.code}`);}}
  await c.query('insert into auth.users(id) values ($1),($2)',[owner,stranger]);
  const historic=await report(c);
  const oldListing='https://tabelog.com/osaka/A2701/A270101/27999999/', oldStore=await report(c);
  const oldRun=await scalar(c,"insert into public.restaurant_insight_runs(user_id,status) values($1,'done') returning id",[owner]);
  await c.query('update public.restaurant_insight_reports set run_id=$1,store_url=$2 where id=$3',[oldRun,oldListing,oldStore]);
  await c.query("insert into public.restaurant_insight_jobs(run_id,job_key,status,output) values($1,'gourmet','done',$2)",[oldRun,JSON.stringify({directPages:[{kind:'tabelog-store',status:'retrieved',url:oldListing,text:'店名：銀杏飯店\n住所：大阪府大阪市北区梅田3丁目2番1号'}]})]);
  await c.query('update public.restaurant_insight_reports set store_url=$1 where id=$2',['https://喫茶.invalid/新宿',historic]);
  const id=await report(c), tok=crypto.randomBytes(32).toString('hex');
  await session('service_role',s=>s.query(`select ${legacy}($1,$2,'create',$3)`,[owner,id,tok]));
  const before=await session('service_role',s=>scalar(s,`select ${read}($1)`,[tok]));
  check(before.report==='test report','baseline public gateway projection');
  console.log(`BASELINE: ${files.length} local historical migrations through ${migrationEnd.split('_')[0]}, real legacy create/read`);
  const inventory=`select p.oid,p.proacl::text acl,p.proowner,pg_get_functiondef(p.oid) def,p.proname from pg_proc p where p.pronamespace in ('public'::regnamespace,'auth'::regnamespace)`;
  const old=(await c.query(inventory)).rows;
  if(fs.existsSync(path.join(migrations,candidate))) await c.query(fs.readFileSync(path.join(migrations,candidate),'utf8'));
  const now=(await c.query(inventory)).rows;check(old.every(p=>{const n=now.find(x=>x.oid===p.oid);return n && p.acl===n.acl && p.proowner===n.proowner && (n.def===p.def || p.proname==='restaurant_insight_read_report_share');}),'prior RPC OIDs, grants, owners, Auth and all bodies except retired reader preserved');
  check(await scalar(c,"select count(*)::int from cron.fixture_jobs where name='ris-share-gate-prune' and schedule='*/10 * * * *' and command='select ris_share_gate.prune();'")===1,'private retention job scheduled without credentials');
  check(await scalar(c,`select to_regprocedure('${create}(uuid)') is not null`),'missing opt-in share creator');
  await firstChoice(c,oldStore);
  await gates(c,id,tok,before,historic);
  await ownerStatus(c);
  await questionHistory(c);
}
async function questionHistory(c) {
  const owner=crypto.randomUUID();
  await c.query('insert into auth.users(id) values ($1)',[owner]);
  const rpcName='public.restaurant_insight_question_history';
  const file=path.join(migrations,'20261201041000_restaurant_insight_question_history.sql');
  if(fs.existsSync(file)) await c.query(fs.readFileSync(file,'utf8'));
  check(await scalar(c,'select to_regprocedure($1) is not null',[rpcName+'(text,text,uuid)']),'missing history RPC');
  for(const role of ['anon','authenticated','service_role']) {
    check(await scalar(c,"select has_function_privilege($1,$2,'EXECUTE')",[role,rpcName+'(text,text,uuid)'])===(role==='service_role'),'history service-only ACL: '+role);
  }
  for(const table of ['runs','reports','jobs','cost_events','synthesis_regenerations']) {
    for(const privilege of ['INSERT','UPDATE','DELETE','TRUNCATE']) {
      check(!await scalar(c,"select has_table_privilege('authenticated',$1,$2)",[`public.restaurant_insight_${table}`,privilege]),`authenticated cannot ${privilege} provenance table ${table}`);
    }
  }
  await c.query('delete from ris_share_gate.open_attempts; delete from ris_share_gate.reservations;');
  const pass=crypto.randomBytes(24).toString('hex');
  await c.query("insert into vault.fixture_secret(name,cipher) values('ris_share_qa_verifier_v1',extensions.pgp_sym_encrypt(extensions.crypt($1,extensions.gen_salt('bf',10)),'disposable-fixture-key'))",[pass]);
  const url='https://bar-maru5.com/';
  const baseInput=(store=url)=>({storeName:'Fixture',storeUrl:store,groupName:null,selectedSites:[{id:'tabelog',name:'食べログ',url:''}]});
  // Real producer helpers and SQL queue/claim/checkpoint/finalization; provider content
  // and the metering DTOs are deterministic offline fixtures, never provider calls.
  const {loadReferenceFilesForRun}=await import('../supabase/functions/restaurant-analysis/reference-files.ts');
  const {COVERAGE_TOPICS,planSocialResearch,reuseInfo,mergeDelta,updateSummary}=await import('../supabase/functions/restaurant-analysis/social-reuse.ts');
  const referenceDb=(data,error=null)=>({from(name){
    check(name==='restaurant_insight_reference_files','producer uses its real reference table');
    return {select(){return this;},is(){return this;},eq(){return this;},order(){return {data,error};}};
  }});
  const refs=await loadReferenceFilesForRun(referenceDb([]),['tabelog']);
  check(JSON.stringify(refs)==='{"referencePrompt":"","referenceFilesUsed":[]}','actual producer default is empty prompt plus empty metadata array');
  const privateRefs=await loadReferenceFilesForRun(referenceDb([
    {id:'private-id',title:'private-title',category:'other',target_sites:['tabelog'],content:'PRIVATE NOTE'},
    {id:'other-id',title:'not-applicable',category:'other',target_sites:['retty'],content:'UNUSED NOTE'},
  ]),['tabelog']);
  check(privateRefs.referenceFilesUsed.length===1 && privateRefs.referencePrompt.includes('PRIVATE NOTE'),'actual producer can use only a subset of private references');
  let propagated=false;
  const unavailable=new Error('reference lookup unavailable');
  try { await loadReferenceFilesForRun(referenceDb(null,unavailable),['tabelog']); } catch(e) { propagated=e===unavailable; }
  check(propagated,'producer aborts on a reference query error instead of inventing a clean default');

  const now=new Date(), priorAt=new Date(now.getTime()-86400000), keyChecks=[
    'required_sections','selected_site_coverage','finding_action_links','action_completion_criteria','source_traceability','claim_reviews',
  ];
  const socialSources=['https://x.com/fixture/status/123'];
  const scopes=['social_recent','social_history'];
  const digest=text=>crypto.createHash('sha256').update(text).digest('hex');
  async function claim(id) {
    const dispatch=crypto.randomBytes(32).toString('hex');
    await c.query(`update public.restaurant_insight_jobs set dispatched_at=now(),dispatch_token_hash=$2,next_attempt_at=now() where id=$1`,[id,digest(dispatch)]);
    const result=await service('public.restaurant_insight_claim_job',id,dispatch);
    check(result?.job?.id===id,'native worker claim accepted');
    return result.job;
  }
  async function receipt(user,j,costId,operation,provider,metadata) {
    await c.query(`insert into public.restaurant_insight_cost_events
      (id,user_id,run_id,job_id,attempt_number,operation,provider,model,request_status,measurement_status,pricing_as_of,request_metadata)
      values($1,$2,$3,$4,$5,$6,$7,'offline fixture','succeeded','partial',current_date,$8)`,
    [costId,user,j.run_id,j.id,j.attempts,operation,provider,metadata]);
  }
  const checkpoint=(job,output)=>service('public.restaurant_insight_checkpoint_job',job.id,job.lease_token,JSON.stringify(output));
  const finish=(job,output,error=null,retryable=false)=>service('public.restaurant_insight_finish_job',job.id,job.lease_token,output===null?null:JSON.stringify(output),error,retryable);
  async function finalizeOffline(input,agents,draft,keyMessage,poll) {
    // Run the real verifier/finalizer in Node without opening a Supabase client,
    // making any network request, or requiring Edge-only npm resolution.
    const {registerHooks,stripTypeScriptTypes}=require('node:module');
    const {fileURLToPath}=require('node:url');
    const imports={
      'npm:@supabase/supabase-js@2.116.0':'createClient',
      'npm:cheerio@1.1.2/slim':'load',
    };
    const hook=registerHooks({
      resolve(specifier,context,next){
        const binding=Object.hasOwn(imports,specifier)?imports[specifier]:null;
        return binding?{shortCircuit:true,url:`data:text/javascript,export function ${binding}(){throw new Error("unexpected Edge dependency in fixture")}`}:next(specifier,context);
      },
      load(url,context,next){
        if(!url.endsWith('/supabase/functions/restaurant-analysis/core.ts')) return next(url,context);
        const source=stripTypeScriptTypes(fs.readFileSync(fileURLToPath(url),'utf8'),{mode:'transform',sourceUrl:url});
        return {format:'module',source,shortCircuit:true};
      },
    });
    const originalFetch=globalThis.fetch, previousDeno=globalThis.Deno;
    let attemptedFetch=false;
    globalThis.fetch=async()=>{attemptedFetch=true;throw new Error('unexpected fetch in finalizer');};
    globalThis.Deno={env:{get:()=>undefined}};
    try {
      const {finalizeSynthesis,synthesize}=await import('../supabase/functions/restaurant-analysis/core.ts');
      const {qualityReport,evidenceUrl}=await import('../supabase/tests/report_quality_fixture.ts');
      const {withIntegrityReviews}=await import('../supabase/tests/report_integrity_fixture.ts');
      const report=withIntegrityReviews({...qualityReport(),keyMessage},agents.map(a=>({...a,text:a.text.split('\n')[0]})));
      const text=JSON.stringify({critique:'公開資料の記述を照合。'+(poll?evidenceUrl:''),report});
      if(poll) return await poll({synthesize,text,evidenceUrl});
      const saved=await finalizeSynthesis(input,agents,{...draft,text,toolSources:[evidenceUrl]});
      check(!attemptedFetch && JSON.parse(saved.report_row.report).qualityGate.version===3,'real verifier and writer output, no fetch');
      return saved;
    } finally {
      globalThis.fetch=originalFetch;
      if(previousDeno===undefined) delete globalThis.Deno; else globalThis.Deno=previousDeno;
      hook.deregister();
    }
  }
  async function writer(text,{user=owner,store=url,date='2026-11-20',doc={},references=refs,socialPlan,retryScope,socialText,realFinalize=false,pollStatus,finalTool='https://example.test/later-tool'}={}) {
    const input={...baseInput(store),...references};
    const runId=await service('public.restaurant_insight_queue_run',user,JSON.stringify(input));
    const byKey=Object.fromEntries((await c.query('select job_key,id from public.restaurant_insight_jobs where run_id=$1',[runId])).rows.map(j=>[j.job_key,j.id]));
    const research={};
    for(const key of ['market','gourmet',...scopes]) {
      let job=await claim(byKey[key]);
      if(key===retryScope) {
        check(await checkpoint(job,{text:'PRIVATE CHECKPOINT NOTE',sources:socialSources,partial:true}),'partial checkpoint recorded');
        check((await finish(job,null,'partial',true)).status==='pending','retry keeps the earlier checkpoint');
        job=await claim(byKey[key]);
        check(job.attempts===2 && job.output.text==='PRIVATE CHECKPOINT NOTE','full retry would receive previous text');
      }
      const social=scopes.includes(key), market=key==='market';
      const agentProvider=social?'xAI Grok':market?'OpenAI · GPT-6.1 Terra':'Google Gemini';
      const provider=social?'xAI':market?'OpenAI':'Google Gemini';
      const costId=crypto.randomUUID(), responseId=`resp_${key}_${costId}`;
      let output={id:social?'social':key,provider:agentProvider,status:'done',text:(social&&socialText)||`${key} fixture`,sources:social?socialSources:[],
        toolSources:social?socialSources:[],partial:false,costId,xSearchPerformed:social,responseId,responseStatus:social||market?'completed':null};
      const metadata={request_phase:'finished',response_status:output.responseStatus,provider_response_id:responseId,http_status:200};
      if(social) {
        const plan=socialPlan?.(key,input) || planSocialResearch(input,user,key,now,undefined,job.attempts);
        const inherited=plan.mode==='incremental' ? mergeDelta(plan,{text:'new public observation',sources:[]},{
          identityMatch:true,baselineAdequate:true,counterevidenceReviewed:true,needsFullResearch:false,
          coverage:Object.fromEntries(COVERAGE_TOPICS.map(topic=>[topic,'retained'])),searchTerms:['fixture'],gaps:[],
        }) : {reuse:reuseInfo(plan,output.sources),...(key===retryScope?{text:'new response containing PRIVATE CHECKPOINT NOTE'}:{})};
        output={...output,...inherited,researchComplete:true};
        Object.assign(metadata,{research_version:1,research_mode:plan.mode,research_reason:plan.reason,baseline_report_id:plan.baseline?.reportId??null,
          baseline_run_id:plan.baseline?.runId??null,full_research_at:plan.fullResearchAt,search_from_date:plan.fromDate??null,search_to_date:plan.toDate});
        check(await checkpoint(job,output),'completed social checkpoint recorded');
      } else if(!market) {
        Object.assign(output,{directPages:[],menuInventory:[]});
        if(pollStatus) output.sources=[(await import('../supabase/tests/report_quality_fixture.ts')).evidenceUrl];
      }
      await receipt(user,job,costId,social?key:market?'market_research':'gourmet_research',provider,metadata);
      check((await finish(job,output)).status==='done','native research finish accepted');
      research[key]=output;
    }
    let job=await claim(byKey.synthesis);
    const costId=crypto.randomUUID(), responseId=`resp_synthesis_${costId}`;
    const recent=research.social_recent, past=research.social_history;
    const agents=[research.market,research.gourmet,{id:'social',provider:'xAI Grok',status:'done',researchUpdates:[recent.reuse,past.reuse],
      text:`調査の更新履歴\n${updateSummary(recent.reuse,'最近の体験')}\n${updateSummary(past.reuse,'過去の体験・発信')}\n保存済み記録と今回の差分を合わせて検討する。古い体験を今回取得した声や現在の運用と断定しない。前回の反例を落とさず、更新情報と矛盾すれば時点・制約を示す。\n## 最近の体験\n${recent.text}\n\n## 過去の体験・発信との比較\n${past.text}`,
      sources:[...new Set([...recent.sources,...past.sources])]}];
    const narrative={keyFindings:[],keyMessage:text,...doc};
    const critique='fixture critique', raw=JSON.stringify({critique,report:narrative});
    const synthesisDraft={version:1,requiredReportVersion:3,text:raw,toolSources:[],costId,responseId,responseStatus:'completed'};
    const sourceRecovery={version:1,status:'unchanged',originalSha256:digest(raw),costId,additionalGenerations:0,corrections:[],checkedAt:now.toISOString()};
    const fixture={synthesisDraft,synthesisComplete:true,sourceRecovery,report_row:{store_name:input.storeName,store_url:input.storeUrl,
      group_name:input.groupName,selected_sites:input.selectedSites,agents,critique,critique_sources:[],
      report:JSON.stringify({...narrative,qualityGate:{version:3,checkedAt:sourceRecovery.checkedAt,checks:keyChecks},productInventory:[]}),report_sources:[]}};
    let output;
    if(pollStatus) {
      // Execute both actual backgroundSynthesis branches (including sourceUrls, saveCost and
      // finalization). Only the Responses transport and the narrow SDK-to-native-SQL adapter are fixtures.
      output=await finalizeOffline(input,agents,synthesisDraft,text,async({synthesize,text:full,evidenceUrl})=>{
        const tool='https://example.test/background-tool', prefix=full.slice(0,full.indexOf(evidenceUrl)+evidenceUrl.length+1);
        const visible=pollStatus!=='empty', methods=[];
        globalThis.Deno.env.get=name=>name==='OPENAI_API_KEY'?'offline-only':undefined;
        globalThis.fetch=async(target,init)=>{
          const first=methods.length===0, active=visible && methods.length===1, url=new URL(target); methods.push(init.method);
          check(url.origin==='https://api.openai.com' && url.pathname==='/v1/responses'+(first?'':'/'+responseId) &&
            init.method===(first?'POST':'GET') && methods.length<=(visible?3:2),'only one offline submission and its own polls');
          return Response.json({id:responseId,status:first?'queued':active?pollStatus:'completed',output_text:first?'':active?prefix:full,
            output:[{type:'web_search_call',action:{sources:(first?[]:active?[tool]:[tool,finalTool]).map(url=>({url}))}}]});
        };
        const costDb={from(table){
          check(table==='restaurant_insight_cost_events','meter accesses only native cost events'); const f={};
          return {select(){return this;},order(){return this;},eq(k,v){f[k]=v;return this;},async limit(){
            const active='request_metadata->>synthesis_background' in f;
            const {rows}=await c.query(`select * from public.restaurant_insight_cost_events where user_id=$1 and run_id=$2 and job_id=$3
              and operation=$4 and ($5::text is null or provider=$5) and request_metadata->>$6=$7`,[f.user_id,f.run_id,f.job_id,f.operation,
              f.provider,active?'synthesis_background':'response_status',active?f['request_metadata->>synthesis_background']:f['request_metadata->>response_status']]);
            return {data:rows};
          },async insert(r){
            await c.query(`insert into public.restaurant_insight_cost_events(id,user_id,run_id,job_id,attempt_number,operation,provider,model,
              request_status,measurement_status,pricing_as_of,request_metadata) values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
              [r.id,r.user_id,r.run_id,r.job_id,r.attempt_number,r.operation,r.provider,r.model,r.request_status,r.measurement_status,r.pricing_as_of,r.request_metadata]);
            return {};
          },update(r){return {eq(k,id){check(k==='id','immutable meter ID');return {async eq(k,userId){
            check(k==='user_id' && (await c.query(`update public.restaurant_insight_cost_events set request_status=$1,measurement_status=$2,
              request_metadata=$3 where id=$4 and user_id=$5`,[r.request_status,r.measurement_status,r.request_metadata,id,userId])).rowCount===1,'same native receipt updated');return {};
          }};}};}};
        }};
        const step=()=>synthesize(input,agents,{costDb,userId:user,runId,jobId:job.id,attempt:job.attempts,operation:'fact_check_synthesis',
          checkpoint:async o=>check(await checkpoint(job,o),'native synthesis checkpoint')},'',job.output);
        const pendingStep=async()=>{
          check(await step()===null,'active response deferred');
          check(await service('public.restaurant_insight_defer_synthesis',job.id,job.lease_token),'native defer succeeded');
          const previous=job; job=await claim(job.id);
          check(previous.attempts===1 && job.attempts===1 && previous.lease_token!==job.lease_token && job.output.backgroundSynthesisPending &&
            job.output.requiredReportVersion===3,'re-claim kept first attempt under a new lease');
        };
        await pendingStep();
        check(Object.keys(job.output).length===2,'queued submission contains no visible fields');
        const {rows}=await c.query('select id,attempt_number,request_status,request_metadata from public.restaurant_insight_cost_events where job_id=$1',[job.id]);
        check(rows.length===1 && rows[0].attempt_number===1 && rows[0].request_status==='unknown' &&
          rows[0].request_metadata.provider_response_id===responseId,'single first-attempt reservation before poll');
        if(visible) {
          await pendingStep();
          const pending=job.output;
          check(pending.text===prefix && pending.partial===true && pending.costId===rows[0].id && pending.responseId===responseId && pending.responseStatus===pollStatus &&
            JSON.stringify(pending.toolSources)===JSON.stringify([tool]) && JSON.stringify(pending.sources)===JSON.stringify([tool,evidenceUrl]),
            'real GET checkpoint preserves distinct tool and text-only citations on the original receipt');
        }
        const completed=await step();
        check(methods.join(',')===(visible?'POST,GET,GET':'POST,GET') && completed.synthesisDraft.text===full && completed.synthesisDraft.costId===rows[0].id &&
          completed.synthesisDraft.responseId===responseId && completed.backgroundSynthesisPending===false,'real finalizer settled the same response');
        return completed;
      });
    } else {
      output={...(realFinalize?await finalizeOffline(input,agents,synthesisDraft,text):fixture),backgroundSynthesisPending:false};
      await receipt(user,job,costId,'fact_check_synthesis','OpenAI',{synthesis_background:true,request_phase:'finished',response_status:'completed',provider_response_id:responseId,http_status:200});
      check(await checkpoint(job,{backgroundSynthesisPending:true}),'background marker initially armed');
      check(await checkpoint(job,{...output,backgroundSynthesisPending:true}),'writer checkpoint precedes settlement');
    }
    const saved=await finish(job,output);
    check(saved.status==='done' && !!saved.report_id,'native finish_job wrote the report');
    await c.query('update public.restaurant_insight_reports set created_at=$1 where id=$2',[date,saved.report_id]);
    await c.query("update public.restaurant_insight_runs set started_at=now()-interval '2 hours' where id=$1",[runId]);
    if(pollStatus) output=(await c.query('select output from public.restaurant_insight_jobs where id=$1',[job.id])).rows[0].output;
    return {id:saved.report_id,runId,input,byKey,body:output.report_row.report,research,output};
  }
  async function finishedRun(user,input) {
    return scalar(c,`insert into public.restaurant_insight_runs(user_id,input,status,progress_stage,started_at,finished_at)
      values($1,$2,'done','done',now()-interval '2 hours',now()) returning id`,[user,input]);
  }
  async function seed(text,{user=owner,store=url,date='2026-11-20',source='insight_studio',parents=null,run=true}={}) {
    const runId=run?await finishedRun(user,baseInput(store)):null;
    return scalar(c,`insert into public.restaurant_insight_reports(user_id,store_name,store_url,selected_sites,agents,critique,report,source,created_at,source_report_ids,run_id)
      values ($1,'Fixture',$2,'["fixture"]','[]','private-only',$3,$4,$5,$6,$7) returning id`,
    [user,store,JSON.stringify({keyFindings:[],keyMessage:text}),source,date,parents,runId]);
  }
  const old=(await writer('old')).id, fresh=(await writer('new',{date:'2026-11-29'})).id, wrongOwner=(await writer('excluded-owner',{user:stranger})).id;
  const wrongBranch=(await writer('excluded-branch',{store:'https://marugo-s.com/yotsuya/'})).id;
  const privateRow=(await writer('excluded-read-only')).id, late=(await writer('excluded-future',{date:'2026-12-01T02:00:00Z'})).id;
  const sameTime=(await writer('excluded-equal-time',{date:'2026-12-01'})).id;
  const focus=(await writer('excluded-private-document',{doc:{referenceFiles:['private']}})).id;
  for(const [id,actor] of [[old,owner],[fresh,owner],[wrongOwner,stranger],[wrongBranch,owner],[late,owner],[sameTime,owner],[focus,owner]]) check((await issue(id,actor)).questionEnabled,'fixture source explicitly opted-in');
  const readOnly=await service(legacy,owner,privateRow,'create',crypto.randomBytes(32).toString('hex'));
  check(typeof readOnly.token==='string' && await scalar(c,'select question_enabled from public.restaurant_insight_report_shares where report_id=$1',[privateRow])===false,'an existing read-only share is not a question opt-in');
  const root=await seed('public merge',{source:'merged',date:'2026-12-01',parents:[old,wrongBranch,wrongOwner,fresh,privateRow,late,sameTime,focus]});
  const {token}=await issue(root,owner); const {grant}=await service(open,token,pass); const q=crypto.randomUUID();
  const history=(t,g,r=q)=>service(rpcName,t,g,r);
  status(await history(token,grant),'denied');
  check((await reserveOne(token,grant,q)).status==='ok','history requires a successful linked reservation');
  status(await history(token,'b'.repeat(64)),'denied');
  status(await history(token,grant,crypto.randomUUID()),'denied');
  await session('service_role',async s=>{
    await s.query('begin isolation level repeatable read');
    try { status(await scalar(s,`select ${rpcName}($1,$2,$3)`,[token,grant,q]),'denied'); }
    finally { await s.query('rollback'); }
  });
  const result=await history(token,grant);
  check(result.status==='ok' && result.omitted===6 && result.sources.map(r=>JSON.parse(r.report).keyMessage).join(',')==='new,old','only approved direct, same-owner strictly older sources are returned in date order');
  check(result.sources.every(row=>Object.keys(row).sort().join(',')==='createdAt,report'),'source DTO exposes no credentials/owners/IDs');
  await service(legacy,owner,fresh,'revoke',null);
  const revoked=await history(token,grant);
  check(revoked.status==='ok' && revoked.omitted===7 && revoked.sources.length===1,'revoked source absent without revoking unrelated grant');
  const nested=await seed('nested merge with hidden input',{source:'merged',date:'2026-11-30',parents:[privateRow,old]});
  const tagged=(await writer('merge disguised as an original',{date:'2026-11-29',doc:{merge:{}}})).id;
  for(const parent of [nested,tagged]) check((await issue(parent,owner)).questionEnabled,'nested merge fixture has its own opt-in');
  await c.query('update public.restaurant_insight_reports set source_report_ids=$1 where id=$2',[[nested,tagged,privateRow],root]);
  const standaloneShare=await issue(tagged,owner), standaloneOpen=await service(open,standaloneShare.token,pass), sid=crypto.randomUUID();
  status(await history(standaloneShare.token,standaloneOpen.grant,sid),'denied');
  check((await reserveOne(standaloneShare.token,standaloneOpen.grant,sid)).status==='ok','standalone has its own reservation');
  const standaloneReceipt=await history(standaloneShare.token,standaloneOpen.grant,sid);
  check(JSON.stringify(standaloneReceipt)===JSON.stringify({status:'standalone'}),'persisted standalone wins over generated merge metadata and returns no other data');
  status(await history(standaloneShare.token,grant,sid),'denied');
  status(await history(standaloneShare.token,standaloneOpen.grant,q),'denied');
  status(await reserveOne(standaloneShare.token,standaloneOpen.grant,sid),'duplicate');
  const nestedHistory=await history(token,grant);
  check(nestedHistory.status==='ok' && nestedHistory.omitted===3 && nestedHistory.sources.length===0,'nested merges are never direct originals and lineage is not traversed');

  const {id:original,runId,input,byKey,body,research,output}=await writer('producer original',{date:'2026-11-29',realFinalize:true});
  const doc=JSON.parse(body);
  const bindParent=async id=>{
    check((await issue(id,owner)).questionEnabled,'fixture parent has its own active opt-in');
    await c.query('update public.restaurant_insight_reports set source_report_ids=$1 where id=$2',[[id,privateRow],root]);
  };
  const assess=async(usable,expectedBody=body)=>{
    const r=await history(token,grant);
    return Object.keys(r).sort().join(',')==='omitted,sources,status' && r.status==='ok' && r.omitted===(usable?1:2) && r.sources.length===(usable?1:0) &&
      (!usable || (r.sources[0].report===expectedBody && Object.keys(r.sources[0]).sort().join(',')==='createdAt,report'));
  };
  // Completion-only tool URLs are not checkpoint input: their slash spelling cannot change admission.
  for (const finalTool of ['https://example.test/?article=menu','https://example.test?article=menu']) {
    const sample=await writer('completion-only citation',{pollStatus:'in_progress',finalTool});
    await bindParent(sample.id);
    check(await assess(true,sample.body),'both completion-only URL spellings preserve the authorized original: '+finalTool);
  }
  for(const pollStatus of ['empty','in_progress','queued']) {
    const polled=await writer('same-response background poll',{pollStatus});
    await bindParent(polled.id);
    check(await assess(true,polled.body),`${pollStatus}: service history selected only the finished report after native defer/re-claim`);
    if(pollStatus!=='in_progress') continue;
    const jobId=polled.byKey.synthesis, original=polled.output;
    const setOutput=o=>c.query('update public.restaurant_insight_jobs set output=$1 where id=$2',[o,jobId]);
    const changeTool=(o,value)=>{o.synthesisDraft.toolSources[0]=value; o.toolSources[0]=value; o.sources[0]=value;};
    // Start each mutation from the exact native persisted envelope; do not settle an amended report.
    const faults=[
      ...['text','sources','toolSources','costId','provider','responseId','responseStatus','partial','requiredReportVersion'].map(k=>['missing '+k,o=>delete o[k]]),
      ['foreign costId',o=>o.costId=crypto.randomUUID()], ['foreign responseId',o=>o.responseId='resp_different'],
      ['provider',o=>o.provider='xAI'], ['non-active status',o=>o.responseStatus='completed'], ['partial type',o=>o.partial='true'],
      ['text not prefix',o=>o.text=o.synthesisDraft.text.slice(1,20)], ['empty text',o=>o.text=''], ['text type',o=>o.text={}],
      ['unknown top-level key',o=>o.privateNote='private'], ['continuation alongside progress',o=>o.synthesisContinuation={}],
      ['toolSources not an array',o=>o.toolSources={}], ['sources not an array',o=>o.sources='[]'],
      ['unknown tool not in final draft',o=>{o.toolSources[0]=o.sources[0]='https://example.test/another-tool';}],
      ['invented same-host text citation',o=>o.sources[1]='https://example.test/another-page'],
      ['text citation not in final evidence',o=>{o.report_row.critique_sources=[];o.report_row.report_sources=[];}],
      ['text citation omitted',o=>o.sources.pop()], ['source order differs',o=>o.sources.reverse()],
      ['duplicate tool',o=>o.toolSources.push(o.toolSources[0])], ['untyped tool',o=>changeTool(o,{url:o.toolSources[0]})],
      ['untyped terminal tool',o=>o.synthesisDraft.toolSources.push(null)],
      ['credential URL even in final receipt',o=>changeTool(o,'https://user@example.test/tool')],
      ['uncanonicalized tool punctuation',o=>changeTool(o,'https://example.test/tool,')],
      ['unresolved dot path segment',o=>changeTool(o,'https://example.test/a/../tool')],
    ];
    const admitted=[];
    for(const [label,change] of faults) {
      const edited=structuredClone(original); change(edited); await setOutput(edited);
      if(!await assess(false)) admitted.push(label); else checks++;
    }
    await setOutput(original);
    // Both the first-attempt count and single terminal request still constrain this exception.
    await c.query('update public.restaurant_insight_jobs set attempts=2 where id=$1',[jobId]);
    check(await assess(false),'progress does not admit a retry');
    await c.query('update public.restaurant_insight_jobs set attempts=1 where id=$1',[jobId]);
    const extra=crypto.randomUUID(); await receipt(owner,{id:jobId,run_id:polled.runId,attempts:1},extra,'fact_check_synthesis','OpenAI',{});
    check(await assess(false),'progress does not admit a second request on the same attempt');
    await c.query('delete from public.restaurant_insight_cost_events where id=$1',[extra]);
    const cost=original.synthesisDraft.costId;
    const {request_metadata:metadata}= (await c.query('select request_metadata from public.restaurant_insight_cost_events where id=$1',[cost])).rows[0];
    for(const [label,patch] of [['cross-response',{provider_response_id:'resp_else'}],['nonterminal',{response_status:'in_progress'}],
      ['continuation',{synthesis_continuation_of:'resp_previous'}],['regeneration',{regeneration_id:crypto.randomUUID()}]]) {
      await c.query('update public.restaurant_insight_cost_events set request_metadata=$1 where id=$2',[{...metadata,...patch},cost]);
      check(await assess(false),`progress does not admit ${label} payment receipt`);
    }
    await c.query('update public.restaurant_insight_cost_events set request_metadata=$1 where id=$2',[metadata,cost]);
    check(await assess(true,polled.body),'restored exact progress and original receipt');
    check(!admitted.length,'malformed progress admitted: '+admitted.join(', '));
  }
  const failures=[];
  const confirm=async(label,usable=false)=>{if(!(await assess(usable))) failures.push(label); else checks++;};
  const prior=await writer('private baseline',{references:privateRefs,socialText:'PRIVATE BASELINE NOTE '.repeat(80),
    socialPlan:(scope,input)=>planSocialResearch(input,owner,scope,priorAt)});
  for(const scope of scopes) {
    const inherited=await writer('inherited privately informed notes',{socialPlan:(key,input)=>scope===key?planSocialResearch(input,owner,key,now,{
      reportId:prior.id,runId:prior.runId,userId:owner,input:prior.input,startedAt:priorAt.toISOString(),runStatus:'done',
      identityNotes:'PRIVATE IDENTITY',output:prior.research[key],
    }):undefined});
    check(inherited.research[scope].reuse.mode==='incremental' && inherited.research[scope].text.includes('PRIVATE BASELINE NOTE'),
      `${scope}: real mergeDelta retains the privately prompted baseline`);
    await bindParent(inherited.id);
    await confirm(`${scope}: inherited privately informed notes despite empty current references`);
  }
  const privatePoll=await writer('poll with inherited notes',{pollStatus:'in_progress',socialPlan:(key,input)=>key==='social_recent'?
    planSocialResearch(input,owner,key,now,{reportId:prior.id,runId:prior.runId,userId:owner,input:prior.input,startedAt:priorAt.toISOString(),
      runStatus:'done',identityNotes:'PRIVATE IDENTITY',output:prior.research[key]}):undefined});
  check(privatePoll.output.responseStatus==='in_progress' && privatePoll.research.social_recent.text.includes('PRIVATE BASELINE NOTE'),
    'same-request progress does not erase genuine private social reuse');
  await bindParent(privatePoll.id); await confirm('private social reuse plus normal background progress');
  const retried=await writer('retained private checkpoint',{retryScope:'social_recent'});
  check(retried.research.social_recent.reuse.mode==='full' && retried.research.social_recent.text.includes('PRIVATE CHECKPOINT NOTE'),
    'full-mode retry still has prior-attempt content');
  await bindParent(retried.id);
  await confirm('full-mode research retry with prior checkpoint');
  await bindParent(await seed('unknown legacy writer'));
  await confirm('no durable jobs');
  await bindParent(original);
  const faultCases=[
    ['clean producer default', input, true],
    ['pre-reference writer shape', baseInput(), false],
    ['actual private references', {...baseInput(),...privateRefs}, false],
    ['prompt alone', {...baseInput(),referencePrompt:''}, false],
    ['metadata alone', {...baseInput(),referenceFilesUsed:[]}, false],
    ['private prompt with empty metadata', {...input,referencePrompt:privateRefs.referencePrompt}, false],
    ['private metadata with empty prompt', {...input,referenceFilesUsed:privateRefs.referenceFilesUsed}, false],
    ['malformed null prompt', {...input,referencePrompt:null}, false],
    ['malformed string metadata', {...input,referenceFilesUsed:'[]'}, false],
    ['unknown private key', {...baseInput(),teamMemo:'private'}, false],
    ['unknown site key', {...baseInput(),selectedSites:[{...input.selectedSites[0],teamMemo:'private'}]}, false],
    ['malformed site item', {...baseInput(),selectedSites:['tabelog']}, false],
    ['missing producer fields', {}, false],
    ['explicit research focus', {...baseInput(),researchFocus:'private'}, false],
    ['legacy private marker', {...baseInput(),referenceFileIds:[]}, false],
    ['different original run store', {...baseInput('https://marugo-s.com/yotsuya/'),...refs}, false],
  ];
  for(const [label,value,usable] of faultCases) {
    await c.query('update public.restaurant_insight_runs set input=$1 where id=$2',[JSON.stringify(value),runId]);
    await confirm(label,usable);
  }
  await c.query("update public.restaurant_insight_runs set input=$1,status='failed',error_message='reference query error' where id=$2",[JSON.stringify(input),runId]);
  if(!(await assess(false))) failures.push('failed run'); else checks++;
  await c.query("update public.restaurant_insight_runs set status='done' where id=$1",[runId]);
  if(!(await assess(false))) failures.push('inconsistent done with retained error'); else checks++;
  await c.query('update public.restaurant_insight_runs set error_message=null,user_id=$1 where id=$2',[stranger,runId]);
  if(!(await assess(false))) failures.push('foreign run'); else checks++;
  await c.query('update public.restaurant_insight_reports set run_id=null where id=$1',[original]);
  if(!(await assess(false))) failures.push('missing trusted run'); else checks++;
  await c.query("update public.restaurant_insight_runs set input=$1,user_id=$2 where id=$3",[JSON.stringify(input),owner,runId]);
  await c.query('update public.restaurant_insight_reports set run_id=$1 where id=$2',[runId,original]);
  const setJob=(key,value)=>c.query('update public.restaurant_insight_jobs set output=$1 where id=$2',[value,byKey[key]]);
  for(const scope of scopes) {
    const full=research[scope];
    const request=await scalar(c,'select request_metadata from public.restaurant_insight_cost_events where id=$1',[full.costId]);
    for(const [label,patchReuse] of [
      ['missing reuse',()=>undefined], ['null reuse',()=>null], ['unknown reuse version',r=>({...r,version:2})],
      ['string reuse version',r=>({...r,version:'1'})], ['unknown mode',r=>({...r,mode:'unknown'})],
      ['full with baseline ID',r=>({...r,baseRunId:prior.runId})], ['full with null baseline key',r=>({...r,baselineAt:null})],
      ['full with audit',r=>({...r,audit:{}})], ['full with retained sources',r=>({...r,retainedSources:1})],
      ['unknown reuse key',r=>({...r,futureSource:true})], ['wrong source count',r=>({...r,addedSources:0})],
      ['malformed versioned date',r=>({...r,updatedAt:'2026-99-99T99:99:99.000Z',fullResearchAt:'2026-99-99T99:99:99.000Z'})],
    ]) {
      const reuse=patchReuse(full.reuse);
      await setJob(scope,JSON.stringify({...full,reuse}));
      // Change both copies so a receipt mismatch is not the only reason for omission.
      const edited=structuredClone(output);
      edited.report_row.agents[2].researchUpdates[scopes.indexOf(scope)]=reuse;
      await c.query('update public.restaurant_insight_reports set agents=$1 where id=$2',[JSON.stringify(edited.report_row.agents),original]);
      await setJob('synthesis',JSON.stringify(edited));
      if(reuse?.fullResearchAt) await c.query('update public.restaurant_insight_cost_events set request_metadata=$2 where id=$1',
        [full.costId,{...request,full_research_at:reuse.fullResearchAt}]);
      await confirm(`${scope}: ${label}`);
    }
    await c.query('update public.restaurant_insight_cost_events set request_metadata=$2 where id=$1',[full.costId,request]);
    await setJob(scope,JSON.stringify(full));
    await c.query('update public.restaurant_insight_reports set agents=$1 where id=$2',[JSON.stringify(output.report_row.agents),original]);
    await setJob('synthesis',JSON.stringify(output));
    for(const attempts of [0,2]) {
      await c.query('update public.restaurant_insight_jobs set attempts=$1 where id=$2',[attempts,byKey[scope]]);
      await confirm(`${scope}: attempt ${attempts} cannot prove first-attempt research even with full reuseInfo`);
    }
    await c.query('update public.restaurant_insight_jobs set attempts=1 where id=$1',[byKey[scope]]);
  }
  for(const [label,change] of [
    ['no worker report receipt', o=>delete o.report_row],
    ['regeneration ID',o=>o.regenerationId=crypto.randomUUID()],
    ['regeneration feedback without ID',o=>o.regenerationFeedback='prior private feedback'],
    ['retained continuation',o=>o.synthesisContinuation={version:1,text:'previous response'}],
    ['unrelated top-level checkpoint text',o=>o.text='previous response'],
    ['missing verifier receipt',o=>delete o.sourceRecovery],
    ['unknown verifier field',o=>o.sourceRecovery.previousReceipt={private:true}],
    ['unknown draft field',o=>o.synthesisDraft.retainedText='prior private draft'],
    ['inconsistent verifier hash',o=>o.sourceRecovery.originalSha256='0'.repeat(64)],
    ['inconsistent worker draft receipt',o=>o.synthesisDraft.costId=crypto.randomUUID()],
    ['inconsistent synthesis social receipts',o=>o.report_row.agents[2].researchUpdates.reverse()],
    ['malformed worker agent array',o=>o.report_row.agents[1]='not an agent'],
    ['semantically equivalent report is not the writer bytes',o=>o.report_row.report=JSON.stringify(doc,null,1)],
  ]) {
    const edited=structuredClone(output); change(edited);
    await c.query('update public.restaurant_insight_reports set agents=$1 where id=$2',[JSON.stringify(edited.report_row?.agents??output.report_row.agents),original]);
    await setJob('synthesis',JSON.stringify(edited));
    await confirm(label);
  }
  await c.query('update public.restaurant_insight_reports set agents=$1 where id=$2',[JSON.stringify(output.report_row.agents),original]);
  await setJob('synthesis',JSON.stringify(output));
  const historyCost=research.social_history.costId;
  const cost=await scalar(c,'select request_metadata from public.restaurant_insight_cost_events where id=$1',[historyCost]);
  for(const [label,metadata] of [
    ['missing social request proof',{}], ['inconsistent social request mode',{...cost,research_mode:'incremental'}],
    ['inconsistent social request baseline',{...cost,baseline_run_id:prior.runId}], ['fallback metering marker',{...cost,full_fallback_reason:'delta_quality_gate_failed'}],
  ]) {
    await c.query('update public.restaurant_insight_cost_events set request_metadata=$2 where id=$1',[historyCost,metadata]);
    await confirm(label);
  }
  await c.query('update public.restaurant_insight_cost_events set request_metadata=$2 where id=$1',[historyCost,cost]);
  await c.query('update public.restaurant_insight_cost_events set job_id=null where id=$1',[historyCost]);
  await confirm('missing linked social request receipt');
  await c.query('update public.restaurant_insight_cost_events set job_id=$2 where id=$1',[historyCost,byKey.social_history]);
  const extra=crypto.randomUUID();
  await receipt(owner,{id:byKey.social_recent,run_id:runId,attempts:1},extra,'social_recent','xAI',{research_mode:'incremental'});
  await confirm('prior request receipt on the same attempt');
  await c.query('delete from public.restaurant_insight_cost_events where id=$1',[extra]);
  await c.query(`insert into public.restaurant_insight_synthesis_regenerations
      (user_id,run_id,job_id,request_id,previous_revision,previous_output,previous_attempts,validation_feedback)
      values($1,$2,$3,$4,'prior receipt','{}',1,'prior feedback')`,[owner,runId,byKey.synthesis,crypto.randomUUID()]);
  await confirm('regeneration archive without a current output marker');
  await c.query('delete from public.restaurant_insight_synthesis_regenerations where job_id=$1',[byKey.synthesis]);
  await confirm('restored clean writer',true);
  for(const [label,value] of [
    ['unknown report private key',JSON.stringify({...doc,teamMemo:'private'})],
    ['internal research coverage',JSON.stringify({...doc,researchCoverage:[{targetId:'mimiyori_internal'}]})],
    ['malformed research coverage',JSON.stringify({...doc,researchCoverage:{targetId:'mimiyori_internal'}})],
    ['malformed report','{"keyFindings":['],
    ['opaque imported HTML','<!doctype html><main>PRIVATE HERMES</main>'],
  ]) {
    await c.query('update public.restaurant_insight_reports set report=$1 where id=$2',[value,original]);
    // Keep both matching, so it is the content predicate that rejects the row.
    await c.query("update public.restaurant_insight_jobs set output=jsonb_set(output,'{report_row,report}',to_jsonb($1::text)) where id=$2",[value,byKey.synthesis]);
    if(!(await assess(false))) failures.push(label); else checks++;
  }
  await c.query("update public.restaurant_insight_jobs set output=jsonb_set(output,'{report_row,report}',to_jsonb($1::text)) where id=$2",[body,byKey.synthesis]);
  await c.query("update public.restaurant_insight_reports set report=$1,source='gourmet_checker' where id=$2",[JSON.stringify(doc),original]);
  if(!(await assess(false))) failures.push('import tag cannot prove writer provenance'); else checks++;
  check(!failures.length,'run eligibility mismatch: '+failures.join(', '));

  const wireIds=[], wireTexts=[];
  for(let i=0;i<6;i++) {
    const {id,body:report}=await writer(`公開資料${i}`,{date:`2026-11-${20+i}`,doc:{detailedReport:'"\\'.repeat(i===5?11750:11600)}});
    check((Buffer.byteLength(report)>47000)===(i===5),'history fixture straddles the per-source raw cap');
    check((await issue(id,owner)).questionEnabled,'wire fixture has an active opt-in');
    wireIds.push(id); wireTexts.push(report);
  }
  await c.query('update public.restaurant_insight_reports set source_report_ids=$1 where id=$2',[wireIds,root]);
  const wire=await session('service_role',s=>scalar(s,`select ${rpcName}($1,$2,$3)::text`,[token,grant,q]));
  const dto=JSON.parse(wire), wireBytes=Buffer.byteLength(wire);
  check(dto.status==='ok' && dto.omitted===2 && JSON.stringify(dto.sources.map(s=>s.report))===JSON.stringify(wireTexts.slice(1,5).reverse()),'history caps source size and count while keeping the newest qualifying reports');
  check(wireBytes>320000 && wireBytes<384000,'PostgreSQL serialized history fits the escape-aware Edge cap');
  console.log(`HISTORY: ${wireBytes} serialized JSON bytes for four escape-heavy sources (384000-byte Edge cap)`);
  await c.query("update ris_share_gate.open_grants set expires_at=now()-interval '1 minute' where grant_digest=extensions.digest($1,'sha256')",[grant]);
  status(await history(token,grant),'denied');
  const {grant:valid}=await service(open,token,pass);
  const anotherRequest=crypto.randomUUID();
  check((await reserveOne(token,valid,anotherRequest)).status==='ok' && (await history(token,valid,anotherRequest)).status==='ok','fresh grant and reservation still resolve authorized sources');
  await service(legacy,owner,root,'revoke',null);
  status(await history(token,valid,anotherRequest),'denied');
}
async function ownerStatus(c) {
  const file=path.join(migrations,'20261201032000_restaurant_insight_owner_share_status.sql');
  if(fs.existsSync(file)) await c.query(fs.readFileSync(file,'utf8'));
  const name='public.restaurant_insight_owner_share_status', signature=name+'(uuid,uuid)';
  check(await scalar(c,'select to_regprocedure($1) is not null',[signature]),'owner-only share status RPC missing');
  for(const role of ['anon','authenticated','service_role']) {
    check(await scalar(c,"select has_function_privilege($1,$2,'EXECUTE')",[role,signature])===(role==='service_role'),'owner status service-only ACL: '+role);
  }
  const id=await report(c,'gourmet_checker');
  const status=(actor)=>service(name,actor,id);
  check(JSON.stringify(await status(owner))==='{"token":null}','unshared owner sees no token');
  check(await status(stranger)===null,'reader is not the owner');
  const token=crypto.randomBytes(32).toString('hex');
  await service(legacy,owner,id,'create',token);
  const ro=await status(owner);
  check(ro.token===token && ro.questionEnabled===false && Object.keys(ro).length===2,'existing read-only owner status');
  check(await status(stranger)===null,'reader cannot see existing share status');
  await c.query('update public.restaurant_insight_reports set deleted_at=now() where id=$1',[id]);
  check(await status(owner)===null,'trashed report has no owner status');
  const enabledId=await report(c);
  await c.query("update public.restaurant_insight_reports set store_url='https://bar-maru5.com/' where id=$1",[enabledId]);
  const enabled=await issue(enabledId), actual=await service(name,owner,enabledId);
  check(enabled.questionEnabled && actual.questionEnabled===true && actual.token===enabled.token && Object.keys(actual).length===2,'existing question-enabled owner status');
}
const open='public.restaurant_insight_open_share', gated='public.restaurant_insight_read_open_share', reserve='public.restaurant_insight_reserve_shared_question';
const call=(role,name,args,uid)=>session(role,c=>scalar(c,`select ${name}(${args.map((_,i)=>'$'+(i+1)).join(',')})`,args),uid);
const service=(name,...args)=>call('service_role',name,args);
const issue=(id,uid=owner)=>call('authenticated',create,[id],uid);
const reserveOne=(t,g,q=crypto.randomUUID())=>service(reserve,t,g,q);
function status(r,want){check(JSON.stringify(r)===JSON.stringify({status:want}),'exact non-success status '+want);}
async function firstChoice(c,oldStore){
  const official='https://喫茶.invalid/店舗/朝凪', listing='https://tabelog.com/tokyo/A1304/A130401/13999991/';
  const reportId=await report(c), run=await scalar(c,"insert into public.restaurant_insight_runs(user_id,status) values($1,'done') returning id",[owner]);
  await c.query('update public.restaurant_insight_reports set run_id=$1,store_url=$2 where id=$3',[run,official,reportId]);
  await c.query("insert into public.restaurant_insight_jobs(run_id,job_key,status,output) values($1,'gourmet','done',$2)",[run,JSON.stringify({directPages:[{kind:'tabelog-store',status:'retrieved',url:listing,text:'店名：朝凪珈琲 神田店\n住所：東京都千代田区神田1-2-3',officialHomepage:official}]})]);
  check(await scalar(c,'select ris_share_gate.store_key($1)',[official])===null,'first normal opt-in starts without a registered store');
  const preflight=await service('public.restaurant_insight_question_source',owner,reportId);
  const {deriveShareIdentity}=await import('../supabase/functions/_shared/share-store-identity.mjs');
  const decision=deriveShareIdentity(preflight);
  const {issueQuestionShare}=await import('../supabase/functions/restaurant-analysis/question-share-issuance.mjs');
  async function choice(id,actor=owner){return issueQuestionShare(actor,id,(name,args)=>{
    const params=name==='restaurant_insight_question_source'?['p_user_id','p_report_id']:['p_user_id','p_report_id','p_snapshot','p_proof'];
    return service('public.'+name,...params.map(k=>args[k]));
  });}
  const issued=process.env.RIS_FIRST_CHOICE_BROWSER==='1'
    ? await require('./share-followup-browser-check.cjs').firstStoreChoice(reportId,official,choice) : await choice(reportId);
  check(issued.questionEnabled && /^[a-f0-9]{64}$/.test(issued.token),'new Unicode official branch enabled on its first owner choice');
  if(process.env.RIS_FIRST_CHOICE_BROWSER==='1')console.log('PASS: real owner dialog → issuance handler → previously unregistered Unicode branch in PostgreSQL');
  const key=url=>scalar(c,'select ris_share_gate.store_key($1)',[url]);
  const source='public.restaurant_insight_question_source', finish='public.restaurant_insight_issue_question_share';
  check(await choice(reportId,stranger)===null && await service(finish,stranger,reportId,preflight,decision)===null,'foreign owner cannot read private evidence or issue');
  for(const role of ['anon','authenticated'])for(const [fn,args] of [[source,[owner,reportId]],[finish,[owner,reportId,preflight,decision]]]){
    let code;try{await call(role,fn,args,owner);}catch(e){code=e.code;}check(code==='42501','service-only '+fn+' '+role);
  }
  const input=async(saved,{id='13999992',name='雪月菓子店',address='東京都台東区上野4-5-6',homepage=saved,pages}={})=>{
    const reportId=await report(c),run=await scalar(c,"insert into public.restaurant_insight_runs(user_id,status) values($1,'done') returning id",[owner]);
    await c.query('update public.restaurant_insight_reports set run_id=$1,store_url=$2 where id=$3',[run,saved,reportId]);
    await c.query("insert into public.restaurant_insight_jobs(run_id,job_key,status,output) values($1,'gourmet','done',$2)",[run,JSON.stringify({directPages:pages??[{kind:'tabelog-store',status:'retrieved',url:listing.replace('13999991',id),officialHomepage:homepage,text:`店名：${name}\n住所：${address}`} ]})]);
    return reportId;
  };
  const active=()=>scalar(c,'select count(distinct ris_share_gate.store_key(question_store_url))::int from public.restaurant_insight_report_shares where question_enabled');
  check((await choice(oldStore))?.questionEnabled && await active()===2,'old pre-migration completed listing capture enrolls without a homepage receipt');
  await service(legacy,owner,oldStore,'revoke',null);
  const aliasUrl=new URL(official).href+'/?utm_campaign=another#details',aliasId=await input(aliasUrl,{pages:[]});
  check((await choice(aliasId)).questionEnabled && await key(aliasUrl)===await key(official),'on-demand equivalent Unicode spelling, even on a report with no capture');
  const listingId=await input(listing,{pages:[]});check((await choice(listingId)).questionEnabled && await active()===1,'verified listing and official link count once');
  for(const [label,saved,opts] of [
    ['chain root','https://chain.invalid/',{}], ['shared platform','https://instagram.com/shops/other',{}],
    ['store index','https://restaurant.invalid/stores/all',{}], ['site reused','https://喫茶.invalid/店舗/別館',{}], ['near branch','https://snow.invalid/store/ueno',{name:'朝凪珈琲 神田支店'}],
    ['catalog near branch','https://snow.invalid/store/west',{name:'マルゴ 四谷店'}],
    ['same street address','https://snow.invalid/store/ueno',{address:'東京都千代田区神田1-2-3'}],
    ['missing trusted source','https://riverside.invalid/shops/足立',{pages:[]}],
    ['unrelated official link','https://arbitrary.invalid/shop/north',{homepage:'https://snow.invalid/store/ueno'}],
    ['catalog site','https://www.bar-maru5.com/store/west',{}],
  ]){
    const rid=await input(saved,opts);const result=await choice(rid);
    check(result?.reviewRequired===true && result.token===null && await key(saved)===null && await active()===1,'held without new alias/link/budget: '+label);
    check(await scalar(c,'select count(*)::int from ris_share_gate.identity_review where report_id=$1',[rid])===1,'operator can find unresolved report');
  }
  const moved='https://relocated.invalid/stores/grande',movedId=await input(moved,{id:'13085280',name:'マルゴ グランデ',address:'東京都新宿区新宿3丁目1番3号'});
  check((await choice(movedId))?.questionEnabled && await key(moved)==='ris-jp:13085280','known listing plus verified new official address reuses the catalog branch notwithstanding similar chain names');
  await service(legacy,owner,movedId,'revoke',null);
  const pending='https://needs-confirm.invalid/',pendingId=await input(pending,{pages:[]});
  check((await choice(pendingId))?.reviewRequired && (await choice(pendingId))?.reviewRequired &&
    await scalar(c,'select count(*)::int from ris_share_gate.identity_review where report_id=$1',[pendingId])===1,'same request does not flood review worklist');
  await c.query(compile({approved:[{branchId:await key(official),urls:[pending]}]}));
  check(await scalar(c,'select count(*)::int from public.restaurant_insight_report_shares where report_id=$1',[pendingId])===0,'operator decision alone never issues a link');
  check((await choice(pendingId))?.questionEnabled && await active()===1 && await scalar(c,'select count(*)::int from ris_share_gate.identity_review where report_id=$1',[pendingId])===0,'owner reissue after operator match, worklist cleared, no quota increase');
  await service(legacy,owner,pendingId,'revoke',null);
  const fresh='https://snow.invalid/stores/ueno',raceA=await input(fresh),raceUrl='HTTP://WWW.SNOW.INVALID/stores/ueno/?utm_source=race',raceB=await input(raceUrl);
  const sa=await service(source,owner,raceA),sb=await service(source,owner,raceB);
  const sql=`select ${finish}($1,$2,$3,$4)`;
  await session('service_role',async writer=>{await writer.query('begin');
    const first=await scalar(writer,sql,[owner,raceA,sa,deriveShareIdentity(sa)]),pid=await scalar(writer,'select pg_backend_pid()');
    await session('service_role',async waiter=>{
      const waitPid=await scalar(waiter,'select pg_backend_pid()'),pending=scalar(waiter,sql,[owner,raceB,sb,deriveShareIdentity(sb)]);
      let waiting=false;for(let i=0;i<75&&!waiting;i++){waiting=await scalar(c,'select $1::int=any(pg_blocking_pids($2))',[pid,waitPid]);if(!waiting)await new Promise(r=>setTimeout(r,10));}
      await writer.query('commit');const second=await pending;
      check(waiting && first.questionEnabled && second.questionEnabled && first.token!==second.token && await active()===2,'racing first-time reports serialize and add only one new branch');
    });});
  // Exercise the actual paid-admission RPC on auto-enrolled branches and aliases,
  // not just a SELECT counting registry rows. No provider invocation is involved.
  const testPass=crypto.randomBytes(18).toString('hex');
  await c.query("insert into vault.fixture_secret(name,cipher) values('ris_share_qa_verifier_v1',extensions.pgp_sym_encrypt(extensions.crypt($1,extensions.gen_salt('bf',10)),'disposable-fixture-key'))",[testPass]);
  const freshToken=(await choice(raceA)).token,aliasToken=(await choice(aliasId)).token;
  const [g1,g2,gAlias]=await Promise.all([issued.token,freshToken,aliasToken].map(async t=>(await service(open,t,testPass)).grant));
  const paid=async(t,g)=>Promise.all(Array.from({length:11},()=>reserveOne(t,g)));
  const paid1=await paid(issued.token,g1),paid2=await paid(freshToken,g2);
  check([paid1,paid2].every(v=>v.filter(x=>x.status==='ok').length===10 && v.filter(x=>x.status==='limited').length===1),'two auto-enrolled branches give 20 successful reservations and stop each link at ten');
  status(await reserveOne(aliasToken,gAlias),'limited');
  await c.query('delete from ris_share_gate.reservations;delete from ris_share_gate.open_attempts;delete from vault.fixture_secret');
  const similarSite=await input('https://snoow.invalid/stores/central',{id:'13999993',name:'梅林食堂',address:'大阪府大阪市中央区南1丁目8番9号'});
  check((await choice(similarSite))?.reviewRequired && await active()===2,'near site spelling held, not a third branch');
  const dedicated='https://灯台珈琲.jp/',dedicatedId=await input(dedicated,{id:'13999994',name:'灯台珈琲',address:'北海道函館市大町2番5号'});
  check((await choice(dedicatedId))?.questionEnabled && await active()===3,'independent Unicode dedicated root corroborated by retrieved commercial name');
  await service(legacy,owner,dedicatedId,'revoke',null);
  const staleId=await input('https://oldsite.invalid/shops/before'),old=await service(source,owner,staleId);
  await c.query('update public.restaurant_insight_reports set store_url=$1 where id=$2',['https://changed.invalid/shops/new',staleId]);
  let stale;try{await service(finish,owner,staleId,old,deriveShareIdentity(old));}catch(e){stale=e.code;}
  check(stale==='P0001' && await key(old.saved)===null,'stale source cannot issue or bind');
  for(const id of [reportId,aliasId,listingId,raceA,raceB])await service(legacy,owner,id,'revoke',null);
}
async function gates(c,id,tok,before,historic){
  const pass=crypto.randomBytes(18).toString('hex'), secrets=[pass,tok];
  const setVerifier=(pwd)=>c.query(`insert into vault.fixture_secret(name,cipher) values('ris_share_qa_verifier_v1',extensions.pgp_sym_encrypt(extensions.crypt($1,extensions.gen_salt('bf',10)),'disposable-fixture-key')) on conflict(name) do update set cipher=excluded.cipher,updated_at=clock_timestamp()`,[pwd]);
  const getGrant=async(t,p=pass)=>{const r=await service(open,t,p);check(r?.status==='ok'&&/^[a-f0-9]{64}$/.test(r.grant)&&Object.keys(r).length===2,'exact opened grant'); secrets.push(t,r.grant);return r.grant;};
  const make=async(url,title='Fixture',who=owner)=>{const i=await report(c);await c.query('update public.restaurant_insight_reports set store_url=$1,store_name=$2,user_id=$3 where id=$4',[url,title,who,i]);const s=await issue(i,who);check(s.questionEnabled===true && /^[a-f0-9]{64}$/.test(s.token),'new opt-in');return {id:i,t:s.token,g:await getGrant(s.token)};};
  check(await service(read,tok)===null,'legacy reader now returns NULL even with real legacy token');
  status(await service(open,tok,pass),'unavailable');
  const kept=await issue(id);check(kept.token===tok && kept.questionEnabled===false,'preexisting read-only token not upgraded');
  await setVerifier(pass);status(await service(open,tok,pass+'x'),'denied');
  const roGrant=await getGrant(tok); const ro=await service(gated,tok,roGrant);
  check(Object.keys(ro).length===5 && !ro.questionEnabled && Object.entries(before).every(([k,v])=>JSON.stringify(v)===JSON.stringify(ro[k])),'all legacy projection fields unchanged after open');
  status(await reserveOne(tok,roGrant),'denied');check(await service(gated,tok,null)===null,'grant is required to read');
  const checker=await report(c,'gourmet_checker');check(await issue(checker,stranger)===null,'authenticated checker reader cannot issue for foreign owner');
  check(await call('authenticated',create,[checker])===null,'null UID cannot issue');
  for(const role of ['anon','authenticated','service_role']){
    for(const [fn,args,allow] of [[read,[tok],role==='service_role'],[gated,[tok,roGrant],role==='service_role'],[open,[tok,pass],role==='service_role'],[reserve,[tok,roGrant,crypto.randomUUID()],role==='service_role'],[create,[id],role==='authenticated'],['ris_share_gate.verifier',[],false],['ris_share_gate.install_aliases',['[]'],false]]){
      if(allow)continue; let code;try{await call(role,fn,args);}catch(e){code=e.code;} check(code==='42501','EXECUTE denied: '+role+' '+fn);}
    check(!await scalar(c,`select has_schema_privilege($1,'ris_share_gate','USAGE')`,[role]),'private namespace inaccessible to '+role);
  }
  const key=url=>scalar(c,'select ris_share_gate.store_key($1)',[url]);
  const catalog=require('../supabase/functions/restaurant-analysis/store-catalog.json');
  const catalogKeys=new Set();
  for(const store of catalog){
    const k=await key(store.url);
    check(k!=null && k===await key(store.tabelogUrl) && k===await key(store.googleMapsUrl),'one catalog branch across official, listing and Maps URLs: '+store.name);
    catalogKeys.add(k);
  }
  check(catalogKeys.size===catalog.length,'separate catalog branches even on a common host');
  check(fs.readFileSync(path.join(migrations,candidate),'utf8').split('-- BEGIN generated seed: node scripts/share-store-identity.cjs --catalog\n')[1].split('\n-- END generated seed')[0]===compile(catalogManifest()),'catalog seed matches current native compiler');
  check(canonical('HTTP://WWW.x.invalid.:80/A/?z=9&b=1&utm_source=a&b=2#tab')===canonical('https://x.invalid/A?b=1&b=2&z=9'),'query order, duplicates, defaults, and tracking');
  for(const [x,y] of [['/A','/a'],['/A/B','/A%2FB'],['/?branch=42','/?branch=43'],['/#/branch/42','/#/branch/43'],[':8080/A','/A']])check(canonical('https://x.invalid'+x)!==canonical('https://x.invalid'+y),'preserve distinct branch paths/parameters');
  check(canonical('https://x.invalid/A/./%7efoo/../%42/')===canonical('https://x.invalid/A/B'),'common unreserved-percent/dot aliases');
  check(await key('https://u:p@fixture.invalid')===null && await key('bad url')===null,'unknown inputs contribute no capacity');
  const uni='https://喫茶.invalid/新宿', ascii=new URL(uni).href;
  async function rejectsWith(fn,code,label){let seen;try{await fn();}catch(e){seen=e.code;}check(seen===code,label);}
  await rejectsWith(()=>issue(historic),'23514','unresolved historical report not issued a question link');
  check(await scalar(c,'select count(*)::int from public.restaurant_insight_report_shares where report_id=$1',[historic])===0,'unresolved issuance created no share');
  await rejectsWith(()=>c.query(compile({observed:[uni]})),'P0001','observation cannot create an unapproved store');
  const extra=Array.from({length:5},(_,i)=>'https://chain.invalid/extra/'+i);
  const fixtures=[uni,'https://chain.invalid/B/','https://chain.invalid/B/?branch=42','https://other.invalid',...extra];
  await c.query(compile({approved:fixtures.map((url,i)=>({branchId:'fixture:'+i,urls:[url]}))}));
  check(await key(ascii)==='fixture:0' && await key(uni)==='fixture:0','one approved noncatalog Unicode branch in U-label and serialized form');
  const observed='HTTP://'+new URL(uni).hostname.toUpperCase()+'/新宿/?utm_medium=fixture#menu';
  await c.query(compile({observed:[observed]}));
  check(await key(observed)==='fixture:0','trusted importer recognizes saved equivalent URL without allocating a branch');
  await rejectsWith(()=>c.query(compile({approved:[{branchId:'other-branch',urls:[uni]}]})),'P0001','conflicting branch approval cannot replace prior mapping');
  const hs=await issue(historic), a={id:historic,t:hs.token,g:await getGrant(hs.token)}, alias=await make(ascii,'A (new title)',stranger);
  check(hs.questionEnabled && await scalar(c,'select store_url from public.restaurant_insight_reports where id=$1',[historic])===uni,'opt-in on a pre-migration Unicode report, saved URL unchanged');
  check((await service(gated,a.t,a.g)).questionEnabled===true && await service(read,a.t)===null,'opt-in gated protocol only');
  check(await service(gated,alias.t,a.g)===null,'grant bound to exact token');status(await reserveOne(alias.t,a.g),'denied');
  check(await scalar(c,`select count(*)::int from ris_share_gate.open_grants where grant_digest=extensions.digest($1,'sha256') and expires_at between clock_timestamp()+interval '29 minutes' and clock_timestamp()+interval '30 minutes'`,[a.g])===1,'only digest stored with thirty-minute expiry');
  // A report editor with an older fixed snapshot must not miss an intervening
  // opt-in. Either PostgreSQL retries the editor or the new identity is bound.
  const laterId=await report(c);await c.query('update public.restaurant_insight_reports set store_url=$1 where id=$2',[catalog[0].url,laterId]);
  let laterToken;
  await session(null,async editor=>{
    await editor.query('begin isolation level repeatable read');
    await scalar(editor,'select store_url from public.restaurant_insight_reports where id=$1',[laterId]);
    laterToken=(await issue(laterId)).token;
    try{await editor.query('update public.restaurant_insight_reports set store_url=$1 where id=$2',['https://unknown.invalid/no-approval',laterId]);await editor.query('commit');}
    catch(e){await editor.query('rollback');if(e.code!=='40001')throw e;}
  });
  check(await scalar(c,`select not s.question_enabled or r.store_url=$1 from public.restaurant_insight_report_shares s join public.restaurant_insight_reports r on r.id=s.report_id where s.token=$2`,[catalog[0].url,laterToken]),'no stale paid link after fixed-snapshot editor');
  await service(legacy,owner,laterId,'revoke',null);
  const editId=await report(c), editToken=crypto.randomBytes(32).toString('hex');
  async function changeUrl(url){await c.query('update public.restaurant_insight_reports set store_url=$1 where id=$2',[url,editId]);}
  await changeUrl(catalog[0].url);
  // Direct trusted INSERT has the same resolver as the owner opt-in RPC.
  const direct=await session('service_role',s=>scalar(s,`insert into public.restaurant_insight_report_shares(report_id,token,question_enabled) values($1,$2,true) returning question_store_url`,[editId,editToken]));
  check(direct===catalog[0].url,'direct issuance derives identity from the saved source');
  const editGrant=await getGrant(editToken);
  await changeUrl(catalog[1].tabelogUrl);
  check(await scalar(c,`select ris_share_gate.store_key(question_store_url) from public.restaurant_insight_report_shares where report_id=$1 and question_enabled`,[editId])===await key(catalog[1].url),'edit to a different resolved store updates active branch');
  await changeUrl('https://not-identified.invalid');
  check((await service(gated,editToken,editGrant)).questionEnabled===false,'unresolved edit retains the token and its read-only projection');
  status(await reserveOne(editToken,editGrant),'denied');await changeUrl(catalog[0].url);
  check(!(await issue(editId)).questionEnabled,'later resolution does not silently reactivate questions');
  await service(legacy,owner,editId,'revoke',null);await issue(editId);
  await c.query('update public.restaurant_insight_reports set store_url=$1,deleted_at=now() where id=$2',[catalog[1].url,editId]);
  check(await scalar(c,'select count(*)::int from public.restaurant_insight_report_shares where report_id=$1',[editId])===0,'simultaneous URL edit and trash revokes link');
  const raceId=crypto.randomUUID();const duo=await Promise.all([reserveOne(a.t,a.g,raceId),reserveOne(a.t,a.g,raceId)]);
  const ok=duo.find(x=>x.status==='ok');check(ok?.userId===owner && ok.reportId===a.id && Object.keys(ok).length===3 && duo.filter(x=>x.status==='duplicate' && Object.keys(x).length===1).length===1,'concurrent idempotent reservation and exact subject');
  const mix=await Promise.all(Array.from({length:10},(_,i)=>{const r=i%2?a:alias;return reserveOne(r.t,r.g);}));
  check(mix.filter(x=>x.status==='ok').length===9 && mix.filter(x=>x.status==='limited').length===1,'one active store across owners, two active links; no read-only/unshared increase');
  // Wait for the actual blocker PID, not an elapsed-time guess. Bounded by the RPC lock timeout.
  async function blocked(writerSql,writerArgs,waiter,finish='commit'){
    return session(null,async w=>{await w.query('begin');try{await w.query(writerSql,writerArgs);
      const pid=await scalar(w,'select pg_backend_pid()');return await session(null,async r=>{
        const rpid=await scalar(r,'select pg_backend_pid()');const result=waiter(r);
        let seen=false;const deadline=Date.now()+1200;while(Date.now()<deadline&&!seen){seen=await scalar(c,'select $1::int=any(pg_blocking_pids($2))',[pid,rpid]);if(!seen)await new Promise(done=>setTimeout(done,10));}
        await w.query(finish);const answer=await result;check(seen,'observed exact writer blocking reader');return answer;});
    }finally{await w.query('rollback');}});
  }
  const afterId=await report(c), afterToken=crypto.randomBytes(32).toString('hex');secrets.push(afterToken);
  const coexist=await blocked(`select ${legacy}($1,$2,'create',$3)`,[owner,afterId,afterToken],async r=>{await r.query('set role authenticated');await r.query("select set_config('request.jwt.claim.sub',$1,false)",[owner]);return scalar(r,`select ${create}($1)`,[afterId]);});
  check(coexist.token===afterToken && !coexist.questionEnabled && await service(read,afterToken)===null,'legacy issuance racing opt-in never upgrades read-only; anonymous GET still closed');
  const afterGrant=await getGrant(afterToken);status(await reserveOne(afterToken,afterGrant),'denied');
  const grande=catalog.find(s=>s.name==='マルゴ グランデ'), yotsuya=catalog.find(s=>s.name==='マルゴ 四谷');
  const b=await make(grande.url,'A');
  const lessUsed=await scalar(c,"select count(*)::int from ris_share_gate.reservations where link_digest=extensions.digest($1,'sha256')",[a.t])<10?a:alias;
  const shrinking=await blocked(`select ${legacy}($1,$2,'revoke',null)`,[owner,b.id],async r=>{await r.query('set role service_role');return scalar(r,`select ${reserve}($1,$2,$3)`,[lessUsed.t,lessUsed.g,crypto.randomUUID()]);});
  status(shrinking,'limited');check(await service(gated,b.t,b.g)===null,'held unrelated store removal reflected after wait');
  b.t=(await issue(b.id)).token;b.g=await getGrant(b.t);
  const listing=await make(grande.tabelogUrl,'Listing',stranger);
  const more=await Promise.all(Array.from({length:12},()=>reserveOne(b.t,b.g)));
  check(more.filter(x=>x.status==='ok').length===10 && more.filter(x=>x.status==='limited').length===2,'adding distinct branch increases cap; concurrent per-link guard');
  status(await reserveOne(listing.t,listing.g),'limited'); // distinct link, same physical branch
  await service(legacy,stranger,listing.id,'revoke',null);
  await service(legacy,owner,b.id,'revoke',null);check(await service(gated,b.t,b.g)===null,'revoke invalidates read');status(await reserveOne(b.t,b.g),'denied');status(await reserveOne(a.t,a.g),'limited');
  const re=await issue(b.id); check(re.token!==b.t,'revoked token replaced');const g=await getGrant(re.token);check(await service(gated,re.token,b.g)===null,'old grant not reusable on replacement');status(await reserveOne(re.token,g),'limited');
  const d=await make(yotsuya.url);const rich=await reserveOne(d.t,d.g);check(rich.status==='ok','different catalog branch on the same official host adds capacity');
  await c.query('update public.restaurant_insight_reports set deleted_at=now() where id=$1',[d.id]);check(await issue(d.id)===null && await service(gated,d.t,d.g)===null,'trash denies read/issue after trigger');status(await reserveOne(a.t,a.g),'limited');
  await c.query('update public.restaurant_insight_reports set deleted_at=null where id=$1',[d.id]);check(await service(gated,d.t,d.g)===null,'restore does not reactivate');
  const probe=await make('https://other.invalid');await c.query("update ris_share_gate.open_grants set expires_at=clock_timestamp()-interval '1 second' where grant_digest=extensions.digest($1,'sha256')",[probe.g]);check(await service(gated,probe.t,probe.g)===null,'expired grant cannot read');status(await reserveOne(probe.t,probe.g),'denied');
  const previous=await getGrant(probe.t);const changed=crypto.randomBytes(18).toString('hex');secrets.push(changed);await setVerifier(changed);check(await service(gated,probe.t,previous)===null,'Vault rotation revokes existing reads');status(await reserveOne(probe.t,previous),'denied');status(await service(open,probe.t,pass),'denied');const current=await getGrant(probe.t,changed);check((await service(gated,probe.t,current)).report==='test report','can reopen after rotation');
  await c.query("update ris_share_gate.reservations set jst_day=(clock_timestamp() at time zone 'Asia/Tokyo')::date-1");const fresh=await reserveOne(probe.t,current);check(fresh.status==='ok','new JST day resets both budgets');status(await reserveOne(probe.t,current,raceId),'duplicate');
  check(await scalar(c,"select count(*)::int from ris_share_gate.reservations where jst_day=(clock_timestamp() at time zone 'Asia/Tokyo')::date")===1,'new receipt on server JST day');
  await c.query("update ris_share_gate.reservations set jst_day=(clock_timestamp() at time zone 'Asia/Tokyo')::date-7;select ris_share_gate.prune()");check(await scalar(c,'select count(*)::int from ris_share_gate.reservations')===0,'retention bounded to seven JST days');
  const large=[];for(let i=0;i<5;i++){const id=await report(c);await c.query('update public.restaurant_insight_reports set store_url=$1 where id=$2',['https://chain.invalid/extra/'+i,id]);const {token:t}=await issue(id);large.push({t,g:await getGrant(t,changed)});}
  for(const link of large){const batch=await Promise.all(Array.from({length:11},()=>reserveOne(link.t,link.g)));check(batch.filter(v=>v.status==='ok').length===10 && batch.filter(v=>v.status==='limited').length===1,'per-link bound independently of global headroom');}
  check(await scalar(c,'select count(*)::int from ris_share_gate.reservations')===50,'five distinct active stores can consume fifty reservations');
  const history=await scalar(c,"select array_agg(attname::text order by attnum) from pg_attribute where attrelid='ris_share_gate.reservations'::regclass and attnum>0 and not attisdropped");check(history.join(',')==='request_id,jst_day,link_digest','minimal persistent reservation fields');
  await session('service_role',async s=>{await s.query('begin isolation level repeatable read');try{check(await scalar(s,`select ${gated}($1,$2)`,[probe.t,current])===null,'stale isolation cannot read');status(await scalar(s,`select ${reserve}($1,$2,$3)`,[probe.t,current,crypto.randomUUID()]),'unavailable');}finally{await s.query('rollback');}});
  // Seed previous attempts at the edge of the real window to avoid timing 40 slow crypt calls.
  const seed=async(t,n)=>c.query(`insert into ris_share_gate.open_attempts as a values(date_bin(interval '10 minutes',clock_timestamp(),timestamptz '2000-01-01 00:00+00'),case when $1::text is null then ''::bytea else extensions.digest($1,'sha256') end,$2) on conflict(bucket,link_digest) do update set attempts=excluded.attempts`,[t,n]);
  await seed(probe.t,7);await seed(null,37);status(await service(open,probe.t,pass),'denied');status(await service(open,probe.t,changed),'limited');
  await seed(null,39);status(await service(open,a.t,pass),'denied');status(await service(open,alias.t,changed),'limited');
  check((await reserveOne(probe.t,current)).status==='ok','password throttle independent of valid-grant paid reservation');
  // An unavailable verifier would otherwise fail before bcrypt. Limited proves this gate precedes both.
  await c.query('delete from vault.fixture_secret');status(await service(open,alias.t,changed),'limited');check(await service(gated,probe.t,current)===null,'missing verifier invalidates reads');status(await reserveOne(probe.t,current),'unavailable');
  const log=fs.readFileSync(path.join(scratch,'pg.log'),'utf8');check(secrets.every(x=>!log.includes(x)),'no fixture passwords, link tokens or grants in server logs');
}
async function main(){let started=false;try{
  pg('initdb',['-D',data,'--auth-local=trust','--auth-host=reject','-U','postgres','--encoding=UTF8','--no-locale']);
  pg('pg_ctl',['-D',data,'-l',path.join(scratch,'pg.log'),'-w','-o',"-k . -c listen_addresses='' -c log_statement=none -c log_min_error_statement=panic -c log_parameter_max_length=0 -c log_parameter_max_length_on_error=0 -c log_min_messages=panic -c statement_timeout=8000",'start']);started=true;
  process.chdir(data);await session(null,test);console.log(`PASS: ${checks} isolated DB assertions`);
}finally{if(started)pg('pg_ctl',['-D',data,'-m','immediate','-w','stop']);process.chdir(__dirname);fs.rmSync(scratch,{recursive:true,force:true});}}
main().catch(e=>{console.error('FAIL:',e.code || e.message);process.exitCode=1;});
