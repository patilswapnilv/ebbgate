# Why is my task waiting? (explainability)

Every routing and admission decision Ebbgate makes carries a **reason**: a stable
machine code plus one short sentence, for example

```
HELD_PRIVATE_MAC_OFFLINE: held because it's private and your Mac is offline (rule #1)
```

Reasons are returned by `decide()` / `decideAdmission()` in `@ebbgate/core` (`decision.why`),
written to an append-only audit log, and shown by `ebbgate status`, `ebbgate why`,
`ebbgate decisions` and the SwiftBar plugin.

## Reason codes

Codes are stable: match on them in scripts and alerts. The sentence may be reworded.

| Code                          | Meaning                                                                  |
| ----------------------------- | ------------------------------------------------------------------------ |
| `RUN_LOCAL`                   | running on your Mac (node named in the detail)                           |
| `RUN_LOCAL_LOW_MAC_BUSY`      | running on your Mac at low priority because it's busy                    |
| `RUN_CLOUD_POLICY`            | sent to the cloud because the policy allows it                           |
| `RUN_CLOUD_MAC_OFFLINE`       | sent to the cloud because your Mac is offline                            |
| `RUN_CLOUD_MAC_BUSY`          | sent to the cloud because your Mac is busy                               |
| `HELD_PRIVATE_MAC_OFFLINE`    | held because it's private and your Mac is offline                        |
| `HELD_PRIVATE_MAC_BUSY`       | held because it's private and your Mac is busy                           |
| `HELD_PRIVATE_CLOUD_BLOCKED`  | held because private tasks never run in the cloud (runtime guard)        |
| `HELD_MAC_OFFLINE`            | held until your Mac is back, because the policy says to wait             |
| `HELD_MAC_BUSY`               | held until your Mac is free, because the policy says to wait             |
| `HELD_POLICY`                 | held because the policy says to wait                                     |
| `HELD_NO_RULE`                | held because no policy rule matched (safe fallback)                      |
| `HELD_LABEL_LOOKUP_FAILED`    | held because issue label lookup failed (fail closed)                     |
| `HELD_BUDGET_EXCEEDED`        | held because a spend budget hard cap was reached (paid/cloud runs)       |
| `CANCELLED_BY_CONTROL`        | cancelled by an operator stop request                                    |
| `HELD_UNKNOWN`                | (status only) deferred before the audit log existed; stored reason shown |
| `ADMIT_NODE` / `ADMIT_REMOTE` | admission granted on this node / remotely                                |
| `REFUSE_UNKNOWN_NODE`         | admission probe named a node that isn't configured                       |
| `REFUSE_PRIVATE_REMOTE`       | private (or unknown) tasks never run remotely                            |
| `REFUSE_ROUTED_ELSEWHERE`     | the policy sends this task somewhere else (named in the detail)          |

An admission refusal for a task that would be held keeps its `HELD_*` code, so
`ebbgate admit` and `ebbgate status` say the same thing.

Every reason also carries the task's `tier`, the overall `presence` state the policy
saw and the matched `rule` (index or `default`).

## Audit log

Table `decision_audit` (migration `006_decision_audit.sql`), separate from the queue.
One row per decision: kind (`route` / `admission`), task (run) id, agent id, issue id,
environment id (admission), decision, target (node id, `cloud`, `queue`, `remote`),
tier, reason code and text, rule, presence state, timestamp. Migration
`014_two_axis_audit.sql` adds nullable `intensity` and `model` columns, recorded when
two-axis routing contributed to the placement.

- **No payloads, prompts or secrets** are ever written to it.
- **Append-only:** a trigger rejects every `UPDATE`.
- **Retention:** rows older than `audit.retentionDays` (default 30) are deleted, and
  the table is capped at `audit.maxRows` (default 100 000, newest kept). Retention runs
  on the dispatcher's presence tick, at most once an hour.

```yaml
audit: # optional
  retentionDays: 30
  maxRows: 100000
```

## HTTP

Read endpoints accept a Bearer token with `read` scope, or the legacy
`paperclip.sharedSecret` (full access). See [`security.md`](./security.md).

- `GET /status` — `presence` (overall + per node), `queue` counts (`pending`, `waking`,
  `done`, `expired`, `held`), `waiting` (oldest first, up to 100, each with `code`,
  `text`, `intensity`/`model` when a two-axis capability hold applies, and when wakes
  are retrying: `attempts`, `nextAttemptAt`, `lastErrorClass`),
  `heldByReason`, `topReason`. The v0.1 fields (`nodes`, `queueDepth`,
  `inFlight`, `recentDecisions`) are kept; `inFlight` no longer includes payloads.
- `GET /decisions?taskId=&agentId=&kind=route|admission&limit=1..500` — audit entries,
  newest first, each with `intensity`/`model` when two-axis routing applied. With
  `taskId`, also `waiting` (the task's queue entry, or `null`) and
  `outcome` (`{ status, httpStatus }` for a finished run, or `null`).
  A run id matches its derived ids (`<run>:redecide`, `<run>:local`, `<run>:cloud`).
- `GET /events` — live Server-Sent Events stream of the same decision surface
  (plus task lifecycle, presence changes, daemon heartbeats, budget alerts,
  stop/cancel, and `hardware.updated` / `providers.updated`). Each `data:` line
  is a JSON `EbbgateEventV1` (`schemaVersion: "1"`). Reconnect with
  `Last-Event-ID` or `?cursor=<id>`. Extra control-plane event types:
  `task.cancelled`, `budget.warning`, `budget.exceeded`, `run.stop`.
- `GET /budgets` / `GET /spend` — spend ledger summary (USD counters; no bodies).
- `GET /audit` — append-only control-plane audit (stop/cancel requests and outcomes).
- `POST /tasks` — direct (non-Paperclip) task submission; same privacy gate and queue.
- `POST /runs/:id/stop` (or `POST /tasks/:id/cancel`) — SIGINT-first safe stop
  (`control` scope); never auto-SIGKILL in v1.
- `GET /hardware` / `GET /providers` — host compute profile (tiers `t1`–`t5`),
  local model fit/speed estimates, and the redacted provider registry (never
  API keys). `POST /discovery/refresh` re-probes local runtimes.

## CLI

The secret is resolved like `ebbgate serve`: `EG_PAPERCLIP_SECRET` from the process
environment or `./.env` (environment wins), or `--env` / `--secret-file` (never argv).
The dispatcher comes from `--dispatcher` or `EBBGATE_DISPATCHER_URL` (default
`http://127.0.0.1:8790`). Errors exit non-zero.

```bash
ebbgate status            # presence, queue counts, why each waiting task waits
ebbgate status --json
ebbgate status --swiftbar # SwiftBar / xbar menu document (always exit 0)
ebbgate probe [--json]    # hardware tier + local model fit/speed (AgentBar)
ebbgate why <taskId>      # exit 0 found, 1 no decisions recorded, 2 error
ebbgate why <taskId> --json
ebbgate decisions --agent agent_inbox --kind route --limit 20 [--json]
```

![ebbgate status and why highlighting HELD_PRIVATE_MAC_OFFLINE](./explainability.gif)

`ebbgate why` shows the routing decision, the run `outcome` when finished
(`completed`/`failed` + HTTP status), and for waking/retrying tasks the attempt
count, next attempt and last error class. Without a dispatcher secret, `ebbgate status`
shows the node-local view (mode, node, what the dispatcher sees if this node holds
the admin secret).

When Paperclip re-wakes a held issue as `issue_disposition_repair` (or a delayed
`scheduled_retry` of that repair), `/run` answers `202` with a `wake` object
(`class`, optional `attempt` / `coveringRunId`) and records an ack on the covering
run in the decisions log. `ebbgate why <coveringRunId>` (or the aliased repair run
id) still shows the original `HELD_*` reason — the task is waiting for the same
local node, not failing.

## SwiftBar (macOS menu bar)

The plugin (`plugins/swiftbar/ebbgate.30s.sh`) runs `ebbgate status --swiftbar`
every 30 seconds and never crashes SwiftBar if the dispatcher is down.

**Menu bar title:** presence icon + state (`● available` / `◐ busy` / `○ offline`),
with a held-count badge when the deferred queue is non-empty (`◐ busy · 2`). When
the dispatcher is unreachable or the admin secret is missing, the title is
`○ ebbgate stopped`.

**Dropdown:** presence and local mode, focused node, battery/AC and idle from the
last heartbeat, free RAM, dispatcher health, queue counts, top hold reason, and up
to five waiting tasks (task id + tier + reason — **no payloads**). Each waiting
row has a **Why?** action (`ebbgate why <taskId>`).

**One-click actions** (`refresh=true`): set available / busy / auto (`ebbgate busy …`),
playground `away` / `back`, plus Doctor, Status, Decisions, and a Docs link.

### Install

1. Install [SwiftBar](https://github.com/swiftbar/SwiftBar) and note its plugin folder
   (SwiftBar → Settings; `~/SwiftBar` is the usual default).
2. Install the CLI (`npm i -g ebbgate` or use a checkout).
3. Link the plugin:

```bash
ebbgate swiftbar install
# or a custom folder:
ebbgate swiftbar install --dir "$HOME/Library/Application Support/SwiftBar"
```

From a checkout without a global install, the same command resolves
`plugins/swiftbar/ebbgate.30s.sh`. Manual symlink still works:

```bash
ln -s "$(npm root -g)/ebbgate/plugins/swiftbar/ebbgate.30s.sh" ~/SwiftBar/
# or, from a clone:
ln -s "$PWD/plugins/swiftbar/ebbgate.30s.sh" ~/SwiftBar/
```

4. Put `EG_PAPERCLIP_SECRET` in SwiftBar's environment (or keep a mode-600 `.env`
   where `ebbgate status` can load it — same resolution as `ebbgate serve`). Without
   the secret the menu shows `○ ebbgate stopped` and points at Doctor / Serve.
5. Refresh SwiftBar. Uninstall with `ebbgate swiftbar uninstall`.

`ebbgate status --swiftbar` is the testable renderer: pipe it in a terminal to
preview the menu without SwiftBar.
