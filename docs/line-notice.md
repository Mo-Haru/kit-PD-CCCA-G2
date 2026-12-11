# LINE通知（app/services/line.py）

設定した1人へ毎日質問を送り、アプリの回答画面（`/answers`）へ案内します。小橋担当の試作（`notice/notice.py`、5001番ポートの別アプリ）を、2026-11-06 に本体のアプリへ統合しました。質問にはダミーの回答を使い、実在の個人情報は送らないでください。

## 回答の扱い

- 通知には、従来の3択と「アプリで回答する」に加え、「受信確認」ボタンが付きます。「受信確認」を押すと、署名を検証したWebhookがその通知の受信確認時刻を記録します。
- **LINEのボタンで選んだ回答は保存しません。** サーバーが回答の平文を受け取って残すと、「サーバーに回答の平文はありません」という約束に反するためです。選択への返事でも、保存していないことと、回答画面のURLを伝えます。
- 回答を残すときは、アプリの回答画面で答えてもらいます。回答はその端末で暗号化してから保存します。
- LINEのトーク履歴には、ボタンで選んだ内容が残ります。

## 準備

### GitHub Codespacesで実機テストする場合

1. GitHubでこの変更を含むブランチを開き、**Code → Codespaces → New with options** を選びます。ブランチ名と「ACP LINE 実機テスト」を確認します。
2. 作成画面の個人用Secretsに `LINE_CHANNEL_SECRET`、`LINE_CHANNEL_ACCESS_TOKEN`、`LINE_TARGET_USER_ID` を入力して作成します。受信者は公式アカウントを友だち追加してください。後から設定する場合は、個人の Settings → Codespaces → Secrets でこのリポジトリにアクセスを許可し、Codespaceを停止・再開します。
3. 初回セットアップが終わったら、ターミナルで `bash .devcontainer/acp.sh start` を実行します。表示されたWebhook URLを控えます。**Ports → 5000 → Port Visibility → Public** に設定し、LINE DevelopersにそのURLを登録して「検証」「Webhookの利用」を有効にします。公開中はダミー回答でテストしてください。
4. サーバーを動かしたまま別のターミナルで `bash .devcontainer/acp.sh line-stats` を実行し、開始値を控えます。`bash .devcontainer/acp.sh line-send` を1回だけ実行します。「受信確認」、通知本文のURLを開く、ログインして「途中保存する」の各操作後に同じ `line-stats` を実行します。
5. 終了後はCodespaceを停止します。停止中はWebhookも停止します。再開時は同じCodespaceでサーバーを起動し、ポートの公開設定を確認します。SQLiteはこのCodespaceの `instance/` に保存され、Codespaceを削除すると計測データも消えます。

### PCで起動する場合

1. LINE公式アカウントでMessaging APIを有効にし、アクセストークンとチャネルシークレットを取得する。
2. 依存ライブラリ（`line-bot-sdk`、`apscheduler`、`tzdata`）は `Pipfile` にあります。`py -3.14 -m pipenv install --dev` で入れます。
3. `.env` に次を追加します。認証情報やユーザーIDはGitへコミットしません。

```dotenv
LINE_CHANNEL_ACCESS_TOKEN=取得したアクセストークン
LINE_CHANNEL_SECRET=取得したチャネルシークレット
LINE_TARGET_USER_ID=送信先のユーザーID
DAILY_NOTIFICATION_TIME=18:00
# 通知から案内する回答画面のURLの元。未設定なら WEBAUTHN_ORIGIN（http://localhost:5000）
APP_BASE_URL=https://公開しているアプリのURL
```

スマートフォンからパスキーで回答する場合、`WEBAUTHN_ORIGIN` は同じ公開HTTPSオリジン、`WEBAUTHN_RP_ID` はそのホスト名にします。パスキーは登録したRP IDで利用します。`SECRET_KEY` はランダムな固定値を環境変数または既存の `.env` に設定し、Webプロセス間でそろえてください。

アプリのルートで初回と更新時に次を実行します。`init-db` が回答DBに計測イベントの転記待ちテーブルを追加します。既定の計測DBは `instance/line-tracking.sqlite3` です。保存先を変更する場合は、書き込み可能な既存フォルダー内の絶対パスを `LINE_TRACKING_DB` に指定し、Web・送信・集計の各プロセスで同じファイルを使用します。

```powershell
py -3.14 -m pipenv run python -m flask --app run init-db
py -3.14 -m pipenv run python -m flask --app run seed-questions
py -3.14 -m pipenv run python -m flask --app run --no-debug run --host 127.0.0.1 --port 5000
```

自分宛てのテストでは、LINE Developersコンソールの対象チャネル → チャネル基本設定 → あなたのユーザーIDを使います。Uから始まる33文字で、友だち検索用のLINE IDではありません。テストする本人が公式アカウントを友だち追加してください。

`LINE_CHANNEL_ACCESS_TOKEN` と `LINE_CHANNEL_SECRET` が未設定のとき、`/line/callback` は503を返します。アプリのほかの画面は、LINEの設定がなくても動きます。

## Webhook（受信）

受信口は本体のアプリの `POST /line/callback` です。アプリを起動したまま（`flask --app run run`）、公開経路を用意します。ngrokなら `ngrok http 5000` を実行し、表示されたHTTPS URLに `/line/callback` を付けて、LINE DevelopersのWebhook URLに設定します。

対象チャネルの「Messaging API設定」でWebhook URLを保存し、「検証」が成功することを確認して「Webhookの利用」をオンにします。「Webhookの再送」を有効にしても同一通知の受信確認は1回です。[LINEのWebhook設定](https://developers.line.biz/ja/docs/messaging-api/receiving-messages/)・[署名検証](https://developers.line.biz/ja/docs/messaging-api/verify-webhook-signature/)

- 署名（`X-Line-Signature`）がない・違う要求は400で断ります。
- 利用者がLINEで「質問」と送ると、通知と同じ質問を返します。それ以外のテキストは、おうむ返しします。

## すぐに通知を試す

```powershell
py -3.14 -m pipenv run python -m flask --app run line-send
```

質問を1回送って終了します。送信自体はWebhookなしでも行えますが、ボタン操作への返信には、アプリの起動と公開されたWebhookが必要です。

## 定期通知

```powershell
py -3.14 -m pipenv run python -m flask --app run line-schedule
```

Webサーバーとは別のターミナルで、1つだけ起動します。毎日 `DAILY_NOTIFICATION_TIME`（日本時間）に質問を送ります。止めるときは Ctrl+C です。複数起動すると通知が重複します。`flask run` や外部WSGIサーバーの起動では、定期通知は始まりません。

このコマンドが動いている間だけ有効です。停止中に過ぎた時刻の通知を、再起動後にまとめて送る機能はありません。

## 効果測定

```powershell
py -3.14 -m pipenv run python -m flask --app run line-stats
```

集計対象は機能追加後に `line-send` または `line-schedule` が発行した通知です。各列は通知UUIDごとに1回まで数えます。

| JSONの項目 | 記録する時点 |
| --- | --- |
| `attempted`（送信回数） | 設定確認を終えてプッシュ送信を開始。APIエラーやタイムアウトも含む |
| `succeeded`（送信成功回数） | LINE Messaging APIからHTTP 2xxの応答を受け取った時点 |
| `received`（受信回数） | 「受信確認」の署名済みポストバック。LINEが付けた操作日時を使用 |
| `accessed`（アクセス回数） | 有効な通知URLで回答画面にGETが届いた時点。HEADは除外。リンクプレビューなどの自動GETも含みうる |
| `answered`（回答回数） | 通知から開いた回答画面で暗号化した回答の保存がコミットされた時点。既存の「途中保存する」も対象 |

「回答を確認する」で内容を見ただけの場合や、認証失敗・保存競合は回答回数に入りません。通常の回答画面やLINEの「質問」への返信も計測の対象外です。通知URLを別の人が開いた場合も、集計単位は元の通知UUIDです。

計測DBは、通知UUIDと5種類の初回時刻（UTC）のみを保存します。計測用の署名付き識別子は回答画面から保存APIへ渡し、複数タブでも通知を取り違えないようにしています。回答DBには通知UUIDと保存時刻を転記待ちとして回答と同時にコミットします。転記は保存直後に行い、一時的に計測DBが使えない場合は `line-stats` が同じ保存時刻で回収します。同じイベントを再処理しても累計は増えません。

関連テストと全体テストは次のコマンドで実行します。全体テストではNode.jsも使用します。

```powershell
py -3.14 -m pipenv run python -m pytest -q tests/test_line.py tests/test_line_tracking.py tests/test_demo_persistence.py
py -3.14 -m pipenv run python -m pytest -q
```

## 動作確認

- 手動通知：`line-send` で、質問と「アプリで回答する」・3択のボタンが届く。「アプリで回答する」で回答画面が開く。
- 定期通知：数分後の時刻を設定して `line-schedule` を起動し、指定時刻に1回届く。
- 選択回答：各ボタンを押し、対応する返事と「保存していません」・回答画面のURLが届く。
- テキスト受信：「接続テスト」を送り、同じ文章が返る。
- LINE公式アカウントの自動応答設定による返信の重複に注意する。

送信APIの受付成功だけでは実際の到達は確認できません。必ずスマートフォンで確認してください。プッシュ送信はプランのメッセージ通数・上限の対象です。通信エラー時の自動再送はありません。

外部へ送信しないテストは `tests/test_line.py` です（`py -3.14 -m pipenv run python -m pytest tests/test_line.py`）。

## 統合で変えたこと

- `notice/notice.py`（別アプリ、5001番ポート）を `app/services/line.py` と `app/blueprints/line.py` に移した。Webhookは `/callback` から `/line/callback` に変わった。
- `--send-now` は `flask line-send`、通常起動の定期通知は `flask line-schedule` に分けた。`ENABLE_SCHEDULE` は使わない（定期通知が要らないときは `line-schedule` を起動しない）。
- 通知に「アプリで回答する」ボタンと回答画面のURLを加え、選択への返事で保存していないことを伝えるようにした。
