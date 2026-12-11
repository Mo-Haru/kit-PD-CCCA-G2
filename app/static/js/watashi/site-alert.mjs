// 全ページ共通のエラー表示。ページ本文の枠（#site-content）の上の枠（#site-alert）に出す。
// 各ページは、メッセージを出すときに notify() を使う。エラーは上の枠、それ以外（途中経過・成功）は
// これまでどおり、ページ内の表示欄に出す。上の枠がないページ（ログイン・新規登録など）では、
// エラーも表示欄に出す。
import { reportClientEvent } from "./diagnostics.mjs";

// root: document（試験では模擬の root）、statusNode: そのページの表示欄（なければ null）。
export function notify(root, statusNode, text, error = false) {
  const region = root?.querySelector?.("#site-alert") || null;
  const label = region ? root.querySelector("#site-alert-text") : null;
  if (error && region && label) {
    label.textContent = text;
    region.hidden = false;
    if (statusNode) {
      statusNode.textContent = "";
      statusNode.classList?.toggle("is-error", false);
    }
    return;
  }
  // 新しい結果が出たら、前のエラー表示は消す。
  if (region) region.hidden = true;
  if (statusNode) {
    statusNode.textContent = text;
    statusNode.classList?.toggle("is-error", error);
  }
}

export function clearSiteAlert(root) {
  const region = root?.querySelector?.("#site-alert");
  if (region) region.hidden = true;
}

// ブラウザの拡張機能や、ブラウザ自身がページへ入れるスクリプトのURLの形。
const EXTERNAL_SCHEMES = [
  "chrome-extension:", "moz-extension:", "safari-extension:", "safari-web-extension:",
  "webkit-masked-url:", "user-script:", "resource:", "brave:",
];
const URL_PATTERN = /\b[a-z][a-z0-9+.-]*:\/\/[^\s)'"]+|\buser-script:[^\s)'"]+/gi;

function isExternalUrl(url, origin) {
  const lower = url.toLowerCase();
  if (EXTERNAL_SCHEMES.some((scheme) => lower.startsWith(scheme))) return true;
  if (!origin || !/^https?:\/\//.test(lower)) return false;
  // 別のオリジン、または同じオリジンでも /static/ の外（インラインのスクリプト）。
  // CSP（script-src 'self'）により、このアプリのスクリプトはすべて /static/ のファイルから読む。
  return !url.startsWith(`${origin}/static/`);
}

// 拾われなかった失敗が、このアプリのスクリプトから出たものかを判定する。
// "app": このアプリのファイルが関わっている（表示する）
// "external": 確かに外部（拡張機能・ブラウザが入れたスクリプト・別オリジン）のものだけが関わっている（表示しない）
// "unknown": どちらとも決められない（見落とさないよう、表示する）
export function classifyFailure({ filename = "", message = "", error = null } = {}, origin = "") {
  const stack = typeof error?.stack === "string" ? error.stack : "";
  const urls = [];
  if (typeof filename === "string" && filename) urls.push(filename);
  for (const match of stack.matchAll(URL_PATTERN)) urls.push(match[0]);
  if (origin && urls.some((url) => url.startsWith(`${origin}/static/`))) return "app";
  if (urls.length > 0 && urls.every((url) => isExternalUrl(url, origin))) return "external";
  // 別オリジンのスクリプトの例外は、ブラウザが中身を隠して "Script error." だけを渡す。
  // このアプリのスクリプトは同一オリジンなので、この形にはならない。
  if (!error && !filename && /^script error\.?$/i.test(String(message || "").trim())) return "external";
  return "unknown";
}

// 閉じるボタンと、どこにも拾われなかったエラーの表示。ページを開いたとき、1回だけ呼ぶ。
// options.origin: このアプリのオリジン（省略時は win.location.origin）、options.report: 診断記録の送り先。
export function bindSiteAlert(root, win, options = {}) {
  const region = root?.querySelector?.("#site-alert");
  const close = root?.querySelector?.("#site-alert-close");
  if (!region || !close || region.dataset?.bound === "true") return;
  region.dataset.bound = "true";
  close.addEventListener("click", () => { region.hidden = true; });
  if (!win?.addEventListener) return;
  const origin = options.origin ?? win.location?.origin ?? "";
  const report = options.report || reportClientEvent;
  // 画面の処理で拾われなかった失敗は、黙って消えないよう、上の枠に出す。
  // ただし、拡張機能やブラウザが入れたスクリプトなど、このアプリ以外のものだと確かな失敗は出さない。
  const unexpected = (kind, details) => {
    const reason = details.error;
    // 画面の移動で通信が中断されたときは、利用者に見せる必要がない。
    if (reason?.name === "AbortError") return;
    const source = classifyFailure(details, origin);
    try {
      report({ event: kind, stage: "page", outcome: errorName(reason), source });
    } catch (_error) { /* 診断記録の失敗で、表示を止めない。 */ }
    if (source === "external") return;
    notify(root, null, "予期しないエラーが起きました。ページを開き直してから、もう一度お試しください。", true);
  };
  win.addEventListener("unhandledrejection", (event) => unexpected("unhandled_rejection", { error: event.reason }));
  win.addEventListener("error", (event) => unexpected("uncaught_error", {
    error: event.error, filename: event.filename, message: event.message,
  }));
}

// 診断記録に使うエラーの名前。決まった名前以外は "error" にまとめる（文言は送らない）。
function errorName(reason) {
  const known = ["TypeError", "NotAllowedError", "SecurityError", "InvalidStateError", "NotSupportedError",
    "DataError", "OperationError", "NetworkError", "UnknownError", "ConstraintError"];
  return known.includes(reason?.name) ? reason.name : "error";
}

if (typeof document !== "undefined" && typeof window !== "undefined") bindSiteAlert(document, window);
