// 鍵の解除状態（方式B′）を、実際のブラウザ（Chromium）・実際のサーバー・仮想パスキー（PRF付き）で試す。
// パスキーの確認（navigator.credentials）の回数を数え、画面を移っても再認証しないこと、
// 15分の無操作・4時間でロックし表示を消すこと、ほかのタブへのログアウトの反映、IndexedDB の中身を確かめる。
// 使い方は tests/e2e/README.md。時刻を進める代わりに、E2E 用のDBの時刻を書き換える（E2E_DB_FILE が必要）。
const { execFileSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { chromium } = require("playwright");

const OUT = process.argv[2] || fs.mkdtempSync(path.join(os.tmpdir(), "key-session-"));
const BASE = process.env.E2E_BASE_URL || "http://localhost:5000";
const DB_FILE = process.env.E2E_DB_FILE;
const PYTHON = process.env.E2E_PYTHON || "python3";
if (!DB_FILE) throw new Error("E2E_DB_FILE を指定してください（時刻を書き換えるため）。");
const results = [];

function record(scenario, check, ok, detail = "") {
  results.push({ scenario, check, ok, detail });
  console.log(`${ok ? "OK  " : "NG  "}[${scenario}] ${check}${detail ? " — " + detail : ""}`);
}

// 解除状態の時刻を、今から minutes 分前にする（UTC、マイクロ秒6桁。アプリと同じ形式）。
function ageKeySessions(column, minutes) {
  const script = [
    "import sqlite3, sys, datetime",
    "when = (datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(minutes=float(sys.argv[3]))).strftime('%Y-%m-%d %H:%M:%S.%f')",
    "c = sqlite3.connect(sys.argv[1])",
    "made = (datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(minutes=float(sys.argv[3]) + 240)).strftime('%Y-%m-%d %H:%M:%S.%f')",
    "extra = \", created_at = '\" + made + \"'\" if sys.argv[2] == 'absolute_expires_at' else ''",
    "c.execute(f\"UPDATE key_sessions SET {sys.argv[2]} = ?{extra} WHERE secret IS NOT NULL\", (when,))",
    "c.commit()",
  ].join("\n");
  execFileSync(PYTHON, ["-c", script, DB_FILE, column, String(minutes)]);
}

function readKeySession(field) {
  const script = "import sqlite3, sys\nc = sqlite3.connect(sys.argv[1])\nrow = c.execute(f'SELECT {sys.argv[2]} FROM key_sessions WHERE secret IS NOT NULL ORDER BY created_at DESC LIMIT 1').fetchone()\nprint(row[0] if row else '')";
  return execFileSync(PYTHON, ["-c", script, DB_FILE, field]).toString().trim();
}

async function browserContext(browser, name) {
  const context = await browser.newContext({ viewport: { width: 420, height: 1200 } });
  const counts = { get: 0, create: 0 };
  // パスキーの確認の回数を数える（画面を移っても数え続ける）。
  await context.exposeBinding("__countWebAuthn", (_source, kind) => { counts[kind] += 1; });
  await context.addInitScript(() => {
    const credentials = navigator.credentials;
    const get = credentials.get.bind(credentials);
    const create = credentials.create.bind(credentials);
    credentials.get = (options) => { window.__countWebAuthn("get"); return get(options); };
    credentials.create = (options) => { window.__countWebAuthn("create"); return create(options); };
  });
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", { options: {
    protocol: "ctap2", ctap2Version: "ctap2_1", transport: "internal", hasResidentKey: true,
    hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true, hasPrf: true,
  } });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  return { name, context, page, counts, errors };
}

async function addPage(user) {
  const page = await user.context.newPage();
  const cdp = await user.context.newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  page.on("pageerror", (error) => user.errors.push(error.message));
  return page;
}

async function register(user) {
  await user.page.goto(`${BASE}/auth`);
  await user.page.waitForFunction(() => !document.querySelector("#register-fields").disabled);
  await user.page.fill("#display-name", user.name);
  await user.page.check("#privacy-consent");
  await user.page.click("#register");
  await user.page.waitForURL(`${BASE}/`, { timeout: 20000 });
}

async function logoutFromAccount(page) {
  await page.goto(`${BASE}/account`);
  await page.waitForFunction(() => !document.querySelector("#logout").disabled, null, { timeout: 15000 });
  await page.click("#logout");
  await page.waitForURL(/\/auth/, { timeout: 15000 });
}

async function login(user) {
  await user.page.goto(`${BASE}/auth`);
  await user.page.waitForFunction(() => !document.querySelector("#login").disabled);
  await user.page.click("#login");
  await user.page.waitForURL(`${BASE}/`, { timeout: 20000 });
}

async function answersState(page) {
  await page.waitForFunction(() => {
    const button = document.querySelector("#unlock-here");
    return !document.querySelector("#acp-fields").disabled || (button && !button.hidden && !button.disabled);
  }, null, { timeout: 15000 });
  return page.evaluate(() => ({
    ready: !document.querySelector("#acp-fields").disabled,
    unlockShown: !document.querySelector("#unlock-here").hidden,
  }));
}

async function noteState(page) {
  await page.waitForFunction(() => {
    const status = document.querySelector("#status").textContent;
    return status.includes("表示しています") || status.includes("ありません") || status.includes("押すと");
  }, null, { timeout: 15000 });
  return page.evaluate(() => ({
    shown: document.querySelector("#status").textContent.includes("表示しています"),
    text: document.querySelector("#note-list").textContent,
  }));
}

async function idbRecord(page) {
  return page.evaluate(() => new Promise((resolve) => {
    const opened = indexedDB.open("watashi-vault", 1);
    opened.onsuccess = () => {
      const tx = opened.result.transaction("slots", "readonly");
      const get = tx.objectStore("slots").get("current");
      get.onsuccess = async () => {
        const value = get.result;
        if (!value) { resolve(null); return; }
        const client = await import("/static/js/watashi/client.mjs");
        const bytes = await import("/static/js/watashi/bytes.mjs");
        const material = client.unlockedKeyMaterial();
        const flat = JSON.stringify(value, (_k, item) => (item instanceof Uint8Array ? bytes.bytesToB64url(item) : item));
        resolve({
          keys: Object.keys(value).sort(),
          extractable: value.deviceKey?.extractable,
          hasRawKey: material ? flat.includes(bytes.bytesToB64url(material.storageKey)) : null,
        });
      };
    };
    opened.onerror = () => resolve({ error: String(opened.error) });
  }));
}

(async () => {
  const browser = await chromium.launch();
  const A = await browserContext(browser, "解除テストA");
  try {
    // ── 1. ログインと解除の2回だけで、画面を移ってもパスキーの確認が出ない ──
    const S1 = "1 画面を移っても再認証しない";
    await register(A);
    await logoutFromAccount(A.page);
    const before = A.counts.get;
    await login(A);
    await A.page.goto(`${BASE}/answers`);
    const locked = await answersState(A.page);
    record(S1, "ログイン直後の回答の画面は、ボタンを押すまでパスキーの確認を出さない",
      locked.unlockShown && !locked.ready && A.counts.get - before === 1, JSON.stringify({ ...locked, gets: A.counts.get - before }));
    await A.page.click("#unlock-here");
    await A.page.waitForFunction(() => !document.querySelector("#acp-fields").disabled, null, { timeout: 15000 });
    await A.page.locator("[data-acp-question]").first().locator(".answer-option").first().click();
    await A.page.click("#saveAnswers");
    await A.page.waitForFunction(() => document.querySelector("#saveMessage").textContent === "回答を保存しました。", null, { timeout: 10000 });
    record(S1, "初回のログインと解除で、パスキーの確認は合計2回", A.counts.get - before === 2, `get=${A.counts.get - before}`);
    const afterUnlock = A.counts.get;
    const visits = [];
    for (const target of ["/note", "/family", "/sharing", "/sharing/new", "/family/share", "/answers", "/note"]) {
      await A.page.goto(`${BASE}${target}`);
      if (target === "/note") visits.push({ target, ...(await noteState(A.page)) });
      else if (target === "/answers") visits.push({ target, ...(await answersState(A.page)) });
      else if (target === "/sharing/new" || target === "/family/share") {
        // 初期化が終わるまで待つ：先へ進んだ（共有範囲の選択）か、解除ボタンが押せる状態か。
        await A.page.waitForFunction(() => !document.querySelector("#step-select").hidden
          || (!document.querySelector("#unlock-here").hidden && !document.querySelector("#unlock-here").disabled),
        null, { timeout: 15000 });
        visits.push({ target, advanced: await A.page.isVisible("#step-select") });
      } else {
        await A.page.waitForLoadState("networkidle");
        visits.push({ target });
      }
    }
    record(S1, "ノート・家族・共有・共有の作成・回答の画面を移っても、パスキーの確認は0回",
      A.counts.get === afterUnlock, `get=${A.counts.get - afterUnlock}`);
    record(S1, "移った先で、保存した解除状態から鍵を戻して表示する",
      visits.filter((v) => v.target === "/note").every((v) => v.shown && v.text.includes("回答"))
      && visits.filter((v) => v.target === "/answers").every((v) => v.ready)
      && visits.filter((v) => "advanced" in v).every((v) => v.advanced), JSON.stringify(visits));

    // ── 2. IndexedDB には二重に暗号化したものだけ ──
    const S2 = "2 端末に保存する内容";
    const stored = await idbRecord(A.page);
    record(S2, "端末鍵は取り出し不可で、生の保管用鍵は保存していない",
      stored && stored.extractable === false && stored.hasRawKey === false, JSON.stringify(stored));
    const storage = await A.page.evaluate(() => JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage }));
    const material = await A.page.evaluate(async () => {
      const client = await import("/static/js/watashi/client.mjs");
      const bytes = await import("/static/js/watashi/bytes.mjs");
      return bytes.bytesToB64url(client.unlockedKeyMaterial().storageKey);
    });
    record(S2, "localStorage・sessionStorage に鍵がない", !storage.includes(material));

    // ── 3. 自動の通信では無操作の時間を延ばさず、利用者の操作でだけ延ばす ──
    const S3 = "3 無操作の時間";
    await A.page.goto(`${BASE}/note`);
    await noteState(A.page);
    ageKeySessions("last_activity_at", 5);
    const aged = readKeySession("last_activity_at");
    await A.page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await A.page.waitForTimeout(800);
    record(S3, "表示の切り替えに伴う状態の確認では、最後の操作の時刻は変わらない", readKeySession("last_activity_at") === aged);
    await A.page.mouse.click(10, 300);
    await A.page.waitForTimeout(800);
    record(S3, "利用者のクリックで、最後の操作の時刻が進む", readKeySession("last_activity_at") > aged,
      `${aged} -> ${readKeySession("last_activity_at")}`);

    // ── 4. 15分の無操作でロックし、表示していた回答を消す ──
    const S4 = "4 無操作15分でロック";
    await A.page.goto(`${BASE}/note`);
    const shownBefore = await noteState(A.page);
    ageKeySessions("last_activity_at", 16);
    await A.page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await A.page.waitForFunction(() => document.querySelector("#status")?.textContent.includes("押すと"), null, { timeout: 15000 });
    const after = await A.page.evaluate(() => ({
      text: document.querySelector("#note-list").textContent,
      notice: document.querySelector("#lock-notice")?.textContent || "",
    }));
    // 時計はDBだけを動かしているので、ブラウザの手元の期限はまだ。サーバーの答えでロックした知らせになる。
    record(S4, "画面に戻ったときに期限を確かめ、ロックして表示していた回答を消す",
      shownBefore.shown && !after.text.includes("住み慣れた") && after.notice.includes("ロック"), JSON.stringify(after.notice));
    record(S4, "ロック後は保存した解除状態も消える", (await idbRecord(A.page)) === null);
    const gets = A.counts.get;
    await A.page.click("#unlock-here");
    await A.page.waitForFunction(() => document.querySelector("#status").textContent.includes("表示しています"), null, { timeout: 15000 });
    record(S4, "ロック後は、ログインし直さずにパスキーで解除できる", A.counts.get - gets === 1);

    // ── 5. 解除から4時間でロック（操作では延びない） ──
    const S5 = "5 解除から4時間でロック";
    ageKeySessions("absolute_expires_at", 1);
    await A.page.goto(`${BASE}/answers`);
    const absolute = await answersState(A.page);
    record(S5, "絶対期限を過ぎると、画面を移っても鍵を戻さない", !absolute.ready && absolute.unlockShown, JSON.stringify(absolute));

    // ── 6. 複数のタブ：ログアウトは、ほかのタブにも反映される ──
    const S6 = "6 複数のタブ";
    await A.page.click("#unlock-here");
    await A.page.waitForFunction(() => !document.querySelector("#acp-fields").disabled, null, { timeout: 15000 });
    const second = await addPage(A);
    await second.goto(`${BASE}/note`);
    const secondShown = await noteState(second);
    record(S6, "2つ目のタブでも、パスキーなしで鍵を戻す", secondShown.shown);
    await logoutFromAccount(second);
    await A.page.waitForFunction(() => document.querySelector("#acp-fields").disabled, null, { timeout: 15000 });
    const firstAfter = await A.page.evaluate(() => ({
      fields: document.querySelector("#acp-fields").disabled,
      checked: document.querySelectorAll(".answer-checkbox:checked").length,
    }));
    record(S6, "別のタブでログアウトすると、このタブも鍵と表示を消す", firstAfter.fields && firstAfter.checked === 0,
      JSON.stringify(firstAfter));
    record(S6, "ログアウト後は保存した解除状態がない", (await idbRecord(A.page)) === null);

    // ── 7. アカウントの切り替えで、前のアカウントの鍵を引き継がない ──
    const S7 = "7 アカウントの切り替え";
    await login(A);
    await A.page.goto(`${BASE}/answers`);
    await answersState(A.page);
    await A.page.click("#unlock-here");
    await A.page.waitForFunction(() => !document.querySelector("#acp-fields").disabled, null, { timeout: 15000 });
    const firstUser = await A.page.evaluate(async () => (await import("/static/js/watashi/client.mjs")).unlockedKeyMaterial().userId);
    await logoutFromAccount(A.page);
    const B = { ...A, name: "解除テストB" };
    await register(B);
    await A.page.goto(`${BASE}/note`);
    const switched = await A.page.evaluate(async () => {
      const client = await import("/static/js/watashi/client.mjs");
      await new Promise((resolve) => setTimeout(resolve, 500));
      return client.unlockedKeyMaterial()?.userId || null;
    });
    record(S7, "別のアカウントに切り替えると、前のアカウントの鍵は使われない", switched !== firstUser, `${firstUser} -> ${switched}`);

    record("全体", "ページのスクリプトエラーがない", A.errors.length === 0, A.errors.join(" / "));
  } catch (error) {
    console.log("SCRIPT ERROR", error);
    record("全体", "スクリプトが最後まで動く", false, String(error));
  } finally {
    await A.page.screenshot({ path: `${OUT}/last.png`, fullPage: true }).catch(() => {});
    await browser.close();
  }
  fs.writeFileSync(path.join(OUT, "results.json"), JSON.stringify(results, null, 2));
  const passed = results.filter((item) => item.ok).length;
  console.log(`結果と画面の記録: ${OUT}`);
  console.log(`\n${passed}/${results.length} 件 OK`);
  process.exit(passed === results.length ? 0 : 1);
})();
