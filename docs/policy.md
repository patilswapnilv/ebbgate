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

**Known limitation: label rules don't match real Paperclip wakes.** A `label` rule matches labels in the wake body (`context.labels`), but Paperclip (verified with 2026.1207.0) does not send an issue's labels in its `http` adapter wakes. So against a real Paperclip, `match: { label: … }` never matches, and those tasks fall through to the tier rules. Unknown agents are private, so this never sends private work to the cloud. Put work that must stay local on a `private` agent instead of relying on a label. Fetching labels from the issue API is planned for after 0.1.0.
