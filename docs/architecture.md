# Architecture

Ebbgate sits between [Paperclip](https://paperclip.ing) and your agent runtimes. Paperclip owns orchestration (issues, heartbeats, adapters). Ebbgate owns **where** a heartbeat run executes: local Mac, cloud runtime, or a deferred queue until a local node returns.

> **Shipped today (`v0.1.x`):** decisions are **presence-only** (`available | busy | offline`). **Proposed (`v0.2.0`):** a second axis — task intensity versus node capability — plus an orchestrator-agnostic `POST /tasks` entry point. See [Two-axis routing](./two-axis-routing.md) and the runnable [`examples/orchestra/`](../examples/orchestra/) preview.

```
  Paperclip ──POST /run──► Dispatcher ──decide()──► local runner (:8787)
       ▲                        │                     └─► OpenClaw / local gateway
       │                        ├── cloud runner
       │                        └── defer → SQLite → wakeAgent on return
       │
  Presence agent (Mac) ──POST /presence──► Dispatcher
```

## What actually runs a task

Ebbgate decides **where** a task runs. It does not run agents and it does not call models. A local run goes through four hops, and Ebbgate owns only the first two:

```
Paperclip ──POST /run──► Ebbgate dispatcher ──► runner shim ──► agent runtime ──► models
(issue, wake)            (:8790, policy)        (`ebbgate runner`,  (OpenClaw gateway,   (Ollama, LM Studio,
                                                 :8787 on the node)  :18789/paperclip,    or LiteLLM aliases
                                                                     or any http runtime) such as private-fast)
```

| Hop           | What it is                                                                                                                                 | Who provides it                                                                 |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------- |
| Dispatcher    | Receives Paperclip's wake, applies the policy, forwards the unchanged body or defers it.                                                   | Ebbgate (`ebbgate serve`)                                                       |
| Runner shim   | One stable endpoint per node (`nodes.<id>.runner`, default `http://127.0.0.1:8787`). Forwards to the node's agent runtime.                 | Ebbgate (`ebbgate runner`)                                                      |
| Agent runtime | Does the work: reads the wake, calls models and tools, reports back to Paperclip. Set with `EBBGATE_GATEWAY_URL`.                          | You: OpenClaw, or another runtime that accepts Paperclip's `http` adapter body. |
| Models        | The LLMs the runtime calls. `ebbgate init` can install Ollama and pull a model, and writes `litellm.config.yaml` with local-first aliases. | Ollama / LM Studio / LiteLLM                                                    |

So a real setup needs an agent runtime on each node; without one the runner shim answers `502 {"error":"gateway unreachable"}` and Paperclip records the run as failed. The default gateway path (`/paperclip`) is still `TODO(verify-paperclip)`. Ebbgate talks to Ollama to set it up (`ebbgate init` can install it and pull a model), to report which models are installed and loaded (presence reports and `ebbgate doctor`), and for an optional **1-token smoke** round-trip during `init` / `doctor` (connectivity only; prompt and completion bodies are never logged or persisted). Opt out with `--skip-smoke` or `EBBGATE_SKIP_SMOKE=1`.

A cloud run skips the runner shim: the dispatcher forwards the body straight to `cloud.runner`, which is another agent runtime you host. Only `ebbgate demo` and the `ebbgate try` playground include stand-in runners, so you can see routing without any of this installed.

## Packages

| Package                    | Role                                                                                                                                                               |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `@ebbgate/core`            | Pure types, zod config, `decide()` / `deriveState()` / `resolveTier()`. No I/O.                                                                                    |
| `@ebbgate/dispatcher`      | Hono HTTP server, SQLite, Paperclip client, notifier.                                                                                                              |
| `@ebbgate/agent`           | Presence daemon (`agent run` / `serve --with-agent`), macOS collectors + launchd, Linux loginctl/upower + systemd install, `busy` CLI, local runner shim.          |
| `ebbgate` (`packages/cli`) | Published npm package and `ebbgate` bin: `try` playground, `demo`, `init` wizard, delegates node commands to the agent. Bundles the private `@ebbgate/*` packages. |

## Decision path

1. Paperclip’s `http` adapter POSTs a wake payload to `${publicUrl}/run` with a shared-secret bearer.
2. The dispatcher parses the body into a task context. **Tier comes from `ebbgate.yaml` agents**, never from the payload. Unknown agents are `private`.
3. `decide(task, nodes, config)` returns `local` | `cloud` | `defer`.
4. Local/cloud: forward the original body to the chosen runner and track the run in SQLite.
5. Defer: **persist first**, then optionally comment/label on the issue, then return `202` so Paperclip does not count a failure. Paperclip 2026.1207.0 still records that run as succeeded and may later POST `issue_disposition_repair` (or a delayed `scheduled_retry` of the same) for the issue; `/run` classifies those wakes, dedupes them onto the covering deferral while held, and dispatches them when a local path is open — see [response semantics](./getting-started.md#response-semantics-4-and-post-202-recovery-wakes) and [`durable-queue.md`](./durable-queue.md).

### Headers on a forward

The dispatcher sends a runner exactly these headers, and the local runner shim (`ebbgate runner`) passes exactly these on to the gateway, dropping all others:

| Header            | Value                                                                                                                           |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `content-type`    | `application/json`                                                                                                              |
| `authorization`   | Paperclip's bearer, for local runners only; never sent to the cloud runner                                                      |
| `idempotency-key` | `ebbgate-run-<root run id>`, the same on a re-dispatch after crash recovery, so a runner can recognise work it already received |

## Presence

Each node runs `@ebbgate/agent`, which POSTs a `PresenceReport` every 30s (`ebbgate agent run`, `ebbgate agent install` on macOS / `--systemd` on Linux / `--schtasks` on Windows, or `ebbgate serve --with-agent`). The dispatcher derives `available` | `busy` | `offline` (`mode=busy` or `onBattery` → busy; no report past `offlineAfterSeconds` → offline).

- **macOS:** idle via `ioreg`, battery via `pmset`, install via launchd.
- **Linux:** idle/lock via `loginctl`, battery/AC via `upower` (or `/sys/class/power_supply`), install via a systemd user unit. Headless / container hosts without logind or power data fall back to **mode-only** (`ebbgate status` says so); heartbeats still mark the node online and `ebbgate busy on|off|auto` drives available vs busy.
- **Windows:** idle via Win32 `GetLastInputInfo`, battery/AC via `Win32_Battery` CIM, install via a current-user Task Scheduler task at logon. Headless / non-interactive sessions fall back to **mode-only** the same way.

See [Linux / Windows presence](./getting-started.md#linux-presence).

Transitions:

- **→ available** — drain the deferred queue (oldest first, deduped per issue) via Paperclip `wakeAgent`.
- **→ offline** with in-flight local runs — mark interrupted, re-`decide`, forward or defer.

## Storage

SQLite file (default `./data/ebbgate.db`): `nodes`, `runs`, `deferred`, `decisions`, and the append-only `decision_audit` log (reason codes, no payloads; retention by age and row cap). Plain, forward-only SQL migrations at startup. WAL mode, `synchronous = FULL`, `busy_timeout = 5000`.

The deferred queue is durable: claims are leases reclaimed after a crash, every task has one idempotency key reused on every retry, failed wakes back off exponentially and are dead-lettered after `queue.maxAttempts`, each task has a TTL with a recorded terminal reason, and shutdown releases claims. Re-submitted runs are deduplicated at `/run`. See [`durable-queue.md`](./durable-queue.md).

## Explainability

`decide()` and `decideAdmission()` return a structured reason (`why`: stable code + short sentence, tier, presence, rule). The dispatcher audits every decision and serves `GET /status` (why each waiting task waits), `GET /decisions`, a live privacy-safe SSE stream at `GET /events` (`schemaVersion: "1"`, also exported from `@ebbgate/core`), plus AgentBar discovery at `GET /hardware` and `GET /providers` (redacted; never API keys). See [`explainability.md`](./explainability.md) and [`security.md`](./security.md).

## Demo mode

Set `EG_DEMO=1` on the dispatcher to print plain-text decision blocks to stdout (readable in screen recordings). Secrets are never included.
