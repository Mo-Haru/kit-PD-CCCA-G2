# 公開環境の更新手順：PR2 のレビュー対応（解除状態の追加修正）

対象: `https://acp.forest-rm.com`。PR2（`docs/deploy/2026-12-pr2-key-session.md`）を適用したあとの更新です。チーム全員のレビューと担当教員への報告が終わり、実施が承認されてから使います。

## 0. この更新の性質

| 項目 | 扱い |
| --- | --- |
| DB | **変更なし**（表・列の追加も変更もない）。`init-db` は不要 |
| 暗号の形式 | 変えない。既存の暗号文はそのまま開ける |
| ログインセッション | 失効させる必要はない |
| API の変更 | `POST /api/v1/auth/key-session/lock` に `key_session_id` が必須になった。古いJSは `{}` を送るので400になり、サーバーの鍵片を消せない（ブラウザ側の鍵と表示は消えるので、鍵が使える状態は残らない。鍵片は無操作15分で切れる）。`/static/` は `no-cache` なので、読み込み直しで新しいJSになる |
| 新しい定期実行 | 期限の切れた鍵片を DB から消す `flask purge-key-sessions` を5分ごとに実行する（2章） |
| ブラウザに残すもの | ロックした解除状態のID（と時刻）を localStorage（`watashi-vault-locked`）に記録する。秘密は入れない。4時間で捨てる。サーバーの応答に、解除状態の発行時刻 `issued_at` が増える |

## 1. バックアップと更新

PR1 の手順書の3章でバックアップを取り、次で更新します。

```bash
git -C <APP_DIR> fetch origin
```

```bash
git -C <APP_DIR> checkout <レビュー済みのコミット>
```

```bash
sudo systemctl restart <SERVICE>
```

Cloudflare が `/static/` をキャッシュしている場合は、キャッシュから削除します。

## 2. 期限切れの鍵片の消去を、5分ごとに実行する

期限を過ぎた鍵片は API では返しませんが、DB の値を消すのは別の処理です。アプリへのアクセスがない間も消えるよう、systemd のタイマーで実行します（ユーザー名・パス・環境変数は、公開環境の起動方法に合わせてください）。

`/etc/systemd/system/acp-purge-key-sessions.service`:

```ini
[Unit]
Description=Erase expired key session secrets (watashi-note)

[Service]
Type=oneshot
User=<アプリを動かすユーザー>
WorkingDirectory=<APP_DIR>
ExecStart=<APP_DIR>/.venv/bin/python -m flask --app run purge-key-sessions
```

`/etc/systemd/system/acp-purge-key-sessions.timer`:

```ini
[Unit]
Description=Run purge-key-sessions every 5 minutes

[Timer]
OnBootSec=2min
OnUnitActiveSec=5min

[Install]
WantedBy=timers.target
```

```bash
sudo systemctl daemon-reload
```

```bash
sudo systemctl enable --now acp-purge-key-sessions.timer
```

動いていることを確かめます。

```bash
systemctl list-timers acp-purge-key-sessions.timer
```

```bash
journalctl -u acp-purge-key-sessions.service -n 5
```

`.env` の `DATABASE_URL` などをアプリと同じにするため、`WorkingDirectory` はアプリのディレクトリにします（`config.py` が `.env` を読む）。

## 3. 更新後の確認

PR2 の手順書の5章の画面での確認に加え、次を確かめます。

1. 2つのタブで解除した状態から、片方のタブで15分そのままにしてロックさせても、もう片方のタブで新しく解除した状態が消えない
2. 機内モードなどで通信を切った状態で画面に戻ると、表示していた回答が消え「確かめられなかった」と出る。通信を戻して「解除」を押すと、パスキーの確認なしで戻る
3. 期限の切れた鍵片が残っていない（5分以上たってから）

```bash
sqlite3 -readonly <DB> "SELECT count(*) FROM key_sessions WHERE secret IS NOT NULL AND (absolute_expires_at <= datetime('now') OR last_activity_at <= datetime('now', '-15 minutes'));"
```

結果が `0` なら、期限切れの鍵片は消えています。

## 4. バックアップから DB を戻したとき（重要）

バックアップには、その時点で有効だった鍵片が残っています。DB を戻したら、アプリを起動する前に、すべての鍵片とログインセッションを失効させてください。

```bash
cd <APP_DIR> && pipenv run python -m flask --app run revoke-login-sessions --yes
```

バックアップのファイル自体も、鍵片を含む機密のデータとして扱い、`~/backups` の外へ持ち出さず、不要になったら削除します（鍵片だけでは何も復号できませんが、端末の暗号文と組み合わせる攻撃の材料になります）。

## 5. ロールバック

コードを前のコミットに戻して再起動します（DB の変更はない）。タイマーは止めます（前のコードにも `purge-key-sessions` がない場合）。

```bash
sudo systemctl disable --now acp-purge-key-sessions.timer
```
