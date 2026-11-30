import { useEffect, useRef, useState } from "react";
import { supabase } from "./lib/supabase";
import { prepareHermesDocument } from "./lib/hermes-document";
import "./hermes-library.css";

import { HERMES_TABLE, type HermesHistory, type Issue } from "./lib/useHermesHistory";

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
        const { data, error } = await supabase.from(HERMES_TABLE).select("report_html").eq("owner_id", ownerId).eq("id", issue.id).abortSignal(abort.signal).single();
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

export default function HermesLibrary({ ownerId, history, onBack }: { ownerId: string; history: HermesHistory; onBack: () => void }) {
  const { rows, selected, loading, error, more, select, next, retry } = history;
  const groups = new Map<string, Issue[]>();
  for (const row of rows) {
    if (!groups.has(row.store_slug)) groups.set(row.store_slug, []);
    groups.get(row.store_slug)!.push(row);
  }
  if (selected) return <IssueReader key={selected.id} ownerId={ownerId} issue={selected} back={onBack} />;
  return <section className="hermes-library">
    <header><span className="eyebrow">HERMES / WEEKLY LIBRARY</span><h2>週次レポート</h2><p>店舗ごとに、読みたい日付と版を選んでください。</p></header>
    <div className="hermes-groups">{[...groups].map(([slug, issues]) => <section role="group" aria-label={issues[0].store_name} className="hermes-card panel" key={slug}>
      <header><span className="panel-kicker">STORE ARCHIVE</span><h3>{issues[0].store_name}</h3></header>
      <div className="hermes-issues">{issues.map(issue => <button type="button" key={issue.id} id={`weekly-issue-${issue.id}`} onClick={() => select(issue)}><time dateTime={issue.report_date}>{issue.report_date}</time><span>第{issue.revision}版</span><b aria-hidden="true">›</b></button>)}</div>
    </section>)}</div>
    {loading && <p role="status">一覧を読み込んでいます…</p>}
    {error && <div role="alert">一覧を読み込めませんでした。 <button type="button" className="secondary-button" onClick={retry}>再試行</button></div>}
    {!loading && !error && !rows.length && <p className="hermes-empty panel">このアカウントの週次レポートはまだありません。</p>}
    {!loading && !error && more && <button className="secondary-button" type="button" onClick={next}>さらに読み込む</button>}
  </section>;
}
