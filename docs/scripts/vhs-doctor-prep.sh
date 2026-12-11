#!/usr/bin/env bash
# Prepare a temp workspace + loopback stubs for docs/setup-doctor.tape.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
EBBGATE="${ROOT}/packages/cli/dist/cli.js"
WORKDIR="${EBBGATE_VHS_DOCTOR_DIR:-/tmp/ebbgate-vhs-doctor}"
ENV_OUT="${EBBGATE_VHS_DOCTOR_ENV:-/tmp/ebbgate-vhs-doctor.env}"
MOCK_PID_FILE="${EBBGATE_VHS_PID_FILE:-/tmp/ebbgate-vhs-mocks.pid}"
SERVE_PID_FILE="${EBBGATE_VHS_SERVE_PID:-/tmp/ebbgate-vhs-serve.pid}"
BIN_DIR="${EBBGATE_VHS_BIN_DIR:-/tmp/ebbgate-vhs-bin}"

for f in "$MOCK_PID_FILE" "$SERVE_PID_FILE"; do
  if [[ -f "$f" ]]; then
    old="$(cat "$f" || true)"
    if [[ -n "${old}" ]] && kill -0 "$old" 2>/dev/null; then
      kill "$old" 2>/dev/null || true
    fi
    rm -f "$f"
  fi
done

for p in 3100 11434 18789 8790 8787; do
  fuser -k "${p}/tcp" 2>/dev/null || true
done
sleep 0.3

rm -rf "$WORKDIR"
mkdir -p "$WORKDIR" "$BIN_DIR"
printf '#!/bin/sh\nexec node %q "$@"\n' "$EBBGATE" >"${BIN_DIR}/ebbgate"
chmod +x "${BIN_DIR}/ebbgate"

EBBGATE_VHS_PID_FILE="$MOCK_PID_FILE" node "$ROOT/docs/scripts/vhs-mocks.mjs" >/tmp/ebbgate-vhs-mocks.log 2>&1 &
for _ in $(seq 1 50); do
  curl -sf http://127.0.0.1:3100/api/health >/dev/null 2>&1 && break
  sleep 0.1
done

cat >"$ENV_OUT" <<EOF
export PATH='${BIN_DIR}:'"\$PATH"
export PAPERCLIP_API_KEY='sk_pap_vhs_doctor_demo'
export CI=true
cd '$WORKDIR'
EOF

echo "vhs-doctor-prep: workdir=$WORKDIR mocks up"
