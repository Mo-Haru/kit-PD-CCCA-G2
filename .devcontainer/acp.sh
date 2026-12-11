#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

command_name=${1:-start}
export PIPENV_VENV_IN_PROJECT=1
if [[ "$command_name" == setup ]]; then
    python -m pip install pipenv
    python -m pipenv install --python "$(command -v python)" --skip-lock
    mkdir -p instance
    if [[ ! -s instance/.codespace-secret ]]; then
        (umask 077 && .venv/bin/python -c 'import secrets; print(secrets.token_urlsafe(48))' > instance/.codespace-secret)
    fi
fi

host="${CODESPACE_NAME:?Codespacesのターミナルで実行してください}-5000.${GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN:?}"
export APP_BASE_URL="https://$host" WEBAUTHN_ORIGIN="https://$host" WEBAUTHN_RP_ID="$host"
export FLASK_DEBUG=0
if [[ ! -s instance/.codespace-secret ]]; then
    echo '最初に bash .devcontainer/acp.sh setup を実行してください。' >&2
    exit 1
fi
SECRET_KEY=$(<instance/.codespace-secret)
export SECRET_KEY
flask=(.venv/bin/python -m flask --app run --no-debug)

case "$command_name" in
    setup)
        "${flask[@]}" init-db
        "${flask[@]}" seed-questions
        ;;
    start)
        echo "LINE Developers の Webhook URL: $APP_BASE_URL/line/callback"
        exec "${flask[@]}" run --host 0.0.0.0 --port 5000 --no-debugger --no-reload
        ;;
    line-send|line-stats)
        exec "${flask[@]}" "$command_name"
        ;;
    *)
        echo '使い方: bash .devcontainer/acp.sh [setup|start|line-send|line-stats]' >&2
        exit 2
        ;;
esac
