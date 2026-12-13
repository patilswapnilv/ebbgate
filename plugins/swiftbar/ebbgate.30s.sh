#!/usr/bin/env bash
# SwiftBar/xbar plugin: ebbgate presence, deferred queue, and one-click mode toggles.
# <xbar.title>Ebbgate</xbar.title>
# <xbar.version>v0.3</xbar.version>
# <xbar.author>ebbgate</xbar.author>
# <xbar.desc>Shows ebbgate presence, held tasks and why; toggles busy/available/auto, away/back; runs doctor.</xbar.desc>
# <xbar.dependencies>bash,ebbgate</xbar.dependencies>
# <swiftbar.hideAbout>true</swiftbar.hideAbout>
#
# Install: `ebbgate swiftbar install` (or symlink this file into your SwiftBar folder).
# The menu is rendered by `ebbgate status --swiftbar` so formatting stays in sync with the CLI.

set -u

EBBGATE_BIN="${EBBGATE_BIN:-ebbgate}"

fallback() {
  reason="${1:-ebbgate not available}"
  echo "○ ebbgate stopped"
  echo "---"
  echo "Presence: ○ stopped"
  echo "Dispatcher: stopped (${reason})"
  echo "Queue: unknown"
  echo "---"
  echo "Install or fix the CLI, then refresh."
  echo "Doctor | bash='$EBBGATE_BIN' param1=doctor terminal=true"
  echo "Serve | bash='$EBBGATE_BIN' param1=serve terminal=true"
  echo "Docs | href=\"https://patilswapnilv.github.io/ebbgate/explainability\""
}

if ! command -v "$EBBGATE_BIN" >/dev/null 2>&1; then
  fallback "ebbgate not on PATH"
  exit 0
fi

# Always exit 0: a failed refresh must not crash SwiftBar.
output="$("$EBBGATE_BIN" status --swiftbar 2>/dev/null)" || {
  fallback "status --swiftbar failed"
  exit 0
}

if [ -z "$output" ]; then
  fallback "empty status --swiftbar output"
  exit 0
fi

printf '%s\n' "$output"
exit 0
