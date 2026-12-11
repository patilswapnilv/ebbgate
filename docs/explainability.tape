# docs/explainability.tape — status + why showing HELD_PRIVATE_MAC_OFFLINE.
#
# Regenerate (from the repo root, after `pnpm install && pnpm build`):
#
#   CI= vhs docs/explainability.tape
#
# Requirements: vhs, ttyd, ffmpeg, Chrome/Chromium.

Output docs/explainability.gif

Set Shell "bash"
Set FontSize 14
Set Width 1100
Set Height 640
Set Theme "Catppuccin Mocha"
Set TypingSpeed 28ms
Set PlaybackSpeed 1.15
Set Padding 12
Set Margin 0
Set BorderRadius 6
Set WindowBar Colorful
Set WindowBarSize 28

Hide
Type `cd "$(git rev-parse --show-toplevel)" && bash docs/scripts/vhs-try-playground.sh && source /tmp/ebbgate-vhs-try.env && ebbgate away --dispatcher "$EBBGATE_DISPATCHER" --env "$EBBGATE_ENV" >/dev/null && OUT=$(ebbgate task add "held private draft" --agent agent_inbox --dispatcher "$EBBGATE_DISPATCHER" --env "$EBBGATE_ENV" --timeout 15) && export EBBGATE_TASK=$(printf '%s\n' "$OUT" | sed -n 's/.*follow it with: ebbgate why //p') && clear`
Enter
Sleep 1.5s
Show

Type `ebbgate status --dispatcher "$EBBGATE_DISPATCHER" --secret-file "$EBBGATE_SECRET_FILE"`
Enter
Sleep 1.2s

Type `ebbgate why "$EBBGATE_TASK" --dispatcher "$EBBGATE_DISPATCHER" --secret-file "$EBBGATE_SECRET_FILE"`
Enter
Sleep 1.8s

Hide
Type `kill "$(cat /tmp/ebbgate-vhs-try.pid)" 2>/dev/null || true`
Enter
Sleep 300ms
Show
