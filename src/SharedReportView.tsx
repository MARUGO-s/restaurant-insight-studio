import { useCallback, useEffect, useLayoutEffect, useRef, useState, type FormEvent, type MouseEvent, type ReactNode } from "react";
import { IntegratedReport, SourceLinks } from "./ReportView";
import { SharedAnswer } from "./SharedAnswer";

export type SharedReport = {
  storeName: string;
  createdAt: string;
  report: string;
  reportSources: string[];
  questionEnabled?: boolean;
};

export function shareTokenFromFragment(fragment: string) {
  return /^#[a-f0-9]{64}$/.test(fragment) ? fragment.slice(1) : null;
}

class ShareError extends Error {
  constructor(readonly status: number) { super('Shared report request failed'); }
}

async function shareRequest(baseUrl: string, token: string, signal: AbortSignal, grant: string | null, body?: Record<string, string>) {
  const url = new URL("/functions/v1/restaurant-report-share", baseUrl);
  const response = await fetch(url, {
    method: body ? 'POST' : 'GET',
    headers: { "X-Report-Share-Token": token, ...(grant ? { 'X-Report-View-Grant': grant } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    credentials: "omit",
    redirect: "error",
    cache: "no-store",
    referrerPolicy: "no-referrer",
    signal,
  });
  if (!response.ok) throw new ShareError(response.status);
  return response.json() as Promise<unknown>;
}

function parseReport(data: unknown): SharedReport {
  if (!data || typeof data !== "object") throw new Error("Invalid report response");
  const { storeName, createdAt, report, reportSources } = data as Partial<SharedReport>;
  if (typeof storeName !== "string" || typeof createdAt !== "string" || !Number.isFinite(Date.parse(createdAt)) ||
    typeof report !== "string" || !report.trim() || !Array.isArray(reportSources) || !reportSources.every((value) => typeof value === "string")) {
    throw new Error("Invalid report response");
  }
  return { storeName, createdAt, report, reportSources, questionEnabled: (data as Partial<SharedReport>).questionEnabled === true };
}

function followReportSection(event: MouseEvent<HTMLElement>) {
  const link = event.target instanceof Element && event.target.closest('a[href^="#report-"]');
  const href = link && link.getAttribute("href");
  if (!href) return;
  const section = document.getElementById(href.slice(1));
  if (!section || !event.currentTarget.contains(section)) return;
  event.preventDefault();
  // The fragment holds the capability. Scroll without replacing it.
  section.tabIndex = -1;
  section.focus({ preventScroll: true });
  section.scrollIntoView();
}

export function SharedReportDocument({ data, children }: { data: SharedReport; children?: ReactNode }) {
  const date = new Intl.DateTimeFormat("ja-JP", { dateStyle: "long", timeStyle: "short", timeZone: "Asia/Tokyo" });
  return <main className="shared-report" onClick={followReportSection}>
    <header className="shared-report-header">
      <p>店舗分析レポート</p>
      <h1>{data.storeName}</h1>
      <time dateTime={data.createdAt}>{date.format(new Date(data.createdAt))} 作成</time>
    </header>
    {children}
    <article id="report-content" className="panel report-panel">
      <IntegratedReport text={data.report}/>
      {!!data.reportSources.length && <details className="sources-block">
        <summary>レポートの参照URLを見る</summary><SourceLinks sources={data.reportSources}/>
      </details>}
    </article>
  </main>;
}

const EXPIRED = '閲覧の有効期限が切れたか、閲覧できなくなりました。パスワードをもう一度入力してください。';
const VIEW_DURATION = 30 * 60 * 1000;
const QUESTION_EXAMPLES = [
  { label: '一番先にやるべきことは？', tail: '店長が今日着手できることを1つに絞り、なぜ優先するのか、根拠と最初の一手を教えてください。' },
  { label: 'サイトごとの掲載の違いは？', tail: '営業時間・価格・予約条件など、来店判断に影響する違いを、媒体・記載内容・観測日で比較してください。' },
  { label: 'お客様の評価・不満は？', tail: '口コミやSNSで確認できた、残したい強みと改善したい点を具体例で教えてください。確認件数や調査の限界も示してください。' },
  { label: '前回から何が変わった？', tail: '改善を確認できた点、残る課題、その後が未確認の点を観測日つきで分けてください。前回資料がなければ明記してください。' },
  { label: 'どう直して、効果を確かめる？', tail: '主な改善案について、誰が・どこを・どう直すか、完了の確認方法と改善後に見る指標を教えてください。' },
].map(({ label, tail }) => ({ label, prompt: `${label} ${tail}` }));
type Access = { grant: string; until: number; report: SharedReport };

function Unavailable() {
  return <main className="shared-report shared-report-message"><h1>店舗分析レポート</h1><p role="status">この共有リンクではレポートを閲覧できません。</p></main>;
}

function ReportVisit({ baseUrl, token }: { baseUrl: string; token: string }) {
  const [access, setAccess] = useState<Access | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [question, setQuestion] = useState('');
  const [selectedExamplePrompt, setSelectedExamplePrompt] = useState<string | null>(null);
  const [remaining, setRemaining] = useState<number | 'unknown' | null>(null);
  const [refreshKey, refreshQuota] = useState(0);
  const [answers, setAnswers] = useState<{ question: string; answer: string }[]>([]);
  const [confirmReset, setConfirmReset] = useState(false);
  const [resetNotice, setResetNotice] = useState('');
  const questionInput = useRef<HTMLTextAreaElement>(null);
  const resetButton = useRef<HTMLButtonElement>(null);
  const password = useRef<HTMLInputElement>(null);
  const active = useRef<AbortController | null>(null);
  const lock = useCallback((message: string) => {
    active.current?.abort(); active.current = null;
    setBusy(false); setRemaining(null); setAccess(null); setQuestion(''); setAnswers([]); setConfirmReset(false); setResetNotice(''); setError(message);
    setSelectedExamplePrompt(null);
    document.title = '店舗分析レポート';
  }, []);
  useEffect(() => () => { active.current?.abort(); active.current = null; }, []);
  useEffect(() => {
    if (!access) return;
    const check = () => { if (Date.now() >= access.until) lock(EXPIRED); };
    const timeout = window.setTimeout(() => lock(EXPIRED), Math.max(0, access.until - Date.now()));
    document.addEventListener('visibilitychange', check);
    window.addEventListener('focus', check);
    return () => { clearTimeout(timeout); document.removeEventListener('visibilitychange', check); window.removeEventListener('focus', check); };
  }, [access, lock]);

  // Read the effective allowance from the server, never infer it from this tab's answers.
  useEffect(() => {
    if (!access?.report.questionEnabled || busy) return;
    let disposed = false, pending: AbortController | null = null;
    async function refresh() {
      if (disposed || !access || active.current || document.hidden) return;
      if (Date.now() >= access.until) { lock(EXPIRED); return; }
      pending?.abort();
      const request = new AbortController(); pending = request;
      const timeout = window.setTimeout(() => request.abort(), 10_000);
      const current = () => !disposed && pending === request && !active.current;
      try {
        const data = await shareRequest(baseUrl, token, request.signal, access.grant, { action: 'quota' });
        if (!current()) return;
        const n = data && typeof data === 'object' && 'remaining' in data ? data.remaining : null;
        setRemaining(typeof n === 'number' && Number.isInteger(n) && n >= 0 && n <= 10 ? n : 'unknown');
      } catch (e) {
        if (!current()) return;
        if (e instanceof ShareError && [401,403,404].includes(e.status)) lock(EXPIRED);
        else setRemaining('unknown');
      } finally { clearTimeout(timeout); }
    }
    void refresh();
    const tick = window.setInterval(refresh, 60_000);
    const dayMs = 86_400_000;
    const midnight = window.setTimeout(refresh, dayMs - (Date.now() + 9 * 3_600_000) % dayMs + 50);
    window.addEventListener('focus', refresh); document.addEventListener('visibilitychange', refresh);
    return () => { disposed = true; pending?.abort(); clearTimeout(midnight); clearInterval(tick);
      window.removeEventListener('focus', refresh); document.removeEventListener('visibilitychange', refresh); };
  }, [access, baseUrl, token, busy, lock, refreshKey]);

  // One active request per visit, including synchronous repeat submits before a render.
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (active.current || shareTokenFromFragment(window.location.hash) !== token) return;
    const opened = !!access;
    if (access && Date.now() >= access.until) { lock(EXPIRED); return; }
    if (access ? !access.report.questionEnabled || typeof remaining !== 'number' || remaining <= 0 || !question.trim() : !password.current?.value) return;
    const controller = new AbortController();
    active.current = controller; setBusy(true); setError(''); setConfirmReset(false); setResetNotice(''); if (opened) setRemaining(null);
    const current = () => active.current === controller && shareTokenFromFragment(window.location.hash) === token;
    const timeout = window.setTimeout(() => controller.abort(), opened ? 120_000 : 30_000);
    try {
      if (!access) {
        const until = Date.now() + VIEW_DURATION;
        const pending = shareRequest(baseUrl, token, controller.signal, null, { action: 'open', password: password.current!.value });
        password.current!.value = '';
        const response = await pending;
        if (!current()) return;
        if (!response || typeof response !== 'object' || !('grant' in response) || typeof response.grant !== 'string' || response.grant.length !== 64 || !/^[a-f0-9]{64}$/.test(response.grant)) throw new Error('Invalid grant');
        const grant = response.grant;
        const report = parseReport(await shareRequest(baseUrl, token, controller.signal, grant));
        if (!current()) return;
        if (Date.now() >= until) { lock(EXPIRED); return; }
        document.title = `${report.storeName} | 店舗分析レポート`;
        setAccess({ grant, until, report });
      } else {
        const text = question.trim();
        const response = await shareRequest(baseUrl, token, controller.signal, access.grant, { action: 'question', question: text, requestId: crypto.randomUUID() });
        if (!current()) return;
        if (Date.now() >= access.until) { lock(EXPIRED); return; }
        if (!response || typeof response !== 'object' || !('answer' in response) || typeof response.answer !== 'string' || !response.answer.trim()) throw new Error('Invalid answer');
        const answer = response.answer;
        setAnswers(previous => [...previous, { question: text, answer }]); setQuestion('');
        setSelectedExamplePrompt(null);
      }
    } catch (e) {
      if (!current()) return;
      const status = e instanceof ShareError ? e.status : 0;
      if (status === 404) { lock(''); setUnavailable(true); }
      else if (status === 401 || status === 403) lock(opened ? EXPIRED : 'レポートを開けませんでした。閲覧パスワードと共有リンクを確認してください。');
      else if (status === 429) setError(opened ? '本日の質問回数の上限に達しました。' : '試行回数が制限されています。時間をおいてお試しください。');
      else if (opened) setError(status === 409 ? 'この質問はすでに受け付けたか、処理中です。自動では再送しません。' : '回答を確認できませんでした。質問は自動では再送しません。');
      else setError('レポートを開けませんでした。時間をおいてお試しください。');
    } finally {
      clearTimeout(timeout);
      if (active.current === controller) { active.current = null; setBusy(false); }
    }
  }

  const canChooseExample = !busy && (!question.trim() || selectedExamplePrompt !== null);

  function chooseExample(prompt: string) {
    if (!canChooseExample || active.current) return;
    setQuestion(prompt);
    setSelectedExamplePrompt(prompt);
    questionInput.current?.focus();
  }

  function resetConversation() {
    if (busy || active.current || !answers.length || !confirmReset) return;
    // Answers are in-memory only. Do not abort a request, change quota, or erase the draft.
    setAnswers([]);
    setConfirmReset(false);
    setResetNotice('このタブのやり取りをリセットしました。');
  }

  useLayoutEffect(() => {
    const input = questionInput.current;
    if (!resetNotice || !input || input.disabled) return;
    // Restore focus after the transcript and confirmation have been removed.
    input.focus({ preventScroll: true });
    const { top, bottom } = input.getBoundingClientRect();
    if (top < 0 || bottom > window.innerHeight) {
      input.scrollIntoView({ block: 'nearest', behavior: 'instant' });
    }
  }, [resetNotice]);

  if (unavailable) return <Unavailable/>;
  if (!access) return <main className="shared-report shared-report-message"><section className="panel share-opener">
    <span className="panel-kicker">SHARED REPORT</span><h1>店舗分析レポート</h1>
    <p id="share-open-help">共有元から案内された閲覧パスワードを入力してください。</p>
    <form onSubmit={submit} autoComplete="off"><label htmlFor="share-password">閲覧パスワード</label>
      <input id="share-password" ref={password} type="password" autoComplete="off" aria-describedby="share-open-help" required disabled={busy}/>
      <button className="primary-button" disabled={busy}>{busy ? '確認しています…' : 'レポートを開く'}</button>
    </form>{error && <p role="alert">{error}</p>}
  </section></main>;
  return <SharedReportDocument data={access.report}>{access.report.questionEnabled && <section className="panel qa-panel share-followup" aria-labelledby="share-question-title">
    <div className="share-qa-header">
      <div><span className="panel-kicker">AI QUESTIONS</span><h2 id="share-question-title">レポートに質問する</h2></div>
      <a href="#report-content" className="share-report-jump">レポート本文へ ↓</a>
    </div>
    <div className="share-question-limit" id="share-question-limit" aria-live="polite" aria-atomic="true">
      <strong>{typeof remaining === 'number' ? `今日はあと${remaining}回` : remaining === 'unknown' ? '残り回数を確認できません' : '残り回数を確認中…'}</strong>
      <span>このリンクからの質問は1日10回までです（日本時間）。</span>
      {remaining === 0 && <span>本日の質問枠を使い切りました。</span>}
      {remaining === 'unknown' && <button type="button" onClick={() => refreshQuota(v => v+1)}>残り回数を再確認</button>}
    </div>
    <form className="question-form" onSubmit={submit} autoComplete="off">
      <textarea ref={questionInput} rows={question.length > 24 ? 7 : 1} aria-label="質問" aria-describedby="share-question-limit" placeholder="営業時間や施策を質問…" maxLength={2000} disabled={busy} value={question}
        onInput={() => setSelectedExamplePrompt(null)} onChange={e => setQuestion(e.target.value)} onKeyDown={e => {
        if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
        e.preventDefault();
        if (!e.repeat) e.currentTarget.form?.requestSubmit();
      }}/>
      <button type="submit" disabled={busy || typeof remaining !== 'number' || remaining <= 0 || !question.trim()}>{busy ? '回答中…' : '送信　↗'}</button>
    </form>
    {error && <p role="alert">{error}</p>}
    <div className="share-question-examples" role="group" aria-labelledby="share-question-examples-title" aria-describedby="share-question-examples-help">
      <div className="share-examples-heading"><span id="share-question-examples-title">質問例</span>
        <small id="share-question-examples-help">{!canChooseExample && !busy ? '入力中の質問はそのまま残ります。' : '選んだ例文は入力欄に入ります。送信はされません。'}</small>
      </div>
      <ul>{QUESTION_EXAMPLES.map(({ label, prompt }) => <li key={label}>
        <button type="button" onClick={() => chooseExample(prompt)} disabled={!canChooseExample} data-selected={selectedExamplePrompt === prompt ? 'true' : undefined}>{label}</button>
      </li>)}</ul>
    </div>
    <details className="share-qa-help">
      <summary>回答の範囲と質問回数について</summary>
      <p>AIは公開されたレポート本文だけをもとに回答します。質問と回答はこのタブだけに表示されます。個人情報は入力しないでください。</p>
      <p>上限は1リンク10回／日、全体では対象店舗数×10回／日（日本時間）。質問を許可した有効なリンクがある店舗だけを数え、同じ店舗に複数のリンクがあっても1店舗とします。</p>
    </details>
    {!!answers.length && <div className="share-qa-history-header">
      <h3>このタブのやり取り</h3><button ref={resetButton} type="button" aria-expanded={confirmReset} onClick={() => setConfirmReset(v => !v)} disabled={busy}>やり取りをリセット</button>
    </div>}
    {confirmReset && <div className="share-reset-confirm">
      <p>このタブのやり取りを消します。使用済みの質問回数は戻りません。</p>
      <div><button type="button" onClick={() => { setConfirmReset(false); resetButton.current?.focus({ preventScroll: true }); }}>キャンセル</button><button type="button" onClick={resetConversation}>リセットする</button></div>
    </div>}
    <div className="conversation" aria-live="polite">{answers.map((item, i) => <div key={i} className="qa-pair"><div className="question-bubble">{item.question}</div><div className="answer-bubble"><SharedAnswer text={item.answer} question={item.question}/></div></div>)}</div>
    <div className="share-reset-status" role="status">{resetNotice}</div>
  </section>}</SharedReportDocument>;
}

export function SharedReportPage({ baseUrl, token }: { baseUrl: string; token: string | null }) {
  return token ? <ReportVisit key={`${baseUrl}:${token}`} baseUrl={baseUrl} token={token}/> : <Unavailable/>;
}
