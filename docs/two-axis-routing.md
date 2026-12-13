# Ebbgate two-axis routing: technical spec

- Status: **partially implemented** — design for **`v0.2.0`**. **PR A** (core intensity/capability) shipped; AgentBar hardware discovery (#122) and control plane / `POST /tasks` (#123) also landed in the `v0.2.0` prep. **PRs B–E** (dispatcher wiring, drain placeability, CLI `ebbgate run`, …) remain open. Shipped npm today remains **`ebbgate@0.1.2`** (`latest`); **`v0.1.3`** and **`v0.2.0`** are prepared on `develop`.
- Grounded against: `patilswapnilv/ebbgate` `develop` after PR #108 (`v0.1.2` release), PR #109 (this spec + orchestra example), the `v0.1.3` prep (#113–#121), and `v0.2.0` prep (#122, #123, #126, #127); `node:sqlite` from PR #107; post-publish smoke closed in #50.
- Author: OSS agent, for Swapnil's review. Substack Studio will quote the example for Issue #1.
- Grounding: every path, type, key and route below was read from `develop`. Anything **new** is marked **NEW**; anything not yet verified is marked **TODO(verify)**.
- Companion artifact: [`examples/orchestra/`](../examples/orchestra/) (runnable, zero dependencies). It implements the engine described in section 3 as a standalone mirror, so its output is the proof artifact.

---

## 0. Summary

Ebbgate today routes on **one axis**: whether any local node is `available | busy | offline` (`overallState()` in `packages/core/src/policy.ts`). It does not know whether the node that is up is _able_ to run the task.

This spec adds a **second, orthogonal axis**: _task intensity_ (`light | medium | heavy`) versus _node capability_ (a static, config-declared hardware profile). The privacy gate is unchanged in principle and gets stronger in tests: the capability filter can only **narrow** the set of local nodes; it can never add a cloud path for a private task.

Three approved scope items:

1. Two-axis routing + capability profiles + hardware probe in `ebbgate init` + task/agent declarations + fail-closed gate + new fuzz/mutant tests.
2. Orchestrator-agnostic entry point (`POST /tasks` and `ebbgate run`) next to the untouched Paperclip `/run`.
3. A carved-out runnable multi-model "orchestra" example, plus a phased PR plan into `develop`.

---

## 1. Grounding: what `develop` does today

| Concern                | Where (on `develop`)                                                                                                                                                                                                                                                                                                                                                                                        | Fact I verified                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Tier                   | `packages/core/src/types.ts`                                                                                                                                                                                                                                                                                                                                                                                | `Tier = "private"                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | "internal"                                                                                                                                                                                       | "public"`; `TaskContext.tier` is "resolved from config by agent id. Never trusted from the incoming payload." |
| Tier resolution        | `packages/core/src/policy.ts` `resolveTier()`                                                                                                                                                                                                                                                                                                                                                               | Own keys only (`Object.hasOwn`); unknown agent or non-tier value ⇒ `private`.                                                                                                                                                                                                                                                                                                                                                                                                             |
| Cloud eligibility      | `policy.ts` `mayRunInCloud(tier)`                                                                                                                                                                                                                                                                                                                                                                           | True only for `internal`/`public`. Used by the guard and by `run.ts`.                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Presence state         | `policy.ts` `deriveState()`, `overallState()`                                                                                                                                                                                                                                                                                                                                                               | A node is `busy` if mode=busy or on battery (mode=auto); stale heartbeat ⇒ `offline`. Overall state = best state across **all configured nodes**.                                                                                                                                                                                                                                                                                                                                         |
| Decision               | `policy.ts` `decide(task, nodes, {nodes, policies})`                                                                                                                                                                                                                                                                                                                                                        | Pure. First-match rule; action = `rule[overallState]` (`local                                                                                                                                                                                                                                                                                                                                                                                                                             | local-low                                                                                                                                                                                        | cloud                                                                                                         | defer`); if no node can take a `local*`action, falls to the rule's`offline`action; every result passes`guard()`which converts a non-cloud-eligible`cloud`into`defer`with`HELD_PRIVATE_CLOUD_BLOCKED`. Node pick: `prefer`, then most `freeRamGb`, then id. |
| Reasons                | `packages/core/src/reasons.ts`                                                                                                                                                                                                                                                                                                                                                                              | Stable codes (`RUN_LOCAL`, `RUN_CLOUD_MAC_OFFLINE`, `HELD_PRIVATE_MAC_OFFLINE`, …) + `DecisionReason {code,text,tier,presence,rule}`. Text must never contain payloads.                                                                                                                                                                                                                                                                                                                   |
| Config                 | `packages/core/src/config.ts`                                                                                                                                                                                                                                                                                                                                                                               | zod, `.strict()` everywhere. `nodes.<id> = {runner, token, prefer}`; `agents.<id> = {tier, deferTtlHours?}`; `cloud = {runner}` optional; **`paperclip` is required** (`apiUrl`, `sharedSecret`; `apiKey` optional); `local = {ollamaUrl?, model?}` is informational only. `validatePrivacy()` rejects any rule that can see private and says `cloud`; `validateRunnerSeparation()`; `validateStructure()` (final `default` rule; no cloud action without `cloud.runner`).                |
| Presence input         | `packages/core/src/presence.ts`, `agent/src/report.ts`, `agent/src/collectors/{ram,ollama,battery,idle}.ts`                                                                                                                                                                                                                                                                                                 | `PresenceReport` is `.strict()`: `freeRamGb, onBattery, userIdleSeconds, modelsLoaded, modelsInstalled, agentVersion, sentAt, node, mode`. **It has no total RAM, VRAM or capability field.** `modelsInstalled` (Ollama `/api/tags`) is already reported.                                                                                                                                                                                                                                 |
| Dispatcher routes      | `packages/dispatcher/src/app.ts`                                                                                                                                                                                                                                                                                                                                                                            | `/healthz /status /decisions /presence /nodes/:id/{mode,away,back} /run /admit`.                                                                                                                                                                                                                                                                                                                                                                                                          |
| `/run`                 | `packages/dispatcher/src/routes/run.ts`                                                                                                                                                                                                                                                                                                                                                                     | Bearer `paperclip.sharedSecret` ⇒ `paperclip.parseRun()` ⇒ `resolveTier` ⇒ idempotency check (`getDeferredByRunId`, `getRun`) ⇒ `decide()` ⇒ `recordDecision()` ⇒ **defer**: `persistDeferred()` first (202 `{status:"accepted",action:"defer",reason}`), **cloud**: re-checks `mayRunInCloud` then `forwardToRunner(config.cloud.runner, …, forwardAuthorization:false)`, **local**: `forwardToRunner(config.nodes[node].runner, …)`. `HEAD/GET /run` answers 405 for Paperclip's probe. |
| Deferred queue         | `services/queue.ts`, migrations `005_durable_queue.sql`, `010_deferred_aliases_resume.sql`                                                                                                                                                                                                                                                                                                                  | `DeferredRow.resume_via = "wake"                                                                                                                                                                                                                                                                                                                                                                                                                                                          | "replay"`. CLI-origin tasks (`wakeReason: "ebbgate_cli"`) use **replay**: `presence.ts replayDeferredTask()`re-runs`decide()` on the stored payload and forwards it, with no Paperclip involved. |
| Drain behaviour        | `queue.ts drainDeferred()`, `presence.ts replayDeferredTask()`                                                                                                                                                                                                                                                                                                                                              | If the re-decision is still `defer`, `replayDeferredTask` **throws** `replay still deferred`, which the drain records as a failed attempt (exponential backoff; dead-letter after `queue.maxAttempts`, default 10). **This matters for two-axis, see 3.7.**                                                                                                                                                                                                                               |
| CLI                    | `packages/cli/src/cli.ts`                                                                                                                                                                                                                                                                                                                                                                                   | `init, doctor, serve, admit, connect, task, status, why, decisions, demo, try, away, back`, delegating the rest to `@ebbgate/agent`. `ebbgate task add "<text>" [--agent ID] [--label L]… [--dispatcher URL] [--env PATH] [--timeout S]` posts a Paperclip-shaped body to `/run` with `context.wakeReason = "ebbgate_cli"`; default agent `ebbgate-cli` (unlisted ⇒ private); secret from `EG_PAPERCLIP_SECRET`.                                                                          |
| Init                   | `packages/cli/src/init.ts` `runInit()`, `detect.ts detectEnvironment()`, `ollama-setup.ts`, `generate/ebbgate-yaml.ts renderEbbgateYaml()`                                                                                                                                                                                                                                                                  | Detects Ollama (`:11434`), LiteLLM (`:4000`), Paperclip (`:3100`); writes `ebbgate.yaml` + `.env`; **single** `local.model` (default from `DEFAULT_OLLAMA_MODEL`). No hardware probing exists.                                                                                                                                                                                                                                                                                            |
| Privacy tests          | `packages/core/test/privacy-guarantee/policy-fuzz.test.ts` (fast-check, 5000 runs; validated and unvalidated configs; garbage tiers; prototype-name nodes; admission), `privacy.property.test.ts` (seeded mulberry32), `config.test.ts`, `presence.test.ts`; `packages/dispatcher/test/privacy-guarantee/{admission,concurrency,fuzz,ingress,no-paperclip-key,presence,restart,try}.test.ts` + `harness.ts` |                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Mutation script        | `scripts/privacy-mutants.mjs`                                                                                                                                                                                                                                                                                                                                                                               | 12 mutants today; each edits a source anchor, runs `pnpm exec vitest run privacy`, and requires failure. **A new test is only mutant-visible if its path or name contains "privacy".**                                                                                                                                                                                                                                                                                                    |
| Policy matrix test     | `packages/core/test/policy.matrix.test.ts`                                                                                                                                                                                                                                                                                                                                                                  | Table-driven per BUILD_SPEC §10.                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Invariants             | `BUILD_SPEC.md §1`                                                                                                                                                                                                                                                                                                                                                                                          | (1) private never to cloud, (2) unknown tier ⇒ private, (3) deferred task persisted before responding, (4) secrets never logged.                                                                                                                                                                                                                                                                                                                                                          |
| Non-goals to reconcile | `BUILD_SPEC.md §1, §12`                                                                                                                                                                                                                                                                                                                                                                                     | "model routing (that is LiteLLM's job)" and "orchestrators other than Paperclip" are **v0.1 non-goals**. This spec revises both deliberately; see open decisions D4 and D6.                                                                                                                                                                                                                                                                                                               |

---

## 2. Vocabulary

| Axis                     | Values     | Source of truth | Dynamic?                                                |
| ------------------------ | ---------- | --------------- | ------------------------------------------------------- |
| **Privacy tier**         | `private   | internal        | public`                                                 | `agents.<id>.tier` (existing) | no                |
| **Presence**             | `available | busy            | offline`                                                | heartbeats (existing)         | yes               |
| **Intensity** (**NEW**)  | `light     | medium          | heavy`                                                  | `agents.<id>.intensity`       | no                |
| **Capability** (**NEW**) | `light     | medium          | heavy` (max intensity a node can run) + models/runtimes | `nodes.<id>.capability`       | no in v1 (see D5) |

Rule of thumb: _presence_ says whether a node is **up**; _capability_ says whether it is **able**. Capability is static and decides which nodes are even candidates; presence is dynamic and decides what to do with the candidates. Both come from config, never from the request payload.

---

## 3. Two-axis routing

### 3.1 Config schema (**NEW** keys, all optional ⇒ existing configs parse and behave identically)

```yaml
routing: # NEW, optional. Omitted == today's behaviour.
  mode: two-axis # "presence-only" (default) | "two-axis"

nodes:
  laptop:
    runner: http://laptop:8787
    token: "${EG_NODE_LAPTOP_TOKEN}"
    prefer: true
    capability: # NEW, optional. Absent == unbounded (legacy single-node behaviour)
      ramGb: 32 #   informational, from probe
      vramGb: 0 #   dedicated VRAM; 0 for unified/CPU
      memory: unified #   unified | discrete | system
      gpu: "Apple M3 Pro" #   informational
      modelBudgetGb: 21 #   memory usable for weights+KV; derived by the probe, editable
      maxIntensity: medium #   REQUIRED inside capability: light | medium | heavy
      runtimes: [ollama] #   ollama | lmstudio | llamacpp | openai-compat
      models: ["qwen2.5:7b", "qwen2.5:14b"]
  mac-studio:
    runner: http://mac-studio:8787
    token: "${EG_NODE_MAC_STUDIO_TOKEN}"
    tiers: [private] # NEW, optional: tiers this node accepts (omitted == all). Reserves a node.
    capability:
      {
        ramGb: 128,
        memory: unified,
        modelBudgetGb: 96,
        maxIntensity: heavy,
        runtimes: [ollama],
        models: ["qwen2.5:72b", "qwen2.5:14b", "qwen2.5:7b"],
      }

cloud:
  runner: https://your-cloud-runner.example/paperclip
  models: { light: gpt-4o-mini, medium: gpt-4o, heavy: claude-sonnet } # NEW: hints per intensity

agents:
  triage-agent:
    {
      tier: public,
      intensity: light,
      role: triage,
      models: { local: "qwen2.5:7b", cloud: gpt-4o-mini },
    }
  deep-research-agent:
    {
      tier: public,
      intensity: heavy,
      role: research,
      models: { local: "qwen2.5:72b", cloud: claude-sonnet },
    }
  payroll-agent: {
      tier: private,
      intensity: heavy,
      role: finance,
      models: { local: "qwen2.5:72b" },
    } # no cloud model allowed
  inbox-drafter:
    { tier: private, intensity: medium, role: drafting, models: { local: "qwen2.5:14b" } }

policies: unchanged shape (first-match; available / busy / offline; notify)
```

zod changes (all in `packages/core/src/config.ts`, new helper module `packages/core/src/capability.ts`):

- `intensitySchema = z.enum(["light","medium","heavy"])`; `export type Intensity` in `types.ts` next to `Tier`, plus `INTENSITIES`.
- `nodes.<id>` gains `capability: z.object({ramGb?, vramGb?, memory?, gpu?, modelBudgetGb?, maxIntensity, runtimes: default [], models: default []}).strict().optional()` and `tiers: z.array(tierSchema).min(1).optional()`. Model names reuse the existing `local.model` regex (`^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$`), capped at `PRESENCE_LIMITS.maxModels`.
- `agents.<id>` gains `intensity?`, `role?: string (≤64)`, `models?: {local?: modelName, cloud?: modelName}`.
- `cloud` gains `models?: {light?, medium?, heavy?}`.
- `routing: z.object({mode: z.enum(["presence-only","two-axis"]).default("presence-only")}).strict().optional()`.
- New validation (**fail at load**, in the same style as `validatePrivacy`):
  1. **`validateAgentModels`**: an agent with `tier: private` may not set `models.cloud`.
  2. **`validateCapability`**: at least one node accepts `private` (`tiers` omitted or includes it), else every private task is held forever; `models.local` pinned by an agent must appear in at least one tier-accepting node's `capability.models` or be flagged as a **warning** by `ebbgate doctor` (not a load error: the model may be pulled later).
  3. `validatePrivacy()` and `validateRunnerSeparation()` are **unchanged**; capability does not enter them. This is deliberate: privacy validation must not depend on the new feature.
- **Backwards compatibility:** a config with no `capability`, `tiers`, `intensity`, `routing` or `cloud.models` must produce byte-identical decisions. Enforced by a differential test (3.8, P6). Absent `capability` means _unbounded_ (the node is assumed able; this is the legacy single-node assumption and can only affect availability, never privacy). Absent agent intensity means `medium` (D3).

### 3.2 Types (**NEW** / changed), grounded in `packages/core/src/types.ts`

```ts
export type Intensity = "light" | "medium" | "heavy";
export const INTENSITIES: readonly Intensity[] = ["light", "medium", "heavy"] as const;

interface TaskContext {
  // existing fields unchanged
  /* … */ tier: Tier;
  labels: string[];
  intensity?: Intensity; // NEW: resolved from config (resolveIntensity), default "medium"
  role?: string; // NEW: informational
  models?: { local?: string; cloud?: string }; // NEW: resolved from config
}

type Decision =
  // existing variants; additive fields
  | {
      action: "local";
      node: NodeId;
      priority: "normal" | "low";
      model?: string;
      reason: string;
      rule: RuleRef;
      why: DecisionReason;
    }
  | { action: "cloud"; model?: string; reason: string; rule: RuleRef; why: DecisionReason }
  | { action: "defer"; reason: string; notify: boolean; rule: RuleRef; why: DecisionReason };
```

`resolveIntensity(agentId, config)` sits next to `resolveTier` in `policy.ts` with the same own-keys-only rule. A request may carry an `intensity` hint, honoured **only to raise** (like `issuePrivate` in `admissionTier()`: can only make the task stricter). A hint can never lower intensity and can never touch tier.

### 3.3 Algorithm (inside `decide()`; signature unchanged)

```text
decide(task, nodes, config):
  rule      = first policy matching task (unchanged)
  known     = nodes the config knows (unchanged, Object.hasOwn)
  tierOk    = known ∩ { n | config.nodes[n].tiers ∋ task.tier (or tiers omitted) }          // NEW
  capable   = tierOk ∩ { n | maxIntensity(n) ≥ task.intensity                                // NEW
                           ∧ (task.models.local ∉ ∅ ⇒ task.models.local ∈ capability.models(n)) }
              // routing.mode = presence-only, or node without capability: capable == tierOk (legacy)

  if capable = ∅:                                   // no node can EVER take it, presence irrelevant
      action = rule.offline                         // validated non-cloud for anything that can see private
      return guard( cloud → RUN_CLOUD_OVER_CAPACITY | defer → HELD_PRIVATE_NO_CAPABLE_NODE )

  state  = overallState(capable)                    // axis 1, but ONLY over capable nodes
  action = rule[state]
  local / local-low:
      ok     = capable nodes in an acceptable state (available; or available|busy for local-low)
      chosen = pick(ok)                             // prefer → most freeRamGb → id (unchanged)
      spill  = tierOk nodes that are up but not capable (passed over for being too weak)      // NEW
      → RUN_LOCAL | RUN_LOCAL_LOW_MAC_BUSY | RUN_LOCAL_SPILLOVER (when spill ≠ ∅)
  cloud:  → RUN_CLOUD_MAC_BUSY | RUN_CLOUD_MAC_OFFLINE
  defer:  → HELD_PRIVATE_MAC_OFFLINE | HELD_PRIVATE_MAC_BUSY | HELD_POLICY
  every return value passes guard()                 // UNCHANGED, still the last step of EVERY branch
```

Why this shape: capability is a **filter on the candidate set**, evaluated before presence. Consequently (a) a private task can only ever end as `local` on a capable, tier-accepting node, or `defer`; (b) there is no new place where `cloud` is produced for a private task, because the only cloud branches are the rule's own actions (already validated) and the over-capacity branch (which takes the rule's validated `offline` action and still passes `guard()`); (c) legacy configs have `capable == tierOk == known` and hit exactly today's code path.

### 3.4 Routing matrix (default policy shipped by `init` when a capable node is probed)

Policy rules, per tier: **private** `available: local, busy: local-low, offline: defer`; **internal** and **public** `available: local, busy: cloud, offline: cloud`. (Today's shipped default makes _public_ cloud-first even when the node is up; the two-axis default makes it local-first. That is opt-in via the generated config, see D2.)

| Situation, evaluated over tier-accepting nodes                                       | `private`                                                                                    | `internal` / `public`                 |
| ------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------- | ------------------------------------- |
| A capable node is **available**                                                      | **local** on it (`RUN_LOCAL`; `RUN_LOCAL_SPILLOVER` if a nearer/preferred node was too weak) | **local** (`RUN_LOCAL`)               |
| Capable node(s) only **busy**                                                        | **local, low priority** (`RUN_LOCAL_LOW_MAC_BUSY`)                                           | **cloud** (`RUN_CLOUD_MAC_BUSY`)      |
| Capable node(s) all **offline** (asleep/away)                                        | **defer** (`HELD_PRIVATE_MAC_OFFLINE`)                                                       | **cloud** (`RUN_CLOUD_MAC_OFFLINE`)   |
| **No** tier-accepting node is capable (too intense, or required model not installed) | **defer** (`HELD_PRIVATE_NO_CAPABLE_NODE`; `doctor` flags the config)                        | **cloud** (`RUN_CLOUD_OVER_CAPACITY`) |
| Unknown agent / garbage tier                                                         | treated as **private** (existing)                                                            | n/a                                   |
| Any outcome that would be `cloud` for a non-cloud-eligible tier                      | rewritten to **defer** (`HELD_PRIVATE_CLOUD_BLOCKED`)                                        | n/a                                   |

The four orchestra agents under the example topologies (this is exactly what `examples/orchestra/orchestra.mjs` prints):

| Agent (intensity, tier)             | laptop awake (medium)                 | laptop asleep       | laptop awake + mac-studio up                        | laptop awake, mac-studio offline                |
| ----------------------------------- | ------------------------------------- | ------------------- | --------------------------------------------------- | ----------------------------------------------- |
| triage-agent (light, public)        | local `laptop / qwen2.5:7b`           | cloud `gpt-4o-mini` | local laptop                                        | local laptop                                    |
| deep-research-agent (heavy, public) | cloud `claude-sonnet` (over capacity) | cloud               | cloud `claude-sonnet` (studio reserved for private) | cloud                                           |
| inbox-drafter (medium, private)     | local laptop `qwen2.5:14b`            | defer               | local laptop                                        | local laptop                                    |
| payroll-agent (heavy, private)      | defer                                 | defer               | **local `mac-studio / qwen2.5:72b` (spillover)**    | **defer**, drains to mac-studio when it returns |

### 3.5 Reason codes (**NEW**, in `packages/core/src/reasons.ts` `REASON_CODES`; existing codes untouched)

| Code                           | Text                                                                                   |
| ------------------------------ | -------------------------------------------------------------------------------------- |
| `RUN_LOCAL_SPILLOVER`          | running on a stronger local node because the nearer one is below this task's intensity |
| `RUN_CLOUD_OVER_CAPACITY`      | sent to the cloud because no local node is powerful enough                             |
| `HELD_PRIVATE_NO_CAPABLE_NODE` | held because it's private and no local node is powerful enough                         |

`DecisionReason` gains optional `intensity` and `node`; texts stay payload-free (tier, intensity, node ids, model names only). `packages/core/test/reasons.test.ts` (exhaustiveness) and `packages/cli/src/explain.ts` (`why`, `status`, `decisions` formatting) must cover the new codes. `isHeldCode()` already keys on the `HELD_` prefix, so `HELD_PRIVATE_NO_CAPABLE_NODE` is classified correctly with no change.

### 3.6 Where it lands in the dispatcher

- `routes/run.ts` and `services/presence.ts replayDeferredTask()` and `recoverInterrupted` all call `decide()` with a `TaskContext`; each gets `intensity/role/models` from `resolveIntensity/resolveAgentMeta`. Recovery already rebuilds the task via `recoveryTask(synthetic, payload)`; it must resolve capability fields from **config**, never from the stored payload (same rule as tier; add to the existing "recovery keeps the agent's tier when the stored payload cannot be parsed" mutant family).
- `core/src/admission.ts decideAdmission()` is built on `decide()`, so Paperclip's per-environment admission inherits capability for free: a heavy private task is refused on the laptop environment and admitted on the studio environment. Add admission cases to `packages/core/test/admission.test.ts`.
- **Runner contract (placement, not model routing).** Ebbgate decides _where_; it forwards the original body unchanged plus headers `x-ebbgate-model`, `x-ebbgate-intensity`, `x-ebbgate-role`, `x-ebbgate-decision` (reason code) via `services/runner.ts forwardToRunner()`. The Paperclip body is never mutated. The runner shim (`ebbgate runner`) / LiteLLM / OpenClaw decide what to do with the model hint (D4).
- **Audit.** Migration `packages/dispatcher/src/db/migrations/011_two_axis_audit.sql` adds nullable `intensity`, `model` columns to the decisions table (see `006_decision_audit.sql`); `services/audit.ts` and `/decisions` return them; `ebbgate why` prints "needs heavy" lines. No payloads.

### 3.7 Drain must not burn attempts for capability-held tasks (**found during grounding**)

On `develop`, a CLI/generic-origin deferred task is retried via `replayDeferredTask()`, which **throws** when the fresh decision is still `defer`; `drainDeferred()` counts that as a failed attempt (`queue.maxAttempts` default 10, exponential backoff, then dead-letter). With one axis this was rare: a drain only starts when a node comes back. With two axes it is common: the _laptop_ returns (a drain starts) but the held task needs the _studio_. Ten such returns would dead-letter a private payroll task.

Fix (PR B): before claiming rows, `drainDeferred` takes an injected `isPlaceable(row): boolean` (a dry-run `decide()`, no side effects) and skips rows that would still defer, leaving them `pending` with **no attempt spent** and no lease taken; the `replayTask` throw remains only as a race backstop. The Paperclip `wake` path gets the same pre-check, which also avoids a wake → /run → re-defer loop (the existing alias/dedupe logic in `010_deferred_aliases_resume.sql` stays as is). The example's `drain()` already behaves this way ("a task that is still unplaceable stays queued and costs no retry attempt").

### 3.8 Hardware probe in `ebbgate init` (and standalone `ebbgate probe`)

New module `packages/cli/src/hardware-probe.ts` (**NEW**), dependency-injected like `detect.ts detectEnvironment()` (`exec`, `fetch`, `platform`, `readFile`, `timeoutMs` all injectable; never throws; unknown ⇒ field omitted). Output:

```ts
interface HardwareProfile {
  platform: NodeJS.Platform;
  arch: string;
  ramGb: number;
  vramGb: number;
  memory: "unified" | "discrete" | "system";
  gpu?: string;
  modelBudgetGb: number;
  maxIntensity: Intensity;
  runtimes: Array<{
    kind: "ollama" | "lmstudio";
    url: string;
    models: string[];
    loaded?: string[];
  }>;
  notes: string[]; // what was assumed or could not be detected
}
```

Detection (each step has a timeout and a fallback; commands via `execFile` with the same limits as `agent/src/collectors/limits.ts`):

| Platform                                              | RAM                                                                                                                                   | Accelerator / budget                                                                                                                                                                                                                                                                                                                          | Runtimes          |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------- |
| **macOS, Apple Silicon** (`process.arch === "arm64"`) | `sysctl -n hw.memsize`                                                                                                                | Unified memory: `memory: unified`, chip from `sysctl -n machdep.cpu.brand_string` (optionally `system_profiler SPDisplaysDataType -json` for the Metal GPU name). **Heuristic** budget ≈ 67% of RAM up to 36 GB, 75% above (the common default GPU working-set limit; overridable via `iogpu.wired_limit_mb`). TODO(verify) on current macOS. | Ollama, LM Studio |
| **macOS, Intel**                                      | same                                                                                                                                  | `memory: system`; budget = 50% of RAM; capped at `medium`                                                                                                                                                                                                                                                                                     | same              |
| **Linux + NVIDIA**                                    | `/proc/meminfo` `MemTotal`                                                                                                            | `nvidia-smi --query-gpu=name,memory.total --format=csv,noheader,nounits` (MiB); `vramGb` = sum over GPUs; budget = 90% of VRAM                                                                                                                                                                                                                | same              |
| **Linux + AMD**                                       | `/proc/meminfo`                                                                                                                       | `rocm-smi --showmeminfo vram --json` (bytes); same budget rule. TODO(verify) the exact JSON key names across ROCm versions; fall back to `rocm-smi --showmeminfo vram` text parsing, then to CPU-only                                                                                                                                         | same              |
| **Linux CPU-only**                                    | `/proc/meminfo`                                                                                                                       | `memory: system`; budget = 50% of RAM; **capped at `medium`** (CPU inference of very large models is not interactive)                                                                                                                                                                                                                         | same              |
| **Windows**                                           | out of scope (README: "not a v0.1 goal"); probe returns `notes: ["unsupported platform"]` and **no capability** (⇒ unbounded, legacy) |

Runtime/model discovery: Ollama via the existing `probeOllamaTags()` (`ollama-setup.ts`) / `agent/src/collectors/ollama.ts probeOllama()` (`GET :11434/api/tags` for installed, `/api/ps` for loaded); LM Studio via its OpenAI-compatible `GET http://127.0.0.1:1234/v1/models` (TODO(verify) default port and that `/v1/models` lists downloaded, not only loaded, models).

Intensity from budget (**heuristic, D11**): `modelBudgetGb < 12 ⇒ light` (≲ 8B at Q4), `12 ≤ b < 48 ⇒ medium` (≈ 14B to 32B), `b ≥ 48 ⇒ heavy` (≈ 70B+ at Q4 needs roughly 40-47 GB of weights plus KV cache). The probe also parses parameter counts from model tags (`:7b`, `:72b`) to flag installed models that exceed the node's tier. Probe failure **fails safe**: when it cannot measure, `init` writes `maxIntensity: light` and a comment (non-private work overflows more, private work defers more; nothing leaks), rather than leaving the node unbounded.

`ebbgate init` integration (**NEW** flags in `cli.ts` next to `--node --model --no-ollama`):

- `--probe` (default **on** when interactive or `--yes`) / `--no-probe`; `--max-intensity light|medium|heavy` override; `--print-profile` prints the profile as JSON and exits without writing.
- `renderEbbgateYaml()` (`generate/ebbgate-yaml.ts`) gains an optional `capability` and `models` input. It emits `nodes.<id>.capability`, `cloud.models` placeholders (only when a cloud runner is given), and a starter **role set** mapped to installed models: `light` ⇒ the smallest installed model that fits, `medium`/`heavy` ⇒ the largest installed model that fits the budget; missing tiers get a commented `ollama pull <model>` suggestion (init's existing consent flow in `ollama-setup.ts` still gates any download).
- `ebbgate probe [--json] [--yaml]` (**NEW**) prints the profile or a paste-ready `nodes.<id>.capability` block, for adding a **second machine** to a dispatcher config (run it on the studio, paste on the dispatcher host). Auto-registration via heartbeat is deferred (D5).
- `ebbgate doctor` (`cli/src/doctor.ts`) adds checks: pinned `models.local` installed on a capable node; at least one capable node per private agent's intensity; capability ≤ probed hardware (warn if config overstates).

### 3.9 Safety and verification

**Invariants** (the first four are BUILD_SPEC §1; `I5-I9` are new):

- I1 private never `cloud`; I2 unknown/garbage tier ⇒ private; I3 deferred is persisted before responding; I4 no secrets in logs.
- **I5** Capability can only narrow: for any config and topology, `local(n)` ⇒ `n` accepts the tier **and** is capable of the intensity/model **and** is in an acceptable presence state.
- **I6** Every branch of `decide()` (including the new over-capacity branch) returns through `guard()`; no branch returns `cloud` for a non-cloud-eligible tier even with an unvalidated config.
- **I7** A capability-held private task is never dead-lettered by presence changes that do not make it placeable (3.7), and runs on a capable node as soon as one is available.
- **I8** Intensity, role, models and tier are resolved from **config**, never from the payload (a payload hint can only raise intensity). Generic ingress never reads a tier.
- **I9** A private agent cannot name a cloud model (load-time error).

**New/updated tests** (paths follow the existing layout; the ones that must be mutant-visible live under `privacy-guarantee/` or contain "privacy"):

| File                                                                                       | What it proves                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/core/test/capability.test.ts` (**NEW**)                                          | Schema parse/reject; `fits()`; budget→intensity thresholds; model-pin filtering; defaults.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `packages/core/test/two-axis.matrix.test.ts` (**NEW**)                                     | Exhaustive table for 3 tiers × 3 intensities × capability profiles × 3 presence states × (tiers-reserved or not); asserts action, node and reason code per cell (the 3.4 table is generated from it).                                                                                                                                                                                                                                                                                                                                                                                             |
| `packages/core/test/privacy-guarantee/two-axis-fuzz.test.ts` (**NEW**, fast-check)         | P1 never-cloud (validated + unvalidated configs, garbage tiers/intensities, prototype-name nodes); P2 placement soundness (I5); P3 liveness (a capable available tier-accepting node ⇒ `local` when the rule says local); P4 monotonicity (adding a node or flipping a state never turns a private decision into `cloud`; adding a capable available node never turns `local` into `defer`); P5 non-private outcome is exactly `local\|cloud\|rule-defer` per 3.4; P7 reason code ⇔ action consistency; P8 determinism and node-array-order independence. `numRuns: 5000` like the existing fuzz. |
| `packages/core/test/privacy-guarantee/legacy-equivalence.test.ts` (**NEW**)                | **P6 differential test**: a frozen copy of today's `decide()` (`test/fixtures/decide-v1.ts`) versus the new `decide()` over random legacy configs (no capability/intensity); results must be deeply equal. Guarantees back-compat.                                                                                                                                                                                                                                                                                                                                                                |
| `packages/core/test/privacy-guarantee/capability-config.test.ts` (**NEW**)                 | I9, no-private-node error, `tiers` validation, capability never weakens `validatePrivacy` (rules that were rejected stay rejected with any capability).                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `packages/core/test/privacy.property.test.ts` (extend)                                     | Add capability/tiers/intensity to the seeded random generators.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `packages/core/test/admission.test.ts`, `privacy-guarantee/policy-fuzz.test.ts` (extend)   | Admission respects capability; the existing admission property gains capability profiles.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `packages/dispatcher/test/privacy-guarantee/topology.test.ts` (**NEW**, uses `harness.ts`) | **Node-topology transitions**: seeded random event sequences (presence flips, node added/removed via restart, submissions from all agents). After **every** step the fake cloud runner has received zero private-agent requests; when all nodes finish available, every held task is drained to a capable node; none is dead-lettered.                                                                                                                                                                                                                                                            |
| `packages/dispatcher/test/privacy-guarantee/drain-capability.test.ts` (**NEW**)            | 3.7: laptop returns ×N with studio offline ⇒ the held heavy private task stays `pending`, `attempts == 0`, then runs on the studio when it returns.                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `packages/dispatcher/test/privacy-guarantee/ingress-generic.test.ts` (**NEW**)             | Section 4: tier/intensity in the body are ignored; unknown agent ⇒ private; auth; idempotency; deferred persisted before the 202.                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `packages/cli/test/hardware-probe.test.ts`, `init-probe.test.ts`, `run.test.ts` (**NEW**)  | Probe against recorded `sysctl/nvidia-smi/rocm-smi/meminfo/api-tags` fixtures per platform; `init --probe --yes` output; `ebbgate run` exit codes.                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `packages/dispatcher/test/two-axis-integration.test.ts` (**NEW**)                          | Four example scenarios end to end through real `/tasks` and `/run` with fake runners.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `packages/cli/test/orchestra-example.test.ts` (**NEW**, lands with the product PRs)        | Runs `examples/orchestra/orchestra.mjs`, asserts exit 0 and key lines; **parity test** that the example's engine equals `@ebbgate/core decide()` on random inputs so the Substack artifact cannot drift from the product.                                                                                                                                                                                                                                                                                                                                                                         |

**Mutants to add** to `scripts/privacy-mutants.mjs` (each anchored on the real source string once PR A lands; each must be killed by a "privacy" test):

1. over-capacity branch returns before `guard()` (cloud for a private task with no capable node);
2. `guard()` removed from the over-capacity or spillover return paths;
3. `tiers` filter dropped (private placed on a node that excludes private);
4. capability filter dropped (intensity ignored; heavy private lands on a `light` node);
5. `validateAgentModels` removed (private agent naming a cloud model);
6. generic ingress trusts `body.tier`;
7. generic ingress treats unknown agents as `public`;
8. payload `intensity` hint allowed to **lower** the configured intensity;
9. recovery/replay resolves intensity from the stored payload instead of config;
10. drain pre-check treats a still-`defer` decision as placeable (would re-dispatch).

I ran the equivalent of mutants 1 and 2 against the example engine: with the guard removed and the over-capacity branch forced to `cloud`, the example's exhaustive sweep fails (exit 1); against the real tree this must be reproduced by `node scripts/privacy-mutants.mjs`.

---

## 4. Orchestrator-agnostic entry point

Goal: drive Ebbgate from cron, a shell script, n8n, OpenClaw, or any custom runner, **without installing Paperclip**. Paperclip's `/run` stays byte-compatible.

### 4.1 Paperclip untouched

`routes/run.ts`, `paperclip/parse.ts`, `fixtures/paperclip/*.json` and their tests (`paperclip-fixture.test.ts`, `regressions*.test.ts`) do not change behaviour. The shared pipeline (idempotency check → `decide()` → `recordDecision()` → persist/forward) is extracted from `run.ts` into `services/route-task.ts` **without** altering responses; `/run` and `/tasks` both call it. Existing tests prove the refactor is behaviour-preserving.

### 4.2 `POST /tasks` (**NEW**, `packages/dispatcher/src/routes/tasks.ts`, registered in `app.ts`)

```http
POST /tasks
Authorization: Bearer <EG_API_TOKEN>
Content-Type: application/json

{ "agent": "payroll-agent",            // required; tier/intensity/models come from config
  "task":  "reconcile December payroll",  // required; opaque to Ebbgate, forwarded to the runner
  "id":    "payroll-2026-12",           // optional idempotency key (default: generated)
  "labels": ["local-files"],            // optional, for match.label rules
  "intensity": "heavy",                 // optional hint; may only RAISE the configured intensity
  "metadata": { }                       // optional, forwarded, never inspected
}
```

| Result                                                                                                                                     | When                                                                                                       |
| ------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------- |
| `200` + the runner's response body                                                                                                         | ran local or cloud; headers `x-ebbgate-decision: RUN_LOCAL_SPILLOVER`, `x-ebbgate-node`, `x-ebbgate-model` |
| `202 {"status":"accepted","action":"defer","id","reason":{"code","text"}}`                                                                 | held at the gate, persisted first (same shape as `/run` today plus the structured reason)                  |
| `400` invalid json / missing `agent` or `task` / bad hint; `401` bad token; `409` duplicate id of a finished run; `502` runner unreachable | as `/run` today                                                                                            |

- The generic body is translated to the existing internal `TaskContextInput` and replayed with `resume_via = "replay"` (the mechanism **already built** for `ebbgate task add`), so drain re-decides and forwards the stored body; no Paperclip wake is involved.
- `GET /tasks/:id` (**NEW**): thin wrapper over `/decisions?taskId=` and `getRunOutcome()` in `routes/status.ts`, for polling a deferred task from a script.
- **Auth and config (D6).** Today `paperclip` is _required_ in config and the bearer secret is `paperclip.sharedSecret` (also the admin secret for `/status` and `/decisions`). To run without Paperclip: make `paperclip` optional **iff** `ingress.generic.enabled: true`; add `ingress: { generic: { enabled: true, token: "${EG_API_TOKEN}" } }` (secret ≥ 16 chars like the existing `secretSchema`, compared with the existing constant-time `bearerMatches`). When `paperclip` is absent: no `annotateDeferral`, no labels, no wake; the drain uses replay only, and `drainDeferred` already supports a wake-less run (`paperclip.unavailable` path and `replayTask`).
- Body size, timeouts and redaction reuse `server.maxBodyBytes`, `runnerTimeoutMs` and the pino redaction paths; `task` text is never logged or put in a reason.

### 4.3 CLI (**NEW** `ebbgate run`; `task add` unchanged)

```text
ebbgate run <agent> "<task text>" [--intensity light|medium|heavy] [--label L]... [--id KEY]
            [--wait | --no-wait] [--json] [--fail-if-deferred] [--dispatcher URL] [--env PATH] [--timeout S]
ebbgate run --json -                # read the generic JSON payload from stdin (for n8n/cron/scripts)
```

New file `packages/cli/src/run.ts` modelled on `task.ts` (`parseTaskAddArgs`, `resolveTarget` reuse `loadEnvFile`, `configDispatcherUrl`, `formatDecisionLine`). Token from `EG_API_TOKEN` (env or `./.env`), never argv. Exit codes: `0` accepted (ran or deferred), `1` failed, `2` usage (same as `TASK_EXIT`), `3` deferred **with** `--fail-if-deferred` (so a cron job can alert). `--json` prints one object `{id, action, node?, model?, reason:{code,text}, outcome?}` and nothing else on stdout. `ebbgate task add` keeps working exactly as today (Paperclip-shaped, `ebbgate_cli` wake reason).

Equivalent from any tool:

```bash
curl -sS -X POST "$EBBGATE/tasks" -H "authorization: Bearer $EG_API_TOKEN" -H 'content-type: application/json' \
  -d '{"agent":"triage-agent","task":"classify the support inbox"}'
```

n8n: HTTP Request node, POST, JSON body as above. OpenClaw / custom runner: the same call from the agent's tool; the **runner side** needs nothing new: it receives the original JSON body and the `x-ebbgate-*` headers.

### 4.4 Docs

`docs/orchestrators.md` (**NEW**), README "Works with" row for "any HTTP/CLI caller", `BUILD_SPEC.md §1/§12` non-goals updated. `packages/cli/test/docs.test.ts` and `npm-readme.test.ts` guard docs and README: update them in the same PR.

---

## 5. Carved-out runnable example ⇒ Substack Issue #1 proof artifact

[`examples/orchestra/`](../examples/orchestra/) (zero dependencies, Node ≥ 22, deterministic output, exit code is the pass/fail):

- `ebbgate.config.json`: the exact proposed keys of 3.1 (JSON because the example has no YAML parser; the real file is `ebbgate.yaml` with identical keys).
- `orchestra.mjs`: the two-axis `decide()` (3.3) with the same reason codes (3.5), config validation (I1, I9, no-private-node), an HTTP dispatcher with the generic `POST /tasks` entry (4.2) and playground `POST /nodes/:id/{away,back}` (mirrors `nodes.ts`), a deferred queue that drains on `back` without spending attempts (3.7), and **simulated** local/cloud runners that record what each actually received.
- It runs the four scenarios requested, then proves the invariants three ways: from the **receiving side** (the cloud runner's request log contains no private agent), by an **exhaustive sweep** (5×5 capability profiles incl. degenerate ones × 3×3 presence × 3 tiers × 3 intensities = 2025 decisions), and by a **seeded random walk** (20,000 topology transitions, 40,000 tasks, live queue).
- The deliberate non-claims: no model is called; the output proves **routing and gating behaviour**, not model quality or latency. The README says so.

Mapping to the Substack issue: Scenario 1–4 output blocks are the screenshots (each fits ~80 columns); the closing `private tasks sent to cloud: 0` line is the headline; the sweep and walk lines are the "and here's the proof it's not a one-off" paragraph; the exact command is `node examples/orchestra/orchestra.mjs` so readers can reproduce it in seconds. A parity test against real `@ebbgate/core decide()` lands with the product PRs (3.9), so every claim in the article stays true as the product evolves.

Note one deliberate modelling choice in the example: `mac-studio` has `tiers: [private]` (reserved for private spillover). Without it, the literal reading of the matrix would also send the heavy **public** task to the studio (cheaper than cloud). The brief's Scenario 3 has the heavy public task going to cloud while payroll takes the studio, so the example reserves the studio; whether that should be the default is D1.

---

## 6. Phased PR plan (all target `develop`; each backwards-compatible, aim for a small diff, excluding fixtures/tests, CI-green: `pnpm lint && pnpm typecheck && pnpm test && pnpm build && pnpm smoke` plus `node scripts/privacy-mutants.mjs` on core PRs; one changeset each)

| #                | PR                                                                  | Contents                                                                                                                                                                                                                                                                                                                                                                                                               | Why this order                                                                                              |
| ---------------- | ------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| **A**            | `feat(core): capability + intensity in the decision engine`         | `types.ts` (`Intensity`, optional `TaskContext` fields), new `capability.ts`, `config.ts` schema + `validateAgentModels`/`validateCapability`, `policy.ts` (`resolveIntensity`, capability filter, over-capacity/spillover branches), `reasons.ts` (+3 codes), tests: `capability`, `two-axis.matrix`, `two-axis-fuzz`, `legacy-equivalence`, `capability-config`, extended property/admission tests, new mutants 1-5. | Pure and inert without new config; the differential test proves zero behaviour change for existing users.   |
| **B**            | `feat(dispatcher): place by capability, audit it, drain safely`     | wire `run.ts`/`presence.ts`/recovery to resolve intensity/models from config; `x-ebbgate-*` headers in `runner.ts`; migration `011_two_axis_audit.sql` + `audit.ts`/`/status`/`/decisions`; `isPlaceable` pre-check in `drainDeferred` (3.7); `explain.ts` output; tests `topology`, `drain-capability`, `two-axis-integration`; mutants 8-10.                                                                         | Behaviour only changes when a config opts in. Fixes the attempt-burn hazard before anything can trigger it. |
| **C**            | `feat: orchestrator-agnostic POST /tasks and ebbgate run`           | `route-task.ts` extraction (no behaviour change; fixtures prove it), `routes/tasks.ts`, optional `paperclip` + `ingress.generic` config, `cli/src/run.ts`, `cli.ts` help, doctor tweaks for Paperclip-less setups; tests `ingress-generic`, `run.test.ts`; mutants 6-7; docs `orchestrators.md`.                                                                                                                       | Independent of the probe; unlocks non-Paperclip users and the example's entry point.                        |
| **D**            | `feat(cli): hardware probe, init --probe, ebbgate probe`            | `hardware-probe.ts`, `init.ts`/`cli.ts`/`generate/ebbgate-yaml.ts`, `doctor.ts` checks, fixtures per platform; tests `hardware-probe`, `init-probe`, `smart-init` updates.                                                                                                                                                                                                                                             | Needs A's schema to emit valid config; isolated from the engine.                                            |
| **E**            | `docs+examples: two-axis guide and orchestra example`               | `examples/orchestra/` (this folder), `docs/two-axis-routing.md` (this page), README / VitePress wiring, privacy-guarantee notes for I5–I9, `BUILD_SPEC.md` non-goals. Parity test against real `decide()` and optional CI step land once A–C exist.                                                                                                                                                                    | Spec + runnable preview can land first; parity needs A–C.                                                   |
| **F** (optional) | `feat(agent): report total RAM/GPU in presence, dynamic capability` | add **optional** `totalRamGb?/capability?` to the `.strict()` presence schema (coordinate agent + dispatcher versions), derive effective intensity from `freeRamGb`.                                                                                                                                                                                                                                                   | Only if D5 is decided in favour; riskiest (wire-format change).                                             |

Release: A-E ship together as **`v0.2.0`** (minor: new feature, no breaking change) via changesets; `CHANGELOG.md` and the npm README are generated from changesets (`scripts/changelog-section.mjs`, `scripts/npm-readme.mjs`). Re-run `scripts/onboarding-e2e.mjs` and the clean macOS npm 12 smoke checklist (the same path closed for `v0.1.2` in issue #50) on the release candidate.

Hand-off: this document and `examples/orchestra/` are in-repo for review. Product work still starts with **PR A** once the open decisions below are settled.

---

## 7. Open design choices for Swapnil (recommendation in bold)

- **D1 Spill non-private work to stronger local nodes before cloud?** Literal matrix says yes (a capable local node is cheaper than cloud). The example reserves the studio for private via `tiers: [private]` to match the Scenario 3 story. **Recommend: support both; default = non-private may use any capable node; the example opts into reservation.**
- **D2 Public goes local-first?** Today's shipped default sends _public_ to cloud even when the node is up. Two-axis defaults flip it to local-first. **Recommend: legacy configs unchanged; `ebbgate init` emits the local-first public rule only when the probe found a capable node.**
- **D3 Defaults:** absent `capability` = unbounded (legacy); absent/unknown-agent intensity = `medium`; failed probe = `light`. **Recommend as written.**
- **D4 Model routing scope.** BUILD_SPEC lists model routing as LiteLLM's job. **Recommend: Ebbgate chooses placement and emits `x-ebbgate-model/intensity/role` hints; the runner/LiteLLM maps hints to models. Do not make Ebbgate a model router.** (This is also what keeps PR B small.)
- **D5 Static vs dynamic capability.** v1 uses declared capability; the presence report has no total-RAM/VRAM field and is `.strict()`. **Recommend static in v0.2; PR F (heartbeat-reported capability, effective tier from `freeRamGb`) later.**
- **D6 Generic ingress auth and Paperclip-optional config.** New `EG_API_TOKEN` + `ingress.generic` vs. reusing `EG_PAPERCLIP_SECRET`. **Recommend a separate token; `paperclip` optional only when generic ingress is enabled.**
- **D7 Naming:** `ebbgate run` vs extending `task add`; `/tasks` vs a versioned `/v1/tasks`. **Recommend `ebbgate run` and unversioned `/tasks` now (pre-1.0), keeping `task add`.**
- **D8 Version:** `0.2.0` vs another `0.1.x`. **Recommend `0.2.0`.**
- **D9 Payload intensity hints:** allow raise-only hints, or ignore them entirely. **Recommend raise-only.**
- **D10 Where the Substack artifact lives:** keep a standalone single-file copy for the article if useful, and ship the in-repo copy under `examples/orchestra/` with the parity test. **Recommend both.**
- **D11 Probe heuristics:** the thresholds (12 GB / 48 GB budget) and the Apple unified-memory factor (67%/75%) are my estimates, not measured. **Please confirm or give me target models per tier.**
- **D12 Windows/Intel Mac:** out of scope here (probe reports unsupported ⇒ no capability). Confirm.

---

## 8. Risks and things I could not verify from the repo

- `TODO(verify)` AMD `rocm-smi --json` key names; LM Studio `/v1/models` semantics; Metal working-set limits on current macOS. All isolated behind the injectable probe with fixtures, and all failure modes degrade to a lower tier (never to a leak).
- The Paperclip wake path (`resume_via = "wake"`) re-enters `/run` when Paperclip wakes the agent; with the pre-check in 3.7 it will not wake until placeable, but real-Paperclip behaviour should be re-verified against the `fixtures/paperclip` set in PR B.
- `overallState()` today considers every configured node. After this change it considers only **capable, tier-accepting** nodes; that is the whole point, but it changes what `status`/`presenceSummary()` (`services/audit.ts`) should display for held tasks ("waiting for mac-studio (heavy)"). Covered in PR B.
- The example's decision engine is a **mirror**, not the product code, until PR E's parity test exists.
