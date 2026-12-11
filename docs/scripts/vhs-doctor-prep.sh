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

# Only stop processes this helper (or a previous recording) started. Never
# fuser -k arbitrary listeners — that would kill a user's real Paperclip/Ollama.
stop_pid_file() {
  local f="$1"
  if [[ -f "$f" ]]; then
    local old
    old="$(cat "$f" || true)"
    if [[ -n "${old}" ]] && kill -0 "$old" 2>/dev/null; then
      kill "$old" 2>/dev/null || true
      # Give a graceful exit a moment; then force if still up.
      for _ in $(seq 1 20); do
        kill -0 "$old" 2>/dev/null || break
        sleep 0.05
      done
      if kill -0 "$old" 2>/dev/null; then
        kill -9 "$old" 2>/dev/null || true
      fi
    fi
    rm -f "$f"
  fi
}

stop_pid_file "$MOCK_PID_FILE"
stop_pid_file "$SERVE_PID_FILE"

port_in_use() {
  local p="$1"
  if command -v ss >/dev/null 2>&1; then
    ss -ltn "sport = :$p" 2>/dev/null | grep -q ":$p"
    return $?
  fi
  if command -v lsof >/dev/null 2>&1; then
    lsof -iTCP:"$p" -sTCP:LISTEN >/dev/null 2>&1
    return $?
  fi
  # Fallback: try binding briefly via node.
  node -e "const n=require('net');const s=n.createServer();s.once('error',e=>{process.exit(e.code==='EADDRINUSE'?0:1)});s.listen($p,'127.0.0.1',()=>s.close(()=>process.exit(1)));" 2>/dev/null
}

for p in 3100 11434 18789 8790 8787; do
  if port_in_use "$p"; then
    echo "vhs-doctor-prep: port $p is already in use by another process." >&2
    echo "Stop that listener (or free the port) before regenerating the doctor recording." >&2
    echo "This helper only terminates processes it started (see $MOCK_PID_FILE / $SERVE_PID_FILE)." >&2
    exit 1
  fi
done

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
