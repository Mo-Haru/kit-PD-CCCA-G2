// IndexedDB が使えないブラウザでも、ライフサイクルの管理が働くこと（レビューの指摘2）と、
// 状態の確認に失敗したら表示・操作を続けないこと（指摘4）。
// http(s) のページを模した環境（window・document・location・BroadcastChannel・タイマー）で、
// IndexedDB を用意せずに client.mjs を読み込む。
import assert from "node:assert/strict";
import { b64urlToBytes, bytesToB64url } from "../app/static/js/watashi/bytes.mjs";
import { wrapStorageKey } from "../app/static/js/watashi/crypto.mjs";

const random = (n) => crypto.getRandomValues(new Uint8Array(n));
const tick = () => new Promise((resolve) => setImmediate(resolve));
const settle = async (n = 30) => { for (let i = 0; i < n; i += 1) await tick(); };

// ---- ブラウザの模擬（IndexedDB なし） ----
const listeners = { doc: {}, win: {} };
const on = (bag) => (type, callback) => { (bag[type] ||= []).push(callback); };
const fire = (bag, type, event) => Promise.all((bag[type] || []).map((callback) => callback(event)));
function element() {
  return {
    hidden: true, textContent: "", dataset: {}, children: [], attributes: {}, className: "", id: "",
    listeners: {}, classList: { toggle() {} },
    addEventListener(type, callback) { this.listeners[type] = callback; },
    setAttribute(name, value) { this.attributes[name] = value; },
    replaceChildren(...nodes) { this.children = nodes; },
    prepend(node) { this.children.unshift(node); },
  };
}
const nodes = { "#main": element(), "#site-alert": element(), "#site-alert-text": element(), "#site-alert-close": element() };
const doc = {
  cookie: "wn_csrf=token",
  readyState: "complete",
  visibilityState: "visible",
  addEventListener: on(listeners.doc),
  querySelector: (selector) => nodes[selector] || null,
  createElement: () => element(),
};
globalThis.document = doc;
globalThis.window = { addEventListener: on(listeners.win) };
let reloads = 0;
globalThis.location = { protocol: "https:", origin: "https://acp.test", pathname: "/note", reload() { reloads += 1; } };
function memoryStorage() {
  const data = new Map();
  return { getItem: (k) => (data.has(k) ? data.get(k) : null), setItem: (k, v) => data.set(k, String(v)), removeItem: (k) => data.delete(k) };
}
globalThis.sessionStorage = memoryStorage();
globalThis.localStorage = memoryStorage();
delete globalThis.indexedDB;
const channels = [];
const posted = [];
globalThis.BroadcastChannel = class {
  constructor(name) { this.name = name; this.onmessage = null; channels.push(this); }
  postMessage(message) { posted.push(message); }
};
// タイマーは試験が進める。
const timers = new Map();
let timerSeq = 0;
globalThis.setTimeout = (callback, delay) => { timerSeq += 1; timers.set(timerSeq, { callback, delay }); return timerSeq; };
globalThis.clearTimeout = (id) => { timers.delete(id); };
async function runTimers() {
  const pending = [...timers.entries()];
  timers.clear();
  for (const [, { callback }] of pending) await callback();
  await settle();
}

// ---- 鍵と模擬のサーバー ----
const prf = random(32);
const salt = random(32);
const wrapNonce = random(12);
const userHandle = random(32);
const credentialId = bytesToB64url(random(16));
const dataKeyId = "data-key-1";
const wrapped = await wrapStorageKey({
  prfOutput: prf, kdfSalt: salt, storageKey: random(32), nonce: wrapNonce,
  userHandleB64: bytesToB64url(userHandle), credentialIdB64: credentialId, dataKeyId,
});
const server = { sessions: new Map(), sequence: 0, activity: 0, status: 0, statusFails: false, idleMs: 15 * 60000, absoluteMs: 4 * 3600000, lockBodies: [] };
const future = (ms) => new Date(Date.now() + ms).toISOString().replace(/\.\d{3}Z$/, "Z");
const view = (id, withSecret) => ({
  id, user_id: "user-1", data_key_id: dataKeyId,
  idle_expires_at: future(server.idleMs), absolute_expires_at: future(server.absoluteMs),
  ...(withSecret ? { secret: bytesToB64url(random(32)) } : {}),
});
let diagnostics = 0;
globalThis.fetch = async (path, options = {}) => {
  const body = options.body ? JSON.parse(options.body) : {};
  const reply = (status, payload) => new Response(JSON.stringify(payload), { status, headers: { "Content-Type": "application/json" } });
  if (path === "/api/v1/diagnostics/client-events") { diagnostics += 1; return reply(202, { ok: true }); }
  if (path === "/api/v1/auth/unlock/options") {
    return reply(200, {
      public_key: { challenge: bytesToB64url(random(32)), rpId: "acp.test" },
      envelope: { data_key_id: dataKeyId, kdf_salt: bytesToB64url(salt), wrapped_key: bytesToB64url(wrapped), nonce: bytesToB64url(wrapNonce) },
      key_bundle: null,
    });
  }
  if (path === "/api/v1/auth/session") return reply(200, { authenticated: true, user_id: "user-1" });
  if (path === "/api/v1/auth/unlock/verify") {
    const id = `ks-${++server.sequence}`;
    server.sessions.set(id, { active: true });
    return reply(200, { ok: true, key_session: view(id, true) });
  }
  if (path === "/api/v1/auth/key-session/status") {
    server.status += 1;
    if (server.statusFails) throw new TypeError("Load failed");
    return reply(200, server.sessions.get(body.key_session_id)?.active ? { active: true, key_session: view(body.key_session_id) } : { active: false });
  }
  if (path === "/api/v1/auth/key-session/activity") {
    server.activity += 1;
    return reply(200, server.sessions.get(body.key_session_id)?.active ? { active: true, key_session: view(body.key_session_id) } : { active: false });
  }
  if (path === "/api/v1/auth/key-session/lock") {
    server.lockBodies.push({ body, keepalive: Boolean(options.keepalive) });
    const row = server.sessions.get(body.key_session_id);
    if (row) row.active = false;
    return reply(200, { ok: true });
  }
  return reply(500, { error: "unexpected", message: path });
};
Object.defineProperty(globalThis, "navigator", { configurable: true, value: {
  userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15",
  credentials: {
    async get() {
      return {
        id: credentialId, rawId: b64urlToBytes(credentialId), type: "public-key",
        response: { clientDataJSON: new Uint8Array([1]), authenticatorData: new Uint8Array([2]), signature: new Uint8Array([3]), userHandle },
        getClientExtensionResults() { return { prf: { results: { first: prf } } }; },
      };
    },
    async create() { throw new Error("not used"); },
  },
} });

// ページを開くたびに client.mjs を新しく読み込む（前のページの登録は、鍵がないので反応しない）。
let pageNumber = 0;
async function openPage({ keepTombstones = false } = {}) {
  reloads = 0;
  timers.clear();
  // 前の場面のロック済みの印は、その場面の確認が終わったら消す（送り直しの要求が、次の場面の件数に混ざらないように）。
  if (!keepTombstones) globalThis.localStorage.removeItem("watashi-vault-locked");
  const page = await import(`../app/static/js/watashi/client.mjs?lifecycle=${++pageNumber}`);
  return { page, channel: channels.at(-1) };
}
const currentId = () => `ks-${server.sequence}`;

// L1. IndexedDB がなくても、解除した鍵にはロックのタイマーが付く（保存はしない）。
{
  const { page } = await openPage();
  await page.unlock();
  await settle();
  assert.equal(page.getUnlockState().unlocked, true);
  assert.equal(await page.restoreUnlock(), true, "メモリの鍵は、このページでは使える");
  assert.equal(timers.size, 1, "無操作・4時間のロックのタイマーが付く");
  const [{ delay }] = [...timers.values()];
  assert.ok(delay > 13 * 60000 && delay <= 14 * 60000, `ロックの1分前に確かめる（${delay}ms）`);
  assert.ok(diagnostics >= 1, "保存できなかったことを診断記録に残す");

  // L2. 利用者の操作だけを知らせる（自動のイベントは知らせない）。
  await fire(listeners.doc, "pointerdown", { isTrusted: false });
  await settle();
  assert.equal(server.activity, 0, "スクリプトが作ったイベントでは延ばさない");
  await fire(listeners.doc, "pointerdown", { isTrusted: true });
  await settle();
  assert.equal(server.activity, 1, "利用者の操作で知らせる");
  await fire(listeners.doc, "keydown", { isTrusted: true });
  await settle();
  assert.equal(server.activity, 1, "60秒に1回まで");

  // L3. 期限の時刻のタイマー：サーバーが切れたと答えたら、鍵を捨て、表示を消して読み込み直す。
  server.sessions.get(currentId()).active = false;
  await runTimers();
  assert.equal(page.getUnlockState().unlocked, false);
  assert.equal(reloads, 1, "表示を消して読み込み直す");
  assert.equal(nodes["#main"].children[0]?.textContent.includes("ロックしました"), true);
  assert.ok(globalThis.sessionStorage.getItem("watashi-lock-reason"));
}

// L4. 読み込み直したページで、ロックの理由を本文の先頭に出す。
{
  nodes["#main"].children = [];
  await openPage();
  assert.equal(nodes["#main"].children[0]?.id, "lock-notice");
  assert.equal(globalThis.sessionStorage.getItem("watashi-lock-reason"), null, "知らせは1回だけ");
}

// L5. 画面の復帰時の確認に失敗（通信の失敗）：表示・操作を続けない。
{
  const { page } = await openPage();
  await page.unlock();
  server.statusFails = true;
  doc.visibilityState = "visible";
  await fire(listeners.doc, "visibilitychange", {});
  await settle();
  server.statusFails = false;
  assert.equal(page.getUnlockState().unlocked, false, "確かめられないときは鍵を捨てる");
  assert.equal(reloads, 1, "表示していた回答を消す");
  assert.equal(globalThis.sessionStorage.getItem("watashi-lock-reason"), "unverified");
  assert.equal(server.lockBodies.length, 0, "確かめられないだけなので、サーバーの鍵片は消さない（保存も残す）");
}

// L6. タブ間の知らせ：IDのない「ロック」や別の解除状態の「ロック」では消さない。同じ解除状態なら消す。
{
  const { page, channel } = await openPage();
  await page.unlock();
  const id = currentId();
  await channel.onmessage({ data: { type: "lock", keySessionId: null } });
  await channel.onmessage({ data: { type: "lock", keySessionId: "ks-other" } });
  await settle();
  assert.equal(page.getUnlockState().unlocked, true, "ほかの解除状態のロックでは消さない");
  await channel.onmessage({ data: { type: "lock", keySessionId: id } });
  await settle();
  assert.equal(page.getUnlockState().unlocked, false);
  assert.equal(reloads, 1);
  assert.equal(server.lockBodies.length, 0, "知らせを受けた側は、サーバーへ重ねて送らない");
}

// L7. タブ間の知らせ（BroadcastChannel が使えないときの storage イベント）：ログアウトで消す。
{
  const { page } = await openPage();
  await page.unlock();
  await fire(listeners.win, "storage", { key: "watashi-vault-signal", newValue: JSON.stringify({ type: "logout", at: 1 }) });
  await settle();
  assert.equal(page.getUnlockState().unlocked, false);
}

// L8. このタブのロック：サーバーへは、この解除状態のIDだけを keepalive で送り、ほかのタブにもIDを付けて知らせる。
{
  const { page } = await openPage();
  await page.unlock();
  const id = currentId();
  posted.length = 0;
  await page.lockVault("manual");
  await settle();
  assert.deepEqual(server.lockBodies.at(-1), { body: { key_session_id: id }, keepalive: true });
  assert.deepEqual(posted, [{ type: "lock", keySessionId: id }]);
  // 鍵を持っていないページのロックでは、ほかのタブへ知らせない。
  posted.length = 0;
  const { page: empty } = await openPage();
  await empty.lockVault("manual");
  assert.deepEqual(posted, []);
}

// L9. 戻る操作でページが復元されたとき（bfcache）：4時間を過ぎていればロックする。
{
  server.absoluteMs = 1000;
  const { page } = await openPage();
  await page.unlock();
  server.absoluteMs = 4 * 3600000;
  await new Promise((resolve) => setImmediate(resolve));
  const until = Date.now() + 1100;
  while (Date.now() < until) await tick();
  await fire(listeners.win, "pageshow", { persisted: true });
  await settle();
  assert.equal(page.getUnlockState().unlocked, false);
  assert.equal(reloads, 1);
}

// L10. ロックの1分前の知らせ。操作があれば消える。
{
  server.idleMs = 30 * 1000;
  const { page } = await openPage();
  await page.unlock();
  await runTimers(); // 期限の1分前を過ぎているので、すぐに確かめて知らせる
  assert.equal(nodes["#site-alert"].hidden, false);
  assert.ok(nodes["#site-alert-text"].textContent.includes("まもなく"));
  server.idleMs = 15 * 60000;
  await fire(listeners.doc, "pointerdown", { isTrusted: true });
  await settle();
  assert.equal(nodes["#site-alert"].hidden, true, "操作があれば知らせを消す");
  assert.equal(page.getUnlockState().unlocked, true);
}

// L11. ロックの要求が届かなかった（keepalive は届く保証がない）：印が残り、次に開いたページで送り直す。
{
  const { page } = await openPage();
  await page.unlock();
  const id = currentId();
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (path, options) => (path === "/api/v1/auth/key-session/lock"
    ? Promise.reject(new TypeError("Load failed")) : realFetch(path, options));
  await page.lockVault("manual");
  await settle();
  globalThis.fetch = realFetch;
  const pending = JSON.parse(globalThis.localStorage.getItem("watashi-vault-locked"));
  assert.deepEqual(pending.map((entry) => [entry.id, entry.confirmed]), [[id, false]], "届かなかった印が残る");
  assert.equal(server.sessions.get(id).active, true, "サーバーの鍵片は、まだ有効");
  const before = server.lockBodies.length;
  await openPage({ keepTombstones: true });
  await settle();
  assert.deepEqual(server.lockBodies.slice(before).map((entry) => entry.body), [{ key_session_id: id }], "次のページで送り直す");
  assert.equal(server.sessions.get(id).active, false);
  const confirmed = JSON.parse(globalThis.localStorage.getItem("watashi-vault-locked"));
  assert.equal(confirmed.find((entry) => entry.id === id).confirmed, true);
}

// L12. ほかのタブがこの解除状態をロックした（タブ間の知らせが届かなかった）：画面の復帰時に、印を見て鍵を捨てる。
{
  const { page } = await openPage();
  await page.unlock();
  const id = currentId();
  globalThis.localStorage.setItem("watashi-vault-locked", JSON.stringify([{ id, at: Date.now(), confirmed: true }]));
  await fire(listeners.doc, "visibilitychange", {});
  await settle();
  assert.equal(page.getUnlockState().unlocked, false);
  assert.equal(reloads, 1);
}

// L13. ロックで読み込み直しを始めたあとは、ページの通信を完了させない（消えた画面を操作しない、平文を表示し直さない）。
//      サーバーへのロックの要求だけは送る。
{
  const { page } = await openPage();
  await page.unlock();
  const id = currentId();
  await page.lockVault("manual");
  await settle();
  assert.equal(reloads, 1);
  assert.deepEqual(server.lockBodies.at(-1)?.body, { key_session_id: id }, "ロックの要求は送る");
  let settled = false;
  page.api("/api/v1/auth/session").then(() => { settled = true; }, () => { settled = true; });
  await settle();
  assert.equal(settled, false, "ページの通信は完了しない");
}

// L14. ログイン状態の確認で、サーバー側だけでログインが切れていたと分かったら、鍵と表示を捨てる。
{
  const { page } = await openPage();
  await page.unlock();
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (path, options) => (path === "/api/v1/auth/session"
    ? new Response(JSON.stringify({ authenticated: false }), { status: 200 }) : realFetch(path, options));
  let settled = false;
  page.api("/api/v1/auth/session").then(() => { settled = true; }, () => { settled = true; });
  await settle();
  globalThis.fetch = realFetch;
  assert.equal(page.getUnlockState().unlocked, false);
  assert.equal(reloads, 1, "表示を消して読み込み直す");
  assert.equal(settled, false, "呼び出し側（回答の画面など）の処理は、そこで止まる");
}

console.log("Client lifecycle passed");
