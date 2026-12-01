-- Question-only supplemental context. An enabled child link does not authorize
-- exposing the originals: each direct parent needs its own active question-
-- enabled link, same owner and verified branch, and positive durable lineage.
-- Do not follow any other IDs (including prior social baselines and Hermes HTML).
create function public.restaurant_insight_question_history(p_token text, p_grant text, p_request_id uuid)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare answer jsonb;
begin
  if pg_catalog.current_setting('transaction_isolation') not in ('read committed','read uncommitted')
     or p_request_id is null or p_token is null or p_grant is null
     or pg_catalog.octet_length(p_token)<>64 or pg_catalog.octet_length(p_grant)<>64 then
    return '{"status":"denied"}';
  end if;
  with shared as materialized (
    select r.id,r.user_id,r.created_at,r.source,r.source_report_ids,ris_share_gate.store_key(s.question_store_url) as branch
    from ris_share_gate.open_grants g
    join public.restaurant_insight_report_shares s on s.report_id=g.report_id
    join public.restaurant_insight_reports r on r.id=s.report_id
    join ris_share_gate.verifier() v on v.version=g.verifier_version
    join ris_share_gate.reservations q on q.request_id=p_request_id and q.link_digest=g.link_digest
    where s.token=p_token and s.question_enabled and r.deleted_at is null and r.source in ('insight_studio','gourmet_checker','merged')
      and g.link_digest=extensions.digest(p_token,'sha256') and g.grant_digest=extensions.digest(p_grant,'sha256')
      and g.expires_at>pg_catalog.clock_timestamp()
      and q.jst_day between (pg_catalog.clock_timestamp() at time zone 'Asia/Tokyo')::date-1
                        and (pg_catalog.clock_timestamp() at time zone 'Asia/Tokyo')::date
      and ris_share_gate.store_key(s.question_store_url)=ris_share_gate.store_key(r.store_url)
  ), candidates as materialized (
    select distinct p.id,p.created_at,p.report,p.agents,p.run_id,p.user_id,run.input,run.finished_at
    from shared r cross join lateral unnest(r.source_report_ids) as lineage(parent_id)
    join public.restaurant_insight_reports p on p.id=lineage.parent_id
    join public.restaurant_insight_report_shares s on s.report_id=p.id and s.question_enabled
    join public.restaurant_insight_runs run on run.id=p.run_id and run.user_id=p.user_id
    where r.source='merged' and p.user_id=r.user_id and p.id<>r.id and p.deleted_at is null and p.created_at<r.created_at
      and p.source='insight_studio' and p.source_report_ids is null
      and ris_share_gate.store_key(s.question_store_url)=r.branch and ris_share_gate.store_key(p.store_url)=r.branch
      and pg_catalog.octet_length(p.report) between 2 and 47000
      -- Require the current writer's explicit empty pair. Missing/legacy evidence,
      -- research focus, nonempty references and unknown input keys do not qualify.
      and run.status='done' and run.finished_at is not null and run.report_deleted_at is null
      and run.error_code is null and run.error_message is null
      and run.input - array['storeName','storeUrl','groupName','selectedSites','referencePrompt','referenceFilesUsed']='{}'::jsonb
      and pg_catalog.jsonb_typeof(run.input->'storeName')='string'
      and pg_catalog.char_length(run.input->>'storeName') between 1 and 120
      and pg_catalog.jsonb_typeof(run.input->'storeUrl')='string'
      and ris_share_gate.store_key(run.input->>'storeUrl')=r.branch
      and (run.input->'groupName'='null'::jsonb or (pg_catalog.jsonb_typeof(run.input->'groupName')='string'
        and pg_catalog.char_length(run.input->>'groupName') between 1 and 120))
      and (case when pg_catalog.jsonb_typeof(run.input->'selectedSites')='array'
                then pg_catalog.jsonb_array_length(run.input->'selectedSites') end) between 1 and 12
      and not exists (select from pg_catalog.jsonb_array_elements(case when pg_catalog.jsonb_typeof(run.input->'selectedSites')='array'
            then run.input->'selectedSites' else '[]'::jsonb end) as targets(site)
        where case when pg_catalog.jsonb_typeof(site)='object' then site - array['id','name','url']<>'{}'::jsonb
          or pg_catalog.jsonb_typeof(site->'id') is distinct from 'string'
          or pg_catalog.jsonb_typeof(site->'name') is distinct from 'string'
          or pg_catalog.jsonb_typeof(site->'url') is distinct from 'string'
          else true end)
      and run.input->'referencePrompt'='""'::jsonb and run.input->'referenceFilesUsed'='[]'::jsonb
  ), parsed as materialized (
    select candidates.*,
      case when pg_catalog.pg_input_is_valid(report,'jsonb') then report::jsonb end as doc
    from candidates
  ), allowed as (
    select p.id,p.created_at,p.report from parsed p
    where (case when pg_catalog.jsonb_typeof(doc)='object' then doc - array[
      'overallAssessment','keyMessage','detailedReport','keyFindings','strengths','limitations','actionPlan','researchCoverage',
      'detailSections','productInventory','qualityGate','originalProductInventory','claimReviews','productReviews']='{}'::jsonb
      else false end) and pg_catalog.jsonb_typeof(doc->'keyFindings')='array'
      and (not (doc ? 'researchCoverage') or pg_catalog.jsonb_typeof(doc->'researchCoverage')='array')
      and not exists (select from pg_catalog.jsonb_array_elements(case when pg_catalog.jsonb_typeof(doc->'researchCoverage')='array'
            then doc->'researchCoverage' else '[]'::jsonb end) c where c->>'targetId'='mimiyori_internal')
      and exists (
        select from public.restaurant_insight_jobs syn
        cross join lateral (values (syn.output->'report_row',syn.output->'synthesisDraft',syn.output->'sourceRecovery'))
          as w(saved,draft,verification)
        cross join lateral (values (syn.output - array['report_row','synthesisDraft','sourceRecovery','synthesisComplete',
          'backgroundSynthesisPending','requiredReportVersion'])) as checkpoint(progress)
        join public.restaurant_insight_cost_events sr on sr.job_id=syn.id and sr.id::text=draft->>'costId'
        where syn.run_id=p.run_id and syn.job_key='synthesis' and syn.status='done' and syn.attempts=1
          and syn.started_at is not null and syn.finished_at=p.finished_at and syn.error_message is null
          and syn.lease_token is null and syn.lease_until is null and syn.dispatch_token_hash is null
          -- checkpoint_job and finish_job shallow-merge: an active snapshot can survive
          -- completion. Accept no residuals, or exactly the writer's first-response family.
          and (progress='{}'::jsonb or (
            progress - array['text','sources','toolSources','costId','provider','responseId','responseStatus','partial']='{}'::jsonb
            and syn.output->'requiredReportVersion'='3'::jsonb and progress->'partial'='true'::jsonb
            and progress->'provider'='"OpenAI"'::jsonb and progress->>'responseStatus' in ('queued','in_progress')
            and progress->'costId'=pg_catalog.to_jsonb(sr.id) and progress->'responseId'=draft->'responseId'
            and pg_catalog.jsonb_typeof(progress->'text')='string' and pg_catalog.btrim(progress->>'text')<>''
            and pg_catalog.starts_with((draft->>'text') collate pg_catalog."C",progress->>'text')
            and case when pg_catalog.jsonb_typeof(progress->'toolSources')='array' and pg_catalog.jsonb_typeof(progress->'sources')='array'
              and pg_catalog.jsonb_typeof(draft->'toolSources')='array' then (
              -- sourceUrls: tools first, then citations in the visible prefix, trimmed and deduplicated.
              -- Compare exact URL strings; never equate different paths on the same host. Only
              -- accept credential-free DNS URLs with unambiguous spellings and final corroboration.
              with tools as (select value collate pg_catalog."C" as url,ordinality as n from pg_catalog.jsonb_array_elements_text(progress->'toolSources') with ordinality),
              urls as (select url,n from tools union all
                select pg_catalog.rtrim(m[1],'`.,;!?。、'),ordinality+pg_catalog.jsonb_array_length(progress->'toolSources')
                from pg_catalog.regexp_matches((progress->>'text') collate pg_catalog."C",'https?://[^\s<>"`\\\[\]（）)。、。「」『』【】〈〉《》［］｛｝／]+','g') with ordinality as matches(m,ordinality)),
              distinct_urls as (select url,min(n) as first_seen from urls group by url)
              select progress->'sources'=coalesce((select pg_catalog.jsonb_agg(url order by first_seen) from distinct_urls),'[]'::jsonb)
                and (select count(*)=count(distinct url) from tools)
                and not exists (select from tools where not ((draft->'toolSources') ? url))
                -- Final-only references are not sent and are not checkpoint evidence. Validate their type, not their spelling.
                and not exists (select from pg_catalog.jsonb_array_elements(draft->'toolSources') f(url) where pg_catalog.jsonb_typeof(f.url)<>'string')
                and not exists (select from distinct_urls where url is null or url<>pg_catalog.rtrim(url,'`.,;!?。、')
                  or pg_catalog.split_part(pg_catalog.split_part(url,'?',1),'#',1) ~* '/(\.|%2e){1,2}(/|$)'
                  or url collate pg_catalog."C" !~
                  '^https?://([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?(/([A-Za-z0-9._~!$&''()*+,;=:@/?#-]|%[0-9A-Fa-f]{2})*)?$'
                )
                and not exists (select from distinct_urls where not ((draft->'toolSources') ? url or coalesce(pg_catalog.jsonb_typeof(saved->'report_sources')='array' and (saved->'report_sources') ? url,false)
                    or coalesce(pg_catalog.jsonb_typeof(saved->'critique_sources')='array' and (saved->'critique_sources') ? url,false)))
            ) else false end
          ))
          and syn.output @> '{"synthesisComplete":true,"backgroundSynthesisPending":false}'::jsonb
          and (not (syn.output ? 'requiredReportVersion') or syn.output->'requiredReportVersion'='3'::jsonb)
          and not exists (select from public.restaurant_insight_synthesis_regenerations a where a.job_id=syn.id)
          and case when pg_catalog.jsonb_typeof(saved)='object' then saved - array[
            'store_name','store_url','group_name','selected_sites','agents','critique','critique_sources','report','report_sources']='{}'::jsonb else false end
          and saved->'store_name'=p.input->'storeName' and saved->'store_url'=p.input->'storeUrl'
          and saved->'group_name'=p.input->'groupName' and saved->'selected_sites'=p.input->'selectedSites'
          and pg_catalog.jsonb_typeof(saved->'report')='string'
          and (saved->>'report') collate pg_catalog."C"=p.report collate pg_catalog."C"
          and saved->'agents'=p.agents
          and (case when pg_catalog.jsonb_typeof(saved->'agents')='array' then pg_catalog.jsonb_array_length(saved->'agents') end)=3
          and saved#>'{agents,2}' @> '{"id":"social","provider":"xAI Grok","status":"done"}'::jsonb
          and (case when pg_catalog.jsonb_typeof(saved#>'{agents,2,researchUpdates}')='array'
            then pg_catalog.jsonb_array_length(saved#>'{agents,2,researchUpdates}') end)=2
          and case when pg_catalog.jsonb_typeof(draft)='object' then draft - array[
            'version','requiredReportVersion','text','toolSources','costId','responseId','responseStatus']='{}'::jsonb else false end
          and draft @> '{"version":1,"requiredReportVersion":3,"responseStatus":"completed"}'::jsonb
          and pg_catalog.jsonb_typeof(draft->'text')='string' and pg_catalog.btrim(draft->>'text')<>''
          and pg_catalog.jsonb_typeof(draft->'toolSources')='array'
          and draft->>'responseId' ~ '^resp_[a-zA-Z0-9_-]{1,180}$'
          and case when pg_catalog.jsonb_typeof(verification)='object' then verification - array[
            'version','status','originalSha256','costId','additionalGenerations','corrections','checkedAt','courseDetailVerification']='{}'::jsonb else false end
          and verification @> '{"version":1,"additionalGenerations":0}'::jsonb
          and verification->>'status' in ('unchanged','recovered')
          and pg_catalog.jsonb_typeof(verification->'corrections')='array'
          and verification->'costId'=draft->'costId'
          and verification->>'originalSha256'=pg_catalog.encode(extensions.digest(draft->>'text','sha256'),'hex')
          and p.doc#>'{qualityGate,version}'='3'::jsonb
          and pg_catalog.jsonb_typeof(verification->'checkedAt')='string'
          and p.doc#>'{qualityGate,checkedAt}'=verification->'checkedAt'
          and sr.user_id=p.user_id and sr.run_id=p.run_id and sr.report_id=p.id and sr.attempt_number=1
          and sr.provider='OpenAI' and sr.operation='fact_check_synthesis' and sr.request_status='succeeded'
          and sr.request_metadata @> '{"synthesis_background":true,"request_phase":"finished","response_status":"completed"}'::jsonb
          and sr.request_metadata->'provider_response_id'=draft->'responseId'
          and not (sr.request_metadata ?| array['regeneration_id','synthesis_continuation_of'])
          and not exists (select from public.restaurant_insight_cost_events other where other.job_id=syn.id and other.id<>sr.id)
          and 4=(
            -- Each worker job must itself be on its first claim. Full mode on a
            -- retry can still consume the previous checkpoint via executeJob.previous.
            select count(*) from public.restaurant_insight_jobs j
            join public.restaurant_insight_cost_events rc on rc.job_id=j.id and rc.id::text=j.output->>'costId'
            cross join lateral (values (j.output->'reuse',rc.request_metadata)) as ev(reuse,meter)
            where j.run_id=p.run_id and j.job_key in ('market','gourmet','social_recent','social_history')
              and j.status='done' and j.attempts=1 and j.started_at is not null
              and j.finished_at<=syn.started_at and j.error_message is null
              and j.lease_token is null and j.lease_until is null and j.dispatch_token_hash is null
              and j.output @> '{"status":"done","partial":false}'::jsonb
              and pg_catalog.jsonb_typeof(j.output->'text')='string'
              and pg_catalog.jsonb_typeof(j.output->'sources')='array'
              and rc.user_id=p.user_id and rc.run_id=p.run_id and rc.report_id=p.id and rc.attempt_number=1
              and rc.request_status='succeeded' and meter->'request_phase'='"finished"'::jsonb
              and meter->'provider_response_id'=j.output->'responseId'
              and not (meter ?| array['regeneration_id','synthesis_continuation_of'])
              and not exists (select from public.restaurant_insight_cost_events other where other.job_id=j.id and other.id<>rc.id)
              and case j.job_key
                when 'market' then rc.provider='OpenAI' and rc.operation='market_research' and saved#>'{agents,0}'=j.output
                when 'gourmet' then rc.provider='Google Gemini' and rc.operation='gourmet_research'
                  -- Only the direct-page receipts are redacted in finalizeSynthesis.
                  and case when pg_catalog.jsonb_typeof(saved#>'{agents,1}')='object'
                    then (saved#>'{agents,1}')-'directPages'=j.output-'directPages' else false end
                else rc.provider='xAI' and rc.operation=j.job_key
                  and j.output @> '{"id":"social","provider":"xAI Grok","researchComplete":true,"responseStatus":"completed"}'::jsonb
                  and j.output - array['id','provider','status','text','sources','toolSources','partial','costId',
                    'xSearchPerformed','responseId','responseStatus','researchComplete','reuse']='{}'::jsonb
                  -- reuseInfo() v1 full, with no baseline IDs, audit, fallback, retained
                  -- sources or unknown keys. Require both actual usage receipts to agree.
                  and reuse=pg_catalog.jsonb_build_object('version',1,'mode','full','reason','no_eligible_baseline',
                    'updatedAt',reuse->'updatedAt','fullResearchAt',reuse->'updatedAt','toDate',reuse->'toDate',
                    'retainedSources',0,'addedSources',case when pg_catalog.jsonb_typeof(j.output->'sources')='array'
                      then pg_catalog.jsonb_array_length(j.output->'sources') end) ||
                    case when j.job_key='social_recent' then pg_catalog.jsonb_build_object('fromDate',reuse->'fromDate') else '{}'::jsonb end
                  and reuse->>'updatedAt' ~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$'
                  and pg_catalog.pg_input_is_valid(reuse->>'updatedAt','timestamptz')
                  and reuse->>'toDate' ~ '^\d{4}-\d{2}-\d{2}$' and pg_catalog.pg_input_is_valid(reuse->>'toDate','date')
                  and (j.job_key='social_history' or (reuse->>'fromDate' ~ '^\d{4}-\d{2}-\d{2}$'
                    and pg_catalog.pg_input_is_valid(reuse->>'fromDate','date')))
                  and reuse=case j.job_key when 'social_recent' then saved#>'{agents,2,researchUpdates,0}'
                    else saved#>'{agents,2,researchUpdates,1}' end
                  and meter @> pg_catalog.jsonb_build_object('research_version',1,'research_mode','full',
                    'research_reason','no_eligible_baseline','baseline_report_id',null,'baseline_run_id',null,
                    'full_research_at',reuse->'fullResearchAt','search_from_date',reuse->'fromDate','search_to_date',reuse->'toDate',
                    'response_status','completed')
                  and not (meter ? 'full_fallback_reason')
              end
          )
      )
    order by created_at desc,id limit 4
  )
  -- Classify the root from storage, not model-written fields. No parent lookup for standalone roots.
  select case when source<>'merged' then '{"status":"standalone"}'::jsonb else pg_catalog.jsonb_build_object('status','ok',
    'sources',coalesce((select pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('createdAt',a.created_at,'report',a.report)
       order by a.created_at desc,a.id) from allowed a),'[]'::jsonb),
    'omitted',greatest(coalesce(pg_catalog.cardinality(source_report_ids),0)-(select count(*) from allowed),0)) end
  into answer from shared;
  return coalesce(answer,'{"status":"denied"}');
end;
$$;
revoke all on function public.restaurant_insight_question_history(text,text,uuid) from public,anon,authenticated,service_role;
grant execute on function public.restaurant_insight_question_history(text,text,uuid) to service_role;
