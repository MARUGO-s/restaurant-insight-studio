import { useEffect, useRef } from "react";
import { groupReportsByStore, reportStoreKey } from "./lib/store-identity";

export type MergeReport = {
  id: string;
  storeName: string;
  storeUrl?: string | null;
  source?: string;
  shared?: boolean;
  createdAt: string;
  groupName?: string | null;
  selectedSites?: { id: string; name: string; url: string }[];
  unverifiedHermesSlug?: string;
  issue?: { id: string; store_slug: string; report_date: string; revision: number };
};

export function mergeSelectionError(chosen: MergeReport[]) {
  if (chosen.length < 2 || chosen.length > 8) return "統合するレポートを2件以上、8件以内で選んでください";
  if (chosen.every(report => report.unverifiedHermesSlug !== undefined)) {
    return "統合先の支店の公式URLが未確認です。店舗名だけでは紐付けられません。";
  }
  if (new Set(chosen.map(report => (report.issue?.id ?? report.id).toLowerCase())).size !== chosen.length) {
    return "同じIDのレポートを重複して選択できません。片方のチェックを外してください。";
  }
  return "";
}

function isMergedReport(report: { source?: string }) {
  return report.source === "merged";
}

function isSharedReport(report: { source?: string; shared?: boolean }) {
  return report.shared === true || report.source === "gourmet_checker";
}

function reportKind(report: { source?: string; shared?: boolean }) {
  if (isMergedReport(report)) return "merged" as const;
  if (isSharedReport(report)) return "checker" as const;
  return "app" as const;
}

function SourceBadge({ report }: { report: MergeReport }) {
  const kind = reportKind(report);
  if (report.issue) return <span className="source-badge source-badge-hermes">Hermes</span>;
  const label = kind === "merged" ? "統合版" : kind === "checker" ? "Grok Bot" : "アプリ分析";
  return <span className={`source-badge source-badge-${kind}`}>{label}</span>;
}

function dateLabel(value: string) {
  return new Date(value).toLocaleString("ja-JP", { dateStyle: "medium", timeStyle: "short" });
}

type MergeDialogProps = {
  reports: MergeReport[];
  selectedIds: string[];
  confirmMixedStores: boolean;
  busy?: boolean;
  hermesLoading?: boolean;
  hermesError?: boolean;
  onRetryHermes?: () => void;
  onToggle: (id: string) => void;
  onSelectGroup: (ids: string[]) => void;
  onConfirmMixedChange: (checked: boolean) => void;
  onClose: () => void;
  onStart: () => void;
};

export function MergeDialog({
  reports,
  selectedIds,
  confirmMixedStores,
  busy, hermesLoading, hermesError, onRetryHermes,
  onToggle,
  onSelectGroup,
  onConfirmMixedChange,
  onClose,
  onStart,
}: MergeDialogProps) {
  const dialogRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    dialogRef.current?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      previous?.focus?.();
    };
  }, [onClose]);

  const groups = groupReportsByStore(reports);
  const newest = new Map<string, number>();
  const editionKey = (issue: NonNullable<MergeReport["issue"]>) => `${issue.store_slug}:${issue.report_date}`;
  for (const { issue } of reports) {
    if (issue) newest.set(editionKey(issue), Math.max(newest.get(editionKey(issue)) ?? 0, issue.revision));
  }
  const autoGroups = groups.filter((group) => group.reports.filter((report) => !isMergedReport(report) && !report.issue).length >= 2);
  const chosen = reports.filter((report) => selectedIds.includes(report.id));
  const mixed = new Set(chosen.map(reportStoreKey)).size > 1;
  const selectionError = mergeSelectionError(chosen);

  return (
    <div className="merge-dialog-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <div
        className="panel form-panel merge-panel merge-dialog"
        id="merge-panel"
        role="dialog"
        aria-modal="true"
        aria-labelledby="merge-dialog-title"
        tabIndex={-1}
        ref={dialogRef}
      >
        <header className="merge-dialog-head">
          <div>
            <span className="panel-kicker">MERGE REPORTS</span>
            <h2 id="merge-dialog-title">同じ店舗のレポートを統合</h2>
          </div>
          <button type="button" className="text-button" onClick={onClose}>閉じる</button>
        </header>
        <p className="form-intro muted">いま開いているタブに関係なく、保存したレポートから2〜8件を選べます。統合を実行すると、選んだレポートの本文を外部AI（OpenAI）に送り、統合版を作成します。Hermes原本は1件ずつ選んでください。同じ店舗・同じ号は1つの版だけを選べます。</p>
        {hermesError ? <p role="alert">Hermesの候補をすべて読み込めませんでした。<button type="button" onClick={onRetryHermes}>再試行</button></p>
          : hermesLoading && <p role="status">Hermesの候補を読み込み中…</p>}
        {!autoGroups.length && !reports.some(report => report.issue) && (
          <p className="merge-empty-note" role="status">同じ店舗として自動でまとめられるレポートは見つかりませんでした。下の一覧から任意のレポートを2件以上選ぶと統合できます。</p>
        )}
        {groups.length ? groups.map((group) => (
          <div className="merge-group" key={group.key}>
            <div className="merge-group-head">
              <b>{group.storeName}</b>
              {group.storeUrl && <small>{group.storeUrl}</small>}
              <span>{group.reports.length}件</span>
              {group.reports.filter(report => !report.issue).length >= 2 && (
                <button type="button" className="text-button" onClick={() => onSelectGroup(group.reports.filter(report => !report.issue).map((report) => report.id))}>{group.reports.some(report => report.issue) ? "この店舗を選ぶ（Hermes以外）" : "この店舗を選ぶ"}</button>
              )}
            </div>
            {group.reports.map((report) => {
              const checked = selectedIds.includes(report.id);
              return (
                <label className="merge-option" key={report.id}>
                  <input type="checkbox" checked={checked} onChange={() => onToggle(report.id)} />
                  <span className="merge-option-body">
                    <span className="merge-option-title">{report.storeName}<SourceBadge report={report} /></span>
                    <small>{report.issue ? `${report.issue.report_date}号 · 第${report.issue.revision}版${report.issue.revision !== newest.get(editionKey(report.issue)) ? "（旧版）" : ""}` : dateLabel(report.createdAt)}</small>
                  </span>
                </label>
              );
            })}
          </div>
        )) : <p className="muted history-empty">統合できるレポートがまだありません。</p>}
        {mixed && (
          <label className="merge-mixed">
            <input type="checkbox" checked={confirmMixedStores} onChange={(event) => onConfirmMixedChange(event.target.checked)} />
            異なる店舗のレポートを含めて統合することを確認しました
          </label>
        )}
        {selectionError && chosen.length >= 2 && <p role="status">{selectionError}</p>}
        <button type="button" className="primary-button" disabled={!!busy || !!selectionError || (mixed && !confirmMixedStores)} onClick={onStart}>
          {`選んだ${chosen.length}件を統合する`}
        </button>
      </div>
    </div>
  );
}
