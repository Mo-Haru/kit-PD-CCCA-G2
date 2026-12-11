"""PR2 のレビューの指摘への対応（サーバー側）。

1. ロックの要求は解除状態のID（key_session_id）を指定し、古いタブから遅れて届いたロックで、
   新しく発行された解除状態を失効させない。
3. 期限の切れた鍵片を、API での拒否とは別に、DB から定期的に消去する。
"""

from __future__ import annotations

import subprocess
from datetime import timedelta
from pathlib import Path

import pytest

from app.extensions import db
from app.models import KeySession, utcnow
from app.services import key_session_service
from tests.test_key_session import open_secret, row, shift, unlock
from tests.test_protection import login, post, register

ROOT = Path(__file__).resolve().parents[1]


@pytest.fixture
def client(app):
    with app.app_context():
        db.create_all()
    return app.test_client()


def lock(client, key_session_id=None):
    body = {} if key_session_id is None else {"key_session_id": key_session_id}
    return post(client, "/api/v1/auth/key-session/lock", body)


# ---- 1. ロックは指定した解除状態だけ ------------------------------------------------

def test_lock_requires_the_key_session_id(client, app):
    _passkey, created, _public = register(client)
    missing = lock(client)
    assert missing.status_code == 400
    assert row(app, created["key_session"]["id"]).secret is not None, "IDのないロックでは何も消さない"


def test_late_lock_from_an_old_tab_does_not_revoke_a_newer_unlock(client, app):
    passkey, created, _public = register(client)
    old = created["key_session"]["id"]
    # 別のタブで解除し直した（同じログインセッションで新しい鍵片。前の鍵片は置き換えで消える）。
    newer = unlock(client, passkey)["id"]
    assert row(app, old).secret is None
    # 古いタブのロックの要求が、あとから届く。
    late = lock(client, old)
    assert late.status_code == 200
    assert row(app, newer).secret is not None, "新しい解除状態は残る"
    assert open_secret(client, newer).status_code == 200
    # 今の解除状態を指定したロックでは消える。
    assert lock(client, newer).status_code == 200
    assert row(app, newer).secret is None and row(app, newer).revoke_reason == "locked"


def test_lock_cannot_touch_another_session_or_account(client, app):
    passkey, created, _public = register(client, "本人")
    mine = created["key_session"]["id"]
    # 同じアカウントの別のブラウザ（別のログインセッション）からのロックでは消えない。
    other_browser = app.test_client()
    login(other_browser, passkey)
    assert lock(other_browser, mine).status_code == 200
    assert row(app, mine).secret is not None
    # 別のアカウントからでも消えない。
    stranger = app.test_client()
    register(stranger, "他人")
    assert lock(stranger, mine).status_code == 200
    assert row(app, mine).secret is not None
    assert open_secret(client, mine).status_code == 200


def test_lock_with_unknown_fields_is_rejected(client, app):
    _passkey, created, _public = register(client)
    response = post(client, "/api/v1/auth/key-session/lock",
                    {"key_session_id": created["key_session"]["id"], "all": True})
    assert response.status_code == 400
    assert row(app, created["key_session"]["id"]).secret is not None


# ---- 3. 期限切れの鍵片の消去 --------------------------------------------------------

def expired_secret(app, client, minutes=16):
    _passkey, created, _public = register(client)
    key_session_id = created["key_session"]["id"]
    shift(app, key_session_id, last_activity_at=utcnow() - timedelta(minutes=minutes))
    return key_session_id


def test_refusal_and_erasure_are_separate(client, app):
    key_session_id = expired_secret(app, client)
    # 期限を過ぎた時点で、API はもう返さない（時刻で判断する）。DB の値は、消去の処理まで残りうる。
    assert row(app, key_session_id).secret is not None
    with app.app_context():
        assert key_session_service.erase_expired() == 1
        db.session.commit()
    assert row(app, key_session_id).secret is None
    assert row(app, key_session_id).revoke_reason == "expired"
    assert open_secret(client, key_session_id).status_code == 404


def test_purge_command_erases_only_expired_secrets(client, app):
    idle = expired_secret(app, client, minutes=20)
    absolute_client = app.test_client()
    _passkey, created, _public = register(absolute_client)
    absolute = created["key_session"]["id"]
    shift(app, absolute, created_at=utcnow() - timedelta(hours=5), absolute_expires_at=utcnow() - timedelta(minutes=1))
    active_client = app.test_client()
    _passkey, active_created, _public = register(active_client)
    active = active_created["key_session"]["id"]
    with app.app_context():
        result = app.test_cli_runner().invoke(args=["purge-key-sessions"])
    assert result.exit_code == 0, result.output
    assert "2 件" in result.output
    assert row(app, idle).secret is None
    assert row(app, absolute).secret is None
    assert row(app, active).secret is not None, "有効な鍵片は消さない"
    with app.app_context():
        again = app.test_cli_runner().invoke(args=["purge-key-sessions"])
    assert "0 件" in again.output, "繰り返しても同じ結果"


def test_key_session_apis_also_erase_other_expired_secrets(client, app):
    # 解除（鍵片の発行）でも期限切れは消えるので、先に自分を登録してから、ほかの人の期限切れを作る。
    _passkey, created, _public = register(client)
    expired = expired_secret(app, app.test_client())
    assert row(app, expired).secret is not None
    # ほかの利用者の期限切れの鍵片も、鍵片を扱う API の呼び出しのついでに消える（1分に1回まで）。
    key_session_service.reset_purge_timer_for_test()
    post(client, "/api/v1/auth/key-session/status", {"key_session_id": created["key_session"]["id"]})
    assert row(app, expired).secret is None
    # 1分以内は、繰り返し消去を走らせない。
    second = expired_secret(app, app.test_client())
    post(client, "/api/v1/auth/key-session/status", {"key_session_id": created["key_session"]["id"]})
    assert row(app, second).secret is not None
    key_session_service.reset_purge_timer_for_test()
    post(client, "/api/v1/auth/key-session/status", {"key_session_id": created["key_session"]["id"]})
    assert row(app, second).secret is None


def test_secrets_are_not_kept_after_erasure_in_the_sqlite_file(tmp_path):
    """消去した鍵片が、DBファイルの空き領域に残らないこと（secure_delete）。"""
    from app import create_app
    from config import TestingConfig

    class FileConfig(TestingConfig):
        SQLALCHEMY_DATABASE_URI = "sqlite:///" + (tmp_path / "erase.db").as_posix()
        SQLALCHEMY_ENGINE_OPTIONS = {}

    application = create_app(FileConfig)
    with application.app_context():
        db.create_all()
    browser = application.test_client()
    _passkey, created, _public = register(browser)
    key_session_id = created["key_session"]["id"]
    secret = row(application, key_session_id).secret
    assert secret and secret in (tmp_path / "erase.db").read_bytes()
    assert lock(browser, key_session_id).status_code == 200
    with application.app_context():
        db.session.remove()
        db.engine.dispose()
    assert secret not in (tmp_path / "erase.db").read_bytes(), "消去した鍵片の値がファイルに残らない"


# ---- ブラウザ側（Node） --------------------------------------------------------------

@pytest.mark.parametrize("script", ["tests/client_races.mjs", "tests/client_lifecycle.mjs"])
def test_browser_side_followup(script):
    result = subprocess.run(["node", script], cwd=ROOT, capture_output=True, text=True, check=False, timeout=120)
    assert result.returncode == 0, result.stdout + result.stderr


def test_key_session_rows_are_kept_for_the_audit_trail(client, app):
    _passkey, created, _public = register(client)
    lock(client, created["key_session"]["id"])
    with app.app_context():
        assert db.session.query(KeySession).count() == 1, "行は残し、鍵片の値だけを消す"


def test_key_session_reports_its_issue_time_in_milliseconds(client, app):
    """ブラウザは、保存した記録の新旧を、発行の時刻で比べる（古いタブの遅れた保存で、新しい記録を上書きしない）。"""
    import re
    passkey, created, _public = register(client)
    first = created["key_session"]
    assert re.fullmatch(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z", first["issued_at"])
    second = unlock(client, passkey)
    assert second["issued_at"] >= first["issued_at"]
    assert open_secret(client, second["id"]).get_json()["key_session"]["issued_at"] == second["issued_at"]
