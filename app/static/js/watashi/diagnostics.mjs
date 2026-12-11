// 不具合の原因調査と、変更前後の比較のための診断記録（ブラウザ側）。
// 送るのは、決まった値（処理の段階、エラーの名前、画面の種類、端末とエンジンの系統など）だけ。
// エラーの文言、スタック、URL（パスやfragment）、回答、鍵、PRFの出力、Cookie、共有URLの秘密は送らない。
// 送信に失敗しても、画面の処理には影響させない（例外を外へ出さない）。

const ENDPOINT = "/api/v1/diagnostics/client-events";
// 1ページで送る上限。エラーが繰り返し起きても、送り続けない。
export const MAX_EVENTS_PER_PAGE = 20;

const ALLOWED = {
  event: ["webauthn", "uncaught_error", "unhandled_rejection", "vault"],
  stage: ["register", "login", "unlock", "add_passkey", "prove_passkey", "transfer_passkey", "page", "step_up",
    "persist", "restore"],
  outcome: [
    "success",
    "NotAllowedError", "AbortError", "InvalidStateError", "SecurityError", "NotSupportedError",
    "ConstraintError", "UnknownError", "OperationError", "TypeError", "DataError", "NetworkError",
    "prf_missing", "unwrap_failed", "busy", "superseded", "api_error", "error", "unavailable",
  ],
  page: [
    "home", "answers", "answers_demo", "note", "sharing", "sharing_new", "family", "family_share",
    "family_invite", "family_confirm", "auth", "account", "transfer", "view", "other",
  ],
  platform: ["ios", "android", "mac", "windows", "linux", "other"],
  engine: ["webkit", "chromium", "gecko", "other"],
  brave: ["detected", "none"],
  activation: ["active", "inactive", "unknown"],
  prf: ["present", "absent", "unknown"],
  source: ["app", "external", "unknown"],
};
const REQUIRED = ["event", "stage", "outcome", "page", "platform", "engine", "brave"];

let sentCount = 0;
let sender = defaultSender;

// パスは種類だけにする。共有IDなどのパスの一部やクエリ、fragmentは送らない。
export function pageKey(pathname) {
  const path = String(pathname || "/").replace(/\/+$/, "") || "/";
  const exact = {
    "/": "home", "/answers": "answers", "/answers/demo": "answers_demo", "/note": "note",
    "/sharing": "sharing", "/sharing/new": "sharing_new", "/family": "family", "/family/share": "family_share",
    "/family/invite": "family_invite", "/family/confirm": "family_confirm", "/auth": "auth",
    "/account": "account", "/transfer": "transfer",
  };
  if (exact[path]) return exact[path];
  if (path.startsWith("/view/")) return "view";
  return "other";
}

export function environmentInfo(nav = globalThis.navigator) {
  const agent = String(nav?.userAgent || "");
  const touchMac = /Macintosh/.test(agent) && Number(nav?.maxTouchPoints || 0) > 1;
  const platform = /iPhone|iPad|iPod/.test(agent) || touchMac ? "ios"
    : /Android/.test(agent) ? "android"
      : /Macintosh|Mac OS X/.test(agent) ? "mac"
        : /Windows/.test(agent) ? "windows"
          : /Linux/.test(agent) ? "linux" : "other";
  // iOS のブラウザは、名前に関係なくすべて WebKit で動く。
  const engine = platform === "ios" ? "webkit"
    : /Firefox\//.test(agent) ? "gecko"
      : /Chrome\/|Chromium\/|Edg\//.test(agent) ? "chromium"
        : /AppleWebKit\//.test(agent) ? "webkit" : "other";
  const brave = nav?.brave && typeof nav.brave.isBrave === "function" ? "detected" : "none";
  return { platform, engine, brave };
}

export function userActivation(nav = globalThis.navigator) {
  const state = nav?.userActivation;
  if (!state || typeof state.isActive !== "boolean") return "unknown";
  return state.isActive ? "active" : "inactive";
}

// 例外の名前を、決まった値に丸める。文言は使わない。
export function outcomeOf(error) {
  if (!error) return "error";
  const name = typeof error.name === "string" ? error.name : "";
  if (ALLOWED.outcome.includes(name) && name !== "success") return name;
  if (typeof error.diagnostic === "string" && ALLOWED.outcome.includes(error.diagnostic)) return error.diagnostic;
  if (typeof error.status === "number") return "api_error";
  return "error";
}

// 決まった項目・決まった値だけを残す。どれか1つでも外れたら、送らない（null）。
export function sanitizeEvent(fields) {
  const clean = {};
  for (const [name, allowed] of Object.entries(ALLOWED)) {
    const value = fields?.[name];
    if (value === undefined || value === null) continue;
    if (typeof value !== "string" || !allowed.includes(value)) return null;
    clean[name] = value;
  }
  for (const name of REQUIRED) if (!(name in clean)) return null;
  return clean;
}

function defaultSender(body) {
  // 実際のブラウザの http(s) のページからだけ送る。Node上の試験（location を一部だけ模した環境）では送らず、
  // 試験用の fetch の記録に混ざらないようにする。
  const protocol = globalThis.location?.protocol || "";
  if (typeof fetch !== "function" || !/^https?:$/.test(protocol)) return Promise.resolve();
  // keepalive: 画面を移る直前の失敗も届くようにする。Cookieは同一オリジンだけ。
  return fetch(ENDPOINT, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify(body),
    credentials: "same-origin",
    keepalive: true,
  });
}

// 試験のために送信先を差し替える。戻り値で元に戻せる。
export function setDiagnosticsSender(next) {
  const previous = sender;
  sender = typeof next === "function" ? next : defaultSender;
  sentCount = 0;
  return previous;
}

// 画面の種類と端末の系統を付けて送る。失敗しても例外を出さない。送ったら true。
export function reportClientEvent(fields, { nav = globalThis.navigator, pathname } = {}) {
  try {
    if (sentCount >= MAX_EVENTS_PER_PAGE) return false;
    const where = pathname ?? (typeof location !== "undefined" ? location.pathname : "/");
    const body = sanitizeEvent({ page: pageKey(where), ...environmentInfo(nav), ...fields });
    if (!body) return false;
    sentCount += 1;
    Promise.resolve()
      .then(() => sender(body))
      .catch(() => { /* 診断記録の失敗は、利用者に見せない。 */ });
    return true;
  } catch (_error) {
    return false;
  }
}
