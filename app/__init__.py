"""Flask アプリケーションの組み立て。

機能の処理は blueprints に置く。このファイルでは作成と登録だけを行う。
"""

import mimetypes
from pathlib import Path

import click
from flask import Flask, jsonify, render_template, request
from flask.cli import with_appcontext

from app.extensions import db

mimetypes.add_type("text/javascript", ".mjs")

CSP = (
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; "
    "connect-src 'self'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'; object-src 'none'"
)
SENSITIVE_PREFIXES = ("/auth", "/account", "/answers", "/note", "/sharing", "/family", "/transfer", "/view", "/api/")
CSRF_EXEMPT = {
    "protection_api.register_options",
    "protection_api.login_options",
    "protection_api.qr_start",
    "protection_api.qr_cancel",
    "protection_api.transfer_bind",
    # 診断記録。ログイン前・CSRF Cookie未発行のページの失敗も送れるようにする。決まった値だけを受け付ける。
    "protection_api.client_event",
}


def create_app(config_object=None):
    app = Flask(__name__)
    if config_object is None:
        from config import get_config

        config_object = get_config()
    app.config.from_object(config_object)
    proxies = int(app.config.get("TRUSTED_PROXY_COUNT", 0) or 0)
    if proxies:
        from werkzeug.middleware.proxy_fix import ProxyFix

        # 信頼する段数だけ X-Forwarded-For をたどる。それより外側の値は偽装できるので使わない。
        app.wsgi_app = ProxyFix(app.wsgi_app, x_for=proxies, x_proto=0, x_host=0, x_port=0, x_prefix=0)

    Path(app.instance_path).mkdir(parents=True, exist_ok=True)
    db.init_app(app)
    register_blueprints(app)
    register_commands(app)
    register_error_handlers(app)
    register_protection(app)

    # モデル定義をメタデータへ載せる。テーブル作成は init-db だけが行う。
    from app import models  # noqa: F401

    return app


def register_blueprints(app):
    from app.blueprints.answers import bp as answers_bp
    from app.blueprints.auth import bp as auth_bp
    from app.blueprints.line import bp as line_bp
    from app.blueprints.main import bp as main_bp
    from app.blueprints.protection_api import bp as protection_api_bp
    from app.blueprints.protection_pages import bp as protection_pages_bp
    from app.blueprints.sharing import bp as sharing_bp

    app.register_blueprint(main_bp)
    app.register_blueprint(answers_bp)
    app.register_blueprint(sharing_bp)
    app.register_blueprint(auth_bp)
    app.register_blueprint(protection_pages_bp)
    app.register_blueprint(protection_api_bp)
    app.register_blueprint(line_bp)


def register_commands(app):
    from app.demo_answers import seed_answer_demo_command, seed_questions_command
    from app.services.line import line_schedule_command, line_send_command

    app.cli.add_command(init_db_command)
    app.cli.add_command(revoke_login_sessions_command)
    app.cli.add_command(purge_key_sessions_command)
    app.cli.add_command(seed_answer_demo_command)
    app.cli.add_command(seed_questions_command)
    app.cli.add_command(line_send_command)
    app.cli.add_command(line_schedule_command)


def register_error_handlers(app):
    from app.services.support import ApiError

    @app.errorhandler(404)
    def not_found(_error):
        if request.path.startswith("/api/"):
            return jsonify(error="not_found", message="見つかりません。"), 404
        return render_template("404.html"), 404

    @app.errorhandler(413)
    def too_large(_error):
        if request.path.startswith("/api/"):
            return jsonify(error="too_large", message="送信データが大きすぎます。"), 413
        return "送信データが大きすぎます。", 413

    @app.errorhandler(ApiError)
    def api_error(error):
        db.session.rollback()
        body = {"error": error.code, "message": error.message}
        body.update(error.details)
        return jsonify(body), error.status


def register_protection(app):
    from app.services.support import plant_csrf, tokens_match

    @app.before_request
    def check_csrf():
        if request.method not in {"POST", "PUT", "PATCH", "DELETE"}:
            return None
        if not request.path.startswith("/api/"):
            return None
        if request.endpoint in CSRF_EXEMPT:
            return None
        if tokens_match(request.cookies.get("wn_csrf"), request.headers.get("X-CSRF-Token")):
            return None
        return jsonify(error="csrf", message="ページを開き直してから操作してください。"), 403

    @app.after_request
    def protect_response(response):
        response.headers.setdefault("X-Content-Type-Options", "nosniff")
        response.headers.setdefault("Referrer-Policy", "no-referrer")
        # CSPはホームを含むすべての応答に付ける。どの画面にもインラインのscriptやstyleはなく、
        # 読み込むのは同一オリジンのファイルだけなので、保護する画面と同じ方針をそのまま使える。
        response.headers["Content-Security-Policy"] = CSP
        if request.path.startswith("/static/"):
            # JSやCSSは、更新のたびに新旧が混ざらないよう、使う前に毎回サーバーへ確認させる
            # （変わっていなければ304で中身は送らない）。CDN（Cloudflare）側の設定は公開手順で別に確認する。
            response.headers["Cache-Control"] = "no-cache"
        if request.path.startswith(SENSITIVE_PREFIXES):
            response.headers["Cache-Control"] = "no-store"
            response.headers["X-Frame-Options"] = "DENY"
            response.headers["Content-Security-Policy"] = CSP
            return plant_csrf(response)
        return response


@click.command("init-db")
@with_appcontext
def init_db_command():
    """モデルのテーブルを作る。既存のテーブルとデータは削除しない。"""
    db.create_all()
    from app.schema_upgrade import apply_schema_upgrades

    apply_schema_upgrades()
    click.echo("データベースを初期化しました。既存のテーブルとデータは削除していません。")


@click.command("revoke-login-sessions")
@click.option("--yes", is_flag=True, help="全員のログインを解除することを確認した。")
@with_appcontext
def revoke_login_sessions_command(yes):
    """すべてのログインセッションと、鍵の解除状態（鍵片）を失効させる。アカウント・パスキー・データは消さない。

    公開環境を更新するときに使う（docs/deploy/2026-12-pr2-key-session.md）。利用者は、次に開いたときに
    ログインし直す。行は削除せず、失効の時刻を記録するだけなので、繰り返し実行しても同じ結果になる。
    """
    if not yes:
        raise click.UsageError("すべての利用者のログインを解除します。確認したうえで --yes を付けて実行してください。")
    from sqlalchemy import update

    from app.models import AuthSession, utcnow
    from app.services import key_session_service
    from app.services.support import audit

    now = utcnow()
    sessions = db.session.execute(
        update(AuthSession).where(AuthSession.revoked_at.is_(None)).values(revoked_at=now)
        .execution_options(synchronize_session=False)
    ).rowcount
    secrets = key_session_service.revoke_all("admin_revoked", now)
    audit("sessions_revoked_by_admin", "auth_session", None, "success")
    db.session.commit()
    click.echo(f"ログインセッション {sessions} 件と、鍵の解除状態 {secrets} 件を失効させました。データは削除していません。")


@click.command("purge-key-sessions")
@with_appcontext
def purge_key_sessions_command():
    """期限の切れた鍵の解除状態（サーバーの鍵片）を、DB から消す（値を NULL にする）。

    期限を過ぎた鍵片は、消す前でも API では返さない。このコマンドは、DB に残る値そのものを消すためのもの。
    公開環境では、systemd のタイマーなどで5分ごとに実行する（docs/deploy/2026-12-key-session-followup.md）。
    行は消さず、何度実行しても同じ結果になる。
    """
    from app.services import key_session_service

    erased = key_session_service.erase_expired()
    db.session.commit()
    click.echo(f"期限の切れた鍵の解除状態 {erased} 件を消去しました。")
