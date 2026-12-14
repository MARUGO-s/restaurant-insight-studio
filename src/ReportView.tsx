import { createContext, useContext, type CSSProperties, type ReactNode } from "react";

type ChartRow = { label: string; value: number; secondary?: number };
type DetailChart = { kind: "distribution" | "topics" | "photos" | "scores" | "spend"; rows: ChartRow[]; denominator?: number };
type DetailSection = { title: string; body: string; chart?: DetailChart; columns?: string[]; rows?: string[][]; sources?: string[] };
type Finding = { scope?: string; id?: string; title: string; severity?: string; confidence?: string; issue?: string; evidence?: string; impact?: string; counterpoint?: string; verification?: string; action?: string; sources?: string[] };
type Action = { scope?: string; priority?: string; action: string; reason?: string; effort?: string; timing?: string; findingIds?: string[]; owner?: string; steps?: string[]; deliverable?: string; metric?: string; baseline?: string; target?: string; verification?: string };
type Product = { id?: string; name: string; price: string; conditions: string; source: string; site: string; reviewStatus?: string; reviewReason?: string };
type Coverage = { targetId?: string; site: string; status?: string; scope?: string; limitation?: string; sources?: string[] };
type ClaimReview = { agentId: string; claim: string; decision: string; reason: string; sources: string[] };
type Conflict = { topic: string; accounts: { reportId?: string; sourceLabel?: string; claim: string }[]; resolution?: string };
type Provenance = { reportId?: string; sourceLabel?: string; createdAt?: string; usedFor?: string };
type MergeInfo = { model?: string; sourceReportIds?: string[]; mergedAt?: string };
type ReportDocument = { overallAssessment?: string; keyMessage?: string; keyFindings: Finding[]; strengths?: string[]; actionPlan?: Action[]; limitations?: string[]; detailedReport?: string; detailSections?: DetailSection[]; researchCoverage?: Coverage[]; productInventory?: Product[]; originalProductInventory?: Product[]; claimReviews?: ClaimReview[]; qualityVersion?: number; conflicts?: Conflict[]; provenance?: Provenance[]; merge?: MergeInfo; referenceFiles?: { id?: string; title: string; category?: string; truncated?: boolean }[]; };
const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const stringValue = (value: unknown) => typeof value === "string" ? value : "";
const strings = (value: unknown) => Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
const records = (value: unknown) => Array.isArray(value) ? value.filter(isRecord) : [];
function validUrl(value: string) { try { const url = new URL(value); return /^https?:$/.test(url.protocol) ? url : null; } catch { return null; } }

const ProductNames = createContext<ReadonlyMap<string, string> | null>(null);
const productIdPattern = /(?<![A-Za-z0-9Ａ-Ｚａ-ｚ０-９_＿])[MＭ][0-9０-９]+(?![A-Za-z0-9Ａ-Ｚａ-ｚ０-９_＿])/g;
function showProductNames(text: string, names: ReadonlyMap<string, string> | null) {
  if (!names?.size) return text;
  return text.replace(productIdPattern, (id: string, offset: number) => {
    const name = names.get(id.normalize("NFKC"));
    if (!name) return id;
    const before = text.slice(0, offset).replace(/[\s（(・·：:]+$/, "");
    const after = text.slice(offset + id.length).replace(/^[\s（(・·：:]+/, "");
    return before.endsWith(name) || after.startsWith(name) ? id : `${id}（${name}）`;
  });
}

function ProductText({ text }: { text: string }) {
  return showProductNames(text, useContext(ProductNames));
}

// Keep masking and both bare/Markdown links on the same URL boundaries.
const proseUrl = /https?:\/\/[^\s<>"`\\\[\]（）)。、。「」『』【】〈〉《》［］｛｝／]+/gi;
const inlinePattern = new RegExp(String.raw`\[([^\]]+)\]\((${proseUrl.source})\)|(${proseUrl.source})|\*\*([^*]+)\*\*`, "gi");
const RecordedInlineUrls = createContext<ReadonlySet<string> | null>(null);
function InlineSource({ href, label, fallback }: { href: string; label?: string; fallback: string }) {
  const url = validUrl(href);
  return url ? <a className="inline-source" href={href} title={href} target="_blank" rel="noreferrer">{label || url.hostname.replace(/^www\./, "")} ↗</a> : fallback;
}
export function LinkedText({ text, noLinks = false }: { text: string; noLinks?: boolean }) {
  const names = useContext(ProductNames);
  const recorded = useContext(RecordedInlineUrls);
  // Empty citations from failed fetches have no link or evidence to display.
  text = text.replace(/\(\s*\[\s*\]\(\s*\)\s*\)|\[\s*\]\(\s*\)/g, "");
  const nodes: ReactNode[] = [];
  let cursor = 0;
  for (const match of text.matchAll(inlinePattern)) {
    if (match.index > cursor) nodes.push(showProductNames(text.slice(cursor, match.index), names));
    if (match[4]) nodes.push(<strong key={match.index}>{showProductNames(match[4], names)}</strong>);
    else if (noLinks) nodes.push(match[0]);
    else {
      const raw = match[2] ?? match[3];
      // Formatting can join or split tokens after masking. Check the actual destination
      // here too, without stripping punctuation from a recorded path or query.
      const href = recorded ? raw : raw.replace(/[.,;!?。、]+$/, "");
      const label = match[1] && showProductNames(match[1], names);
      if (recorded && !recorded.has(href)) nodes.push(`${label || ""}〔出典未確認〕`);
      else nodes.push(<InlineSource key={match.index} href={href} label={label} fallback={match[0]}/>);
      if (href.length < raw.length) nodes.push(raw.slice(href.length));
    }
    cursor = match.index + match[0].length;
  }
  if (cursor < text.length) nodes.push(showProductNames(text.slice(cursor), names));
  return <>{nodes}</>;
}

function sourceLabel(value: string) {
  const url = new URL(value);
  const domain = url.hostname.replace(/^www\./, "");
  let path = url.pathname;
  try { path = decodeURIComponent(path); } catch { /* Keep malformed escapes readable. */ }
  return { domain, path: path === "/" ? "トップページ" : path };
}
export function SourceLinks({ sources }: { sources: string[] }) {
  const unique = [...new Set(sources)].filter((url) => validUrl(url));
  if (!unique.length) return <p className="muted small">参照URLを取得できませんでした。本文の確認範囲を参照してください。</p>;
  return <div className="source-list">{unique.map((url,index) => { const label = sourceLabel(url); return <a key={url} href={url} title={url} aria-label={`出典 ${index + 1}：${url}`} target="_blank" rel="noreferrer"><span>{index + 1}. {label.domain} ↗</span><small>{label.path}</small></a>; })}</div>;
}

function DataTable({ columns, rows, caption, sourceColumn }: { columns: string[]; rows: string[][]; caption?: string; sourceColumn?: number }) {
  const names = useContext(ProductNames);
  const header = columns.map((column) => showProductNames(column, names));
  const label = caption && showProductNames(caption, names);
  // Product metadata is not a citation. Only the complete structured source cell can link.
  const cell = (text: string, col: number) => {
    if (sourceColumn === col) return /^https?:\/\/[^\s<>"`\\]+$/i.test(text) ? <InlineSource href={text} fallback={text}/> : text;
    return <LinkedText text={text} noLinks={sourceColumn !== undefined}/>;
  };
  return <div className="report-table-wrap" tabIndex={0} role="region" aria-label={label || "比較表"}><table className="report-table">{label && <caption>{label}</caption>}<thead><tr>{header.map((column,index) => <th scope="col" key={index}>{column}</th>)}</tr></thead><tbody>{rows.map((row,index) => <tr key={index}>{header.map((column,col) => <td data-label={column} key={col}>{cell(row[col] || "記載なし", col)}</td>)}</tr>)}</tbody></table></div>;
}

const tableCells = (line: string) => line.trim().replace(/^\||\|$/g, "").split(/(?<!\\)\|/).map((cell) => cell.trim().replace(/\\\|/g, "|"));
const tableStarts = (lines: string[], index: number) => lines[index]?.includes("|") && tableCells(lines[index + 1] || "").every((cell) => /^:?-{3,}:?$/.test(cell)) && tableCells(lines[index + 1] || "").length > 1;
const headingLine = (line: string) => /^#{1,6}\s+/.test(line) || /^【.+】$/.test(line);
const listLine = (line: string) => /^(?:[・•●▪-]\s*|\d+[.．、)]\s+)/.test(line);
function RichBody({ text }: { text: string }) {
  const lines = text.split(/\r?\n/); const blocks: ReactNode[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim(); if (!line) continue;
    if (tableStarts(lines, i)) {
      const columns = tableCells(line), rows: string[][] = []; i += 2;
      while (i < lines.length && lines[i].includes("|") && !headingLine(lines[i].trim())) { rows.push(tableCells(lines[i])); i++; } i--;
      blocks.push(<DataTable columns={columns} rows={rows} key={i}/>); continue;
    }
    if (headingLine(line)) { blocks.push(<h4 key={i}><ProductText text={line.replace(/^#{1,6}\s+|^【|】$/g, "")}/></h4>); continue; }
    if (listLine(line)) {
      const ordered = /^\d/.test(line); const start = ordered ? Number.parseInt(line, 10) : undefined; const items: ReactNode[] = [];
      while (i < lines.length && listLine(lines[i].trim()) && /^\d/.test(lines[i].trim()) === ordered) {
        const itemIndex = i; let item = lines[i].trim().replace(/^(?:[・•●▪-]\s*|\d+[.．、)]\s*)/, "");
        while (i + 1 < lines.length && /^\s{2,}\S/.test(lines[i + 1]) && !listLine(lines[i + 1].trim()) && !headingLine(lines[i + 1].trim()) && !tableStarts(lines, i + 1)) item += "\n" + lines[++i].trim();
        items.push(<li key={itemIndex}><LinkedText text={item}/></li>); i++;
      }
      i--; blocks.push(ordered ? <ol key={i} start={start}>{items}</ol> : <ul key={i}>{items}</ul>); continue;
    }
    let paragraph = line;
    while (i + 1 < lines.length && lines[i + 1].trim() && !headingLine(lines[i + 1].trim()) && !listLine(lines[i + 1].trim()) && !tableStarts(lines, i + 1)) paragraph += "\n" + lines[++i].trim();
    blocks.push(<p key={i}><LinkedText text={paragraph}/></p>);
  }
  return <div className="report-prose">{blocks}</div>;
}
export function TextPanel({ text }: { text: string }) { return <RichBody text={text}/>; }

function parseSections(text: string): DetailSection[] {
  const headings = [...text.matchAll(/^[ \t]*(?:【([^】]+)】|#{1,3}\s+(.+))[ \t]*$/gm)];
  if (!headings.length) return [{ title: "調査レポート", body: text }];
  const sections = headings.map((heading,index) => ({ title: (heading[1] ?? heading[2]).trim(), body: text.slice((heading.index ?? 0) + heading[0].length, headings[index + 1]?.index ?? text.length).trim() }));
  const preamble = text.slice(0, headings[0].index).trim();
  return preamble ? [{ title: "調査の前提", body: preamble }, ...sections] : sections;
}
function listItems(body: string, numbered = false) {
  return body.split(numbered ? /\n(?=\s*\d+[.．、)]\s*)/ : /\n(?=\s*[・•●▪-])/).map((part) => part.trim().replace(/^(?:[・•●▪-]\s*|\d+[.．、)]\s*)/, "")).filter(Boolean);
}
function legacyActions(body: string) {
  return listItems(body, true).map((entry,index) => {
    const labels = [...entry.matchAll(/(?:根拠|理由|手間|確認先|時期)\s*[:：]/g)];
    if (!labels.length) return [String(index + 1), entry, "本文参照", "本文参照"];
    const fields: Record<string, string> = {};
    labels.forEach((label,i) => { const name = label[0].replace(/[\s:：]/g, ""); const value = entry.slice(label.index! + label[0].length, labels[i + 1]?.index ?? entry.length).trim(); fields[name] = [fields[name], value].filter(Boolean).join("\n"); });
    const followup = [fields["手間"] && `手間：${fields["手間"]}`, fields["時期"] && `時期：${fields["時期"]}`, fields["確認先"] && `確認・実行：${fields["確認先"]}`].filter(Boolean).join("\n");
    return [String(index + 1), entry.slice(0, labels[0].index).trim(), [fields["根拠"], fields["理由"]].filter(Boolean).join("\n") || "本文参照", followup || "本文参照"];
  });
}

const chapterTitle = (title: string) => title.replace(/^\d{1,2}[.．、]\s*/, "");
const isCount = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const isMeasure = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER;
function parseChart(raw: unknown): DetailChart | undefined {
  if (!isRecord(raw) || !Array.isArray(raw.rows) || !raw.rows.length || raw.rows.length > 100) return;
  const { kind, denominator } = raw;
  if (kind !== "distribution" && kind !== "scores" && kind !== "topics" && kind !== "photos" && kind !== "spend") return;
  if (denominator !== undefined && (!isCount(denominator) || denominator === 0)) return;
  const rows: ChartRow[] = [];
  for (const row of raw.rows) {
    if (!isRecord(row) || typeof row.label !== "string" || !row.label.trim() || row.label.length > 120 || /[\u0000-\u001f\u007f-\u009f]/.test(row.label)) return;
    if (!isMeasure(row.value)) return;
    if (kind === "spend") {
      if (!isMeasure(row.secondary)) return;
      rows.push({ label: row.label, value: row.value, secondary: row.secondary });
      continue;
    }
    if (row.secondary !== undefined || (kind === "scores" ? row.value > 5 : !isCount(row.value))) return;
    rows.push({ label: row.label, value: row.value });
  }
  if (kind === "scores" || kind === "spend") return { kind, rows, denominator };
  if (!denominator || rows.some(row => row.value > denominator)) return;
  if (kind === "distribution" && (rows.length !== 9 || rows.reduce((total, row) => total + row.value, 0) !== denominator)) return;
  return { kind, rows, denominator };
}

function countScale(peak: number) {
  const roughStep = Math.max(1, peak / 4);
  const magnitude = 10 ** Math.floor(Math.log10(roughStep));
  const step = ([1, 2, 5, 10].find(n => n * magnitude >= roughStep) ?? 10) * magnitude;
  const intervals = Math.max(1, Math.ceil(peak / step));
  return { max: intervals * step, ticks: Array.from({ length: intervals + 1 }, (_, i) => i * step) };
}

const formatScore = (value: number) => Number(value.toFixed(2)) === value ? value.toFixed(2) : String(value);
function ChartBar({ value, max, night = false }: { value: number; max: number; night?: boolean }) {
  return <span className="chart-track" aria-hidden="true"><span className={night ? "chart-fill chart-night" : "chart-fill"} style={{ width: `${value / max * 100}%` }}/></span>;
}
function AlignedChart({ chart, title }: { chart: DetailChart; title: string }) {
  const peak = Math.max(...chart.rows.map(row => Math.max(row.value, row.secondary ?? 0)));
  const scores = chart.kind === "scores";
  const spend = chart.kind === "spend";
  const denominator = !scores && !spend ? chart.denominator : undefined;
  const unit = chart.kind === "distribution" ? "人" : chart.kind === "photos" ? "枚" : "件";
  const { max, ticks } = scores ? { max: 5, ticks: [0, 1, 2, 3, 4, 5] } : countScale(peak);
  return <figure className={`aligned-chart chart-${chart.kind}`} aria-label={title} style={{ "--chart-tick": `${100 / (ticks.length - 1)}%` } as CSSProperties}>
    <div className="chart-grid chart-head">
      <span>{chart.kind === "distribution" ? "点数帯" : spend ? "価格帯" : "項目"}</span>
      <span className="chart-axis" aria-hidden="true">{ticks.map(tick => <span className="chart-tick" key={tick} style={{left: `${tick / max * 100}%`}}>{tick}</span>)}</span>
      <span className="chart-num">{scores ? "平均点" : spend ? "昼・夜" : `${unit}数`}</span>{denominator !== undefined && <span className="chart-num">割合</span>}
    </div>
    {chart.rows.map(({ label, value, secondary }, i) => <div key={i} className={`chart-grid chart-row${peak > 0 && (value === peak || secondary === peak) ? " chart-peak" : ""}`}>
      <span>{label}</span>
      {spend && secondary !== undefined ? <>
        <span className="chart-pair"><ChartBar value={value} max={max}/><ChartBar value={secondary} max={max} night/></span>
        <span className="chart-num chart-pair"><span>昼 {value}</span><span>夜 {secondary}</span></span>
      </> : <>
        <ChartBar value={value} max={max}/><span className="chart-num">{scores ? `${formatScore(value)}点` : chart.kind === "distribution" ? value : `${value}${unit}`}</span>
        {denominator !== undefined && <span className="chart-num">{(value / denominator * 100).toFixed(1)}%</span>}
      </>}
    </div>)}
    {denominator !== undefined && <figcaption className="chart-foot">割合の母数：{denominator}{unit}</figcaption>}
  </figure>;
}

// Replace the last list block, not the surrounding prose or source links.
// Bar labels and values come exclusively from the validated chart, never from the list.
function ChartBody({ section, chart }: { section: DetailSection; chart: DetailChart }) {
  const lines = section.body.trimEnd().split(/\r?\n/);
  let end = lines.length;
  while (end > 0 && !listLine(lines[end - 1].trim())) end--;
  let start = end;
  while (start > 0 && listLine(lines[start - 1].trim())) start--;
  const before = end ? lines.slice(0, start).join("\n") : section.body;
  const after = end ? [...lines.slice(start, end).filter(line => /https?:\/\//i.test(line)), ...lines.slice(end)].join("\n").trim() : "";
  return <>{before && <RichBody text={before}/>}<AlignedChart chart={chart} title={chapterTitle(section.title)}/>{after && <RichBody text={after}/>}</>;
}
function DocumentSection({ section, index, inventory }: { section: DetailSection; index: number; inventory?: ReactNode }) {
  return <section id={`report-section-${index}`} className="report-document-section"><header><span className="chapter-number">{String(index + 1).padStart(2, "0")}</span><h3><ProductText text={chapterTitle(section.title)}/></h3></header>{section.chart ? <ChartBody section={section} chart={section.chart}/> : <RichBody text={section.body}/ >}{inventory}{!!section.columns?.length && !!section.rows?.length && <DataTable columns={section.columns} rows={section.rows} caption={`${chapterTitle(section.title)}の比較・整理`}/ >}{!!section.sources?.length && <SourceLinks sources={section.sources}/>}</section>;
}
function Contents({ sections }: { sections: DetailSection[] }) { return <nav className="report-contents" aria-label="レポートの目次"><b>このレポートの内容</b><div>{sections.map((section,index) => <a href={`#report-section-${index}`} key={index}>{String(index + 1).padStart(2,"0")}　<ProductText text={chapterTitle(section.title)}/></a>)}</div></nav>; }

function LegacyReport({ text }: { text: string }) {
  const sections = parseSections(text);
  const conclusion = sections.find((section) => /結論|要約|総合評価/.test(section.title));
  return <div className="integrated-report report-document">
    <p className="report-version-note">このレポートは保存時の内容を表示しています。調査範囲・根拠区分・実行手順を詳しく整理する新しい形式は、次の解析から適用されます。</p>
    {conclusion && <section className="report-summary"><span className="panel-kicker">EXECUTIVE SUMMARY</span><h3>最初に押さえること</h3><RichBody text={conclusion.body}/></section>}
    <Contents sections={sections}/>
    {sections.map((section,index) => {
      if (/優先施策|アクションプラン|実施計画/.test(section.title)) return <section id={`report-section-${index}`} className="report-document-section" key={index}><header><span className="chapter-number">{String(index+1).padStart(2,"0")}</span><h3>{chapterTitle(section.title)}</h3></header><DataTable columns={["順", "実施すること", "根拠・理由", "手間・確認先と実行内容"]} rows={legacyActions(section.body)}/></section>;
      return <DocumentSection section={section} index={index} key={index}/>;
    })}
  </div>;
}

function parseProducts(value: unknown): Product[] {
  return records(value).map((item) => ({ id: stringValue(item.id), name: stringValue(item.name), price: stringValue(item.price), conditions: stringValue(item.conditions), source: stringValue(item.source), site: stringValue(item.site), reviewStatus: item.reviewStatus === undefined ? undefined : stringValue(item.reviewStatus), reviewReason: stringValue(item.reviewReason) }));
}
function parseReport(text: string): ReportDocument | null {
  try {
    const parsed = JSON.parse(text.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, ""));
    const value = isRecord(parsed?.report) ? parsed.report : parsed;
    if (!isRecord(value) || !Array.isArray(value.keyFindings)) return null;
    return { overallAssessment: stringValue(value.overallAssessment), keyMessage: stringValue(value.keyMessage),
      keyFindings: records(value.keyFindings).map((item) => ({ scope: item.scope === undefined ? undefined : stringValue(item.scope), id: stringValue(item.id), title: stringValue(item.title), severity: stringValue(item.severity), confidence: stringValue(item.confidence), impact: stringValue(item.impact), counterpoint: stringValue(item.counterpoint), verification: stringValue(item.verification), issue: stringValue(item.issue), evidence: stringValue(item.evidence), action: stringValue(item.action), sources: strings(item.sources) })),
      strengths: strings(value.strengths), limitations: strings(value.limitations), detailedReport: stringValue(value.detailedReport),
      actionPlan: records(value.actionPlan).map((item) => ({ scope: item.scope === undefined ? undefined : stringValue(item.scope), priority: stringValue(item.priority), action: stringValue(item.action), reason: stringValue(item.reason), effort: stringValue(item.effort), timing: stringValue(item.timing), findingIds: strings(item.findingIds), owner: stringValue(item.owner), steps: strings(item.steps), deliverable: stringValue(item.deliverable), metric: stringValue(item.metric), baseline: stringValue(item.baseline), target: stringValue(item.target), verification: stringValue(item.verification) })),
      qualityVersion: isRecord(value.qualityGate) && typeof value.qualityGate.version === "number" ? value.qualityGate.version : undefined,
      referenceFiles: records(value.referenceFiles).map((item) => ({ id: stringValue(item.id), title: stringValue(item.title), category: stringValue(item.category), truncated: item.truncated === true })).filter((item) => item.title),
      productInventory: parseProducts(value.productInventory),
      originalProductInventory: Array.isArray(value.originalProductInventory) ? parseProducts(value.originalProductInventory) : undefined,
      claimReviews: Array.isArray(value.claimReviews) ? records(value.claimReviews).map((item) => ({ agentId: stringValue(item.agentId), claim: stringValue(item.claim), decision: stringValue(item.decision), reason: stringValue(item.reason), sources: strings(item.sources) })) : undefined,
      researchCoverage: records(value.researchCoverage).map((item) => ({ targetId: stringValue(item.targetId), site: stringValue(item.site), status: stringValue(item.status), scope: stringValue(item.scope), limitation: stringValue(item.limitation), sources: strings(item.sources) })),
      detailSections: records(value.detailSections).map((section) => ({ title: stringValue(section.title), body: stringValue(section.body), chart: parseChart(section.chart), columns: strings(section.columns), rows: Array.isArray(section.rows) ? section.rows.filter(Array.isArray).map((row) => row.map((cell: unknown) => typeof cell === "string" || typeof cell === "number" ? String(cell) : "")) : [], sources: strings(section.sources) })),
      conflicts: records(value.conflicts).map((item) => ({ topic: stringValue(item.topic), resolution: stringValue(item.resolution), accounts: records(item.accounts).map((account) => ({ reportId: stringValue(account.reportId), sourceLabel: stringValue(account.sourceLabel), claim: stringValue(account.claim) })) })),
      provenance: records(value.provenance).map((item) => ({ reportId: stringValue(item.reportId), sourceLabel: stringValue(item.sourceLabel), createdAt: stringValue(item.createdAt), usedFor: stringValue(item.usedFor) })),
      merge: isRecord(value.merge) ? { model: stringValue(value.merge.model), sourceReportIds: strings(value.merge.sourceReportIds), mergedAt: stringValue(value.merge.mergedAt) } : undefined,
    };
  } catch { return null; }
}
// Only an absent scope keeps the legacy behavior; malformed/unknown scopes stay unclassified.
const scopeOf = (scope?: string) => scope === undefined || scope === "store" ? "store" : scope === "research" || scope === "verification" ? scope : "unclassified";
const scopeGroups = [
  { scope: "store", findingTitle: "何が問題で、どう変えるか", actionTitle: "担当者が実行できる改善計画", note: "優先度と根拠の確かさを分けて表示します。「改善仮説」「要確認」は、確認後に判断する項目です。" },
  { scope: "research", findingTitle: "調査側の追加確認", actionTitle: "調査側の追加確認・手順", note: "取得不足や調査上の疑問です。店舗の問題や改善施策としては扱いません。" },
  { scope: "verification", findingTitle: "店舗への確認事項", actionTitle: "店舗への確認事項・手順", note: "店舗の現行運用など、判断前に確認する事項です。確定した改善課題ではありません。" },
  { scope: "unclassified", findingTitle: "未分類の確認事項", actionTitle: "未分類の確認事項・手順", note: "区分を判定できないため、店舗の優先施策には含めていません。" },
];
export function recordedLinks(agent: { id: string; sources: string[]; toolSources?: string[]; directPages?: { url: string; status: string; retrievedAt?: string }[] }) {
  if (agent.id === "merge") return strings(agent.sources);
  const pages = agent.directPages?.filter(p => p.status === "retrieved" && p.retrievedAt).map(p => p.url) ?? [];
  return [...new Set([...strings(agent.toolSources), ...pages])];
}
function GourmetProductReferences({ text, report }: { text: string; report: ReportDocument | null }) {
  const products = report?.productInventory, originals = report?.originalProductInventory;
  if (!products?.length || !originals?.length) return null;
  const ids = new Set(text.replace(proseUrl, " ").match(productIdPattern)?.map(id => id.normalize("NFKC")));
  if (!products.some(product => product.id && ids.has(product.id.normalize("NFKC")))) return null;

  // Keep citations in the reviewed source column, separate from free-form product metadata.
  const mask = (value: string) => value.replace(proseUrl, "〔出典未確認〕");
  const forTable = (p: Product): Product => ({
    ...p, id: p.id && mask(p.id), name: mask(p.name), price: mask(p.price), conditions: mask(p.conditions),
    site: mask(p.site), reviewReason: p.reviewReason && mask(p.reviewReason),
  });
  return <details className="sources-block">
    <summary>商品番号から価格・提供条件・照合結果を確認</summary>
    <ReviewedInventory products={products.map(forTable)} originals={originals.map(forTable)}/>
  </details>;
}
export function isSavedSocial(agent: { id: string; provider: string }) {
  return agent.id === "social" && agent.provider === "Grok Bot（保存資料）";
}

export function SpecialistResearch({ text, sources = [], agentId, reportText, error, savedSocial = false }: { savedSocial?: boolean; text: string; sources?: string[]; agentId: string; reportText: string; error?: string }) {
  const recorded = new Set(sources);
  const visibleText = text.replace(proseUrl,
    url => recorded.has(url) ? url : "〔出典未確認〕");
  const report = parseReport(reportText);
  const reviews = report?.claimReviews?.filter((review) => review.agentId === agentId) || [];
  const decisions: Record<string, string> = { supported: "統合時に採用", conditional: "条件付きで採用", unverified: "未確認", rejected: "採用せず" };
  return <>
    {savedSocial ? <>
      <h3>保存資料の確認結果（未検証の主張を含む）</h3>
      <p className="report-reading-note">今回、Grok APIによるXの再検索は行っていません。資料ごとに対象期間が異なるため、過去の投稿と現在の状況を区別してください。</p>
    </> : <>
      <h3>専門AIの原調査（未検証の主張を含む）</h3>
      <p className="report-reading-note"><b>API応答取得≠全主張検証</b>。以下の原文には、誤りや未検証の主張が含まれる可能性があります。</p>
    </>}
    {reviews.length ? <section className="report-coverage"><h4>統合時の主張別の採否</h4><p className="report-reading-note">「統合時に採用」は統合担当の判断であり、原資料との意味の一致を保証するものではありません。記録のない主張の採否は推測しません。</p><div className="coverage-list">{reviews.map((review,index) =>
      <RecordedInlineUrls.Provider key={index} value={new Set([...sources, ...review.sources])}>
        <article className="coverage-item"><header><h4><LinkedText text={review.claim}/></h4><span>{decisions[review.decision] || "未確認（採否区分不明）"}</span></header><RichBody text={review.reason || "採否の理由は記録されていません。"}/><SourceLinks sources={review.sources}/></article>
      </RecordedInlineUrls.Provider>
    )}</div></section> : <p className="report-reading-note">この担当の主張別の採否記録はありません。原文は検証済みとは扱わず、統合での採用・棄却も推測しません。</p>}
    {error && <p className="agent-error">{error}</p>}
    {agentId === "gourmet" && <GourmetProductReferences text={text} report={report}/>}
    {savedSocial && !text ? <p>この店舗で参照できる保存資料がないため、Xの投稿内容や件数は未確認です。</p> :
    <section><h4>{savedSocial ? "保存資料の参照範囲と内容" : "原調査の全文（未検証の主張を含む）"}</h4>{visibleText !== text && <p className="muted">取得記録のないリンクは「出典未確認」と表示しています。</p>}<RecordedInlineUrls.Provider value={recorded}><TextPanel text={visibleText}/></RecordedInlineUrls.Provider></section>}
  </>;
}
const confidenceLabels: Record<string, string> = { confirmed: "公開情報で確認", inferred: "改善仮説", unverified: "要確認" };
const priorityLabels: Record<string, string> = { P0: "先に確認・対応", P1: "優先して実施", P2: "検証して検討" };
function ActionDetails({ action, index, findings }: { action: Action; index: number; findings: Finding[] }) {
  const related = findings.flatMap((finding,i) => finding.id && action.findingIds?.includes(finding.id) ? [{ finding, index: i }] : []);
  return <article id={`report-action-${index}`} className="action-detail">
    <header><span className={`action-priority priority-${action.priority}`}>{action.priority || index + 1}<small>{priorityLabels[action.priority || ""] || "実施案"}</small></span><div><h4><ProductText text={action.action}/></h4><div className="action-meta">{action.timing && <span>時期：<ProductText text={action.timing}/></span>}{action.owner && <span>担当案：<ProductText text={action.owner}/></span>}{action.effort && <span>手間：<ProductText text={action.effort}/></span>}</div></div></header>
    {action.reason && <RichBody text={action.reason}/>}
    {!!related.length && <div className="related-findings">対応する課題：{related.map(({ finding, index: findingIndex }) => <a href={`#report-finding-${findingIndex}`} key={findingIndex}>{finding.id} <ProductText text={finding.title}/></a>)}</div>}
    <div className="action-detail-grid">
      {!!action.steps?.length && <section><h5>実行の手順</h5><ol>{action.steps.map((step,i) => <li key={i}><LinkedText text={step}/></li>)}</ol></section>}
      {(action.deliverable || action.verification) && <section><h5>完了の目安・公開前の確認</h5>{action.deliverable && <p><LinkedText text={action.deliverable}/></p>}{action.verification && <p><LinkedText text={action.verification}/></p>}</section>}
      {(action.metric || action.baseline || action.target) && <section className="action-measurement"><h5>効果の確かめ方</h5><dl>{[["観測する指標",action.metric],["開始前の基準",action.baseline],["目標・判断方法",action.target]].filter(([,value]) => value).map(([label,value]) => <div key={label}><dt>{label}</dt><dd><LinkedText text={value || ""}/></dd></div>)}</dl></section>}
    </div>
  </article>;
}
function ResearchCoverage({ coverage }: { coverage: Coverage[] }) {
  const labels: Record<string,string> = { verified: "確認できた情報あり", partial: "一部のみ確認", unavailable: "確認できず" };
  return <section id="report-coverage" className="report-coverage"><div className="report-section-heading"><h3>何を確認できたか</h3></div><p className="report-reading-note">取得状況は情報を読めた範囲を表します。掲載内容の正しさや、実際の店舗運用を保証するものではありません。</p><div className="coverage-list">{coverage.map((item,index) => <article key={`${item.targetId}-${index}`} className={`coverage-item coverage-${item.status}`}><header><h4>{item.site}</h4><span>{labels[item.status || ""] || "確認範囲は本文参照"}</span></header>{item.scope && <RichBody text={item.scope}/ >}{item.limitation && <p className="coverage-limitation"><b>判断の制約</b><LinkedText text={item.limitation}/></p>}{!!item.sources?.length && <SourceLinks sources={item.sources}/>}</article>)}</div></section>;
}
function ProductInventory({ products }: { products: Product[] }) {
  return <div className="product-inventory"><h4>専門調査の商品記録（未照合を含む）</h4><p className="report-reading-note">専門調査が記録した内容を省略せず保持しています。現行価格・提供可否を保証するものではありません。税込区分や予約条件は、本文の照合結果と店舗の現行運用を確認してください。</p><DataTable sourceColumn={4} columns={["商品・コース", "記録価格", "記録された条件", "記録元", "出典"]} rows={products.map((product) => [[product.id, product.name].filter(Boolean).join(" · "), product.price || "未確認", product.conditions || "未確認", product.site, product.source])} caption="専門調査に残されたコース・商品の記録"/></div>;
}
function ReviewedInventory({ products, originals }: { products: Product[]; originals?: Product[] }) {
  const adopted = products.filter((product) => product.reviewStatus === "confirmed" || product.reviewStatus === "corrected");
  const unresolved = products.filter((product) => product.reviewStatus !== "confirmed" && product.reviewStatus !== "corrected");
  const labels: Record<string, string> = { confirmed: "照合済み", corrected: "訂正して採用", unverified: "未確認", rejected: "採用せず" };
  // Keep the existing five-column layout; the wide conditions cell also carries the decision and reason.
  const rows = (items: Product[]) => items.map((product) => [[product.id, product.name].filter(Boolean).join(" · "), product.price || "未確認", [product.conditions || "未確認", `採否：${labels[product.reviewStatus || ""] || "未確認（照合状態不明）"}`, `照合・訂正の理由：${product.reviewReason || "照合理由の記録なし。現行情報を確認してください。"}`].join("\n"), product.site, ["confirmed", "corrected"].includes(product.reviewStatus ?? "") ? product.source : "出典未確認"]);
  const columns = ["商品・コース", "記載価格", "提供条件・照合結果", "照合後の媒体", "出典"];
  return <div className="product-inventory"><h4>照合後の商品情報</h4><p className="report-reading-note">統合時の照合結果です。現行価格・提供可否を保証するものではありません。未確認・採用しなかった情報と原記録は、採用した情報と分けて表示します。</p>{adopted.length ? <DataTable sourceColumn={4} columns={columns} rows={rows(adopted)} caption="照合後の商品情報"/> : <p className="muted">照合して採用できた商品情報はありません。</p>}{!!unresolved.length && <section><h4>未確認・採用しなかった商品情報</h4><DataTable sourceColumn={4} columns={columns} rows={rows(unresolved)} caption="未確認・採用しなかった商品情報"/></section>}{originals !== undefined && <details className="sources-block"><summary>専門調査の商品原記録（未検証・訂正前）</summary><p className="report-reading-note">訂正前の媒体名や採用しなかった情報を含む原記録です。照合後の商品情報ではありません。</p>{originals.length ? <ProductInventory products={originals.map(p => adopted.some(a => a.source === p.source) ? p : { ...p, source: "出典未確認" })}/> : <p className="muted">商品原記録はありません。</p>}</details>}</div>;
}
function accountLine(account: { sourceLabel?: string; reportId?: string; claim: string }) {
  return [account.sourceLabel || account.reportId, account.claim].filter(Boolean).join(": ");
}
function formatReportDate(value?: string) {
  if (!value) return "";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : new Intl.DateTimeFormat("ja-JP", { dateStyle: "medium", timeZone: "Asia/Tokyo" }).format(date);
}
function ReconciliationDetails({ conflicts, provenance }: { conflicts?: Conflict[]; provenance?: Provenance[] }) {
  return <>
    {!!conflicts?.length && <DataTable columns={["論点", "各レポートの記述", "採用した判断"]} rows={conflicts.map((item) => [item.topic, item.accounts.map(accountLine).join("\n"), item.resolution || ""])} caption="元レポートの論点と採否"/>}
    {!!provenance?.length && <DataTable columns={["元レポート", "作成日", "この統合での使い方"]} rows={provenance.map((item) => [item.sourceLabel || item.reportId || "元レポート", formatReportDate(item.createdAt), item.usedFor || ""])} caption="用いた元レポート"/>}
  </>;
}
export function IntegratedReport({ text }: { text: string }) {
  const report = parseReport(text);
  if (!report) return <LegacyReport text={text}/>;
  const detailSections = report.detailSections?.length ? report.detailSections : report.detailedReport ? parseSections(report.detailedReport) : [];
  const labels: Record<string, string> = { high: "優先度：高", medium: "優先度：中", low: "優先度：低" };
  const actions = report.actionPlan || [];
  const priorityOrder: Record<string, number> = { P0: 0, P1: 1, P2: 2 };
  const storeActions = actions.map((action,index) => ({ action, index })).filter(({ action }) => scopeOf(action.scope) === "store");
  const firstActions = [...storeActions].sort((a,b) => (priorityOrder[a.action.priority || ""] ?? 3) - (priorityOrder[b.action.priority || ""] ?? 3) || a.index - b.index).slice(0, 3);
  const products = report.productInventory || [];
  const reviewedInventory = report.originalProductInventory !== undefined || products.some((product) => product.reviewStatus !== undefined);
  const inventory = reviewedInventory ? <ReviewedInventory products={products} originals={report.originalProductInventory}/> : products.length ? <ProductInventory products={products}/> : null;
  const inventoryTable = inventory && <ProductNames.Provider value={null}>{inventory}</ProductNames.Provider>;
  const names = new Map(products.map((product) => [product.id?.normalize("NFKC") ?? "",
    product.reviewStatus === "unverified" ? "未確認" : product.reviewStatus === "rejected" ? "不採用" : product.name.trim()]));
  const noticeTitle = "補足出典の確認範囲";
  const firstLimitation = report.limitations?.[0];
  const productSectionIndex = detailSections.findIndex((section) => /コース|メニュー|料金/.test(section.title));
  return <ProductNames.Provider value={names}><div className="integrated-report report-document">
    {(!report.qualityVersion || report.qualityVersion < 2) && <p className="report-version-note">このレポートは保存時の内容を表示しています。調査範囲・根拠区分・実行手順を詳しく整理する新しい形式は、次の解析から適用されます。</p>}
    {!!report.merge && <p className="report-reading-note">保存されたレポート{report.merge.sourceReportIds?.length ? `${report.merge.sourceReportIds.length}件` : ""}を突き合わせ、アプリの標準構成で1本にまとめた統合版です。</p>}
    {!!report.referenceFiles?.length && <details className="reference-used"><summary>参照したファイル（{report.referenceFiles.length}件）</summary><ul>{report.referenceFiles.map((file, index) => <li key={file.id || `${file.title}-${index}`}>{file.title}{file.category ? `（${file.category === "ng_words" ? "NGワード" : file.category === "recommended_words" ? "推奨ワード" : file.category === "site_improvement" ? "サイト改善" : file.category === "other" ? "その他" : file.category}）` : ""}{file.truncated ? " ・一部省略" : ""}</li>)}</ul></details>}
    <section className="report-summary"><span className="panel-kicker">EXECUTIVE SUMMARY</span><h3><ProductText text={report.overallAssessment || "総合評価"}/></h3><RichBody text={report.keyMessage || ""}/></section>
    {firstLimitation?.startsWith(noticeTitle) && <aside className="report-limitations">
      <h3>{noticeTitle}</h3>
      <div className="report-prose"><ProductText text={firstLimitation.slice(noticeTitle.length).replace(/^[：:\s]+/, "")}/></div>
    </aside>}
    <nav className="report-reading-nav" aria-label="レポートの読み進め方">{!!report.keyFindings.length && <a href="#report-findings">課題と根拠を見る <span>↓</span></a>}{!!actions.length && <a href="#report-actions">実行手順を見る <span>↓</span></a>}{!!report.researchCoverage?.length && <a href="#report-coverage">調査範囲を確かめる <span>↓</span></a>}{!!detailSections.length && <a href="#report-details">詳細な分析を読む <span>↓</span></a>}</nav>
    {!!firstActions.length && <section className="report-priorities"><div className="report-section-heading"><h3>{storeActions.length >= 3 ? "まず取り組む3項目" : "まず取り組むこと"}</h3></div><p className="report-reading-note">担当・時期・目標は実施案です。店舗で確認してから着手してください。</p><ol>{firstActions.map(({ action, index }) => <li key={index}><span className={`priority-tag priority-${action.priority}`}>{action.priority || index + 1}</span><a href={`#report-action-${index}`}><b><ProductText text={action.action}/></b><span><ProductText text={[priorityLabels[action.priority || ""], action.timing].filter(Boolean).join(" · ")}/></span></a><span aria-hidden="true">↓</span></li>)}</ol>{storeActions.length > 3 && <a className="all-actions-link" href="#report-actions-store">すべての施策と実行手順を見る（{storeActions.length}件） <span aria-hidden="true">↓</span></a>}</section>}
    {!!report.keyFindings.length && <div id="report-findings">{scopeGroups.map((group) => {
      const findings = report.keyFindings.map((finding,index) => ({ finding, index })).filter(({ finding }) => scopeOf(finding.scope) === group.scope);
      return !!findings.length && <section id={`report-findings-${group.scope}`} className="report-findings" key={group.scope}><div className="report-section-heading"><h3>{group.findingTitle}</h3></div><p className="report-reading-note">{group.note}</p><div className="finding-list">{findings.map(({ finding, index }) => <article id={`report-finding-${index}`} className={`finding-card severity-${finding.severity}`} key={index}><div className="finding-title"><span>{finding.id || `課題 ${index + 1}`}</span><span>{labels[finding.severity ?? ""] || "優先度は本文参照"}</span>{finding.confidence && <span className={`confidence-label confidence-${finding.confidence}`}>{confidenceLabels[finding.confidence] || "根拠は本文参照"}</span>}<h4><ProductText text={finding.title}/></h4></div><RichBody text={finding.issue || ""}/>{finding.impact && <div className="finding-impact"><b>お客様・店舗への影響</b><RichBody text={finding.impact}/></div>}<div className="finding-detail-grid">{finding.evidence && <div className="finding-evidence"><b>根拠と確認範囲</b><RichBody text={finding.evidence}/></div>}{finding.action && <div className="finding-action"><b>具体的な変更案</b><RichBody text={finding.action}/></div>}</div>{(finding.counterpoint || finding.verification) && <div className="finding-verification">{finding.counterpoint && <div><b>別の解釈・反証</b><RichBody text={finding.counterpoint}/></div>}{finding.verification && <div><b>実行前に確認すること</b><RichBody text={finding.verification}/></div>}</div>}{!!finding.sources?.length && <SourceLinks sources={finding.sources}/>}</article>)}</div></section>;
    })}</div>}
    {!!actions.length && <div id="report-actions">{scopeGroups.map((group) => {
      const groupedActions = actions.map((action,index) => ({ action, index })).filter(({ action }) => scopeOf(action.scope) === group.scope);
      return !!groupedActions.length && <section id={`report-actions-${group.scope}`} className="report-actions" key={group.scope}><h3>{group.actionTitle}</h3>{group.scope !== "store" && <p className="report-reading-note">{group.note}</p>}<div className="action-detail-list">{groupedActions.map(({ action, index }) => <ActionDetails action={action} index={index} findings={report.keyFindings} key={index}/>)}</div></section>;
    })}</div>}
    {!!report.strengths?.length && <section className="report-strengths"><h3>活かせる強み</h3><RichBody text={report.strengths.map((item) => `・${item}`).join("\n")}/></section>}
    {!!report.researchCoverage?.length && <ResearchCoverage coverage={report.researchCoverage}/>}
    {!!report.limitations?.length && <aside className="report-limitations"><h3>判断前に押さえる制約</h3><RichBody text={report.limitations.map((item) => `・${item}`).join("\n")}/></aside>}
    {!!detailSections.length && <div id="report-details"><div className="report-section-heading"><h3>根拠と比較から読む詳細分析</h3></div><Contents sections={detailSections}/></div>}
    {!!report.detailSections?.length && report.detailedReport && <section className="report-document-section"><header><h3>分析の前提と読み方</h3></header><RichBody text={report.detailedReport}/></section>}
    {productSectionIndex < 0 && inventoryTable}
    {detailSections.map((section,index) => <DocumentSection section={section} index={index} inventory={index === productSectionIndex ? inventoryTable : undefined} key={index}/>)}
    {!!(report.conflicts?.length || report.provenance?.length) && !detailSections.some((section) => /突き合わせ|出典の整理/.test(section.title)) && <section id="report-reconciliation" className="report-document-section"><header><span className="chapter-number">{String(detailSections.length + 1).padStart(2, "0")}</span><h3>元レポートの突き合わせ</h3></header><p className="report-reading-note">矛盾や日付の違う記述は、新しい公式の一次情報を優先して整理しています。</p><ReconciliationDetails conflicts={report.conflicts} provenance={report.provenance}/></section>}
  </div></ProductNames.Provider>;
}
