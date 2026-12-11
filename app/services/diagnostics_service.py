"""ブラウザからの診断記録（不具合の原因調査と、変更前後の比較のため）。

受け付けるのは、下の一覧にある決まった値だけ。自由な文字列（エラーの文言、スタック、URL、
回答、鍵、PRFの出力、Cookie、共有URLの秘密など）は項目ごと受け付けず、記録もしない。
記録先は既存の監査ログ（audit_logs）で、新しいテーブルは作らない。
"""

from __future__ import annotations

from app.extensions import db
from app.services.support import ApiError, audit, enforce_rate, expect_fields, load_login

EVENTS = {"webauthn", "uncaught_error", "unhandled_rejection", "vault"}
STAGES = {
    "register", "login", "unlock", "add_passkey", "prove_passkey", "transfer_passkey", "page", "step_up",
    "persist", "restore",
}
# WebAuthn と Web Crypto が返す DOMException の名前、アプリの処理段階で決めた固定の値。
OUTCOMES = {
    "success",
    "NotAllowedError", "AbortError", "InvalidStateError", "SecurityError", "NotSupportedError",
    "ConstraintError", "UnknownError", "OperationError", "TypeError", "DataError", "NetworkError",
    "prf_missing", "unwrap_failed", "busy", "superseded", "api_error", "error", "unavailable",
}
PAGES = {
    "home", "answers", "answers_demo", "note", "sharing", "sharing_new", "family", "family_share",
    "family_invite", "family_confirm", "auth", "account", "transfer", "view", "other",
}
PLATFORMS = {"ios", "android", "mac", "windows", "linux", "other"}
ENGINES = {"webkit", "chromium", "gecko", "other"}
# navigator.brave があれば detected。無いことは Brave でない証明にならないので none とする。
BRAVE = {"detected", "none"}
ACTIVATION = {"active", "inactive", "unknown"}
PRF = {"present", "absent", "unknown"}
SOURCES = {"app", "external", "unknown"}

# 項目名 → (許可する値, 必須か)
FIELDS = {
    "event": (EVENTS, True),
    "stage": (STAGES, True),
    "outcome": (OUTCOMES, True),
    "page": (PAGES, True),
    "platform": (PLATFORMS, True),
    "engine": (ENGINES, True),
    "brave": (BRAVE, True),
    "activation": (ACTIVATION, False),
    "prf": (PRF, False),
    "source": (SOURCES, False),
}
# 監査ログの target_id（100文字）に詰める順番と短い名前。すべて最長の値でも89文字に収まる。
# 種類と処理段階は target_type（80文字）に「種類:段階」で入れる。
PACKED = (
    ("page", "pg"), ("platform", "os"), ("engine", "en"), ("brave", "br"),
    ("activation", "ua"), ("prf", "prf"), ("source", "src"),
)


def _clean(body: dict) -> dict:
    expect_fields(body, set(FIELDS))
    cleaned = {}
    for name, (allowed, required) in FIELDS.items():
        value = body.get(name)
        if value is None:
            if required:
                raise ApiError("invalid_diagnostic", 400, "診断記録の形式が正しくありません。")
            continue
        if not isinstance(value, str) or value not in allowed:
            raise ApiError("invalid_diagnostic", 400, "診断記録の形式が正しくありません。")
        cleaned[name] = value
    return cleaned


def record_client_event(body: dict) -> dict:
    """1件の診断記録を監査ログへ残す。ログイン中なら、その利用者の記録として残す。"""
    enforce_rate("client_diag")
    cleaned = _clean(body)
    actor = None
    try:
        user, _session, _passkey = load_login()
        actor = user.id
    except ApiError:
        actor = None
    packed = ";".join(f"{short}={cleaned[name]}" for name, short in PACKED if name in cleaned)
    result = "success" if cleaned["outcome"] == "success" else "failure"
    audit("client_diag", f"{cleaned['event']}:{cleaned['stage']}", packed, result,
          error_code=None if result == "success" else cleaned["outcome"], actor_id=actor)
    db.session.commit()
    return {"ok": True}
