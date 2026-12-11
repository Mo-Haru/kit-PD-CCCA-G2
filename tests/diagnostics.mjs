// 診断記録（ブラウザ側）。決まった値だけを送り、文言・URL・秘密を送らないこと。
import assert from "node:assert/strict";
import {
  MAX_EVENTS_PER_PAGE, environmentInfo, outcomeOf, pageKey, reportClientEvent, sanitizeEvent,
  setDiagnosticsSender, userActivation,
} from "../app/static/js/watashi/diagnostics.mjs";

const flush = () => new Promise((resolve) => setImmediate(resolve));

// 画面の種類だけを送る。共有IDやクエリ、fragmentは送らない。
assert.equal(pageKey("/"), "home");
assert.equal(pageKey("/answers/"), "answers");
assert.equal(pageKey("/answers/demo"), "answers_demo");
assert.equal(pageKey("/family/invite"), "family_invite");
assert.equal(pageKey("/view/AbCdEf123"), "view");
assert.equal(pageKey("/unknown/path"), "other");

// 端末とエンジンの系統。iOS のブラウザはすべて WebKit。
const iphone = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1";
assert.deepEqual(environmentInfo({ userAgent: iphone }), { platform: "ios", engine: "webkit", brave: "none" });
assert.deepEqual(
  environmentInfo({ userAgent: iphone, brave: { isBrave: async () => true } }),
  { platform: "ios", engine: "webkit", brave: "detected" },
);
const ipad = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15";
assert.equal(environmentInfo({ userAgent: ipad, maxTouchPoints: 5 }).platform, "ios");
assert.equal(environmentInfo({ userAgent: ipad, maxTouchPoints: 0 }).platform, "mac");
const chrome = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";
assert.deepEqual(environmentInfo({ userAgent: chrome }), { platform: "windows", engine: "chromium", brave: "none" });
assert.deepEqual(environmentInfo(undefined), { platform: "other", engine: "other", brave: "none" });

assert.equal(userActivation({ userActivation: { isActive: true } }), "active");
assert.equal(userActivation({ userActivation: { isActive: false } }), "inactive");
assert.equal(userActivation({}), "unknown");

// 例外の名前を決まった値に丸める。文言は使わない。
assert.equal(outcomeOf(Object.assign(new Error("x"), { name: "NotAllowedError" })), "NotAllowedError");
assert.equal(outcomeOf(Object.assign(new Error("x"), { diagnostic: "prf_missing" })), "prf_missing");
assert.equal(outcomeOf(Object.assign(new Error("x"), { status: 409 })), "api_error");
assert.equal(outcomeOf(new Error("利用者の回答が入った文言")), "error");
assert.equal(outcomeOf(Object.assign(new Error("x"), { name: "success" })), "error", "成功の名前を装えない");

// 決まった項目・決まった値だけを残す。外れた値があれば送らない。
const base = { event: "webauthn", stage: "unlock", outcome: "success", page: "answers", platform: "ios", engine: "webkit", brave: "none" };
assert.deepEqual(sanitizeEvent({ ...base, message: "秘密", url: "https://x/view/a#k=b" }), base);
assert.equal(sanitizeEvent({ ...base, outcome: "自由な文" }), null);
assert.equal(sanitizeEvent({ ...base, page: "/view/abc" }), null);
assert.equal(sanitizeEvent({ ...base, stage: undefined }), null);

// 送る内容。文言、スタック、URL、PRFの出力などを付けても、送る本文には入らない。
const sent = [];
setDiagnosticsSender((body) => { sent.push(body); });
const accepted = reportClientEvent({
  event: "webauthn", stage: "unlock", outcome: "NotAllowedError", activation: "inactive", prf: "absent",
  message: "回答の本文", stack: "at https://acp.example/static/x.mjs", prfOutput: "AAAA", cookie: "wn_session=x",
}, { nav: { userAgent: iphone }, pathname: "/view/share-id-secret" });
assert.equal(accepted, true);
await flush();
assert.equal(sent.length, 1);
assert.deepEqual(sent[0], {
  event: "webauthn", stage: "unlock", outcome: "NotAllowedError", page: "view",
  platform: "ios", engine: "webkit", brave: "none", activation: "inactive", prf: "absent",
});
for (const secret of ["回答の本文", "static", "AAAA", "wn_session", "share-id-secret"]) {
  assert.ok(!JSON.stringify(sent).includes(secret), secret);
}

// 1ページで送る数には上限がある。
setDiagnosticsSender((body) => { sent.push(body); });
sent.length = 0;
for (let index = 0; index < MAX_EVENTS_PER_PAGE + 5; index += 1) {
  reportClientEvent({ event: "uncaught_error", stage: "page", outcome: "error", source: "unknown" }, { nav: {}, pathname: "/" });
}
await flush();
assert.equal(sent.length, MAX_EVENTS_PER_PAGE);

// 送信先が失敗しても、例外を外へ出さない（未処理の失敗として画面に出ない）。
let unhandled = 0;
process.on("unhandledRejection", () => { unhandled += 1; });
setDiagnosticsSender(() => { throw new Error("network down"); });
assert.equal(reportClientEvent({ event: "webauthn", stage: "login", outcome: "success" }, { nav: {}, pathname: "/" }), true);
setDiagnosticsSender(() => Promise.reject(new Error("offline")));
assert.equal(reportClientEvent({ event: "webauthn", stage: "login", outcome: "success" }, { nav: {}, pathname: "/" }), true);
await flush();
await flush();
assert.equal(unhandled, 0);

// 既定の送信先は、http(s) のページでだけ送る（Node上の試験の fetch には送らない）。
setDiagnosticsSender(null);
let fetched = 0;
globalThis.fetch = async () => { fetched += 1; return { ok: true }; };
globalThis.location = { origin: "http://localhost" };
reportClientEvent({ event: "webauthn", stage: "login", outcome: "success" }, { nav: {}, pathname: "/" });
await flush();
assert.equal(fetched, 0);
globalThis.location = { origin: "https://acp.example", protocol: "https:", pathname: "/" };
reportClientEvent({ event: "webauthn", stage: "login", outcome: "success" }, { nav: {} });
await flush();
assert.equal(fetched, 1);

console.log("Diagnostics passed");
