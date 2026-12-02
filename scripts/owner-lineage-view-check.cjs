// 実際の Studio と Supabase SDK を使用。すべての通信は架空の応答で完結させる。
// NODE_PATH="$TMPDIR/ris-evidence-tools/node_modules" CHROME_PATH="$TMPDIR/chromium" node scripts/owner-lineage-view-check.cjs
// 任意：上記ブラウザー環境で node scripts/owner-lineage-pg-test.cjs --demo | node scripts/owner-lineage-view-check.cjs --pg-demo-stdin
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const root = path.resolve(__dirname, '..');
const origin = 'http://127.0.0.1:43621', base = '/restaurant-insight-studio/';
const api = 'https://lineage-fixture.invalid';
const rpc = '/rest/v1/rpc/restaurant_insight_owner_lineage';
const id = n => `a0000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const makeReport = (n, storeName, source, shared = false) => ({ id: id(n), storeName, source, shared,
  storeUrl: '', createdAt: '2026-11-12T00:00:00Z', groupName: null, agents: [], critique: '', critiqueSources: [],
  report: '架空の表示確認用レポートです。', reportSources: [], followups: [] });
const ordinary = makeReport(1, '見本の単体店', 'insight_studio');
const current = makeReport(2, '見本の統合店', 'merged');
const second = makeReport(3, '別店舗の統合版', 'merged');
const shared = makeReport(4, '共同閲覧の統合版', 'merged', true);
const sibling = makeReport(5, current.storeName, 'merged');
const reports = [ordinary, current, second, shared, sibling];
const userId = id(100);
function sessionFor(uid, visit = 1, generation = 0) {
  const user = { id: uid, email: `sample-${uid.slice(-3)}@example.invalid`, aud: 'authenticated', role: 'authenticated', app_metadata: {}, user_metadata: {} };
  const exp = Math.floor(Date.now() / 1000) + 3600 + generation;
  const jwt = [{ alg: 'HS256', typ: 'JWT' }, { sub: uid, exp, role: 'authenticated', session_id: id(200 + visit) }, 'fixture'].map(v => Buffer.from(JSON.stringify(v)).toString('base64url')).join('.');
  return { user, expires_at: exp, expires_in: 3600, token_type: 'bearer', refresh_token: generation ? `fixture-${visit}-${generation}` : `fixture-${visit}`, access_token: jwt };
}
const sessions = [sessionFor(userId), sessionFor(id(101), 2), sessionFor(userId, 3)];
const node = (n, kind, title, createdAt = null, extra = {}) => ({ id: id(n), kind, title, createdAt, issue: null, revision: null, ...extra });
const records = {
  root: node(2, 'merged', '表示中の架空記録', '2026-11-10T16:30:00Z'),
  left: node(10, 'merged', '同名の統合記録', '2026-11-07T16:04:00Z'),
  right: node(11, 'merged', '同名の統合記録', '2026-11-14T03:02:00Z'),
  reused: node(12, 'merged', '共通の統合版', '2026-11-04T03:00:00Z'),
  app: node(13, 'insight_studio', '同名の原本', '2026-10-30T00:00:00Z'),
  checker: node(14, 'gourmet_checker', '同名の原本', '2026-10-31T00:00:00Z'),
  hermes: node(15, 'hermes', '週次調査'.repeat(12), '2026-11-30T15:00:00Z', { issue: '2026-10-25', revision: 2 }),
};
const edge = (out, src, position) => ({ output: records[out].id, source: records[src].id, position });
// 行配列の順、保存日、同じ店名のどれにも依存できない。共通統合版より下の原本も二重計上しない。
const graph = { complete: true, directCount: 2, mergeCount: 4, leafCount: 3, unresolvedCount: 0,
  nodes: [records.hermes, records.checker, records.right, records.reused, records.app, records.root, records.left],
  edges: [edge('root', 'right', 2), edge('right', 'checker', 2), edge('reused', 'app', 2), edge('left', 'app', 2),
    edge('right', 'reused', 1), edge('root', 'left', 1), edge('reused', 'hermes', 1), edge('left', 'reused', 1)] };
async function assets() {
  const out = await require('esbuild').build({ stdin: { resolveDir: root, contents: "import './src/main'; import {supabase} from './src/lib/supabase'; window.fixtureAuth = supabase.auth;" },
    bundle: true, write: false, outfile: 'studio.js', jsx: 'automatic', format: 'iife',
    define: { 'process.env.NODE_ENV': '"production"', 'import.meta.env': JSON.stringify({ BASE_URL: base, VITE_SUPABASE_URL: api, VITE_SUPABASE_PUBLISHABLE_KEY: 'synthetic-only' }) } });
  return new Map(out.outputFiles.map(file => [path.basename(file.path), file.text]));
}
async function fixture(browser, bundle, { width = 1280, session = sessions[0], ownerReports = reports, accounts = sessions, refreshes = new Map() } = {}) {
  const context = await browser.newContext({ viewport: { width, height: 844 }, timezoneId: 'America/Los_Angeles', isMobile: width === 390, hasTouch: width === 390, serviceWorkers: 'block', offline: true });
  const errors = [], calls = [], state = { reply: () => ({ json: graph }) };
  if (session) await context.addInitScript(({ session, origin }) => {
    if (location.origin === origin) localStorage.setItem('sb-lineage-fixture-auth-token', JSON.stringify(session));
  }, { session, origin });
  await context.route('**/*', async route => {
    const req = route.request(), u = new URL(req.url());
    try {
      if (u.origin === origin && u.pathname === base) return route.fulfill({ contentType: 'text/html; charset=utf-8', body: fs.readFileSync(path.join(root, 'index.html'), 'utf8').replace('<script type="module" src="/src/main.tsx"></script>', '<link rel="stylesheet" href="studio.css"><script defer src="studio.js"></script>') });
      if (u.origin === origin && ['studio.css', 'studio.js'].includes(u.pathname.slice(base.length)) && u.pathname.startsWith(base)) return route.fulfill({ contentType: u.pathname.endsWith('.css') ? 'text/css' : 'application/javascript', body: bundle.get(u.pathname.slice(base.length)) });
      if (u.origin === 'https://fonts.googleapis.com' && u.pathname === '/css2') return route.fulfill({ contentType: 'text/css', body: '' });
      assert.equal(u.origin, api, '許可していない通信');
      if (u.pathname === '/auth/v1/token' && u.searchParams.get('grant_type') === 'refresh_token') {
        assert.equal(req.method(), 'POST');
        const refreshed = refreshes.get(req.postDataJSON().refresh_token);
        assert.ok(refreshed, '架空の更新トークンのみ');
        return route.fulfill({ json: refreshed });
      }
      const auth = accounts.find(s => req.headers().authorization === 'Bearer ' + s.access_token);
      assert.ok(auth, '架空の所有者セッションのみ');
      if (u.pathname === '/auth/v1/user' && req.method() === 'GET') return route.fulfill({ json: auth.user });
      if (u.pathname === '/auth/v1/logout' && req.method() === 'POST') return route.fulfill({ json: {} });
      if (u.pathname === '/rest/v1/restaurant_insight_hermes_reports') {
        assert.equal(req.method(), 'GET'); assert.equal(u.searchParams.get('owner_id'), 'eq.' + auth.user.id);
        assert.equal(u.searchParams.get('select'), 'id,store_slug,store_name,report_date,revision');
        return route.fulfill({ json: [], headers: { 'content-range': '*/0' } });
      }
      assert.equal(req.method(), 'POST'); const body = req.postDataJSON();
      if (u.pathname === '/rest/v1/rpc/restaurant_insight_owner_source_document') {
        assert.equal(u.search, ''); assert.deepEqual(Object.keys(body).sort(), ['p_kind','p_report_id','p_source_id']);
        assert.ok(state.documentReply, '原本は明示操作までリクエストしない');
        const value = await state.documentReply(body,auth.user.id);
        return route.fulfill({contentType:'application/json',body:JSON.stringify(value)}).catch(()=>{});
      }
      if (u.pathname === rpc) {
        assert.equal(u.search, ''); assert.deepEqual(Object.keys(body), ['p_report_id']);
        assert.ok(ownerReports.some(r => r.id === body.p_report_id && r.source === 'merged' && !r.shared));
        calls.push([auth.user.id, body.p_report_id]);
        const result = await state.reply(body.p_report_id, auth.user.id);
        return route.fulfill(result).catch(() => {}); // 店舗やログイン切り替えによる中断は正常。
      }
      assert.equal(u.pathname, '/functions/v1/restaurant-analysis'); assert.deepEqual(Object.keys(body), ['action']);
      const initial = { list: { reports: auth.user.id === accounts[0].user.id ? ownerReports : [] }, active_run: { run: null }, list_trash: { reports: [], total: 0, nextCursor: null }, health: { configured: { openai: true, gemini: true, xai: true } } };
      assert.ok(Object.hasOwn(initial, body.action), '有料・共有・更新操作などの想定外リクエスト: ' + body.action);
      return route.fulfill({ json: initial[body.action] });
    } catch (e) { errors.push(e.message); return route.abort().catch(() => {}); }
  });
  const page = await context.newPage(); page.setDefaultTimeout(3500);
  page.on('pageerror', e => errors.push(e.message));
  await page.goto(origin + base);
  return { page, state, calls, end: async () => { assert.deepEqual(errors, []); await context.close(); } };
}
const openButton = p => p.getByRole('button', { name: '統合履歴を見る', exact: true });
async function selectReport(p, report) {
  const index = reports.filter(r => r.storeName === report.storeName).indexOf(report);
  await p.locator('.history-item').filter({ hasText: report.storeName }).nth(index).click();
  await p.locator('.report-heading h2').getByText(report.storeName, { exact: true }).waitFor();
}
async function ownerCheck(browser, bundle, width) {
  const f = await fixture(browser, bundle, { width }), p = f.page;
  await selectReport(p, ordinary); assert.equal(await openButton(p).count(), 0);
  await selectReport(p, shared); assert.equal(await openButton(p).count(), 0);
  await selectReport(p, current);
  assert.equal(await openButton(p).count(), 1, '所有者の統合版にだけ統合履歴の開閉ボタンが必要');
  assert.deepEqual(f.calls, [], '履歴は自動では取得しない');
  await openButton(p).click();
  await panelOf(p).getByRole('heading', { name: records.root.title, exact: true }).waitFor();
  const panel = p.getByRole('region', { name: '統合履歴', exact: true });
  const metrics = panel.locator('dl');
  assert.deepEqual(await metrics.locator('dt').allTextContents(), ['この版の直接の統合元', '統合回数', '元のレポート数']);
  assert.deepEqual(await metrics.locator('dd').allTextContents(), ['2件', '4回', '3件']);
  const detail = panel.getByRole('region', { name: '記録の詳細' });
  const inputs = detail.getByRole('list', { name: '直接の統合元' });
  const parents = detail.getByRole('list', { name: 'この記録を使った統合版' });
  const title = detail.getByRole('heading', { level: 4 });
  const buttons = list => list.locator('button.lineage-record'); // navigation, not the independent body-read action
  const dates = async list => list.locator('time').evaluateAll(els => els.map(el => el.dateTime));
  assert.deepEqual(await dates(inputs), [records.left.createdAt, records.right.createdAt], '保存した入力順（名前・作成順ではない）');
  assert.match(await detail.innerText(), /保存日時（JST）[：\s]*2026\/11\/11 01:30/);
  const reused = panel.getByRole('list', { name: '複数の経路で使われた資料' });
  assert.equal(await buttons(reused).count(), 3, '直接の再利用と、共通の統合版を介した原本を別掲');
  await buttons(inputs).first().click(); await title.getByText(records.left.title, { exact: true }).waitFor();
  assert.deepEqual(await dates(inputs), [records.reused.createdAt, records.app.createdAt]);
  assert.match(await detail.innerText(), /2026\/11\/08 01:04/);
  await buttons(inputs).first().click(); await title.getByText(records.reused.title, { exact: true }).waitFor();
  assert.deepEqual(await dates(parents), [records.left.createdAt, records.right.createdAt]);
  await buttons(inputs).first().click(); await title.getByText(records.hermes.title, { exact: true }).waitFor();
  assert.match(await detail.innerText(), /号の日付[：\s]*2026-10-25.*第2版/s);
  assert.match(await detail.locator('header').innerText(), /号の日付：2026-10-25.*第2版.*保存日時（JST）：2026\/12\/01 00:00/s, '号の日付・版を、取り込み後の保存日時と明確に分ける');
  assert.equal(await inputs.count(), 0, '原本には統合ステップを捏造しない');
  await p.waitForFunction(() => document.activeElement?.matches('.owner-lineage h4[tabindex]'));
  const bounds = await panel.evaluate(el => ({ panel: el.scrollWidth <= el.clientWidth + 1, page: document.documentElement.scrollWidth <= innerWidth, viewport: innerWidth }));
  assert.deepEqual(bounds, { panel: true, page: true, viewport: width });
  await buttons(parents).first().click(); await title.getByText(records.reused.title, { exact: true }).waitFor();
  await buttons(parents).last().click(); await title.getByText(records.right.title, { exact: true }).waitFor();
  assert.deepEqual(await dates(inputs), [records.reused.createdAt, records.checker.createdAt], '同名の別レコードを識別する');
  await buttons(inputs).last().click(); assert.match(await detail.locator('header').innerText(), /Grok Bot/);
  await panel.getByText('統合の組み合わせを一覧で見る', { exact: true }).click();
  const steps = panel.getByRole('list', { name: '統合の組み合わせ' }).locator(':scope > li');
  assert.equal(await steps.count(), 4); const combinations = [];
  for (const step of await steps.all()) combinations.push(await dates(step));
  assert.deepEqual(combinations, [[records.root.createdAt, records.left.createdAt, records.right.createdAt],
    [records.left.createdAt, records.reused.createdAt, records.app.createdAt], [records.right.createdAt, records.reused.createdAt, records.checker.createdAt],
    [records.reused.createdAt, records.hermes.issue, records.app.createdAt]], '各統合版とその直接の入力をまとめて確認');
  await steps.nth(1).getByRole('button').first().click(); await title.getByText(records.left.title, { exact: true }).waitFor();
  assert.deepEqual(f.calls, [[userId, current.id]], '移動や重複表示では再取得しない');
  await p.emulateMedia({ media: 'print' }); assert.equal(await panel.isVisible(), false); assert.equal(await p.locator('.report-heading h2').isVisible(), true);
  await p.emulateMedia({ media: 'screen' });
  await f.end();
}

const panelOf = p => p.getByRole('region', { name: '統合履歴', exact: true });
const closeButton = p => p.getByRole('button', { name: '統合履歴を閉じる', exact: true });
const settle = p => p.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
function deferred() { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; }
async function changeSession(p, session) {
  await p.evaluate(async s => { const { error } = await window.fixtureAuth.setSession(s); if (error) throw error; }, session);
}
async function partialCheck(browser, bundle) {
  const f = await fixture(browser, bundle), p = f.page, panel = panelOf(p);
  await selectReport(p, current);
  const absent = { id: id(80), kind: 'unavailable', title: '非表示の属性', createdAt: '2100-01-01T00:00:00Z', issue: '2099-12-31', revision: 99 };
  const partial = { complete: false, directCount: 4, mergeCount: 1, leafCount: 1, unresolvedCount: 2,
    nodes: [records.root, records.app, absent, node(81, 'merged', '接続のない記録')],
    edges: [{ output: current.id, source: absent.id, position: 4 }, { output: current.id, source: records.app.id, position: 2 }] };
  f.state.reply = () => ({ json: { message: '非表示の内部エラー' }, status: 403 });
  await openButton(p).click(); await panel.getByRole('alert').waitFor();
  assert.match(await panel.innerText(), /件数は不明/); assert.equal(await panel.locator('dl').count(), 0);
  assert.doesNotMatch(await panel.innerText(), /非表示の内部エラー/);
  f.state.reply = () => ({ json: partial });
  await panel.getByRole('button', { name: '再試行' }).click();
  await panel.getByText('一部の履歴を確認できません。', { exact: true }).waitFor();
  assert.match(await panel.getByRole('status').innerText(), /未確認の記録：2件/);
  assert.deepEqual(await panel.locator('dd').allTextContents(), ['4件', '1回以上', '1件以上'], '直接の保存枠数と、確認できた記録の下限は異なる');
  const slots = panel.getByRole('list', { name: '直接の統合元' }).locator(':scope > li');
  assert.deepEqual(await slots.evaluateAll(items => items.map(i => i.value)), [2, 4], '欠けた保存枠を詰めない');
  assert.equal(await slots.last().innerText(), '確認できない資料'); assert.equal(await slots.last().getByRole('button').count(), 0);
  assert.doesNotMatch(await panel.textContent(), /非表示の属性|2100|2099|接続のない記録/);
  await closeButton(p).click();
  f.state.reply = () => ({ json: { complete: false, directCount: 0, mergeCount: 1, leafCount: 0, unresolvedCount: 1, nodes: [records.root], edges: [] } });
  await openButton(p).click(); await panel.getByText('直接の統合元は確認できません。').waitFor();
  assert.deepEqual(await panel.locator('dd').allTextContents(), ['不明', '1回以上', '不明'], '旧形式や欠測の0は確定値として表示しない');
  await closeButton(p).click(); f.state.reply = () => ({ contentType: 'application/json', body: 'null' });
  await openButton(p).click(); await panel.getByRole('alert').waitFor(); assert.equal(await panel.locator('dl').count(), 0);
  assert.equal(f.calls.length, 4, '失敗・欠測でも自動の再試行や補完はしない'); await f.end();
}
async function sessionRefreshCheck(browser, bundle) {
  const initial = sessions[0], refreshed = sessionFor(userId, 1, 1), refreshedAgain = sessionFor(userId, 1, 2);
  const f = await fixture(browser, bundle, { accounts: [...sessions, refreshed, refreshedAgain], refreshes: new Map([
    [initial.refresh_token, refreshed], [refreshed.refresh_token, refreshedAgain],
  ]) });
  try {
    const p = f.page, panel = panelOf(p);
    const refresh = () => p.evaluate(async () => {
      const events = [];
      const listener = window.fixtureAuth.onAuthStateChange(event => events.push(event));
      try {
        const { error } = await window.fixtureAuth.refreshSession();
        if (error) throw error;
        return events;
      } finally { listener.data.subscription.unsubscribe(); }
    });
    await selectReport(p, current);
    const historyStarted = deferred(), historyFinish = deferred();
    f.state.reply = async () => { historyStarted.resolve(); await historyFinish.promise; return { json: graph }; };
    await openButton(p).click(); await historyStarted.promise;
    assert.ok((await refresh()).includes('TOKEN_REFRESHED'));
    await settle(p);
    assert.equal(await closeButton(p).count(), 1, '同じログインのトークン更新で履歴読込を中断しない');
    historyFinish.resolve();
    await panel.getByRole('heading', { name: records.root.title }).waitFor();
    const documentStarted = deferred(), documentFinish = deferred();
    let documentCalls = 0;
    f.state.documentReply = async ({ p_source_id, p_kind }) => {
      documentCalls++; documentStarted.resolve(); await documentFinish.promise;
      return { id: p_source_id, kind: p_kind, body: '## テスト原本\nトークン更新をまたいだ読込', sources: [] };
    };
    await panel.getByRole('list', { name: '直接の統合元' }).getByRole('button', { name: /原本を読む/ }).first().click();
    await documentStarted.promise;
    assert.ok((await refresh()).includes('TOKEN_REFRESHED'));
    await settle(p); assert.equal(await closeButton(p).count(), 1);
    documentFinish.resolve();
    const reader = panel.getByRole('region', { name: '保存された原本' });
    await reader.getByText('トークン更新をまたいだ読込', { exact: true }).waitFor();
    assert.equal(documentCalls, 1, '更新後に原本の二重取得をしない');
    assert.deepEqual(f.calls, [[userId, current.id]], '更新後に履歴の二重取得をしない');
    // Deliver two messages through the SDK's actual channel listener in the
    // same browser task, so React can batch away the intermediate login render.
    const events = await p.evaluate(async ({ temporary, final }) => {
      const client = window.fixtureAuth, events = [];
      const channel = client.broadcastChannel;
      if (!(channel instanceof BroadcastChannel)) throw new Error('SDK auth channel missing');
      const receipt = new Promise(resolve => {
        const { data: { subscription } } = client.onAuthStateChange(event => {
          if (event === 'INITIAL_SESSION') return;
          events.push(event);
          if (events.length === 2) { subscription.unsubscribe(); resolve(events); }
        });
      });
      channel.dispatchEvent(new MessageEvent('message', { data: { event: 'SIGNED_IN', session: temporary } }));
      channel.dispatchEvent(new MessageEvent('message', { data: { event: 'TOKEN_REFRESHED', session: final } }));
      return receipt;
    }, { temporary: sessions[2], final: refreshedAgain });
    assert.deepEqual(events, ['SIGNED_IN', 'TOKEN_REFRESHED']);
    await settle(p);
    assert.equal(await reader.count(), 0, '同一タスクの A→B→A でも古い原本は閉じる');
    assert.equal(await openButton(p).count(), 1, '最終ログインに戻っても明示的な再オープンが必要');
    assert.equal(documentCalls, 1);
    assert.deepEqual(f.calls, [[userId, current.id]]);
    await openButton(p).click(); await panel.getByRole('heading', { name: records.root.title }).waitFor();
    assert.equal(f.calls.length, 2, '現在のログインで明示操作すれば再取得できる');
    await changeSession(p, sessions[2]); await openButton(p).waitFor(); assert.equal(await panel.locator('dl').count(), 0, '描画を挟む同一ユーザーの別ログインも閉じる');
  } finally { await f.end(); }
}
async function scopeCheck(browser, bundle) {
  const guest = await fixture(browser, bundle, { session: null });
  await guest.page.getByRole('heading', { name: 'ログイン' }).waitFor(); assert.equal(await openButton(guest.page).count(), 0);
  assert.deepEqual(guest.calls, []); await guest.end();
  const f = await fixture(browser, bundle), p = f.page, panel = panelOf(p);
  const selectTab = name => p.locator('.tabs').getByRole('button', { name, exact: true }).click();
  const delayed = () => {
    const started = deferred(), finish = deferred();
    f.state.reply = async () => { started.resolve(); await finish.promise;
      return { json: { ...graph, nodes: graph.nodes.map(n => n.id === current.id ? { ...n, title: '失効した記録' } : n) } }; };
    return { started, finish };
  };
  const startOld = async () => { const pending = delayed(); await openButton(p).click(); await pending.started.promise; return pending.finish; };
  await selectReport(p, current); const first = await startOld();
  await selectReport(p, sibling); await openButton(p).waitFor(); assert.equal(await panel.locator('dl').count(), 0);
  await selectReport(p, second); await openButton(p).waitFor(); assert.equal(f.calls.length, 1);
  f.state.reply = () => ({ json: { ...graph, nodes: graph.nodes.map(n => n.id === current.id ? { ...n, id: second.id, title: '別店舗の現在の記録' } : n),
    edges: graph.edges.map(e => e.output === current.id ? { ...e, output: second.id } : e) } });
  await openButton(p).click(); await panel.getByRole('heading', { name: '別店舗の現在の記録' }).waitFor();
  first.resolve(); await p.waitForLoadState('networkidle'); assert.doesNotMatch(await panel.innerText(), /失効した記録/);
  await selectReport(p, current); await openButton(p).waitFor(); assert.equal(await panel.locator('dl').count(), 0);
  const secondVisit = await startOld(); await selectTab('専門AIの調査'); assert.equal(await panel.count(), 0);
  await selectTab('統合レポート'); await openButton(p).waitFor();
  f.state.reply = () => ({ json: graph }); await openButton(p).click(); await panel.getByRole('heading', { name: records.root.title }).waitFor();
  secondVisit.resolve(); await p.waitForLoadState('networkidle'); assert.doesNotMatch(await panel.innerText(), /失効した記録/);
  await changeSession(p, sessions[2]); await openButton(p).waitFor(); assert.equal(await panel.locator('dl').count(), 0, '同じ所有者でも新しいセッションに履歴を渡さない');
  const accountVisit = await startOld(); await changeSession(p, sessions[1]);
  await p.getByRole('heading', { name: 'お店の次の一手を、根拠から。' }).waitFor(); assert.equal(await panel.count(), 0);
  await changeSession(p, sessions[0]); await selectReport(p, current); await openButton(p).waitFor();
  accountVisit.resolve(); await p.waitForLoadState('networkidle'); assert.equal(await panel.locator('dl').count(), 0);
  assert.deepEqual(f.calls, [[userId, current.id], [userId, second.id], [userId, current.id], [userId, current.id], [userId, current.id]]);
  f.state.reply = () => ({ json: graph }); await openButton(p).click(); await panel.getByRole('heading', { name: records.root.title }).waitFor();
  await p.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })));
  await settle(p); assert.equal(await openButton(p).count(), 1, 'ページの復元前にも私的な履歴を破棄（合成イベント）');
  await f.end();
}

// 別担当の隔離DBが出力したJSONを無加工でSDKに返す。DBとブラウザーが直接HTTP通信したとは扱わない。
async function sqlReceiptCheck(browser, bundle) {
  const stdout = fs.readFileSync(0, 'utf8'), start = stdout.search(/^\{/m);
  assert.notEqual(start, -1, '隔離SQLの --demo 出力が必要');
  const receipt = JSON.parse(stdout.slice(start));
  for (const [key, width] of [['diamond', 390], ['unavailable', 1280], ['cycle', 390], ['badArray', 1280]]) {
    const g = receipt[key], rootNode = g.nodes[0], known = new Map(g.nodes.map(n => [n.id, n]));
    const row = { ...current, id: rootNode.id, storeName: rootNode.title };
    const f = await fixture(browser, bundle, { width, ownerReports: [row] }), p = f.page, panel = panelOf(p);
    f.state.reply = () => ({ json: g });
    await openButton(p).click(); await panel.getByRole('heading', { name: rootNode.title, exact: true }).waitFor();
    const partialCount = (n, unit) => n === 0 && !g.complete ? '不明' : `${n}${unit}${g.complete ? '' : '以上'}`;
    assert.deepEqual(await panel.locator('dd').allTextContents(), [`${g.directCount}件`, partialCount(g.mergeCount, '回'), partialCount(g.leafCount, '件')]);
    const inputs = panel.getByRole('list', { name: '直接の統合元' });
    const directEdges = g.edges.filter(e => e.output === rootNode.id).sort((a, b) => a.position - b.position);
    assert.deepEqual(await inputs.locator(':scope > li').evaluateAll(rows => rows.map(el => el.value)), directEdges.map(e => e.position));
    assert.deepEqual(await inputs.locator('button strong').allTextContents(), directEdges.map(e => known.get(e.source)).filter(n => n.kind !== 'unavailable').map(n => n.title));
    if (key === 'diamond') {
      const detail = panel.getByRole('region', { name: '記録の詳細' });
      const issue = g.nodes.find(n => n.kind === 'hermes' && n.revision === 2);
      const consumer = g.edges.find(e => e.source === issue.id).output;
      await inputs.getByRole('button').filter({ hasText: known.get(consumer).title }).click();
      await inputs.getByRole('button').filter({ hasText: issue.title }).click();
      await detail.getByRole('heading', { name: issue.title, exact: true }).waitFor();
      assert.match(await detail.locator('header').innerText(), /号の日付：2026-11-19 · 第2版/);
    }
    assert.deepEqual(f.calls, [[userId, rootNode.id]]); await f.end();
    console.log(`PASS 実SQL応答の描画 ${key} / ${width}px`);
  }
}
async function documentAnchorCheck(browser, bundle, width) {
  const sample = label => JSON.stringify({
    overallAssessment: label, keyMessage: '架空の確認用',
    keyFindings: [{ id: 'F1', title: `${label}の課題`, issue: '架空の課題' }],
    actionPlan: [0, 1, 2, 3].map(i => ({ action: `${label}の手順${i}`, findingIds: ['F1'] })),
    researchCoverage: [{ site: `${label}の媒体`, scope: '架空の確認範囲' }],
    detailSections: [{ title: `${label}の章`, body: '架空の本文 https://example.invalid/evidence' }],
    provenance: [{ sourceLabel: `${label}の出典`, usedFor: '架空の比較' }],
  });
  const f = await fixture(browser, bundle, { width, ownerReports: [{ ...current, report: sample('統合版') }] });
  try {
    const p = f.page, panel = panelOf(p);
    await p.addStyleTag({ content: '* { scroll-behavior: auto !important }' });
    await openButton(p).click();
    const original = panel.getByRole('list', { name: '直接の統合元' }).getByRole('button', { name: /原本を読む/ }).first();
    const parent = p.locator('article.panel.report-panel > .integrated-report');
    const source = panel.getByRole('region', { name: '保存された原本' }).locator('.integrated-report');
    const fragments = subject => subject.locator('a[href^="#"]').evaluateAll(links => links.map(a => a.getAttribute('href')));
    const parentBefore = await fragments(parent);
    assert.equal(parentBefore.length, 13, '全4種のナビ、優先項目、全施策、関連課題、章を含む');
    for (const [body, expected, label] of [[sample('原本'), 13, '原本'], ['## 優先施策\n架空の手順\n\n## 詳細\n架空の本文', 2, '旧形式']]) {
      f.state.documentReply = ({ p_source_id, p_kind }) => ({ id: p_source_id, kind: p_kind, body, sources: [] });
      await original.click(); await source.waitFor();
      assert.deepEqual(await fragments(parent), parentBefore, '親の目次URLを保持');
      for (const [subject, count, name] of [[parent, 13, '統合版'], [source, expected, label]]) {
        const links = await subject.locator('a[href^="#"]').all();
        assert.equal(links.length, count);
        for (const link of links) {
          const result = await link.evaluate(el => {
            const id = el.getAttribute('href').slice(1);
            const all = [...document.querySelectorAll('[id]')].filter(node => node.id === id);
            return [all.length, all.length === 1 && el.closest('.integrated-report').contains(all[0])];
          });
          assert.deepEqual(result, [1, true], `${name}のリンク ${await link.getAttribute('href')} は自分の本文1箇所だけを指す`);
          await link.click();
          await link.evaluate(el => {
            const target = document.querySelector(':target');
            if (target?.id !== el.getAttribute('href').slice(1) || !el.closest('.integrated-report').contains(target)) throw new Error('別のレポートに移動した');
          });
        }
      }
      const duplicates = await p.locator('.integrated-report [id]').evaluateAll(els => els.map(el => el.id).filter((id, i, ids) => ids.indexOf(id) !== i));
      assert.deepEqual(duplicates, [], '未参照の見出しを含めIDが重複しない');
      if (label === '原本') assert.equal(await source.locator('a[href="https://example.invalid/evidence"]').count(), 1, '外部出典を保持');
      await panel.getByRole('button', { name: '統合履歴に戻る' }).click();
      assert.equal(await source.count(), 0);
    }
  } finally { await f.end(); }
}
module.exports={assets,fixture,sessionFor,makeReport,openButton,panelOf,changeSession,deferred};
if(require.main===module) (async () => {
  const bundle = await assets();
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROME_PATH, args: ['--disable-background-networking', '--no-sandbox'] });
  try {
    if (process.argv.includes('--pg-demo-stdin')) { await sqlReceiptCheck(browser, bundle); return; }
    if (!process.argv.includes('--anchors-only')) { await sessionRefreshCheck(browser, bundle); console.log('PASS トークン更新をまたいで履歴と原本を維持し、同一ユーザーの別ログインで破棄'); }
    if (process.argv.includes('--refresh-only')) return;
    for (const width of [390, 1280]) { await documentAnchorCheck(browser, bundle, width); console.log(`PASS ${width}px: 統合版と原本の目次・参照リンクがそれぞれの本文だけに移動`); }
    if (process.argv.includes('--anchors-only')) return;
    for (const width of [390, 1280]) { await ownerCheck(browser, bundle, width); console.log(`PASS ${width}px: 所有者限定・明示取得、統合内訳、重複、日付、双方向の移動、横はみ出し・印刷`); }
    await partialCheck(browser, bundle); console.log('PASS 部分履歴、欠測、保存位置、取得拒否と再試行');
    await scopeCheck(browser, bundle); console.log('PASS ゲスト、店舗・同店別レポート・タブ・同一/別ユーザーのセッション切り替えと遅延応答、ページ退避');
  }
  finally { await browser.close(); }
})().catch(e => { console.error(e); process.exitCode = 1; });
