# 公開環境の更新手順：PR1（認証の安定化）

対象: `https://acp.forest-rm.com`（GCP Compute Engine e2-micro、Cloudflare Tunnel）

この手順は、チーム全員のレビューと担当教員への報告が終わり、更新の実施が承認されてから使います。

## 0. この更新の性質

| 項目 | PR1 での扱い |
| --- | --- |
| DBのテーブル・列の変更 | **なし**。新しいテーブルも作らない。診断記録は既存の `audit_logs` に行を追加するだけ |
| `init-db` の実行 | 不要（実行しても、未適用の手順がないので何も変わらない） |
| 既存のアカウント、パスキー、暗号化済みの回答、家族登録、共有、QR | 形式を変えない。暗号の契約（`app/crypto_contract.py`、`docs/morishita.md`）は変えない |
| 既存のログインセッション | 失効させる必要はない（セッションの形式・判定は変えない） |
| 新旧のJSが混ざったとき | 問題ない。APIの形は変えていないので、古いJSのまま新しいサーバーを使っても動く（古いJSは診断記録を送らず、回答の画面で自動の解除を続けるだけ） |
| 更新の瞬間に進行中だった手続き | ログイン後のパスキー手続き（解除、パスキーの追加・確認）を更新前に始め、更新後に完了した場合は、一度だけ400 `challenge_invalid` になる（更新前のチャレンジにはログインセッションの結び付けがないため）。やり直せば通る。チャレンジの期限は5分 |

PR2（鍵の保持）では、新しいテーブルの追加と、既存のログインセッションの失効が必要になります。その手順は PR2 で別に用意します。

## 1. 事前に確認すること（チームで記入）

公開環境の起動方法は、このリポジトリに記録がありません。実施前に次を確かめてください。

| 項目 | 値 |
| --- | --- |
| アプリのディレクトリ（以下 `<APP_DIR>`） | |
| 起動方法（systemd のサービス名など、以下 `<SERVICE>`） | |
| `APP_ENV` と `.env` の場所 | |
| DBファイルの場所（`DATABASE_URL`。未設定なら `<APP_DIR>/instance/dev.db`、以下 `<DB>`） | |
| 今動いているコミット（`git -C <APP_DIR> rev-parse HEAD`） | |
| Cloudflare で `/static/` をキャッシュする設定（Cache Rules など）の有無 | |
| `sqlite3` コマンドの有無 | |

## 2. 変更前の比較データを取る

変更前後の認証回数・成功率を比べるため、更新の前に、既存の監査ログから集計を残します（読み取りだけ）。

```bash
sqlite3 -readonly <DB> "SELECT date(created_at) AS day, action, result, error_code, count(*) FROM audit_logs WHERE action IN ('auth_login','auth_unlock','auth_challenge','passkey_added','passkey_proved') GROUP BY day, action, result, error_code ORDER BY day;" > before-auth-$(date +%Y%m%d).txt
```

## 3. バックアップ

アプリを止めずに、整合性のとれたコピーを取ります（SQLite のオンラインバックアップ）。

```bash
mkdir -p ~/backups && chmod 700 ~/backups
```

```bash
sqlite3 <DB> ".backup '$HOME/backups/acp-$(date +%Y%m%d-%H%M).db'"
```

`sqlite3` コマンドがない場合は、アプリと同じ Python で取ります。

```bash
python3 -c "import sqlite3,sys; s=sqlite3.connect(sys.argv[1]); d=sqlite3.connect(sys.argv[2]); s.backup(d); d.close(); s.close()" <DB> "$HOME/backups/acp-$(date +%Y%m%d-%H%M).db"
```

コピーを確かめ、今のコミットと `.env` も控えます（`.env` には秘密が入るので、権限を絞る）。

```bash
sqlite3 "$HOME/backups/<作ったファイル名>" "PRAGMA integrity_check;"
```

```bash
git -C <APP_DIR> rev-parse HEAD > "$HOME/backups/acp-commit-$(date +%Y%m%d-%H%M).txt"
```

```bash
install -m 600 <APP_DIR>/.env "$HOME/backups/env-$(date +%Y%m%d-%H%M)"
```

`integrity_check` の結果が `ok` でなければ、更新しないでください。バックアップには利用者の表示名や暗号文が入るため、`~/backups` の外へ持ち出さず、不要になったら削除します。

## 4. 更新

```bash
git -C <APP_DIR> fetch origin
```

```bash
git -C <APP_DIR> checkout <レビュー済みのコミット>
```

依存の変更はありません（`Pipfile` は変えていない）。そのうえでアプリを再起動します。

```bash
sudo systemctl restart <SERVICE>
```

Cloudflare が `/static/` をキャッシュしている場合は、更新後に `/static/` をキャッシュから削除（Purge）します。今後は `/static/` の応答に `Cache-Control: no-cache` が付くので、ブラウザは使う前に毎回確かめます。更新前にブラウザが保存したJSは、しばらく使われる場合がありますが、0章のとおり新旧が混ざっても動きます。

## 5. 更新後の確認

```bash
curl -fsS https://acp.forest-rm.com/health
```

```bash
curl -sSI https://acp.forest-rm.com/ | grep -i -E "content-security-policy|x-content-type-options"
```

```bash
curl -sSI https://acp.forest-rm.com/static/js/watashi/client.mjs | grep -i cache-control
```

期待する結果:

- `/health` が `{"database": "ok", "status": "ok"}`
- ホームに `Content-Security-Policy: default-src 'self'; script-src 'self'; ...` が付いている
- `client.mjs` の `Cache-Control` が `no-cache`（Cloudflare が別の値に書き換えていないこと）

画面での確認（検証用アカウントで、実在の個人情報は使わない）:

1. ホーム、回答、ノート、共有、家族、移行、アカウントの各画面が表示され、エラーの枠が出ないこと（CSPの影響の確認）
2. ログイン → 回答の画面で「回答の暗号化を解除」を押す → 保存済みの回答が出る
3. 2つのタブで回答の画面を開き、両方で解除を押す → 両方とも解除できる
4. 家族共有と共有リンク（QR）の作成・表示・停止ができる

診断記録が届いていることを確かめます。

```bash
sqlite3 -readonly <DB> "SELECT created_at, target_type, target_id, result, error_code FROM audit_logs WHERE action='client_diag' ORDER BY created_at DESC LIMIT 20;"
```

## 6. ロールバック

PR1 はDBを変えないので、ロールバックはコードを戻すだけです。DBの復元は不要です。

```bash
git -C <APP_DIR> checkout <3章で控えたコミット>
```

```bash
sudo systemctl restart <SERVICE>
```

Cloudflare のキャッシュを使っている場合は、もう一度 `/static/` を削除します。

ロールバック後も、`audit_logs` に追加された診断記録（`action='client_diag'`）は残りますが、古いコードの動作には影響しません。削除するかどうかはチームで決めてください（自動では削除しません）。

DBが壊れた場合に限り、アプリを止めてからバックアップで置き換えます。この場合、バックアップ以降の回答の保存や共有の変更は失われるので、実施前にチームで判断してください。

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
sudo systemctl start <SERVICE>
```

## 7. 変更後の比較データ

2章と同じ集計に加え、ブラウザ側の結果を集計します。

```bash
sqlite3 -readonly <DB> "SELECT date(created_at) AS day, target_type, result, error_code, target_id, count(*) FROM audit_logs WHERE action='client_diag' GROUP BY day, target_type, result, error_code, target_id ORDER BY day;"
```

- 認証の要求回数: `target_type` が `webauthn:<段階>` の行の数（成功と失敗の合計）。ログインセッションごとに数えるときは `actor_user_id` も加える
- 成功率: `webauthn:unlock` の `success` ÷ 全体
- iOS版Braveの切り分け: `target_id` の `os=ios` と `br=`、`ua=`（`inactive` が多ければ、利用者の操作から始まっていない呼び出しが断られている）、`prf=absent`（PRFの出力がない）
- ホームの「予期しないエラー」: `target_type` が `uncaught_error:page`・`unhandled_rejection:page` の行の `src=`（`external` なら表示しなくなったもの、`app`・`unknown` なら表示したもの）

診断記録には `actor_user_id`（ログイン中の利用者）が入ります。集計を共有するときは、利用者を特定できる列を外してください。
