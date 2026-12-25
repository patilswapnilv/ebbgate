---
"ebbgate": minor
"@ebbgate/core": minor
"@ebbgate/dispatcher": minor
---

AgentBar control plane for the localhost proxy (PR 2 of the proxy line): four new dispatcher routes — `GET /api/proxy/spend` (spend + budget-pace summary), `GET /api/proxy/events` (filtered SSE of proxy events and budget alerts), `POST /api/proxy/stop` (pause, or pause + abort in-flight) with the `POST /api/proxy/pause` alias, and `POST /api/proxy/resume` (per-project or global). Pause state persists across restarts, works while the proxy is disabled, and uses the existing `read`/`control` dispatcher token scopes. Adds the `proxy.request.started`, `proxy.request.completed`, `proxy.request.blocked` and `proxy.state.changed` event types to `@ebbgate/core`, a shared proxy runtime and a per-project `AbortRegistry`, and two new privacy mutants (29 total). Adds the `ebbgate proxy status|spend|events|pause|stop|resume` and `ebbgate budget` CLI commands (token from `EG_PAPERCLIP_SECRET` / `./.env`, `--json` on every command, live NDJSON from `proxy events`) and a compact `proxy` summary in `ebbgate status --json` when the control route exists.
