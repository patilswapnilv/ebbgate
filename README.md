# Ebbgate

**Agents flow to the cloud when your machine sleeps. Private work waits at the gate.**

[![CI](https://github.com/patilswapnilv/ebbgate/actions/workflows/ci.yml/badge.svg)](https://github.com/patilswapnilv/ebbgate/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/ebbgate.svg)](https://www.npmjs.com/package/ebbgate)
[![Docs](https://img.shields.io/badge/docs-patilswapnilv.github.io-blue)](https://patilswapnilv.github.io/ebbgate/)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

A presence-aware **task dispatcher** for AI agents orchestrated by [Paperclip](https://paperclip.ing): local when your machine is on, cloud when it is not, and **private work waits at the gate** until local is back.

**Today (`ebbgate@0.2.0`):** presence routing plus optional [two-axis](./docs/two-axis-routing.md) intensity × capability (opt-in `routing.mode: two-axis`), hardware probe, multi-provider registry, and orchestrator-agnostic `POST /tasks` / safe stop / budgets. Preview the engine with the zero-dependency [orchestra example](./examples/orchestra/) (`node examples/orchestra/orchestra.mjs`). Two-axis PR B wires that intensity × capability decision into `/run`, `POST /tasks`, deferred replays and recovery. This release also adds an optional localhost [OpenAI-compatible proxy](./docs/proxy.md) (off by default) with privacy-tier enforcement, pause/stop/resume controls, spend budgets, cache-token metering and bundled offline pricing. The CLI `ebbgate run` stays on the roadmap.

### Try it (no setup)

```bash
npx ebbgate demo
# or: npx ebbgate try
```

Nothing to install first: no Paperclip, no Docker, no API keys.

| Command            | What you get                                                                                                                      | Time                         |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------- | ---------------------------- |
| `npx ebbgate demo` | Real dispatcher in-process: Mac offline → internal task to cloud → private task waits → private runs locally when the Mac returns | **~7 s measured** once built |
| `npx ebbgate try`  | Same zero-setup story with a real loopback dispatcher — drive `away` / `task add` / `back` yourself                               | **under five minutes** (CI)  |

![ebbgate demo: Mac goes offline, internal work moves to the cloud, private work waits at the gate and runs locally when the Mac returns](./docs/demo.gif)

### Docs

Hosted site: **[https://patilswapnilv.github.io/ebbgate/](https://patilswapnilv.github.io/ebbgate/)** (source in [`docs/`](./docs/)).

| Guide                    | Link                                                       |
| ------------------------ | ---------------------------------------------------------- |
| Getting started          | [`docs/getting-started.md`](./docs/getting-started.md)     |
| Architecture             | [`docs/architecture.md`](./docs/architecture.md)           |
| Policy                   | [`docs/policy.md`](./docs/policy.md)                       |
| Privacy guarantee        | [`docs/privacy-guarantee.md`](./docs/privacy-guarantee.md) |
| Two-axis routing (v0.2)  | [`docs/two-axis-routing.md`](./docs/two-axis-routing.md)   |
| Orchestra example (v0.2) | [`examples/orchestra/`](./examples/orchestra/)             |
| Security                 | [`docs/security.md`](./docs/security.md)                   |
| Troubleshooting          | [`docs/troubleshooting.md`](./docs/troubleshooting.md)     |

Regenerate the GIF with [`docs/demo.tape`](./docs/demo.tape) (`CI= vhs docs/demo.tape` after `pnpm build`; needs [vhs](https://github.com/charmbracelet/vhs), ttyd, and ffmpeg). The same pattern covers [`docs/try-handover.tape`](./docs/try-handover.tape), [`docs/setup-doctor.tape`](./docs/setup-doctor.tape), and [`docs/explainability.tape`](./docs/explainability.tape).

### OS support

| Piece                                          | macOS | Linux                              | Windows                                  |
| ---------------------------------------------- | ----- | ---------------------------------- | ---------------------------------------- |
| CLI, dispatcher, `demo`, `try`, `init`/`serve` | yes   | yes                                | not a v0.1 goal                          |
| Presence agent (`ebbgate agent install`)       | yes   | yes (`--systemd`; loginctl/upower) | yes (`--schtasks`; Win32 last-input/CIM) |
| SwiftBar menu-bar plugin                       | yes   | —                                  | —                                        |

> **Status: v0.2.0 is on npm.** Run `npx -y ebbgate@0.2.0 demo` or `npx ebbgate try` with no checkout (built-in `node:sqlite`, no native install scripts — plain `npx` on npm 12; post-publish smoke for `0.1.2` closed in [#50](https://github.com/patilswapnilv/ebbgate/issues/50)). Hardware discovery & multi-provider registry, AgentBar control plane (`POST /tasks`, budgets, safe stop), optional two-axis routing (PR A and dispatcher wiring in PR B), init/doctor runtime smoke, and the optional localhost [OpenAI-compatible proxy](./docs/proxy.md) with its AgentBar control plane, cache-token metering and burn-down pace. Next: the CLI `ebbgate run` and the remaining [two-axis](./docs/two-axis-routing.md) follow-ups. The Paperclip integration is tested with Paperclip 2026.1207.0 ([details](./docs/getting-started.md#point-paperclip-http-adapter-at-ebbgate)); spots still to confirm are marked `TODO(verify-paperclip)`. `ebbgate admit` is **experimental** while [paperclip#17402](https://github.com/paperclipai/paperclip/pull/17402) is unmerged.

## Why

- **Free local inference when you’re on** — Ollama (or your local gateway) while the Mac is available.
- **Agents don’t stop when you’re off** — non-private work moves to a cloud runtime; private work waits and resumes.
- **Private work never silently goes to the cloud** — config and runtime guards; unknown agents fail closed as private.
- **Hardware-aware placement (opt-in)** — with `routing.mode: two-axis`, `/run`, `POST /tasks`, deferred replays and recovery resolve intensity × capability from config (a payload intensity hint may only raise, never lower), so a heavy private task is not placed on a node that cannot run it, provided agent intensity and node capability are configured accurately (a node without a capability profile is treated as unbounded, and an agent without configured intensity defaults to `medium`). Spec: [`docs/two-axis-routing.md`](./docs/two-axis-routing.md).

Model-level fallback (per LLM call) stays with [LiteLLM](https://github.com/BerriAI/litellm). Ebbgate works one level up: per **task**. Longer write-up: [`docs/why-not-litellm-fallbacks.md`](./docs/why-not-litellm-fallbacks.md).

## How it works

```
Presence agent (Mac) ──► Dispatcher ──► local / cloud / defer
                              ▲
Paperclip http adapter ───────┘
```

Ebbgate decides where a task runs; it doesn't run agents or call models. A local run goes Paperclip → Ebbgate → runner shim (`ebbgate runner`) → your agent runtime → models. See [What actually runs a task](./docs/architecture.md#what-actually-runs-a-task).

### Presence matrix (ships in `v0.1.x`)

| Task                | available          | busy      | offline   |
| ------------------- | ------------------ | --------- | --------- |
| private             | local              | local-low | **defer** |
| internal            | local              | cloud     | cloud     |
| public              | cloud              | cloud     | cloud     |
| label `local-files` | local              | local-low | defer     |
| unknown agent       | treated as private |           |           |

Details: [`docs/architecture.md`](./docs/architecture.md), [`docs/policy.md`](./docs/policy.md), [`docs/durable-queue.md`](./docs/durable-queue.md). Real Paperclip wakes omit labels; when `match.label` rules are configured, `/run` fetches them from the issue API (fail closed on failure).

### Two-axis routing (`v0.2.0` — PR A and PR B shipped)

Presence stays axis 1. Axis 2 is **task intensity** (`light | medium | heavy`) versus **node capability** (declared hardware profile / probe; opt-in via `routing.mode: two-axis`). The matrix is the core engine once intensity is on the task. With `routing.mode: two-axis`, `/run` and `POST /tasks` resolve configured agent intensity (a payload hint may only raise it). Capability can only **narrow** local candidates; it never opens a cloud path for private work. Orchestrator-agnostic ingress (`POST /tasks` shipped; `ebbgate run` upcoming) sits beside Paperclip `/run`.

| Situation (over capable, tier-accepting nodes) | private                                        | internal / public |
| ---------------------------------------------- | ---------------------------------------------- | ----------------- |
| Capable node available                         | local (spillover if a nearer node is too weak) | local             |
| Capable node(s) only busy                      | local-low                                      | cloud             |
| Capable node(s) offline                        | **defer**                                      | cloud             |
| No capable node for the intensity / model      | **defer**                                      | cloud             |

Runnable proof (simulated runners, exit 0 = invariants hold):

```bash
node examples/orchestra/orchestra.mjs
```

Full design, privacy invariants I5–I9, hardware probe, and phased PR plan: [`docs/two-axis-routing.md`](./docs/two-axis-routing.md). Example walkthrough: [`examples/orchestra/README.md`](./examples/orchestra/README.md).

## Playground handover

`ebbgate try` starts a real dispatcher on loopback with a mock Paperclip, a local runner (Ollama when reachable, otherwise a labelled echo), and in-process presence. CI asserts that path finishes **under five minutes**. Drive handover yourself:

```bash
npx ebbgate try
# in another terminal (paths come from the try output):
ebbgate away --dispatcher … --env …
ebbgate task add "private notes while away" --agent agent_inbox --dispatcher … --env …
ebbgate status --dispatcher … --secret-file …
ebbgate back --dispatcher … --env …
```

![ebbgate try: away marks the node offline, a private task is deferred with HELD_PRIVATE_MAC_OFFLINE, back drains the queue](./docs/try-handover.gif)

## Prerequisites

Ebbgate sits in front of [Paperclip](https://paperclip.ing) and talks to a local model runtime. If you are starting from a machine with nothing installed, follow **[Getting started](./docs/getting-started.md)** first:

1. **Node.js 24.11+.** Ebbgate alone accepts Node 22.16+ or 24+, but Paperclip needs 24.11 or newer.
2. **A running Paperclip instance and a `PAPERCLIP_API_KEY`.**
3. **Ollama and a model.** Optional to do by hand: `ebbgate init` can install Ollama and pull a small model.

The demo and `try` at the top need none of that. Paperclip onboard was **~1–2 min** in the audit (71 s). Measured numbers and macOS/Linux step markers are in [Getting started → Time, at a glance](./docs/getting-started.md#time-at-a-glance).

## Quickstart

```bash
npx ebbgate init && npx ebbgate doctor
```

![ebbgate init then ebbgate doctor with all checks passed](./docs/setup-doctor.gif)

`init` asks a few questions (or takes secure defaults with `--yes`) and writes `ebbgate.yaml`, a `.env` with **mode 600** (secrets never printed in full), plus templates. `doctor` is read-only by default and prints one line per check with a fix; work through FAIL lines until green. Safe automatic repairs (`chmod 600` on a loose `.env`, create a missing SQLite parent dir): `npx ebbgate doctor --fix`. Fail and warn lines end with a pointer to [`docs/troubleshooting.md`](./docs/troubleshooting.md).

1. **Start the dispatcher**, in the folder with `ebbgate.yaml`:

   ```bash
   npx ebbgate serve --with-runner   # + runner shim; add --with-agent for in-process presence
   ```

2. **Start the presence agent** (macOS launchd; Linux systemd; Windows Task Scheduler — see [Linux / Windows presence](./docs/getting-started.md#linux-presence)):

   ```bash
   npm i -g ebbgate
   ebbgate agent install             # macOS launchd
   ebbgate agent install --systemd   # Linux user service (also the Linux default)
   ebbgate agent install --schtasks  # Windows Task Scheduler (also the Windows default)
   # ebbgate agent uninstall removes it
   ```

   Or use `ebbgate serve --with-agent` / `ebbgate agent run` without installing a service.

   On **macOS**, optional menu bar: `ebbgate swiftbar install` (needs [SwiftBar](https://github.com/swiftbar/SwiftBar)). Preview with `ebbgate status --swiftbar`. See [Explainability → SwiftBar](./docs/explainability.md#swiftbar-macos-menu-bar).

3. **Point Paperclip at it** — prefer `ebbgate connect paperclip --yes`, or set the adapter to the `/run` URL `serve` printed. Details: [Getting started](./docs/getting-started.md#point-paperclip-http-adapter-at-ebbgate).

4. **Run `ebbgate doctor` again**: all PASS.

### Other setups: Docker Compose, more machines

Pinned Paperclip **2026.1207.0** + seeded demo company (M4). Guide: [`docs/compose-m4.md`](./docs/compose-m4.md).

```bash
git clone https://github.com/patilswapnilv/ebbgate.git && cd ebbgate
cp examples/compose/.env.example examples/compose/.env
# edit .env — every secret must be ≥16 characters; BETTER_AUTH_SECRET=$(openssl rand -hex 32)

docker compose -f examples/compose/docker-compose.yml up --build
docker compose -f examples/compose/docker-compose.yml --profile seed run --rm seed
node examples/compose/accept.mjs
```

On each Mac, after `pnpm install && pnpm build`, give the node its own token, and only that:

```bash
mkdir -p ~/.ebbgate
grep '^EG_NODE_MINI_TOKEN=' examples/compose/.env > ~/.ebbgate/.env
chmod 600 ~/.ebbgate/.env

pnpm ebbgate agent install \
  --node mini \
  --dispatcher http://127.0.0.1:8790 \
  --config examples/compose/ebbgate.yaml \
  --env-file ~/.ebbgate/.env \
  --runner-host 0.0.0.0

pnpm ebbgate runner   # :8787 shim (separate terminal)
```

Full compose notes: [`examples/compose/README.md`](./examples/compose/README.md).

### Why is my task waiting?

```bash
ebbgate status              # presence, queue counts, and why each held task waits
ebbgate why <taskId>        # every decision for one task (add --json for scripts)
ebbgate decisions --limit 20
```

![ebbgate status and why showing HELD_PRIVATE_MAC_OFFLINE for a held private task](./docs/explainability.gif)

```
waiting:
  run-42  agent_inbox  private  12m  HELD_PRIVATE_MAC_OFFLINE: held because it's private and your Mac is offline (rule #1)
```

Every decision is recorded in an append-only audit log (reason codes only, never payloads). See [`docs/explainability.md`](./docs/explainability.md).

## Policy file

Annotated example: [`ebbgate.example.yaml`](./ebbgate.example.yaml). Rules are first-match; private→cloud is rejected at load time and again at runtime. See [`docs/policy.md`](./docs/policy.md).

## Works with

- **Paperclip** — `http` adapter → Ebbgate `/run`; or **experimental** `ebbgate admit` ([`docs/paperclip-admission.md`](./docs/paperclip-admission.md), [paperclip#17402](https://github.com/paperclipai/paperclip/pull/17402))
- **LiteLLM** — model aliases (`private-fast`, `internal-smart`, …)
- **Ollama / LM Studio** — local models on the node
- **OpenClaw** — local/cloud gateway behind the runner shim (`TODO(verify-paperclip)`: exact path)
- **Claude Code** (and other agent CLIs) — via Paperclip adapters, not Ebbgate directly

## Privacy model

|                                          | Cloud may see                                      | Cloud never sees (via Ebbgate)                          |
| ---------------------------------------- | -------------------------------------------------- | ------------------------------------------------------- |
| Public / internal tasks routed to cloud  | Paperclip wake payload forwarded to `cloud.runner` | —                                                       |
| Private / deferred / unknown-agent tasks | —                                                  | Payloads stay on disk in the deferred queue until local |

**The guarantee is tested, not just claimed.** Run `pnpm test:privacy`. Threat model and scope: [`docs/privacy-guarantee.md`](./docs/privacy-guarantee.md). Auth and redaction: [`docs/security.md`](./docs/security.md).

## Roadmap

| Milestone | Status                                                                                                                                                                                                                                                                                                                                                                             |
| --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| M1–M5     | done                                                                                                                                                                                                                                                                                                                                                                               |
| v0.1.0    | Released: M1–M5, `ebbgate demo`, `ebbgate admit` (experimental), npm package [`ebbgate`](https://www.npmjs.com/package/ebbgate)                                                                                                                                                                                                                                                    |
| v0.1.1    | npm Homepage → docs site; richer npm README (badges, docs links rewritten to the live site)                                                                                                                                                                                                                                                                                        |
| v0.1.2    | Released on npm (`latest`): built-in `node:sqlite` (no `better-sqlite3` / install scripts); plain `npx` on npm 12 verified (#50); SLSA v1 provenance                                                                                                                                                                                                                               |
| v0.1.3    | Cross-platform presence (Linux systemd / Windows Task Scheduler), SwiftBar menu, AgentBar `GET /events` + scoped tokens, Paperclip labels & disposition wakes, `doctor --fix`, compose seed (#113–#121)                                                                                                                                                                            |
| v0.2.0    | Hardware discovery & multi-provider registry (#122), AgentBar control plane (`POST /tasks`, budgets, safe stop) (#123), optional two-axis routing PR A (#127) and PR B dispatcher wiring (#129), init/doctor runtime smoke (#126), localhost OpenAI-compatible proxy (#130) with AgentBar control plane (#131) and cache-token metering, offline pricing and burn-down pace (#132) |
| Next      | CLI `ebbgate run` and remaining [two-axis](./docs/two-axis-routing.md) follow-ups; Paperclip plugin for held runs; run context for admission (upstream)                                                                                                                                                                                                                            |
| Later     | Menu-bar app, multi-user auth, more orchestrators                                                                                                                                                                                                                                                                                                                                  |

Source of truth for the shipped `v0.1.x` line: [`BUILD_SPEC.md`](./BUILD_SPEC.md). Design source for `v0.2.0` two-axis: [`docs/two-axis-routing.md`](./docs/two-axis-routing.md).

## Contributing

Branch from `develop` and open your PR against `develop`. [`CONTRIBUTING.md`](./CONTRIBUTING.md) has the workflow and checks; [`SECURITY.md`](./SECURITY.md) for private reports; [`CODE_OF_CONDUCT.md`](./CODE_OF_CONDUCT.md) applies everywhere.

## Credits

Built on [Paperclip](https://paperclip.ing), [LiteLLM](https://github.com/BerriAI/litellm), and [Ollama](https://ollama.com). **Not an official Paperclip project.**

## License

MIT
