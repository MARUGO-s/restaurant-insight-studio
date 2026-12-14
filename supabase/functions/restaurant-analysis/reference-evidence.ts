import { IKYU_REVIEWS, TABELOG_GUIDE, verifyReferencePage } from "./direct-pages.ts";

type Input = { storeUrl: string; storeName: string; selectedSites: { id: string; url: string }[] };
type Origin = { originalHash: string; costId: string | null; responseId: string | null };
type PriorReview = { kind: "prior_review"; url: string; savedAt: string };
type Reference = NonNullable<Awaited<ReturnType<typeof verifyReferencePage>>> | PriorReview;
export type PriorLookup = (url: string) => Promise<PriorReview | null>;

function reviewTarget(missing: string[], observed: string[], input: Input) {
  const site = input.selectedSites.find(s => s.id === "ikyu");
  if (!site || !input.storeName?.trim()) return;
  const reviews = [...new Set(missing.filter(url => IKYU_REVIEWS.test(url)))];
  if (reviews.length !== 1) return;
  const root = IKYU_REVIEWS.exec(reviews[0])![1];
  if (!observed.some(u => u === root || u === root + "/")) return;
  // A search listing is not a restaurant page. Require a single independent store ID.
  if (!site.url || site.url.startsWith("https://restaurant.ikyu.com/spot/")) {
    if (observed.some(u => /^https:\/\/restaurant\.ikyu\.com\/\d{6}\/?$/.test(u) && u !== root && u !== root + "/")) return;
  } else if (site.url !== root && !site.url.startsWith(root + "/")) return;
  return reviews[0];
}

type Context = { costDb: any; userId: string; runId?: string; startedAt?: string };
// A previous authenticated acquisition can establish a review URL, never a new
// visit or current operating conditions. Nothing from the earlier report is copied.
export async function sameDayReview(ctx: Context, input: Input, url: string): Promise<PriorReview | null> {
  const { costDb: db, userId, runId, startedAt } = ctx;
  const start = Date.parse(startedAt ?? "");
  const store = input.selectedSites.find(s => s.id === "tabelog")?.url;
  if (!userId || !runId || !Number.isFinite(start) || !IKYU_REVIEWS.test(url) ||
    !/^https:\/\/tabelog\.com\/[a-z-]+\/A\d{4}\/A\d{6}\/\d{8}\/$/.test(store ?? "")) return null;
  const offset = 9 * 3600_000;
  const midnight = Math.floor((start + offset) / 86400_000) * 86400_000 - offset;
  try {
    const { data, error } = await db.from("restaurant_insight_reports")
      .select("run_id,user_id,store_name,store_url,created_at,deleted_at,selected_sites,report,report_sources")
      .eq("user_id", userId).eq("store_name", input.storeName).eq("store_url", input.storeUrl).is("deleted_at", null)
      .gte("created_at", new Date(midnight).toISOString()).lt("created_at", startedAt)
      .filter("report_sources", "cs", JSON.stringify([url])).order("created_at", { ascending: false }).limit(3);
    if (error || !Array.isArray(data)) return null;
    const candidates = data.filter(p => p.run_id && p.run_id !== runId && p.user_id === userId && p.deleted_at === null
      && p.store_name === input.storeName && p.store_url === input.storeUrl && Date.parse(p.created_at) >= midnight
      && Date.parse(p.created_at) < start && p.selected_sites?.some((s: any) => s.id === "tabelog" && s.url === store)
      && Array.isArray(p.report_sources) && p.report_sources.includes(url));
    for (const prior of candidates.slice(0, 3)) {
      const report = typeof prior.report === "string" ? JSON.parse(prior.report) : prior.report;
      if (report?.qualityGate?.version !== 3 || !report.qualityGate.checks?.includes("source_traceability")
        || !report.researchCoverage?.some((c: any) => c.targetId === "ikyu" && ["partial","verified"].includes(c.status)
          && Array.isArray(c.sources) && c.sources.includes(url))
        || !report.detailSections?.some((s: any) => s.id === "voices" && Array.isArray(s.sources) && s.sources.includes(url))) continue;
      const { data: job, error: jobError } = await db.from("restaurant_insight_jobs")
        .select("id,run_id,status,job_key,output").eq("run_id", prior.run_id).eq("job_key", "synthesis").eq("status", "done").maybeSingle();
      const draft = job?.output?.synthesisDraft;
      if (jobError || !job?.id || job.run_id !== prior.run_id || job.status !== "done" || job.job_key !== "synthesis"
        || draft?.responseStatus !== "completed" || !draft.costId || !draft.responseId
        || !Array.isArray(draft.toolSources) || !draft.toolSources.includes(url)) continue;
      const { data: cost, error: costError } = await db.from("restaurant_insight_cost_events")
        .select("id,user_id,run_id,job_id,operation,provider,request_status,request_metadata,created_at")
        .eq("id", draft.costId).eq("run_id", prior.run_id).eq("user_id", userId).eq("job_id", job.id).maybeSingle();
      if (costError || cost?.id !== draft.costId || cost.user_id !== userId || cost.run_id !== prior.run_id || cost.job_id !== job.id
        || cost.operation !== "fact_check_synthesis" || cost.provider !== "OpenAI" || cost.request_status !== "succeeded"
        || cost.request_metadata?.response_status !== "completed" || cost.request_metadata.provider_response_id !== draft.responseId
        || !(Date.parse(cost.created_at) >= midnight && Date.parse(cost.created_at) <= Date.parse(prior.created_at))) continue;
      return { kind: "prior_review", url, savedAt: prior.created_at };
    }
    return null;
  } catch { return null; }
}

// A separate reservation also works for drafts which have already finished
// their linked-page pass. Never reopen that pass, even after an interruption.
export async function referenceChecks(input: Input, missing: string[], observed: string[], origin: Origin, saved: any,
  checkpoint: (data: any) => Promise<void>, lookup?: PriorLookup): Promise<Reference[]> {
  const review = reviewTarget(missing, observed, input);
  const guide = missing.includes(TABELOG_GUIDE) && input.selectedSites.some(s => s.id === "tabelog")
    && observed.some(u => u.startsWith("https://tabelog.com/")) ? TABELOG_GUIDE : undefined;
  const targets = [review, guide].filter((u): u is string => !!u && !observed.includes(u));
  if (!targets.length || !origin.costId || !origin.responseId) return [];
  if (saved !== undefined) {
    if (saved?.version !== 1 || saved.originalHash !== origin.originalHash || saved.costId !== origin.costId
      || saved.responseId !== origin.responseId || !Array.isArray(saved.targets) || !Array.isArray(saved.pages)) return [];
    return saved.pages.filter((p: Reference) => targets.includes(p?.url) && saved.targets.includes(p.url)
      && (p.kind === "prior_review" ? p.url === review && Number.isFinite(Date.parse(p.savedAt))
        : p.kind === "public_reference" && p.text?.length >= 150 && Number.isFinite(Date.parse(p.retrievedAt))));
  }
  const key = { version: 1, ...origin, targets };
  await checkpoint({ referenceCheck: { ...key, pages: [] } });
  const pages = (await Promise.all(targets.map(async url => {
    if (url === review && lookup) {
      const prior = await lookup(url);
      if (prior?.url === url && prior.kind === "prior_review") return prior;
    }
    return await verifyReferencePage(url, input.storeName);
  }))).filter((p): p is Reference => p !== null);
  await checkpoint({ referenceCheck: { ...key, pages } });
  return pages;
}
