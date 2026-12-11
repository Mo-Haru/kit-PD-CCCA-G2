// 方式B′（端末鍵とサーバーの鍵片による二重の暗号化）の保存と復元。
import assert from "node:assert/strict";
import { bytesToB64url } from "../app/static/js/watashi/bytes.mjs";
import { createDeviceKey, openSessionVault, sealSessionVault } from "../app/static/js/watashi/crypto.mjs";
import {
  decodePayload, encodePayload, persistVault, restoreVault, sessionTimes, shouldReplace,
} from "../app/static/js/watashi/vault-session.mjs";

const random = (n) => crypto.getRandomValues(new Uint8Array(n));
const ids = { userId: "user-1", keySessionId: "ks-1", dataKeyId: "dk-1" };

// ---- 2層の暗号化：両方の鍵がそろったときだけ開ける ----
{
  const payload = random(80);
  const deviceKey = await createDeviceKey();
  assert.equal(deviceKey.extractable, false, "端末鍵は取り出し不可");
  await assert.rejects(crypto.subtle.exportKey("raw", deviceKey), "端末鍵の生の値は取り出せない");
  const serverSecret = random(32);
  const sealed = await sealSessionVault({ payload, deviceKey, serverSecret, ...ids });
  const opened = await openSessionVault({ ...sealed, deviceKey, serverSecret, ...ids });
  assert.deepEqual([...opened], [...payload]);
  // S が違う（サーバーの鍵片だけを知らない／古い鍵片）、D が違う（別の端末）では開けない。
  await assert.rejects(openSessionVault({ ...sealed, deviceKey, serverSecret: random(32), ...ids }));
  await assert.rejects(openSessionVault({ ...sealed, deviceKey: await createDeviceKey(), serverSecret, ...ids }));
  // 別の利用者・別の解除状態・別のデータ鍵の文脈では開けない（取り違え防止のAAD）。
  for (const changed of [{ userId: "user-2" }, { keySessionId: "ks-2" }, { dataKeyId: "dk-2" }]) {
    await assert.rejects(openSessionVault({ ...sealed, deviceKey, serverSecret, ...ids, ...changed }), JSON.stringify(changed));
  }
  // 暗号文の1ビットの改ざんでも開けない。
  const tampered = sealed.ciphertext.slice();
  tampered[5] ^= 1;
  await assert.rejects(openSessionVault({ ...sealed, ciphertext: tampered, deviceKey, serverSecret, ...ids }));
  await assert.rejects(sealSessionVault({ payload, deviceKey, serverSecret: random(16), ...ids }), "鍵片は32バイトだけ");
}

// ---- 鍵の束の形 ----
const vault = {
  storageKey: random(32), dataKeyId: "dk-1", userId: "user-1",
  receivePrivate: random(32), receivePublic: random(32), receiveKeyId: "recv-1",
};
{
  const decoded = decodePayload(encodePayload(vault));
  assert.deepEqual([...decoded.storageKey], [...vault.storageKey]);
  assert.deepEqual([...decoded.receivePrivate], [...vault.receivePrivate]);
  assert.equal(decoded.receiveKeyId, "recv-1");
  assert.throws(() => decodePayload(new TextEncoder().encode(JSON.stringify({ v: 2 }))));
}

// ---- 保存と復元（IndexedDB の代わりにメモリ） ----
function memoryStore() {
  let record = null;
  return {
    available: true,
    get record() { return record; },
    async get() { return record; },
    async put(value) { record = structuredClone(value); },
    async remove(expectedId) {
      if (!record || (expectedId !== undefined && record.keySessionId !== expectedId)) return false;
      record = null;
      return true;
    },
  };
}
const future = (ms) => new Date(Date.now() + ms).toISOString().replace(/\.\d{3}Z$/, "Z");
function serverView(secret, overrides = {}) {
  return {
    id: "ks-1", user_id: "user-1", data_key_id: "dk-1",
    idle_expires_at: future(15 * 60000), absolute_expires_at: future(4 * 3600000),
    secret: bytesToB64url(secret), ...overrides,
  };
}

{
  const store = memoryStore();
  const secret = random(32);
  const keySession = sessionTimes(serverView(secret));
  const secretCopy = secret.slice();
  assert.equal(await persistVault(store, { keySession, serverSecret: secret, vault }), true);
  assert.ok(secret.every((byte) => byte === 0), "使い終わった鍵片は0で上書きする");
  // 保存した記録に、生の鍵・鍵片・受信用秘密鍵が入っていない。
  const stored = store.record;
  assert.equal(stored.deviceKey.extractable, false);
  const flat = JSON.stringify(stored, (_key, value) => (value instanceof Uint8Array ? bytesToB64url(value) : value));
  for (const secretValue of [vault.storageKey, vault.receivePrivate, secretCopy]) {
    assert.ok(!flat.includes(bytesToB64url(secretValue)), "生の値を保存しない");
  }
  assert.deepEqual(Object.keys(stored).sort(),
    ["absoluteExpiresAt", "ciphertext", "dataKeyId", "deviceKey", "innerNonce", "issuedAt", "keySessionId", "outerNonce",
      "userId", "v"]);

  // サーバーが鍵片を返せば、パスキーなしで開ける。
  const calls = [];
  const restored = await restoreVault(store, async (id) => { calls.push(id); return { key_session: serverView(secretCopy) }; });
  assert.deepEqual(calls, ["ks-1"]);
  assert.deepEqual([...restored.vault.storageKey], [...vault.storageKey]);
  assert.equal(restored.keySession.id, "ks-1");

  // 通信の失敗では、記録を消さない（あとで開ける）。鍵は返さない。
  assert.equal(await restoreVault(store, async () => { throw new TypeError("Load failed"); }), null);
  assert.ok(store.record, "通信の失敗では消さない");

  // サーバーが「無い・切れた」と答えたら（失効・期限切れ・別のセッション）、記録を消す。
  for (const status of [404, 401, 403]) {
    await store.put(stored);
    const error = Object.assign(new Error("gone"), { status });
    assert.equal(await restoreVault(store, async () => { throw error; }), null);
    assert.equal(store.record, null, `status ${status}`);
  }

  // サーバーの答えが別の解除状態・別の利用者・別のデータ鍵・違う鍵片なら、開かずに消す。
  for (const overrides of [{ id: "ks-2" }, { user_id: "user-2" }, { data_key_id: "dk-2" }]) {
    await store.put(stored);
    assert.equal(await restoreVault(store, async () => ({ key_session: serverView(secretCopy, overrides) })), null);
    assert.equal(store.record, null, JSON.stringify(overrides));
  }
  await store.put(stored);
  assert.equal(await restoreVault(store, async () => ({ key_session: serverView(random(32)) })), null, "違う鍵片では開けない");
  assert.equal(store.record, null);

  // 解除から4時間を過ぎた記録は、サーバーに問い合わせずに消す。
  await store.put({ ...stored, absoluteExpiresAt: Date.now() - 1 });
  let asked = false;
  assert.equal(await restoreVault(store, async () => { asked = true; return {}; }), null);
  assert.equal(asked, false);
  assert.equal(store.record, null);
}

// ---- 消すときは、指定した解除状態の記録だけ（別のタブが新しく保存した記録は残す） ----
{
  const store = memoryStore();
  await store.put({ v: 1, keySessionId: "ks-new" });
  assert.equal(await store.remove("ks-old"), false);
  assert.equal(store.record.keySessionId, "ks-new");
  assert.equal(await store.remove(undefined), true, "ログアウトでは全部消す");
}

// ---- IndexedDB や CryptoKey を保存できない環境：保存せず、メモリだけで続ける ----
{
  const secret = random(32);
  const refusing = { available: true, async put() { throw Object.assign(new Error("clone"), { name: "DataCloneError" }); },
    async get() { return null; }, async remove() { return false; } };
  assert.equal(await persistVault(refusing, { keySession: sessionTimes(serverView(secret)), serverSecret: secret, vault }), false);
  assert.ok(secret.every((byte) => byte === 0), "保存できなくても鍵片は消す");
  const none = { available: false, async get() { return null; }, async put() { throw new Error("x"); }, async remove() { return false; } };
  assert.equal(await persistVault(none, { keySession: sessionTimes(serverView(random(32))), serverSecret: random(32), vault }), false);
  assert.equal(await restoreVault(none, async () => { throw new Error("呼ばれない"); }), null);
}

// ---- 古いタブの遅れた保存は、新しく発行された解除状態の記録を上書きしない ----
{
  assert.equal(shouldReplace(null, { keySessionId: "a", issuedAt: 1 }), true, "記録がなければ保存する");
  assert.equal(shouldReplace({ keySessionId: "a", issuedAt: 5 }, { keySessionId: "a", issuedAt: 5 }), true, "同じ解除状態は置き換える");
  assert.equal(shouldReplace({ keySessionId: "new", issuedAt: 20 }, { keySessionId: "old", issuedAt: 10 }), false,
    "後に発行された記録を、先に発行された記録で上書きしない");
  assert.equal(shouldReplace({ keySessionId: "old", issuedAt: 10 }, { keySessionId: "new", issuedAt: 20 }), true);
  assert.equal(shouldReplace({ keySessionId: "x" }, { keySessionId: "y", issuedAt: 1 }), true, "発行時刻のない古い形の記録は置き換える");
  assert.equal(sessionTimes(serverView(random(32), { issued_at: "2026-12-11T06:00:00.123Z" })).issuedAt,
    Date.parse("2026-12-11T06:00:00.123Z"));
}

// ---- このブラウザでロック済みの解除状態は、サーバーが有効と答えても戻さない ----
{
  const store = memoryStore();
  const secret = random(32);
  await persistVault(store, { keySession: sessionTimes(serverView(secret)), serverSecret: secret.slice(), vault });
  let asked = false;
  const blocked = await restoreVault(store, async () => { asked = true; return { key_session: serverView(secret) }; },
    Date.now(), { blocked: (id) => id === "ks-1" });
  assert.equal(blocked, null);
  assert.equal(asked, false, "サーバーに鍵片を求めない");
  assert.equal(store.record, null, "記録を消す");
}

console.log("Vault session passed");
