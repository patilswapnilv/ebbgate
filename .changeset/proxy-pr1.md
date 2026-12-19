---
"ebbgate": minor
"@ebbgate/core": minor
"@ebbgate/dispatcher": minor
---

Localhost OpenAI-compatible proxy (PR 1 of the proxy line). Optional `proxy:` / `pricing:` config (off by default; always bound to 127.0.0.1) with `GET /healthz`, `GET /v1/models` and `POST /v1/chat/completions` (JSON and SSE). Enforces the privacy tier (private work is local-only, with a `localFallbackModel` reroute and a defence-in-depth host re-check), a persisted pause/stop gate, and spend budgets including in-flight reservations. Every request that reaches the gates, forwarding or an upstream error is metered in `proxy_requests` (migration 016) with provider/table/local/unpriced costs in micro-USD (malformed JSON, a missing `model` and rejected tokens return before recording); provider keys resolve from config → env → macOS Keychain and are never logged. Four new privacy mutants (27 total).
