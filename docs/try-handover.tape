# docs/try-handover.tape — playground handover: away → private defer → back.
#
# Regenerate (from the repo root, after `pnpm install && pnpm build`):
#
#   CI= vhs docs/try-handover.tape
#
# Requirements: vhs, ttyd, ffmpeg, Chrome/Chromium. Starts a background
# `ebbgate try --echo` via docs/scripts/vhs-try-playground.sh.

Output docs/try-handover.gif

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
Type `cd "$(git rev-parse --show-toplevel)" && bash docs/scripts/vhs-try-playground.sh && source /tmp/ebbgate-vhs-try.env && clear`
Enter
Sleep 1s
Show

Type `echo "playground up at $EBBGATE_DISPATCHER"`
Enter
Sleep 600ms

Type `ebbgate away --dispatcher "$EBBGATE_DISPATCHER" --env "$EBBGATE_ENV"`
Enter
Sleep 800ms

Type `ebbgate task add "private notes while away" --agent agent_inbox --dispatcher "$EBBGATE_DISPATCHER" --env "$EBBGATE_ENV" --timeout 15`
Enter
Sleep 1.5s

Type `ebbgate status --dispatcher "$EBBGATE_DISPATCHER" --secret-file "$EBBGATE_SECRET_FILE"`
Enter
Sleep 1.2s

Type `ebbgate back --dispatcher "$EBBGATE_DISPATCHER" --env "$EBBGATE_ENV"`
Enter
Sleep 1.5s

Type `ebbgate status --dispatcher "$EBBGATE_DISPATCHER" --secret-file "$EBBGATE_SECRET_FILE"`
Enter
Sleep 1.5s

Hide
Type `kill "$(cat /tmp/ebbgate-vhs-try.pid)" 2>/dev/null || true`
Enter
Sleep 300ms
Show
