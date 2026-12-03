# Hermes 週次号：非公開インポートの運用

これは完成済みHTMLを指定した既存アカウントのライブラリに取り込む、macOS用の単独クライアントです。**有料生成・再分析・公開ページ作成・公開配信は行いません。** 元のHTML、台帳、写真、退避済みの号は変更しません。ジョブを変更する手順でも、DBをインストールする手順でもありません。

クラウド版Hermesの定期保存はこのMac用手順ではなく、[クラウド取込みの運用](hermes-cloud-ingest.md)を参照。

## 初回セットアップ（運用担当者のみ）

1. 本番利用は、SQL担当が対象プロジェクト `ycsqfajidusuibqljjwr` の `public.restaurant_insight_hermes_reports` と `public.restaurant_insight_import_hermes_report(uuid,text,text,date,text,text)`、所有者別読取権限、再試行時の版保持を検証した後に限ります。接続先の出典は `.github/workflows/pages.yml` の `VITE_SUPABASE_URL`。他プロジェクトへの切替機能はありません。
2. レビュー済みのクライアントだけをアクティブプロファイル内の非公開運用ディレクトリにコピーします。公開サイト、Viteの `public/`、同期/共有フォルダに置きません。専用のPythonパッケージや追加サービスは不要です。以下はリポジトリ直下で、対象Macユーザーとして実行する例です（`sudo` 不要）。

   ```sh
   umask 077
   PROFILE="$HOME/.hermes/profiles/u30b0-u30eb-u30e1-u30b5-u30a4-u30c8-u30c1-u30a7-u30c3-u30ab"
   PRIVATE="$PROFILE/ris-weekly-private"
   /usr/bin/install -d -m 700 "$PRIVATE"
   /usr/bin/install -m 500 scripts/hermes-weekly-import.py "$PRIVATE/hermes-weekly-import.py"
   /usr/bin/cmp scripts/hermes-weekly-import.py "$PRIVATE/hermes-weekly-import.py"
   ```

3. 信頼するローカルエディタで `$PRIVATE/owner.json` を作り、`chmod 600 "$PRIVATE/owner.json"`。JSONのキーは **`owner_email`**（登録済み・確認済みアカウントの完全なメールアドレス）と **`expected_owner_id`**（運用担当が独立照合した同一アカウントの小文字標準UUID）の文字列2つだけ。実値はリポジトリ・チャット・ジョブ指示・コマンド引数に書きません。スクリプトが利用者や設定を作成することはありません。末端ファイルは所有者管理の通常ファイル・ハードリンク不可。ホームから下の全ディレクトリは同一所有者・他者書込不可・シンボリックリンク不可。対象プロファイルと `ris-weekly-private` は `0700`。macOSの追加許可ACLも受け付けません。
4. このMacユーザーのKeychainにある既存のSupabase CLI項目（サービス `Supabase CLI`、アカウント `supabase`）が、スケジューラから対話なしで利用できる必要があります。無人実行前に担当者がOS側のアクセス許可を確認します。PATを表示、ファイル化、環境変数化しないこと。プロジェクトを限定できる運用資格を優先してください。PAT自体の権限が狭くなる仕組みではありません。同一OSユーザーで実行できる任意のコードに対する資格の隔離が必要なら、別OSアカウント／専用サーバー側の設計が別途必要です。ロック・拒否・タイムアウト時は停止し、別の資格やホストにはフォールバックしません。

## 週次エージェント向けコマンド

毎回同じMacユーザーで、納品前の独立チェックを済ませ、4店の完成号を所定の `reports/weekly-gourmet/<slug>/<YYYY-MM-DD>/report.html` に保存した後に実行します。`ISSUE_DATE` はその実行が作成した**明示的な対象号の日付**であり、「今日」や「最新ファイル」から探しません。

```sh
PRIVATE="$HOME/.hermes/profiles/u30b0-u30eb-u30e1-u30b5-u30a4-u30c8-u30c1-u30a7-u30c3-u30ab/ris-weekly-private"
ISSUE_DATE=2026-11-30  # 実行が完成させた号に置換
/usr/bin/python3 -ISB "$PRIVATE/hermes-weekly-import.py" --date "$ISSUE_DATE" --dry-run
# 上記が正常終了し、非公開保存が承認されている場合のみ：
/usr/bin/python3 -ISB "$PRIVATE/hermes-weekly-import.py" --date "$ISSUE_DATE" --apply
```

1店だけなら同じコマンドに `--store sushi-koruri` などを追加します。許可値は `marugo-shinjuku`、`marugo-yotsuya`、`bistro-cavacava`、`sushi-koruri`。指定しない場合は必ず4店です。`-ISB` は外部Python環境やユーザーsiteの読み込みと `.pyc` 出力を防ぎます。通常ジョブには設定パス、SQL、API URL、資格情報、任意の入力ファイルを渡せません。過去の `archive/` や別日を再帰的に取り込むことはありません。

## 判定と失敗時の扱い

- `--dry-run` は完成HTMLをローカルで読み、店名（表題・表紙）、日付、20章の順序と目次、内部参照のリンク先、番号付き出典と店の公式出典を照合し、取り込み用コピーのSHA-256を出します。所有者設定・Keychain・ネットワークを使いません。通常実行も全選択ファイルの検査を先に終えます。
- 入出力は各4 MiBまで。埋込JPEG/PNGは圧縮画素データを再生成せず保持し、EXIF・コメント等の付帯情報を落とします。1店20枚まで・各画像は最大400万画素。外部画像取得、HTMLスクリプトや埋込フレームは許可しません。入力をそのまま表示せず、許可したHTML・属性と確認済みスタイルから私用コピーを作成します。署名付き/非許可URLや端末内リンクはリンク先を落として説明文を残します。新しいサイト・レイアウト・フォーマットはレビューしてから対応します。これは入力元の取材内容や正当性の審査を代替しません。
- 送信先は `https://api.supabase.com/v1/projects/ycsqfajidusuibqljjwr/database/query` のみ。会社プロキシ設定やリダイレクトを使いません。完全一致メールによる絞り込み（大文字小文字のみ同一視、最大2件）で一意の既存確認済み・非匿名・有効アカウントを照合し、UUIDも一致しなければ書きません。各書込み文でも再照合します。メール、HTML、ID等はSQLに展開せず `parameters` にのみ載せます。所有者照合と読戻しは `read_only: true`。唯一の書込みは `postgres` が呼ぶ専用RPCです。`anon`・`authenticated`・`service_role` は対象アカウントの分でもRPCを実行できません。
- `status: verified` は、RPCの `id/revision/content_sha256/inserted` と、別要求で読み直した正確な行の所有者・店・号・版・保存ハッシュ・**保存HTMLのUTF-8バイトからDB側で計算したハッシュ**が一致したことを意味します。HTML全体は読戻しません。公開・ジョブ更新・他アカウントへの保存を意味しません。
- 1店ずつ確定するため途中で失敗することがあります。終了コード非0／`write unverified` の場合は成功扱いせず、残りを停止。すでに `verified` の店を記録し、担当者が読み取り専用で該当所有者・店・号・ハッシュを照合してから、同じファイル・同じラッパー版で未確認の店を再実行します。勝手に新しい号を生成しません。RPCは同一内容なら同じ行・版、変更内容なら新しい版を追加し、取り込み済みの旧版は残ります。初回取り込み前の退避号はこの方法で自動遡及しません。ラッパーの正規化が変わると同じ入力から別版を生むので、更新は別途レビューしてください。

## ローカル検査

`/usr/bin/python3 -ISB scripts/hermes-weekly-import-test.py`。実資格・本番照会を使わず、合成HTML、専用の一時ディレクトリ、KeychainプロセスとHTTPSの模擬境界で照合・書込み・読戻し・失敗時停止を検査します。元ファイルに対しては `--dry-run` だけで検査できます。実運用の認証権限／DB適用／保存完了は別々に確認してください。

`PG_BIN`（`initdb` / `pg_ctl` と `pgcrypto` のあるPostgreSQL）と `NODE_PATH`（`pg` 8を含むnode_modules）、`TMPDIR`（専用scratch）を用意した場合、`/usr/bin/python3 -ISB scripts/hermes-weekly-import-pg-test.py` で追加の統合試験を実行できます。接続URLは受け付けず、自動生成・削除するUnixソケット限定のDBに候補マイグレーションを適用し、実際のクライアントSQL・返却メタデータ・同日改訂・過去版の再試行・対象の確認取消／重複時の書込み停止まで検証します。
