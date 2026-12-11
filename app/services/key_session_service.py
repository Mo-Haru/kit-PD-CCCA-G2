"""鍵の解除状態（方式B′）のサーバー側。

ブラウザは、解除した保管用鍵と受信用秘密鍵を、
  1. 端末で作った取り出し不可の AES-256-GCM 鍵（D、IndexedDB に置く）で暗号化し、
  2. その結果を、この表の鍵片（S、32バイト）で AES-256-GCM 暗号化して、
IndexedDB に置く。サーバーには、その暗号文も D も送られない。S だけでは何も復号できない。

S を渡すのは、同じログインセッションで、
  - 失効していない（ログアウト、ロック、パスキーの無効化、受信用鍵の更新、移行の完了、新しい解除で置き換え）
  - 最後の利用者の操作から15分以内（KEY_SESSION_IDLE_SECONDS）
  - 解除から4時間以内（KEY_SESSION_ABSOLUTE_SECONDS。操作では延ばさない）
の間だけ。期限切れ・失効では S を NULL にする（暗号的な消去）。

サーバー側で S を消しても、すでにブラウザのメモリに取り出された鍵までは消せない。
ブラウザ側の破棄（vault-session.mjs）とは別の処理として扱う。
"""

from __future__ import annotations

import hashlib
import secrets
import threading
import time
from datetime import timedelta, timezone

from flask import current_app, request
from sqlalchemy import and_, or_, update

from app.extensions import db
from app.models import AuthSession, KeySession, UserDataKey, utcnow
from app.services.support import ApiError, audit, b64decode, b64encode, expect_fields, iso, load_login

LOCKED_MESSAGE = "鍵の解除が切れました。もう一度、パスキーで解除してください。"


def _idle() -> timedelta:
    return timedelta(seconds=int(current_app.config["KEY_SESSION_IDLE_SECONDS"]))


def _absolute() -> timedelta:
    return timedelta(seconds=int(current_app.config["KEY_SESSION_ABSOLUTE_SECONDS"]))


def _erase(condition, reason: str, now) -> int:
    """条件に合う有効な鍵片を消す。消した件数を返す。コミットは呼び出し側。"""
    return db.session.execute(
        update(KeySession).where(condition, KeySession.secret.is_not(None))
        .values(secret=None, revoked_at=now, revoke_reason=reason)
        .execution_options(synchronize_session=False)
    ).rowcount


def erase_expired(now=None) -> int:
    """期限の切れた鍵片を消す（どのアカウントのものでも）。コミットは呼び出し側。

    期限を過ぎた鍵片は、消す前でも API では返さない（_active_row が時刻で判断する）。ここで行うのは、
    DB の値そのものを NULL にする消去で、API での拒否とは別の処理。消去は、
      - 鍵片を扱う API の呼び出しのついで（1つのプロセスで1分に1回まで。maybe_erase_expired）
      - 管理コマンド flask purge-key-sessions（公開環境では、systemd のタイマーなどで5分ごとに実行する）
    で行う。DB のバックアップやスナップショットには、取った時点で有効だった鍵片が残る（docs/morishita.md）。
    """
    now = now or utcnow()
    return _erase(
        or_(KeySession.last_activity_at <= now - _idle(), KeySession.absolute_expires_at <= now),
        "expired", now,
    )


PURGE_INTERVAL_SECONDS = 60
_purge_lock = threading.Lock()
_last_purge = 0.0


def maybe_erase_expired() -> int:
    """前の消去から1分以上たっていれば、期限切れの鍵片を消してコミットする。消した件数を返す。

    呼び出し側に、まだコミットしていない変更がないところで呼ぶ（ここでコミットするため）。
    """
    global _last_purge
    now_monotonic = time.monotonic()
    with _purge_lock:
        if now_monotonic - _last_purge < PURGE_INTERVAL_SECONDS:
            return 0
        _last_purge = now_monotonic
    erased = erase_expired()
    db.session.commit()
    return erased


def reset_purge_timer_for_test() -> None:
    global _last_purge
    with _purge_lock:
        _last_purge = 0.0


def revoke_all(reason: str, now=None) -> int:
    """すべての有効な鍵片を消す（公開環境の更新時の一括失効）。コミットは呼び出し側。"""
    return _erase(KeySession.id.is_not(None), reason, now or utcnow())


def revoke_for_session(session_id: str, reason: str, now=None) -> int:
    return _erase(KeySession.session_id == session_id, reason, now or utcnow())


def revoke_for_user(user_id: str, reason: str, now=None) -> int:
    return _erase(KeySession.user_id == user_id, reason, now or utcnow())


def revoke_for_passkey(passkey_id: str, reason: str, now=None) -> int:
    return _erase(KeySession.passkey_id == passkey_id, reason, now or utcnow())


def revoke_cookie_session(reason: str, now=None) -> str | None:
    """このブラウザが今持っているログインセッションを失効させる（ログイン・登録のし直し、アカウントの切り替え）。

    Cookie が上書きされても、前のセッションの行はサーバーに残るため、ここで明示的に失効させ、
    その鍵片も消す。失効させたセッションIDを返す。コミットは呼び出し側。
    """
    raw = request.cookies.get("wn_session")
    if not raw:
        return None
    try:
        token = b64decode(raw, exact=32)
    except ApiError:
        return None
    row = db.session.query(AuthSession).filter_by(token_hash=hashlib.sha256(token).digest()).one_or_none()
    if row is None:
        return None
    now = now or utcnow()
    if row.revoked_at is None:
        row.revoked_at = now
    revoke_for_session(row.id, reason, now)
    return row.id


def issue(user_id: str, session_row: AuthSession, passkey_id: str, data_key_id: str, now=None) -> dict:
    """パスキーでの解除（または登録）に成功したときに、新しい鍵片を作る。

    同じログインセッションの前の鍵片は消す（1つのログインセッションで有効な鍵片は1つだけ）。
    返す値には S が入る。応答は no-store（/api/ のため）。コミットは呼び出し側。
    """
    now = now or utcnow()
    erase_expired(now)
    revoke_for_session(session_row.id, "replaced", now)
    absolute = min(now + _absolute(), session_row.expires_at)
    row = KeySession(
        session_id=session_row.id,
        user_id=user_id,
        passkey_id=passkey_id,
        data_key_id=data_key_id,
        secret=secrets.token_bytes(32),
        last_activity_at=now,
        absolute_expires_at=absolute,
        created_at=now,
    )
    db.session.add(row)
    db.session.flush()
    audit("key_session_issued", "key_session", row.id, "success", actor_id=user_id)
    return view(row, include_secret=True)


def _iso_ms(value) -> str:
    utc = value.astimezone(timezone.utc)
    return utc.strftime("%Y-%m-%dT%H:%M:%S.") + f"{utc.microsecond // 1000:03d}Z"


def view(row: KeySession, *, include_secret: bool = False) -> dict:
    idle_at = row.last_activity_at + _idle()
    body = {
        "id": row.id,
        "user_id": row.user_id,
        "data_key_id": row.data_key_id,
        # 先に来る方の期限。ブラウザはこの時刻に状態を確かめ直す。
        "idle_expires_at": iso(min(idle_at, row.absolute_expires_at)),
        "absolute_expires_at": iso(row.absolute_expires_at),
        # 発行の時刻（ミリ秒まで）。ブラウザは、保存した記録の新旧をこれで比べ、
        # 古いタブの遅れた保存が、新しい解除状態の記録を上書きしないようにする。
        "issued_at": _iso_ms(row.created_at),
    }
    if include_secret:
        body["secret"] = b64encode(row.secret)
    return body


def _active_row(session_row: AuthSession, key_session_id: str | None = None):
    """このログインセッションの有効な鍵片。無ければ None。期限切れを見つけたら消す。"""
    now = utcnow()
    query = db.session.query(KeySession).filter(
        KeySession.session_id == session_row.id,
        KeySession.secret.is_not(None),
        KeySession.revoked_at.is_(None),
    )
    if key_session_id is not None:
        query = query.filter(KeySession.id == key_session_id)
    row = query.order_by(KeySession.created_at.desc()).first()
    if row is None:
        return None
    expired = row.last_activity_at <= now - _idle() or row.absolute_expires_at <= now
    data_key = db.session.get(UserDataKey, row.data_key_id)
    stale = (row.passkey_id != session_row.passkey_id or row.user_id != session_row.user_id
             or data_key is None or data_key.user_id != row.user_id or data_key.retired_at is not None)
    if expired or stale:
        _erase(KeySession.id == row.id, "expired" if expired else "stale", now)
        db.session.commit()
        return None
    return row


def require_unlocked(session_row: AuthSession) -> KeySession:
    """鍵を解除している（有効な鍵片がある）ログインセッションだけに許す操作で使う。

    コードは以前の15分の再認証と同じ reauth_required にして、既存の画面の扱い（解除をやり直す案内）を使う。
    """
    maybe_erase_expired()
    row = _active_row(session_row)
    if row is None:
        raise ApiError("reauth_required", 403, LOCKED_MESSAGE)
    return row


def _key_session_id(body: dict) -> str:
    expect_fields(body, {"key_session_id"})
    value = body.get("key_session_id")
    if not isinstance(value, str) or not value or len(value) > 36:
        raise ApiError("invalid_key_session", 400, "解除の状態を確認できません。")
    return value


def open_secret(body: dict) -> dict:
    """ページを開いたときに、保存した解除状態を開くための鍵片を返す。無操作の時間は延ばさない。"""
    key_session_id = _key_session_id(body)
    _user, session_row, _passkey = load_login()
    maybe_erase_expired()
    row = _active_row(session_row, key_session_id)
    if row is None:
        raise ApiError("key_session_unavailable", 404, LOCKED_MESSAGE)
    return {"key_session": view(row, include_secret=True)}


def status(body: dict) -> dict:
    """解除の状態と期限だけを返す（鍵片は返さない）。無操作の時間は延ばさない。"""
    key_session_id = _key_session_id(body)
    _user, session_row, _passkey = load_login()
    maybe_erase_expired()
    row = _active_row(session_row, key_session_id)
    if row is None:
        return {"active": False}
    return {"active": True, "key_session": view(row)}


def record_activity(body: dict) -> dict:
    """利用者の操作があったことを記録する。サーバーの時計を使い、切れた状態は生き返らせない。

    ブラウザは、利用者の操作（クリック、キー入力など）があったときだけ送る。自動の通信では送らない。
    絶対期限（解除から4時間）はここでは延びない。
    """
    key_session_id = _key_session_id(body)
    _user, session_row, _passkey = load_login()
    now = utcnow()
    minimum = timedelta(seconds=int(current_app.config["KEY_SESSION_ACTIVITY_MIN_SECONDS"]))
    db.session.execute(
        update(KeySession).where(
            KeySession.id == key_session_id,
            KeySession.session_id == session_row.id,
            KeySession.secret.is_not(None),
            KeySession.revoked_at.is_(None),
            KeySession.last_activity_at > now - _idle(),
            KeySession.last_activity_at <= now - minimum,
            KeySession.absolute_expires_at > now,
        ).values(last_activity_at=now).execution_options(synchronize_session=False)
    )
    db.session.commit()
    row = _active_row(session_row, key_session_id)
    if row is None:
        return {"active": False}
    return {"active": True, "key_session": view(row)}


def lock(body: dict) -> dict:
    """ブラウザがロックしたとき（利用者の操作、無操作・4時間の期限など）。指定した鍵片だけを消す。

    消すのは、このログインセッションの、指定した解除状態（key_session_id）の鍵片だけ。古いタブから遅れて
    届いたロックの要求が、別のタブで新しく解除した鍵片を消さないようにするため。指定した鍵片が無い・
    すでに消えている・別のログインセッションのものなら、何もしない（応答は同じ）。
    """
    key_session_id = _key_session_id(body)
    user, session_row, _passkey = load_login()
    erased = _erase(and_(KeySession.id == key_session_id, KeySession.session_id == session_row.id),
                    "locked", utcnow())
    if erased:
        audit("key_session_locked", "key_session", key_session_id, "success", actor_id=user.id)
    db.session.commit()
    return {"ok": True}


def unlocked_state(session_row: AuthSession) -> bool:
    return _active_row(session_row) is not None
