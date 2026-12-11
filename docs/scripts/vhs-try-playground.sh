#!/usr/bin/env bash
# Start `ebbgate try --echo` for VHS tapes; write connection info for later commands.
# Usage (from repo root, after pnpm build):
#   bash docs/scripts/vhs-try-playground.sh
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
EBBGATE="${ROOT}/packages/cli/dist/cli.js"
STATE_DIR="${EBBGATE_VHS_TRY_DIR:-/tmp/ebbgate-vhs-try}"
ENV_OUT="${EBBGATE_VHS_TRY_ENV:-/tmp/ebbgate-vhs-try.env}"
PID_FILE="${EBBGATE_VHS_TRY_PID:-/tmp/ebbgate-vhs-try.pid}"
PORT="${EBBGATE_VHS_TRY_PORT:-18790}"
BIN_DIR="${EBBGATE_VHS_BIN_DIR:-/tmp/ebbgate-vhs-bin}"

rm -rf "$STATE_DIR"
mkdir -p "$STATE_DIR" "$BIN_DIR"
printf '#!/bin/sh\nexec node %q "$@"\n' "$EBBGATE" >"${BIN_DIR}/ebbgate"
chmod +x "${BIN_DIR}/ebbgate"

if [[ -f "$PID_FILE" ]]; then
  old="$(cat "$PID_FILE" || true)"
  if [[ -n "${old}" ]] && kill -0 "$old" 2>/dev/null; then
    kill "$old" 2>/dev/null || true
    sleep 0.5
  fi
  rm -f "$PID_FILE"
fi

# Capture try output until Next: is printed.
LOG="$STATE_DIR/try.log"
HOME="$STATE_DIR" CI=true node "$EBBGATE" try --echo --port "$PORT" >"$LOG" 2>&1 &
echo $! >"$PID_FILE"

for _ in $(seq 1 100); do
  if grep -q 'ebbgate task add' "$LOG" 2>/dev/null; then
    break
  fi
  if ! kill -0 "$(cat "$PID_FILE")" 2>/dev/null; then
    echo "vhs-try-playground: try exited early" >&2
    cat "$LOG" >&2 || true
    exit 1
  fi
  sleep 0.1
done

DISPATCHER="$(grep -Eo 'http://127\.0\.0\.1:[0-9]+' "$LOG" | head -1)"
ENV_PATH="$(grep -Eo -- '--env [^ ]+' "$LOG" | head -1 | awk '{print $2}')"
SECRET_FILE="$(grep -Eo -- '--secret-file [^ ]+' "$LOG" | head -1 | awk '{print $2}')"

if [[ -z "${DISPATCHER}" || -z "${ENV_PATH}" || -z "${SECRET_FILE}" ]]; then
  echo "vhs-try-playground: failed to parse try output" >&2
  cat "$LOG" >&2 || true
  exit 1
fi

cat >"$ENV_OUT" <<EOF
export EBBGATE_BIN='$EBBGATE'
export EBBGATE_DISPATCHER='$DISPATCHER'
export EBBGATE_ENV='$ENV_PATH'
export EBBGATE_SECRET_FILE='$SECRET_FILE'
export PATH='${BIN_DIR}:'"\$PATH"
export CI=true
EOF

echo "vhs-try-playground: ready dispatcher=$DISPATCHER env=$ENV_PATH"
