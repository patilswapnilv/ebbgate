# docs/demo.tape — reproducible recording of `ebbgate demo` for the README GIF.
#
# Regenerate (from the repo root, after `pnpm install && pnpm build`):
#
#   CI= vhs docs/demo.tape
#
# Requirements: vhs (https://github.com/charmbracelet/vhs), ttyd, ffmpeg,
# and Chrome/Chromium on PATH. Unset CI so the demo keeps its step delays
# (CI=true forces --fast). Output overwrites docs/demo.gif.
#
# Validate without recording: `vhs validate docs/demo.tape`

Output docs/demo.gif

Set Shell "bash"
Set FontSize 14
Set Width 1100
Set Height 640
Set Theme "Catppuccin Mocha"
Set TypingSpeed 35ms
Set PlaybackSpeed 1.0
Set Padding 12
Set Margin 0
Set BorderRadius 6
Set WindowBar Colorful
Set WindowBarSize 28

Hide
Type `cd "$(git rev-parse --show-toplevel)" && clear`
Enter
Sleep 300ms
Show

Type "pnpm ebbgate demo"
Enter

# DEMO_STEP_DELAY_MS ≈ 900ms × ~7 pauses, plus scenario work and typing.
Sleep 15s
