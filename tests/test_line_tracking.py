import json
import re
import sqlite3
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime
from unittest.mock import patch
from uuid import uuid4

import pytest

from app import create_app
from app.extensions import db
from app.models import PendingLineAnswer, PrivateAnswerDocument
from app.services import line, tracking
from config import TestingConfig
from tests.test_line import USER, event, post
from tests.test_protection import opaque_copy, register


@pytest.fixture
def app(tmp_path):
    class FileConfig(TestingConfig):
        LINE_TRACKING_DB = tmp_path / "metrics.db"
        SQLALCHEMY_DATABASE_URI = "sqlite:///" + (tmp_path / "answers.db").as_posix()
        SQLALCHEMY_ENGINE_OPTIONS = {}
        LINE_CHANNEL_SECRET = "test-secret"
        LINE_CHANNEL_ACCESS_TOKEN = "test-token"
        LINE_TARGET_USER_ID = USER

    application = create_app(FileConfig)
    with application.app_context():
        db.create_all()
    return application


def stats(app):
    result = app.test_cli_runner().invoke(args=["line-stats"])
    assert result.exit_code == 0, result.exception
    return json.loads(result.output)


def send(app):
    with app.app_context(), patch.object(line.MessagingApi, "push_message_with_http_info") as push:
        push.return_value.status_code = 200
        line.send_question()
        return push.call_args.kwargs["x_line_retry_key"]


def get_ticket(client, notice):
    response = client.get("/answers", query_string={"notice": notice})
    assert response.status_code == 200
    return re.search(r'data-line-ticket="([^"]+)"', response.text)[1]


def save(client, owner, revision, ticket=None):
    body = dict(opaque_copy(), expected_revision=revision, data_key_id=owner["data_key_id"], schema_version=1)
    headers = {"X-CSRF-Token": client.get_cookie("wn_csrf").value}
    if ticket:
        headers["X-Line-Answer-Ticket"] = ticket
    return client.put("/api/v1/answers/current", json=body, headers=headers)


def test_full_notification_flow_and_restart(app, client):
    assert stats(app) == dict.fromkeys(("attempted", "succeeded", "received", "accessed", "answered"), 0)
    first, second = send(app), send(app)
    assert first != second
    with app.app_context(), patch.object(line.MessagingApi, "push_message_with_http_info",
                                         side_effect=line.ApiException(status=429)), pytest.raises(line.ApiException):
        line.send_question()
    assert stats(app) == dict(attempted=3, succeeded=2, received=0, accessed=0, answered=0)

    receipt = event("postback", postback={"data": f"receipt:{first}"})
    receipt["timestamp"] = 1800000000123
    assert post(client, receipt, signature="invalid").status_code == 400
    assert stats(app)["received"] == 0
    assert post(client, receipt).status_code == 200
    receipt["deliveryContext"]["isRedelivery"] = True
    assert post(client, receipt).status_code == 200
    assert stats(app)["received"] == 1
    assert client.head(f"/answers?notice={first}").status_code == 200
    assert stats(app)["accessed"] == 0
    ticket = get_ticket(client, first)
    assert get_ticket(client, first) == ticket
    get_ticket(client, second)
    assert stats(app) == dict(attempted=3, succeeded=2, received=1, accessed=2, answered=0)

    _, owner, _ = register(client)
    assert save(client, owner, 0).status_code == 200
    assert save(client, owner, 1, ticket + "x").status_code == 200
    assert save(client, owner, 0, ticket).status_code == 409
    assert stats(app)["answered"] == 0
    assert save(client, owner, 2, ticket).status_code == 200
    assert save(client, owner, 3, ticket).status_code == 200
    reopened = create_app(type("Reopened", (TestingConfig,), {
        "SQLALCHEMY_DATABASE_URI": app.config["SQLALCHEMY_DATABASE_URI"],
        "SQLALCHEMY_ENGINE_OPTIONS": {}, "LINE_TRACKING_DB": app.config["LINE_TRACKING_DB"],
    }))
    assert stats(reopened) == dict(attempted=3, succeeded=2, received=1, accessed=2, answered=1)
    with reopened.app_context(), tracking.connection() as conn:
        cur = conn.execute("SELECT * FROM line_notifications WHERE notification_id = ?", (first,))
        assert [c[0] for c in cur.description] == [
            "notification_id", "attempted_at", "succeeded_at", "received_at", "accessed_at", "answered_at"]
        _, attempted, succeeded, received, accessed, answered = cur.fetchone()
        assert all(datetime.fromisoformat(value).tzinfo == UTC for value in (attempted, succeeded, accessed, answered))
        assert datetime.fromisoformat(received) == datetime.fromtimestamp(1800000000.123, UTC)
        assert not conn.execute("SELECT answered_at FROM line_notifications WHERE notification_id=?", (second,)).fetchone()[0]
        assert [t[0] for t in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")] == ["line_notifications"]


def test_unknown_urls_and_postbacks_cannot_create_notifications(app, client):
    for value in ("", "invalid", str(uuid4())):
        assert "data-line-ticket" not in client.get("/answers", query_string={"notice": value}).text
        assert post(client, event("postback", postback={"data": f"receipt:{value}"})).status_code == 200
    assert all(value == 0 for value in stats(app).values())


def test_concurrent_visits(app):
    notice = send(app)
    def visit(_):
        return get_ticket(app.test_client(), notice)
    with ThreadPoolExecutor(max_workers=6) as pool:
        assert len(set(pool.map(visit, range(12)))) == 1
    assert stats(app)["accessed"] == 1


def test_tracking_failure_after_save_is_recoverable(app, client):
    ticket = get_ticket(client, send(app))
    _, owner, _ = register(client)
    with patch.object(tracking, "connection", side_effect=sqlite3.OperationalError("busy")):
        assert save(client, owner, 0, ticket).status_code == 200
        with app.app_context():
            assert db.session.query(PrivateAnswerDocument).count() == 1
            assert db.session.query(PendingLineAnswer).count() == 1
    assert stats(app)["answered"] == 1
    assert stats(app)["answered"] == 1
    with app.app_context():
        assert db.session.query(PendingLineAnswer).count() == 0


def test_tracking_rejects_the_answer_database(app):
    with app.app_context():
        app.config["LINE_TRACKING_DB"] = db.engine.url.database
        with pytest.raises(sqlite3.OperationalError):
            tracking.start_send()
