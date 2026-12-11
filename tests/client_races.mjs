// 方式B′の競合：ロック・ログアウト・新しい解除・IndexedDB への保存・状態の確認の失敗（レビューの指摘4・5）。
// 模擬のサーバー（fetch）と、時間を止められる保存先（IndexedDB の代わり）で確かめる。
import assert from "node:assert/strict";
import { b64urlToBytes, bytesToB64url } from "../app/static/js/watashi/bytes.mjs";
import { encryptDocument, wrapStorageKey } from "../app/static/js/watashi/crypto.mjs";
import { shouldReplace } from "../app/static/js/watashi/vault-session.mjs";

const random = (n) => crypto.getRandomValues(new Uint8Array(n));
const tick = () => new Promise((resolve) => setImmediate(resolve));
const settle = async (n = 20) => { for (let i = 0; i < n; i += 1) await tick(); };
globalThis.document = { cookie: "wn_csrf=token", querySelector() { return null; } };
// ロック済みの印（localStorage）。タブの間で共有される。
const shared = new Map();
globalThis.localStorage = {
  getItem: (key) => (shared.has(key) ? shared.get(key) : null),
  setItem: (key, value) => shared.set(key, String(value)),
  removeItem: (key) => shared.delete(key),
};

// ---- 鍵と既存の暗号文 ----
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
const answer = await encryptDocument({ storageKey, dataKeyId, userId, revision: 1, schema: 1,
  plaintext: new TextEncoder().encode(JSON.stringify({ schema: 1, items: { q1: { state: "answered", value: "回答" } } })) });

// ---- 模擬のサーバー ----
const server = { sessions: new Map(), sequence: 0, openCalls: 0, statusFails: false, openGate: null };
const future = (ms) => new Date(Date.now() + ms).toISOString().replace(/\.\d{3}Z$/, "Z");
const view = (id, withSecret) => ({
  id, user_id: userId, data_key_id: dataKeyId, idle_expires_at: future(15 * 60000), absolute_expires_at: future(4 * 3600000),
  // 後に発行した解除状態ほど新しい時刻（実際のサーバーと同じく、ミリ秒まで）。
  issued_at: new Date(1_800_000_000_000 + Number(id.split("-")[1])).toISOString(),
  ...(withSecret ? { secret: bytesToB64url(server.sessions.get(id).secret) } : {}),
});
globalThis.fetch = async (path, options = {}) => {
  const method = options.method || "GET";
  const body = options.body ? JSON.parse(options.body) : {};
  const reply = (status, payload) => new Response(JSON.stringify(payload), { status, headers: { "Content-Type": "application/json" } });
  if (path === "/api/v1/auth/unlock/options") {
    return reply(200, {
      public_key: { challenge: bytesToB64url(random(32)), rpId: "localhost" },
      envelope: { data_key_id: dataKeyId, kdf_salt: bytesToB64url(salt), wrapped_key: bytesToB64url(wrapped), nonce: bytesToB64url(wrapNonce) },
      key_bundle: null,
    });
  }
  if (path === "/api/v1/auth/session") {
    if (server.loggedOut) return reply(200, { authenticated: false });
    return reply(200, { authenticated: true, user_id: server.sessionUser || userId });
  }
  if (path === "/api/v1/auth/unlock/verify") {
    for (const row of server.sessions.values()) row.active = false;
    const id = `ks-${++server.sequence}`;
    server.sessions.set(id, { secret: random(32), active: true });
    return reply(200, { ok: true, key_session: view(id, true) });
  }
  if (path === "/api/v1/auth/key-session/open") {
    server.openCalls += 1;
    if (server.openGate) await server.openGate;
    const row = server.sessions.get(body.key_session_id);
    return row?.active ? reply(200, { key_session: view(body.key_session_id, true) }) : reply(404, { error: "key_session_unavailable" });
  }
  if (path === "/api/v1/auth/key-session/status") {
    if (server.statusFails) throw new TypeError("Load failed");
    if (server.statusHangs) return new Promise(() => {}); // 応答が来ない（中断にも応じない）
    const row = server.sessions.get(body.key_session_id);
    return reply(200, row?.active ? { active: true, key_session: view(body.key_session_id, false) } : { active: false });
  }
  if (path === "/api/v1/auth/key-session/lock") {
    if (server.lockFails) throw new TypeError("Load failed"); // keepalive の要求が届かなかった場合
    const row = server.sessions.get(body.key_session_id);
    if (row) row.active = false;
    return reply(200, { ok: true });
  }
  if (path === "/api/v1/auth/logout") {
    for (const row of server.sessions.values()) row.active = false;
    return reply(200, { ok: true });
  }
  if (path === "/api/v1/answers/current") {
    return reply(200, { revision: 1, document: { data_key_id: dataKeyId, revision: 1, schema_version: 1,
      nonce: bytesToB64url(answer.nonce), ciphertext: bytesToB64url(answer.ciphertext) } });
  }
  return reply(500, { error: "unexpected", message: `${method} ${path}` });
};

let getCalls = 0;
Object.defineProperty(globalThis, "navigator", { configurable: true, value: { credentials: {
  async get() {
    getCalls += 1;
    return {
      id: credentialId, rawId: b64urlToBytes(credentialId), type: "public-key",
      response: { clientDataJSON: new Uint8Array([1]), authenticatorData: new Uint8Array([2]), signature: new Uint8Array([3]), userHandle },
      getClientExtensionResults() { return { prf: { results: { first: prf } } }; },
    };
  },
  async create() { throw new Error("not used"); },
} } });

// 保存先：put を「書く直前」で止められる（IndexedDB の書き込みが遅い・後から完了する場合）。
let record = null;
let putGate = null;
let putStarted = 0;
let removeHangs = false;
const store = {
  available: true,
  async get() { return record; },
  // 実際の保存先（createIdbStore）と同じく、後に発行された別の解除状態の記録は上書きしない。
  async put(value) {
    putStarted += 1;
    if (putGate) await putGate;
    if (!shouldReplace(record, value)) return false;
    record = structuredClone(value);
    return true;
  },
  async remove(expectedId) {
    if (removeHangs) return new Promise(() => {}); // IndexedDB が応答しない
    if (!record || (expectedId !== undefined && record.keySessionId !== expectedId)) return false;
    record = null;
    return true;
  },
};
let pageNumber = 0;
async function openPage() {
  const page = await import(`../app/static/js/watashi/client.mjs?races=${++pageNumber}`);
  page.setVaultStoreForTest(store);
  return page;
}
function gate() {
  let open;
  const promise = new Promise((resolve) => { open = resolve; });
  return { promise, open };
}

// R1. 保存（put）の途中でログアウト：書き込みが後から終わっても、記録は残らない。
{
  const page = await openPage();
  const held = gate();
  putGate = held.promise;
  const unlocking = page.unlock();
  while (putStarted === 0) await tick();
  // ログアウトを始める（remove は、止まっている put の後に行われるので、ここではまだ終わらない）。
  const loggingOut = page.logout();
  await settle(5);
  held.open();
  putGate = null;
  await loggingOut;
  await unlocking.catch(() => {});
  await settle();
  assert.equal(record, null, "ログアウトの後に、遅れて書かれた記録が残らない");
  assert.equal(page.getUnlockState().unlocked, false);
}

// R2. 保存の途中でロック（このタブ）：同じく、記録は残らない。サーバーの鍵片も消える。
{
  const page = await openPage();
  const held = gate();
  putGate = held.promise;
  putStarted = 0;
  const unlocking = page.unlock();
  while (putStarted === 0) await tick();
  const id = `ks-${server.sequence}`;
  const locking = page.lockVault("manual", { reloadPage: false });
  await settle(5);
  held.open();
  putGate = null;
  await locking;
  await unlocking.catch(() => {});
  await settle();
  assert.equal(record, null, "ロックの後に、遅れて書かれた記録が残らない");
  assert.equal(server.sessions.get(id).active, false);
}

// R3. 同じページで復元を同時に2回（ページの初期化と「解除」の押下）：サーバーへの取得は1回、鍵の置き直しもない。
{
  const writer = await openPage();
  await writer.unlock();
  const page = await openPage();
  const opensBefore = server.openCalls;
  const [first, second] = [page.restoreUnlock(), page.restoreUnlock()];
  assert.equal(first, second, "進行中の復元を共有する");
  assert.deepEqual(await Promise.all([first, second]), [true, true]);
  assert.equal(server.openCalls - opensBefore, 1);
  // 鍵を使う処理が、置き直しによる「世代の変化」で失敗しない。
  assert.equal((await page.loadAnswerDocument()).document.items.q1.value, "回答");
}

// R4. 復元の途中でログアウト：遅れて届いた鍵片で、鍵を置かない。
{
  const writer = await openPage();
  await writer.unlock();
  const page = await openPage();
  const held = gate();
  server.openGate = held.promise;
  const restoring = page.restoreUnlock();
  await settle(5);
  await page.logout();
  server.openGate = null;
  held.open();
  assert.equal(await restoring, false);
  assert.equal(page.getUnlockState().unlocked, false);
  assert.equal(record, null);
}

// R5. ロックと新しい解除：ロックした古い解除状態の後で、新しく解除した記録は消えない。
{
  const oldTab = await openPage();
  await oldTab.unlock();
  const oldId = record.keySessionId;
  const newTab = await openPage();
  // 新しいタブは、パスキーで解除し直す（サーバーは古い鍵片を置き換え、記録も新しいものになる）。
  await newTab.lockVault("manual", { notifyServer: false, broadcast: false, reloadPage: false });
  server.sessions.get(oldId).active = false;
  record = null;
  await newTab.unlock();
  const newId = record.keySessionId;
  assert.notEqual(newId, oldId);
  // 古いタブのロック（サーバーへの要求も、その古いIDだけ）。
  await oldTab.lockVault("expired", { reloadPage: false });
  await settle();
  assert.equal(record?.keySessionId, newId, "古いタブのロックで、新しい記録を消さない");
  assert.equal(server.sessions.get(newId).active, true, "古いタブのロックで、新しい鍵片を消さない");
}

// R6. 状態の確認に失敗（通信の失敗）：解除が有効と見なさず、鍵を捨てて処理を断る。保存した記録は残し、
//     通信が戻れば、パスキーの確認なしで戻せる。
{
  const page = await openPage();
  await page.unlock();
  const gets = getCalls;
  await new Promise((resolve) => setTimeout(resolve, 5100)); // 直前の確認から5秒を過ぎる
  server.statusFails = true;
  await assert.rejects(page.loadAnswerDocument());
  assert.equal(page.getUnlockState().unlocked, false, "確認できないときは、鍵を使える状態にしない");
  assert.ok(record, "保存した解除状態は残す");
  server.statusFails = false;
  assert.equal(await page.restoreUnlock(), true);
  assert.equal(getCalls, gets, "通信が戻れば、パスキーの確認なしで戻せる");
  assert.equal((await page.loadAnswerDocument()).document.items.q1.value, "回答");
}

// R7. 状態の確認の応答が壊れている：有効と見なさない。
{
  const page = await openPage();
  await page.unlock();
  await new Promise((resolve) => setTimeout(resolve, 5100));
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (path, options) => (path === "/api/v1/auth/key-session/status"
    ? new Response(JSON.stringify({ active: "yes" }), { status: 200 })
    : realFetch(path, options));
  await assert.rejects(page.loadAnswerDocument(), (error) => error.code === "reauth_required");
  globalThis.fetch = realFetch;
  assert.equal(page.getUnlockState().unlocked, false);
}

// R8. 別のタブの、古い解除状態の遅れた保存は、新しく発行された解除状態の記録を上書きしない。
{
  shared.clear();
  record = null;
  const oldTab = await openPage();
  const held = gate();
  putGate = held.promise;
  putStarted = 0;
  const oldUnlock = oldTab.unlock(); // 古い解除状態。保存（put）が止まる
  while (putStarted === 0) await tick();
  putGate = null; // 新しいタブの保存は止めない
  const newTab = await openPage();
  await newTab.lockVault("manual", { notifyServer: false, broadcast: false, reloadPage: false });
  await newTab.unlock(); // 後に発行された解除状態
  const newId = record.keySessionId;
  held.open(); // 古いタブの保存が、遅れて書かれようとする
  await oldUnlock.catch(() => {});
  await settle();
  assert.equal(record.keySessionId, newId, "新しい記録は上書きされない");
}

// R9. IndexedDB が応答しなくても、ロックは終わり（鍵を捨て）、ロックの要求が届かなくても、このブラウザでは戻さない。
{
  shared.clear();
  record = null;
  const page = await openPage();
  await page.unlock();
  const id = record.keySessionId;
  removeHangs = true;
  server.lockFails = true;
  const started = Date.now();
  await page.lockVault("manual", { reloadPage: false });
  assert.ok(Date.now() - started < 3000, "IndexedDB を待ち続けない");
  assert.equal(page.getUnlockState().unlocked, false, "鍵は先に捨てる");
  removeHangs = false;
  server.lockFails = false;
  assert.ok(record && record.keySessionId === id, "IndexedDB の記録は消えずに残った");
  assert.equal(server.sessions.get(id).active, true, "サーバーの鍵片も、まだ有効（要求が届かなかった）");
  const later = await openPage();
  const gets = getCalls;
  await new Promise((resolve) => setTimeout(resolve, 3100)); // 止まった処理の打ち切りを待つ
  assert.equal(await later.restoreUnlock(), false, "ロック済みの解除状態は、サーバーが有効でも戻さない");
  assert.equal(getCalls, gets);
  await settle();
  assert.equal(record, null, "記録を消す");
  assert.equal(server.sessions.get(id).active, false, "ロックの要求を送り直す");
}

// R10. 状態の確認の通信が終わらない：時間切れ（8秒）で「確かめられなかった」として鍵を捨て、処理を断る。
{
  shared.clear();
  record = null;
  const page = await openPage();
  await page.unlock();
  await new Promise((resolve) => setTimeout(resolve, 5100)); // 直前の確認から5秒を過ぎる
  server.statusHangs = true;
  const started = Date.now();
  await assert.rejects(page.loadAnswerDocument());
  server.statusHangs = false;
  const waited = Date.now() - started;
  assert.ok(waited >= 7500 && waited < 12000, `時間切れで打ち切る（${waited}ms）`);
  assert.equal(page.getUnlockState().unlocked, false, "応答が来ないまま鍵を使える状態にしない");
  assert.ok(record, "保存した解除状態は残す（サーバーが有効と答えれば、あとで戻せる）");
  assert.equal(await page.restoreUnlock(), true);
}

// R11. localStorage が使えない：ロック済みの印を残せないので、解除状態を保存しない（メモリだけで鍵を持つ）。
{
  shared.clear();
  record = null;
  const saved = globalThis.localStorage;
  globalThis.localStorage = { getItem() { throw new Error("denied"); }, setItem() { throw new Error("denied"); }, removeItem() {} };
  const page = await openPage();
  await page.unlock();
  await settle();
  assert.equal(page.getUnlockState().unlocked, true, "このページでは使える");
  assert.equal(record, null, "保存しない");
  const next = await openPage();
  assert.equal(await next.restoreUnlock(), false, "画面を移ったら、もう一度解除が要る");
  globalThis.localStorage = saved;
}

// R12. 保存したあとで印が書けなくなった（容量不足など）：ロックでは、このブラウザの記録を全部消す。
//      印が読めないときは、記録が残っていても戻さない（安全側）。
{
  shared.clear();
  record = null;
  const page = await openPage();
  await page.unlock();
  const id = record.keySessionId;
  const saved = globalThis.localStorage;
  globalThis.localStorage = { getItem: saved.getItem, setItem() { throw new Error("quota"); }, removeItem: saved.removeItem };
  server.lockFails = true;
  await page.lockVault("manual", { reloadPage: false });
  server.lockFails = false;
  globalThis.localStorage = saved;
  assert.equal(record, null, "印を残せなかったので、記録を全部消した");
  assert.equal(server.sessions.get(id).active, true, "ロックの要求は届かなかった");
  // 記録が残っていて、印が読めない場合も戻さない。
  record = null;
  const writer = await openPage();
  await writer.unlock();
  globalThis.localStorage = { getItem() { throw new Error("denied"); }, setItem() { throw new Error("denied"); }, removeItem() {} };
  const reader = await openPage();
  assert.equal(await reader.restoreUnlock(), false, "印を読めないときは戻さない");
  globalThis.localStorage = saved;
}

// R13. サーバー側だけでログインが切れた（タブ間の知らせが届かない）：ログイン状態の確認で未ログインと分かったら、
//      このページの鍵を捨てる（回答の画面は、保存の前にこの確認をする。PR #19 のやり直しで平文を残さない）。
for (const change of [{ loggedOut: true }, { sessionUser: "someone-else" }]) {
  shared.clear();
  record = null;
  const page = await openPage();
  await page.unlock();
  Object.assign(server, change);
  const session = await page.api("/api/v1/auth/session");
  server.loggedOut = false;
  server.sessionUser = null;
  assert.equal(page.getUnlockState().unlocked, false, `${JSON.stringify(change)}：鍵を捨てる`);
  assert.equal(record, null, "保存した解除状態も消す");
  assert.ok(session, "確認の結果は、そのまま返す");
}

console.log("Client races passed");
