# 2026-12-11 作業記録：鍵の解除状態を画面の間で保つ・操作専用の再認証（PR2）

ブランチ: `claude/key-session-pr2`（PR1 のブランチ `claude/amazing-mendel-tn7cf1` の上）

生成AI（Claude）が作成したコードです。オーナーの指示（2026-12-11）により、テストとE2Eを実行しました（5章）。チーム全員のレビューと担当教員への報告は、これから行います。

## 1. 目的

ログイン後、回答・ノート・家族・共有の画面へ移るたびにパスキーの確認が出る問題をなくします。既存の暗号の形式とE2EEの設計は変えず、方式B′（端末鍵とサーバーの鍵片による二重の暗号化）で、解除した鍵を画面の間で保ちます。重要な操作は、その操作のための新しい本人確認（操作専用の再認証）で守ります。

| 操作 | パスキーの確認 |
| --- | --- |
| 初回のログイン | 必要（ログイン1回＋解除1回。ログインと解除の統合は今回は行わない） |
| 画面の移動、回答の閲覧・変更・保存 | 不要（無操作15分・解除から4時間まで） |
| 家族共有・QR共有の作成・更新・停止・期限の短縮 | 不要（確認画面は従来どおり） |
| 家族の招待リンクの作成 | 不要（ログインだけ） |
| 家族の招待の最終承認 | 必要（操作専用） |
| パスキーの追加・確認・無効化 | 必要（追加の開始と無効化は操作専用。確認は追加したパスキー自身の認証） |
| 端末移行（開始・完了） | 必要（操作専用） |
| 受信用鍵の更新 | 必要（操作専用） |
| 共有期限の延長 | 必要（操作専用） |
| 15分の無操作・解除から4時間 | ロックし、パスキーで解除し直す（ログインはし直さない） |
| ログアウト | 保存した解除状態と鍵を捨てる |

設計・脅威モデル・弱くなる部分・ライフサイクルは `docs/morishita.md` の「鍵の解除状態（方式B′）」「操作専用の再認証」にあります。

## 2. 変更したファイル

**サーバー**

| ファイル | 変更 |
| --- | --- |
| `app/models/auth.py`、`app/models/__init__.py` | `KeySession`（表 `key_sessions`）を追加 |
| `app/schema_upgrade.py` | 手順 `20261211_key_sessions`（表を足すだけ。既存の表は変えない） |
| `app/models/base.py` | SQLite の接続で `PRAGMA secure_delete=ON`（消した鍵片を上書きする） |
| `app/services/key_session_service.py`（新規） | 鍵片の発行・取得・状態・操作の記録・ロック・失効、`require_unlocked` |
| `app/services/auth_service.py` | 解除・登録で鍵片を発行。ログアウト・ログインし直し・パスキーの無効化・受信用鍵の更新で失効。操作専用の再認証（`begin_step_up`、`require_step_up`）。パスキーの追加・無効化、受信用鍵の更新に再認証。`_start_challenge` はPRFなしとサーバーだけの値に対応 |
| `app/services/family_service.py` | 招待リンクの作成はログインだけ。最終承認（コード・リンク）は再認証。共有の作成・更新・停止は解除状態が必要。期限の延長は再認証 |
| `app/services/qr_service.py` | 作成・更新・停止は解除状態が必要。期限の延長は再認証 |
| `app/services/transfer_service.py` | 開始・完了は再認証。状態の確認・承認・鍵束の送信・復号確認は解除状態が必要。完了で古いパスキーの鍵片を失効 |
| `app/services/answer_service.py` | 回答の保存は解除状態が必要（古いタブから保存させない） |
| `app/blueprints/protection_api.py` | `key-session/open`・`status`・`activity`・`lock`、`step-up/options`。パスキーの追加と移行の開始は本文を受け取る |
| `app/__init__.py` | 管理コマンド `flask revoke-login-sessions --yes` |
| `config.py` | `KEY_SESSION_IDLE_SECONDS=900`、`KEY_SESSION_ABSOLUTE_SECONDS=14400`、`KEY_SESSION_ACTIVITY_MIN_SECONDS=30` |
| `app/services/diagnostics_service.py` | 診断記録の値に `vault`、`step_up`、`persist`、`restore`、`unavailable` を追加 |

**ブラウザ**

| ファイル | 変更 |
| --- | --- |
| `app/static/js/watashi/crypto.mjs` | 端末鍵の作成と、二重の暗号化（`sealSessionVault`、`openSessionVault`）。既存の関数は変えていない |
| `app/static/js/watashi/vault-session.mjs`（新規） | IndexedDB の1件への保存・復元、鍵の束の形 |
| `app/static/js/watashi/client.mjs` | 解除状態の保存・復元（`restoreUnlock`）、ロック（`lockVault`）、復号・暗号化の直前の期限の確認、鍵の世代による遅れた結果の破棄、利用者の操作の記録、タブ間の知らせ、ロックの1分前の知らせ、ロック後の表示の消去と読み込み直し、操作専用の再認証（`stepUp`、`postWithStepUp`）。鍵を使う処理は鍵の複製を受け取り、ロックでは0で上書きする |
| `answers-page.mjs`、`note-page.mjs`、`family.mjs`、`family-share.mjs`、`sharing-new.mjs`、`account.mjs` | 開いたときに保存した解除状態から戻す（パスキーの確認なし）。**`family-share.mjs` と `sharing-new.mjs` も、開いた直後の自動の解除をやめた（PR1 での見落とし）** |
| `family.mjs`、`family-confirm.mjs`、`account.mjs`、`transfer.mjs` | 重要な操作を `postWithStepUp` で送る。招待リンクの作成は解除を求めない |

**試験と文書**

| ファイル | 変更 |
| --- | --- |
| `tests/test_key_session.py`（新規） | 鍵片と操作専用の再認証（25件） |
| `tests/vault_session.mjs`、`tests/client_vault.mjs`、`tests/compat_vectors.mjs`（新規） | ブラウザ側の保存・復元・ロック・競合・互換性 |
| `tests/e2e/key_session.js`（新規） | 実際のブラウザでの確認（17件） |
| `tests/test_protection.py` ほか既存の試験 | 重要な操作に `with_step_up` を付ける、開いた直後に自動で解除しない、`require_reauth` の代わりに `require_unlocked` で止める（6章） |
| `tests/e2e/family_edge.js` | 受信用鍵の更新を `postWithStepUp` で送る |
| `docs/morishita.md`、`README.md`、`tests/e2e/README.md` | 契約、脅威モデル、手順 |
| `docs/deploy/2026-12-pr2-key-session.md`（新規） | 公開環境の更新・バックアップ・セッションの失効・確認・ロールバック |

## 3. レビューで特に見てほしい点

1. **二重の暗号化**（`crypto.mjs` の `sealSessionVault`、`openSessionVault`）：標準の AES-GCM を2回重ねるだけであること、AAD に利用者・解除状態のID・データ鍵IDが入ること、S を0で上書きしていること。
2. **鍵片の取得の条件**（`key_session_service._active_row`）：同じログインセッション、失効していない、無操作15分以内、4時間以内、パスキー・利用者・データ鍵が今のものであること。取得と状態の確認で無操作の時間を延ばさないこと。
3. **操作専用の再認証**（`auth_service.require_step_up`）：操作・対象・本文のハッシュ・セッション・パスキー・1回だけの消費。解除用と再認証用のチャレンジを取り違えないこと（`finish_unlock` の `step_up` の確認）。
4. **どの操作に再認証を求めるか**（1章の表）：特に、確認待ちのパスキーの無効化（追加の取り消し）を再認証なしにしたこと、端末移行の承認・鍵束の送信を「解除状態が必要」にとどめたこと。
5. **ロック後の表示の消去**（`client.mjs` の `showLocked`）：本文（`#main`）を消してページを読み込み直す。入力途中の回答も消える（1分前に知らせる）。
6. **タブ間の知らせが届かないとき**：サーバーの拒否（403 `reauth_required`）と期限の確認で、古いタブも鍵を捨てること（`api()` の中の扱い）。
7. **既存の試験の変更**（6章）が、仕様の変更に合わせたものだけであること。
8. 脅威モデルの「Cookie を盗まれたときに、活動の知らせを偽装して無操作の期限を延ばせる（4時間の上限まで）」を受け入れるか。

## 4. セキュリティ上の注意

- サーバーが鍵片を消しても、すでにブラウザに取り出された鍵や表示された平文は、サーバーからは消せません。ブラウザ側の破棄は別の処理です（`docs/morishita.md`）。
- 以前（ページごとのメモリだけ）より弱くなる部分は `docs/morishita.md` の「以前から弱くなる部分」にあります。解除状態の間、二重に暗号化した鍵と端末鍵がディスク（IndexedDB）に残ること、どのページの XSS からも鍵に届くこと、Cookie を盗まれたときの共有の操作の時間が延びること、が主なものです。
- PRF の入力、回答・封筒・鍵束・共有の暗号の形式は変えていません。サーバーに送るものに、回答の平文・保管用鍵・PRF の出力は増えていません（サーバーに置く S は、IndexedDB の暗号文と端末鍵がなければ何も開けません）。

## 5. 実行結果（2026-12-11）

環境: Linux、Python 3.14.6（`uv` の仮想環境、`Pipfile` と同じ版）、Node.js 22、Chromium（Playwright、仮想認証器・PRF付き）。

| 試験 | PR1 | PR2 |
| --- | --- | --- |
| `python -m pytest` | 290件成功 | **315件成功**（追加25件、既存の試験の変更は6章） |
| `tests/e2e/integration.js` | 26/26件 | **26/26件** |
| `tests/e2e/family_edge.js` | 34/34件 | **34/34件** |
| `tests/e2e/key_session.js`（新規） | — | **17/17件** |

`key_session.js` で確かめたこと（実際のブラウザでパスキーの確認の回数を数えた）:
- ログイン1回＋解除1回のあと、ノート・家族・共有・共有の作成・家族への共有・回答の画面を移っても、パスキーの確認は0回
- IndexedDB には取り出し不可の端末鍵と暗号文だけ（生の保管用鍵なし）
- 自動の確認では最後の操作の時刻が進まず、クリックで進む
- 無操作15分（DBの時刻を動かして再現）で、画面に戻ったときにロックし、表示していた回答を消す。ログインし直さずに解除できる
- 解除から4時間で戻さない
- 別のタブでのログアウトが、このタブにも反映される（鍵と表示を消す）
- アカウントを切り替えると、前のアカウントの鍵は使われない

更新手順の確認: `main`（`2819647`）のコードで作ったDBに、PR2 の `init-db` を2回実行し、既存のデータを残したまま `key_sessions` が追加されること、`revoke-login-sessions` が `--yes` なしでは何もしないことを確かめました。手順書の SQL は、E2E のDBで実行して確かめました。

途中で見つけて直した不具合:
- `lockVault` が、解除状態のIDを持っていないページから呼ばれると、ほかのタブが保存した新しい記録まで消していた（試験を追加）
- ロック後に読み込み直したページで、ロックの知らせが、ページ自身の案内の表示で消えていた（本文の先頭の専用の行で出すようにした）

## 6. 既存の試験の変更

| 試験 | 変更 | 理由 |
| --- | --- | --- |
| `test_protection.py` などの家族の承認 | `with_step_up` を付ける | 最終承認に再認証が必要になった |
| パスキーの追加・無効化、受信用鍵の更新、移行の開始・完了 | 同上。無いと403 `step_up_required` になることも確かめる | 同上 |
| 期限の延長（家族・QR） | 同上 | 延長に再認証が必要になった |
| `test_stale_answer_revision_keeps_the_first_writer` | 別のブラウザで解除してから保存する | 回答の保存に解除状態が必要になった |
| `test_family_share_concurrency.py` | 止める位置を `require_unlocked` に | `require_reauth` を置き換えた |
| `family_share_page.mjs`、`sharing_new_page.mjs` | 「開いたらすぐ解除する」を「保存した解除状態から戻す／ボタンで解除する」に | 開いた直後の自動の解除をやめた |
| `demo_persistence_flow.mjs` | 家族の承認を `postWithStepUp` で | 最終承認に再認証が必要になった |

## 7. 未確認・残る問題

- 実機（iOS版Brave、Safari、Android）では未確認です。特に、WKWebView を使う iOS版Brave で CryptoKey を IndexedDB に保存できるかは分かりません。保存できなければ、メモリだけで鍵を持つ動作に戻ります（安全側。ただし画面を移るたびの解除は残る）。診断記録の `vault:persist` で確かめます。
- 15分・4時間は、E2E ではDBの時刻を動かして確かめました。実際に15分待つ確認と、ロックの1分前の知らせ、戻る操作でのページの復元（保護する画面は `no-store` なので、ふつうは復元されない）は、実機で確かめる必要があります。
- 解除状態の間に Cookie を盗まれた場合、活動の知らせを偽装して無操作の期限を延ばせます（絶対の4時間は延ばせない）。脅威モデルに書いています。
- PR #19（未マージ）も `answers-page.mjs` と E2E を変えています。マージの順番によって調整が要ります。
- 公開環境の起動方法がリポジトリにないため、更新手順の該当箇所は空欄です。
