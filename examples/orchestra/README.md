# Ebbgate two-axis orchestra

A self-contained, **zero-dependency** demo of the proposed _two-axis_ Ebbgate routing (target **v0.2.0**):

- axis 1: **presence** (is a local node awake?)
- axis 2: **task intensity vs. node capability** (can that node actually run it?)
- a **fail-closed privacy gate** over both: a `private` task is only ever run on a capable local node or held at the gate, never sent to the cloud.

> Preview of the [two-axis routing technical spec](../../docs/two-axis-routing.md). Runners are **simulated**: no model is called and nothing leaves this process. The output demonstrates routing and gating behaviour, not model quality or speed. Ebbgate keeps presence-only routing by default, and two-axis routing is opt-in via `routing.mode: two-axis`; see the root [README](../../README.md).

## Run it

From the repository root:

```bash
node examples/orchestra/orchestra.mjs        # Node 22 or 24, no npm install; exit code 0 = all checks passed
```

Or from this directory:

```bash
cd examples/orchestra && node orchestra.mjs
```

Output is deterministic (fixed seed, no ports or timestamps printed), so it is safe to quote or screenshot. `EXPECTED_OUTPUT.txt` is a captured run.

## Files

| File                  | What it is                                                                                                                                                                                                                          |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ebbgate.config.json` | The proposed config: `nodes.<id>.capability`, `nodes.<id>.tiers`, `cloud.models`, `agents.<id>.{intensity,role,models}` (JSON here; the real file is `ebbgate.yaml` with the same keys).                                            |
| `orchestra.mjs`       | Pure `decide()` engine, config validation, a generic `POST /tasks` HTTP entry point, playground `POST /nodes/:id/{away,back}`, a deferred queue that drains when a node returns, simulated runners, scenarios and invariant checks. |
| `EXPECTED_OUTPUT.txt` | A real run of `node orchestra.mjs`.                                                                                                                                                                                                 |

## The cast

| Agent                 | Intensity | Tier    | Local model   | Cloud model                            |
| --------------------- | --------- | ------- | ------------- | -------------------------------------- |
| `triage-agent`        | light     | public  | `qwen2.5:7b`  | `gpt-4o-mini`                          |
| `deep-research-agent` | heavy     | public  | `qwen2.5:72b` | `claude-sonnet`                        |
| `payroll-agent`       | heavy     | private | `qwen2.5:72b` | **none allowed** (config error if set) |
| `inbox-drafter`       | medium    | private | `qwen2.5:14b` | **none allowed**                       |

Nodes: `laptop` (max `medium`, preferred) and `mac-studio` (max `heavy`, reserved for private work).

## The four scenarios

1. **Local awake and capable**: `triage-agent` runs on the laptop (`qwen2.5:7b`).
2. **Availability failover**: the laptop sleeps, `triage-agent` overflows to the cloud (`gpt-4o-mini`).
3. **Intensity overflow**: the laptop is awake but only `medium`. `deep-research-agent` (heavy, public) overflows to the cloud (`claude-sonnet`); `payroll-agent` (heavy, private) **spills over** to `mac-studio` (`qwen2.5:72b`).
4. **Fail-closed deferral**: `mac-studio` goes offline, so `payroll-agent` is **held at the gate** (not sent to the cloud), then drains to `mac-studio` when it returns. Final line: `private tasks sent to cloud: 0`.

After the scenarios it checks the invariant three ways: from the cloud runner's request log, by an exhaustive sweep (2025 capability × presence × tier × intensity combinations, including degenerate ones where no node can run a private task), and by a 20,000-transition seeded random walk with a live deferred queue.

## Drive it from outside (what the proposed entry point looks like)

The dispatcher inside the script is a real `node:http` server; the scenarios call it with `fetch`:

```text
POST /tasks            {"agent": "payroll-agent", "task": "reconcile December payroll"}
POST /nodes/mac-studio/away | back     (playground only, like `ebbgate away|back`)
```

Tier, intensity and models are resolved from the config by agent id; a `tier` in the request body is ignored.

See [`docs/two-axis-routing.md`](../../docs/two-axis-routing.md) for the full design.
