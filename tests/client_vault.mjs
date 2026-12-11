// client.mjs と方式B′：画面を移っても再認証しない、期限・ロック・競合、操作専用の再認証。
// 模擬のサーバー（fetch）と、メモリの保存先（IndexedDB の代わり）で確かめる。
import assert from "node:assert/strict";
import { b64urlToBytes, bytesToB64url } from "../app/static/js/watashi/bytes.mjs";
import { encryptBundle, encryptDocument, generateHpkeKeyPair, wrapStorageKey } from "../app/static/js/watashi/crypto.mjs";

const random = (n) => crypto.getRandomValues(new Uint8Array(n));
globalThis.document = { cookie: "wn_csrf=token", querySelector() { return null; } };
// ロック済みの印を残す localStorage（これが使えない環境では、解除状態を保存しない）。
const localData = new Map();
globalThis.localStorage = {
  getItem: (key) => (localData.has(key) ? localData.get(key) : null),
  setItem: (key, value) => localData.set(key, String(value)),
  removeItem: (key) => localData.delete(key),
};

// ---- 鍵と、すでに保存されている暗号文（既存の利用者のデータ） ----
const storageKey = random(32);
const prf = random(32);
const salt = random(32);
const wrapNonce = random(12);
const userHandle = random(32);
const credentialId = bytesToB64url(random(16));
const dataKeyId = "data-key-1";
const userId = "user-1";
const wrapped = await wrapStorageKey({
  prfOutput: prf, kdfSalt: salt, storageKey, nonce: wrapNonce,
  userHandleB64: bytesToB64url(userHandle), credentialIdB64: credentialId, dataKeyId,
});
const receive = await generateHpkeKeyPair();
const bundle = await encryptBundle({ storageKey, dataKeyId, revision: 1, plaintext: new TextEncoder().encode(JSON.stringify({
  v: 1, receive: { publicKey: bytesToB64url(receive.publicKey), privateKey: bytesToB64url(receive.privateKey) },
})) });
const answer = await encryptDocument({ storageKey, dataKeyId, userId, revision: 1, schema: 1,
  plaintext: new TextEncoder().encode(JSON.stringify({ schema: 1, items: { q1: { state: "answered", value: "回答" } } })) });

// ---- 模擬のサーバー ----
const server = {
  sessions: new Map(), // id -> { secret, active }
  sequence: 0,
  statusCalls: 0,
  openCalls: 0,
  lockCalls: 0,
  answerDelay: null,
  stepUpBodies: [],
};
const future = (ms) => new Date(Date.now() + ms).toISOString().replace(/\.\d{3}Z$/, "Z");
function view(id, withSecret, absoluteMs = 4 * 3600000) {
  const row = server.sessions.get(id);
  const body = { id, user_id: userId, data_key_id: dataKeyId, idle_expires_at: future(15 * 60000),
    absolute_expires_at: future(absoluteMs) };
  if (withSecret) body.secret = bytesToB64url(row.secret);
  return body;
}
globalThis.fetch = async (path, options = {}) => {
  const method = options.method || "GET";
  const body = options.body ? JSON.parse(options.body) : {};
  const reply = (status, payload) => new Response(JSON.stringify(payload), { status, headers: { "Content-Type": "application/json" } });
  if (path === "/api/v1/auth/unlock/options") {
    return reply(200, {
      public_key: { challenge: bytesToB64url(random(32)), rpId: "localhost" },
      envelope: { data_key_id: dataKeyId, kdf_salt: bytesToB64url(salt), wrapped_key: bytesToB64url(wrapped), nonce: bytesToB64url(wrapNonce) },
      key_bundle: { revision: 1, nonce: bytesToB64url(bundle.nonce), ciphertext: bytesToB64url(bundle.ciphertext) },
    });
  }
  if (path === "/api/v1/auth/session") return reply(200, { authenticated: true, user_id: userId });
  if (path === "/api/v1/auth/unlock/verify") {
    for (const row of server.sessions.values()) row.active = false; // 新しい解除で、前の鍵片は消える
    const id = `ks-${++server.sequence}`;
    server.sessions.set(id, { secret: random(32), active: true });
    return reply(200, { ok: true, key_session: view(id, true) });
  }
  if (path === `/api/v1/encryption-keys/${userId}`) return reply(200, { keys: [{ id: "recv-1", status: "active" }] });
  if (path === "/api/v1/auth/key-session/open") {
    server.openCalls += 1;
    const row = server.sessions.get(body.key_session_id);
    if (!row?.active) return reply(404, { error: "key_session_unavailable", message: "切れました" });
    return reply(200, { key_session: view(body.key_session_id, true) });
  }
  if (path === "/api/v1/auth/key-session/status") {
    server.statusCalls += 1;
    const row = server.sessions.get(body.key_session_id);
    return reply(200, row?.active ? { active: true, key_session: view(body.key_session_id, false) } : { active: false });
  }
  if (path === "/api/v1/auth/key-session/lock") {
    // 実際のサーバーと同じく、指定した解除状態だけを消す。
    server.lockCalls += 1;
    server.lockBodies = [...(server.lockBodies || []), { body, keepalive: Boolean(options.keepalive) }];
    const row = server.sessions.get(body.key_session_id);
    if (row) row.active = false;
    return reply(200, { ok: true });
  }
  if (path === "/api/v1/auth/logout") return reply(200, { ok: true });
  if (path === "/api/v1/answers/current" && method === "GET") {
    if (server.answerDelay) await server.answerDelay;
    return reply(200, { revision: 1, document: { data_key_id: dataKeyId, revision: 1, schema_version: 1,
      nonce: bytesToB64url(answer.nonce), ciphertext: bytesToB64url(answer.ciphertext) } });
  }
  if (path === "/api/v1/answers/current" && method === "PUT") {
    const active = [...server.sessions.values()].some((row) => row.active);
    if (!active) return reply(403, { error: "reauth_required", message: "鍵の解除が切れました。" });
    return reply(200, { revision: body.expected_revision + 1 });
  }
  if (path === "/api/v1/auth/step-up/options") {
    server.stepUpBodies.push(body);
    return reply(200, { public_key: { challenge: bytesToB64url(random(32)), rpId: "localhost" } });
  }
  if (path === "/api/v1/family/shares/s1/expiry") {
    if (!body.step_up) return reply(403, { error: "step_up_required", message: "本人確認が必要です。", operation: "extend_share", target: "s1" });
    return reply(200, { share: { id: "s1", expires_at: body.expires_at }, received_step_up: Boolean(body.step_up.credential) });
  }
  return reply(500, { error: "unexpected", message: `${method} ${path}` });
};

// ---- パスキー（模擬） ----
let getCalls = 0;
let nextGet = null;
function assertion() {
  return {
    id: credentialId, rawId: b64urlToBytes(credentialId), type: "public-key",
    response: { clientDataJSON: new Uint8Array([1]), authenticatorData: new Uint8Array([2]), signature: new Uint8Array([3]), userHandle },
    getClientExtensionResults() { return { prf: { results: { first: prf } } }; },
  };
}
Object.defineProperty(globalThis, "navigator", { configurable: true, value: { credentials: {
  async get() { getCalls += 1; if (nextGet) { const next = nextGet; nextGet = null; return next(); } return assertion(); },
  async create() { throw new Error("not used"); },
} } });

// 保存先（IndexedDB の代わり）。ページを移っても残る。
let record = null;
const store = {
  available: true,
  async get() { return record; },
  async put(value) { record = structuredClone(value); },
  async remove(expectedId) {
    if (!record || (expectedId !== undefined && record.keySessionId !== expectedId)) return false;
    record = null;
    return true;
  },
};
// ページを開くたびに、client.mjs を新しく読み込む（メモリの鍵は前のページから引き継がれない）。
let pageNumber = 0;
async function openPage() {
  const page = await import(`../app/static/js/watashi/client.mjs?page=${++pageNumber}`);
  page.setVaultStoreForTest(store);
  return page;
}

// 1. 解除すると、二重に暗号化した解除状態を保存する。生の鍵は保存しない。
const first = await openPage();
await first.unlock();
assert.equal(getCalls, 1);
assert.ok(record && record.keySessionId === "ks-1");
const flat = JSON.stringify(record, (_k, value) => (value instanceof Uint8Array ? bytesToB64url(value) : value));
for (const secret of [storageKey, receive.privateKey, prf]) assert.ok(!flat.includes(bytesToB64url(secret)));
const loaded = await first.loadAnswerDocument();
assert.equal(loaded.document.items.q1.value, "回答", "既存の暗号化済みの回答を、今までどおり復号できる");

// 2. 別の画面へ移る：パスキーの確認なしで鍵を戻し、回答を読める。
const second = await openPage();
assert.equal(second.getUnlockState().unlocked, false, "新しいページのメモリには鍵がない");
assert.equal(await second.restoreUnlock(), true);
assert.equal(getCalls, 1, "画面を移っても、パスキーの確認を出さない");
assert.equal((await second.loadAnswerDocument()).document.items.q1.value, "回答");
// unlock() も、戻せるときはパスキーの確認を出さない。
const third = await openPage();
await third.unlock();
assert.equal(getCalls, 1);
assert.equal(third.getUnlockState().unlocked, true);

// 3. 鍵片が失効・期限切れ（サーバーが404）なら戻さず、保存した記録を消す。
server.sessions.get("ks-1").active = false;
const expired = await openPage();
assert.equal(await expired.restoreUnlock(), false);
assert.equal(record, null);
assert.equal(expired.getUnlockState().unlocked, false);

// 4. 復号の直前に解除の状態を確かめる。切れていたら、復号せずにロックし、鍵を捨てる。
const fourth = await openPage();
await fourth.unlock(); // パスキーで解除し直す（ks-2）
assert.equal(getCalls, 2);
const keyBefore = fourth.unlockedKeyMaterial().storageKey;
server.sessions.get("ks-2").active = false; // 無操作15分などでサーバーが消した
await new Promise((resolve) => setTimeout(resolve, 5100)); // 直前の確認から5秒を過ぎる
await assert.rejects(fourth.loadAnswerDocument(), (error) => error.code === "reauth_required");
assert.equal(fourth.getUnlockState().unlocked, false);
assert.equal(record, null, "切れた解除状態の記録も消す");
assert.ok(keyBefore.some((byte) => byte !== 0), "渡した鍵の複製は、呼び出し側のもの");

// 5. ロックの後に遅れて届いた復号の結果は使わない。
const fifth = await openPage();
await fifth.unlock();
const fifthId = record.keySessionId;
let release;
server.answerDelay = new Promise((resolve) => { release = resolve; });
const late = fifth.loadAnswerDocument();
await new Promise((resolve) => setTimeout(resolve, 20));
await fifth.lockVault("manual", { reloadPage: false });
release();
server.answerDelay = null;
await assert.rejects(late, (error) => error.code === "reauth_required", "ロック後に届いた回答は返さない");
assert.equal(server.lockCalls, 1, "サーバーの鍵片も消す");
assert.deepEqual(server.lockBodies.at(-1), { body: { key_session_id: fifthId }, keepalive: true },
  "消すのは、この解除状態の鍵片だけ。読み込み直しても届くよう keepalive で送る");
assert.equal(record, null);

// 6. ロックの通知を受け損ねた古いタブ：サーバーが断った保存（403 reauth_required）で、鍵を捨てる。
const sixth = await openPage();
await sixth.unlock();
for (const row of server.sessions.values()) row.active = false; // 別のタブがロックした
await assert.rejects(sixth.saveAnswerDocument({}, 1), (error) => error.code === "reauth_required");
assert.equal(sixth.getUnlockState().unlocked, false);

// 7. 別のタブが新しく解除した記録は、古いタブのロックで消さない。
const tabA = await openPage();
await tabA.unlock(); // 記録 ks-A
const tabB = await openPage();
nextGet = null;
// 鍵を持っていないページのロックでは、ほかのタブの記録を消さない。
await tabB.lockVault("manual", { notifyServer: false, broadcast: false, reloadPage: false });
assert.ok(record, "IDを持たないページのロックで、記録を消さない");
server.sessions.get(record.keySessionId).active = false;
record = null;
await tabB.unlock(); // パスキーで解除（記録 ks-B）
const newer = record.keySessionId;
await tabA.lockVault("expired", { notifyServer: false, broadcast: false, reloadPage: false });
assert.equal(record?.keySessionId, newer, "古い解除状態のロックで、新しい記録を消さない");

// 8. ログアウト：このブラウザの解除状態をすべて消し、メモリの鍵を0で上書きする。
const eighth = await openPage();
await eighth.unlock();
const held = eighth.unlockedKeyMaterial();
await eighth.logout();
assert.equal(record, null);
assert.equal(eighth.getUnlockState().unlocked, false);
assert.equal(eighth.unlockedKeyMaterial(), null);
assert.ok(held.storageKey.some((byte) => byte !== 0), "複製は残るが、client の鍵は捨てた");

// 9. 操作専用の再認証：サーバーが求めたら、その操作・対象・同じ本文で本人確認して送り直す。
const ninth = await openPage();
const before = getCalls;
const result = await ninth.postWithStepUp("/api/v1/family/shares/s1/expiry", { expires_at: "2027-01-01T00:00:00Z" });
assert.equal(result.received_step_up, true);
assert.equal(getCalls, before + 1, "本人確認は1回");
assert.deepEqual(server.stepUpBodies.at(-1), {
  operation: "extend_share", target: "s1", params: { expires_at: "2027-01-01T00:00:00Z" },
});
// 本人確認を取り消したら、送り直さない。
nextGet = async () => { throw Object.assign(new Error("cancel"), { name: "NotAllowedError" }); };
await assert.rejects(ninth.postWithStepUp("/api/v1/family/shares/s1/expiry", { expires_at: "2027-01-02T00:00:00Z" }),
  (error) => error.name === "NotAllowedError");

console.log("Client vault passed");
