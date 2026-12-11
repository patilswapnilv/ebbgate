# docs/setup-doctor.tape — init then a fully green `ebbgate doctor`.
#
# Regenerate (from the repo root, after `pnpm install && pnpm build`):
#
#   CI= vhs docs/setup-doctor.tape
#
# Requirements: vhs, ttyd, ffmpeg, Chrome/Chromium. Loopback stubs for
# Paperclip / Ollama / OpenClaw come from docs/scripts/vhs-mocks.mjs so the
# recording can show "All checks passed" without a full stack.

Output docs/setup-doctor.gif

Set Shell "bash"
Set FontSize 14
Set Width 1100
Set Height 640
Set Theme "Catppuccin Mocha"
Set TypingSpeed 28ms
Set PlaybackSpeed 1.1
Set Padding 12
Set Margin 0
Set BorderRadius 6
Set WindowBar Colorful
Set WindowBarSize 28

Hide
Type `cd "$(git rev-parse --show-toplevel)" && bash docs/scripts/vhs-doctor-prep.sh && source /tmp/ebbgate-vhs-doctor.env && clear`
Enter
Sleep 800ms
Show

Type `ebbgate init --yes --no-ollama`
Enter
Sleep 2s

Hide
Type `grep -q '^PAPERCLIP_API_KEY=sk_pap' .env || echo 'PAPERCLIP_API_KEY=sk_pap_vhs_doctor_demo' >> .env; ebbgate serve --with-runner --with-agent >/tmp/ebbgate-vhs-serve.log 2>&1 & echo $! >/tmp/ebbgate-vhs-serve.pid; for i in $(seq 1 40); do curl -sf http://127.0.0.1:8790/healthz >/dev/null && break; sleep 0.2; done; sleep 2; clear`
Enter
Sleep 3s
Show

Type `ebbgate doctor`
Enter
Sleep 2.5s

Hide
Type `kill "$(cat /tmp/ebbgate-vhs-serve.pid)" "$(cat /tmp/ebbgate-vhs-mocks.pid)" 2>/dev/null || true`
Enter
Sleep 300ms
Show
