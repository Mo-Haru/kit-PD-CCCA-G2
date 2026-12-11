# 公開環境の更新手順：PR2（鍵の解除状態を画面の間で保つ・操作専用の再認証）

対象: `https://acp.forest-rm.com`（GCP Compute Engine e2-micro、Cloudflare Tunnel）

この手順は、チーム全員のレビューと担当教員への報告が終わり、更新の実施が承認されてから使います。PR1（`docs/deploy/2026-12-pr1-auth-stability.md`）を先に適用している前提です。PR1 と同時に適用する場合は、PR1 の手順の2章（比較データ）と3章（バックアップ）をこの手順で兼ねます。

## 0. この更新の性質

| 項目 | PR2 での扱い |
| --- | --- |
| DB | 新しい表 `key_sessions` を1つ足す（手順 `20261211_key_sessions`、`init-db` で実行）。**既存の表の列は変えない**（`ALTER TABLE` なし）。既存の行は消さない |
| 暗号の形式 | 変えない。回答・パスキーの封筒・鍵束・家族共有・QR の暗号文は、そのまま開ける（`tests/test_key_session.py::test_existing_ciphertexts_still_open_with_the_browser_code`） |
| 既存のアカウント、パスキー、回答、家族登録、共有、QR | 変えない。QR のリンク（閲覧）は、ログインセッションと関係しないので、そのまま使える |
| 既存のログインセッション | **更新時にすべて失効させる**（`flask revoke-login-sessions --yes`）。利用者は次に開いたときにログインし直す。理由: 更新前のセッションには解除状態（鍵片）がなく、古いJSと新しいサーバーの組み合わせで、重要な操作が「本人確認が必要」と断られ続ける画面を避けるため |
| 古いJSが残ったとき | データは壊れない。古いJSのまま重要な操作（パスキーの追加・無効化、移行、家族の最終承認、期限の延長）をすると、403 `step_up_required` で断られる。共有の作成などは、古いJSでも解除すれば使える（サーバーは解除時に鍵片を作るため）。`/static/` は PR1 から `no-cache` なので、読み込み直しで新しいJSになる |
| 開発・検証用データの初期化 | 不要。必要になった場合も、この手順では行わない（チームで判断し、別の手順で行う） |

## 1. 事前に確認すること

PR1 の手順書の1章と同じ項目（`<APP_DIR>`、`<SERVICE>`、`<DB>`、今のコミット、Cloudflare のキャッシュ設定、`sqlite3` の有無）を確かめます。

更新の時刻を、協力者・チームに知らせてください（全員がログインし直すため）。

## 2. 変更前の比較データと件数を取る

```bash
sqlite3 -readonly <DB> "SELECT date(created_at) AS day, action, result, error_code, count(*) FROM audit_logs WHERE action IN ('auth_login','auth_unlock','auth_challenge','client_diag') GROUP BY day, action, result, error_code ORDER BY day;" > before-pr2-auth-$(date +%Y%m%d).txt
```

データが消えていないことを後で確かめるため、件数を控えます。

```bash
sqlite3 -readonly <DB> "SELECT 'users', count(*) FROM users UNION ALL SELECT 'passkeys', count(*) FROM passkey_credentials UNION ALL SELECT 'envelopes', count(*) FROM user_key_envelopes UNION ALL SELECT 'answers', count(*) FROM private_answer_documents UNION ALL SELECT 'connections', count(*) FROM family_connections UNION ALL SELECT 'family_shares', count(*) FROM family_shares UNION ALL SELECT 'qr_shares', count(*) FROM qr_shares;" > before-pr2-counts.txt
```

## 3. バックアップ

PR1 の手順書の3章と同じです（`sqlite3 <DB> ".backup ..."`、`PRAGMA integrity_check`、コミットと `.env` の控え）。`integrity_check` が `ok` でなければ更新しません。

## 4. 更新

アプリを止めてから更新します（更新の途中で作られたセッションが残らないようにするため）。

```bash
sudo systemctl stop <SERVICE>
```

```bash
git -C <APP_DIR> fetch origin
```

```bash
git -C <APP_DIR> checkout <レビュー済みのコミット>
```

依存の変更はありません（`Pipfile` は変えていない）。スキーマを更新します（新しい表を足すだけ。既存の行は消さない）。

```bash
cd <APP_DIR> && pipenv run python -m flask --app run init-db
```

表ができたことを確かめます。

```bash
sqlite3 -readonly <DB> "SELECT version FROM schema_migrations WHERE version = '20261211_key_sessions'; SELECT count(*) FROM key_sessions;"
```

既存のログインセッションを失効させます（アカウント・パスキー・データは消さない。何度実行しても同じ結果）。

```bash
cd <APP_DIR> && pipenv run python -m flask --app run revoke-login-sessions --yes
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

件数が変わっていないことを確かめます（2章で控えたものと比べる）。

```bash
sqlite3 -readonly <DB> "SELECT 'users', count(*) FROM users UNION ALL SELECT 'passkeys', count(*) FROM passkey_credentials UNION ALL SELECT 'envelopes', count(*) FROM user_key_envelopes UNION ALL SELECT 'answers', count(*) FROM private_answer_documents UNION ALL SELECT 'connections', count(*) FROM family_connections UNION ALL SELECT 'family_shares', count(*) FROM family_shares UNION ALL SELECT 'qr_shares', count(*) FROM qr_shares;" | diff before-pr2-counts.txt -
```

画面での確認（チームの検証用アカウントで。実在の個人情報は使わない）:

1. 更新前から使っているアカウントでログインし、回答の画面で「回答の暗号化を解除」を押す → **更新前に保存した回答が表示される**（既存の暗号文との互換性）
2. ノート、家族、共有、共有の作成の画面へ移る → **パスキーの確認が出ない**
3. 更新前に作った家族共有を、受け取った側で開ける。更新前に作ったQRのリンクを開ける
4. 家族共有・QRの作成と停止ができる（パスキーの確認なし）。期限を延ばすとパスキーの確認が1回出る
5. アカウント画面でパスキーの追加・無効化をすると、パスキーの確認が出る
6. 15分そのままにすると、画面が「鍵をロックしました」になり、表示していた回答が消える
7. 別のタブでログアウトすると、ほかのタブの回答の表示も消える

## 6. IndexedDB や CryptoKey が使えない環境

保存できないブラウザ（プライベートモードの一部など）では、鍵はページのメモリだけに置かれ、これまでどおり画面を移るたびに解除が要ります。生の鍵を別の場所へ置く代わりの処理はしません。どの環境で起きているかは診断記録で分かります。

```bash
sqlite3 -readonly <DB> "SELECT target_id, count(*) FROM audit_logs WHERE action='client_diag' AND target_type='vault:persist' GROUP BY target_id;"
```

## 7. ロールバック

コードだけを PR1 に戻します。`key_sessions` 表は残して構いません（PR1 のコードは参照しない）。表を消す操作はしません。

```bash
sudo systemctl stop <SERVICE>
```

```bash
git -C <APP_DIR> checkout <3章で控えたコミット>
```

```bash
cd <APP_DIR> && pipenv run python -m flask --app run init-db
```

（PR1 のコードの `init-db` は、`key_sessions` の手順を知らないので何もしません。）PR1 には `revoke-login-sessions` コマンドがないので、セッションはそのままです。PR2 の解除状態は PR1 では使われません。

```bash
sudo systemctl start <SERVICE>
```

Cloudflare のキャッシュを使っている場合は、`/static/` を削除します。ブラウザの IndexedDB に残った解除状態は、二重に暗号化されたもので、PR1 のサーバーは鍵片を返さないので開けません。PR2 を適用し直したときは、鍵片が失効済みのため自動で消えます。

DBが壊れた場合に限り、PR1 の手順書の6章と同じ方法でバックアップに戻します（バックアップ以降の変更は失われるので、チームで判断してください）。PR2 以降のコードで動かすときは、戻したあと、起動する前に `flask revoke-login-sessions --yes` を実行してください。バックアップに残っていた鍵片が有効にならないようにするためです（`docs/deploy/2026-12-key-session-followup.md` の4章）。

## 8. 変更後の比較データ

2章と同じ集計に加え、次を集計します。

```bash
sqlite3 -readonly <DB> "SELECT date(created_at) AS day, action, CASE WHEN action = 'step_up' THEN target_id ELSE '' END AS operation, result, count(*) FROM audit_logs WHERE action IN ('key_session_issued','key_session_locked','step_up') GROUP BY day, action, operation, result ORDER BY day;"
```

```bash
sqlite3 -readonly <DB> "SELECT date(created_at) AS day, target_type, result, error_code, count(*) FROM audit_logs WHERE action='client_diag' AND target_type LIKE 'webauthn:%' GROUP BY day, target_type, result, error_code ORDER BY day;"
```

- パスキーの確認の回数: `webauthn:<段階>` の行（成功と失敗）。変更前は、画面を開くたびの `webauthn:unlock` が多い。変更後は、ログイン（`webauthn:login`）と解除（`webauthn:unlock`）がログインごとに1回ずつ、重要な操作ごとに `webauthn:step_up` が1回のはず
- 鍵片の発行（`key_session_issued`）は、パスキーでの解除と登録の回数
- 集計を共有するときは、`actor_user_id` など利用者を特定できる列を外す
