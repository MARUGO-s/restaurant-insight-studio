import { createContext, useContext, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { supabase } from "./lib/supabase";
import { OwnerSourceDocument } from "./OwnerSourceDocument";
import "./owner-report-lineage.css";

const kinds = { merged: "統合版", insight_studio: "アプリ分析", gourmet_checker: "Grok Bot", hermes: "Hermes" };
type Kind = keyof typeof kinds;
type Metadata = { id: string; kind: Kind; title: string; createdAt: string | null; issue: string | null; revision: number | null };
type Slot = { record: Entry | null; position?: number };
type Entry = Metadata & { number: number; depth: number; sources: Slot[]; usedBy: Set<Entry>; paths: number; pending: number };
type History = { complete: boolean; direct: number | null; merges: number | null; leaves: number | null; unresolved: number | null; entries: Entry[] };
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const count = (n: unknown) => typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : null;
const text = (s: unknown) => typeof s === "string" && s.trim() ? s : null;

// 保存された output → source だけをたどる。表示番号と最短段数は、店舗名・日付・配列の並び順とは独立。
function readHistory(value: unknown, reportId: string): History {
  if (!object(value) || !Array.isArray(value.nodes) || !Array.isArray(value.edges)) throw new Error();
  const direct = count(value.directCount), merges = count(value.mergeCount), leaves = count(value.leafCount), unresolved = count(value.unresolvedCount);
  let complete = value.complete === true && unresolved === 0 && direct !== null && merges !== null && leaves !== null;
  const nodes = new Map<string, Metadata>();
  for (const node of value.nodes) {
    if (!object(node) || !text(node.id) || typeof node.id !== "string") { complete = false; continue; }
    if (typeof node.kind !== "string" || !Object.hasOwn(kinds, node.kind)) { complete = false; continue; } // unavailable の識別子・メタデータは表示しない。
    if (nodes.has(node.id)) throw new Error();
    nodes.set(node.id, { id: node.id, kind: node.kind as Kind, title: text(node.title) ?? "タイトル不明", createdAt: text(node.createdAt), issue: text(node.issue), revision: count(node.revision) });
  }
  const root = nodes.get(reportId);
  if (!root || root.kind !== "merged") return { complete: false, direct: null, merges: null, leaves: null, unresolved: null, entries: [] };
  const outgoing = new Map<string, { source: string | null; position?: number }[]>();
  for (const edge of value.edges) {
    if (!object(edge) || typeof edge.output !== "string") { complete = false; continue; }
    const position = count(edge.position);
    if (!position) complete = false;
    const rows = outgoing.get(edge.output) ?? [];
    rows.push({ source: text(edge.source), position: position || undefined }); outgoing.set(edge.output, rows);
  }
  const entries: Entry[] = [], byId = new Map<string, Entry>();
  function entry(meta: Metadata, depth: number) {
    let found = byId.get(meta.id);
    if (!found) {
      found = { ...meta, number: entries.length + 1, depth, sources: [], usedBy: new Set(), paths: 0, pending: 0 };
      byId.set(meta.id, found); entries.push(found);
    }
    return found;
  }
  entry(root, 0).paths = 1;
  for (const output of entries) {
    if (output.kind !== "merged") continue;
    const rows = outgoing.get(output.id) ?? [];
    if (!rows.length) complete = false;
    for (const row of rows.sort((a, b) => (a.position ?? Infinity) - (b.position ?? Infinity))) {
      const meta = row.source && nodes.get(row.source);
      const source = meta ? entry(meta, output.depth + 1) : null;
      output.sources.push({ record: source, position: row.position });
      if (!source) { complete = false; continue; }
      source.pending++; source.usedBy.add(output);
    }
  }
  // 合流した統合版の先にある原本も再利用。全経路を展開せず、2経路以上は2で打ち切る。
  const ready = entries.filter(e => !e.pending);
  for (const output of ready) for (const { record: source } of output.sources) {
    if (!source) continue;
    source.paths = Math.min(2, source.paths + output.paths);
    if (--source.pending === 0) ready.push(source);
  }
  if (ready.length !== entries.length) complete = false;
  return { complete, direct, merges, leaves, unresolved, entries };
}

const jst = new Intl.DateTimeFormat("ja-JP", { timeZone: "Asia/Tokyo", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
function RecordDate({ record, detailed = false }: { record: Metadata; detailed?: boolean }) {
  const value = record.createdAt, time = value && /(?:Z|[+-]\d\d:\d\d)$/i.test(value) ? Date.parse(value) : NaN;
  const saved = <>保存日時（JST）：{value && Number.isFinite(time) ? <time dateTime={value}>{jst.format(time)}</time> : "不明"}</>;
  if (record.kind !== "hermes") return saved;
  const issue = record.issue && /^\d{4}-\d{2}-\d{2}$/.test(record.issue) ? record.issue : null;
  return <>号の日付：{issue ? <time dateTime={issue}>{issue}</time> : "不明"} · {record.revision ? `第${record.revision}版` : "版不明"}{detailed && <> ／ {saved}</>}</>;
}
function metric(n: number | null, unit: string, complete: boolean) {
  if (n === null || (!complete && n === 0)) return "不明";
  return `${n}${unit}${complete ? "" : "以上"}`;
}
type Jump = (entry: Entry) => void;
const recordRows = (records: Iterable<Entry>): Slot[] => Array.from(records, record => ({ record }));
const ReadSource = createContext<(entry: Entry, opener: HTMLButtonElement) => void>(() => {});
function SourceButton({ record }: { record: Entry }) {
  const open = useContext(ReadSource);
  return record.depth > 0 ? <button type="button" className="secondary-button" aria-label={`記録${record.number}：${record.title}の原本を読む`} onClick={e => open(record, e.currentTarget)}>原本を読む</button> : null;
}
function RecordLink({ record, jump }: { record: Entry | null; jump: Jump }) {
  if (!record) return <span className="lineage-missing">確認できない資料</span>;
  return <><button type="button" className="lineage-record" onClick={() => jump(record)}>
    <span className="lineage-row-kind">記録{record.number} · {kinds[record.kind]}</span><strong>{record.title}</strong><small><RecordDate record={record} /></small><span className="lineage-arrow" aria-hidden="true">›</span>
  </button><SourceButton record={record}/></>;
}
function RecordList({ label, rows, ordered = false, jump }: { label: string; rows: Slot[]; ordered?: boolean; jump: Jump }) {
  const List = ordered ? "ol" : "ul";
  return <List className="lineage-records" aria-label={label}>{rows.map(({ record, position }, i) => <li key={i} value={ordered ? position : undefined}>
    <RecordLink record={record} jump={jump} />
  </li>)}</List>;
}
function LineageView({ history, reportId, ownerId }: { history: History; reportId: string; ownerId: string }) {
  const [reading, setReading] = useState<Entry | null>(null);
  const opener = useRef<HTMLButtonElement | null>(null);
  function back() { setReading(null); requestAnimationFrame(() => opener.current?.focus()); }
  const { complete, direct, merges, leaves, unresolved, entries } = history;
  const [selected, setSelected] = useState(0);
  const heading = useRef<HTMLHeadingElement>(null), index = useRef<HTMLDetailsElement>(null);
  const current = entries[selected], overlaps = entries.filter(e => !e.pending && e.paths > 1);
  function jump(record: Entry) {
    if (index.current) index.current.open = false;
    setSelected(record.number - 1);
    requestAnimationFrame(() => {
      heading.current?.focus({ preventScroll: true });
      heading.current?.scrollIntoView({ block: "nearest", behavior: "instant" });
    });
  }
  return <ReadSource.Provider value={(record, button) => { opener.current = button; setReading(record); }}>
    {reading && <OwnerSourceDocument key={reading.id} reportId={reportId} ownerId={ownerId} sourceId={reading.id} kind={reading.kind} title={reading.title} back={back}/>}
    <div hidden={!!reading} className="lineage-view">
    {!complete && <p className="lineage-warning" role="status"><b>一部の履歴を確認できません。</b> {unresolved !== null && unresolved > 0 && `未確認の記録：${unresolved}件。`}件数は確認できた範囲です。全体の件数は不明です。</p>}
    <dl className="lineage-counts" aria-label="統合履歴の件数">
      <div><dt>この版の直接の統合元</dt><dd>{direct === 0 && !complete ? "不明" : metric(direct, "件", true)}</dd></div>
      <div><dt>統合回数</dt><dd>{metric(merges, "回", complete)}</dd></div>
      <div><dt>元のレポート数</dt><dd>{metric(leaves, "件", complete)}</dd></div>
    </dl>
    <p className="lineage-note">直接の統合元は、この版に保存された入力枠の数です。統合回数はこの版を含み、同じ統合版や原本を複数の経路で使っても一度だけ数えます。</p>
    {current && <>
      <details className="lineage-index" ref={index}><summary>統合の組み合わせを一覧で見る</summary>
        <p>表示中の版から統合元をたどります。各版に使われた資料は日時順ではなく、保存された入力順です。記録を選ぶと詳細に移動します。</p>
        <ol className="lineage-combinations" aria-label="統合の組み合わせ">{entries.filter(e => e.kind === "merged").map(e => <li key={e.id}>
          <b>{e.depth ? `この版から最短${e.depth}段` : "表示中の統合版"}</b><RecordLink record={e} jump={jump} />
          <span>直接の統合元</span>{e.sources.length ? <RecordList label="組み合わせの統合元" rows={e.sources} ordered jump={jump} /> : <p>確認できません。</p>}
        </li>)}</ol>
      </details>
      <section className="lineage-detail" aria-label="記録の詳細">
        <header><span className="lineage-row-kind">記録{current.number} · {kinds[current.kind]} · {current.depth ? `この版から最短${current.depth}段` : "表示中の統合版"}</span>
          <h4 ref={heading} tabIndex={-1}>{current.title}</h4><small><RecordDate record={current} detailed /></small>
        </header>
        <SourceButton record={current}/>
        {current.kind === "merged" && <div><h5>直接の統合元</h5>{current.sources.length ? <RecordList label="直接の統合元" rows={current.sources} ordered jump={jump} /> : <p>直接の統合元は確認できません。</p>}</div>}
        {current.usedBy.size > 0 && <div><h5>この記録を使った統合版</h5><RecordList label="この記録を使った統合版" rows={recordRows(current.usedBy)} jump={jump} /></div>}
      </section>
      <section className="lineage-overlaps" aria-label="重複する資料"><h5>複数の経路で使われた資料</h5>
        {overlaps.length ? <><p>別々の統合元をさかのぼると同じ記録に行き着く資料です。上の件数には一度だけ含めています。</p><RecordList label="複数の経路で使われた資料" rows={recordRows(overlaps)} jump={jump} /></> : <p>{complete ? "同じ資料を通る経路の重複はありません。" : "履歴に未確認の部分があるため、重複の有無は確定できません。"}</p>}
      </section>
      <p className="lineage-note">名称と版は、保存された参照先で現在確認できる情報です。統合時点の原文やその後の変更履歴を示すものではありません。</p>
    </>}
  </div></ReadSource.Provider>;
}
function LineageRead({ reportId, ownerId }: { reportId: string; ownerId: string }) {
  const [history, setHistory] = useState<History | null>(null);
  const [failed, setFailed] = useState(false), [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const abort = new AbortController();
    async function load() {
      try {
        const { data, error } = await supabase.rpc("restaurant_insight_owner_lineage", { p_report_id: reportId }).abortSignal(abort.signal);
        if (error) throw new Error();
        if (!abort.signal.aborted) setHistory(readHistory(data, reportId));
      } catch { if (!abort.signal.aborted) setFailed(true); }
    }
    void load();
    return () => abort.abort();
  }, [reportId, attempt]);
  if (failed) return <div className="lineage-warning" role="alert">統合履歴を取得できませんでした。件数は不明です。 <button type="button" className="secondary-button" onClick={() => { setFailed(false); setAttempt(n => n + 1); }}>再試行</button></div>;
  return history ? <LineageView history={history} reportId={reportId} ownerId={ownerId} /> : <p role="status">統合履歴を読み込んでいます…</p>;
}

export function lineageSessionId(accessToken: string, userId: string): string | null {
  // This claim only determines whether to keep a view mounted. Every RPC still
  // verifies the current token and owner server-side. Unknown tokens fail closed.
  try {
    const parts = accessToken.split(".");
    const payload = parts[1];
    if (parts.length !== 3 || !payload || payload.length > 16384) return null;
    const claims: unknown = JSON.parse(atob(payload.replace(/-/g, "+").replace(/_/g, "/")));
    if (!object(claims) || claims.sub !== userId || typeof claims.session_id !== "string" ||
        !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(claims.session_id)) return null;
    return claims.session_id;
  } catch { return null; }
}

export function OwnerReportLineage({ ownerId, reportId }: { ownerId: string; reportId: string }) {
  const contentId = useId();
  const [open, setOpen] = useState(false);
  useLayoutEffect(() => {
    if (!open) return;
    const hide = () => flushSync(() => setOpen(false));
    window.addEventListener("pagehide", hide);
    return () => window.removeEventListener("pagehide", hide);
  }, [open]);
  return <section className="panel owner-lineage" aria-label="統合履歴">
    <header className="lineage-toggle"><div><h3>統合履歴</h3><p>どのレポートを使って統合したか、保存記録をたどれます。</p></div>
      <button type="button" className="secondary-button" aria-controls={contentId} aria-expanded={open} onClick={() => setOpen(value => !value)}>{open ? "統合履歴を閉じる" : "統合履歴を見る"}</button>
    </header>
    <div id={contentId}>{open && <LineageRead reportId={reportId} ownerId={ownerId} />}</div>
  </section>;
}
