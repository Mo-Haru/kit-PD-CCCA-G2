# 公開環境の更新手順：PR1〜PR #23 をまとめて適用する

対象: `https://acp.forest-rm.com`（GCP Compute Engine e2-micro、Cloudflare Tunnel）

PR1（#20 認証の安定化）、PR2（#21 鍵の解除状態）、レビュー対応（#22）、PR #19 の統合（#23）を、**1回の更新でまとめて**適用する手順です。公開環境が今どの状態（PR1 より前、PR1 だけ、PR2 まで）でも、同じ手順で更新できます。個別の手順書（`2026-12-pr1-auth-stability.md`、`2026-12-pr2-key-session.md`、`2026-12-key-session-followup.md`）の内容をまとめ、順番を整理したものです。

チーム全員のレビューと担当教員への報告が終わり、更新の実施が承認されてから使います。

## 0. この更新でまとめて変わること

| 項目 | 内容 |
| --- | --- |
| DB | 新しい表 `key_sessions` を足す（手順 `20261211_key_sessions`、`init-db` で実行）。**既存の表の列は変えない**。既存の行は消さない |
| 暗号の形式 | 変えない。回答・パスキーの封筒・鍵束・家族共有・QR の暗号文は、そのまま開ける |
| アカウント・パスキー・回答・家族登録・共有・QR | 変えない |
| ログインセッションと鍵の解除状態 | **更新時に一括で失効させる**（`flask revoke-login-sessions --yes`）。利用者は次に開いたときにログインし直す |
| 定期実行 | 期限切れの鍵片を消す `flask purge-key-sessions` を5分ごとに実行する |
| 画面の仕様の変化 | 回答の画面とノートは「解除」を押してから表示する（一度解除すれば、ほかの画面へ移ってもパスキーは不要。無操作15分・4時間でロック）。重要な操作（パスキーの追加・無効化、端末移行、受信用鍵の更新、家族の最終承認、共有期限の延長）は、そのたびにパスキーで本人確認する。ロックでは、入力途中の回答も消える（1分前に知らせる。保存済みの回答は残る） |
| ブラウザ | 古いJSのキャッシュによる混在を防ぐため、`/static/` は `no-cache`。更新後に Cloudflare のキャッシュを消す |

## 1. 事前に確認すること（チームで記入）

| 項目 | 値 |
| --- | --- |
| アプリのディレクトリ（`<APP_DIR>`） | |
| 起動方法（systemd のサービス名、`<SERVICE>`） | |
| アプリを動かすユーザー | |
| `APP_ENV` と `.env` の場所 | |
| DBファイルの場所（`DATABASE_URL`。未設定なら `<APP_DIR>/instance/dev.db`、`<DB>`） | |
| 今動いているコミット（`git -C <APP_DIR> rev-parse HEAD`） | |
| 適用するコミット（PR #23 までを `main` にマージしたコミット、`<TARGET>`） | |
| Cloudflare で `/static/` をキャッシュしているか | |
| `sqlite3` コマンドがあるか | |

今の状態は、次で分かります（`key_sessions` があれば PR2 適用済み）。

```bash
sqlite3 -readonly <DB> "SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 3;"
```

更新の時刻を、協力者とチームに知らせます（全員がログインし直すため）。

## 2. 変更前の比較データと件数を控える

```bash
sqlite3 -readonly <DB> "SELECT date(created_at) AS day, action, result, error_code, count(*) FROM audit_logs WHERE action IN ('auth_login','auth_unlock','auth_challenge','client_diag') GROUP BY day, action, result, error_code ORDER BY day;" > before-auth-$(date +%Y%m%d).txt
```

```bash
sqlite3 -readonly <DB> "SELECT 'users', count(*) FROM users UNION ALL SELECT 'passkeys', count(*) FROM passkey_credentials UNION ALL SELECT 'envelopes', count(*) FROM user_key_envelopes UNION ALL SELECT 'answers', count(*) FROM private_answer_documents UNION ALL SELECT 'connections', count(*) FROM family_connections UNION ALL SELECT 'family_shares', count(*) FROM family_shares UNION ALL SELECT 'qr_shares', count(*) FROM qr_shares;" > before-counts.txt
```

## 3. バックアップ

アプリを動かしたまま、整合性のとれたコピーを取ります。

```bash
mkdir -p ~/backups && chmod 700 ~/backups
```

```bash
sqlite3 <DB> ".backup '$HOME/backups/acp-$(date +%Y%m%d-%H%M).db'"
```

（`sqlite3` がないときは、PR1 の手順書の3章の Python の方法を使います。）

```bash
sqlite3 "$HOME/backups/<作ったファイル名>" "PRAGMA integrity_check;"
```

```bash
git -C <APP_DIR> rev-parse HEAD > "$HOME/backups/acp-commit-$(date +%Y%m%d-%H%M).txt"
```

```bash
install -m 600 <APP_DIR>/.env "$HOME/backups/env-$(date +%Y%m%d-%H%M)"
```

`integrity_check` が `ok` でなければ、更新しません。バックアップには利用者の表示名、暗号文、（PR2 適用済みなら）鍵片が入るので、機密として扱い、`~/backups` の外へ持ち出さず、不要になったら削除します。

## 4. 更新

アプリを止めます（更新の途中で作られたセッションが残らないように）。

```bash
sudo systemctl stop <SERVICE>
```

```bash
git -C <APP_DIR> fetch origin
```

```bash
git -C <APP_DIR> checkout <TARGET>
```

依存の変更はありません（`Pipfile` は変わっていない）。スキーマを更新します（新しい表を足すだけ。何度実行しても同じ）。

```bash
cd <APP_DIR> && pipenv run python -m flask --app run init-db
```

```bash
sqlite3 -readonly <DB> "SELECT version FROM schema_migrations WHERE version = '20261211_key_sessions'; SELECT count(*) FROM key_sessions;"
```

**既存のログインセッションと、鍵の解除状態（鍵片）を一括で失効させます**（アカウント・パスキー・データは消さない。何度実行しても同じ）。

```bash
cd <APP_DIR> && pipenv run python -m flask --app run revoke-login-sessions --yes
```

期限切れの鍵片を消す定期実行を設定します（設定ファイルの例は `2026-12-key-session-followup.md` の2章）。

```bash
sudo systemctl daemon-reload
```

```bash
sudo systemctl enable --now acp-purge-key-sessions.timer
```

アプリを起動します。

```bash
sudo systemctl start <SERVICE>
```

Cloudflare が `/static/` をキャッシュしている場合は、`/static/` をキャッシュから削除（Purge）します。

## 5. 更新後の確認

```bash
curl -fsS https://acp.forest-rm.com/health
```

```bash
curl -sSI https://acp.forest-rm.com/ | grep -i content-security-policy
```

```bash
curl -sSI https://acp.forest-rm.com/static/js/watashi/client.mjs | grep -i cache-control
```

データの件数が変わっていないこと（2章と同じ）:

```bash
sqlite3 -readonly <DB> "SELECT 'users', count(*) FROM users UNION ALL SELECT 'passkeys', count(*) FROM passkey_credentials UNION ALL SELECT 'envelopes', count(*) FROM user_key_envelopes UNION ALL SELECT 'answers', count(*) FROM private_answer_documents UNION ALL SELECT 'connections', count(*) FROM family_connections UNION ALL SELECT 'family_shares', count(*) FROM family_shares UNION ALL SELECT 'qr_shares', count(*) FROM qr_shares;" | diff before-counts.txt -
```

有効なログインセッションと鍵片が残っていないこと（起動直後、だれもログインしていない時点で）:

```bash
sqlite3 -readonly <DB> "SELECT count(*) FROM auth_sessions WHERE revoked_at IS NULL; SELECT count(*) FROM key_sessions WHERE secret IS NOT NULL;"
```

定期実行が動いていること:

```bash
systemctl list-timers acp-purge-key-sessions.timer
```

画面での確認（チームの検証用アカウントで。実在の個人情報は使わない）:

1. 更新前から使っているアカウントでログインし、回答の画面で「回答の暗号化を解除」を押す → 更新前に保存した回答が出る（既存の暗号文との互換性）
2. ノート、家族、共有、共有の作成の画面へ移る → パスキーの確認が出ない
3. 更新前に作った家族共有を受け取った側で開ける。更新前に作ったQRのリンクを開ける
4. 家族共有・QRの作成と停止ができる（パスキーなし）。期限を延ばすとパスキーの確認が1回出る
5. アカウント画面でパスキーの追加・無効化をすると、パスキーの確認が出る
6. 2つのタブで、片方でログアウトすると、もう片方の回答の表示も消える
7. 機内モードなどで通信を切って画面に戻ると、表示が消え「確かめられなかった」と出る。通信を戻して「解除」を押すと、パスキーなしで戻る
8. 端末移行：開始と完了でパスキーの確認が出る。移行の途中で鍵の解除が切れても、移行IDが残り、「この画面で鍵を解除」で続きを確認できる

## 6. 変更後の比較データ

```bash
sqlite3 -readonly <DB> "SELECT date(created_at) AS day, target_type, result, error_code, count(*) FROM audit_logs WHERE action='client_diag' GROUP BY day, target_type, result, error_code ORDER BY day;"
```

```bash
sqlite3 -readonly <DB> "SELECT date(created_at) AS day, action, CASE WHEN action = 'step_up' THEN target_id ELSE '' END AS operation, result, count(*) FROM audit_logs WHERE action IN ('key_session_issued','key_session_locked','step_up') GROUP BY day, action, operation, result ORDER BY day;"
```

集計を共有するときは、`actor_user_id` など利用者を特定できる列を外します。

## 7. ロールバック

### コードだけを戻す（DBは戻さない）

```bash
sudo systemctl stop <SERVICE>
```

```bash
sudo systemctl disable --now acp-purge-key-sessions.timer
```

```bash
git -C <APP_DIR> checkout <3章で控えたコミット>
```

```bash
sudo systemctl start <SERVICE>
```

`key_sessions` 表は残して構いません（前のコードは参照しない）。表を消す操作はしません。Cloudflare のキャッシュを使っている場合は `/static/` を削除します。ブラウザの IndexedDB と localStorage に残った解除状態とロック済みの印は、前のコードでは使われません（鍵片はすでに失効済み）。

### DB をバックアップに戻す（DBが壊れた場合だけ。バックアップ以降の変更は失われる）

バックアップには、その時点で有効だったログインセッション（と、PR2 適用済みなら鍵片）が入っています。戻したDBで古いセッションが有効にならないよう、**新しいコードのまま失効させてから**、コードを戻します。

```bash
sudo systemctl stop <SERVICE>
```

```bash
cp <DB> "$HOME/backups/broken-$(date +%Y%m%d-%H%M).db"
```

```bash
cp "$HOME/backups/<3章のファイル名>" <DB>
```

```bash
cd <APP_DIR> && pipenv run python -m flask --app run init-db
```

```bash
cd <APP_DIR> && pipenv run python -m flask --app run revoke-login-sessions --yes
```

（`init-db` は、PR2 より前のバックアップに `key_sessions` 表を足すため。失効のコマンドがこの表を使う。）そのあと、コードを戻す場合は「コードだけを戻す」の手順を行い、戻さない場合はそのまま起動します。

```bash
sudo systemctl start <SERVICE>
```

## 8. 検証済みのこと（開発環境）

`docs/worklog/2026-12-11-verification.md` に、この手順を、PR1 より前のコードで作ったDBに対して開発環境で試した結果があります。
