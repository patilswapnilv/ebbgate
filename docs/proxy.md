# Localhost OpenAI-compatible proxy

Ebbgate can run a small OpenAI-compatible proxy on **127.0.0.1**. Local agents
(AgentBar, editors, scripts) point at it instead of a provider directly, and
Ebbgate enforces the privacy tier, pause state and spend budgets on every call
while metering what it forwards. It is **off by default**.

> This page covers proxy PR 1 (the proxy core, gates, metering and keys), proxy
> PR 2 (the AgentBar control plane: `/api/proxy/spend`, `/events`,
> `/stop`, `/pause`, `/resume`) and the `ebbgate proxy` / `ebbgate budget` CLI
> commands that drive those routes from a terminal.

## What it is

- A localhost listener that speaks the OpenAI `chat/completions` API (JSON and
  SSE streaming) and `GET /v1/models`.
- A gate: private work only ever reaches local models; a paused proxy returns
  `429`; a request that would exceed a spend cap is blocked.
- A meter: one `proxy_requests` row per request that reaches the gates,
  forwarding or an upstream error (never prompts, messages, completions or
  header values) and an append-only spend ledger entry. Malformed JSON, a
  missing `model`, and rejected client tokens return before recording, so they
  leave no row.

The proxy shares the dispatcher's SQLite database, config and logger. It always
binds `127.0.0.1` — `server.host` is **not** used for it, so other machines can
never reach the proxy directly.

## Endpoints

| Method | Path                   | Auth                       | Purpose                          |
| ------ | ---------------------- | -------------------------- | -------------------------------- |
| GET    | `/healthz`             | none                       | `{"ok":true,"proxy":true}`       |
| GET    | `/v1/models`           | client token (if required) | Models the caller's tier may use |
| POST   | `/v1/chat/completions` | client token (if required) | Chat completion, JSON or SSE     |

Errors use the OpenAI shape `{"error":{"message":…,"type":…,"code":…}}`.

## Config

All optional; the proxy is off until `proxy.enabled: true`.

```yaml
proxy:
  enabled: false
  port: 8791 # must differ from server.port; always 127.0.0.1
  maxBodyBytes: 8388608 # 8 MiB
  defaultTier: private # requests without a recognised client/project are private
  requireClientToken: false # if true, Authorization must match a clients[] token, else 401
  clients: # token -> project mapping; token only via ${ENV}
    - token: "${EBBGATE_PROXY_TOKEN_AGENTBAR}"
      project: agentbar
      tier: internal
  projects: # per-project policy; unknown project -> defaultTier
    agentbar: { tier: internal, dailyUsd: 2, monthlyUsd: 20 }
  routes: # model name -> provider/model; "providerId/model" also works
    gpt-4o-mini: { provider: openai, model: gpt-4o-mini }
    llama3.2: { provider: ollama, model: llama3.2 }
  localFallbackModel: llama3.2 # optional; private requests to hosted-only models
  upstreamTimeoutMs: 600000

pricing:
  models: # USD per 1M tokens, keyed "providerId/model"
    "openai/gpt-4o-mini": { inputPerMTok: 0.15, outputPerMTok: 0.60 }
  unknownModelUsdPerMTok: null # null = unknown hosted price recorded unpriced (cost 0, flagged)
  local: { mode: zero, usdPerGpuHour: 0, usdPerKwh: 0, avgWatts: 0 } # zero | gpu-hour | electricity
```

Config load fails with a clear message when `proxy.port` equals `server.port`,
when a route names an unknown provider, or when `localFallbackModel` does not
resolve to a local provider.

## Caller identification and the privacy tier

- If `proxy.clients` is non-empty or `requireClientToken` is true, the Bearer
  token is matched (constant time) to a client for its project and tier. No
  match → project `default`, tier `proxy.defaultTier`. With
  `requireClientToken: true`, no match → `401`.
- The **effective tier** is the most restrictive of: the client tier, the
  project tier, the `x-ebbgate-privacy` header (or a body `privacy` field), and —
  when `x-ebbgate-agent` is sent — that agent's configured tier. Signals can only
  **raise** privacy to `private`, never lower it. An unknown or garbled
  `x-ebbgate-privacy` value, an unknown agent, or an unknown caller/project is
  treated as `private`.

## Gates (in order)

1. **Model resolution** — `routes[name]`, then `providerId/model`, then a unique
   match in a provider's `models[]`. No match → `404 model_not_found`; a tie →
   `400`.
2. **Privacy** — `mayUseProvider(tier, provider)`. If not allowed and
   `localFallbackModel` resolves to a provider the tier may use, the request is
   rerouted locally (`rerouted_local`); otherwise `403
   ebbgate_private_local_only`. Right before sending, a private request re-checks
   that the upstream host is local (`isLocalProviderHost`).
3. **Pause/stop** — persisted in `proxy_state` (scope `all` or
   `project:<name>`), so it survives restarts. Paused → `429
   ebbgate_proxy_paused`.
4. **Budget** — an upper-bound estimate (prompt bytes / 3 + `max_tokens`) is
   checked against the global/provider/agent caps (`budgets`) plus per-project
   `dailyUsd` / `monthlyUsd` (UTC windows). An exceeded cap on a hosted target →
   `429 ebbgate_budget_exceeded`. Local targets are blocked only when
   `budgets.applyToLocal` is true. In-flight requests hold an estimated
   `spend_ledger` row, so concurrent requests cannot overshoot a cap together.
5. **Reserve** — an estimated `spend_ledger` row (`run_id = proxy:<uuid>`,
   `target` local|paid) is appended before forwarding and replaced by the actual
   row on settle.

## Metering and storage

Migration `016_proxy_requests.sql` adds `proxy_requests` (one row per request
that reaches recording or forwarding, append-only) and `proxy_state`. Requests
rejected before the gates — malformed JSON, a missing or wrong-typed `model`,
an unauthorised client token — return early and leave no row. Hosted cost priority: provider-reported
`usage.cost` → `pricing.models` table → `pricing.unknownModelUsdPerMTok` →
unpriced (0, logged once per model). Local cost follows `pricing.local.mode`
(`gpu-hour`, `electricity` or `zero`). All costs are integer micro-USD.

Streaming: Ebbgate asks upstream for `stream_options.include_usage = true`,
captures the usage chunk, and drops the usage-only chunk before relaying unless
the client asked for usage. A client disconnect aborts the upstream request and
records `client_abort`.

## Provider API keys

The resolver tries, per provider: `providers.<id>.apiKey` (already
`${ENV}`-interpolated) → a conventional env var (`OPENAI_API_KEY`,
`OPENROUTER_API_KEY`, `XAI_API_KEY`, `ANTHROPIC_API_KEY`) → on macOS, the login
Keychain. Keys are never logged, returned by an endpoint, or written to config.

Store a key in the Keychain (service `ebbgate`, account = provider id):

```bash
security add-generic-password -s ebbgate -a openai -w
```

The client's `Authorization` header and every `x-ebbgate-*` header are stripped
before forwarding; upstream auth is set from the resolver.

## Control plane (PR 2)

AgentBar (and any local operator) reads and steers the proxy over the
**dispatcher** listener (`server.port`, default `8790`) — never the proxy port.
All routes require `Authorization: Bearer <token>` with a dispatcher API token
(`api.tokens[]`) or the legacy `paperclip.sharedSecret`. A `read` token may call
the read routes; a `control` token also grants `read`. Missing/unknown token →
`401 {"error":"unauthorized"}`; known token without the scope →
`403 {"error":"forbidden: insufficient scope"}`. Proxy client tokens
(`proxy.clients`) never authorize these routes, and the routes are not exposed
on the proxy listener. Errors use the dispatcher shape `{"error": "<message>"}`.

| Method | Path                | Scope   | Purpose                                   |
| ------ | ------------------- | ------- | ----------------------------------------- |
| GET    | `/api/proxy/spend`  | read    | Spend + budget-pace summary               |
| GET    | `/api/proxy/events` | read    | Live SSE stream of proxy events + alerts  |
| POST   | `/api/proxy/stop`   | control | Pause (and optionally abort in-flight)    |
| POST   | `/api/proxy/pause`  | control | Alias of `stop`, `mode` forced to `pause` |
| POST   | `/api/proxy/resume` | control | Clear pause/stop for a scope              |

When the proxy is disabled these routes still work: reads return data with
`proxy.enabled: false`, stop/resume still persist state in `proxy_state` (it
applies if/when the proxy is enabled), and abort is a no-op
(`abortedInFlight: 0`).

### GET /api/proxy/spend

Optional query parameters: `project` (must match the project-name regex, else
`400 {"error":"invalid project"}`), `since` (ISO-8601 lower bound, else
`400 {"error":"invalid since"}`) and `limit` (integer 1..500, default 50, else
`400`). Response `200`:

```json
{
  "generatedAt": "2026-12-20T10:00:00.000Z",
  "proxy": { "enabled": true, "port": 8791, "paused": false, "pausedScopes": [], "inFlight": 0 },
  "filter": { "project": null, "since": null },
  "today": {
    "requests": 12,
    "ok": 10,
    "blocked": 1,
    "errors": 1,
    "tokensIn": 4200,
    "tokensOut": 1800,
    "costUsd": 0.0123,
    "localCostUsd": 0
  },
  "month": {
    "requests": 240,
    "ok": 230,
    "blocked": 6,
    "errors": 4,
    "tokensIn": 90000,
    "tokensOut": 40000,
    "costUsd": 0.41,
    "localCostUsd": 0
  },
  "since": null,
  "pace": {
    "daily": {
      "spentUsd": 0.0123,
      "capUsd": 2,
      "ratio": 0.00615,
      "elapsedFraction": 0.4167,
      "projectedUsd": 0.0295,
      "status": "on_track"
    },
    "monthly": {
      "spentUsd": 0.41,
      "capUsd": 20,
      "ratio": 0.0205,
      "elapsedFraction": 0.63,
      "projectedUsd": 0.65,
      "status": "on_track"
    }
  },
  "projects": [
    {
      "project": "agentbar",
      "todayUsd": 0.01,
      "monthUsd": 0.3,
      "dailyCapUsd": 2,
      "monthlyCapUsd": 20,
      "requestsToday": 10,
      "paused": false
    }
  ],
  "byProvider": [{ "provider": "openai", "location": "hosted", "requests": 8, "costUsd": 0.0123 }],
  "byModel": [
    {
      "provider": "openai",
      "model": "gpt-4o-mini",
      "requests": 8,
      "tokensIn": 3000,
      "tokensOut": 1200,
      "costUsd": 0.0123
    }
  ],
  "byLocation": {
    "local": { "requests": 4, "costUsd": 0 },
    "hosted": { "requests": 8, "costUsd": 0.0123 }
  },
  "budgets": {
    "daily": {},
    "monthly": {},
    "warnAt": 0.8,
    "applyToLocal": false,
    "providers": [],
    "agents": []
  },
  "recent": []
}
```

`today`/`month`/`since` totals come from `proxy_requests` UTC windows:
`requests` counts rows, `ok` counts outcome `ok`, `blocked` counts `blocked_*`,
`errors` counts `upstream_error` and `client_abort`; `costUsd`/`localCostUsd`
sum hosted/local micro-USD. **Pace** uses the same numbers the budget gate
enforces: without a `project` filter it reuses `budgetSnapshot()` (global caps,
in-flight reservations and dispatcher spend included); with `project` it uses
`sumProjectSpendUsd()` and that project's `proxy.projects[project].dailyUsd` /
`monthlyUsd`. `elapsedFraction` is the elapsed UTC time in the period clamped to
`(0, 1]`, `projectedUsd = spentUsd / elapsedFraction` (6 dp), `ratio = spentUsd /
capUsd` (null without a cap). `status` is `no_cap`, `exceeded` (a zero cap is
exceeded), `ahead` (`projectedUsd > capUsd`) or `on_track`. `budgets` is exactly
`budgetSnapshot()`. `recent` is ids, enums and counters only — never prompts,
messages, completions or header values.

### GET /api/proxy/events

Identical SSE wire format to `GET /events` (`text/event-stream; charset=utf-8`,
first `: connected`, `: keepalive` every 15 s, replay via `Last-Event-ID` or
`?cursor=<id>`, `id:`/`event:`/`data:` frames with `schemaVersion: "1"`, cleanup
on disconnect). It delivers only events whose type starts with `proxy.` plus
`budget.warning`/`budget.exceeded`. `?project=<name>` filters
`proxy.request.*` events to that project (`proxy.state.changed` and budget
alerts are always delivered); `?types=a,b` intersects with an allowlist of the
proxy event types (unknown names → `400`). Replayed ids keep their original ids
(gaps are fine). `GET /events` continues to carry everything, including the new
`proxy.*` events.

### New event types

| type                      | data                                                                                                                                                                       |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `proxy.request.started`   | `{ requestId, project, tier, provider, model, requestedModel, location, stream, reroutedLocal }`                                                                           |
| `proxy.request.completed` | `{ requestId, project, tier, provider, model, location, stream, outcome, status, tokensIn, tokensOut, costUsd, localCostUsd, costSource, usageSource, latencyMs, ttfbMs }` |
| `proxy.request.blocked`   | `{ requestId, project, tier, provider, model, requestedModel, location, reason, status }`                                                                                  |
| `proxy.state.changed`     | `{ scope, state, mode, abortedInFlight }`                                                                                                                                  |

`requestId` is the `proxy:<uuid>` run id; `outcome` is `ok`/`upstream_error`/
`client_abort`; `reason` is `budget`/`paused`/`privacy`/`unknown_model`. A request
that passes the gates and is reserved emits `proxy.request.started`; the single
settlement path emits exactly one `proxy.request.completed`. Payloads carry
ids, enums, model/provider/project names and counters only. AgentBar silently
drops unknown event types, so it must add `proxy.*` to its known list to display
them; until then the stream is additive and harmless.

### POST /api/proxy/stop (and /api/proxy/pause)

Body (JSON; empty body = defaults) — if a body is present,
`content-type: application/json` is required (`415` otherwise):

```json
{ "scope": "all", "mode": "pause" }
{ "scope": { "project": "agentbar" }, "mode": "abort" }
```

`scope` is `"all"` (default) or `{ "project": "<name>" }` (invalid →
`400 {"error":"invalid scope"}`). `mode` is `"pause"` (default) or `"abort"`
(invalid → `400 {"error":"invalid mode"}`). `pause` refuses new forwards with
`429 ebbgate_proxy_paused` and lets in-flight requests finish; `abort` does the
same and also aborts in-flight upstream requests in that scope through the
`AbortRegistry` (each settles exactly once with outcome `client_abort`).
`/api/proxy/pause` never aborts (`mode: "abort"` → `400`). The state is written
with `setProxyState()`, so it survives restarts. Response `200`:

```json
{
  "ok": true,
  "scope": "all",
  "mode": "abort",
  "state": "paused",
  "abortedInFlight": 2,
  "changed": true,
  "updatedAt": "2026-12-20T10:00:00.000Z",
  "proxy": { "enabled": true, "paused": true, "pausedScopes": ["all"] }
}
```

`changed` is false when the scope was already paused and nothing was aborted. A
`proxy.state.changed` event is emitted once per successful call that changes
state or aborts something.

### POST /api/proxy/resume

Body `{ "scope": "all" }` or `{ "scope": { "project": "agentbar" } }` (default
`"all"`; same validation/errors as stop). Calls `clearProxyState()`. Resuming a
project does **not** clear a global pause, and `proxy.paused` stays true while
`scope: all` is paused. Does not restart aborted requests. Response `200`:
`{ "ok": true, "scope": "project:agentbar", "state": "running", "changed": true, "updatedAt": "...", "proxy": { "enabled": true, "paused": false, "pausedScopes": [] } }`.

## CLI

The `ebbgate proxy` and `ebbgate budget` commands drive the control plane from a
terminal, so an operator never has to write `curl`. They talk to the **dispatcher**
listener (`server.port`, default `8790`), never the proxy port.

```
ebbgate proxy [status] [--project NAME] [--json]
ebbgate proxy spend  [--project NAME] [--since ISO] [--limit N] [--json]
ebbgate proxy events [--project NAME] [--json]
ebbgate proxy pause  [--project NAME] [--json]
ebbgate proxy stop   [--project NAME] [--abort] [--json]
ebbgate proxy resume [--project NAME] [--json]
ebbgate budget [--json]
```

| Command                  | Route                                     | What it does                                                                                                                                                                                                                                                                                                                                         |
| ------------------------ | ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `proxy` / `proxy status` | `GET /api/proxy/spend`                    | Proxy enabled/port, paused state and scopes, in-flight count, today's and this month's requests/cost, and daily/monthly pace.                                                                                                                                                                                                                        |
| `proxy spend`            | `GET /api/proxy/spend`                    | Spend summary with breakdowns by project, provider, model and local-vs-hosted, plus the recent requests list. `--since` and `--limit` (integer 1..500) pass through to the route.                                                                                                                                                                    |
| `proxy events`           | `GET /api/proxy/events` (SSE)             | Streams live `proxy.*` and budget events until Ctrl-C / SIGTERM. Human mode prints one line per event (time, type, short id/counter summary); `--json` prints one event per line (NDJSON), exactly as received. Comment lines (`:`) are ignored and frames split across chunks are reassembled. Exits 0 on a clean interrupt; it does not reconnect. |
| `proxy pause`            | `POST /api/proxy/pause`                   | Refuses new requests for all projects, or one project with `--project NAME`.                                                                                                                                                                                                                                                                         |
| `proxy stop`             | `POST /api/proxy/stop`                    | `mode: "pause"` by default; `--abort` sends `mode: "abort"` and also aborts in-flight requests, printing how many were aborted.                                                                                                                                                                                                                      |
| `proxy resume`           | `POST /api/proxy/resume`                  | Clears the pause for the scope. If a global pause still applies it says so.                                                                                                                                                                                                                                                                          |
| `budget`                 | `GET /budgets` (+ `GET /api/proxy/spend`) | Daily/monthly spent vs cap and ratio, `warnAt`, `applyToLocal`, and per-provider / per-agent lines. Also shows proxy pace when the control route exists.                                                                                                                                                                                             |

`--project NAME` maps to `?project=NAME` on reads and `scope: { "project": NAME }`
in POST bodies; without it the scope is `all`. Project names must match
`/^[a-z0-9][a-z0-9_-]{0,63}$/`. POST bodies are JSON with
`content-type: application/json`.

Human output is short labelled lines; money is printed as USD (`$0.0123`) and a
missing cap shows as `no cap`. `--json` prints the server's JSON response
unchanged (pretty-printed with 2-space indent), except `proxy events`, which is
NDJSON.

The dispatcher token is resolved like `ebbgate status`: `--secret-file PATH`
wins, then `EG_PAPERCLIP_SECRET` from the process environment, then `--env PATH`
/ `EBBGATE_ENV_FILE` / `./.env` (the environment wins over the file). The token
is never taken from the command line and never printed. `pause` / `stop` /
`resume` need a token with the `control` scope; the read routes accept `read`.

Exit codes: `0` success, `2` usage error, missing token, HTTP 401/403/404, an
unexpected non-2xx, or an unreachable dispatcher. `--help` prints usage and
exits 0.

`ebbgate status --json` also gains a compact `proxy` object (enabled, paused,
pausedScopes, inFlight, today's cost, pace status) when the dispatcher exposes
`GET /api/proxy/spend`; older dispatchers leave the status output unchanged.

## Testing

`pnpm test` covers the proxy (JSON/SSE, tier filtering, budget gate with in-flight
reservations, pause persistence, pricing, key resolution, migration, listener
binding) and the control plane (`/api/proxy/spend`, `/events`, `/stop`, `/pause`,
`/resume`: auth/scopes, persistence, abort semantics, pace math, SSE filtering).
`packages/dispatcher/test/privacy-guarantee/proxy-private.test.ts` asserts,
against a recording fetch, that private requests never reach a hosted provider;
`packages/dispatcher/test/privacy-guarantee/proxy-control.test.ts` asserts that
prompts, provider keys and tokens never appear in control responses.
`packages/cli/test/proxy-cli.test.ts` drives the `ebbgate proxy` / `ebbgate budget`
commands against the real dispatcher app (including a loopback SSE listener) and
asserts no token or provider key ever appears in output.
`node scripts/privacy-mutants.mjs` includes six proxy mutants (29 total), all of
which must be killed.
