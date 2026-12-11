/**
 * 他担当が呼ぶ共通クライアント。
 * 平文・PRF出力・秘密鍵・完全なQR URLはAPIへ載せない。
 */
import { b64urlToBytes, bytesToB64url, randomBytes, randomShareId, randomUuid } from "./bytes.mjs";
import {
  buildAnswerDocument,
  canRegister,
  createShareUrl,
  decryptBundle,
  decryptDocument,
  decryptOwnerCopy,
  decryptQrOwnerSecret,
  detectPrf,
  encryptBundle,
  encryptDocument,
  encryptOwnerCopy,
  encryptQrOwnerSecret,
  generateHpkeKeyPair,
  hpkeAad,
  hpkeOpen,
  hpkeSeal,
  openMigrationRecords,
  plaintextForSelection,
  unwrapStorageKey,
  wrapStorageKey,
} from "./crypto.mjs";
import { outcomeOf, reportClientEvent, userActivation } from "./diagnostics.mjs";
import { clearSiteAlert, notify } from "./site-alert.mjs";
import {
  createIdbStore, persistVault, restoreVault, sessionTimes, unavailableStore,
} from "./vault-session.mjs";

const vault = {
  storageKey: null,
  dataKeyId: null,
  userId: null,
  receivePrivate: null,
  receivePublic: null,
  receiveKeyId: null,
};

export function getUnlockState() {
  return {
    authenticated: Boolean(vault.userId),
    unlocked: vault.storageKey instanceof Uint8Array,
  };
}

// 鍵の複製を返す（ロックで元の鍵を0で上書きしても、渡した先の処理を壊さないように）。
export function unlockedKeyMaterial() {
  if (!(vault.storageKey instanceof Uint8Array)) return null;
  return {
    storageKey: vault.storageKey.slice(),
    dataKeyId: vault.dataKeyId,
    userId: vault.userId,
  };
}

export function csrfToken() {
  const match = document.cookie.split("; ").find((item) => item.startsWith("wn_csrf="));
  return match ? decodeURIComponent(match.slice("wn_csrf=".length)) : "";
}

// ロックで表示を消して、ページの読み込み直しを始めたあとは、ページのスクリプトの通信を完了させない。
// 返事を待つ処理はそこで止まり、消えた画面を操作したり、平文を表示し直したりしない（読み込み直しで、
// ページの状態はすべて捨てられる）。サーバーへのロックの要求だけは送る（allowWhileReloading）。
const NEVER = () => new Promise(() => {});
let reloading = false;

export async function api(path, options = {}) {
  if (reloading && !options.allowWhileReloading) return NEVER();
  const headers = new Headers(options.headers || {});
  headers.set("Accept", "application/json");
  const method = options.method || "GET";
  if (method !== "GET" && method !== "HEAD") headers.set("X-CSRF-Token", csrfToken());
  let body;
  if (options.body !== undefined) {
    headers.set("Content-Type", "application/json");
    body = JSON.stringify(options.body);
  }
  // keepalive は、ページを閉じる直前の要求（QR閲覧の取り消しなど）を最後まで送るため。
  // timeoutMs を渡したときは、その時間で通信を打ち切る（応答が来ないまま待ち続けない）。fetch が中断に
  // 応じない場合も、時間切れで失敗として返す。
  const controller = options.timeoutMs && typeof AbortController === "function" ? new AbortController() : null;
  const request = (async () => {
    const response = await fetch(path, {
      method, headers, body, credentials: "same-origin", keepalive: Boolean(options.keepalive),
      ...(controller ? { signal: controller.signal } : {}),
    });
    return { response, payload: await response.json().catch(() => ({})) };
  })();
  let timeoutId = null;
  const timedOut = options.timeoutMs ? new Promise((_resolve, reject) => {
    timeoutId = globalThis.setTimeout(() => {
      controller?.abort();
      const error = new Error("通信の応答がありませんでした。");
      error.name = "TimeoutError";
      error.code = "timeout";
      reject(error);
    }, options.timeoutMs);
  }) : null;
  let response;
  let payload;
  try {
    ({ response, payload } = await (timedOut ? Promise.race([request, timedOut]) : request));
  } finally {
    if (timeoutId !== null) globalThis.clearTimeout(timeoutId);
  }
  if (timedOut) request.catch(() => {}); // 打ち切った後に届いた失敗は、未処理にしない
  if (!response.ok) {
    const error = new Error(payload.message || "操作できませんでした。");
    error.code = payload.error;
    error.status = response.status;
    error.payload = payload;
    // サーバーが「解除が切れた」「ログインが切れた」と答えたら、このページの鍵も捨てる
    // （ロックの通知を受け損ねた古いタブでも、保護された操作を続けられないように）。
    if (!options.skipLockCheck && vault.storageKey && ["reauth_required", "unauthenticated"].includes(error.code)) {
      await lockVault(error.code === "unauthenticated" ? "logout" : "expired", { notifyServer: false });
      if (reloading) return NEVER();
    }
    throw error;
  }
  // ログイン状態の確認で、ログインが切れている（未ログイン）か、別のアカウントになっていると分かったら、
  // このページの鍵と表示を捨てる。この応答はエラー（401）にならないので、ここで扱う。
  // （タブ間の知らせが届かず、サーバー側だけでログインが切れた場合に、平文を残さないため）
  if (path === "/api/v1/auth/session" && !options.skipLockCheck && vault.storageKey
    && (payload.authenticated !== true || (vault.userId && payload.user_id !== vault.userId))) {
    await lockVault("logout", { notifyServer: false });
    if (reloading) return NEVER();
  }
  return payload;
}

function publicKeyRequest(publicKey) {
  const copy = structuredClone(publicKey);
  copy.challenge = b64urlToBytes(copy.challenge);
  if (copy.user) copy.user.id = b64urlToBytes(copy.user.id);
  for (const name of ["excludeCredentials", "allowCredentials"]) {
    if (Array.isArray(copy[name])) {
      copy[name] = copy[name].map((item) => ({ ...item, id: b64urlToBytes(item.id) }));
    }
  }
  const first = copy.extensions?.prf?.eval?.first;
  if (typeof first === "string") copy.extensions.prf.eval.first = b64urlToBytes(first);
  return copy;
}

function credentialJson(credential) {
  const response = credential.response;
  const common = {
    id: credential.id,
    rawId: bytesToB64url(new Uint8Array(credential.rawId)),
    type: credential.type,
  };
  if (response.attestationObject) {
    return {
      ...common,
      response: {
        clientDataJSON: bytesToB64url(new Uint8Array(response.clientDataJSON)),
        attestationObject: bytesToB64url(new Uint8Array(response.attestationObject)),
        transports: typeof response.getTransports === "function" ? response.getTransports() : [],
      },
    };
  }
  return {
    ...common,
    response: {
      clientDataJSON: bytesToB64url(new Uint8Array(response.clientDataJSON)),
      authenticatorData: bytesToB64url(new Uint8Array(response.authenticatorData)),
      signature: bytesToB64url(new Uint8Array(response.signature)),
      userHandle: response.userHandle ? bytesToB64url(new Uint8Array(response.userHandle)) : null,
    },
  };
}

function prfOutput(credential) {
  const first = credential.getClientExtensionResults?.().prf?.results?.first;
  if (!first) return null;
  return new Uint8Array(first);
}

// --- パスキーの操作（WebAuthn）は、このページで同時に1つだけ ---
// 同時に2つ目を始めると、ブラウザが先の操作を中断（AbortError）したり、利用者が
// どちらの確認画面か分からなくなったりする。2つ目はすぐに断り、先の操作は続ける。
let ceremonyInFlight = false;

function busyError(stage) {
  const error = new Error("別のパスキーの操作が進んでいます。終わってから、もう一度お試しください。");
  error.code = "webauthn_busy";
  error.diagnostic = "busy";
  reportClientEvent({ event: "webauthn", stage, outcome: "busy", activation: userActivation() });
  return error;
}

// navigator.credentials を呼ぶ唯一の場所。呼ぶ直前に、利用者の操作の直後だったか（userActivation）を控える。
// iOS などで、ページを開いた直後の自動の呼び出しが断られていないかを調べるため。
async function ceremony(stage, kind, publicKey) {
  if (ceremonyInFlight) throw busyError(stage);
  ceremonyInFlight = true;
  const activation = userActivation();
  try {
    const request = { publicKey: publicKeyRequest(publicKey) };
    const credential = kind === "create"
      ? await navigator.credentials.create(request)
      : await navigator.credentials.get(request);
    if (!credential) {
      const error = new Error("パスキーの操作が完了しませんでした。");
      error.name = "NotAllowedError";
      throw error;
    }
    return { credential, activation };
  } catch (error) {
    reportClientEvent({ event: "webauthn", stage, outcome: outcomeOf(error), activation });
    throw error;
  } finally {
    ceremonyInFlight = false;
  }
}

// パスキーの操作のあと、手続き全体（PRFの確認、鍵の解除、サーバーの検証）の結果を診断記録に残す。
// PRFは出力の有無だけを記録する（出力そのものは記録しない）。
async function finishCeremony(stage, { credential, activation }, usesPrf, work) {
  const prf = usesPrf ? (prfOutput(credential) ? "present" : "absent") : undefined;
  try {
    const result = await work(credential);
    reportClientEvent({ event: "webauthn", stage, outcome: "success", activation, prf });
    return result;
  } catch (error) {
    reportClientEvent({ event: "webauthn", stage, outcome: outcomeOf(error), activation, prf });
    throw error;
  }
}

function prfMissing(message) {
  const error = new Error(message);
  error.diagnostic = "prf_missing";
  return error;
}

// 鍵の世代。ログアウトで進める。解除やアカウント作成の途中でログアウトしたとき、
// 遅れて終わった処理が古い鍵を置き直さないよう、始めたときの世代と比べてから鍵を置く。
let vaultEpoch = 0;

function supersededError() {
  const error = new Error("途中でログアウトしたため、鍵の解除を取り消しました。もう一度ログインしてください。");
  error.code = "unlock_superseded";
  error.diagnostic = "superseded";
  return error;
}

function wipeVault() {
  vaultEpoch += 1;
  // 鍵のバイト列を0で上書きしてから手放す。鍵を使う処理は、始めるときに複製を受け取る（currentKeys）ので、
  // 進行中の処理が0の鍵で暗号化することはない。JavaScriptでは、GCが作った複製まで消せる保証はない。
  for (const name of ["storageKey", "receivePrivate"]) {
    if (vault[name] instanceof Uint8Array) vault[name].fill(0);
  }
  vault.storageKey = null;
  vault.dataKeyId = null;
  vault.userId = null;
  vault.receivePrivate = null;
  vault.receivePublic = null;
  vault.receiveKeyId = null;
}

// ---- 鍵の解除状態（方式B′）：画面を移っても保ち、15分の無操作・4時間でロックする ----
// サーバーの鍵片（S）は、ログインセッションの間、無操作15分以内・解除から4時間以内だけ返る。
// サーバーが S を消しても、このページのメモリに取り出した鍵は消えないので、ブラウザ側でも捨てる（lockVault）。

const FRESH_MS = 5 * 1000; // 直前の確認からこの時間内なら、サーバーへ確かめ直さない
const WARN_MS = 60 * 1000; // ロックの1分前に知らせる
const ACTIVITY_MS = 60 * 1000; // 利用者の操作を知らせる間隔の下限

let keySession = null; // { id, idleExpiresAt, absoluteExpiresAt, checkedAt }（ミリ秒）
let pageHadKeys = false; // このページで鍵を使った（ロックしたら、表示を消して読み込み直す）
let lastActivitySent = 0;
let timer = null;
let warned = false;

// ブラウザのライフサイクルの管理（タイマー、操作の監視、タブ間の通知、画面の復帰の確認、ロック後の表示の消去）と、
// IndexedDB への保存は別に判断する。IndexedDB が使えないブラウザでも、メモリの鍵には無操作15分・4時間の
// ロック、タブ間の通知、画面の復帰の確認が働く（保存しないので、画面を移ると、もう一度解除が要る）。
const runtime = browserRuntime();
let store = serialized(runtime && globalThis.indexedDB ? createIdbStore(globalThis.indexedDB) : unavailableStore);

// 試験用：保存先を差し替える（Node には IndexedDB がないため）。画面のコードからは使わない。
export function setVaultStoreForTest(next) {
  store = serialized(next || unavailableStore);
}

// 実際のブラウザの http(s) のページだけで、ライフサイクルの管理を使う。
// Node 上の試験（location を一部だけ模した環境）では使わない。
function browserRuntime() {
  const win = globalThis.window;
  if (!win || typeof win.addEventListener !== "function" || typeof globalThis.document?.addEventListener !== "function") {
    return null;
  }
  if (!/^https?:$/.test(globalThis.location?.protocol || "")) return null;
  return { win, doc: globalThis.document };
}

// 保存先への読み書きを、呼んだ順に1つずつ行う。保存（put）の途中でロック・ログアウト（remove）が起きても、
// remove が put より後に行われ、消したはずの記録が残らないようにする。
// IndexedDB が応答しなくなっても後の処理が止まらないよう、1つの処理は STORE_OP_TIMEOUT_MS で打ち切る
// （打ち切った処理が後から終わって記録が残っても、ロック済みの印とサーバーの失効で使えない）。
const STORE_OP_TIMEOUT_MS = 3000;
// 解除の状態の確認・操作の記録・ロックの要求・鍵片の取得の通信は、この時間で打ち切る。
// 状態の確認が打ち切られたら「確かめられなかった」として鍵と表示を捨てる（応答が来ないまま表示を続けない）。
const KEY_SESSION_TIMEOUT_MS = 8000;
const RESTORE_TIMEOUT_MS = 5000;
const LOCK_STORE_WAIT_MS = 1500;

function withTimeout(promise, ms) {
  let timerId = null;
  const timeout = new Promise((_resolve, reject) => {
    timerId = globalThis.setTimeout(() => reject(new Error("timeout")), ms);
  });
  return Promise.race([promise, timeout]).finally(() => globalThis.clearTimeout(timerId));
}

function serialized(target) {
  let queue = Promise.resolve();
  const run = (operation) => {
    const guarded = () => withTimeout(Promise.resolve().then(operation), STORE_OP_TIMEOUT_MS);
    const result = queue.then(guarded, guarded);
    queue = result.catch(() => {});
    return result;
  };
  return {
    get available() { return target.available; },
    get: () => run(() => target.get()),
    put: (record) => run(() => target.put(record)),
    remove: (expectedId) => run(() => target.remove(expectedId)),
  };
}

// ---- ロック済みの印（localStorage。解除状態のIDと時刻だけで、秘密は入れない） ----
// ロックした解除状態のIDを、同期的に記録する。ロックの要求（keepalive）がサーバーに届かず、IndexedDB の
// 記録の消去も終わらなかった場合でも、このブラウザでは、その解除状態を戻さない。ほかのタブも、次の確認で
// この印を見て鍵を捨てる。サーバーに届いたことを確かめたら confirmed にし、届いていなければ次のページで送り直す。
const TOMBSTONE_KEY = "watashi-vault-locked";
const TOMBSTONE_MS = 4 * 60 * 60 * 1000 + 60 * 1000;

// localStorage が使えない・読めないときは null（分からない）を返す。
function readTombstoneList() {
  try {
    const storage = globalThis.localStorage;
    if (!storage) return null;
    const list = JSON.parse(storage.getItem(TOMBSTONE_KEY) || "[]");
    const now = Date.now();
    return Array.isArray(list)
      ? list.filter((entry) => entry && typeof entry.id === "string" && now - Number(entry.at) < TOMBSTONE_MS)
      : [];
  } catch (_error) { return null; }
}

function readTombstones() {
  return readTombstoneList() || [];
}

function writeTombstones(list) {
  try {
    globalThis.localStorage.setItem(TOMBSTONE_KEY, JSON.stringify(list.slice(-20)));
    return true;
  } catch (_error) { return false; }
}

// 印を書けたか（書いたあとに読み直して確かめる）。書けなければ false。
function addTombstone(id) {
  const list = readTombstoneList();
  if (!list) return false;
  const next = list.filter((entry) => entry.id !== id);
  next.push({ id, at: Date.now(), confirmed: false });
  return writeTombstones(next) && (readTombstoneList() || []).some((entry) => entry.id === id);
}

function confirmTombstone(id) {
  const list = readTombstoneList();
  if (list) writeTombstones(list.map((entry) => (entry.id === id ? { ...entry, confirmed: true } : entry)));
}

// 印があると確かに分かるときだけ true（使用中のタブでは、分からないだけでロックしない）。
function isTombstoned(id) {
  return Boolean(id) && readTombstones().some((entry) => entry.id === id);
}

// 戻してよいかの判断用。印を読めないときは「ロック済みかもしれない」として戻さない（安全側）。
function mayBeTombstoned(id) {
  const list = readTombstoneList();
  return list === null || list.some((entry) => entry.id === id);
}

// ロック済みの印を確実に残せる環境か（書いて、読んで、消せる）。残せない環境では IndexedDB に保存しない
// （記録がなければ、ロックの要求が届かなくても、ロックした解除状態が戻されることはない）。
function tombstoneStorageWorks() {
  try {
    const storage = globalThis.localStorage;
    if (!storage) return false;
    const probe = `${TOMBSTONE_KEY}-probe`;
    storage.setItem(probe, "1");
    const ok = storage.getItem(probe) === "1";
    storage.removeItem(probe);
    return ok;
  } catch (_error) { return false; }
}

// サーバーの鍵片を消す要求。届いたら（200）、またはログインが切れていたら（401：鍵片はもう取り出せない）、
// 印を confirmed にする。届かなければ、次に開いたページで送り直す（retryPendingLocks）。
function sendLock(id, { keepalive = false } = {}) {
  return api("/api/v1/auth/key-session/lock", {
    method: "POST", body: { key_session_id: id }, skipLockCheck: true, keepalive, timeoutMs: KEY_SESSION_TIMEOUT_MS,
    allowWhileReloading: true,
  }).then(() => confirmTombstone(id), (error) => { if (error?.status === 401) confirmTombstone(id); });
}

function retryPendingLocks() {
  for (const entry of readTombstones()) if (!entry.confirmed) sendLock(entry.id).catch(() => {});
}

function needUnlockError() {
  return new Error("先にパスキーで鍵を解除してください。");
}

function lockedError() {
  const error = new Error("鍵の解除が切れたため、ロックしました。もう一度、パスキーで解除してください。");
  error.code = "reauth_required";
  error.status = 403;
  return error;
}

// 鍵を使う処理の入口。解除の期限を確かめてから、鍵の複製を返す。
async function currentKeys() {
  await assertFresh();
  if (!(vault.storageKey instanceof Uint8Array)) throw needUnlockError();
  return {
    epoch: vaultEpoch,
    storageKey: vault.storageKey.slice(),
    dataKeyId: vault.dataKeyId,
    userId: vault.userId,
    receivePrivate: vault.receivePrivate instanceof Uint8Array ? vault.receivePrivate.slice() : null,
    receivePublic: vault.receivePublic,
    receiveKeyId: vault.receiveKeyId,
  };
}

// 鍵を使う処理の出口。途中でロック・ログアウトしたら、結果（平文や送信）を使わない。
function stillCurrent(keys) {
  if (keys.epoch !== vaultEpoch) throw lockedError();
}

// 解除が有効かを、復号・暗号化の直前に確かめる。サーバーの鍵片がない古い形（試験の模擬など）では確かめない。
async function assertFresh() {
  if (!keySession || !(vault.storageKey instanceof Uint8Array)) return;
  if (isTombstoned(keySession.id)) {
    // ほかのタブがこの解除状態をロックした（タブ間の知らせが届かなかった場合を含む）。
    await lockVault("expired", { notifyServer: false, broadcast: false });
    throw lockedError();
  }
  const now = Date.now();
  if (now >= keySession.absoluteExpiresAt) {
    await lockVault("absolute");
    throw lockedError();
  }
  if (now - keySession.checkedAt < FRESH_MS && now < keySession.idleExpiresAt) return;
  await refreshStatus();
  if (!(vault.storageKey instanceof Uint8Array)) throw lockedError();
}

// サーバーに解除の状態を確かめ、期限を更新する。切れていればロックする。
async function refreshStatus() {
  if (!keySession) return false;
  const id = keySession.id;
  const epoch = vaultEpoch;
  let status;
  try {
    status = await api("/api/v1/auth/key-session/status", {
      method: "POST", body: { key_session_id: id }, timeoutMs: KEY_SESSION_TIMEOUT_MS,
    });
  } catch (error) {
    if (epoch !== vaultEpoch || !keySession || keySession.id !== id) throw error;
    if (error.status === 401) { await lockVault("logout", { notifyServer: false }); return false; }
    // 状態を確かめられないとき（通信の失敗、サーバーの障害）は、解除が有効と見なさない。
    // このページの鍵と表示を捨てる。保存した解除状態は残すので、確かめられるようになれば、
    // パスキーの確認なしで戻せる（サーバーが有効と答えたときだけ）。
    const now = Date.now();
    const reason = now >= keySession.absoluteExpiresAt ? "absolute" : now >= keySession.idleExpiresAt ? "idle" : "unverified";
    await lockVault(reason, { notifyServer: false, broadcast: false, forgetStored: reason === "unverified" ? false : true });
    throw error;
  }
  if (epoch !== vaultEpoch || !keySession || keySession.id !== id) return false;
  if (!status || typeof status.active !== "boolean" || (status.active && !status.key_session)) {
    await lockVault("unverified", { notifyServer: false, broadcast: false, forgetStored: false });
    return false;
  }
  if (!status.active) {
    // 手元の期限も過ぎていれば、無操作（または4時間）による期限切れとして知らせる。
    const now = Date.now();
    const reason = now >= keySession.absoluteExpiresAt ? "absolute" : now >= keySession.idleExpiresAt ? "idle" : "expired";
    await lockVault(reason, { notifyServer: false });
    return false;
  }
  keySession = sessionTimes(status.key_session);
  schedule();
  return true;
}

// ロック。端末上の鍵と表示を捨て、保存した解除状態を消し、ほかのタブに知らせ、サーバーの鍵片も消す。
// サーバー側の失効と、ここで行う端末上の破棄は別の処理で、どちらかが失敗しても、もう一方は行う。
export async function lockVault(reason = "manual", {
  notifyServer = true, broadcast = true, removeAll = false, reloadPage = true, forgetStored = true,
} = {}) {
  const id = keySession?.id;
  const hadKeys = pageHadKeys || vault.storageKey instanceof Uint8Array;
  // 1. 端末上の鍵を先に捨てる（このあとの通信や保存の失敗に関係なく）。
  wipeVault();
  keySession = null;
  pageHadKeys = false;
  stopTimer();
  // 2. ロック済みの印を、同期的に残す（ロックの要求が届かず、IndexedDB の消去が終わらなくても、戻させない）。
  //    印を残せなかったとき（localStorage が使えない・容量不足）は、このブラウザの保存した記録を全部消す。
  const marked = !(forgetStored && id) || addTombstone(id);
  const removeEverything = removeAll || !marked;
  // 3. 表示していた平文を、保存先や通信を待たずに消す（IndexedDB が止まっても、表示は残らない）。
  const showing = hadKeys && reloadPage && clearSensitiveView(reason);
  // 4. サーバーの鍵片を消す要求は、この解除状態（id）だけを指定する。古いタブから遅れて届いても、
  //    別のタブで新しく解除した鍵片は消えない。ページを読み込み直しても届くよう keepalive で送る（届く保証はない）。
  if (notifyServer && id) sendLock(id, { keepalive: true }).catch(() => {});
  // 5. ロックの知らせは、解除状態のIDを付けたときだけ送る（IDのない知らせで、ほかのタブの新しい解除を消さない）。
  if (broadcast && removeAll) signalTabs({ type: "logout", keySessionId: id || null });
  else if (broadcast && id) signalTabs({ type: "lock", keySessionId: id });
  // 6. 保存した記録を消す。消すのは、このページの解除状態の記録だけ（ログアウトとアカウントの切り替えでは全部）。
  //    IndexedDB が応答しなくても、待つのは LOCK_STORE_WAIT_MS まで。
  if (forgetStored && (removeEverything || id)) {
    try { await withTimeout(store.remove(removeEverything ? undefined : id), LOCK_STORE_WAIT_MS); } catch (_error) { /* 保存がない・使えない・止まった */ }
  }
  // 7. ページの変数に残った回答も捨てるため、読み込み直す。
  if (showing) reloadNow();
}

// 表示していた平文を消す（同期的に）。読み込み直す必要があれば true。
function clearSensitiveView(reason) {
  if (!runtime || reloading) return false;
  reloading = true;
  try { globalThis.sessionStorage?.setItem("watashi-lock-reason", reason); } catch (_error) { /* 表示だけの情報 */ }
  const main = runtime.doc.querySelector("#main");
  if (main) {
    const note = runtime.doc.createElement("p");
    note.textContent = "鍵をロックしました。表示していた回答を消して、ページを読み込み直しています…";
    main.replaceChildren(note);
  }
  return true;
}

// ページを読み込み直す（ページの変数に残った回答も捨てる）。
function reloadNow() {
  globalThis.location.reload();
}

const LOCK_MESSAGES = {
  idle: "操作がない時間が15分続いたため、鍵をロックし、表示していた回答を消しました。もう一度、パスキーで解除してください。",
  absolute: "解除から4時間たったため、鍵をロックし、表示していた回答を消しました。もう一度、パスキーで解除してください。",
  logout: "ログアウト（またはログインのし直し）があったため、鍵をロックし、表示していた回答を消しました。",
  key_rotated: "鍵を更新したため、鍵をロックしました。もう一度、パスキーで解除してください。",
  unverified: "解除の状態を確かめられなかったため（通信の失敗など）、表示していた回答を消しました。通信が戻ったら、もう一度「解除」を押してください。",
};

function showLockNotice() {
  let reason = null;
  try {
    reason = globalThis.sessionStorage?.getItem("watashi-lock-reason");
    globalThis.sessionStorage?.removeItem("watashi-lock-reason");
  } catch (_error) { reason = null; }
  if (!reason) return;
  // ページ自身の案内（エラーではない表示）で共通のエラー枠が閉じられないよう、本文の先頭に専用の行で出す。
  const main = runtime.doc.querySelector("#main");
  if (!main) return;
  const notice = runtime.doc.createElement("p");
  notice.id = "lock-notice";
  notice.className = "status-message is-error";
  notice.setAttribute("role", "status");
  notice.textContent = LOCK_MESSAGES[reason]
    || "鍵の解除が切れたため、ロックし、表示していた回答を消しました。もう一度、パスキーで解除してください。";
  main.prepend(notice);
}

// ほかのタブへの知らせ。秘密は載せない（種類と解除状態のIDだけ）。
let channel = null;
function signalTabs(message) {
  if (!runtime) return;
  try { channel?.postMessage(message); } catch (_error) { /* 知らせられなくても、サーバー側の確認でロックする */ }
  try {
    // BroadcastChannel が使えないブラウザ向け。storage イベントは他のタブにだけ届く。
    globalThis.localStorage?.setItem("watashi-vault-signal", JSON.stringify({ ...message, at: Date.now() }));
  } catch (_error) { /* 同上 */ }
}

function receiveSignal(message) {
  if (!message || typeof message !== "object") return;
  if (message.type === "logout") {
    lockVault("logout", { notifyServer: false, broadcast: false });
  } else if (message.type === "lock" && keySession && message.keySessionId === keySession.id) {
    lockVault("expired", { notifyServer: false, broadcast: false });
  }
}

// 次の確認の時刻を決める。ロックの1分前に知らせ、期限が来たらサーバーに確かめる（他のタブで操作していれば続く）。
function schedule() {
  if (!runtime || !keySession) return;
  stopTimer();
  const now = Date.now();
  const deadline = Math.min(keySession.idleExpiresAt, keySession.absoluteExpiresAt);
  const warnAt = deadline - WARN_MS;
  const at = now < warnAt ? warnAt : deadline;
  timer = globalThis.setTimeout(onTimer, Math.max(1000, at - now));
}

function stopTimer() {
  if (timer !== null) globalThis.clearTimeout(timer);
  timer = null;
}

async function onTimer() {
  timer = null;
  if (!keySession) return;
  if (isTombstoned(keySession.id)) { await lockVault("expired", { notifyServer: false, broadcast: false }); return; }
  const now = Date.now();
  if (now >= keySession.absoluteExpiresAt) { await lockVault("absolute"); return; }
  try {
    if (!(await refreshStatus())) return;
  } catch (_error) {
    schedule();
    return;
  }
  const left = Math.min(keySession.idleExpiresAt, keySession.absoluteExpiresAt) - Date.now();
  if (left <= WARN_MS && runtime.doc.visibilityState === "visible") {
    warned = true;
    notify(runtime.doc, null, "操作がない状態が続いているため、まもなく鍵をロックし、表示している回答を消します。続けるときは、画面のどこかを押してください。", true);
  }
}

// 利用者の操作（クリック、キー入力など）があったことを、間隔をあけてサーバーに知らせる。
// 自動の通信、タイマー、ページの表示の切り替えでは知らせない（無操作の時間を延ばさない）。
async function noteActivity(event) {
  if (!event?.isTrusted || !keySession) return;
  const now = Date.now();
  if (now - lastActivitySent < ACTIVITY_MS) return;
  lastActivitySent = now;
  const id = keySession.id;
  try {
    const status = await api("/api/v1/auth/key-session/activity", {
      method: "POST", body: { key_session_id: id }, timeoutMs: KEY_SESSION_TIMEOUT_MS,
    });
    if (!keySession || keySession.id !== id) return;
    if (!status.active) { await lockVault("expired", { notifyServer: false }); return; }
    keySession = sessionTimes(status.key_session);
    if (warned) { warned = false; clearSiteAlert(runtime.doc); }
    schedule();
  } catch (_error) { /* 通信の失敗は、次の確認で扱う */ }
}

function installLifecycle() {
  const { win, doc } = runtime;
  for (const type of ["pointerdown", "keydown", "touchstart", "input"]) {
    doc.addEventListener(type, noteActivity, { capture: true, passive: true });
  }
  // バックグラウンドからの復帰、戻る操作でのページの復元のときも、期限を確かめる。
  doc.addEventListener("visibilitychange", () => {
    if (doc.visibilityState !== "visible" || !keySession) return;
    if (isTombstoned(keySession.id)) lockVault("expired", { notifyServer: false, broadcast: false });
    else refreshStatus().catch(() => {});
  });
  win.addEventListener("pageshow", (event) => {
    if (event.persisted && (keySession || pageHadKeys)) {
      if (!keySession || Date.now() >= keySession.absoluteExpiresAt) lockVault("expired", { notifyServer: false });
      else refreshStatus().catch(() => {});
    }
  });
  if (typeof globalThis.BroadcastChannel === "function") {
    channel = new BroadcastChannel("watashi-vault");
    channel.onmessage = (event) => receiveSignal(event.data);
  }
  win.addEventListener("storage", (event) => {
    if (event.key !== "watashi-vault-signal" || !event.newValue) return;
    try { receiveSignal(JSON.parse(event.newValue)); } catch (_error) { /* 壊れた知らせは無視する */ }
  });
  if (doc.readyState === "loading") doc.addEventListener("DOMContentLoaded", showLockNotice, { once: true });
  else showLockNotice();
  // 前のページで送ったロックの要求が、サーバーに届いたことを確かめられていなければ、送り直す。
  retryPendingLocks();
}

if (runtime) installLifecycle();

// 解除に成功したときに、鍵を置き、サーバーの鍵片と端末鍵で二重に暗号化して保存する。
async function adoptUnlocked(opened, serverKeySession) {
  wipeVault();
  vault.storageKey = opened.storageKey;
  vault.dataKeyId = opened.dataKeyId;
  vault.userId = opened.userId;
  vault.receivePublic = opened.receivePublic || null;
  vault.receivePrivate = opened.receivePrivate || null;
  vault.receiveKeyId = opened.receiveKeyId || null;
  pageHadKeys = true;
  if (!serverKeySession || typeof serverKeySession.secret !== "string") {
    keySession = null;
    return;
  }
  keySession = sessionTimes(serverKeySession);
  schedule();
  const epoch = vaultEpoch;
  const saving = keySession;
  if (!tombstoneStorageWorks()) {
    // ロック済みの印を残せない環境では保存しない（メモリだけで鍵を持つ。ロック・期限・タブ間の知らせは働く）。
    if (runtime) reportClientEvent({ event: "vault", stage: "persist", outcome: "unavailable" });
    return;
  }
  const persisted = await persistVault(store, {
    keySession: saving,
    serverSecret: b64urlToBytes(serverKeySession.secret),
    vault: { ...vault },
  });
  // 保存の途中でロック・ログアウトした場合は、遅れて書かれた記録を消す（鍵片はサーバーで失効済み）。
  if (epoch !== vaultEpoch) {
    try { await store.remove(saving.id); } catch (_error) { /* 保存がない・使えない */ }
    return;
  }
  if (runtime && !persisted) {
    reportClientEvent({ event: "vault", stage: "persist", outcome: "unavailable" });
  }
}

// ページを開いたときに、保存した解除状態から鍵を戻す。パスキーの確認は出さない。戻せたら true。
let restoreInFlight = null;

export function restoreUnlock() {
  // 同じページで同時に呼ばれたとき（ページの初期化と「解除」の押下など）は、1回の結果を共有する。
  if (!restoreInFlight) restoreInFlight = restoreOnce().finally(() => { restoreInFlight = null; });
  return restoreInFlight;
}

async function restoreOnce() {
  if (vault.storageKey instanceof Uint8Array) {
    try { await assertFresh(); } catch (_error) { return false; }
    return vault.storageKey instanceof Uint8Array;
  }
  if (!store.available) return false;
  const epoch = vaultEpoch;
  let restored = null;
  try {
    // 戻せるのは、サーバーがこの解除状態を有効と答えたときだけ（open が鍵片を返したとき）。
    // このブラウザでロック済みの解除状態は、サーバーの答えに関係なく戻さず、ロックの要求を送り直す。
    // IndexedDB やサーバーが応答しなくても、RESTORE_TIMEOUT_MS で諦めて、パスキーでの解除へ進める。
    restored = await withTimeout(restoreVault(store, (id) => api("/api/v1/auth/key-session/open", {
      method: "POST", body: { key_session_id: id }, skipLockCheck: true, timeoutMs: RESTORE_TIMEOUT_MS,
    }), Date.now(), {
      blocked: (id) => {
        if (!mayBeTombstoned(id)) return false;
        sendLock(id).catch(() => {});
        return true;
      },
    }), RESTORE_TIMEOUT_MS);
  } catch (_error) {
    return false;
  }
  if (!restored || epoch !== vaultEpoch) return false;
  if (mayBeTombstoned(restored.keySession.id)) return false;
  wipeVault();
  Object.assign(vault, restored.vault);
  pageHadKeys = true;
  keySession = restored.keySession;
  schedule();
  return true;
}

// ---- 操作専用の再認証（重要な操作の直前に、その操作だけのための本人確認） ----
export async function stepUp(operation, target = "", params = {}) {
  const options = await api("/api/v1/auth/step-up/options", { method: "POST", body: { operation, target, params } });
  const started = await ceremony("step_up", "get", options.public_key);
  return finishCeremony("step_up", started, false, async (credential) => ({ credential: credentialJson(credential) }));
}

// 重要な操作の送信。サーバーが本人確認を求めたら（403 step_up_required）、その操作・対象・同じ本文のための
// 本人確認をして、本文に step_up を付けて送り直す。本人確認を取り消したら、送り直さない。
export async function postWithStepUp(path, body = {}, options = {}) {
  try {
    return await api(path, { ...options, method: "POST", body });
  } catch (error) {
    if (error.code !== "step_up_required") throw error;
    const step = await stepUp(error.payload?.operation, error.payload?.target ?? "", body);
    return api(path, { ...options, method: "POST", body: { ...body, step_up: step } });
  }
}

async function protectNewKey({ options, credential, prf }) {
  const storageKey = randomBytes(32);
  const salt = randomBytes(32);
  const nonce = randomBytes(12);
  const receive = await generateHpkeKeyPair();
  const bundleObject = { v: 1, receive: {
    publicKey: bytesToB64url(receive.publicKey),
    privateKey: bytesToB64url(receive.privateKey),
  } };
  const packed = await encryptBundle({
    storageKey,
    dataKeyId: options.data_key_id,
    revision: 1,
    plaintext: new TextEncoder().encode(JSON.stringify(bundleObject)),
  });
  const wrapped = await wrapStorageKey({
    prfOutput: prf,
    kdfSalt: salt,
    storageKey,
    nonce,
    userHandleB64: options.user_handle,
    credentialIdB64: credential.id,
    dataKeyId: options.data_key_id,
  });
  return {
    storageKey,
    receive,
    envelope: {
      prf_input: options.prf_input,
      kdf_salt: bytesToB64url(salt),
      wrapped_key: bytesToB64url(wrapped),
      nonce: bytesToB64url(nonce),
      kdf_version: 1,
      crypto_version: 1,
    },
    keyBundle: {
      ciphertext: bytesToB64url(packed.ciphertext),
      nonce: bytesToB64url(packed.nonce),
      crypto_version: 1,
    },
  };
}

export async function registerAccount(displayName) {
  const prf = await detectPrf();
  if (!canRegister(prf)) throw new Error(prf.reason);
  const epoch = vaultEpoch;
  const options = await api("/api/v1/auth/register/options", { method: "POST", body: { display_name: displayName } });
  const started = await ceremony("register", "create", options.public_key);
  const { created, protectedKey } = await finishCeremony("register", started, true, async (credential) => {
    const output = prfOutput(credential);
    if (!output) {
      throw prfMissing("このパスキーはPRFに対応していません。登録を完了していません。対応するパスキーで最初からやり直してください。");
    }
    const protectedKey = await protectNewKey({ options, credential, prf: output });
    const created = await api("/api/v1/auth/register/verify", {
      method: "POST",
      body: {
        credential: credentialJson(credential),
        envelope: protectedKey.envelope,
        encryption_public_key: bytesToB64url(protectedKey.receive.publicKey),
        key_bundle: protectedKey.keyBundle,
      },
    });
    return { created, protectedKey };
  });
  if (epoch !== vaultEpoch) throw supersededError();
  // 前にこのブラウザで使っていた解除状態（別のアカウントのものも）は消し、ほかのタブにも知らせる。
  await lockVault("logout", { notifyServer: false, removeAll: true, reloadPage: false });
  await adoptUnlocked({
    storageKey: protectedKey.storageKey,
    dataKeyId: created.data_key_id,
    userId: created.user_id,
    receivePrivate: protectedKey.receive.privateKey,
    receivePublic: protectedKey.receive.publicKey,
    receiveKeyId: created.encryption_key_id,
  }, created.key_session);
  return created;
}

export async function addPasskey() {
  const prf = await detectPrf();
  if (!canRegister(prf)) throw new Error(prf.reason);
  if (!(vault.storageKey instanceof Uint8Array) && !(await restoreUnlock())) {
    throw new Error("先に今のパスキーで鍵を解除してください。新しいパスキーは、今ある保管用鍵を包み直します。");
  }
  const { storageKey } = await currentKeys();
  // パスキーの追加には、この操作のための本人確認（今のパスキー）が要る。
  const options = await postWithStepUp("/api/v1/auth/passkeys/options", {});
  const started = await ceremony("add_passkey", "create", options.public_key);
  const created = await finishCeremony("add_passkey", started, true, async (credential) => {
    const output = prfOutput(credential);
    if (!output) {
      throw prfMissing("追加したパスキーはPRFに対応していません。サーバーには登録していません。");
    }
    const salt = randomBytes(32);
    const nonce = randomBytes(12);
    const wrapped = await wrapStorageKey({
      prfOutput: output,
      kdfSalt: salt,
      storageKey,
      nonce,
      userHandleB64: options.user_handle,
      credentialIdB64: credential.id,
      dataKeyId: options.data_key_id,
    });
    return api("/api/v1/auth/passkeys/verify", {
      method: "POST",
      body: {
        credential: credentialJson(credential),
        envelope: {
          prf_input: options.prf_input,
          kdf_salt: bytesToB64url(salt),
          wrapped_key: bytesToB64url(wrapped),
          nonce: bytesToB64url(nonce),
          kdf_version: 1,
          crypto_version: 1,
        },
      },
    });
  });
  try {
    await provePasskey(created.passkey_id, storageKey);
  } catch (error) {
    await api(`/api/v1/auth/passkeys/${created.passkey_id}/disable`, { method: "POST", body: {} }).catch(() => {});
    throw error;
  }
  return created;
}

async function provePasskey(passkeyId, storageKey) {
  const proof = await api(`/api/v1/auth/passkeys/${passkeyId}/proof/options`, { method: "POST", body: {} });
  const started = await ceremony("prove_passkey", "get", proof.public_key);
  return finishCeremony("prove_passkey", started, true, async (assertion) => {
    const output = prfOutput(assertion);
    if (!output) throw prfMissing("追加したパスキーでは鍵を解けません。追加を取り消しました。");
    const envelope = proof.envelope;
    const opened = await openWrappedKey({
      prfOutput: output,
      kdfSalt: b64urlToBytes(envelope.kdf_salt),
      wrappedKey: b64urlToBytes(envelope.wrapped_key),
      nonce: b64urlToBytes(envelope.nonce),
      userHandleB64: bytesToB64url(new Uint8Array(assertion.response.userHandle)),
      credentialIdB64: assertion.id,
      dataKeyId: envelope.data_key_id,
    }, "追加したパスキーでは今の保管用鍵を開けません。追加を取り消しました。");
    if (!sameBytes(opened, storageKey)) {
      const error = new Error("追加したパスキーでは今の保管用鍵を開けません。追加を取り消しました。");
      error.diagnostic = "unwrap_failed";
      throw error;
    }
    return api(`/api/v1/auth/passkeys/${passkeyId}/proof/verify`, {
      method: "POST",
      body: { credential: credentialJson(assertion) },
    });
  });
}

// パスキーで包んだ保管用鍵を開く。開けないとき（別のパスキー、壊れた封筒）は、
// Web Crypto の内部の文言ではなく、利用者に分かる文言にして、診断記録では unwrap_failed とする。
async function openWrappedKey(parts, message) {
  try {
    return await unwrapStorageKey(parts);
  } catch (_cause) {
    const error = new Error(message);
    error.diagnostic = "unwrap_failed";
    throw error;
  }
}

function sameBytes(left, right) {
  if (!(left instanceof Uint8Array) || !(right instanceof Uint8Array) || left.length !== right.length) return false;
  let diff = 0;
  for (let index = 0; index < left.length; index += 1) diff |= left[index] ^ right[index];
  return diff === 0;
}

export async function registerTransferredPasskey(transferToken, storageKey) {
  const prf = await detectPrf();
  if (!canRegister(prf)) throw new Error(prf.reason);
  const headers = { "X-Transfer-Token": transferToken };
  const options = await api("/api/v1/transfer/passkey/options", { method: "POST", headers });
  const started = await ceremony("transfer_passkey", "create", options.public_key);
  return finishCeremony("transfer_passkey", started, true, async (credential) => {
    const output = prfOutput(credential);
    if (!output) {
      throw prfMissing("このパスキーはPRFに対応していません。古いパスキーは無効化していません。");
    }
    const salt = randomBytes(32);
    const nonce = randomBytes(12);
    const wrapped = await wrapStorageKey({
      prfOutput: output,
      kdfSalt: salt,
      storageKey,
      nonce,
      userHandleB64: options.user_handle,
      credentialIdB64: credential.id,
      dataKeyId: options.data_key_id,
    });
    return api("/api/v1/transfer/passkey/verify", {
      method: "POST",
      headers,
      body: {
        credential: credentialJson(credential),
        envelope: {
          prf_input: options.prf_input,
          kdf_salt: bytesToB64url(salt),
          wrapped_key: bytesToB64url(wrapped),
          nonce: bytesToB64url(nonce),
          kdf_version: 1,
          crypto_version: 1,
        },
      },
    });
  });
}

export async function login() {
  const options = await api("/api/v1/auth/login/options", { method: "POST", body: {} });
  const started = await ceremony("login", "get", options.public_key);
  const result = await finishCeremony("login", started, false, (credential) => api("/api/v1/auth/login/verify", {
    method: "POST", body: { credential: credentialJson(credential) },
  }));
  // サーバーは前のログインセッションと鍵片を失効させた。このブラウザの解除状態も消し、ほかのタブにも知らせる
  // （アカウントの切り替えで、前のアカウントの鍵が引き継がれないように）。
  await lockVault("logout", { notifyServer: false, removeAll: true, reloadPage: false });
  return result;
}

// 鍵の解除。同じページで同時に呼ばれたとき（ボタンの連打、詳細を開く操作と重なったときなど）は、
// 進行中の1回の結果を共有する。パスキーの確認は1回だけ出る。
let unlockInFlight = null;

export function unlock() {
  if (!unlockInFlight) {
    // 保存した解除状態から戻せるときは、パスキーの確認を出さない。
    unlockInFlight = restoreUnlock()
      .then((restored) => (restored ? { ok: true, restored: true } : unlockOnce()))
      .finally(() => { unlockInFlight = null; });
  }
  return unlockInFlight;
}

async function unlockOnce() {
  const epoch = vaultEpoch;
  const options = await api("/api/v1/auth/unlock/options", { method: "POST", body: {} });
  const started = await ceremony("unlock", "get", options.public_key);
  const opened = await finishCeremony("unlock", started, true, async (credential) => {
    const output = prfOutput(credential);
    if (!output || !options.envelope) {
      throw prfMissing("鍵を解除できません。PRFに対応した、登録時と同じパスキーを使ってください。");
    }
    const envelope = options.envelope;
    const storageKey = await openWrappedKey({
      prfOutput: output,
      kdfSalt: b64urlToBytes(envelope.kdf_salt),
      wrappedKey: b64urlToBytes(envelope.wrapped_key),
      nonce: b64urlToBytes(envelope.nonce),
      userHandleB64: bytesToB64url(new Uint8Array(credential.response.userHandle)),
      credentialIdB64: credential.id,
      dataKeyId: envelope.data_key_id,
    }, "鍵を解除できません。登録時と同じパスキーを使ってください。");
    const session = await api("/api/v1/auth/session");
    let bundleObject = null;
    if (options.key_bundle) {
      const bundleBytes = await decryptBundle({
        storageKey,
        dataKeyId: envelope.data_key_id,
        revision: options.key_bundle.revision,
        nonce: b64urlToBytes(options.key_bundle.nonce),
        ciphertext: b64urlToBytes(options.key_bundle.ciphertext),
      });
      bundleObject = JSON.parse(new TextDecoder().decode(bundleBytes));
    }
    const verified = await api("/api/v1/auth/unlock/verify", { method: "POST", body: { credential: credentialJson(credential) } });
    let receive = null;
    if (bundleObject) {
      receive = {
        publicKey: b64urlToBytes(bundleObject.receive.publicKey),
        privateKey: b64urlToBytes(bundleObject.receive.privateKey),
        keyId: bundleObject.receive.keyId || null,
      };
      const keys = await api(`/api/v1/encryption-keys/${session.user_id}`);
      const active = keys.keys.find((item) => item.status === "active");
      if (active) receive.keyId = active.id;
    }
    return { storageKey, dataKeyId: envelope.data_key_id, userId: session.user_id, receive, keySession: verified.key_session };
  });
  // 解除の途中でログアウトしたときは、遅れて終わった解除の結果を鍵として置かない。
  if (epoch !== vaultEpoch) {
    opened.storageKey.fill(0);
    opened.receive?.privateKey.fill(0);
    throw supersededError();
  }
  // 途中で失敗したときに半分だけ解除された状態を残さないよう、すべてそろってから一度に置く。
  await adoptUnlocked({
    storageKey: opened.storageKey,
    dataKeyId: opened.dataKeyId,
    userId: opened.userId,
    receivePublic: opened.receive?.publicKey,
    receivePrivate: opened.receive?.privateKey,
    receiveKeyId: opened.receive?.keyId,
  }, opened.keySession);
  return { ok: true };
}

// ログアウト。サーバーのセッションを失効させる前に、まずこのページの鍵を捨てる
// （通信に失敗しても、鍵がページに残らないようにする。サーバー側の失効とは別の処理として扱う）。
export async function logout() {
  await lockVault("logout", { notifyServer: false, removeAll: true, reloadPage: false });
  return api("/api/v1/auth/logout", { method: "POST", body: {}, skipLockCheck: true });
}

export async function saveAnswerDocument(items, expectedRevision) {
  const k = await currentKeys();
  if (!Number.isInteger(expectedRevision) || expectedRevision < 0) {
    const error = new Error("編集を始めた版を指定してください。最新版への自動付け替えはしません。");
    error.code = "revision_required";
    throw error;
  }
  const document = buildAnswerDocument(items);
  const next = expectedRevision + 1;
  const packed = await encryptDocument({
    storageKey: k.storageKey,
    dataKeyId: k.dataKeyId,
    userId: k.userId,
    revision: next,
    schema: 1,
    plaintext: new TextEncoder().encode(JSON.stringify(document)),
  });
  stillCurrent(k);
  return api("/api/v1/answers/current", {
    method: "PUT",
    body: {
      expected_revision: expectedRevision,
      data_key_id: k.dataKeyId,
      nonce: bytesToB64url(packed.nonce),
      ciphertext: bytesToB64url(packed.ciphertext),
      crypto_version: 1,
      schema_version: 1,
    },
  });
}

export async function loadAnswerDocument() {
  const k = await currentKeys();
  const current = await api("/api/v1/answers/current");
  if (!current.document) return { revision: 0, document: null };
  const opened = await decryptDocument({
    storageKey: k.storageKey,
    dataKeyId: current.document.data_key_id,
    userId: k.userId,
    revision: current.document.revision,
    schema: current.document.schema_version,
    nonce: b64urlToBytes(current.document.nonce),
    ciphertext: b64urlToBytes(current.document.ciphertext),
  });
  stillCurrent(k);
  return { revision: current.revision, document: JSON.parse(new TextDecoder().decode(opened)) };
}

async function sharePlaintext(selection, payload) {
  if (payload !== null && payload !== undefined) {
    if (!payload || payload.schema !== 1 || !payload.items || typeof payload.items !== "object" || Array.isArray(payload.items)) {
      throw new Error("確認した共有内容がありません。");
    }
    if (Object.keys(payload.items).length === 0) throw new Error("共有する項目がありません。");
    return { schema: 1, items: payload.items };
  }
  const catalog = await api("/api/v1/answers/questions");
  const loaded = await loadAnswerDocument();
  return plaintextForSelection(loaded.document, catalog, selection);
}

export async function createFamilyShare({
  connectionId, recipientKeyId, recipientUserId, selection, payload = null, expiresAt = null,
}) {
  const k = await currentKeys();
  const plaintext = await sharePlaintext(selection, payload);
  const shareId = randomUuid();
  const keys = await api(`/api/v1/encryption-keys/${recipientUserId}`);
  const active = keys.keys.find((item) => item.id === recipientKeyId && item.status === "active");
  if (!active) {
    const error = new Error("相手の受信用公開鍵が変わっています。表示を確認してから共有してください。");
    error.code = "key_changed";
    throw error;
  }
  const aad = hpkeAad({
    purpose: "family",
    contextId: shareId,
    ownerId: k.userId,
    recipientId: recipientUserId,
    keyId: recipientKeyId,
    version: 1,
  });
  const sealed = await hpkeSeal(b64urlToBytes(active.public_key), new TextEncoder().encode(JSON.stringify(plaintext)), aad);
  const owner = await encryptOwnerCopy({
    storageKey: k.storageKey,
    dataKeyId: k.dataKeyId,
    shareId,
    version: 1,
    plaintext: new TextEncoder().encode(JSON.stringify(plaintext)),
  });
  stillCurrent(k);
  return api("/api/v1/family/shares", {
    method: "POST",
    body: {
      id: shareId,
      connection_id: connectionId,
      recipient_key_id: recipientKeyId,
      expires_at: expiresAt,
      confirmed: true,
      version: { hpke_enc: bytesToB64url(sealed.enc), ciphertext: bytesToB64url(sealed.ciphertext) },
      owner_copy: {
        data_key_id: k.dataKeyId,
        nonce: bytesToB64url(owner.nonce),
        ciphertext: bytesToB64url(owner.ciphertext),
        crypto_version: 1,
      },
    },
  });
}

export async function updateFamilyShare({
  shareId, expectedVersion, recipientKeyId, recipientUserId, selection, payload = null,
}) {
  const k = await currentKeys();
  if (!Number.isInteger(expectedVersion) || expectedVersion < 1) {
    throw new Error("更新する共有の版が指定されていません。");
  }
  const plaintext = await sharePlaintext(selection, payload);
  const keys = await api(`/api/v1/encryption-keys/${recipientUserId}`);
  const active = keys.keys.find((item) => item.id === recipientKeyId && item.status === "active");
  if (!active) {
    const error = new Error("相手の受信用公開鍵が変わっています。表示を確認してから共有してください。");
    error.code = "key_changed";
    throw error;
  }
  const version = expectedVersion + 1;
  const aad = hpkeAad({
    purpose: "family",
    contextId: shareId,
    ownerId: k.userId,
    recipientId: recipientUserId,
    keyId: recipientKeyId,
    version,
  });
  const sealed = await hpkeSeal(b64urlToBytes(active.public_key), new TextEncoder().encode(JSON.stringify(plaintext)), aad);
  const owner = await encryptOwnerCopy({
    storageKey: k.storageKey,
    dataKeyId: k.dataKeyId,
    shareId,
    version,
    plaintext: new TextEncoder().encode(JSON.stringify(plaintext)),
  });
  stillCurrent(k);
  return api(`/api/v1/family/shares/${shareId}/update`, {
    method: "POST",
    body: {
      expected_version: expectedVersion,
      recipient_key_id: recipientKeyId,
      confirmed: true,
      version: { hpke_enc: bytesToB64url(sealed.enc), ciphertext: bytesToB64url(sealed.ciphertext) },
      owner_copy: {
        data_key_id: k.dataKeyId,
        nonce: bytesToB64url(owner.nonce),
        ciphertext: bytesToB64url(owner.ciphertext),
        crypto_version: 1,
      },
    },
  });
}

export async function openReceivedShare(share) {
  const k = await currentKeys();
  if (!k.receivePrivate) throw new Error("先にパスキーで鍵を解除してください。");
  if (share.recipient_key_id !== k.receiveKeyId) {
    throw new Error("この共有は別の受信用鍵で包まれています。鍵の変更を確認してください。");
  }
  const aad = hpkeAad({
    purpose: "family",
    contextId: share.id,
    ownerId: share.owner_user_id,
    recipientId: k.userId,
    keyId: share.recipient_key_id,
    version: share.current_version,
  });
  const opened = await hpkeOpen(
    k.receivePrivate,
    b64urlToBytes(share.current.hpke_enc),
    b64urlToBytes(share.current.ciphertext),
    aad,
  );
  stillCurrent(k);
  return JSON.parse(new TextDecoder().decode(opened));
}

export async function openOwnerCopy(share) {
  const k = await currentKeys();
  const opened = await decryptOwnerCopy({
    storageKey: k.storageKey,
    dataKeyId: share.owner_copy.data_key_id,
    shareId: share.id,
    version: share.owner_copy.version,
    nonce: b64urlToBytes(share.owner_copy.nonce),
    ciphertext: b64urlToBytes(share.owner_copy.ciphertext),
  });
  stillCurrent(k);
  return JSON.parse(new TextDecoder().decode(opened));
}

async function selectedPayload(selection) {
  const catalog = await api("/api/v1/answers/questions");
  const loaded = await loadAnswerDocument();
  return plaintextForSelection(loaded.document, catalog, selection);
}

export async function createQrShare({ mode, expiresAt = null, selection, payload: confirmedPayload = null }) {
  const k = await currentKeys();
  const pair = await generateHpkeKeyPair();
  const shareId = randomShareId();
  const startToken = randomBytes(32);
  const tokenHash = new Uint8Array(await crypto.subtle.digest("SHA-256", startToken));
  const payload = await sharePlaintext(selection, confirmedPayload);
  const aad = hpkeAad({
    purpose: "qr",
    contextId: shareId,
    ownerId: k.userId,
    recipientId: "qr",
    keyId: bytesToB64url(pair.publicKey),
    version: 1,
  });
  const sealed = await hpkeSeal(pair.publicKey, new TextEncoder().encode(JSON.stringify(payload)), aad);
  const ownerSecret = await encryptQrOwnerSecret({
    storageKey: k.storageKey, dataKeyId: k.dataKeyId, shareId,
    plaintext: new TextEncoder().encode(JSON.stringify({ v: 1, privateKey: bytesToB64url(pair.privateKey) })),
  });
  stillCurrent(k);
  const created = await api("/api/v1/qr-shares", {
    method: "POST",
    body: {
      id: shareId,
      mode,
      expires_at: expiresAt,
      public_key: bytesToB64url(pair.publicKey),
      start_token_hash: bytesToB64url(tokenHash),
      version: { hpke_enc: bytesToB64url(sealed.enc), ciphertext: bytesToB64url(sealed.ciphertext) },
      owner_secret: {
        data_key_id: k.dataKeyId,
        nonce: bytesToB64url(ownerSecret.nonce), ciphertext: bytesToB64url(ownerSecret.ciphertext),
      },
    },
  });
  return {
    share: created.share,
    url: createShareUrl({ origin: location.origin, shareId, privateKey: pair.privateKey, startToken }),
    privateKey: pair.privateKey,
    startToken,
  };
}

export async function openOwnedQrShare(share) {
  const k = await currentKeys();
  if (share.owner_user_id !== k.userId) {
    throw new Error("先に回答の暗号化を解除してください。");
  }
  if (!share.owner_secret) {
    const error = new Error("この共有は旧形式のため、発行時の回答を再表示するための控えがありません。内容を確認できる共有リンクを新しく作成してください。");
    error.code = "owner_copy_unavailable";
    throw error;
  }
  const secret = share.owner_secret;
  const opened = await decryptQrOwnerSecret({
    storageKey: k.storageKey, dataKeyId: secret.data_key_id, shareId: share.id,
    nonce: b64urlToBytes(secret.nonce), ciphertext: b64urlToBytes(secret.ciphertext),
  });
  const bundle = JSON.parse(new TextDecoder().decode(opened));
  if (bundle.v !== 1 || typeof bundle.privateKey !== "string") throw new Error("共有内容の控えを読み込めません。");
  const aad = hpkeAad({ purpose: "qr", contextId: share.id, ownerId: share.owner_user_id,
    recipientId: "qr", keyId: share.public_key, version: share.current_version });
  const plaintext = await hpkeOpen(b64urlToBytes(bundle.privateKey), b64urlToBytes(share.version.hpke_enc),
    b64urlToBytes(share.version.ciphertext), aad);
  stillCurrent(k);
  return JSON.parse(new TextDecoder().decode(plaintext));
}

export async function updateQrShare({ shareId, expectedVersion, publicKey, selection }) {
  const k = await currentKeys();
  if (!Number.isInteger(expectedVersion) || expectedVersion < 1) {
    throw new Error("更新するQRの版が指定されていません。");
  }
  const payload = await selectedPayload(selection);
  const version = expectedVersion + 1;
  const aad = hpkeAad({
    purpose: "qr",
    contextId: shareId,
    ownerId: k.userId,
    recipientId: "qr",
    keyId: publicKey,
    version,
  });
  const sealed = await hpkeSeal(b64urlToBytes(publicKey), new TextEncoder().encode(JSON.stringify(payload)), aad);
  stillCurrent(k);
  return api(`/api/v1/qr-shares/${shareId}/update`, {
    method: "POST",
    body: {
      expected_version: expectedVersion,
      version: { hpke_enc: bytesToB64url(sealed.enc), ciphertext: bytesToB64url(sealed.ciphertext) },
    },
  });
}

export async function confirmMigrationAccess(migrationId, deps = {}) {
  const unlockFn = deps.unlock || unlock;
  const loadFn = deps.loadAnswerDocument || loadAnswerDocument;
  const listFn = deps.listReceived || (() => api("/api/v1/family/received"));
  const openFn = deps.openReceivedShare || openReceivedShare;
  const acknowledge = deps.acknowledge || ((id) => api(`/api/v1/transfer/${id}/decrypt-confirmed`, { method: "POST", body: {} }));
  await unlockFn();
  const loaded = await loadFn();
  const received = await listFn();
  const shares = received.shares || [];
  for (const share of shares) await openFn(share);
  await acknowledge(migrationId);
  const items = loaded.document && loaded.document.items ? loaded.document.items : {};
  return { revision: loaded.revision, answerCount: Object.keys(items).length, shareCount: shares.length };
}

export { createShareUrl, detectPrf, openMigrationRecords, plaintextForSelection };
