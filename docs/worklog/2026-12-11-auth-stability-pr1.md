# 2026-12-11 作業記録：認証の安定化（PR1）

ブランチ: `claude/amazing-mendel-tn7cf1`（`main` の `2819647` から）

生成AI（Claude）が作成したコードです。最初はレビュー前のため未実行としていましたが、オーナーの指示（2026-12-11）により、テストとE2Eを実行しました。結果は5章です。チーム全員のレビューと担当教員への報告は、これから行います。

## 1. 目的と範囲

iOS版Braveで断続的に起きている2つのエラーへの対策と、原因を切り分けるための診断記録です。鍵を画面間で保つ変更（方式B′）は PR2 で行い、PR1 には入れていません。

| 報告された症状 | 考えられる原因（未確認） | PR1 の対応 |
| --- | --- | --- |
| 回答の画面で「暗号化の解除を完了できませんでした」 | ページを開いた直後に、利用者の操作なしでパスキーの確認を始めていた。WebKit 系のブラウザはこれを断る（`NotAllowedError`）ことがある | 回答の画面とわたしノートは、ボタンを押したときだけ解除する |
| ホームで「予期しないエラーが起きました」 | ホームのアプリのコードは失敗をすべて拾っている。全体のエラー表示が、ブラウザや拡張機能が入れたスクリプトの失敗まで表示していた可能性 | 外部のものだと確かな失敗だけ表示しない。決められないものは表示する |
| （コードを読んで見つけた競合） | 2つのタブで同時に解除すると、一方の応答が他方のチャレンジを消費して両方失敗する | 応答が署名したチャレンジで行を特定して消費する。ログインセッションにも結び付ける |
| （同上） | 解除の途中でログアウトすると、遅れて終わった解除が鍵を置き直す | 鍵の世代を比べて、古い解除の結果を置かない。ログアウトは通信の前に鍵を捨てる |

どの原因も、協力者の端末では確認できていません。診断記録で切り分けます（`docs/deploy/2026-12-pr1-auth-stability.md` の7章）。Brave 固有の不具合とは決めつけていません。

## 2. 変更したファイル

| ファイル | 変更 |
| --- | --- |
| `app/services/support.py` | `challenge_from_credential` を追加。`consume_challenge` は応答の `clientDataJSON` のチャレンジで行を特定し、用途・手続きCookie・利用者・ログインセッション・期限・未使用を確かめて1回だけ消費する。`credential` を必須の引数にした |
| `app/services/auth_service.py` | ログイン後のチャレンジ（解除、パスキーの追加・確認）にログインセッションIDを保存（応答には載せない）。verify は先に応答の形を確かめてから消費する |
| `app/services/transfer_service.py` | 移行先の登録も同じ照合を使う（ログインセッションの外なので、セッションの結び付けはなし。移行IDで照合） |
| `app/services/diagnostics_service.py`（新規） | 診断記録の受け口。一覧の値だけを受け付け、`audit_logs` に残す |
| `app/blueprints/protection_api.py` | `POST /api/v1/diagnostics/client-events` |
| `app/__init__.py` | CSPを全応答に付ける。`/static/` に `Cache-Control: no-cache`。診断記録をCSRF免除 |
| `config.py` | `RATE_LIMITS["client_diag"] = (60, 600)` |
| `app/static/js/watashi/diagnostics.mjs`（新規） | 診断記録（ブラウザ側）。決まった値だけを送る |
| `app/static/js/watashi/client.mjs` | WebAuthn の呼び出しを1か所（`ceremony`）にまとめ、同時に1つだけにする。`unlock()` の同時呼び出しは結果を共有。鍵の世代による競合対策。ログアウトは鍵を先に捨てる。鍵を開けなかったときの文言を分かりやすくし、診断記録を残す |
| `app/static/js/watashi/site-alert.mjs` | `classifyFailure` で失敗の出どころを判定。外部のものだと確かなものだけ表示しない。診断記録を残す |
| `app/static/js/watashi/answers-page.mjs`、`note-page.mjs` | 開いた直後の自動の解除をやめ、案内を出す |
| `tests/test_auth_stability.py`（新規）ほか | 下の4章 |
| `tests/test_protection.py` | ホームにCSPが付かないことを確かめていた1か所を、付くことを確かめる形に改めた（テスト名も変更） |
| `tests/e2e/integration.js`、`tests/e2e/README.md` | 回答の画面とわたしノートで、解除ボタンを押してから進む |
| `docs/morishita.md` | チャレンジの照合、`unlock()` の呼び方、鍵の失効の限界、エラー表示の判定、診断記録、CSPとキャッシュ |
| `docs/deploy/2026-12-pr1-auth-stability.md`（新規） | 公開環境の更新・確認・ロールバックの手順 |

DBのテーブル・列は変えていません。暗号の契約（AES-256-GCM、HKDF、PRFの入力、封筒、AAD）も変えていません。

## 3. レビューで特に見てほしい点

1. **チャレンジの照合**（`support.py` の `consume_challenge`）：用途・手続きCookie・利用者・セッション・期限・未使用の条件に漏れがないか。形の正しくない応答で、どの行も消費しないこと。使用済み・期限切れが `challenge_invalid` になること。
2. **移行先の登録**（`transfer_service.py`）：セッションの結び付けをしないことの妥当性（移行トークンと移行IDで照合している）。
3. **診断記録のプライバシー**：送る値の一覧（`diagnostics.mjs` と `diagnostics_service.py`）に、個人や秘密を特定できるものが入っていないか。ログイン中は `actor_user_id` が入ること。CSRF免除の妥当性と回数制限。
4. **エラー表示の判定**（`classifyFailure`）：アプリの失敗を「外部」と誤判定して見落とす経路がないか。判定できないものは表示する方針でよいか。
5. **CSPの全ページ適用**：ホーム、`/hello`、`/health`、404、LINEの受信口で、表示や動作が変わらないか。テンプレートにインラインのscript・style・イベント属性がないことはテストで確かめるが、実際のブラウザでの確認が要る。
6. **`/static/` の `no-cache`**：Flask の静的ファイルの応答で、この値がそのまま返るか。Cloudflare が書き換えないか（公開環境で確認）。
7. **`client.mjs` の再構成**：登録、パスキーの追加と確認、移行先の登録、ログイン、解除の処理の順番と、失敗時の扱いが元と同じか（PRFの確認 → 鍵の処理 → サーバーへの送信）。解除は「全部そろってから一度に鍵を置く」形に変えたため、受信用鍵一覧の取得に失敗すると、解除全体が失敗になる（以前は保管用鍵だけ置かれた状態になっていた）。
8. **鍵のバイト列の上書きをしていないこと**：進行中の処理が同じバイト列を参照していると、0の鍵を包んだ封筒を保存する危険があるため、PR1 では参照を手放すだけにした。上書きは PR2 で複製の扱いと合わせて入れる。
9. **使い勝手の変化**：回答の画面とわたしノートを開くたびに、解除ボタンを1回押す必要がある（以前は自動で確認が出た）。パスキーの確認の回数は変わらない。画面を移るたびの確認がなくなるのは PR2。

## 4. 追加・変更したテスト

| テスト | 確かめること |
| --- | --- |
| `test_two_tabs_can_unlock_at_the_same_time` | 同じブラウザの2つのタブで同時に解除しても、両方成功する |
| `test_two_tabs_can_log_in_at_the_same_time` | ログインも同じ |
| `test_signed_challenge_is_used_once_and_expires` | 再送と期限切れを断る |
| `test_challenge_of_another_purpose_is_rejected` | 解除用のチャレンジへの応答でログインできない |
| `test_unlock_challenge_is_bound_to_the_login_session` | 別のログインセッションからの応答では消費しない。セッションIDを応答に載せない |
| `test_malformed_response_consumes_no_challenge` | 形の正しくない応答・存在しないチャレンジへの応答は、進行中の手続きを巻き込まない |
| `test_add_passkey_challenge_is_bound_to_the_login_session` | パスキーの追加も同じ |
| `test_diagnostic_event_*` | 決まった値だけを記録。自由文・URL・PRFの出力などの項目や、一覧にない値は400で記録しない。CSRFなしで受け付け、回数を制限する |
| `test_csp_is_applied_to_every_page`、`test_templates_have_no_inline_script_or_style`、`test_static_files_are_revalidated_and_pages_keep_their_rules` | CSPとキャッシュ |
| `tests/diagnostics.mjs` | 画面の種類・端末の系統の判定、送る本文に文言やURLが入らないこと、1ページの上限、送信の失敗で例外が出ないこと、Node上の試験では送らないこと |
| `tests/client_ceremony.mjs` | WebAuthn の同時実行を断る、`unlock()` の共有、解除中のログアウト、ログアウトの通信失敗、取り消し後のやり直し、PRFなし・別の鍵、診断記録に鍵やPRFの出力が入らないこと |
| `tests/unlock_on_demand.mjs` | 回答の画面とわたしノートが、開いた直後に解除を始めないこと。押したら解除する。取り消しで自動のやり直しをしない |
| `tests/site_alert.mjs`（追加） | 出どころの判定と、表示・診断記録 |
| `tests/e2e/integration.js`（変更） | 解除ボタンを押してから進む |

## 5. 実行結果（2026-12-11）

環境: Linux、Python 3.14.6（`uv` で用意した仮想環境。Pipenv ではなく、`Pipfile` と同じバージョンの依存を個別に入れた）、Node.js 22、Chromium（Playwright、仮想認証器・PRF付き）。

| 試験 | 変更前（`main` の `2819647`） | 変更後 |
| --- | --- | --- |
| `python -m pytest` | 261件成功 | 290件成功（追加29件） |
| `tests/e2e/integration.js` | （今回は未実行。過去の記録は26件成功） | 26/26件成功 |
| `tests/e2e/family_edge.js` | （今回は未実行。過去の記録は34件成功） | 34/34件成功 |

E2E の1回目は 25/26件でした。失敗したのは「わたしノートの自由記述の『書き直す』から、回答の画面の自由記述の欄を開く」です。原因は PR1 の変更で、ページの先頭にある解除ボタンを押すと画面が先頭へ戻り、目的の質問が見えなくなっていました（以前は開くと自動で解除していたので起きなかった）。解除して読み込んだあと、その質問の位置へもう一度移るように直し（`answers-page.mjs`）、`tests/unlock_on_demand.mjs` に試験を足しました。直したあとは上の表のとおりすべて成功です。

開発サーバーの実際の応答で、ホームに CSP が付くことと、`/static/` の JS が `Cache-Control: no-cache` で返ることも確かめました。

## 6. まだ確かめていないこと・残る問題

- 実機（iOS版Brave、Safari）での動作は未確認です。原因の仮説は、診断記録で確かめるまで仮説のままです。
- 画面を移るたびにパスキーの確認が要る問題は、PR1 では解決しません（PR2）。
- 公開環境の起動方法（サービス名、配置先、Cloudflare の設定）がリポジトリにないため、更新手順の該当箇所は空欄です。
