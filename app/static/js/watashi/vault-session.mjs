// 鍵の解除状態を、画面を移っても保つ（方式B′）。ブラウザ側の保存と復元。
//
// 保存するもの（IndexedDB の1件だけ）:
//   - 端末鍵 D（取り出し不可の CryptoKey）
//   - 保管用鍵と受信用秘密鍵を、D とサーバーの鍵片 S で二重に暗号化したもの（W）
//   - どの解除状態か（keySessionId、利用者ID、データ鍵ID）と、解除から4時間の期限
// 生の鍵、S、PRFの出力は保存しない。localStorage・sessionStorage にも置かない。
// S はサーバーが、同じログインセッションで、無操作15分以内・解除から4時間以内の間だけ返す。
//
// IndexedDB や CryptoKey の保存が使えないブラウザでは、保存せずに、これまでどおりページのメモリだけで
// 鍵を持つ（画面を移ると、もう一度解除が要る）。安全側に倒し、生の鍵を別の場所へ置くことはしない。
import { b64urlToBytes, bytesToB64url } from "./bytes.mjs";
import { createDeviceKey, openSessionVault, sealSessionVault } from "./crypto.mjs";

const DB_NAME = "watashi-vault";
const STORE = "slots";
const SLOT = "current";

// ---- 保存する中身（鍵の束）の形 ----
export function encodePayload({ storageKey, dataKeyId, userId, receivePrivate, receivePublic, receiveKeyId }) {
  return new TextEncoder().encode(JSON.stringify({
    v: 1,
    storageKey: bytesToB64url(storageKey),
    dataKeyId,
    userId,
    receivePrivate: receivePrivate ? bytesToB64url(receivePrivate) : null,
    receivePublic: receivePublic ? bytesToB64url(receivePublic) : null,
    receiveKeyId: receiveKeyId || null,
  }));
}

export function decodePayload(bytes) {
  const parsed = JSON.parse(new TextDecoder().decode(bytes));
  if (parsed?.v !== 1 || typeof parsed.storageKey !== "string" || typeof parsed.userId !== "string") {
    throw new Error("保存した解除状態の形式が正しくありません。");
  }
  return {
    storageKey: b64urlToBytes(parsed.storageKey),
    dataKeyId: parsed.dataKeyId,
    userId: parsed.userId,
    receivePrivate: parsed.receivePrivate ? b64urlToBytes(parsed.receivePrivate) : null,
    receivePublic: parsed.receivePublic ? b64urlToBytes(parsed.receivePublic) : null,
    receiveKeyId: parsed.receiveKeyId || null,
  };
}

// ---- IndexedDB（1件だけを置く） ----
function request(operation) {
  return new Promise((resolve, reject) => {
    operation.onsuccess = () => resolve(operation.result);
    operation.onerror = () => reject(operation.error);
  });
}

// 保存しようとする記録で、今の記録を置き換えてよいか。別の解除状態の、より新しい（後に発行された）記録は
// 置き換えない。古いタブの遅れた保存が、別のタブで新しく解除した記録を上書きしないようにするため。
export function shouldReplace(current, next) {
  if (!current || current.keySessionId === next.keySessionId) return true;
  return (Number(next.issuedAt) || 0) > (Number(current.issuedAt) || 0);
}

export function createIdbStore(indexedDB) {
  let opening = null;
  function open() {
    if (!opening) {
      opening = new Promise((resolve, reject) => {
        const opened = indexedDB.open(DB_NAME, 1);
        opened.onupgradeneeded = () => { opened.result.createObjectStore(STORE); };
        opened.onsuccess = () => resolve(opened.result);
        opened.onerror = () => reject(opened.error);
        opened.onblocked = () => reject(new Error("blocked"));
      }).catch((error) => { opening = null; throw error; });
    }
    return opening;
  }
  async function run(mode, work) {
    const db = await open();
    const transaction = db.transaction(STORE, mode);
    const done = new Promise((resolve, reject) => {
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error || new Error("aborted"));
    });
    const result = await work(transaction.objectStore(STORE));
    await done;
    return result;
  }
  return {
    available: true,
    get: () => run("readonly", (store) => request(store.get(SLOT))),
    // 読んで比べてから書くまでを1つのトランザクションで行う（ほかのタブの書き込みと混ざらない）。
    // 置き換えなかったときは false を返す。
    put: (record) => run("readwrite", async (store) => {
      const current = await request(store.get(SLOT));
      if (!shouldReplace(current, record)) return false;
      await request(store.put(record, SLOT));
      return true;
    }),
    // expectedId を渡したときは、その解除状態の記録だけを消す（別のタブが新しく保存した記録は残す）。
    remove: (expectedId) => run("readwrite", async (store) => {
      const current = await request(store.get(SLOT));
      if (!current) return false;
      if (expectedId !== undefined && current.keySessionId !== expectedId) return false;
      await request(store.delete(SLOT));
      return true;
    }),
  };
}

export const unavailableStore = {
  available: false,
  async get() { return null; },
  async put() { throw new Error("unavailable"); },
  async remove() { return false; },
};

// ---- 保存と復元 ----

// 解除に成功したときに呼ぶ。保存できたら true。できなければ false（メモリだけで続ける）。
// serverSecret（S）は、使い終わったら0で上書きする。
export async function persistVault(store, { keySession, serverSecret, vault }) {
  // 鍵の束は、待ち時間の前に（呼ばれた時点の鍵で）作る。待っている間にロックで鍵が0で上書きされても、
  // その値を保存しない。使い終わったら0で上書きする。
  let payload = null;
  try {
    if (!store.available) return false;
    payload = encodePayload(vault);
    const deviceKey = await createDeviceKey();
    const sealed = await sealSessionVault({
      payload,
      deviceKey,
      serverSecret,
      userId: vault.userId,
      keySessionId: keySession.id,
      dataKeyId: vault.dataKeyId,
    });
    await store.put({
      v: 1,
      keySessionId: keySession.id,
      userId: vault.userId,
      dataKeyId: vault.dataKeyId,
      deviceKey,
      innerNonce: sealed.innerNonce,
      outerNonce: sealed.outerNonce,
      ciphertext: sealed.ciphertext,
      absoluteExpiresAt: keySession.absoluteExpiresAt,
      issuedAt: keySession.issuedAt || 0,
    });
    return true;
  } catch (_error) {
    // CryptoKey を保存できない（DataCloneError）、容量不足、プライベートモードなど。
    return false;
  } finally {
    serverSecret?.fill?.(0);
    payload?.fill?.(0);
  }
}

// ページを開いたときに呼ぶ。開けたら { vault, keySession }、開けなければ null。
// fetchSecret(keySessionId) は、サーバーから S を受け取る（期限切れ・失効なら status 404/401/403 で失敗する）。
// blocked(id) が true の解除状態（このブラウザでロック済み）は、サーバーが有効と答えても戻さない。
export async function restoreVault(store, fetchSecret, now = Date.now(), { blocked = () => false } = {}) {
  if (!store.available) return null;
  let record;
  try { record = await store.get(); } catch (_error) { return null; }
  if (!record || record.v !== 1 || !record.deviceKey || typeof record.keySessionId !== "string") return null;
  if (typeof record.absoluteExpiresAt === "number" && record.absoluteExpiresAt <= now) {
    await store.remove(record.keySessionId).catch(() => {});
    return null;
  }
  if (blocked(record.keySessionId)) {
    // このブラウザでロックした解除状態（ロックの要求がサーバーに届かなかった場合を含む）。
    await store.remove(record.keySessionId).catch(() => {});
    return null;
  }
  let opened;
  try {
    opened = await fetchSecret(record.keySessionId);
  } catch (error) {
    // サーバーが「無い・切れた」と答えたときだけ記録を消す。通信の失敗では消さない（あとで開ける）。
    if ([401, 403, 404].includes(error?.status)) await store.remove(record.keySessionId).catch(() => {});
    return null;
  }
  const keySession = opened?.key_session;
  const secret = typeof keySession?.secret === "string" ? b64urlToBytes(keySession.secret) : null;
  try {
    if (!secret || keySession.id !== record.keySessionId || keySession.user_id !== record.userId
      || keySession.data_key_id !== record.dataKeyId) {
      await store.remove(record.keySessionId).catch(() => {});
      return null;
    }
    const payload = await openSessionVault({
      ciphertext: record.ciphertext,
      innerNonce: record.innerNonce,
      outerNonce: record.outerNonce,
      deviceKey: record.deviceKey,
      serverSecret: secret,
      userId: record.userId,
      keySessionId: record.keySessionId,
      dataKeyId: record.dataKeyId,
    });
    const vault = decodePayload(payload);
    payload.fill(0);
    if (vault.userId !== record.userId || vault.dataKeyId !== record.dataKeyId) {
      await store.remove(record.keySessionId).catch(() => {});
      return null;
    }
    return { vault, keySession: sessionTimes(keySession) };
  } catch (_error) {
    // 壊れた記録、別の端末鍵など。開けない記録は消す。
    await store.remove(record.keySessionId).catch(() => {});
    return null;
  } finally {
    secret?.fill(0);
  }
}

// サーバーの応答の期限を、ブラウザで比べやすい形（ミリ秒）にする。
export function sessionTimes(keySession, checkedAt = Date.now()) {
  return {
    id: keySession.id,
    idleExpiresAt: Date.parse(keySession.idle_expires_at),
    absoluteExpiresAt: Date.parse(keySession.absolute_expires_at),
    issuedAt: Date.parse(keySession.issued_at) || 0,
    checkedAt,
  };
}
