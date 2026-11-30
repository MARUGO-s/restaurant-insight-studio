# API料金タブの閲覧確認

Restaurant Insight Studio のログインとは別に、料金画面を開くたびに共有の閲覧用パスワードを確認する。画面を離れる・再読み込み・アカウント変更で解除状態を引き継がない。これは画面の誤閲覧を防ぐ機能で、既存の料金APIの認可や料金の計算・記録は変更しない。

- 照合はログイン済みの利用者に限り `restaurant_insight_verify_costs_tab` RPC がサーバー側で行う。返すのは真偽値のみ。照合情報が未設定の場合やエラー時は開かない。
- ソルト付き bcrypt 照合値は非公開スキーマで管理する。Git、公開配信物、ドキュメントには値を入れない。ユーザーごとに1分間で5回不一致になると、その時間枠が終わるまで再試行できない。
- 初回導入時は `20261201021000_restaurant_insight_costs_tab.sql` を適用し、管理者が安全な経路から非公開設定テーブルの1行を用意する。更新時も既存ログインやAPIキーは変更しない。照合値のみをパラメーターとして扱う。値そのものをSQL・シェル履歴・ログに残さない。
- DB検証: `PG_BIN=/path/to/bin NODE_PATH=/path/to/node_modules node supabase/tests/local_costs_tab_pg.cjs`（PostgreSQL 15+、pgcrypto、Node pg が必要）。外部DBには接続せず一時クラスタを破棄する。
