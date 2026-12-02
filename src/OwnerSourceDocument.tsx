import { useEffect, useLayoutEffect, useId, useRef, useState } from "react";
import { supabase } from "./lib/supabase";
import { prepareHermesDocument } from "./lib/hermes-document";
import { IntegratedReport, SourceLinks } from "./ReportView";
import "./hermes-library.css";

type Document = { body: string; sources: string[] } | ReturnType<typeof prepareHermesDocument>;
type Props = { reportId: string; ownerId: string; sourceId: string; kind: string; title: string; back: () => void };

export function OwnerSourceDocument({ reportId, ownerId, sourceId, kind, title, back }: Props) {
  const [doc, setDocument] = useState<Document | null>(null);
  const [failed, setFailed] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const article = useRef<HTMLElement>(null);
  const anchorScope = useId();
  // Both readers are mounted. Scope report-generated IDs only inside the
  // original and retarget only fragments with a matching local destination.
  useLayoutEffect(() => {
    if (!article.current) return;
    const anchors = new Map<string, string>();
    for (const el of article.current.querySelectorAll<HTMLElement>('[id^="report-"]')) {
      const fragment = `#${el.id}`;
      el.id = `${anchorScope}-${el.id}`;
      anchors.set(fragment, `#${el.id}`);
    }
    for (const el of article.current.querySelectorAll<HTMLAnchorElement>('a[href^="#"]')) {
      const href = anchors.get(el.getAttribute("href") ?? "");
      if (href) el.setAttribute("href", href);
    }
  }, [doc, anchorScope]);
  useEffect(() => {
    heading.current?.focus();
    const abort = new AbortController();
    async function load() {
      try {
        const { data, error } = await supabase.rpc("restaurant_insight_owner_source_document", {
          p_report_id: reportId, p_source_id: sourceId, p_kind: kind,
        }).abortSignal(abort.signal).retry(false);
        if (abort.signal.aborted) return;
        if (error || !data || data.id !== sourceId || data.kind !== kind || typeof data.body !== "string" || !data.body.trim() ||
          !Array.isArray(data.sources) || !data.sources.every((s: unknown) => typeof s === "string")) throw new Error();
        setDocument(kind === "hermes" ? prepareHermesDocument(data.body, [ownerId, reportId, sourceId]) : { body: data.body, sources: data.sources });
      } catch { if (!abort.signal.aborted) setFailed(true); }
    }
    void load();
    return () => abort.abort();
  }, [reportId, ownerId, sourceId, kind]);
  return <section className="hermes-reader" aria-label="保存された原本">
    <button type="button" className="secondary-button" onClick={back}>統合履歴に戻る</button>
    <h4 ref={heading} tabIndex={-1}>{title}：原本</h4>
    <p>現在保存されているレポートを表示します。統合した時点の写しではありません。</p>
    {failed ? <p role="alert">この原本は現在確認できません。統合履歴に戻ってください。</p> : !doc ? <p role="status">原本を読み込んでいます…</p> : "srcDoc" in doc ? <>
      <iframe sandbox="" referrerPolicy="no-referrer" title={`${title}の原本本文`} srcDoc={doc.srcDoc}/>
      {!!doc.sources.length && <details><summary>原本の出典を見る</summary><SourceLinks sources={doc.sources.map(s => s.href)}/></details>}
    </> : <article className="report-panel" ref={article}>
      <IntegratedReport text={doc.body}/>
      {!!doc.sources.length && <details><summary>原本の出典を見る</summary><SourceLinks sources={doc.sources}/></details>}
      <details><summary>保存された本文をそのまま表示</summary><pre style={{whiteSpace:"pre-wrap", overflowWrap:"anywhere"}}>{doc.body}</pre></details>
    </article>}
  </section>;
}
