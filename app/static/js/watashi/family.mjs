import {
  api, getUnlockState, loadAnswerDocument, openOwnerCopy, openReceivedShare, postWithStepUp, restoreUnlock, unlock,
} from "./client.mjs";
import { entriesFromPayload, fillAnswerList } from "./crypto.mjs";
import { toIso } from "./family-share-flow.mjs";
import { notify } from "./site-alert.mjs";
import qrcode from "../../vendor/qrcode-generator-2.0.4.mjs";
import { hideConfirmation, showConfirmation } from "./family-confirmation.mjs";

const status = document.querySelector("#status");
const incoming = document.querySelector("#incoming");
const connections = document.querySelector("#connections");
const shares = document.querySelector("#shares");
const received = document.querySelector("#received");
let catalog = { categories: [], questions: [] };
let decryptedAnswers = null;
let answersReady = false;
let hasActiveFamily = false;
let authenticated = false;
let unlocking = false;
let knownUser = null;
let needsReauth = false;
let activeDetail = null;
let detailSequence = 0;
let detailTrigger = null;
const stateName = state => ({ active: "共有中", stopped: "停止済み", expired: "期限切れ", key_pending: "再共有が必要" }[state] || state);
const shareState = share => share.status !== "stopped" && share.expires_at && new Date(share.expires_at).getTime() <= Date.now() ? "expired" : share.status;
const node = id => document.querySelector(`#${id}`);
let confirmationLink = "";

function show(text, error = false) {
  notify(document, status, text, error);
  if (node("family-detail")?.open) node("family-detail-status").textContent = text;
  if (node("invite-dialog")?.open) node("invite-dialog-status").textContent = text;
}

function syncFamilyControls() {
  const ready = authenticated && answersReady && getUnlockState().unlocked;
  // 暗号化された回答を開くとき・招待を作るときに、その場でパスキーの本人確認をする。
  for (const id of ["invite-open", "invite-qr"]) node(id).disabled = !authenticated || unlocking;
  node("invite-start").disabled = !authenticated;
  node("family-edit").disabled = !authenticated || !hasActiveFamily;
  if (!hasActiveFamily) setEditing(false);
  // 共有の開始は、共有できる家族がいるときだけ。ロック解除は開始後の画面で行う。
  node("share-start").disabled = !authenticated || !hasActiveFamily;
  node("share-start-help").hidden = !authenticated || hasActiveFamily;
}

// 家族の一覧は、「編集」を押したときだけ「家族から外す」を出す。
let editing = false;
function setEditing(value) {
  editing = value;
  node("connections").dataset.editing = String(value);
  node("family-edit").textContent = value ? "完了" : "編集";
  node("family-edit").setAttribute("aria-pressed", String(value));
}

function closeInvite() {
  // 招待リンクとQRコードは、閉じたら消す。
  node("invite-link").textContent = "";
  node("invite-qr-output").replaceChildren();
  node("invite-output").hidden = true;
  if (node("invite-dialog").open) node("invite-dialog").close();
  node("invite-start").focus?.();
}

// 上の数の表示。件数は、画面に出している一覧と同じ数え方にする。
function showStats(stats) {
  const text = value => (value === null ? "—" : String(value));
  node("stat-family").textContent = text(stats?.family ?? null);
  node("stat-sharing").textContent = text(stats?.sharing ?? null);
  node("stat-received").textContent = text(stats?.received ?? null);
  node("stat-attention").textContent = text(stats?.attention ?? null);
  const attention = (stats?.attention ?? 0) > 0;
  node("stat-attention-tile").dataset.attention = String(attention);
  // 色だけで伝えない。印と文言も出す。
  node("stat-attention-mark").textContent = attention ? "⚠ " : "";
  node("stat-attention-note").textContent = attention ? "確認してください" : "対応が必要なものはありません";
}

function button(label, action) {
  const element = document.createElement("button");
  element.type = "button";
  element.textContent = label;
  element.addEventListener("click", async () => {
    try { await action(); }
    catch (error) { showError(error); }
  });
  return element;
}

function shareCard(label, state, action) {
  const element = button("", action);
  element.className = "sharing-issued-card";
  element.dataset.shareState = state;
  const summary = document.createElement("span");
  summary.className = "sharing-issued-summary";
  summary.textContent = label;
  const open = document.createElement("span");
  open.className = "sharing-issued-open";
  open.textContent = "開く";
  element.append(summary, open);
  return element;
}

async function syncAccess() {
  const session = await api("/api/v1/auth/session");
  authenticated = session.authenticated;
  if (knownUser && knownUser !== session.user_id) {
    answersReady = false;
    decryptedAnswers = null;
    closeInvite();
    confirmationLink = "";
    hideConfirmation(node);
    closeFamilyDetail();
    showStats(null);
    syncFamilyControls();
    throw new Error("アカウントが変わりました。ページを開き直してください。");
  }
  if (session.user_id) knownUser = session.user_id;
  if (!session.authenticated) {
    node("lock-state").textContent = "ヘッダーからログインしてください。";
    syncFamilyControls();
    return session;
  }
  // 別の画面で解除していれば、パスキーの確認なしで鍵を戻す。
  if (!getUnlockState().unlocked && !needsReauth) await restoreUnlock();
  if (getUnlockState().unlocked && !answersReady && !needsReauth) {
    const loaded = await loadAnswerDocument();
    decryptedAnswers = loaded.document;
    answersReady = true;
  }
  node("lock-state").textContent = `${session.display_name} さん：暗号化された回答を開くときに、パスキーで解除します（解除は、ほかの画面へ移っても、操作のない時間が15分になるまで続きます）。家族の最終承認と共有期限の延長では、そのたびに本人確認をします。`;
  syncFamilyControls();
  return session;
}

function closeFamilyDetail() {
  detailSequence += 1;
  activeDetail = null;
  node("family-detail-body").replaceChildren();
  if (node("family-detail").open) node("family-detail").close();
  if (detailTrigger?.isConnected === false) node("share-start").focus();
  else detailTrigger?.focus();
  detailTrigger = null;
}

function syncDetailStops() {
  node("family-stop").hidden = activeDetail?.kind !== "own";
  node("family-stop").disabled = !activeDetail?.share || activeDetail.share.status === "stopped";
  node("family-stop").textContent = activeDetail?.share?.status === "stopped" ? "配信停止済み" : "配信停止";
}

async function openFamilyDetail(id, kind, opener) {
  const ticket = ++detailSequence;
  if (opener) detailTrigger = opener;
  activeDetail = { id, kind, share: null };
  node("family-detail-body").replaceChildren();
  node("family-detail-status").textContent = "共有内容を読み込んでいます…";
  node("family-detail-unlock").hidden = true;
  node("family-detail-title").textContent = kind === "own" ? "家族に共有した内容" : "家族から共有された内容";
  if (!node("family-detail").open) node("family-detail").showModal();
  syncDetailStops();
  try {
    await syncAccess();
    const result = await api(kind === "own" ? "/api/v1/family/shares" : `/api/v1/family/received/${id}`);
    if (ticket !== detailSequence || !node("family-detail").open) return;
    const share = kind === "own" ? result.shares.find(share => share.id === id) : result.share;
    if (!share) throw new Error("この共有は見つかりません。停止・期限切れなどの可能性があります。");
    activeDetail.share = share;
    syncDetailStops();
    const own = kind === "own" ? buildOwnDetail(share) : { body: document.createElement("div"), answers: document.createElement("div") };
    if (kind !== "own") {
      const facts = document.createElement("p");
      facts.textContent = `${share.owner_display_name || "家族"} さんから · ${stateName(share.status)} · 版 ${share.current_version}`;
      own.body.append(facts, own.answers);
    }
    node("family-detail-body").append(own.body);
    let ready = answersReady && getUnlockState().unlocked;
    if (!ready) {
      // 暗号化された回答を開くので、ここでパスキーの本人確認を求める。
      node("family-detail-status").textContent = "暗号化された回答を開くため、パスキーで本人確認をします…";
      try { await unlockFamily(); }
      catch (error) {
        if (ticket === detailSequence) { showError(error); node("family-detail-unlock").hidden = false; }
        return;
      }
      if (ticket !== detailSequence || !node("family-detail").open) return;
      ready = answersReady && getUnlockState().unlocked;
    }
    node("family-detail-unlock").hidden = ready;
    if (!ready) {
      node("family-detail-status").textContent = "回答は暗号化されています。本人確認をすると、共有内容を表示できます。";
      return;
    }
    if (kind !== "own" && !share.current) throw new Error("家族の鍵が変わったため、再共有されるまで内容を表示できません。");
    if (kind === "own" && !share.owner_copy) {
      node("family-detail-status").textContent = "発行時点の回答の控えがありません。共有設定と更新操作を表示しています。";
      return;
    }
    const payload = kind === "own" ? await openOwnerCopy(share) : await openReceivedShare(share);
    if (ticket !== detailSequence || !node("family-detail").open) return;
    fillAnswerList(own.answers, entriesFromPayload(payload, catalog));
    node("family-detail-status").textContent = kind === "own" ? "発行時点の回答を表示しています。" : "家族から共有された回答を復号して表示しています。";
  } catch (error) {
    if (ticket === detailSequence) node("family-detail-status").textContent = error.message || "共有内容を表示できませんでした。";
  }
}

async function stopFamilyDetail() {
  if (!activeDetail?.share || activeDetail.kind !== "own" || activeDetail.share.status === "stopped") return;
  if (!globalThis.confirm("この共有を停止しますか？\n停止すると、この家族への回答の配信が止まります。相手が保存済みの回答は削除されません。")) return;
  const current = activeDetail;
  node("family-stop").disabled = true;
  try {
    await api(`/api/v1/family/shares/${current.id}/stop`, { method: "POST", body: {} });
    current.share.status = "stopped";
    if (activeDetail === current) node("family-detail-status").textContent = "配信を停止しました。相手の次の取得から反映されます。";
    await refresh();
    if (node("family-detail").open && activeDetail?.id === current.id) {
      await openFamilyDetail(current.id, "own");
      node("family-detail-status").textContent = "配信を停止しました。相手の次の取得から反映されます。";
    }
  } catch (error) {
    showError(error);
    if (activeDetail === current) node("family-detail-status").textContent = error.message;
  } finally { syncDetailStops(); }
}

function showError(error) {
  if (error.code === "reauth_required" || error.status === 401) {
    needsReauth = true;
    answersReady = false;
    decryptedAnswers = null;
    syncFamilyControls();
    if (node("family-detail").open) {
      node("family-detail-body").replaceChildren();
      node("family-detail-unlock").hidden = false;
    }
  }
  const cancelled = ["NotAllowedError", "AbortError"].includes(error.name);
  show(error.code === "reauth_required" ? "本人確認の期限が切れました。もう一度、パスキーで本人確認をしてください。"
    : cancelled ? "本人確認を完了できませんでした。もう一度お試しください。" : error.message || "操作できませんでした。", true);
}

async function unlockFamily() {
  if (unlocking) return;
  unlocking = true;
  syncFamilyControls();
  try {
    await unlock();
    const loaded = await loadAnswerDocument();
    decryptedAnswers = loaded.document;
    answersReady = true;
    needsReauth = false;
    await refresh();
    show("本人確認ができました。");
  } finally { unlocking = false; syncFamilyControls(); }
}

async function createInvitation(withQr) {
  // 招待リンクの作成には、本人確認は要らない（家族に登録するには、最終承認での本人確認が要る）。
  const created = await api("/api/v1/family/invitations", { method: "POST", body: { kind: "open" } });
  const link = new URL(created.invite_path, location.origin);
  link.hash = `token=${created.token}`;
  node("invite-link").textContent = link.toString();
  node("invite-output").hidden = false;
  node("invite-qr-output").replaceChildren();
  if (withQr) {
    const code = qrcode(0, "M");
    code.addData(link.toString());
    code.make();
    const image = document.createElement("img");
    image.src = code.createDataURL(6, 4);
    image.alt = "家族への招待QRコード";
    node("invite-qr-output").append(image);
  }
  show(withQr ? "招待QRコードを作成しました。家族に読み取ってもらってください。" : "招待リンクを作成しました。家族に送ってください。");
  await refresh();
}


function buildOwnDetail(share) {
    const item = document.createElement("div");
    item.textContent = `${share.recipient_display_name || "家族"} さんへ · ${stateName(share.status)} · 版 ${share.current_version} · 期限 ${share.expires_at || "なし"}`;
    const view = document.createElement("div");
    item.append(view);
    if (share.status === "key_pending") {
      item.append(document.createTextNode(" 相手の受信用鍵が変わっています。確認した現在の鍵で更新してください。"));
    }
    if (share.owner_copy) {
      item.append(button("今の内容", async () => {
        try {
          const opened = await openOwnerCopy(share);
          fillAnswerList(view, entriesFromPayload(opened, catalog));
        } catch (error) {
          showError(error);
        }
      }));
    }
    if (share.status !== "stopped" && shareState(share) !== "expired") {
      // 内容の選び直しと再確認は、共有を開始する画面と同じ手順で行う。
      item.append(button("内容を選び直して更新", () => {
        globalThis.location.assign(`/family/share?update=${encodeURIComponent(share.id)}`);
      }));
    }
    item.append(button("過去の版", async () => {
      try {
        const history = await api(`/api/v1/family/shares/${share.id}/history`);
        const box = view;
        box.replaceChildren();
        for (const copy of history.history) {
          box.append(button(`版 ${copy.version} を表示`, async () => {
            const opened = await openOwnerCopy({ id: share.id, owner_copy: copy });
            fillAnswerList(box, entriesFromPayload(opened, catalog));
          }));
        }
      } catch (error) {
        showError(error);
      }
    }));
    const expiryPanel = document.createElement("div");
    expiryPanel.hidden = true;
    item.append(button("期限を変更", () => { expiryPanel.hidden = !expiryPanel.hidden; }));
    const expiry = document.createElement("input");
    expiry.type = "datetime-local";
    if (share.expires_at) {
      const date = new Date(share.expires_at);
      expiry.value = new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
    }
    expiry.id = `share-expiry-${share.id}`;
    expiry.className = "md-field-control";
    const expiryField = document.createElement("div");
    expiryField.className = "md-field md-field--raised";
    const expiryLabel = document.createElement("label");
    expiryLabel.className = "md-field-label";
    expiryLabel.htmlFor = expiry.id;
    expiryLabel.textContent = "変更後の期限";
    expiryField.append(expiryLabel, expiry);
    expiryPanel.append(expiryField, button("変更を保存", async () => {
      try {
        // 期限を延ばすときは、サーバーが本人確認を求めるので、この共有・この期限のための本人確認をして送り直す。
        await postWithStepUp(`/api/v1/family/shares/${share.id}/expiry`, { expires_at: toIso(expiry.value) });
        expiryPanel.hidden = true;
        node("family-detail-status").textContent = "共有期限を変更しました。受信者の次の取得から反映されます。";
        await refresh();
        if (node("family-detail").open && activeDetail?.id === share.id) {
          await openFamilyDetail(share.id, "own");
          node("family-detail-status").textContent = "共有期限を変更しました。受信者の次の取得から反映されます。";
        }
      } catch (error) {
        showError(error);
      }
    }));
    item.append(expiryPanel);
    return { body: item, answers: view };
}

async function refresh() {
  const session = await syncAccess();
  if (!session.authenticated) return;
  const [invitationBody, connectionBody, ownBody, receivedBody] = await Promise.all([
    api("/api/v1/family/invitations"),
    api("/api/v1/family/connections"),
    api("/api/v1/family/shares"),
    api("/api/v1/family/received"),
  ]);
  incoming.replaceChildren();
  for (const invitation of invitationBody.invitations) {
    const item = document.createElement("li");
    item.className = "record-card";
    const states = { pending: "承諾を待っています", awaiting_sender: "家族登録の確認待ち", accepted: "家族に登録済み", expired: "期限切れ", rejected: "取り消し済み" };
    item.textContent = `${invitation.incoming ? invitation.sender_display_name || "家族" : invitation.recipient_display_name || "招待した方"} · ${states[invitation.status] || "招待終了"}`;
    if (!invitation.incoming && invitation.status === "awaiting_sender") {
      // 表示名は申請者が自由に付けられる。本人から直接受け取った確認コードかリンクでだけ追加する。
      const help = document.createElement("p");
      help.className = "note";
      help.textContent = "申請した家族本人から受け取った確認コードを入力するか、確認リンクを開いてください。表示名だけで追加しないでください。";
      const code = document.createElement("input");
      code.type = "text";
      code.id = `confirm-code-${invitation.id}`;
      code.className = "md-field-control";
      code.autocomplete = "off";
      code.spellcheck = false;
      code.maxLength = 9;
      code.placeholder = "例: ABCD-EFGH";
      const label = document.createElement("label");
      label.className = "md-field-label";
      label.htmlFor = code.id;
      label.textContent = "確認コード";
      const field = document.createElement("div");
      field.className = "md-field md-field--raised";
      field.append(label, code);
      item.append(help, field, button("確認コードで家族に追加", async () => {
        if (!code.value.trim()) {
          show("申請した家族から受け取った確認コードを入力してください。", true);
          return;
        }
        // 家族の最終承認には、この招待・このコードのための本人確認が要る。
        const result = await postWithStepUp(`/api/v1/family/invitations/${invitation.id}/confirm`, { code: code.value });
        show(`${result.recipient_display_name || "家族"} さんを家族に追加しました。`);
        await refresh();
      }));
    }
    if (invitation.incoming && invitation.status === "awaiting_sender") {
      item.append(button("確認コードを再発行", async () => {
        if (!globalThis.confirm("確認リンクと確認コードを作り直しますか？\n前に渡したリンクとコードは使えなくなります。")) return;
        const result = await api(`/api/v1/family/invitations/${invitation.id}/confirmation`, { method: "POST", body: {} });
        confirmationLink = showConfirmation(node, result.confirmation, location.origin);
        show("新しい確認リンクと確認コードを表示しました。招待した方に直接渡してください。");
        node("confirmation-output").scrollIntoView?.({ block: "nearest" });
      }));
    }
    if (invitation.status === "pending" || invitation.status === "awaiting_sender") {
      item.append(button("取り消し", async () => {
        try {
          await api(`/api/v1/family/invitations/${invitation.id}/reject`, { method: "POST", body: {} });
          await refresh();
        } catch (error) {
          showError(error);
        }
      }));
    }
    incoming.append(item);
  }
  connections.replaceChildren();
  hasActiveFamily = connectionBody.connections.some(connection => connection.status === "active");
  showStats({
    family: connectionBody.connections.filter(connection => connection.status === "active").length,
    sharing: ownBody.shares.filter(share => shareState(share) === "active").length,
    received: receivedBody.shares.filter(share => shareState(share) === "active").length,
    // 家族登録の確認待ちと、相手の鍵が変わって再共有が必要な共有。
    attention: invitationBody.invitations.filter(invitation => invitation.status === "awaiting_sender").length
      + ownBody.shares.filter(share => shareState(share) === "key_pending").length,
  });
  if (!connectionBody.connections.length) connections.textContent = "家族はまだいません。「家族の招待」から招待してください。";
  for (const connection of connectionBody.connections) {
    const item = document.createElement("li");
    item.className = "record-card";
    const name = document.createElement("span");
    name.textContent = connection.other_display_name || "家族";
    const state = document.createElement("span");
    state.className = "family-availability";
    state.textContent = connection.status === "active" ? "✓" : "−";
    state.setAttribute("role", "img");
    state.setAttribute("aria-label", connection.status === "active" ? "共有できる家族" : "登録解除済み");
    if (connection.status !== "active") item.append(state, name);
    else {
      // 編集中だけ、名前の左に赤い削除ボタンを出す。
      const displayName = connection.other_display_name || "家族";
      const remove = button("削除", async () => {
        if (!globalThis.confirm(`${displayName} さんを家族から外しますか？\n${displayName} さんへの共有は止まります。相手が保存済みの内容は消せません。`)) return;
        await api(`/api/v1/family/connections/${connection.id}/disconnect`, { method: "POST", body: {} });
        show("家族の登録を解除し、共有を停止しました。相手が保存済みの内容は消せません。");
        await refresh();
      });
      remove.className = "family-remove button-danger";
      remove.setAttribute("aria-label", `${displayName} さんを家族から外す`);
      item.append(remove, state, name);
    }
    connections.append(item);
  }
  shares.replaceChildren();
  for (const share of ownBody.shares) {
    const card = document.createElement("li");
    card.className = "record-card";
    const state = shareState(share);
    const open = shareCard(`${share.recipient_display_name || "家族"} に共有 · ${stateName(state)}`, state, () => openFamilyDetail(share.id, "own", open));
    card.append(open);
    shares.append(card);
  }
  received.replaceChildren();
  for (const share of receivedBody.shares) {
    const card = document.createElement("li");
    card.className = "record-card";
    const state = shareState(share);
    const open = shareCard(`${share.owner_display_name || "家族"} さんからの共有 · ${stateName(state)}`, state, () => openFamilyDetail(share.id, "received", open));
    card.append(open);
    received.append(card);
  }
  if (!ownBody.shares.length) shares.textContent = "家族に共有した回答はまだありません。";
  if (!receivedBody.shares.length) received.textContent = "家族から共有された回答はまだありません。";
  syncFamilyControls();
}

if (document.querySelector("#family-page")) {
  node("share-start").addEventListener("click", () => globalThis.location.assign("/family/share"));
  node("family-edit").addEventListener("click", () => setEditing(!editing));
  node("invite-start").addEventListener("click", () => node("invite-dialog").showModal());
  for (const id of ["invite-close-top", "invite-close-bottom"]) node(id).addEventListener("click", closeInvite);
  node("invite-dialog").addEventListener("cancel", event => { event.preventDefault(); closeInvite(); });
  node("invite-open").addEventListener("click", () => createInvitation(false).catch(showError));
  node("invite-qr").addEventListener("click", () => createInvitation(true).catch(showError));
  node("family-close").addEventListener("click", closeFamilyDetail);
  node("family-detail").addEventListener("cancel", event => { event.preventDefault(); closeFamilyDetail(); });
  node("family-detail").addEventListener("close", () => {
    detailSequence += 1;
    node("family-detail-body").replaceChildren();
  });
  node("family-stop").addEventListener("click", stopFamilyDetail);
  node("family-detail-unlock").addEventListener("click", async () => {
    try {
      await unlockFamily();
      if (activeDetail) await openFamilyDetail(activeDetail.id, activeDetail.kind);
    } catch (error) { showError(error); }
  });
  node("copy-confirmation").addEventListener("click", async () => {
    if (!confirmationLink) return;
    try {
      await navigator.clipboard.writeText(confirmationLink);
      show("確認リンクをコピーしました。招待した方に直接渡してください。");
    } catch (_error) {
      show("コピーできなかったので、表示中のリンクを選んで渡してください。", true);
    }
  });
  document.querySelector("#copy-invite").addEventListener("click", async () => {
    const link = document.querySelector("#invite-link").textContent;
    if (!link) {
      show("先に招待リンクを作ってください。", true);
      return;
    }
    try {
      await navigator.clipboard.writeText(link);
      show("招待リンクをコピーしました。");
    } catch (_error) {
      show("コピーできなかったので、表示中のリンクを選んで共有してください。", true);
    }
  });

  api("/api/v1/answers/questions").then((body) => {
    catalog = body;
  }).catch((error) => show(error.message, true));

  refresh().catch((error) => show(error.message, true));
}
