"""通知別の初回イベント時刻と累計。回答内容や利用者IDを扱わない。"""

import hmac
import json
import sqlite3
from contextlib import closing, contextmanager
from datetime import UTC, datetime
from pathlib import Path
from uuid import UUID, uuid4

import click
from flask import current_app
from flask.cli import with_appcontext
from sqlalchemy import delete, select

from app.extensions import db
from app.models import PendingLineAnswer


@contextmanager
def connection():
    path = Path(current_app.config["LINE_TRACKING_DB"])
    primary = db.engine.url
    if primary.get_backend_name() == "sqlite" and primary.database:
        source = Path(primary.database)
        if source.resolve() == path.resolve() or (source.is_file() and path.is_file() and path.samefile(source)):
            raise sqlite3.OperationalError("LINE_TRACKING_DB には回答DBと別のファイルを指定してください。")
    with closing(sqlite3.connect(path, timeout=5)) as conn, conn:
        conn.execute("""
            CREATE TABLE IF NOT EXISTS line_notifications (
                notification_id TEXT PRIMARY KEY NOT NULL,
                attempted_at TEXT NOT NULL,
                succeeded_at TEXT,
                received_at TEXT,
                accessed_at TEXT,
                answered_at TEXT
            )
        """)
        yield conn


def canonical_id(value):
    if not isinstance(value, str) or len(value) != 36:
        return None
    try:
        parsed = UUID(value)
    except ValueError:
        return None
    return value if parsed.version == 4 and str(parsed) == value else None


def start_send():
    notification_id = str(uuid4())
    with connection() as conn:
        conn.execute("INSERT INTO line_notifications (notification_id, attempted_at) VALUES (?, ?)",
                     (notification_id, datetime.now(UTC).isoformat()))
    return notification_id


def answer_ticket(notification_id):
    message = f"line-answer:{notification_id}".encode("ascii")
    signature = hmac.digest(current_app.secret_key.encode("utf-8"), message, "sha256").hex()
    return f"{notification_id}.{signature}"


def ticket_id(ticket):
    if not ticket or len(ticket) > 128 or not ticket.isascii():
        return None
    notice = canonical_id(ticket.partition(".")[0])
    if notice and hmac.compare_digest(ticket, answer_ticket(notice)):
        return notice
    return None


def mark(notification_id, event, when=None):
    if event not in ("succeeded", "received", "accessed"):
        raise ValueError("不明な計測イベントです。")
    if not canonical_id(notification_id):
        return False
    stamp = (when or datetime.now(UTC)).astimezone(UTC).isoformat(timespec="microseconds")
    column = event + "_at"
    with connection() as conn:
        # 再配信が前後しても、最初の操作日時を残す。
        result = conn.execute(
            f"UPDATE line_notifications SET {column} = min(coalesce({column}, ?), ?) "
            "WHERE notification_id = ?", (stamp, stamp, notification_id))
        return result.rowcount == 1


def publish_answers(pending_id=None):
    """回答と同時にコミットされたイベントを転記。中断後の再実行も同じ結果になる。"""
    table = PendingLineAnswer.__table__
    batch = select(table).order_by(table.c.created_at, table.c.id).limit(250)
    if pending_id is not None:
        batch = batch.where(table.c.id == pending_id)
    while True:
        with db.engine.connect() as source:
            rows = source.execute(batch).all()
        if not rows:
            return
        with connection() as conn:
            for row in rows:
                stamp = row.created_at.isoformat(timespec="microseconds")
                updated = conn.execute(
                    "UPDATE line_notifications SET answered_at = min(coalesce(answered_at, ?), ?) "
                    "WHERE notification_id = ? AND accessed_at IS NOT NULL",
                    (stamp, stamp, row.notification_id))
                if updated.rowcount != 1:
                    raise sqlite3.IntegrityError("対応する通知がありません。計測DBの場所を確認してください。")
        # 計測DBのコミット後にだけ削除する。
        with db.engine.begin() as source:
            source.execute(delete(table).where(table.c.id.in_([row.id for row in rows])))
        if pending_id is not None:
            return


def totals():
    publish_answers()
    with connection() as conn:
        cur = conn.execute("""
            SELECT count(*) AS attempted, count(succeeded_at) AS succeeded,
                   count(received_at) AS received, count(accessed_at) AS accessed,
                   count(answered_at) AS answered FROM line_notifications
        """)
        return dict(zip((column[0] for column in cur.description), cur.fetchone()))


@click.command("line-stats")
@with_appcontext
def line_stats_command():
    """LINE通知の5項目の累計をJSONで表示する。"""
    click.echo(json.dumps(totals()))
