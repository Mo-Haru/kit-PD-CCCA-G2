"""認証の安定化（PR1）。

- パスキー応答が署名したチャレンジの行だけを消費する（複数タブでの取り違えを防ぐ）。
- ログイン後の手続きは、始めたログインセッションでだけ完了できる。
- 診断記録は決まった値だけを受け付け、秘密や自由文は記録しない。
- CSPは全ページ、JS・CSSは毎回確認（no-cache）。
"""

from __future__ import annotations

import base64
import json
import secrets
import subprocess
from datetime import timedelta
from pathlib import Path

import pytest

from app import create_app
from app.extensions import db
from app.models import AuditLog, WebAuthnChallenge, utcnow
from app.services.support import b64encode
from config import TestingConfig
from tests.test_protection import ORIGIN, login, post, register, unlock, with_step_up

ROOT = Path(__file__).resolve().parents[1]


@pytest.fixture
def client(app):
    with app.app_context():
        db.create_all()
    return app.test_client()


def unlock_options(client):
    response = post(client, "/api/v1/auth/unlock/options")
    assert response.status_code == 200, response.get_json()
    return response.get_json()


def unlock_verify(client, credential):
    return post(client, "/api/v1/auth/unlock/verify", {"credential": credential})


def with_challenge(credential, challenge_b64):
    """clientDataJSON のチャレンジだけを書き換えた応答（署名は合わない）。"""
    changed = json.loads(json.dumps(credential))
    encoded = changed["response"]["clientDataJSON"]
    data = json.loads(base64.urlsafe_b64decode(encoded + "=" * (-len(encoded) % 4)))
    data["challenge"] = challenge_b64
    changed["response"]["clientDataJSON"] = b64encode(json.dumps(data).encode())
    return changed


# ---- チャレンジの照合 -----------------------------------------------------------

def test_two_tabs_can_unlock_at_the_same_time(client):
    """同じブラウザ（同じ手続きCookie）の2つのタブで解除を始めても、両方とも完了できる。"""
    passkey, _created, _public = register(client)
    first = unlock_options(client)
    second = unlock_options(client)
    first_credential = passkey.authenticate(first["public_key"], ORIGIN)
    second_credential = passkey.authenticate(second["public_key"], ORIGIN)
    # 先に始めたタブの応答が、後から始めたタブのチャレンジを消費しないこと。
    assert unlock_verify(client, first_credential).status_code == 200
    assert unlock_verify(client, second_credential).status_code == 200


def test_two_tabs_can_log_in_at_the_same_time(client):
    passkey, _created, _public = register(client)
    post(client, "/api/v1/auth/logout")
    first = post(client, "/api/v1/auth/login/options", {}).get_json()
    second = post(client, "/api/v1/auth/login/options", {}).get_json()
    first_credential = passkey.authenticate(first["public_key"], ORIGIN)
    verified = post(client, "/api/v1/auth/login/verify", {"credential": first_credential})
    assert verified.status_code == 200, verified.get_json()
    # 後から始めたタブのチャレンジは、未使用のまま残っている。
    second_credential = passkey.authenticate(second["public_key"], ORIGIN)
    again = post(client, "/api/v1/auth/login/verify", {"credential": second_credential})
    assert again.status_code == 200, again.get_json()


def test_signed_challenge_is_used_once_and_expires(client, app):
    passkey, _created, _public = register(client)
    options = unlock_options(client)
    credential = passkey.authenticate(options["public_key"], ORIGIN)
    assert unlock_verify(client, credential).status_code == 200
    replay = unlock_verify(client, credential)
    assert replay.status_code == 400
    assert replay.get_json()["error"] == "challenge_invalid"

    options = unlock_options(client)
    with app.app_context():
        row = db.session.query(WebAuthnChallenge).filter_by(consumed_at=None, purpose="reauthenticate").one()
        row.created_at = utcnow() - timedelta(minutes=10)
        row.expires_at = utcnow() - timedelta(minutes=1)
        db.session.commit()
    expired = unlock_verify(client, passkey.authenticate(options["public_key"], ORIGIN))
    assert expired.status_code == 400
    assert expired.get_json()["error"] == "challenge_invalid"


def test_challenge_of_another_purpose_is_rejected(client):
    """解除用のチャレンジに署名した応答で、ログインはできない。"""
    passkey, _created, _public = register(client)
    options = unlock_options(client)
    credential = passkey.authenticate(options["public_key"], ORIGIN)
    post(client, "/api/v1/auth/logout")
    post(client, "/api/v1/auth/login/options", {})
    response = post(client, "/api/v1/auth/login/verify", {"credential": credential})
    assert response.status_code == 400
    assert response.get_json()["error"] == "challenge_invalid"
    assert client.get("/api/v1/auth/session").get_json()["authenticated"] is False


def test_unlock_challenge_is_bound_to_the_login_session(client, app):
    """ログアウトして別のログインセッションになったら、前のセッションで始めた解除は完了できない。"""
    passkey, _created, _public = register(client)
    options = unlock_options(client)
    assert "session_id" not in options, "セッションIDは応答に載せない"
    stale = passkey.authenticate(options["public_key"], ORIGIN)
    post(client, "/api/v1/auth/logout")
    relogged, _credential = login(client, passkey)
    assert relogged.status_code == 200
    rejected = unlock_verify(client, stale)
    assert rejected.status_code == 400
    assert rejected.get_json()["error"] == "challenge_invalid"
    with app.app_context():
        row = db.session.query(WebAuthnChallenge).filter_by(purpose="reauthenticate").one()
        assert row.consumed_at is None, "別のセッションからの応答では消費しない"
    unlock(client, passkey)


def test_malformed_response_consumes_no_challenge(client):
    """形の正しくない応答や、存在しないチャレンジへの応答は、進行中の手続きを巻き込まない。"""
    passkey, _created, _public = register(client)
    options = unlock_options(client)
    good = passkey.authenticate(options["public_key"], ORIGIN)
    broken = json.loads(json.dumps(good))
    broken["response"]["clientDataJSON"] = "not-json"
    assert unlock_verify(client, broken).get_json()["error"] == "challenge_invalid"
    unknown = with_challenge(good, b64encode(secrets.token_bytes(32)))
    assert unlock_verify(client, unknown).get_json()["error"] == "challenge_invalid"
    assert unlock_verify(client, good).status_code == 200


def test_add_passkey_challenge_is_bound_to_the_login_session(client):
    from tests.soft_passkey import SoftPasskey
    passkey, _created, _public = register(client)
    options = post(client, "/api/v1/auth/passkeys/options", with_step_up(client, "add_passkey", "", {})).get_json()
    second = SoftPasskey()
    credential = second.register(options["public_key"], ORIGIN)
    post(client, "/api/v1/auth/logout")
    login(client, passkey)
    unlock(client, passkey)
    response = post(client, "/api/v1/auth/passkeys/verify", {
        "credential": credential,
        "envelope": {
            "prf_input": options["prf_input"],
            "kdf_salt": b64encode(secrets.token_bytes(32)),
            "wrapped_key": b64encode(secrets.token_bytes(48)),
            "nonce": b64encode(secrets.token_bytes(12)),
            "kdf_version": 1,
            "crypto_version": 1,
        },
    })
    assert response.status_code == 400
    assert response.get_json()["error"] == "challenge_invalid"


# ---- 診断記録 -------------------------------------------------------------------

DIAG = "/api/v1/diagnostics/client-events"


def diag_event(**changes):
    body = {
        "event": "webauthn", "stage": "unlock", "outcome": "NotAllowedError", "page": "answers",
        "platform": "ios", "engine": "webkit", "brave": "none", "activation": "inactive", "prf": "unknown",
    }
    body.update(changes)
    return {key: value for key, value in body.items() if value is not None}


def diag_rows(app):
    with app.app_context():
        return [
            (row.actor_user_id, row.target_type, row.target_id, row.result, row.error_code)
            for row in db.session.query(AuditLog).filter_by(action="client_diag").order_by(AuditLog.created_at)
        ]


def test_diagnostic_event_is_stored_as_fixed_codes(client, app):
    # CSRFトークンなしでも受け付ける（ホームなど、CSRF Cookie を配る前のページの失敗も記録する）。
    response = client.post(DIAG, json=diag_event())
    assert response.status_code == 202, response.get_json()
    rows = diag_rows(app)
    assert rows == [(None, "webauthn:unlock", "pg=answers;os=ios;en=webkit;br=none;ua=inactive;prf=unknown",
                     "failure", "NotAllowedError")]


def test_diagnostic_event_records_the_logged_in_user(client, app):
    _passkey, created, _public = register(client)
    response = post(client, DIAG, diag_event(outcome="success", prf="present", activation="active"))
    assert response.status_code == 202
    actor, target_type, _packed, result, error_code = diag_rows(app)[-1]
    assert (actor, target_type, result, error_code) == (created["user_id"], "webauthn:unlock", "success", None)


@pytest.mark.parametrize("body", [
    diag_event(message="TypeError: secret answer text"),
    diag_event(stack="at https://example.test/static/x.mjs"),
    diag_event(url="https://acp.example/view/abc#k=secret&t=token"),
    diag_event(prf_output="AAAA"),
    diag_event(outcome="Something the user typed"),
    diag_event(page="/view/abcdef"),
    diag_event(platform=None),
    diag_event(stage=1),
])
def test_diagnostic_event_rejects_free_text_and_unknown_values(client, app, body):
    response = client.post(DIAG, json=body)
    assert response.status_code == 400
    assert diag_rows(app) == []
    with app.app_context():
        logged = " ".join(
            f"{row.target_type} {row.target_id} {row.error_code}" for row in db.session.query(AuditLog).all()
        )
    for secret in ("secret", "token", "AAAA", "typed", "abcdef"):
        assert secret not in logged


def test_diagnostic_events_are_rate_limited():
    class Tight(TestingConfig):
        RATE_LIMITS = {**TestingConfig.RATE_LIMITS, "client_diag": (2, 600)}

    limited = create_app(Tight)
    with limited.app_context():
        db.create_all()
    browser = limited.test_client()
    assert browser.post(DIAG, json=diag_event()).status_code == 202
    assert browser.post(DIAG, json=diag_event()).status_code == 202
    blocked = browser.post(DIAG, json=diag_event())
    assert blocked.status_code == 429
    assert len(diag_rows(limited)) == 2


# ---- CSP とキャッシュ -------------------------------------------------------------

@pytest.mark.parametrize("path", ["/", "/hello", "/health", "/no-such-page", "/answers", "/auth"])
def test_csp_is_applied_to_every_page(client, path):
    response = client.get(path)
    policy = response.headers["Content-Security-Policy"]
    assert "default-src 'self'" in policy
    assert "script-src 'self'" in policy
    assert "frame-ancestors 'none'" in policy
    assert "unsafe-inline" not in policy and "unsafe-eval" not in policy


def test_templates_have_no_inline_script_or_style():
    """全ページにCSPを付けても、画面の表示や動作が止まらないこと（インラインのscript・style・イベント属性がない）。"""
    import re
    offenders = []
    for template in (ROOT / "app/templates").rglob("*.html"):
        text = template.read_text(encoding="utf-8")
        if re.search(r"<script(?![^>]*\bsrc=)[^>]*>", text) or re.search(r"\sstyle=", text) \
                or re.search(r"\son[a-z]+=", text):
            offenders.append(template.name)
    assert offenders == []


def test_static_files_are_revalidated_and_pages_keep_their_rules(client):
    script = client.get("/static/js/watashi/client.mjs")
    assert script.status_code == 200
    assert script.headers["Cache-Control"] == "no-cache"
    assert client.get("/static/css/style.css").headers["Cache-Control"] == "no-cache"
    assert client.get("/answers").headers["Cache-Control"] == "no-store"


# ---- ブラウザ側（Node） ----------------------------------------------------------

@pytest.mark.parametrize("script", [
    "tests/diagnostics.mjs",
    "tests/client_ceremony.mjs",
    "tests/unlock_on_demand.mjs",
])
def test_browser_side_stability(script):
    result = subprocess.run(["node", script], cwd=ROOT, capture_output=True, text=True, check=False)
    assert result.returncode == 0, result.stdout + result.stderr
