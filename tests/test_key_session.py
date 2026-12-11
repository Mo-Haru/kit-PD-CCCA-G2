"""鍵の解除状態（方式B′）と、操作専用の再認証（PR2）。

- サーバーの鍵片 S は、同じログインセッションで、無操作15分以内・解除から4時間以内の間だけ返る。
- 自動の通信（取得・状態の確認）では無操作の時間を延ばさない。絶対期限は操作でも延ばさない。
- ログアウト・アカウントの切り替え・パスキーの無効化・鍵の更新・移行の完了で失効させる。
- 重要な操作は、その操作・対象・内容のための新しい本人確認でだけ通す（「何分以内に認証したか」では通さない）。
"""

from __future__ import annotations

import base64
import json
import secrets
import subprocess
from datetime import timedelta
from pathlib import Path

import pytest
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF
from sqlalchemy import inspect, text

from app.extensions import db
from app.models import AuditLog, AuthSession, KeySession, PasskeyCredential, User, utcnow
from app.schema_upgrade import apply_schema_upgrades
from app.services.support import b64encode
from tests.soft_passkey import SoftPasskey
from tests.test_protection import (
    ORIGIN, connect_pair, envelope, hpke_keypair, login, post, put, qr_body, register, share_payload, stamp,
    with_step_up,
)

ROOT = Path(__file__).resolve().parents[1]


@pytest.fixture
def client(app):
    with app.app_context():
        db.create_all()
    return app.test_client()


def unlock(client, passkey):
    options = post(client, "/api/v1/auth/unlock/options")
    assert options.status_code == 200, options.get_json()
    credential = passkey.authenticate(options.get_json()["public_key"], ORIGIN)
    response = post(client, "/api/v1/auth/unlock/verify", {"credential": credential})
    assert response.status_code == 200, response.get_json()
    return response.get_json()["key_session"]


def open_secret(client, key_session_id):
    return post(client, "/api/v1/auth/key-session/open", {"key_session_id": key_session_id})


def status(client, key_session_id):
    return post(client, "/api/v1/auth/key-session/status", {"key_session_id": key_session_id}).get_json()


def row(app, key_session_id):
    with app.app_context():
        found = db.session.get(KeySession, key_session_id)
        db.session.expunge(found)
        return found


def shift(app, key_session_id, **changes):
    with app.app_context():
        found = db.session.get(KeySession, key_session_id)
        for name, value in changes.items():
            setattr(found, name, value)
        db.session.commit()


def save_answer(client, owner, revision=0):
    return put(client, "/api/v1/answers/current", {
        "expected_revision": revision,
        "data_key_id": owner["data_key_id"],
        "nonce": b64encode(secrets.token_bytes(12)),
        "ciphertext": b64encode(secrets.token_bytes(40)),
        "crypto_version": 1,
        "schema_version": 1,
    })


# ---- 鍵片の発行・取得 --------------------------------------------------------------

def test_registration_and_unlock_issue_a_key_session_secret(client, app):
    passkey, created, _public = register(client)
    issued = created["key_session"]
    assert len(base64.urlsafe_b64decode(issued["secret"] + "==")) == 32
    assert issued["user_id"] == created["user_id"] and issued["data_key_id"] == created["data_key_id"]
    opened = open_secret(client, issued["id"])
    assert opened.status_code == 200
    assert opened.get_json()["key_session"]["secret"] == issued["secret"]
    assert "no-store" in opened.headers["Cache-Control"]
    # 解除し直すと新しい鍵片になり、前の鍵片は消える（1つのログインセッションで1つだけ）。
    again = unlock(client, passkey)
    assert again["secret"] != issued["secret"]
    assert open_secret(client, issued["id"]).status_code == 404
    assert row(app, issued["id"]).secret is None
    assert row(app, issued["id"]).revoke_reason == "replaced"
    assert client.get("/api/v1/auth/session").get_json()["unlocked"] is True


def test_secret_is_never_written_to_the_audit_log(client, app):
    _passkey, created, _public = register(client)
    secret = created["key_session"]["secret"]
    open_secret(client, created["key_session"]["id"])
    with app.app_context():
        logged = " ".join(f"{row.target_type} {row.target_id} {row.error_code}" for row in db.session.query(AuditLog).all())
    assert secret not in logged


def test_open_and_status_do_not_extend_idle_time_but_activity_does(client, app):
    _passkey, created, _public = register(client)
    key_session_id = created["key_session"]["id"]
    ten_minutes_ago = utcnow() - timedelta(minutes=10)
    shift(app, key_session_id, last_activity_at=ten_minutes_ago)
    open_secret(client, key_session_id)
    status(client, key_session_id)
    assert row(app, key_session_id).last_activity_at == ten_minutes_ago, "取得・確認では延ばさない"
    active = post(client, "/api/v1/auth/key-session/activity", {"key_session_id": key_session_id}).get_json()
    assert active["active"] is True
    assert row(app, key_session_id).last_activity_at > ten_minutes_ago, "利用者の操作の知らせでは延ばす"


def test_activity_uses_the_server_clock_and_cannot_set_times(client, app):
    _passkey, created, _public = register(client)
    key_session_id = created["key_session"]["id"]
    forged = post(client, "/api/v1/auth/key-session/activity", {
        "key_session_id": key_session_id, "last_activity_at": "2099-01-01T00:00:00Z",
    })
    assert forged.status_code == 400
    assert forged.get_json()["error"] == "unexpected_field"


def test_idle_timeout_erases_the_secret_and_cannot_be_revived(client, app):
    _passkey, created, _public = register(client)
    key_session_id = created["key_session"]["id"]
    shift(app, key_session_id, last_activity_at=utcnow() - timedelta(minutes=16))
    # 切れたあとの「操作の知らせ」では生き返らない。
    revived = post(client, "/api/v1/auth/key-session/activity", {"key_session_id": key_session_id}).get_json()
    assert revived == {"active": False}
    assert open_secret(client, key_session_id).status_code == 404
    assert status(client, key_session_id) == {"active": False}
    stored = row(app, key_session_id)
    assert stored.secret is None and stored.revoke_reason == "expired"
    # 解除の切れたログインセッションからは、回答の保存も共有の操作もできない。
    refused = save_answer(client, created)
    assert refused.status_code == 403 and refused.get_json()["error"] == "reauth_required"
    assert client.get("/api/v1/auth/session").get_json()["unlocked"] is False


def test_absolute_limit_is_not_extended_by_activity(client, app):
    _passkey, created, _public = register(client)
    key_session_id = created["key_session"]["id"]
    absolute = row(app, key_session_id).absolute_expires_at
    created_at = row(app, key_session_id).created_at
    assert timedelta(hours=3, minutes=59) < absolute - created_at <= timedelta(hours=4)
    shift(app, key_session_id, last_activity_at=utcnow() - timedelta(minutes=5))
    post(client, "/api/v1/auth/key-session/activity", {"key_session_id": key_session_id})
    assert row(app, key_session_id).absolute_expires_at == absolute, "操作では絶対期限を延ばさない"
    shift(app, key_session_id, created_at=utcnow() - timedelta(hours=5), absolute_expires_at=utcnow() - timedelta(seconds=1))
    active = post(client, "/api/v1/auth/key-session/activity", {"key_session_id": key_session_id}).get_json()
    assert active == {"active": False}
    assert open_secret(client, key_session_id).status_code == 404


def test_secret_is_bound_to_the_login_session_and_account(client, app):
    passkey, created, _public = register(client, "本人")
    key_session_id = created["key_session"]["id"]
    # 同じアカウントでも、別のブラウザ（別のログインセッション）では取得できない。
    other_browser = app.test_client()
    logged, _credential = login(other_browser, passkey)
    assert logged.status_code == 200
    assert open_secret(other_browser, key_session_id).status_code == 404
    assert status(other_browser, key_session_id) == {"active": False}
    # 別のアカウントでも取得できない。
    stranger = app.test_client()
    register(stranger, "他人")
    assert open_secret(stranger, key_session_id).status_code == 404
    # 未ログインのブラウザでは取得できない（CSRF Cookie もないので、その時点で断る）。
    assert open_secret(app.test_client(), key_session_id).status_code in {401, 403}
    # 本人のブラウザでは、まだ取得できる（他人の試行で消えない）。
    assert open_secret(client, key_session_id).status_code == 200


def test_logout_and_lock_erase_the_secret(client, app):
    passkey, created, _public = register(client)
    first = created["key_session"]["id"]
    assert post(client, "/api/v1/auth/key-session/lock", {"key_session_id": first}).status_code == 200
    assert row(app, first).secret is None and row(app, first).revoke_reason == "locked"
    assert open_secret(client, first).status_code == 404
    second = unlock(client, passkey)["id"]
    assert post(client, "/api/v1/auth/logout").status_code == 200
    assert row(app, second).secret is None and row(app, second).revoke_reason == "logout"
    login(client, passkey)
    assert open_secret(client, second).status_code == 404, "ログインし直しても、前の解除状態は戻らない"


def test_switching_accounts_revokes_the_previous_session_and_secret(client, app):
    passkey_a, created_a, _public = register(client, "Aさん")
    first = created_a["key_session"]["id"]
    with app.app_context():
        session_a = db.session.query(KeySession).filter_by(id=first).one().session_id
    # 同じブラウザで、別のアカウントを登録（またはログイン）すると、前のセッションと鍵片は失効する。
    _passkey_b, created_b, _public = register(client, "Bさん")
    assert row(app, first).secret is None and row(app, first).revoke_reason == "relogin"
    with app.app_context():
        assert db.session.get(AuthSession, session_a).revoked_at is not None
    assert open_secret(client, first).status_code == 404
    assert client.get("/api/v1/auth/session").get_json()["user_id"] == created_b["user_id"]
    # ログインでも同じ。
    second = created_b["key_session"]["id"]
    login(client, passkey_a)
    assert row(app, second).secret is None and row(app, second).revoke_reason == "relogin"


def test_disabling_a_passkey_or_rotating_keys_revokes_secrets(client, app):
    passkey, created, public = register(client, "本人")
    # 追加して確認済みにした別のパスキーで、別のブラウザから解除する。
    options = post(client, "/api/v1/auth/passkeys/options", with_step_up(client, "add_passkey", "", {})).get_json()
    second = SoftPasskey()
    added = post(client, "/api/v1/auth/passkeys/verify", {
        "credential": second.register(options["public_key"], ORIGIN), "envelope": envelope(options["prf_input"]),
    }).get_json()
    proof = post(client, f"/api/v1/auth/passkeys/{added['passkey_id']}/proof/options").get_json()
    assert post(client, f"/api/v1/auth/passkeys/{added['passkey_id']}/proof/verify", {
        "credential": second.authenticate(proof["public_key"], ORIGIN),
    }).status_code == 200
    other = app.test_client()
    login(other, second)
    other_secret = unlock(other, second)["id"]
    # そのパスキーを無効化すると、そのパスキーの解除状態も消える。
    disabled = post(client, f"/api/v1/auth/passkeys/{added['passkey_id']}/disable",
                    with_step_up(client, "disable_passkey", added["passkey_id"], {}))
    assert disabled.status_code == 200, disabled.get_json()
    assert row(app, other_secret).secret is None and row(app, other_secret).revoke_reason == "passkey_disabled"
    # 受信用鍵を更新すると、このアカウントのすべての解除状態が消える（もう一度解除する）。
    mine = unlock(client, passkey)["id"]
    new_public, _private = hpke_keypair()
    keys = client.get(f"/api/v1/encryption-keys/{created['user_id']}").get_json()["keys"]
    rotated = post(client, "/api/v1/encryption-keys", with_step_up(client, "rotate_receive_key", "", {
        "public_key": b64encode(new_public), "replaces": keys[0]["id"], "acknowledge_key_change": True,
    }))
    assert rotated.status_code == 200, rotated.get_json()
    assert row(app, mine).secret is None and row(app, mine).revoke_reason == "key_rotated"
    assert save_answer(client, created).get_json()["error"] == "reauth_required"


def test_finalized_migration_revokes_the_old_passkey_secrets(client, app):
    from tests.test_protection import hpke_seal
    source_passkey, created, _public = register(client, "移行する人")
    source_secret = created["key_session"]["id"]
    started = post(client, "/api/v1/transfer/start", with_step_up(client, "transfer_start", "", {})).get_json()["migration"]
    target = app.test_client()
    public, _private = hpke_keypair()
    bound = post(target, "/api/v1/transfer/bind", {"migration_id": started["id"], "target_public_key": b64encode(public)}).get_json()
    status_view = client.get(f"/api/v1/transfer/{started['id']}").get_json()["migration"]
    assert post(client, f"/api/v1/transfer/{started['id']}/approve", {
        "confirmation_code": bound["migration"]["confirmation_code"], "fingerprint": status_view["fingerprint"],
    }).status_code == 200
    aad = f"hpke-v1|migration|{started['id']}|owner|target|{b64encode(public)}|1".encode()
    enc, ciphertext = hpke_seal(public, b"bundle", aad)
    post(client, f"/api/v1/transfer/{started['id']}/bundle", {"hpke_enc": b64encode(enc), "ciphertext": b64encode(ciphertext)})
    token = bound["transfer_token"]
    options = post(target, "/api/v1/transfer/passkey/options", headers={"X-Transfer-Token": token}).get_json()
    new_passkey = SoftPasskey()
    post(target, "/api/v1/transfer/passkey/verify", {
        "credential": new_passkey.register(options["public_key"], ORIGIN), "envelope": envelope(options["prf_input"]),
    }, headers={"X-Transfer-Token": token})
    login(target, new_passkey)
    unlock(target, new_passkey)
    post(target, f"/api/v1/transfer/{started['id']}/decrypt-confirmed", {})
    done = post(target, f"/api/v1/transfer/{started['id']}/finalize",
                with_step_up(target, "transfer_finalize", started["id"], {"confirmed": True}))
    assert done.status_code == 200, done.get_json()
    assert row(app, source_secret).secret is None
    assert open_secret(client, source_secret).status_code == 401
    del source_passkey


# ---- 解除が要る操作と、要らない操作 ------------------------------------------------

def test_unlocked_session_can_share_without_another_passkey_prompt(client, app):
    passkey, owner, _public = register(client, "本人")
    public, _private = hpke_keypair()
    _recipient, _recipient_passkey, body, connection_id = connect_pair(app, client, passkey, "家族", public)
    # 解除から15分を過ぎても、操作が続いていれば（無操作15分以内）、共有にパスキーの確認は要らない。
    with app.app_context():
        current = db.session.query(KeySession).filter(KeySession.secret.is_not(None),
                                                      KeySession.user_id == owner["user_id"]).one()
        current.created_at = utcnow() - timedelta(minutes=40)
        current.last_activity_at = utcnow() - timedelta(minutes=2)
        db.session.commit()
    created, share_id, _aad = share_payload(client, connection_id, body["user_id"], body["encryption_key_id"], public, b"x")
    assert created.status_code == 200, created.get_json()
    assert save_answer(client, owner).status_code == 200
    assert post(client, f"/api/v1/family/shares/{share_id}/stop").status_code == 200


def test_invitation_link_needs_login_only(client, app):
    passkey, owner, _public = register(client)
    post(client, "/api/v1/auth/key-session/lock", {"key_session_id": owner["key_session"]["id"]})
    invited = post(client, "/api/v1/family/invitations", {"kind": "open"})
    assert invited.status_code == 200, invited.get_json()
    del passkey


def test_locked_session_cannot_share_or_save(client, app):
    passkey, owner, _public = register(client)
    post(client, "/api/v1/auth/key-session/lock", {"key_session_id": owner["key_session"]["id"]})
    token = secrets.token_bytes(32)
    public, _private = hpke_keypair()
    qr = post(client, "/api/v1/qr-shares", qr_body(owner["user_id"], "timed", public, token, b"x",
                                                    stamp(utcnow() + timedelta(days=1)))[0])
    assert qr.status_code == 403 and qr.get_json()["error"] == "reauth_required"
    assert save_answer(client, owner).get_json()["error"] == "reauth_required"
    unlock(client, passkey)
    assert save_answer(client, owner).status_code == 200


# ---- 操作専用の再認証 ---------------------------------------------------------------

def disable_body(client, passkey_id):
    return post(client, f"/api/v1/auth/passkeys/{passkey_id}/disable", {"confirm_last": True})


def test_recent_unlock_is_not_enough_for_sensitive_operations(client, app):
    passkey, _created, _public = register(client)
    unlock(client, passkey)  # たった今、パスキーで解除した
    passkey_id = client.get("/api/v1/auth/session").get_json()["passkey_id"]
    refused = disable_body(client, passkey_id)
    assert refused.status_code == 403
    assert refused.get_json() | {"message": ""} == {
        "error": "step_up_required", "message": "", "operation": "disable_passkey", "target": passkey_id,
    }
    assert post(client, "/api/v1/transfer/start").get_json()["error"] == "step_up_required"
    assert post(client, "/api/v1/auth/passkeys/options").get_json()["error"] == "step_up_required"


def test_step_up_is_bound_to_operation_target_content_and_single_use(client, app):
    passkey, created, _public = register(client)
    passkey_id = client.get("/api/v1/auth/session").get_json()["passkey_id"]
    path = f"/api/v1/auth/passkeys/{passkey_id}/disable"

    def attempt(operation, target, params, sent):
        signed = with_step_up(client, operation, target, params)
        return post(client, path, {**sent, "step_up": signed["step_up"]})

    # 別の操作・別の対象・別の内容のための本人確認では通らない。
    for operation, target, params in (
        ("transfer_start", passkey_id, {"confirm_last": True}),
        ("disable_passkey", "other-passkey", {"confirm_last": True}),
        ("disable_passkey", passkey_id, {"confirm_last": False}),
    ):
        response = attempt(operation, target, params, {"confirm_last": True})
        assert response.status_code == 403 and response.get_json()["error"] == "step_up_mismatch", (operation, target, params)
    with app.app_context():
        assert db.session.query(PasskeyCredential).filter_by(id=passkey_id).one().revoked_at is None
    # 同じ本人確認の使い回しはできない（1回だけ消費する）。
    signed = with_step_up(client, "transfer_start", "", {})
    assert post(client, "/api/v1/transfer/start", signed).status_code == 200
    replay = post(client, "/api/v1/transfer/start", signed)
    assert replay.status_code == 400 and replay.get_json()["error"] == "challenge_invalid"
    del created


def test_step_up_from_another_session_or_unlock_challenge_is_rejected(client, app):
    passkey, _created, _public = register(client)
    passkey_id = client.get("/api/v1/auth/session").get_json()["passkey_id"]
    # 鍵の解除用のチャレンジに署名した応答は、操作専用の再認証には使えない。
    options = post(client, "/api/v1/auth/unlock/options").get_json()
    unlock_credential = passkey.authenticate(options["public_key"], ORIGIN)
    misuse = post(client, f"/api/v1/auth/passkeys/{passkey_id}/disable",
                  {"confirm_last": True, "step_up": {"credential": unlock_credential}})
    assert misuse.status_code == 403 and misuse.get_json()["error"] == "step_up_mismatch"
    # 操作専用の再認証のチャレンジでは、鍵の解除はできない。
    step = with_step_up(client, "add_passkey", "", {})["step_up"]
    assert post(client, "/api/v1/auth/unlock/verify", step).get_json()["error"] == "webauthn_invalid"
    # 別のログインセッションで始めた本人確認は使えない。
    signed = with_step_up(client, "disable_passkey", passkey_id, {"confirm_last": True})
    post(client, "/api/v1/auth/logout")
    login(client, passkey)
    stale = post(client, f"/api/v1/auth/passkeys/{passkey_id}/disable", signed)
    assert stale.status_code == 400 and stale.get_json()["error"] == "challenge_invalid"


def test_step_up_options_reject_unknown_operations(client):
    register(client)
    for body in ({"operation": "delete_everything", "target": "", "params": {}},
                 {"operation": "add_passkey", "target": 1, "params": {}},
                 {"operation": "add_passkey", "target": "", "params": []}):
        assert post(client, "/api/v1/auth/step-up/options", body).status_code == 400


def test_extending_a_share_needs_step_up_but_shortening_does_not(client, app):
    passkey, owner, _public = register(client, "本人")
    public, _private = hpke_keypair()
    _recipient, _rp, body, connection_id = connect_pair(app, client, passkey, "家族", public)
    created, share_id, _aad = share_payload(client, connection_id, body["user_id"], body["encryption_key_id"], public, b"x")
    assert created.status_code == 200
    path = f"/api/v1/family/shares/{share_id}/expiry"
    soon = stamp(utcnow() + timedelta(days=1))
    later = stamp(utcnow() + timedelta(days=5))
    assert post(client, path, {"expires_at": soon}).status_code == 200, "期限なし→期限ありは短くする"
    assert post(client, path, {"expires_at": later}).get_json()["error"] == "step_up_required"
    assert post(client, path, with_step_up(client, "extend_share", share_id, {"expires_at": later})).status_code == 200
    assert post(client, path, {"expires_at": soon}).status_code == 200, "短くするのは本人確認なしでよい"
    assert post(client, path, {"expires_at": None}).get_json()["error"] == "step_up_required", "期限をなくすのは延長"
    # QR も同じ。
    token = secrets.token_bytes(32)
    qr_public, _qr_private = hpke_keypair()
    qr = post(client, "/api/v1/qr-shares", qr_body(owner["user_id"], "timed", qr_public, token, b"x",
                                                    stamp(utcnow() + timedelta(days=3)))[0]).get_json()["share"]
    qr_path = f"/api/v1/qr-shares/{qr['id']}/expiry"
    assert post(client, qr_path, {"expected_version": 1, "expires_at": soon}).status_code == 200
    extend = {"expected_version": 1, "expires_at": stamp(utcnow() + timedelta(days=10))}
    assert post(client, qr_path, extend).get_json()["error"] == "step_up_required"
    assert post(client, qr_path, with_step_up(client, "extend_share", qr["id"], extend)).status_code == 200


# ---- 公開環境の更新のための手順 -----------------------------------------------------

def test_schema_step_adds_key_sessions_to_an_existing_database(app):
    with app.app_context():
        db.create_all()
        apply_schema_upgrades()
        user = User(display_name="残す人")
        db.session.add(user)
        db.session.commit()
        user_id = user.id
        # PR2 より前のDB（key_sessions がない）を再現する。
        db.session.execute(text("DROP TABLE key_sessions"))
        db.session.execute(text("DELETE FROM schema_migrations WHERE version = '20261211_key_sessions'"))
        db.session.commit()
        assert "key_sessions" not in inspect(db.engine).get_table_names()
        assert apply_schema_upgrades() == ["20261211_key_sessions"]
        assert "key_sessions" in inspect(db.engine).get_table_names()
        assert apply_schema_upgrades() == [], "2回目は何もしない"
        assert db.session.get(User, user_id).display_name == "残す人"


def test_sqlite_overwrites_deleted_content(app):
    with app.app_context():
        assert db.session.execute(text("PRAGMA secure_delete")).scalar() == 1


def test_revoke_login_sessions_command_keeps_accounts_and_data(client, app):
    passkey, created, _public = register(client)
    assert save_answer(client, created).status_code == 200
    with app.app_context():
        result = app.test_cli_runner().invoke(args=["revoke-login-sessions"])
        assert result.exit_code != 0, "確認の --yes が無ければ何もしない"
        assert db.session.query(AuthSession).filter(AuthSession.revoked_at.is_(None)).count() == 1
        result = app.test_cli_runner().invoke(args=["revoke-login-sessions", "--yes"])
        assert result.exit_code == 0, result.output
        assert db.session.query(AuthSession).filter(AuthSession.revoked_at.is_(None)).count() == 0
        assert db.session.query(KeySession).filter(KeySession.secret.is_not(None)).count() == 0
        assert db.session.query(User).count() == 1
        assert db.session.query(PasskeyCredential).count() == 1
    assert client.get("/api/v1/auth/session").get_json() == {"authenticated": False}
    relogged, _credential = login(client, passkey)
    assert relogged.status_code == 200
    assert client.get("/api/v1/answers/current").get_json()["revision"] == 1, "保存済みの回答は残る"


# ---- 既存の暗号化済みデータとの互換性 ---------------------------------------------

def hkdf(ikm, salt, info):
    return HKDF(algorithm=hashes.SHA256(), length=32, salt=salt, info=info.encode()).derive(ikm)


def test_existing_ciphertexts_still_open_with_the_browser_code(tmp_path):
    """暗号の契約 v1 を、ブラウザのコードとは別の実装（Python の cryptography）で作った暗号文が、
    PR2 のブラウザのコード（crypto.mjs）で今までどおり開けること。形式を変えていないことの確認。"""
    zero = bytes(32)
    prf = secrets.token_bytes(32)
    kdf_salt = secrets.token_bytes(32)
    storage_key = secrets.token_bytes(32)
    user_handle = b64encode(secrets.token_bytes(32))
    credential_id = b64encode(secrets.token_bytes(16))
    data_key_id, user_id, share_id, qr_id = "dk-1", "user-1", "share-1", "Q" * 43
    vectors = {"storage_key": b64encode(storage_key), "user_handle": user_handle, "credential_id": credential_id,
               "data_key_id": data_key_id, "user_id": user_id, "share_id": share_id, "qr_id": qr_id,
               "prf": b64encode(prf), "kdf_salt": b64encode(kdf_salt)}

    def seal(key, plaintext, aad):
        nonce = secrets.token_bytes(12)
        return {"nonce": b64encode(nonce), "ciphertext": b64encode(AESGCM(key).encrypt(nonce, plaintext, aad.encode()))}

    vectors["wrap"] = seal(hkdf(prf, kdf_salt, "acp/passkey-wrap/v1"), storage_key,
                           f"acp/passkey-wrap/v1|{user_handle}|{credential_id}|{data_key_id}")
    document = json.dumps({"schema": 1, "items": {"q1": {"state": "answered", "value": "以前の回答"}}}).encode()
    vectors["document"] = seal(hkdf(storage_key, zero, f"acp/document/v1|{data_key_id}"), document,
                               f"acp/document/v1|{user_id}|{data_key_id}|3|1")
    vectors["bundle"] = seal(hkdf(storage_key, zero, f"acp/key-bundle/v1|{data_key_id}"), b'{"v":1}',
                             f"acp/key-bundle/v1|{data_key_id}|2")
    vectors["owner_copy"] = seal(hkdf(storage_key, zero, f"acp/share-owner-copy/v1|{share_id}|4"), b'{"schema":1}',
                                 f"acp/share-owner-copy/v1|{share_id}|4")
    context = f"acp/qr-owner-secret/v1|{data_key_id}|{qr_id}"
    vectors["qr_secret"] = seal(hkdf(storage_key, zero, context), b'{"v":1}', context)
    path = tmp_path / "vectors.json"
    path.write_text(json.dumps(vectors), encoding="utf-8")
    result = subprocess.run(["node", "tests/compat_vectors.mjs", str(path)], cwd=ROOT,
                            capture_output=True, text=True, check=False)
    assert result.returncode == 0, result.stdout + result.stderr
    opened = json.loads(result.stdout)
    assert opened == {"storage_key": b64encode(storage_key), "document": document.decode(), "bundle": '{"v":1}',
                      "owner_copy": '{"schema":1}', "qr_secret": '{"v":1}'}


@pytest.mark.parametrize("script", ["tests/vault_session.mjs", "tests/client_vault.mjs"])
def test_browser_side_key_session(script):
    result = subprocess.run(["node", script], cwd=ROOT, capture_output=True, text=True, check=False, timeout=120)
    assert result.returncode == 0, result.stdout + result.stderr
