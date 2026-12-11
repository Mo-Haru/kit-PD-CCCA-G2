import assert from "node:assert/strict";
import { bindSiteAlert, classifyFailure, clearSiteAlert, notify } from "../app/static/js/watashi/site-alert.mjs";

class Element {
  textContent = "";
  hidden = true;
  dataset = {};
  listeners = {};
  classes = new Set();
  classList = { toggle: (name, on) => { if (on) this.classes.add(name); else this.classes.delete(name); } };
  addEventListener(name, callback) { this.listeners[name] = callback; }
}
function page({ withAlert = true } = {}) {
  const nodes = { "site-alert": new Element(), "site-alert-text": new Element(), "site-alert-close": new Element(), status: new Element() };
  nodes.status.hidden = false;
  const root = { querySelector: selector => (withAlert || !selector.startsWith("#site-alert") ? nodes[selector.slice(1)] : null) };
  return { nodes, root };
}

// エラーは、ページ本文の枠の上の枠に出す。ページ内の表示欄には出さない。
{
  const { nodes, root } = page();
  notify(root, nodes.status, "保存に失敗しました。", true);
  assert.equal(nodes["site-alert"].hidden, false);
  assert.equal(nodes["site-alert-text"].textContent, "保存に失敗しました。");
  assert.equal(nodes.status.textContent, "");
  assert.equal(nodes.status.classes.has("is-error"), false);
  // 次に、エラーでない結果が出たら、上の枠を消して、ページ内の表示欄に出す。
  notify(root, nodes.status, "保存しました。");
  assert.equal(nodes["site-alert"].hidden, true);
  assert.equal(nodes.status.textContent, "保存しました。");
  // 新しいエラーは、前のエラーを置き換える。
  notify(root, nodes.status, "1回目", true);
  notify(root, nodes.status, "2回目", true);
  assert.equal(nodes["site-alert-text"].textContent, "2回目");
  clearSiteAlert(root);
  assert.equal(nodes["site-alert"].hidden, true);
}
// 上の枠がないページ（ログイン・新規登録など）では、エラーもページ内の表示欄に出す。
{
  const { nodes, root } = page({ withAlert: false });
  notify(root, nodes.status, "ログインできませんでした。", true);
  assert.equal(nodes.status.textContent, "ログインできませんでした。");
  assert.equal(nodes.status.classes.has("is-error"), true);
  notify(root, nodes.status, "ログインしました。");
  assert.equal(nodes.status.classes.has("is-error"), false);
  notify(null, null, "root がなくても止まらない", true);
}
// 閉じるボタン。拾われなかった失敗の表示。
{
  const { nodes, root } = page();
  const win = { listeners: {}, addEventListener(name, callback) { this.listeners[name] = callback; } };
  bindSiteAlert(root, win);
  notify(root, nodes.status, "エラー", true);
  nodes["site-alert-close"].listeners.click();
  assert.equal(nodes["site-alert"].hidden, true);
  win.listeners.unhandledrejection({ reason: new Error("どこにも拾われなかった") });
  assert.equal(nodes["site-alert"].hidden, false);
  assert.ok(nodes["site-alert-text"].textContent.includes("予期しないエラー"));
  assert.ok(!nodes["site-alert-text"].textContent.includes("どこにも拾われなかった"), "内部の文言は見せない");
  nodes["site-alert-close"].listeners.click();
  win.listeners.unhandledrejection({ reason: Object.assign(new Error("中断"), { name: "AbortError" }) });
  assert.equal(nodes["site-alert"].hidden, true, "通信の中断は見せない");
  win.listeners.error({ error: new Error("画面の中の例外") });
  assert.equal(nodes["site-alert"].hidden, false);
  // 2回呼んでも、重ねて登録しない。
  const before = Object.keys(win.listeners).length;
  bindSiteAlert(root, win);
  assert.equal(Object.keys(win.listeners).length, before);
}

// 拾われなかった失敗の出どころ。このアプリ以外のものだと確かなときだけ、表示しない。
const ORIGIN = "https://acp.example";
const appStack = `TypeError: x is undefined\n    at load (${ORIGIN}/static/js/watashi/answers-page.mjs:120:5)`;
const webkitAppStack = `load@${ORIGIN}/static/js/watashi/note-page.mjs:60:12`;
assert.equal(classifyFailure({ error: { stack: appStack } }, ORIGIN), "app");
assert.equal(classifyFailure({ error: { stack: webkitAppStack } }, ORIGIN), "app");
assert.equal(classifyFailure({ filename: `${ORIGIN}/static/js/watashi/client.mjs` }, ORIGIN), "app");
// 拡張機能・ブラウザが入れたスクリプト・別オリジン・インライン（CSPにより、このアプリのものではない）。
assert.equal(classifyFailure({ filename: "chrome-extension://abc/content.js", error: {} }, ORIGIN), "external");
assert.equal(classifyFailure({ error: { stack: "f@webkit-masked-url://hidden/:1:2" } }, ORIGIN), "external");
assert.equal(classifyFailure({ filename: "user-script:12:3", error: {} }, ORIGIN), "external");
assert.equal(classifyFailure({ filename: "https://cdn.example/x.js" }, ORIGIN), "external");
assert.equal(classifyFailure({ filename: `${ORIGIN}/answers`, error: {} }, ORIGIN), "external");
assert.equal(classifyFailure({ message: "Script error." }, ORIGIN), "external");
// アプリのファイルと外部の両方が関わる失敗は、アプリのものとして表示する。
assert.equal(classifyFailure({ error: { stack: `a@chrome-extension://x/y.js:1:1\nb@${ORIGIN}/static/js/watashi/family.mjs:2:2` } }, ORIGIN), "app");
// 決められないもの（スタックのない例外、名前だけの DOMException、文字列での reject）は、見落とさないよう表示する。
assert.equal(classifyFailure({ error: Object.assign(new Error("x"), { stack: "" }) }, ORIGIN), "unknown");
assert.equal(classifyFailure({ error: { name: "NotAllowedError" } }, ORIGIN), "unknown");
assert.equal(classifyFailure({ error: "rejected" }, ORIGIN), "unknown");
assert.equal(classifyFailure({ message: "Script error.", error: new Error("x") }, ""), "unknown");

{
  const { nodes, root } = page();
  const win = { listeners: {}, addEventListener(name, callback) { this.listeners[name] = callback; } };
  const reports = [];
  bindSiteAlert(root, win, { origin: ORIGIN, report: (fields) => reports.push(fields) });
  // 外部の失敗は表示しないが、診断記録には残す（文言は送らない）。
  win.listeners.error({ error: null, filename: "", message: "Script error." });
  win.listeners.unhandledrejection({ reason: { name: "TypeError", stack: "f@webkit-masked-url://hidden/:1:2", message: "秘密の文" } });
  assert.equal(nodes["site-alert"].hidden, true, "外部の失敗は表示しない");
  assert.deepEqual(reports, [
    { event: "uncaught_error", stage: "page", outcome: "error", source: "external" },
    { event: "unhandled_rejection", stage: "page", outcome: "TypeError", source: "external" },
  ]);
  assert.ok(!JSON.stringify(reports).includes("秘密"));
  // このアプリの失敗と、出どころが決められない失敗は、これまでどおり表示する。
  win.listeners.unhandledrejection({ reason: { name: "TypeError", stack: appStack } });
  assert.equal(nodes["site-alert"].hidden, false);
  assert.equal(reports.at(-1).source, "app");
  nodes["site-alert-close"].listeners.click();
  win.listeners.unhandledrejection({ reason: { name: "NotAllowedError" } });
  assert.equal(nodes["site-alert"].hidden, false, "スタックのない失敗は表示する");
  assert.equal(reports.at(-1).source, "unknown");
  // 診断記録の送信が失敗しても、表示は止めない。
  nodes["site-alert-close"].listeners.click();
  const { nodes: other, root: otherRoot } = page();
  const otherWin = { listeners: {}, addEventListener(name, callback) { this.listeners[name] = callback; } };
  bindSiteAlert(otherRoot, otherWin, { origin: ORIGIN, report: () => { throw new Error("offline"); } });
  otherWin.listeners.error({ error: new Error("画面の中の例外"), filename: `${ORIGIN}/static/js/watashi/family.mjs` });
  assert.equal(other["site-alert"].hidden, false);
}
console.log("Site alert passed");
