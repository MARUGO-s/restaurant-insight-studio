import { useEffect, useRef, useState } from "react";
import { supabase } from "./lib/supabase";
import { prepareHermesDocument } from "./lib/hermes-document";
import "./hermes-library.css";

type Issue = { id: string; store_slug: string; store_name: string; report_date: string; revision: number };
const TABLE = "restaurant_insight_hermes_reports";
const PAGE_SIZE = 16;

function IssueReader({ ownerId, issue, back }: { ownerId: string; issue: Issue; back: () => void }) {
  const [report, setReport] = useState<ReturnType<typeof prepareHermesDocument> | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    heading.current?.focus({ preventScroll: true });
  }, []);
  useEffect(() => {
    // The phone navigation sits above <main>. Position the reader only once its
    // full height exists; during the pending state the page is too short to scroll.
    const main = heading.current?.closest('main');
    if (report && main && window.matchMedia('(max-width: 800px)').matches) {
      window.scrollTo({ top: main.getBoundingClientRect().top + window.scrollY, behavior: 'instant' });
    }
  }, [report]);
  useEffect(() => {
    const abort = new AbortController();
    async function load() {
      setFailed(false);
      try {
        const { data, error } = await supabase.from(TABLE).select("report_html").eq("owner_id", ownerId).eq("id", issue.id).abortSignal(abort.signal).single();
        if (error || !data?.report_html) throw new Error();
        if (!abort.signal.aborted) setReport(prepareHermesDocument(data.report_html, [ownerId, issue.id]));
      } catch { if (!abort.signal.aborted) setFailed(true); }
    }
    void load();
    return () => abort.abort();
  }, [ownerId, issue.id, attempt]);
  return <section className="hermes-library hermes-reader">
    <div className="hermes-reader-nav"><button type="button" className="secondary-button" onClick={back}>一覧に戻る</button><span className="eyebrow">HERMES / WEEKLY REPORT</span></div>
    <header><h2 ref={heading} tabIndex={-1}>{issue.store_name}</h2><time dateTime={issue.report_date}>{issue.report_date}</time> · 第{issue.revision}版</header>
    {report ? <>{!!report.sources.length && <details className="hermes-sources"><summary>出典を開く（{report.sources.length}件）</summary><ol>{report.sources.map(({ href, label }) => <li key={href}><button type="button" onClick={() => window.open(href, "_blank", "noopener,noreferrer")}>{label} · {new URL(href).hostname} ↗</button></li>)}</ol></details>}
      <iframe title={`${issue.store_name} ${issue.report_date} 第${issue.revision}版の本文`} sandbox="" referrerPolicy="no-referrer" srcDoc={report.srcDoc}/></> : failed ? <div role="alert">レポートを読み込めませんでした。 <button type="button" className="secondary-button" onClick={() => setAttempt(a => a + 1)}>再試行</button></div> : <p role="status">本文を読み込んでいます…</p>}
  </section>;
}

// App keys this entire private subtree by its authenticated owner and auth epoch.
export default function HermesLibrary({ ownerId }: { ownerId: string }) {
  const [rows, setRows] = useState<Issue[]>([]);
  const [offset, setOffset] = useState(0);
  const [attempt, setAttempt] = useState(0);
  const [more, setMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const [selected, setSelected] = useState<Issue | null>(null);
  useEffect(() => {
    const abort = new AbortController();
    async function load() {
      setLoading(true); setError(false);
      try {
        const { data, error } = await supabase.from(TABLE).select("id,store_slug,store_name,report_date,revision")
          .eq("owner_id", ownerId).order("report_date", { ascending: false }).order("revision", { ascending: false })
          .order("id").range(offset, offset + PAGE_SIZE).abortSignal(abort.signal);
        if (error || !data) throw new Error();
        if (abort.signal.aborted) return;
        setMore(data.length > PAGE_SIZE);
        setRows(old => {
          const merged = new Map((offset ? old : []).map(row => [row.id, row]));
          for (const row of data.slice(0, PAGE_SIZE)) merged.set(row.id, row);
          return [...merged.values()];
        });
      } catch { if (!abort.signal.aborted) setError(true); }
      finally { if (!abort.signal.aborted) setLoading(false); }
    }
    void load();
    return () => abort.abort();
  }, [ownerId, offset, attempt]);

  const groups = new Map<string, Issue[]>();
  for (const row of rows) {
    if (!groups.has(row.store_slug)) groups.set(row.store_slug, []);
    groups.get(row.store_slug)!.push(row);
  }
  if (selected) return <IssueReader key={selected.id} ownerId={ownerId} issue={selected} back={() => setSelected(null)} />;
  return <section className="hermes-library">
    <header><span className="eyebrow">HERMES / WEEKLY LIBRARY</span><h2>週次レポート</h2><p>店舗ごとに、読みたい日付と版を選んでください。</p></header>
    <div className="hermes-groups">{[...groups].map(([slug, issues]) => <section role="group" aria-label={issues[0].store_name} className="hermes-card panel" key={slug}>
      <header><span className="panel-kicker">STORE ARCHIVE</span><h3>{issues[0].store_name}</h3></header>
      <div className="hermes-issues">{issues.map(issue => <button type="button" key={issue.id} onClick={() => setSelected(issue)}><time dateTime={issue.report_date}>{issue.report_date}</time><span>第{issue.revision}版</span><b aria-hidden="true">›</b></button>)}</div>
    </section>)}</div>
    {loading && <p role="status">一覧を読み込んでいます…</p>}
    {error && <div role="alert">一覧を読み込めませんでした。 <button type="button" className="secondary-button" onClick={() => setAttempt(a => a + 1)}>再試行</button></div>}
    {!loading && !error && !rows.length && <p className="hermes-empty panel">このアカウントの週次レポートはまだありません。</p>}
    {!loading && !error && more && <button className="secondary-button" type="button" onClick={() => setOffset(o => o + PAGE_SIZE)}>さらに読み込む</button>}
  </section>;
}
