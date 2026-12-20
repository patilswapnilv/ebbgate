# Localhost OpenAI-compatible proxy

Ebbgate can run a small OpenAI-compatible proxy on **127.0.0.1**. Local agents
(AgentBar, editors, scripts) point at it instead of a provider directly, and
Ebbgate enforces the privacy tier, pause state and spend budgets on every call
while metering what it forwards. It is **off by default**.

> This page covers proxy PR 1: the proxy core, gates, metering and keys.
> PR 2 adds the AgentBar control plane (`/api/proxy/spend`, `/events`, `/stop`,
> `/resume`) and the `ebbgate proxy` / `ebbgate budget` CLI commands.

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

## Testing

`pnpm test` covers the proxy (JSON/SSE, tier filtering, budget gate with in-flight
reservations, pause persistence, pricing, key resolution, migration, listener
binding). `packages/dispatcher/test/privacy-guarantee/proxy-private.test.ts`
asserts, against a recording fetch, that private requests never reach a hosted
provider. `node scripts/privacy-mutants.mjs` includes four proxy mutants (27
total), all of which must be killed.
