// 回答の画面とわたしノートは、開いた直後にパスキーの確認を自動で始めない。
// 利用者が「回答の暗号化を解除」を押したときだけ始める（iOS などで、利用者の操作から始まっていない
// パスキーの確認が断られ、「暗号化の解除を完了できませんでした」と出るのを防ぐ）。
import assert from "node:assert/strict";

const { bindAnswersPage } = await import("../app/static/js/watashi/answers-page.mjs");
const { bindNotePage } = await import("../app/static/js/watashi/note-page.mjs");

function element() {
  return {
    hidden: false,
    disabled: false,
    textContent: "",
    value: "",
    style: {},
    attributes: {},
    listeners: {},
    classList: { toggle() {} },
    addEventListener(name, callback) { this.listeners[name] = callback; },
    setAttribute(name, value) { this.attributes[name] = value; },
    getAttribute(name) { return this.attributes[name]; },
    focus() {},
    scrollIntoView() {},
  };
}

function page(hiddenAtStart = ["unlock-here", "login-here"]) {
  const nodes = new Map();
  const root = {
    getElementById(id) {
      if (!nodes.has(id)) {
        const node = element();
        node.hidden = hiddenAtStart.includes(id);
        nodes.set(id, node);
      }
      return nodes.get(id);
    },
    querySelectorAll() { return []; },
    querySelector() { return null; },
    defaultView: { location: { hash: "" }, confirm: () => false },
  };
  return { root, node: (id) => root.getElementById(id) };
}

function fakeClient({ authenticated = true, unlocked = false, unlockError = null } = {}) {
  const state = { unlocked, unlockCalls: 0, loads: 0 };
  return {
    state,
    async api(path) {
      if (path === "/api/v1/auth/session") return { authenticated, user_id: authenticated ? "user-1" : undefined };
      if (path === "/api/v1/answers/questions") return { questions: [] };
      throw new Error(`unexpected ${path}`);
    },
    getUnlockState() { return { authenticated, unlocked: state.unlocked }; },
    async unlock() {
      state.unlockCalls += 1;
      if (unlockError) throw unlockError;
      state.unlocked = true;
      return { ok: true };
    },
    async loadAnswerDocument() { state.loads += 1; return { revision: 0, document: null }; },
    async saveAnswerDocument() { throw new Error("not used"); },
  };
}

const cancelled = Object.assign(new Error("not allowed"), { name: "NotAllowedError" });

for (const [label, bind] of [["answers", bindAnswersPage], ["note", bindNotePage]]) {
  // ログイン済みで未解除: 開いただけでは解除を始めず、ボタンを出す。
  {
    const { root, node } = page();
    const client = fakeClient();
    await bind(root, client);
    assert.equal(client.state.unlockCalls, 0, `${label}: 開いた直後に自動で解除しない`);
    assert.equal(client.state.loads, 0, `${label}: 解除前に回答を読まない`);
    assert.equal(node("unlock-here").hidden, false, `${label}: 解除ボタンを出す`);
    assert.equal(node("unlock-here").disabled, false, `${label}: 解除ボタンを押せる`);
    assert.match(node("status").textContent, /押すと/);
    // ボタンを押したときに解除し、読み込む。
    await node("unlock-here").listeners.click();
    assert.equal(client.state.unlockCalls, 1);
    assert.equal(client.state.loads, 1);
    assert.equal(node("unlock-here").hidden, true, `${label}: 解除したらボタンを隠す`);
  }
  // 開いた時点で解除済み（同じページで解除した後など）なら、確認なしで読む。
  {
    const { root } = page();
    const client = fakeClient({ unlocked: true });
    await bind(root, client);
    assert.equal(client.state.unlockCalls, 0);
    assert.equal(client.state.loads, 1, `${label}: 解除済みなら読み込む`);
  }
  // 未ログイン: 解除ボタンは出さない。
  {
    const { root, node } = page();
    const client = fakeClient({ authenticated: false });
    await bind(root, client);
    assert.equal(client.state.unlockCalls, 0);
    assert.equal(node("unlock-here").hidden, true);
    assert.equal(node("login-here").hidden, false);
  }
  // 確認を取り消したとき: 案内を出し、自動でやり直さない。ボタンでもう一度押せる。
  {
    const { root, node } = page();
    const client = fakeClient({ unlockError: cancelled });
    await bind(root, client);
    await node("unlock-here").listeners.click();
    assert.equal(client.state.unlockCalls, 1, `${label}: 取り消し後に自動で繰り返さない`);
    assert.match(node("status").textContent, /暗号化の解除を完了できませんでした/);
    assert.equal(node("unlock-here").hidden, false);
    assert.equal(node("unlock-here").disabled, false);
  }
}

// わたしノートの「書き直す」から来たとき: 解除ボタン（ページの先頭）を押して読み込んだあと、その質問の位置へ戻る。
{
  const { root, node } = page();
  root.defaultView.location.hash = "#q-free";
  const question = node("q-free");
  let scrolled = 0;
  question.scrollIntoView = () => { scrolled += 1; };
  const client = fakeClient();
  await bindAnswersPage(root, client);
  assert.equal(scrolled, 1, "開いたときに、その質問へ移る");
  await node("unlock-here").listeners.click();
  assert.equal(scrolled, 2, "解除して読み込んだあと、もう一度その質問へ移る");
}

console.log("Unlock on demand passed");
