# Restaurant Insight Studio

独立した飲食店リサーチアプリです。`review_dashboard`等の既存画面とは独立したUI・処理・テーブルを持ちます。バックエンドはSupabase project `gourmet`の認証とEdge Functionを利用します。

## Data isolation and secrets

- 保存先はこのアプリ専用の`restaurant_insight_reports`、`restaurant_insight_followups`、`restaurant_insight_runs`、`restaurant_insight_jobs`、`restaurant_insight_cost_events`です。既存の`ai_reports`、`ai_usage`を含む他アプリのテーブルは読み書きしません。
- 全テーブルでRLSを有効にします。ユーザー向けAPIはJWT認証し、本人のレポート・利用量・進行状況と、アプリ内で共有されているGrok Botのレポートを返します。ジョブ本体はservice_role専用で、ブラウザーから直接参照・更新できません。
- OpenAI、Gemini、任意の有料X調査用のxAIのAPIキーはSupabase Dashboardの **Edge Functions → Secrets** に`OPENAI_API_KEY`、`GEMINI_API_KEY`、`XAI_API_KEY`として登録します。APIキー用のDBテーブルは作りません。関数実行環境だけが値を読み、ブラウザーやレポート行には返しません。
- 1ユーザーあたりの分析開始は1時間10回までに制限し、実行状態を`restaurant_insight_runs`へ記録します。
- `restaurant_insight_cost_events`には各プロバイダーAPI応答が返す利用量と米ドルの標準料金を呼び出し単位で保存します。画面では、モデルごとの公式公開単価とツール利用料から積算した金額を、基準日を明示した参考レートで円に換算します。実際の請求額は各社の無料枠・契約割引・税・決済時の為替などによって異なります。利用量やモデル単価を取得できない呼び出しは料金未確定と表示します。
- GitHub Actions は平日の18:17と21:17（日本時間）に日本銀行の日次公表資料を確認し、ドル円の中心相場を料金画面に反映します。休場日や取得に失敗した日は、最後に検証できたレートを基準日とともに表示します。
- 新しい店舗分析の「反証・総合レポート」では、`gpt-6.3-astra`、`gpt-6.2-sol`（初期値）、`gpt-6.1-terra`から選べます。推論強度はすべて`medium`で、選択は解析ごとに保存します。市場・競合調査と質問回答は`gpt-6.1-terra`、保存済みレポート同士の統合は`gpt-6.3-astra`を使用します。Geminiは`gemini-3.8-flash`、xAIは`grok-4.7`を既定値とし、呼び出しで実際に使ったモデルIDと料金スナップショットも保存します。

## Local development

```sh
npm install
cp .env.example .env.local
npm run dev
```

ローカルURLは`http://localhost:5173/restaurant-insight-studio/`です。

## ログイン

IDとパスワードでログインします（Supabase Authの`signInWithPassword`）。Supabase Authはメールアドレス形式の識別子を必要とするため、`@`を含まないIDは`<ID>@id.restaurant-insight.test`へ変換して照合します（ドメインは`VITE_LOGIN_ID_DOMAIN`で変更可能）。`.test`は予約済みのドメインで、実在のメールボックスには届きません。`@`を含む入力はメールアドレスとしてそのまま使います。

パスワードはSupabase Auth側だけに保存し、ソースコード・`.env`・ビルド成果物には含めません。アカウントはSupabase Dashboard → Authentication → Users → Add user → Create new user で、Emailに`<ID>@id.restaurant-insight.test`、Passwordを入力し、Auto Confirm Userを有効にして作成します。パスワードの変更も同じ画面で行います。

レポート・料金・ゴミ箱はSupabaseのユーザーIDごとに分離されるため、以前のメールリンク用アカウントで作ったレポートは新しいIDアカウントには表示されません。

2026-11-01公開：23店舗の選択・自由入力と公式サイト／食べログURL連動、レポート品質v3を反映済み。検証・配布証跡・制限は[公開記録](docs/release-2026-11-01.md)を参照。

同日追加公開：全23店舗のGoogleマップURLも選択時に自動入力。手修正・調査チェックOFF・他入力を保持。[Googleマップ公開記録](docs/release-google-maps-2026-11-01.md)を参照。

## Deployment checklist

統合復旧も公開済み：太字・斜体省略の限定復旧、項目別診断、元応答を保管する `restaurant_insight_synthesis_regenerations`、4専門調査を残す明示承認付き統合1回を追加。通常の保存応答再確認と有料再生成は別操作で、応答不明を理由に自動で追加購入しません。[仕様](docs/claim-quotation-recovery.md)・[公開と実行結果](docs/release-synthesis-recovery-2026-11-01.md)を参照。新migration→worker→API→UIの順に公開し、新世代実行中は旧workerへ戻しません。

1. `supabase/migrations/`の未適用分を確認し、このアプリのmigrationだけを`gourmet`へ適用します。共有DBへの一括db pushは使いません。永続ジョブmigrationはpg_cron / pg_netを有効化し、専用dispatcherを毎分実行します。
2. `restaurant-analysis`を`verify_jwt = true`、`restaurant-analysis-worker`を`verify_jwt = false`で配置します。両方に依存ファイル`restaurant-analysis/core.ts`を含めます。workerはDBが発行する256bit・120秒有効・1回限りのジョブ別トークンをservice専用RPCで照合します。匿名リクエストだけでは処理を開始できません。既存のユーザーAPIのJWT認証は維持します。
3. Supabase Dashboard → Edge Functions → SecretsにOpenAIとGeminiのAPIキーを設定します。追加のX検索を提供する場合はxAIのキーも設定します。`.env.local`にはSupabaseの公開キーだけを置き、AI APIキーは置きません。
4. Supabase Security Advisorsを確認し、このアプリの権限を検証します。jobsはRLS有効・ユーザー向けpolicyなしが意図した設定です。

pg_netの`net`スキーマはData APIに公開しないでください。2026-10-31の検証ではRESTの公開対象外で、匿名・認証ユーザーがdispatcherを実行する権限もありません。管理対象のpg_netテーブルは`supabase_admin`所有のため、追加のREVOKE migrationだけではACLは変更されませんでした。トークンの保護をこのREVOKEの成功に依存させず、スキーマ非公開・短い有効期限・単一ジョブへの束縛・一度限りの使用を維持します。

## 新規店舗分析とXの情報

- 初期設定では市場・競合をOpenAI、掲載媒体をGeminiで調べます。どちらも必須です。同店のGrok Botレポートと本人の過去の有料X調査を同じ総合分析に渡します。別のレポート統合処理やGrok APIの呼び出しは発生しません。総合分析の料金には保存資料の入力分も含まれます。
- 検索時は店舗名と公式URLを両方照合します。削除済み・別支店・他人の非公開分析・保存資料を再利用したレポートは採用しません。分析開始までの記録から、Grok Botは最大8件、過去のX調査は最大4件を対象に、X投稿、前回からの変化や反例を優先して抜粋します。資料が45日以上前の場合は注意書きを付け、欠落や取得不能は未確認とします。原本は変更しません。
- 有料のX検索を明示的に選んだ場合だけ、保存資料の代わりに従来の直近と過去のX検索を実行します。選択は今回の解析に限ります。実行中の再開・統合応答の再確認には保存した設定と調査結果を使用します。
- 既存の5工程を維持しています。更新は `restaurant-analysis-worker`、`restaurant-analysis`、画面の順で反映します。

グルメ媒体調査では、登録済みの店舗公式ページと、選択した食べログの店舗情報・コース一覧をサーバーが直接取得します。ブラウザー実行サービスを設定すると、直接取得に失敗したページをサーバー側のブラウザーで開き、表示後のテキストを取得します。取得できた営業時間、貸切、個室、コースの説明や価格などは、出典URL・確認日時とともにGeminiへ渡します。どちらの方法でも取得できないページやその他の選択媒体は検索で補足します。ブラウザーで取得したページと失敗理由は、解析中と保存後の「専門AIの調査」に表示します。

ブラウザー取得を有効にするには、SupabaseのEdge Function Secretsに `RESTAURANT_BROWSER_ACCOUNT_ID` と `RESTAURANT_BROWSER_API_TOKEN` を登録します。[Cloudflare Browser Run](https://developers.cloudflare.com/browser-run/quick-actions/scrape-endpoint/) の対象アカウントと、対象アカウントのBrowser Run編集権限に限定したAPIトークンを使用します。実行サービスへ送るのは直接取得に失敗した公開ページのURLと抽出設定です。解析の入力内容や利用者のセッションは送りません。値のない環境では既存の直接取得と検索が動きます。

同じ解析で複数ページをブラウザーで確認するときは、前の取得を処理し終えてから10.1秒以上空けます。Browser Runが一時的なHTTP 429を返したページは、10.1秒と `Retry-After` の指定のうち長い方を待って1回再試行します。日次上限に達した場合や、指定の待ち時間が今回の取得時間内に収まらない場合は、取得状況を記録して検索で補足します。

統合原稿が、本文を取得済みの食べログコース一覧に対応する同じ店舗の個別コースを引用した場合は、保存時に未照合の詳細ページを最大5件確認します。取得した詳細のURLと確認日時をレポートの検査記録に残し、保存済み原稿を既存の審査に通します。この確認に追加のAI生成は発生しません。

「API料金」の「Gemini接続確認」から、調査と同じキー・モデルの応答を確認できます。短い診断リクエストも料金明細へ記録し、Googleが返した利用枠の指標・上限・対象モデル等を表示します。キー本体は返さず、末尾だけでAI Studioのキーと照合できます。

## 長時間調査

4つの調査工程（市場・媒体・X最近・X過去）と統合を独立実行し、結果をDBへ保存します。Xは各300秒・3回まで、総API処理枠30分。全体待機45分。調査工程自体が失敗した状態では完成レポートとして保存せず、完了済みを保持したまま未完了工程だけを再開できます。調査が完了しても個別ページが閲覧不能だった場合や該当投稿が見つからなかった場合は、その限界をレポートに明記します。料金イベントはAPI送信前に作り、通信断やworker終了時も「未算定」の試行を残します。正常応答の利用量で同じ行を更新し、二重加算しません。

詳しいレポート形式と検証は[docs/report-format.md](docs/report-format.md)を参照してください。

通常の統合はOpenAIのバックグラウンドモードで執筆し、DBに記録した応答IDを定期確認します。確認のたびに新しい生成を始めず、完了した応答を既存の出典・構成検査に通して保存します。応答IDを取得できなかった場合は、二重の料金発生を避けるため自動での再送を止めます。配備はバックグラウンド統合用migration、`restaurant-analysis-worker`、`restaurant-analysis`の順です。

## レポートのゴミ箱

保存したレポートのゴミ箱ボタンで移動し、サイドバーの「ゴミ箱」から復元または完全削除します。自動削除は行いません。完全削除はゴミ箱内のレポートだけを対象に、作成日時と店舗名を確認して実行します。

完全削除はレポート本文・専門調査・質問履歴・ジョブ内の調査コピー・実行時の入力を同一トランザクションで消去します。API利用量と料金、店舗名・作成日時、および再送を安全に処理するための本文を含まない削除記録は保持します。削除記録のテーブルはRLS有効かつユーザー向け権限なしです。操作RPCはservice_role専用で、Edge Functionが検証した所有者IDに限定して処理します。

`supabase/tests/restaurant_insight_report_trash.sql` は全データをロールバックする検証で、所有者分離・ゴミ箱経由・復元・完全削除・料金保持・遅延処理による復活防止を確認します。`supabase/tests/report_trash_test.ts` は確認フラグ、ページ送り、削除後の料金更新、ゴミ箱内レポートへの質問拒否を確認します。

## GitHub deployment

- Repository: https://github.com/MARUGO-s/restaurant-insight-studio
- App: https://marugo-s.github.io/restaurant-insight-studio/
- Pushes to main run build and report rendering checks, then deploy GitHub Pages.
- Supabase functions and data are hosted separately in the existing gourmet project.
- AI keys, local environment files, and private report data are excluded from Git.
