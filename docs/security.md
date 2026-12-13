# Security & privacy

## Invariants

1. A `private` task never goes to a cloud runtime.
2. An unknown agent tier is treated as `private`.
3. A deferred task is persisted to SQLite before Ebbgate responds to Paperclip.
4. Secrets (tokens, API keys) never appear in logs or API responses.

The precise guarantee, threat model and the test suite that verifies invariants 1 and 2: [privacy-guarantee.md](./privacy-guarantee.md).

## What the cloud sees

When policy chooses `cloud`, the dispatcher forwards the **original Paperclip wake payload** to `cloud.runner`. That is whatever Paperclip put in the http-adapter body (run id, agent id, issue context, etc.).

Private / deferred work is **not** forwarded. The cloud runner never receives those payloads from Ebbgate.

## Auth surfaces

| Endpoint                                   | Auth                                                             |
| ------------------------------------------ | ---------------------------------------------------------------- |
| `POST /run`                                | Bearer with `control` scope (or legacy `paperclip.sharedSecret`) |
| `POST /tasks` (direct / non-Paperclip)     | Bearer with `control` scope (or legacy `paperclip.sharedSecret`) |
| `POST /runs/:id/stop`, `/tasks/:id/cancel` | Bearer with `control` scope                                      |
| `POST /admit` (no run, `ebbgate admit`)    | Bearer with `control` scope (or legacy `paperclip.sharedSecret`) |
| `GET /status`                              | Bearer with `read` scope (or legacy `paperclip.sharedSecret`)    |
| `GET /tasks`, `GET /tasks/:id`             | Bearer with `read` scope (never returns private bodies)          |
| `GET /decisions` (decision audit)          | Bearer with `read` scope (or legacy `paperclip.sharedSecret`)    |
| `GET /audit` (stop / control audit)        | Bearer with `read` scope                                         |
| `GET /budgets`, `GET /spend`               | Bearer with `read` scope                                         |
| `GET /events` (live SSE)                   | Bearer with `read` scope (or legacy `paperclip.sharedSecret`)    |
| `GET /hardware`                            | Bearer with `read` scope (hardware profile + local model fits)   |
| `GET /providers`                           | Bearer with `read` scope (redacted provider registry)            |
| `POST /discovery/refresh`                  | Bearer with `read` scope (re-probe local runtimes; no secrets)   |
| `POST /presence`, `POST /nodes/:id/mode`   | Bearer = that node’s `token`                                     |
| `GET /healthz`                             | none                                                             |

### Scoped API tokens

Optional `api.tokens` entries grant `read` and/or `control`. `control` implies
`read`. Comparisons use constant-time equality. Unknown / missing bearer →
`401`; known token without the required scope → `403`.

```yaml
api:
  tokens:
    - token: "${EG_READ_TOKEN}"
      scopes: [read] # /status, /decisions, /events, /tasks, /budgets, /spend, /audit
    - token: "${EG_CONTROL_TOKEN}"
      scopes: [control] # also /run, /tasks, /admit, stop/cancel
```

`paperclip.sharedSecret` remains the Paperclip wake credential and still grants
full `read` + `control` when no scoped token matches (backwards compatible).

### Hardware + providers (AgentBar)

`GET /hardware` and `GET /providers` expose the host compute profile (five tiers
`t1`–`t5` by model budget up to the 96–128 GB class), discovered local models
with fit / predicted tok/s, and the configured provider registry. Hosted provider
`apiKey` values are never returned (`hasApiKey: true|false` only); `baseUrl`
values are stripped of userinfo and credential-like query params.

When a provider registry is configured, the dispatcher checks that an eligible
`location: local` provider exists before placing a `private` task locally. If
none is configured, it defers (fail closed) rather than sending work to a hosted
API. An empty registry preserves legacy behaviour. Reachability of a configured
local provider is **not** probed at decision time — an unavailable Ollama still
counts as configured. The dispatcher does not select the runner's LLM provider;
operators must configure the runtime so private tasks use only local backends.

`ebbgate probe [--json|--yaml] [--include-slow]` prints a diagnostic profile on
the CLI (not a paste-ready `ebbgate.yaml` fragment). Models predicted under 10
tok/s are hidden unless `--include-slow` / `discovery.includeSlowModels` /
`?includeSlow=1`.

### Live event stream (`GET /events`)

Server-Sent Events of privacy-safe v1 operational events (`schemaVersion: "1"`),
exported from `@ebbgate/core` as `ebbgateEventSchema` / `parseEbbgateEvent`.
Payloads carry ids, tiers, routing decisions, presence, hardware/provider
summaries and timestamps only — never wake bodies, prompts or secrets (including
provider API keys). Reconnect with `Last-Event-ID` or `?cursor=<id>`; the daemon
also sends SSE comment keepalives. New event types: `hardware.updated`,
`providers.updated`.

Paperclip outbound webhooks today use a shared-secret bearer (no HMAC body signature). See `TODO(verify-paperclip)` markers in the dispatcher.

Store that shared secret in Paperclip as a company secret and reference it from
the http adapter with a `secret_ref` binding for `headers.Authorization` — not
as a plaintext header. Paperclip echoes `adapterConfig.headers` on agent GET, so
a plaintext Bearer token is visible to anyone who can read the agent. Shape and
fixtures: [`getting-started.md`](./getting-started.md#configure-the-adapter),
[`fixtures/paperclip/http-adapter-config-secret-ref.json`](../fixtures/paperclip/http-adapter-config-secret-ref.json).

### What a Paperclip wake body contains

Verified with Paperclip 2026.1207.0 (redacted example: [`fixtures/paperclip/http-adapter-run.json`](../fixtures/paperclip/http-adapter-run.json)). Besides ids and the wake reason, a wake carries the issue's text (title, description, task markdown) and a **run-scoped agent JWT** (`paperclipRuntimeTools.bearerToken`, valid for one hour) that the agent uses to call Paperclip back. Ebbgate treats the whole body as sensitive:

- It is never logged and never written to the decision audit log.
- It is forwarded unchanged to the runner Ebbgate picks: the local runner, or the cloud runner for non-private tasks. A cloud runner therefore receives that run's JWT. That is what the runner needs to do the work, and it is why private tasks never go there.
- Bodies are stored in the SQLite database (`runs.payload_json` for dispatched runs, `deferred.payload_json` for deferred ones) and are not removed when the task finishes. Protect the database file (`./data/ebbgate.db` by default) like `.env`. The stored JWTs expire an hour after each wake. When a node returns, Ebbgate asks Paperclip to wake the agent again, which starts a new run with a fresh token, so a deferred task never depends on its stored token.

## Decision audit log

Every routing and admission decision is appended to `decision_audit` with ids, the
reason code, rule, tier and presence state only. Task payloads, prompts and secrets are
never written to it, and `/status` no longer returns run payloads. Rows can't be
updated (SQLite trigger); retention deletes old rows. See [`explainability.md`](./explainability.md).

## Logging

Pino redacts authorization headers, tokens, API keys, and bot tokens. With `EG_DEMO=1`, decision lines are plain text and still omit secrets.

## Local files

Mode and node id live under `~/.ebbgate/` with restrictive file modes. `.env` is gitignored; examples use placeholders only.

## npm publish (CI)

The **Release** workflow (`.github/workflows/release.yml`) publishes `ebbgate` with npm Trusted Publishing (OIDC). It requests `id-token: write`, uses pnpm without a long-lived `NPM_TOKEN`, and attaches provenance (`publishConfig.provenance` / `NPM_CONFIG_PROVENANCE`). Dry-run / pack-only paths do not publish.

**Owner-only setup (not done in-repo):**

1. On npmjs.com for package `ebbgate`, add a GitHub Actions trusted publisher for repository `patilswapnilv/ebbgate` and workflow filename `release.yml`.
2. After a successful OIDC publish, delete the `NPM_TOKEN` GitHub Actions secret if it still exists.
