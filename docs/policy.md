# Policy

Policy lives in `ebbgate.yaml`. Rules are **first-match**. The last rule must be `default`.

> **Shipped (`v0.1.x`):** the matrix below is presence-only. **Proposed (`v0.2.0`):** the same actions are evaluated over the _capable, tier-accepting_ node set (intensity × hardware), with new reason codes for spillover and over-capacity. Design: [Two-axis routing](./two-axis-routing.md). Preview: [`examples/orchestra/`](../examples/orchestra/).

## Matrix (defaults from the example config)

| Task                | available          | busy      | offline |
| ------------------- | ------------------ | --------- | ------- |
| private             | local              | local-low | defer   |
| internal            | local              | cloud     | cloud   |
| public              | cloud              | cloud     | cloud   |
| label `local-files` | local              | local-low | defer   |
| unknown agent       | treated as private |           |         |

## Actions

| Action      | Meaning                                                            |
| ----------- | ------------------------------------------------------------------ |
| `local`     | Run on an `available` node (prefer `prefer: true`, then free RAM). |
| `local-low` | Same, but also accept `busy` nodes.                                |
| `cloud`     | Forward to `cloud.runner`.                                         |
| `defer`     | Persist until a local node is available; never lost.               |

If `local` / `local-low` finds no eligible node, the rule’s `offline` action is used.

## Privacy guards

1. **Load time** — `validatePrivacy()` rejects any rule that could match private work and choose `cloud`.
2. **Runtime** — `decide()` rewrites private→cloud to defer.

Unknown agents resolve to `private` (fail closed).

## Annotated example

See [`ebbgate.example.yaml`](../ebbgate.example.yaml). Match on `tier` and/or `label`. Set `notify: true` on a rule to fire the notifier when that rule defers.

**Label rules and real Paperclip wakes.** A `label` rule matches labels in the wake body (`context.labels`). Paperclip (verified with 2026.1207.0) does not send an issue's labels in its `http` adapter wakes. When the loaded config has at least one `match.label` rule, `/run` fetches the issue's labels from the Paperclip API (`GET /api/issues/{id}`) before deciding. If the wake already carries labels (for example `ebbgate task add --label …`), those are used and no fetch is made. CLI wakes (`wakeReason: ebbgate_cli`) never fetch — they only see labels from `--label`. Configs without label rules never call Paperclip for labels.

If that lookup is needed and fails for any reason (missing `PAPERCLIP_API_KEY`, network error, non-2xx, timeout, invalid JSON), Ebbgate **fails closed**: the task is treated as `private` (never sent to the cloud), with reason code `HELD_LABEL_LOOKUP_FAILED` when it is held. An available local node can still run it.
