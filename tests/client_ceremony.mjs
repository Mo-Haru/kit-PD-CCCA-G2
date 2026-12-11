// パスキーの操作（WebAuthn）の重複防止と、鍵の解除の競合（client.mjs）。
// 実際の暗号関数で鍵を包み、模擬の navigator.credentials と fetch で手続きを進める。
import assert from "node:assert/strict";
import { b64urlToBytes, bytesToB64url } from "../app/static/js/watashi/bytes.mjs";
import { encryptBundle, generateHpkeKeyPair, wrapStorageKey } from "../app/static/js/watashi/crypto.mjs";
import { setDiagnosticsSender } from "../app/static/js/watashi/diagnostics.mjs";

const flush = async (times = 5) => { for (let i = 0; i < times; i += 1) await new Promise((r) => setImmediate(r)); };

globalThis.document = { cookie: "wn_csrf=token", querySelector() { return null; } };
const reports = [];
setDiagnosticsSender((body) => { reports.push(body); });

// --- 鍵とパスキーの模擬 ---
const storageKey = crypto.getRandomValues(new Uint8Array(32));
const prf = crypto.getRandomValues(new Uint8Array(32));
const salt = crypto.getRandomValues(new Uint8Array(32));
const wrapNonce = crypto.getRandomValues(new Uint8Array(12));
const userHandle = crypto.getRandomValues(new Uint8Array(32));
const credentialId = bytesToB64url(crypto.getRandomValues(new Uint8Array(16)));
const dataKeyId = "data-key-1";
const wrapped = await wrapStorageKey({
  prfOutput: prf, kdfSalt: salt, storageKey, nonce: wrapNonce,
  userHandleB64: bytesToB64url(userHandle), credentialIdB64: credentialId, dataKeyId,
});
const receive = await generateHpkeKeyPair();
const packedBundle = await encryptBundle({
  storageKey, dataKeyId, revision: 1,
  plaintext: new TextEncoder().encode(JSON.stringify({ v: 1, receive: {
    publicKey: bytesToB64url(receive.publicKey), privateKey: bytesToB64url(receive.privateKey),
  } })),
});

function assertion(output = prf) {
  return {
    id: credentialId,
    rawId: b64urlToBytes(credentialId),
    type: "public-key",
    response: {
      clientDataJSON: new Uint8Array([1]),
      authenticatorData: new Uint8Array([2]),
      signature: new Uint8Array([3]),
      userHandle,
    },
    getClientExtensionResults() { return output ? { prf: { results: { first: output } } } : {}; },
  };
}

// navigator.credentials.get は、試験が resolve/reject するまで待つ。
let pending = [];
let getCalls = 0;
Object.defineProperty(globalThis, "navigator", {
  configurable: true,
  value: {
    userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15",
    userActivation: { isActive: false },
    credentials: {
      get() {
        getCalls += 1;
        return new Promise((resolve, reject) => { pending.push({ resolve, reject }); });
      },
      async create() { throw new Error("not used"); },
    },
  },
});

const challenge = () => bytesToB64url(crypto.getRandomValues(new Uint8Array(32)));
const calls = [];
globalThis.fetch = async (path, options = {}) => {
  const method = options.method || "GET";
  calls.push(`${method} ${path}`);
  const reply = (status, payload) => new Response(JSON.stringify(payload), { status, headers: { "Content-Type": "application/json" } });
  if (path === "/api/v1/auth/login/options") return reply(200, { public_key: { challenge: challenge(), rpId: "localhost" } });
  if (path === "/api/v1/auth/login/verify") return reply(200, { user_id: "user-1", unlock_required: true });
  if (path === "/api/v1/auth/unlock/options") {
    return reply(200, {
      public_key: { challenge: challenge(), rpId: "localhost", allowCredentials: [{ type: "public-key", id: credentialId }] },
      envelope: {
        data_key_id: dataKeyId, kdf_salt: bytesToB64url(salt), wrapped_key: bytesToB64url(wrapped),
        nonce: bytesToB64url(wrapNonce),
      },
      key_bundle: { revision: 1, nonce: bytesToB64url(packedBundle.nonce), ciphertext: bytesToB64url(packedBundle.ciphertext) },
    });
  }
  if (path === "/api/v1/auth/session") return reply(200, { authenticated: true, user_id: "user-1" });
  if (path === "/api/v1/auth/unlock/verify") return reply(200, { ok: true });
  if (path === "/api/v1/encryption-keys/user-1") return reply(200, { keys: [{ id: "recv-1", status: "active" }] });
  if (path === "/api/v1/auth/logout") return reply(200, { ok: true });
  return reply(500, { error: "unexpected", message: path });
};

const { getUnlockState, login, logout, unlock, unlockedKeyMaterial } = await import("../app/static/js/watashi/client.mjs");

async function waitForGet(count) {
  for (let i = 0; i < 50 && pending.length < count; i += 1) await flush(1);
  assert.equal(pending.length, count, "パスキーの確認が始まっていない");
}

// 1. パスキーの操作中に別の操作を始めると、2つ目はすぐに断る（先の操作は続ける）。
{
  pending = []; getCalls = 0; reports.length = 0;
  const first = login();
  await waitForGet(1);
  await assert.rejects(login(), (error) => error.code === "webauthn_busy");
  assert.equal(getCalls, 1, "2つ目の確認画面を出さない");
  pending[0].resolve(assertion(null));
  const result = await first;
  assert.equal(result.user_id, "user-1");
  await flush();
  assert.ok(reports.some((r) => r.stage === "login" && r.outcome === "busy"));
  assert.ok(reports.some((r) => r.stage === "login" && r.outcome === "success" && r.activation === "inactive"));
}

// 2. 鍵の解除を同時に2回呼んでも、確認は1回だけで、同じ結果を共有する。
{
  pending = []; getCalls = 0; reports.length = 0;
  const first = unlock();
  const second = unlock();
  assert.equal(first, second, "進行中の解除を共有する");
  await waitForGet(1);
  pending[0].resolve(assertion());
  await Promise.all([first, second]);
  assert.equal(getCalls, 1);
  assert.equal(getUnlockState().unlocked, true);
  assert.deepEqual([...unlockedKeyMaterial().storageKey], [...storageKey]);
  await flush();
  const success = reports.find((r) => r.stage === "unlock" && r.outcome === "success");
  assert.equal(success.prf, "present", "PRFは出力の有無だけを記録する");
  // 診断記録に鍵やPRFの出力が入らない。
  const text = JSON.stringify(reports);
  for (const secret of [bytesToB64url(prf), bytesToB64url(storageKey), bytesToB64url(wrapped)]) {
    assert.ok(!text.includes(secret));
  }
}

// 3. 解除の途中でログアウトしたら、遅れて終わった解除は鍵を置かない。
{
  pending = []; getCalls = 0; reports.length = 0;
  await logout();
  assert.equal(getUnlockState().unlocked, false, "ログアウトで、このページの鍵を捨てる");
  const late = unlock();
  await waitForGet(1);
  await logout();
  pending[0].resolve(assertion());
  await assert.rejects(late, (error) => error.code === "unlock_superseded");
  assert.equal(getUnlockState().unlocked, false);
  assert.equal(unlockedKeyMaterial(), null);
}

// 4. ログアウトの通信が失敗しても、このページの鍵は先に捨てている。
{
  pending = [];
  const opened = unlock();
  await waitForGet(1);
  pending[0].resolve(assertion());
  await opened;
  assert.equal(getUnlockState().unlocked, true);
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new TypeError("Load failed"); };
  await assert.rejects(logout());
  globalThis.fetch = realFetch;
  assert.equal(getUnlockState().unlocked, false);
}

// 5. 利用者が確認を取り消したとき。エラーの名前のまま伝え、診断記録に名前と操作の直後かを残す。
{
  pending = []; reports.length = 0;
  const cancelled = unlock();
  await waitForGet(1);
  pending[0].reject(Object.assign(new Error("The operation either timed out or was not allowed."), { name: "NotAllowedError" }));
  await assert.rejects(cancelled, (error) => error.name === "NotAllowedError");
  await flush();
  assert.ok(reports.some((r) => r.stage === "unlock" && r.outcome === "NotAllowedError" && r.activation === "inactive"));
  assert.ok(!JSON.stringify(reports).includes("timed out"), "エラーの文言は送らない");
  assert.equal(getUnlockState().unlocked, false);
  // 取り消しのあと、もう一度解除できる（操作中の印が残っていない）。
  pending = [];
  const retried = unlock();
  await waitForGet(1);
  pending[0].resolve(assertion());
  await retried;
  assert.equal(getUnlockState().unlocked, true);
  await logout();
}

// 6. PRFの出力がない・別の鍵のとき。分かる文言にし、診断記録では区別する。鍵は置かない。
{
  pending = []; reports.length = 0;
  const noPrf = unlock();
  await waitForGet(1);
  pending[0].resolve(assertion(null));
  await assert.rejects(noPrf, /PRFに対応した/);
  pending = [];
  const wrongPrf = unlock();
  await waitForGet(1);
  pending[0].resolve(assertion(crypto.getRandomValues(new Uint8Array(32))));
  await assert.rejects(wrongPrf, /登録時と同じパスキー/);
  await flush();
  assert.ok(reports.some((r) => r.stage === "unlock" && r.outcome === "prf_missing" && r.prf === "absent"));
  assert.ok(reports.some((r) => r.stage === "unlock" && r.outcome === "unwrap_failed" && r.prf === "present"));
  assert.equal(getUnlockState().unlocked, false);
  assert.ok(!calls.slice(-3).includes("POST /api/v1/auth/unlock/verify"), "開けなかった解除はサーバーへ完了を送らない");
}

console.log("Client ceremony passed");
