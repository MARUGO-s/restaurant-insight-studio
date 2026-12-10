// Opt-in companion to local_selected_route_pg.cjs. No actual server or external fetch.
// RIS_EDGE_OVERLAY points to the frozen review folder, not to the candidate bundles.
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {createHash} = require('node:crypto');
const path = require('node:path');
const {build} = require('esbuild');
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
async function load(file) {
  // The browser lock can resolve a newer SDK. Use the exact Edge packages from an offline fixture root.
  const deps=require('node:module').createRequire(path.resolve(process.env.RIS_EDGE_DEPS,'fixture.cjs'));
  assert.equal(deps('@supabase/supabase-js/package.json').version,'2.116.0');assert.equal(deps('cheerio/package.json').version,'1.1.2');
  const {outputFiles:[out]}=await build({entryPoints:[file],bundle:true,platform:'node',format:'cjs',write:false,plugins:[{name:'local-sdk',setup(b){
    b.onResolve({filter:/^npm:@supabase\/supabase-js@2\.116\.0$/},()=>({path:deps.resolve('@supabase/supabase-js'),external:true}));
    b.onResolve({filter:/^npm:cheerio@1\.1\.2\/slim$/},()=>({path:deps.resolve('cheerio/slim'),external:true}));
  }}]});
  // Inputs are local checked-in tests/source or a complete SHA-pinned baseline, never request data.
  const Module=require('node:module');const m=new Module(file,module);m.filename=file;m.paths=module.paths;m._compile(out.text,file);return m.exports;
}
async function frozen(root,role,manifestHash){
  const bytes=readFileSync(path.join(root,'manifests',role+'-baseline.json'));assert.equal(sha(bytes),manifestHash);
  const entries=Object.entries(JSON.parse(bytes));
  const base=path.join(root,'baseline',role);
  for(const [f,hash] of entries) assert.equal(sha(readFileSync(path.join(base,f))),hash,f);
  const [core]=entries.filter(([f])=>f.endsWith('/restaurant-analysis/core.ts'));return load(path.join(base,core[0]));
}
module.exports=async function matrix({db,one,owner,a,b,h,normal,root}) {
  const [oldApi,oldWorker,current,fixture]=await Promise.all([
    frozen(root,'restaurant-analysis','9f35d2dce354963f29f33da4c7336a525f044c222ad369904087acfebd504f6c'),
    frozen(root,'restaurant-analysis-worker','a0b4bccea7827beaab01b6792c6b69f8da8a4aee4ff00721ab0077387a72c5dd'),
    load(path.join(__dirname,'../functions/restaurant-analysis/core.ts')),load(path.join(__dirname,'report_quality_fixture.ts'))]);
  const contract='merge_selected_hermes_v1', {mode,...clientFields}=normal, selected={...clientFields,action:contract,hermesReportIds:[h]};
  const oldFetch=globalThis.fetch,oldDeno=globalThis.Deno,oldRuntime=globalThis.EdgeRuntime;
  const routes=[],paid=[],background=[],unexpected=[];
  const env={SUPABASE_URL:'https://fixture.invalid',SUPABASE_PUBLISHABLE_KEYS:'{}',SUPABASE_ANON_KEY:'fixture-anon',SUPABASE_SERVICE_ROLE_KEY:'fixture-service',OPENAI_API_KEY:'fixture'};
  const post=body=>new Request('https://edge.invalid',{method:'POST',headers:{Authorization:'Bearer fixture-user'},body:JSON.stringify(body)});
  const signatures={queue_selected_hermes_v1:['p_user_id','p_input'],queue_merge_run:['p_user_id','p_input'],dispatch_jobs:[],claim_job:['p_job_id','p_dispatch_token'],claim_selected_hermes_v1:['p_job_id','p_dispatch_token'],selected_hermes_source:['p_job_id','p_lease_token','p_report_id'],checkpoint_job:['p_job_id','p_lease_token','p_output'],finish_job:['p_job_id','p_lease_token','p_output','p_error','p_retryable']};
  function install(){
    globalThis.Deno={env:{get:k=>env[k]}};globalThis.EdgeRuntime={waitUntil:p=>background.push(p)};
    globalThis.fetch=async(to,init)=>{
      const u=new URL(String(to));const name=u.pathname.split('/').pop();routes.push(name);
      if(u.origin==='https://api.openai.com' && u.pathname==='/v1/responses') {
        paid.push(JSON.parse(init.body));return Response.json({id:'resp_fixture',status:'completed',model:'gpt-6.2-astra',output:[{type:'message',content:[{type:'output_text',text:JSON.stringify({critique:'合成応答',report:fixture.qualityReport()})}]}]});
      }
      assert.equal(u.origin,env.SUPABASE_URL);
      if(u.pathname==='/auth/v1/user')return Response.json({id:owner});
      if(u.pathname.startsWith('/rest/v1/rpc/')) {
        const short=name.replace(/^restaurant_insight_/,'');assert.ok(Object.hasOwn(signatures,short),short);
        const args=JSON.parse(init.body||'{}'),keys=signatures[short];assert.deepEqual(Object.keys(args).sort(),[...keys].sort());
        await db.exec('set role service_role');
        try{return Response.json((await one(`select public.restaurant_insight_${short}(${keys.map((_,i)=>'$'+(i+1)).join(',')}) v`,keys.map(k=>args[k]))).v);}
        catch(e){return Response.json({message:e.message,code:e.code},{status:400});}
        finally{await db.exec('reset role');}
      }
      if(name==='restaurant_insight_reports' && (init.method||'GET')==='GET') {
        const ids=u.searchParams.get('id');assert.ok(ids?.startsWith('in.('));const wanted=ids.slice(4,-1).split(',');return Response.json((await db.query('select * from public.restaurant_insight_reports where id=any($1::uuid[])',[wanted])).rows);
      }
      if(name==='restaurant_insight_hermes_reports') {
        assert.equal(u.searchParams.get('select'),'id,owner_id,store_slug,store_name,report_date,revision');assert.equal(u.searchParams.get('owner_id'),'eq.'+owner);assert.equal(u.searchParams.get('id'),`in.(${h})`);
        return Response.json((await db.query('select id,owner_id,store_slug,store_name,report_date::text as report_date,revision from public.restaurant_insight_hermes_reports where id=$1 and owner_id=$2',[h,owner])).rows);
      }
      if(['restaurant_insight_reference_files','restaurant_insight_cost_events'].includes(name))return Response.json([]);
      unexpected.push(name);throw Error('Unexpected fixture path: '+name);
    };
  }
  function restore(){globalThis.fetch=oldFetch;globalThis.Deno=oldDeno;globalThis.EdgeRuntime=oldRuntime;}
  async function ordinaryMatrix(phase){
    for(const api of [oldApi,current]) for(const worker of [oldWorker,current]) {
      await db.exec('begin');routes.length=paid.length=background.length=0;
      try {
        const started=await api.handleApi(post({...normal,action:'merge_reports'}));const receipt=await started.json();assert.equal(started.status,202,JSON.stringify(receipt));
        const {body}=await one('select body from net.fixture_dispatch order by seq desc limit 1');assert.deepEqual(Object.keys(body).sort(),['dispatchToken','jobId']);
        assert.equal((await worker.handleWorker(post(body))).status,202);await Promise.all(background);
        const job=await one('select status,error_message from public.restaurant_insight_jobs where id=$1',[body.jobId]);assert.equal(job.status,'done',JSON.stringify({job,routes}));
        assert.equal(paid.length,1);assert.ok(!routes.includes('restaurant_insight_selected_hermes_source'));
        const saved=await one('select source_report_ids,report from public.restaurant_insight_reports where run_id=$1',[receipt.runId]);assert.deepEqual(saved.source_report_ids,[a,b]);assert.ok(!('hermesReportIds' in JSON.parse(saved.report).merge));
      } finally {await db.exec('rollback');}
    }
    routes.length=paid.length=background.length=0;console.log(`PASS ordinary 2-input merge: old/current API × old/current worker on ${phase} DB (4 complete saves/readbacks, rolled back)`);
  }
  return {
    async before(phase){install();try {
      const old=await oldApi.handleApi(post(selected));assert.equal(old.status,400);assert.match((await old.json()).error,/利用できない操作/);assert.deepEqual(routes,['user']);
      routes.length=0;assert.equal((await current.handleApi(post({...selected,action:'merge_reports'}))).status,400);assert.deepEqual(routes,['user']);
      for(const ids of [[],null,undefined]){routes.length=0;assert.equal((await current.handleApi(post({...selected,hermesReportIds:ids}))).status,400);assert.deepEqual(routes,['user']);}
      routes.length=0;const missing=await current.handleApi(post(selected));assert.equal(missing.status,400);assert.equal(routes.at(-1),'restaurant_insight_queue_selected_hermes_v1',JSON.stringify({response:await missing.json(),routes}));assert.ok(!routes.includes('restaurant_insight_queue_merge_run'));
      assert.equal((await one('select count(*)::int n from public.restaurant_insight_runs')).n,0);assert.deepEqual(paid,[]);assert.deepEqual(unexpected,[]);
      console.log('PASS mixed Edge: v63 API denies selected action after auth only; current API rejects wrong/empty action; DB without dedicated RPC cannot enqueue or fall back (2 ordinary + 1 weekly)');
      await ordinaryMatrix(phase);
    }finally{restore();}},
    async after(){install();try{
      routes.length=0;const accepted=await current.handleApi(post(selected));const receipt=await accepted.json();assert.equal(accepted.status,202,JSON.stringify(receipt));
      const {body:d}=await one('select body from net.fixture_dispatch order by seq desc limit 1');
      routes.length=0;assert.equal((await oldWorker.handleWorker(post(d))).status,409);assert.deepEqual(routes,['restaurant_insight_claim_job']);assert.equal(background.length,0);assert.deepEqual(paid,[]);
      for(const bad of [{...d,contract:undefined},{...d,contract:'unknown-version'}])assert.equal((await current.handleWorker(post(bad))).status,409);
      assert.deepEqual(await one('select status,attempts from public.restaurant_insight_jobs where id=$1',[d.jobId]),{status:'pending',attempts:0});
      // Even a mistakenly supplied already-claimed selected job is unknown to the frozen v44 executor.
      const finishes=[];const offlineDb={rpc(name,args){finishes.push({name,args});return Promise.resolve({data:true,error:null});},from(name){throw Error('Unexpected source read: '+name);}};
      await oldWorker.executeJob(offlineDb,{id:d.jobId,job_key:contract,output:{},attempts:1,lease_token:'fixture'},{id:receipt.runId,user_id:owner,input:{...normal,hermesReportIds:[h],mergeContract:contract}});
      assert.match(finishes[0].args.p_error,/不明な工程/);assert.equal(finishes[0].args.p_output,null);assert.deepEqual(paid,[]);
      for(const [job_key,input] of [['merge_reports',{...normal,hermesReportIds:[h]}],['market',{...normal,hermesReportIds:[h]}],[contract,normal]]) {
        finishes.length=0;await current.executeJob(offlineDb,{id:d.jobId,job_key,output:{},attempts:1,lease_token:'fixture'},{id:receipt.runId,user_id:owner,input});
        assert.match(finishes[0].args.p_error,/選択原本と統合工程の形式/);assert.equal(finishes[0].args.p_output,null);assert.deepEqual(paid,[]);
      }
      assert.equal((await current.handleWorker(post(d))).status,202);assert.equal(background.length,1);await Promise.all(background);
      const j=await one('select status,error_message from public.restaurant_insight_jobs where id=$1',[d.jobId]);assert.equal(j.status,'done',JSON.stringify({j,routes,unexpected}));
      assert.equal(paid.length,1);assert.ok(paid[0].input.includes(h));assert.ok(paid[0].input.includes('週次テスト本文'));
      const saved=await one('select source_report_ids,report from public.restaurant_insight_reports where run_id=$1',[receipt.runId]);assert.deepEqual(saved.source_report_ids,[a,b,h]);assert.deepEqual(JSON.parse(saved.report).merge.hermesReportIds,[h]);assert.deepEqual(unexpected,[]);
      console.log('PASS mixed Edge→real SQL: v44 worker 409 / zero attempts, reads, provider calls, saves; forced v44 executor explicitly errors; same dispatch succeeds on current worker, one synthetic provider response, exact persisted 3 sources');
      await ordinaryMatrix('current');
    }finally{restore();}}
  };
};
