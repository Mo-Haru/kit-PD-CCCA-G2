# パスキー、家族共有、QR閲覧、端末移行

この文書は、今牧（回答入力）、坂（QRの画像）、小橋（LINE）、沖（ノートと履歴）が、森下担当のAPIとブラウザ暗号を呼ぶときの契約です。サーバーは回答の平文、パスキーの秘密鍵、PRFの出力、HPKEの秘密鍵、完全なQR URLを受け取りません。

画面は次のとおりです。

| 画面 | 役割 |
| --- | --- |
| `/auth` | ヘッダーなしのログイン・新規登録。新規登録には画面上の注意事項への同意が必要 |
| `/account` | ヘッダー付きのアカウント管理。鍵の解除、パスキーの追加・無効化、ログアウト |
| `/answers/demo` | ダミー質問6問による暗号化保存・再読み込み・共有テスト |
| `/sharing` | 発行済みの共有（リンクとQRコード）の一覧と「共有を開始」ボタン。共有内容のモーダルで内容の表示と停止を行う |
| `/sharing/new` | 共有リンクとQRコードを作る画面。ロック解除 → 共有内容の選択 → リンクの種類と期限 → 再確認 → 共有確定の順に進む。QR画像は端末の中だけで描く |
| `/family` | 家族一覧と「共有を開始」ボタン、自分が共有したもの・共有されたものの一覧、リンク・QR招待、確認コードでの承認、確認コードの再発行、登録解除。送信・受信内容はモーダルで表示 |
| `/family/share` | 家族への共有を作る画面。ロック解除 → 共有内容の選択 → 家族と期限 → 再確認 → 共有確定の順に進む。`?update=<共有ID>` では、その共有の内容を同じ手順（家族と期限は省く）で更新する |
| `/family/invite` | ログイン中の名前を確認して招待を承諾する専用画面。承諾後に確認リンク・QR・確認コードを表示 |
| `/family/confirm` | 申請者から受け取った確認リンクを、招待した人が開いて本人確認のうえ承認する画面 |
| `/view/<共有ID>` | QRを読み取った人の閲覧。画像は出さない |
| `/transfer` | 端末移行 |

回答の画面は `/answers`（人生会議の質問）、進み具合は `/note` です（2026-11-06 に統合）。どちらも同じ暗号化保存APIを使います。保存・共有テストは `/answers/demo` から利用できます。画面のURLへPOSTすると405で、回答の保存や共有の作成には既存の暗号化APIを使います。

共通ヘッダーのログインリンクは `/auth?next=<元ページのパスとクエリ>` を使います。ログイン・新規登録後はそのページへ戻り、`next` が未指定または不正ならホームへ戻ります。外部URLと `/auth` 自身への戻り先は受け付けません。招待トークンなどの元ページのfragmentは、ログインURLのfragmentでブラウザ内だけに引き継ぎ、`next` やサーバーへのリクエストへ混ぜません。ログインページでこのfragmentを取り出した後はアドレスバーから消します。ログイン直後は鍵は未解除です。移動先で「解除」を押してください。一度解除すると、ほかの画面へ移っても、無操作15分・解除から4時間までは解除が続きます（「鍵の解除状態（方式B′）」）。

登録前の同意はフロント側だけで判定し、サーバーの同意記録やAPI契約は追加していません。暗号化対象は回答として記録する個人情報・回答本文です。公開用の表示名は暗号化されず、ログイン・共有管理の情報もサーバーで管理します。「すべての個人情報が暗号化される」「元の端末以外では復号できない」とは表示しません。同期パスキーを使える別端末や共有先でも、それぞれの権限・鍵で閲覧できる場合があります。すべての利用可能なパスキーを失ったとき、運営が本人の記録を復元する機能はありません。

## 他の担当が使うJavaScript

`app/static/js/watashi/client.mjs` を同一オリジンの module として読みます。暗号の実体は `crypto.mjs`、HPKEは `app/static/vendor/hpke-js-1.8.0.esm.mjs`（中身は hpke-js 1.8.0）です。CDNへは接続しません。

主な関数:

- `registerAccount(displayName)` / `login()` / `unlock()` / `logout()` / `addPasskey()`
- `restoreUnlock()` は、保存した解除状態から鍵を戻す。パスキーの確認は出さない。戻せたら `true`。ページを開いたときに呼んでよい
- `lockVault(reason)` は、このページの鍵と表示を捨て、保存した解除状態とサーバーの鍵片を消す
- `postWithStepUp(path, body)` は、重要な操作の送信。サーバーが本人確認を求めたら（403 `step_up_required`）、その操作のための本人確認をして送り直す
- `loadAnswerDocument()` は `{ revision, document }` を返す。文書が無いときは `{ revision: 0, document: null }`
- `saveAnswerDocument(items, expectedRevision)` は、編集を始めた `revision` を第2引数に取る。省略すると保存しない
- `createFamilyShare({ connectionId, recipientUserId, recipientKeyId, selection, expiresAt })`
- `updateFamilyShare({ shareId, expectedVersion, recipientUserId, recipientKeyId, selection })`
- `openReceivedShare(share)` / `openOwnerCopy(share)`
- `openOwnedQrShare(share)` は、発行者用の暗号化された控えで、リンクに含めた回答を復号する。現在の回答で代用しない
- `createQrShare({ mode, expiresAt, selection, payload = null })` は `{ share, url, privateKey, startToken }` を返す。`payload` を渡すと確認済みの内容をそのまま暗号化する。`url` の秘密は fragment だけに入る
- `updateQrShare({ shareId, expectedVersion, publicKey, selection })`
- `confirmMigrationAccess(migrationId)` は、新しいパスキーで解錠してから既存データと受信共有を復号し、成功したときだけ確認APIを呼ぶ
- `getUnlockState()` はログインと、このページのメモリ上で鍵が解けているかを分ける
- `detectPrf()` が `supported: false` のとき、登録を始めない

`items` の形は `{ 質問ID: { state, value } }` です。保存文書の `state` は `answered`、`undecided`、`declined` です。オブジェクトに無いIDは未回答で、`undecided`（未定）や `declined`（回答しない）とは別です。

共有範囲 `selection` は次のどちらかです。

- `{ scope: "all" }`。質問IDは付けません
- `{ scope: "chapters", ids: [章ID, ...] }` または `{ scope: "questions", ids: [質問ID, ...] }`

未指定、空配列、存在しないIDはエラーです。全体共有へは読み替えません。選択した質問だけを暗号文に入れます。保存文書に無い選択済みの質問は、共有平文では `{ state: "unanswered" }` です。選択していない質問は入れません。配列の値はそのまま残します。

鍵（保管用鍵と受信用秘密鍵）は、ページのメモリと、二重に暗号化した形の IndexedDB にだけあります（2026-12、方式B′）。生の鍵を `localStorage`、`sessionStorage`、Cookie、URL、サーバーへは置きません。ページを開いたら `restoreUnlock()` で戻し、戻せなければ利用者が「解除」を押したときに `unlock()` を呼びます（`unlock()` も、戻せるときはパスキーの確認を出しません）。暗号の操作（`loadAnswerDocument()` など）は、始める前に解除の期限をサーバーに確かめ、切れていれば403 `reauth_required` で断ってロックします。

`unlock()` は、**利用者がボタンを押したときに呼びます**。ページを開いた直後に自動で呼ばないでください（2026-12 から、回答の画面とわたしノートも押したときだけ解除します）。iOS などのブラウザは、利用者の操作から始まっていないパスキーの確認を断ることがあり、その場合は `NotAllowedError` になります。

パスキーの操作（`navigator.credentials`）は、`client.mjs` の中でページごとに同時に1つだけです。操作中に別の操作（ログイン、パスキーの追加など）を始めると、`code: "webauthn_busy"` のエラーですぐに断ります。`unlock()` を同時に複数回呼んだときは、進行中の1回の結果を共有し、確認は1回だけ出ます。`unlock()` の途中で `logout()` したときは、遅れて終わった解除の結果を鍵として置かず、`code: "unlock_superseded"` で断ります。`logout()` は、サーバーのセッションを失効させる通信の前に、このページの鍵を捨てます（通信に失敗しても鍵は残りません）。

### 鍵の失効について（限界）

サーバー側でセッションや鍵の封筒を失効させても、**すでにブラウザに取り出されて復号に使われている鍵を、サーバーから強制的に消すことはできません**。サーバーができるのは、その後の要求（暗号文の取得、保存、共有の操作）を断ることだけです。鍵を捨てるのは、ブラウザ側の処理（ページを閉じる・移る、`logout()`、ロック）です。表示済みの平文も同じで、相手や本人の端末に一度表示・保存された内容は、サーバーからは消せません。サーバー側の失効と、端末上の鍵の破棄は、別々の処理として扱います。

変更するAPIは、Cookieの `wn_csrf` を `X-CSRF-Token` に載せてください。Cookieは `/auth` や `/api/` を開いた応答で付きます。`HttpOnly` ではありません。セッションCookie `wn_session` は `HttpOnly` です。登録とログインの options、QRの start、移行の bind だけCSRFを免除しています。

## 暗号契約 v1

方式は AES-256-GCM（nonce 12バイト、暗号文の末尾に16バイトのタグ）と HKDF-SHA256 です。HPKEは `DHKEM(X25519, HKDF-SHA256)` / `HKDF-SHA256` / `AES-128-GCM` です。AADとinfoはUTF-8で、区切りは `|` です。

| 用途 | info | AAD |
| --- | --- | --- |
| 回答 | `acp/document/v1\|{data_key_id}` | `acp/document/v1\|{user_id}\|{data_key_id}\|{revision}\|{schema}` |
| パスキーで包む保管用鍵 | `acp/passkey-wrap/v1` | `acp/passkey-wrap/v1\|{user_handle}\|{credential_id}\|{data_key_id}` |
| 鍵束 | `acp/key-bundle/v1\|{data_key_id}` | `acp/key-bundle/v1\|{data_key_id}\|{revision}` |
| 共有の所有者用控え | `acp/share-owner-copy/v1\|{share_id}\|{version}` | 同じ文字列 |
| QRの発行者用控え | `acp/qr-owner-secret/v1\|{data_key_id}\|{share_id}` | 同じ文字列 |
| 解除状態の保存（内側、端末鍵 D） | （HKDFなし。D は取り出し不可の AES-256-GCM 鍵） | `acp/key-session/v1\|device\|{user_id}\|{key_session_id}\|{data_key_id}` |
| 解除状態の保存（外側、鍵片 S） | （HKDFなし。S の32バイトを AES-256-GCM 鍵として使う） | `acp/key-session/v1\|server\|{user_id}\|{key_session_id}\|{data_key_id}` |
| HPKE | AADと同じバイト列を info にも使う | `hpke-v1\|{purpose}\|{context_id}\|{owner_id}\|{recipient_id}\|{key_id}\|{version}` |

HKDFのsaltは、パスキーの包みでは封筒の `kdf_salt`、それ以外のAESでは32バイトのゼロです。PRFの評価入力はパスキーごとにサーバーが作った32バイトで、出力そのものは送りません。`clientExtensionResults` を含む認証応答は拒否します。

家族共有の `purpose` は `family`、QRは `qr`、移行は `migration` です。QRの `recipient_id` は `qr`、`key_id` は公開鍵のbase64urlです。移行の `recipient_id` は `target`、`key_id` は移行先公開鍵のbase64urlです。

バイト列のJSON表現は、パディング無しのbase64urlです。日時はUTCの `Z` 付きです。

## 認証

すべてのAPIの所有者はセッションから決めます。リクエストの `owner_user_id` は受け付けません。

1. `POST /api/v1/auth/register/options` に `{ "display_name" }`。応答の `public_key` を `navigator.credentials.create` に渡します。`challenge` と `user.id` はbase64urlなので、ブラウザへ渡す前にバイトへ戻します。
2. PRFの `results.first` が無い場合は verify を呼びません。
3. `POST /api/v1/auth/register/verify` に `credential`、`envelope`、`encryption_public_key`、`key_bundle`。封筒は `prf_input`、`kdf_salt`、`wrapped_key`（48バイト）、`nonce`、`kdf_version: 1`、`crypto_version: 1` です。
4. ログインは `POST /api/v1/auth/login/options` と `login/verify` です。ログインだけでは保管用鍵は解けません。
5. `POST /api/v1/auth/unlock/options` と `unlock/verify` で、同じパスキーのPRFから解きます。`unlock/verify` と `register/verify` の応答の `key_session` に、鍵の解除状態の鍵片（`secret`）と期限が入ります（「鍵の解除状態（方式B′）」）。共有の作成・更新・停止・期限の短縮と、回答の保存は、解除状態が有効な（無操作15分以内・解除から4時間以内の）ログインセッションだけができます。切れていれば403 `reauth_required` です。
6. `POST /api/v1/auth/passkeys/options`（**操作専用の再認証が必要**）と `passkeys/verify` でパスキーを追加します。その後、同じパスキーで `POST /api/v1/auth/passkeys/<id>/proof/options` と `proof/verify` を行い、今の保管用鍵を再び開けることを確認します。`proof/verify` が成功するまで `proven_at` は空です。そのパスキーでの通常ログインは403 `passkey_unproven` で、セッションは発行しません。有効なパスキーの件数にも入れないので、確認待ちが残っていても、確認済みが1件なら無効化は409 `last_passkey` です。確認に失敗した追加は無効化します。古いパスキーは残ります。初回登録と移行先の登録は、その手続きの中で保管用鍵を包むので確認済みです。
7. `POST /api/v1/auth/passkeys/<id>/disable` です。確認済みのパスキーの無効化には、**操作専用の再認証**が必要です（確認待ちのパスキー＝追加の取り消しは不要）。確認済みの最後の1件は `{ "confirm_last": true }` が無いと409 `last_passkey` です。確認待ちのパスキーは、この件数に入りません。無効化しても、同期パスキーのコピーや相手が保存した共有は消えません。
8. `GET /api/v1/auth/session` は未ログインでも200で `{ "authenticated": false }` です。

署名カウンターが0の同期パスキーは、0のままもう一度成功します。0だからといって拒否しません。カウンターが増える認証器では、増えていない応答を拒否します。

**チャレンジの照合（2026-12）**: verify では、パスキー応答の `clientDataJSON` に入っているチャレンジ（ブラウザが署名した32バイト）で、消費するチャレンジの行を特定します。そのうえで、用途、手続きCookie（`wn_flow`）、利用者、期限、未使用を、条件付き `UPDATE` 1回で確かめて消費します。以前は「同じ手続きCookie・用途の最新の行」を消費していたため、2つのタブで同時に解除を始めると、あるタブの応答が別のタブのチャレンジを消費して両方とも失敗していました。ログイン後の手続き（解除、パスキーの追加と確認）のチャレンジは、始めたときのログインセッションにも結び付け、別のセッションからの応答では消費しません（ログアウトして入り直した後の古い応答など）。応答の形が正しくないとき、存在しないチャレンジへの応答のときは、どの行も消費せず400 `challenge_invalid` です。使用済み・期限切れも400 `challenge_invalid` です。APIの形（送る項目）は変わりません。

受信用の公開鍵はパスキーの認証用公開鍵とは別です。`GET /api/v1/encryption-keys/<user_id>` は、本人にはすべての鍵、接続中の相手には有効な鍵だけを返します。それ以外は404です。置き換えるときは `POST /api/v1/encryption-keys` に `public_key`、`replaces`、`acknowledge_key_change: true` が必要です。確認が無い置換は保存しません。その鍵宛ての `active` な共有は `key_pending` になります。停止済みの共有は `key_pending` にも `active` にも戻りません。

`key_pending` のあいだ、受信者の一覧と個別取得は暗号文も所有者用コピーも返しません。一覧では状態だけを返すことがあります。期限切れ、停止、切断は404のままです。鍵を更新しても、すでに発行されたログインセッションは残りますが、そのセッションから旧暗号文は取得できません。所有者が現在の受信用鍵で `POST /api/v1/family/shares/<id>/update` し、新しい暗号文の保存が成功したときだけ `active` に戻ります。状態だけを戻す操作はありません。すでに受け取った暗号文をサーバーから消すことはできません。

## 鍵の解除状態（方式B′、2026-12）

一度パスキーで解除したら、画面を移っても、ページを開き直しても、パスキーの確認を求めないための仕組みです。暗号の契約 v1（回答・封筒・鍵束・共有の形式、PRFの入力）は変えていません。既存の暗号文は、そのまま開けます。

### 構成

1. パスキーで解除（または登録）に成功すると、サーバーは32バイトの鍵片 **S** を作り、`key_sessions` 表に保存して応答で返します。S はログインセッションに結び付きます。1つのログインセッションで有効な S は1つだけで、解除し直すと前の S は消えます。
2. ブラウザは、取り出し不可（`extractable: false`）の AES-256-GCM 鍵 **D** を作ります。
3. 保管用鍵・データ鍵ID・利用者ID・受信用鍵の束（JSON）を、まず D で、その結果をさらに S で AES-256-GCM 暗号化し（上の表のAAD、nonce は各12バイトの乱数）、D と一緒に IndexedDB（`watashi-vault`）の1件に置きます。S、生の鍵、PRFの出力は保存しません。S は使い終わったら0で上書きします。
4. ページを開くと、`POST /api/v1/auth/key-session/open` で S を受け取り、外側と内側を開いて鍵をメモリへ戻します。
5. 新しい暗号方式は使っていません。標準の AES-GCM を2回重ねただけで、片方の鍵だけでは開けないことは、それぞれの層の AES-GCM の安全性だけで説明できます。

### 期限と失効

| 項目 | 値・動作 |
| --- | --- |
| 無操作の上限 | 最後の利用者の操作から15分（`KEY_SESSION_IDLE_SECONDS`）。S の取得・状態の確認・自動の通信では延びない |
| 利用者の操作 | `isTrusted` な pointerdown・keydown・touchstart・input があったときだけ、60秒に1回まで `POST /api/v1/auth/key-session/activity` を送る。サーバーは自分の時計で記録し、30秒より短い間隔の書き込みは省く。切れた状態は生き返らない |
| 絶対の上限 | 解除から4時間（`KEY_SESSION_ABSOLUTE_SECONDS`。ログインセッションの期限が先ならその時刻）。操作では延びない |
| S を消す（サーバー） | ロック（`/key-session/lock`、指定した解除状態だけ）、ログアウト、ログイン・登録のし直し（アカウントの切り替え）、パスキーの無効化、受信用鍵の更新、移行の完了、解除のし直し、管理コマンド `flask revoke-login-sessions --yes`。行は残し、`secret` を NULL にする。SQLite は `PRAGMA secure_delete=ON` |
| 期限切れの S の拒否と消去 | **別の処理**。期限を過ぎた S は、その時点から API では返さない（時刻で判断する）。DB の値を NULL にする消去は、(1) 鍵片を扱う API のついで（1つのプロセスで1分に1回まで）、(2) 管理コマンド `flask purge-key-sessions`（公開環境では5分ごとに実行する）、(3) その行を読んだとき、に行う。消去までの間（最大5分程度）、期限切れの S が DB に残る |
| バックアップ等 | DB のバックアップ、ディスクのスナップショット、SQLite のジャーナル（更新中の一時ファイル）やファイルシステムの空き領域には、その時点で有効だった S が残りうる。S だけでは何も復号できない（端末の IndexedDB の暗号文と端末鍵が要る）。**バックアップから DB を戻したときは、戻した S が有効にならないよう、すぐに `flask revoke-login-sessions --yes` を実行する** |
| 鍵を捨てる（ブラウザ） | ロック・期限切れ・ログアウトで、メモリの鍵を0で上書きして捨て、IndexedDB の記録を消し、表示していた平文を消してページを読み込み直す。ロックの1分前に知らせる |
| 期限の確認 | 復号・暗号化の直前（直前の確認から5秒以内なら省く）、画面がバックグラウンドから戻ったとき、戻る操作でページが復元されたとき、期限の時刻のタイマー |
| 確認に失敗したとき | 通信の失敗、サーバーの障害、壊れた応答では、解除が有効と見なさない。このページの鍵と表示を捨てる（理由 `unverified`）。保存した解除状態とサーバーの S は残すので、確かめられるようになれば、パスキーの確認なしで戻せる。ログインが切れていれば（401）ログアウトとして扱う |
| 競合 | 保存先への読み書きは、呼んだ順に1つずつ行う（保存の途中のロック・ログアウトで、消したはずの記録が残らない）。保存の途中でロックされたら、書いた記録を消す。同じページでの復元は1回にまとめる。復元・解除の途中のロック・ログアウトでは、遅れて届いた結果で鍵を置かない |
| タブの間の保存の競合 | IndexedDB の記録の置き換えは、読んで比べてから書くまでを1つのトランザクションで行い、**後に発行された別の解除状態の記録は上書きしない**（発行時刻 `issued_at`、ミリ秒）。記録の消去は、指定した解除状態の記録だけ（ログアウトとアカウントの切り替えでは全部）。古いタブの遅れた保存・消去が、新しい解除状態の記録を上書き・削除しない |
| IndexedDB が失敗・停止したとき | ロックでは、鍵を捨て、表示していた平文を消してから、IndexedDB の消去を待つ（待つのは1.5秒まで）。1つの読み書きは3秒で打ち切り、後の処理を止めない。復元は5秒で諦めてパスキーでの解除へ進む。IndexedDB が止まっても、平文の消去と、パスキーでの解除は妨げられない |
| ロック済みの印 | ロックした解除状態のIDを、localStorage（`watashi-vault-locked`。IDと時刻だけで、秘密は入れない。4時間で捨てる）に同期的に残す。この印のある解除状態は、IndexedDB に記録が残っていても、サーバーが有効と答えても、このブラウザでは戻さない。ほかのタブも、期限の確認・画面の復帰のときに印を見て鍵を捨てる |
| ロックの要求が届かないとき | ロックの要求は keepalive で送るが、届く保証はない。届かなくても、(1) 端末上の鍵と表示はすでに捨てている、(2) ロック済みの印で、このブラウザでは戻さない、(3) 次に開いたページで要求を送り直す（届いたことを確かめるまで）、(4) サーバーの鍵片は、無操作15分・4時間で必ず切れる。ほかのブラウザやプロファイルには、もともと IndexedDB の暗号文と端末鍵がないので、鍵片だけでは何も開けない |
| 通信の復旧後の復元 | 戻せるのは、サーバーがその解除状態を有効と答えた（鍵片を返した）ときだけ。確認の失敗でロックしたあとも、サーバーで無効になっていれば戻せない |
| 複数のタブ | ロック・ログアウトを `BroadcastChannel`（使えなければ storage イベント）で知らせる。ロックの知らせには解除状態のIDを付け、同じIDのタブだけが鍵を捨てる（IDのない知らせや別のIDでは捨てない）。知らせが届かなくても、次の期限の確認・保存・共有の操作でサーバーが断り（403 `reauth_required`）、そのタブも鍵を捨てる |
| 遅れて届いた処理 | 鍵を使う処理は、始めたときの「鍵の世代」を控え、終わったときに変わっていれば（途中でロック・ログアウトした）結果を使わない |
| 使えない環境 | IndexedDB や CryptoKey を保存できないブラウザでは、保存せず、ページのメモリだけで鍵を持つ（画面を移ると、もう一度解除が要る）。生の鍵を別の場所へ置く代わりの処理はしない。**このときも、無操作15分・4時間のロック、タブ間の知らせ、画面の復帰時の確認、確認の失敗時の破棄は働く**（ライフサイクルの管理と IndexedDB の利用可否は別に判断する） |

### API

| API | 内容 |
| --- | --- |
| `POST /api/v1/auth/key-session/open` `{ key_session_id }` | 有効なら `{ key_session: { id, user_id, data_key_id, idle_expires_at, absolute_expires_at, secret } }`。無効なら404 `key_session_unavailable`。同じログインセッションでだけ取得できる |
| `POST /api/v1/auth/key-session/status` `{ key_session_id }` | `{ active, key_session }`（secret なし）。延ばさない |
| `POST /api/v1/auth/key-session/activity` `{ key_session_id }` | 利用者の操作の記録。`{ active, key_session }` |
| `POST /api/v1/auth/key-session/lock` `{ key_session_id }` | このログインセッションの、指定した解除状態の S だけを消す。古いタブから遅れて届いたロックで、別のタブの新しい解除状態を消さないため。無い・消えている・別のセッションのものなら何もしない（応答は同じ）。ブラウザは keepalive で送る |
| `GET /api/v1/auth/session` | `unlocked`（有効な S があるか）を追加 |

### 脅威モデル

| 想定 | 方式B′での結果 |
| --- | --- |
| サーバーのDBの漏えい | S は取れるが、W と D は端末にしかないので復号できない |
| サーバーの完全な乗っ取り（悪意のあるJSを配る） | 防げない（Webアプリの E2EE に共通の限界。以前と同じ） |
| ログインセッションの Cookie だけを盗まれた | 復号できない。解除状態が有効な間（最大4時間）は、共有の作成・更新・停止・期限の短縮ができる。**活動の知らせを偽装して、無操作の期限を延ばし続けられる**（絶対の4時間は延ばせない）。期限の延長、家族の最終承認、パスキー・鍵の変更、移行は、操作専用の再認証が要るのでできない |
| Cookie と IndexedDB を含むブラウザーのプロファイルを丸ごと複製された | 解除状態が有効な間に複製されれば復号できる。失効後（S を消した後）は復号できない |
| 同じオリジンでの XSS | 解除状態が有効な間は、どのページからでも鍵に届く。CSP（`script-src 'self'`）を全ページに付けている |
| 席を外したすきの操作 | 15分の無操作で消える。それまでは、ほかのページや新しいタブでも使える |
| 端末のマルウェア | 防げない（想定外） |

### 以前（ページごとのメモリだけ）から弱くなる部分

1. 二重に暗号化した鍵と端末鍵 D が、解除状態の間ディスク（IndexedDB）に残る。取り出し不可は JavaScript からの取り出しを防ぐだけで、ディスクの解析は防げない。S があるうちにプロファイルごと盗まれると復号できる。
2. 解除状態の間は、どのページの XSS からも鍵に届く。
3. Cookie を盗まれたときに、共有の操作ができる時間が「解除から15分」から「最大4時間（操作が続く限り）」に延びる。偽の内容の共有を作ることは、以前（15分以内）もできた。
4. メモリの鍵の0での上書きは、できる範囲まで（JavaScriptでは、GCが作った複製まで消せる保証はない）。

### 今後の改善候補：入力途中の回答の暗号化した下書き（未実装）

今は、ロック（ログアウト、無操作15分、4時間、サーバーの拒否、確認の失敗）で、入力途中で保存していない回答も消えます（ロックの1分前に知らせる。保存済みの回答は残る）。PR #19 の「ログインが切れても入力を残し、本人確認し直して保存する」機能とは、この点で仕様が異なり、2026-12 の判断でロックの仕様を優先しました（`docs/worklog/2026-12-11-pr19-integration.md`）。

両立する案として、ロックの直前に、入力途中の回答を保管用鍵から導いた鍵（例：HKDF の info `acp/answer-draft/v1|{data_key_id}`）で AES-GCM 暗号化し、そのタブの sessionStorage に**暗号文だけ**を残し、同じ利用者が解除し直したら戻す方法があります（別の利用者や鍵の更新では開けないので捨てる。平文は残さない）。暗号の契約に用途を1つ足すことになるので、別に設計とレビューを行ってから入れます。

### サーバー側の失効の限界

サーバーが S を消しても、すでにブラウザのメモリに取り出された鍵や、表示された平文を、サーバーから消すことはできません。サーバーができるのは、その後の取得・保存・共有の操作を断ることだけです。ブラウザ側の破棄（`lockVault`）は別の処理で、サーバーの失効が届かないタブも、次の確認かサーバーの拒否で鍵を捨てます。

## 操作専用の再認証（step-up、2026-12）

重要な操作の直前に、その操作だけのためにパスキーで本人確認します。「何分以内に認証したか」では判断しません。

1. `POST /api/v1/auth/step-up/options` `{ operation, target, params }`。`params` は、そのあと送る操作の本文（`step_up` を除く）と同じもの。サーバーは、操作の種類・対象・`params` のSHA-256・ログインセッション・パスキーをチャレンジに結び付ける（応答には載せない）。PRFは使わない。
2. ブラウザは、利用者の操作から `navigator.credentials.get` を呼び、応答を操作の本文の `step_up: { credential }` に入れて送る。
3. 操作のAPIは、応答が署名したチャレンジで行を特定し、操作・対象・本文のハッシュ・セッション・期限・未使用・署名を確かめて、1回だけ消費してから操作する。合わなければ403 `step_up_mismatch`、使用済み・別のセッションは400 `challenge_invalid`、無ければ403 `step_up_required`（`operation` と `target` を返す）。
4. 鍵の解除用のチャレンジは再認証に使えず、再認証用のチャレンジで鍵は解除できない。

| 操作 | operation | target |
| --- | --- | --- |
| パスキーの追加（開始） | `add_passkey` | `""` |
| 確認済みのパスキーの無効化 | `disable_passkey` | パスキーID |
| 受信用鍵の更新 | `rotate_receive_key` | `""` |
| 端末移行の開始 | `transfer_start` | `""` |
| 端末移行の完了 | `transfer_finalize` | 移行ID |
| 家族の最終承認（確認コード） | `confirm_family` | 招待ID |
| 家族の最終承認（確認リンク） | `confirm_family` | `"link"` |
| 共有の期限の延長（期限をなくす、期限切れから延ばすを含む） | `extend_share` | 共有ID |

再認証が要らない操作：画面の移動、回答の閲覧・保存、家族共有・QR共有の作成・更新・停止・期限の短縮、招待リンクの作成（ログインだけ）。共有範囲の拡大は、新しい内容の暗号化に保管用鍵が要り、Cookie を盗んだだけでは行えないため、追加の再認証は求めません（確認画面は従来どおり）。

## 回答の保存（今牧）

`GET /api/v1/answers/contract` と `GET /api/v1/answers/questions` を読めます。質問文は作りません。`is_active` の質問だけがIDつきで返ります。

`GET /api/v1/answers/current` は自分の最新版だけです。無ければ `{ "revision": 0, "document": null }` です。

`PUT /api/v1/answers/current` の本体は `expected_revision`、`data_key_id`、`nonce`、`ciphertext`、`crypto_version`、`schema_version` だけです。`expected_revision` が現在の版と違うとき、または同時INSERTで版が衝突したときは409 `revision_conflict` です。最新版は上書きしません。`expected_revision` が無いときは400 `invalid_revision` です。平文の項目名を足すと400になり、その値は応答と監査ログへ書きません。

保存は1アカウント1時間60回まで（`RATE_LIMITS["answer_save"]`、超えると429 `rate_limited`）です。競合で失敗した保存は数えません。残す版は最新の20版まで（`ANSWER_HISTORY_KEEP`、1版最大256KiBなので合計は最大約5MiB）で、それより古い版は保存と同じトランザクションで削除します。古い版を読むAPIはなく、画面と共有は最新版だけを使います。`SharedSnapshot` の元として参照されている版は削除しません。

今牧の画面は、読み込んだ `revision` を編集中に保持し、保存時へそのまま渡します。保存直前に最新版を取り直して古い内容へ付け替えないでください。409のときは入力を捨てず、再読込と比較を案内します。

```javascript
import { loadAnswerDocument, saveAnswerDocument, unlock } from "/static/js/watashi/client.mjs";

await unlock();
const opened = await loadAnswerDocument();
const editing = opened.revision;
const items = opened.document ? opened.document.items : {};
// ここで items を画面の状態として編集する。
try {
  await saveAnswerDocument(items, editing);
} catch (error) {
  if (error.status === 409) {
    // items は残す。最新版を読み直して比べる案内を出す。自動では保存しない。
  }
}
```

沖のノート・履歴画面は、この最新版と、家族共有の `GET /api/v1/family/shares/<id>/history`（所有者だけ）を使います。履歴は所有者用の暗号文です。受信者には返しません。`note/` の画面はこの契約の接続先であり、森下側では変更しません。

## 家族共有

招待は `POST /api/v1/family/invitations` の `{ "kind": "open" }` だけです。メール招待（`kind: "email"`）は、招待する人が相手のメールアドレスを知っている必要があり、サーバーにもアドレス由来の照合値が残るため、2026-10-29に停止しました。`kind: "email"` は400 `invalid_invitation`、`POST /api/v1/family/invitations/accept` は削除済みです。既存DBの照合値の列と移行手順 `20261021_contact_hash_hmac` は残しています（`CONTACT_HASH_KEY` は、この移行で旧形式の行を変換するときだけ使います）。保存済み照合値の削除は未実施です。

招待から家族登録までの流れは次のとおりです。表示名は申請者が自由に付けられるため、表示名だけでは登録しません。

1. 招待する人（A）が招待を作ります。応答の `token` は一度だけ返します。リンクは `/family/invite#token=<token>` です。トークンをクエリに付けないでください。ページを開いただけでは招待は消費しません。
2. 招待を受けた人（B）が `POST /api/v1/family/invitations/request` を送ります。応答の `confirmation` に、Bだけが受け取る確認情報 `{ token, code, confirm_path, expires_at }` が入ります。サーバーにはSHA-256だけを残します。招待一覧APIには出しません。
3. BはAに、確認リンク `/family/confirm#token=<confirmation.token>`（QRでも可）か、確認コード（`ABCD-EFGH` 形式、紛らわしい 0/O・1/I/L を除いた31種類の文字で8桁）を、対面や電話など本人と確かめられる方法で直接渡します。
4. Aは次のどちらかで承認します。どちらも、この招待（確認リンクでは、このリンク）のための**操作専用の再認証**が必要です。招待リンクの作成は、ログインだけでできます。
   - 確認コード: `POST /api/v1/family/invitations/<id>/confirm` に `{ "code": "ABCD-EFGH" }`。大文字小文字・ハイフン・空白は問いません。不一致は400 `confirmation_mismatch`（応答の `remaining` に残り回数）。5回続けて間違えると、その申請は `cancelled` になり409 `confirmation_locked` です。招待からやり直します。
   - 確認リンク: `/family/confirm` を開き、「パスキーで本人確認して家族に追加」を押すと `POST /api/v1/family/invitations/confirm-link` に `{ "token": ... }` を送ります。招待したアカウント以外では、招待の有無を区別せず404です。開いただけでは登録しません。
5. 承認すると接続を作り、確認情報は無効になります。応答は `{ connection_id, recipient_display_name }` です。

招待の状態の変化（申請、再発行、承認、誤入力の加算、取り消し、期限切れ）は、すべてDBの条件付き `UPDATE` 1回で行います。たとえば承認は「確認待ち・同じ申請者・期限内・提示されたコード（またはリンク）のハッシュが今の値と一致」を条件に `accepted` にし、1件更新できたときだけ同じトランザクションで接続を作ります。このため、承認と再発行・取り消しが同時に起きても、成功するのはどちらか一方です。誤入力は、確認待ちで5回未満のときだけ加算します。同時に送っても5回を超えて試せません。無効になった後の承認は409 `confirmation_locked` です。

Bが確認情報を閉じてしまった場合や、Aがコードを間違えた場合は、Bが `POST /api/v1/family/invitations/<id>/confirmation` で再発行できます（家族画面の「確認コードを再発行」）。前のリンクとコードは使えなくなり、失敗回数は0に戻ります。この変更より前に申請された `awaiting_sender` の招待には確認情報がないため、承認は409 `confirmation_required` になります。Bに再発行してもらってください。列は `init-db` の手順 `20261029_family_invite_confirmation` で追加します。

共有の作成は `POST /api/v1/family/shares` です。`confirmed` が `true` でないと保存しません。`id` はクライアントが作ったUUIDで、暗号のAADに入れます。`recipient_key_id` が相手の現在の有効な鍵と違うときは409 `key_changed` と `current_key_id` を返し、新しい版は作りません。

更新は `POST /api/v1/family/shares/<id>/update` に `expected_version` を付けます。回答を保存しても共有の版は変わりません。停止は `POST .../stop`、期限変更は `POST /api/v1/family/shares/<id>/expiry` に `{ "expires_at": "2026-10-16T00:00:00Z" }` または期限を消す `null` です。期限を延ばす（`null` にする、期限切れから延ばすを含む）ときは、この共有・この期限のための操作専用の再認証が必要です。短くするときは要りません。受信者の次の取得から反映されます。受信者はこのAPIを呼べません。接続解除は `POST /api/v1/family/connections/<id>/disconnect` です。送信者・受信者のどちらからでも解除でき、その接続の共有は受信者から見えなくなります。相手がすでに復号して保存した内容は消せません。再接続しても、停止した共有は戻りません。新しい共有を作ってください。

更新は「`active` または `key_pending`、`stopped_at` が空、`current_version` が `expected_version` と一致」を条件にしたDBの条件付き `UPDATE` 1回で行います。停止も「まだ停止していない」を条件にした更新です。このため、停止と更新が同時に起きても、停止が成立した共有が `active` に戻ることはありません。受信者へ暗号文を返す判定でも、`stopped_at` が空であることを確かめます。

受信者は `GET /api/v1/family/received` と `GET /api/v1/family/received/<id>` で、共有が `active` で、接続が有効、期限内、受信用鍵が現在の鍵であるときだけ暗号文を受け取ります。`key_pending` は状態だけで、暗号文はありません。期限切れ、停止、切断のあとは404です。再接続や鍵更新では、止めた共有を配信可能な状態へ戻しません。`/family` では、復号した質問名と回答値を表示します。`answered` は値、`undecided` は「未定」、`declined` は「回答しない」、`unanswered` は「未回答」です。描画は `textContent` で行い、回答中のHTMLはスクリプトとして実行しません。

作成と更新のどちらも、先に「共有する内容を確認」で出した項目、相手、接続、受信用鍵ID、期限と、確定時のそれらが一致しているときだけ暗号化します。相手や期限や鍵を変えた場合も、チェックを外し、表示を消して、もう一度確認するまで保存しません。更新は、確認した相手と接続がその共有と同じときだけ行います。送信する鍵IDは、共有に残っている旧IDではなく、確認した現在の受信用鍵IDです。相手の鍵が変わったあとは、その新しい鍵を確認し直してから更新します。確認済みの `payload` を `createFamilyShare` と `updateFamilyShare` に渡すと、そのバイト列をそのまま暗号文にします。渡したあとに回答を読み直して別の内容へ付け替えません。`payload` を省いた呼び出しは、その時点の `selection` だけを暗号化し、未指定を全体共有にはしません。

## QR（坂）

坂担当は画像と、表示用のURL組み立てだけを足します。秘密鍵と開始トークンはサーバーへ送らず、URLのfragmentに置きます。

1. 32バイトのHPKE鍵対と、32バイトの開始トークンを端末で作ります。
2. 共有IDは32バイトのbase64url（43文字）です。AADに入れるため、作成前に決めます。
3. `POST /api/v1/qr-shares` に `id`、`mode`（`emergency`、`timed`、`long`）、`public_key`、`start_token_hash`（SHA-256）、`version`（`hpke_enc` と `ciphertext`）、`timed` と `long` では `expires_at` を送ります。`timed` は最長31日、`long` は最長3年（1096日）で、どちらも期限内なら複数回開けます。期限のないリンクは作れません。`unlimited` は2026-10-29に廃止し、400です。既存の `unlimited` は `init-db` の手順 `20261029_long_qr` で、作成から1096日後に切れる `long` に置き換えます。停止操作は共通です。`private_key` や完全なURLは項目として拒否します。発行者向けの `owner_secret` は暗号文のみを保存し、所有者の一覧・詳細APIだけに返します。閲覧APIには返しません。
4. 表示するURLは `createShareUrl` の形です。`/view/<id>#k=<秘密鍵>&t=<開始トークン>`。
5. 坂の表示UIは、`createQrShare` が返した `url` だけを画像にします。`privateKey` と `startToken` はサーバーへ送らず、画像の元データにも残しません。`selection` を省くと全体共有にはならず、関数が失敗します。共有前に `plaintextForSelection` で対象だけを確認できます。
6. 閲覧ページはfragmentを `sessionStorage` に移し、アドレスバーからは消します。初回表示では開始しません。利用者が「内容を開く」を押したときだけ `POST /api/v1/qr-shares/<id>/start` に `start_token` と `attempt_id` を送ります。秘密鍵は送りません。
7. 成功すると `wn_qr` Cookieが付きます。これはアカウントのセッションではありません。`/api/v1/answers/current` には使えません。
8. 同じ共有の有効なセッションがある再読込は `GET /api/v1/qr-view/current` だけで復号します。通常の再表示では新しい start を呼びません。別の共有のセッションでは復号しません。閲覧画面は共有内容、`updated_at`（共有の更新日時）、有効状態（有効・停止・期限切れ・使用済み）、終了操作を分けて出します。使用済み、期限切れ、停止、閲覧期限切れ、復号失敗は別の文言です。復号に失敗したときは内容を出しません。
9. 緊急用は最初の成功したattemptだけがセッションを得ます。同じattemptの再送は、無操作期限と絶対期限の内側なら同じセッションです。別のattemptは409です。期限付き・長期は、QR自体の期限内なら複数のセッションを作れます。
10. 閲覧の絶対期限は30分で、再取得しても再試行しても延びません。5分操作が無いとアイドル期限で切れます。切れたセッションは同じattemptでは復活しません。緊急用は消費済みのままなので、その後の新しいattemptも拒否します。期限付き・長期は、QR自体が有効なら新しいattemptで別セッションを始められます。
11. 閲覧ページの「閲覧を終了」は、`POST /api/v1/qr-shares/<id>/cancel` に `start_token` と `attempt_id` を送ります（CSRF免除、ログイン・Cookie不要、ページを閉じても届くよう `keepalive`）。その試行のセッションがあれば失効させ、まだ無ければ失効済みの記録を先に置きます。開始の応答が届く前にタブを閉じても、遅れて届いた同じ試行の開始は401 `qr_session_expired` で断られ、緊急用QRも消費しません。開始トークンが違えば403 `qr_denied`で、取り消す対象の有無で応答は変えません。
11. 更新は `POST /api/v1/qr-shares/<id>/update` です。緊急用を消費したあとも、同じ鍵対で新しい版を復号できます。消費時刻は戻りません。更新時の `selection` が狭ければ、新しい暗号文からも非対象は消えます。
12. 停止は `POST /api/v1/qr-shares/<id>/stop`、期限付き・長期の期限変更は `POST /api/v1/qr-shares/<id>/expiry` です（それぞれ上限は同じ。延ばすときは操作専用の再認証が必要）。発行済みセッションの次の取得にも反映されます。相手が保存済みの内容は消えません。

## 端末移行

古いパスキーは、次が全部終わるまで無効化しません。

1. 今の端末が `POST /api/v1/transfer/start`。**操作専用の再認証**が必要です。状態の確認・承認・鍵束の送信は、解除状態が有効なログインセッションで行います。
2. 新しい端末が一時的なHPKE鍵を作り、`POST /api/v1/transfer/bind` に `migration_id` と `target_public_key` を送ります。応答の `transfer_token` を `X-Transfer-Token` に付けます。公開鍵を別のものへ取り替えると409です。
3. 両方の画面に同じ照合コードと指紋が出ます。一致しなければ承認しません。
4. 今の端末が `POST /api/v1/transfer/<id>/approve` に、手入力したコードと表示中の指紋を送ります。
5. 解除済みの保管用鍵を、移行先の公開鍵でHPKEして `POST /api/v1/transfer/<id>/bundle` します。
6. 新しい端末が bundle を復号し、`POST /api/v1/transfer/passkey/options` と `passkey/verify` でパスキーを登録します。登録とログインだけでは完了しません。
7. その新しいパスキーでログインし、同じページで再認証します。`confirmMigrationAccess` が保管用鍵で既存の回答と、有効な受信共有を復号します。回答や共有が無いアカウントは空として扱いますが、保管用鍵を開ける確認は省略しません。平文はサーバーへ送りません。成功したときだけ `POST /api/v1/transfer/<id>/decrypt-confirmed` を呼びます。
8. 新しいパスキーで解除し、復号確認済みのセッションが、この移行の完了のための**操作専用の再認証**を付けて `POST /api/v1/transfer/<id>/finalize` に `{ "confirmed": true }` を送ったときだけ、古いパスキーと、それで発行されたセッションを無効化します。サーバーは平文を読めないので、復号確認の申告内容を独立には検証しません。保証するのは、移行ID、アカウント、新旧のパスキー、新しいパスキーのセッション、再認証、旧端末の承認、期限、一回性です。
9. 鍵束が壊れている、解錠できない、受信共有を復号できない、確認を押していない、期限切れ、別アカウント、別のパスキーでは、古いパスキーは残ります。`POST /api/v1/transfer/<id>/cancel` では新しいパスキーだけを無効化し、古いパスキーは残します。全パスキーを失ったときの運営復旧はありません。
10. 移行の状態の変化（bind、承認、鍵束の送信、移行先パスキーの登録、完了、取消、期限切れ）は、すべて「今の状態」を条件にしたDBの条件付き `UPDATE` 1回で行います。取消と移行先パスキーの登録・完了が同時に起きても、成立するのはどちらか一方です。取消が成立した後に、移行先パスキーが登録されたり、移行が先へ進んだりすることはありません。取消の直前に登録が確定していた場合も、取消でそのパスキーを無効化します。

## エラーと制限

変更系の失敗は `{ "error", "message" }` です。メッセージに秘密や入力した平文は入れません。試行回数を超えると429 `rate_limited` で、アカウントやセッションは作りません。暗号文は256KiBまで、共有の版は30までです。要求本文は800,000バイトまで（`MAX_CONTENT_LENGTH`）で、超えると413 `too_large` です。`Content-Length` のない（chunked）本文も、上限を超えた時点で解析せずに断ります。本番では、WSGIサーバーとリバースプロキシにも同じ以下の本文上限（nginxなら `client_max_body_size 800k;`）と、本文の読み込みタイムアウトを設定してください。

### 大量作成への対策

回数は `config.py` の `RATE_LIMITS` と `SHARE_ACTIVE_LIMIT` で変えられます。

| 対象 | 上限 | 数え方 |
| --- | --- | --- |
| 新規登録（接続元ごと） | 1日5件（`register`） | パスキーの検証に成功した登録だけを数える。失敗した検証は数えない |
| 新規登録（サイト全体） | 1時間100件（`register_global`） | 全接続元の合計。超えると一時的に誰も登録できない（ログインや既存の利用は止めない） |
| 共有の作成 | 1アカウント1日60件（`share_create`） | QRと家族共有の作成。停止して作り直す繰り返しも数える |
| 有効な共有 | 1アカウント20件（`SHARE_ACTIVE_LIMIT`） | QRと家族共有の合計。停止・期限切れ・使用済みの緊急用QRは数えない。超えると409 `share_limit`。期限切れの共有を期限変更で有効に戻すときも、空きが必要（作成回数には数えない） |

同時に届いた要求でも上限を超えません。回数制限は、確認と加算をDBの条件付き `UPDATE`（`hit_count < 上限` のときだけ1増やす、窓が切れていれば作り直す）1回で行います。有効な共有の枠は、アカウントごとのロック行（`share_quota_locks`、手順 `20261029_share_quota_locks` で追加）を更新してから数え、共有の追加と同じトランザクションでコミットします。上限で断った作成や、後の検証で失敗した作成は、作成回数に数えません。

接続元は、IPv4ならアドレス、IPv6なら/64（1回線に配られる範囲）で数えます。IPv6のアドレスを付け替えても同じ接続元です。

リバースプロキシの後ろで動かすときは、環境変数 `TRUSTED_PROXY_COUNT` に手前のプロキシの段数（例：nginxだけなら1）を設定します。設定した段数だけ `X-Forwarded-For` をたどり、それより外側の値（利用者が偽装できる部分）は使いません。0（既定）では転送ヘッダーを信用しません。プロキシの後ろで0のままにすると、全員がプロキシのIPに見え、1人が上限に達すると全員が登録できなくなります。

監査ログには操作名、対象のID、成功または失敗、エラーコードだけを残します。PRF出力、平文、トークン、完全なURLは残しません。回数制限で断った要求（429 `rate_limited`）は、監査ログに窓ごと・対象ごとに最初の1回だけ残し、断った回数は `rate_limit_buckets.denied_count` に数えます（移行手順 `20261030_rate_limit_denied_count`）。上限に達した後に要求を送り続けても、監査ログは要求の数だけ増えません。

## テスト

Pythonのテストは `python -m pytest` です。中で Node.js が `tests/browser_crypto.mjs`、`tests/page_flows.mjs`、`tests/family_rekey_page.mjs` を実行します。最初のものはブラウザ暗号とPythonのHPKEが同じ暗号文を開けることを見ます。次のものは、ページを開いただけではQRを開始しないこと、選択した項目だけが暗号文に入ること、確認した項目・相手・期限・鍵と違う場合は共有を確定しないこと、確認済みのバイト列を読み直して付け替えないこと、閲覧状態と復号失敗を分けて示すこと、古いrevisionを拒否すること、解錠失敗では移行を完了しないこと、壊れた共有では確認APIを呼ばないことを見ます。最後のものは、家族画面で内容を確認してから、同じ相手の共有を現在の新しい鍵IDで更新することを見ます。

SQLiteでチャレンジ表を作り直す手順は、外部キーを切るときも戻すときも、同じ接続でトランザクションの外に `PRAGMA foreign_keys` を実行します。戻したあとは `foreign_keys=1` であることを読み、違う場合は失敗させます。既存のパスキーへ `proven_at` を足す手順は、すでにある行を `created_at` で確認済みにします。

模擬パスキーは `tests/soft_passkey.py` です。実機のパスキー、PRF、Android、iOS、Windowsの認証器はこの環境では未確認です。未確認だからといって、平文やPRF出力をサーバーへ送る代替処理は入れていません。

## エラー表示（全ページ共通）

共通レイアウト（`base.html`）に、ページ本文の枠（`#site-content`）の上へ、エラー表示の枠（`#site-alert`）があります。普段は隠れていて、エラーのときだけ赤い枠で出ます（閉じるボタンつき）。ページの JS からは、`app/static/js/watashi/site-alert.mjs` の `notify(root, 表示欄, 文言, エラーか)` を使います。

- エラー（`true`）は、上の枠に出します。ページ内の表示欄は空にします。
- エラーでない文言（途中経過・成功）は、ページ内の表示欄に出し、前のエラー表示は消します。
- 上の枠がないページ（`/auth`：ログイン・新規登録）では、エラーもページ内の表示欄に出します。
- どこにも拾われなかった失敗（`unhandledrejection`、`error`）も、上の枠に「予期しないエラーが起きました。」と出します（内部の文言は見せません。通信の中断（`AbortError`）は出しません）。
- ただし、**このアプリ以外のものだと確かな失敗は出しません**（2026-12）。判定は `site-alert.mjs` の `classifyFailure` です。
  - このアプリのファイル（`<オリジン>/static/`）がファイル名かスタックに出てくる失敗は、外部のものと混ざっていても**出します**。
  - 関わっているURLがすべて外部（拡張機能のURL、`webkit-masked-url:`、`user-script:`、別オリジン、同じオリジンでも `/static/` の外＝インライン）の失敗と、別オリジンのスクリプトでブラウザが中身を隠した `Script error.` は**出しません**。CSP（`script-src 'self'`）により、このアプリのスクリプトはすべて `/static/` のファイルなので、これらはアプリのものではありません。
  - スタックのない例外、名前だけの `DOMException`、文字列での reject など、**決められないものは見落とさないよう出します**。
  - 出さなかったものも含め、種類と出どころ（`app`、`external`、`unknown`）は診断記録に残します。
- モーダルの中の表示欄（共有内容の画面など）は、その中の文脈のメッセージなので、そのまま残しています。

## 診断記録（2026-12）

ブラウザで起きたパスキーの操作の結果と、拾われなかった失敗を、`POST /api/v1/diagnostics/client-events` で監査ログ（`audit_logs`、`action = 'client_diag'`）に残します。iOS版Braveなどで起きている失敗の原因調査と、変更前後の認証回数・成功率の比較に使います。

- 送るのは `app/services/diagnostics_service.py` と `diagnostics.mjs` の一覧にある**決まった値だけ**です。種類（`webauthn`、`uncaught_error`、`unhandled_rejection`）、処理段階（`login`、`unlock` など）、結果（`success`、`NotAllowedError`、`prf_missing`、`unwrap_failed` など）、画面の種類（`answers` など。パスそのものは送らない）、端末とエンジンの系統、`navigator.brave` の有無、操作の直後だったか（`navigator.userActivation`）、PRFの出力の**有無**、失敗の出どころです。
- エラーの文言、スタック、URL、回答、鍵、PRFの出力、Cookie、共有URLの秘密は送りません。サーバーも、一覧にない項目や値を400 `invalid_diagnostic`・`unexpected_field` で断り、記録しません。
- ログイン前のページ（ホーム）の失敗も記録できるよう、CSRFを免除しています。利用者の状態は変えません。回数は接続元ごとに10分60回（`RATE_LIMITS["client_diag"]`）、ブラウザ側も1ページ20回までです。ログイン中は、その利用者の記録として残します。
- 監査ログでの形: `target_type` は `種類:処理段階`、`target_id` は `pg=画面;os=端末;en=エンジン;br=Brave;ua=操作の直後;prf=PRF;src=出どころ`、`result` は `success` か `failure`、`error_code` は失敗の名前です。
- 試験やNode上では送りません（`location.protocol` が http(s) のときだけ送ります）。

## CSPとキャッシュ（2026-12）

- CSP（`script-src 'self'` など、`'unsafe-inline'` なし）は、ホームを含む**すべての応答**に付けます。どの画面にもインラインのscript・style・イベント属性はありません（`tests/test_auth_stability.py` で確かめます）。
- `/static/` のJS・CSSは `Cache-Control: no-cache` です。ブラウザは使う前に毎回サーバーへ確かめ、変わっていなければ304で済みます。更新のあとに、古いJSと新しいJSが混ざらないようにするためです。
- 保護する画面（`SENSITIVE_PREFIXES`）の `no-store`、`X-Frame-Options: DENY`、CSRF Cookie の発行は変わりません。
