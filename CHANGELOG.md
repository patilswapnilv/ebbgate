# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [Semantic Versioning](https://semver.org/).

## [0.1.0] - 2026-12-09

First usable release: M1–M5 from `BUILD_SPEC.md`.

### Added

- **Core + policy (M1)** — `@ebbgate/core`: YAML policy loader, first-match routing rules, privacy tiers (`private`, `internal`, `public`), unknown agents treated as private, private→cloud rejected at load time and at runtime, property tests for the privacy invariants.
- **Dispatcher (M2)** — `@ebbgate/dispatcher`: Paperclip `http` adapter endpoint (`/run`), presence endpoint, local / cloud / defer routing, SQLite deferred queue that drains when the node returns, constant-time token checks, log redaction, bounded forwards, crash-safe dispatch.
- **Presence agent (M3)** — `@ebbgate/agent`: macOS daemon reporting available / busy / offline (idle, battery, RAM, Ollama, limits collectors), `busy` CLI, runner shim, launchd install with per-node token env files; SwiftBar plugin under `plugins/swiftbar`.
- **CLI + compose (M4)** — `@ebbgate/cli`: `ebbgate init` wizard (never overwrites without `--force`), `agent install`, `runner`; Docker Compose quickstart in `examples/compose` (dispatcher + LiteLLM, local-first model aliases).
- **Docs + demo logging (M5)** — README, `docs/architecture.md`, `docs/policy.md`, `docs/security.md`, `docs/why-not-litellm-fallbacks.md`; `EG_DEMO=1` plain-text decision blocks.

- **`ebbgate demo`** — zero-setup simulation (real dispatcher in-process, fake Paperclip and runners): local routing, cloud for non-private work, a private task deferred while offline and drained on return (**~7 s measured** once built; live pacing still uses short step delays).
- **Reproducible demo GIF** — `docs/demo.tape` (vhs) records `pnpm ebbgate demo` into `docs/demo.gif`; the README embeds it with alt text (#38).
- **npm package `ebbgate`** — publishable CLI bundling the workspace packages; changesets; tag/manual Release workflow (uses the `NPM_TOKEN` secret); macOS CI job.
- **`ebbgate admit`** — admission probe for Paperclip's proposed per-environment `admissionCommand` (paperclip#17402): exit 0 admits, non-zero refuses; private + node offline refuses everywhere so Paperclip holds the run; fails closed on any error or timeout. Backed by a read-only dispatcher `POST /admit` and `decideAdmission()` in `@ebbgate/core`. Docs: `docs/paperclip-admission.md`.
- **Tested privacy guarantee** — adversarial `pnpm test:privacy` suite (unknown agents, spoofed payloads, broken policy files, stale or skewed heartbeats, crashes mid-route, concurrency, fuzzing) plus `pnpm test:privacy:mutants`, which removes each of the 12 privacy defences in turn and checks a test fails. Fixes found by it: unrecognised tiers fail closed to private (`mayRunInCloud`), prototype-safe node lookups, and cloud forwards no longer carry the dispatcher's shared secret. Docs: `docs/privacy-guarantee.md`.
- **Durable defer queue** — crash-safe wake claims (leases, reclaimed at startup and when they expire), one idempotency key per task with dedupe of re-submitted runs at `/run`, bounded retries with exponential backoff, a `dead` state with the last error recorded, per-task TTL (`agents.<id>.deferTtlHours`) with a recorded terminal reason, graceful shutdown that releases claims, WAL + `synchronous=FULL` + `busy_timeout`. New `queue:` config section and migration `005_durable_queue.sql`. Docs: `docs/durable-queue.md`.
- **Explainable decisions** — every `decide()` / `decideAdmission()` result carries `why`: a stable reason code plus a short sentence (e.g. `HELD_PRIVATE_MAC_OFFLINE`: "held because it's private and your Mac is offline"), with tier, presence and matched rule. Append-only `decision_audit` table (no payloads; retention via optional `audit.retentionDays` / `audit.maxRows`); `GET /status` lists why each waiting task waits; new `GET /decisions`; `ebbgate status [--json]`, `ebbgate why <taskId>`, `ebbgate decisions`; SwiftBar shows held count and top reason. Docs: `docs/explainability.md`.
- **Five-minute setup** — `ebbgate init` writes secure defaults (every agent private, no cloud unless configured, secrets in a mode-600 `.env` and never printed; `--force` keeps existing secrets), `ebbgate doctor` checks Node, config, secrets-file permissions, dispatcher reachability and auth, presence heartbeat, Ollama, cloud runner, SQLite and Paperclip with a fix hint per check, `--json`, and a non-zero exit on failure, and one-command launchd install for the presence agent (`ebbgate agent install` infers the node from a one-node config). `cloud:` is now optional; without it, rules may not use `cloud`.
- **`ebbgate serve`** — start the dispatcher in one command from the folder with `ebbgate.yaml` (loads `.env` beside it; `--config` / `--env` for other paths), print its listen and `/run` URLs, and shut down cleanly on SIGINT/SIGTERM. `ebbgate agent install` defaults the dispatcher URL to `server.publicUrl` from the config; `ebbgate doctor` and `ebbgate init` point at `ebbgate serve`.
- **A working local model from `init`** — if Ollama isn't reachable, `ebbgate init` explains why it's needed and offers to install it (`brew install ollama` on macOS, the download link without Homebrew, the official install script on Linux only after an interactive yes), starts it, and offers to pull a small default model (`llama3.2`, or `--model NAME`). The model is recorded under a new optional `local:` section in `ebbgate.yaml` and used for LiteLLM's `private-fast` alias. `--yes` accepts, `--no-ollama` skips, and non-interactive runs skip with a message. `ebbgate doctor` gives the same platform-specific hints and warns when the configured model isn't pulled.
- **`ebbgate serve --with-runner`** — dispatcher and runner shim in one process for one-machine setups, with a warning when no OpenClaw gateway answers; human-readable logs in a terminal, JSON when piped or with `--json-logs` (#35).
- **`ebbgate task add "<text>"`** — submit a task the way Paperclip's `http` adapter does (secret from `./.env`, never argv) and print the routing decision and the outcome; `--agent`, `--label`, `--dispatcher` (#31).
- **`ebbgate try`** — one-command playground (no config, no Paperclip, no OpenClaw): real dispatcher on loopback, mock Paperclip (demo fake), local runner (Ollama when available, else a labelled echo), cloud echo for non-private work, and in-process presence on any OS. Prints the next `task add` / `status` commands; secrets stay in a mode-600 env file. Private-never-cloud property tests cover it; CI asserts a completed task in under five minutes (#30).
- **`ebbgate away` / `back`** — in playground mode, mark the node offline immediately (no 90 s wait) and clear the override so the deferred queue drains; not available against a production dispatcher without `--allow-production` and `EG_DEMO=1` (#28).
- **From-zero getting started guide** — `docs/getting-started.md` and a short README Prerequisites block: Node, Ollama, Paperclip (including how to get `PAPERCLIP_API_KEY` and point the `http` adapter at Ebbgate), and honest time estimates.

### Fixed

- README above the fold: one-liner, demo GIF (`docs/demo.gif` / `docs/demo.tape`), `npx ebbgate demo` then `npx ebbgate try`, measured times (~7 s demo; try under five minutes), OS support matrix, and a Status box that says **v0.1.0 in preparation — not published to npm yet**. Getting-started times match the onboarding audit (Paperclip onboard **~1–2 min** / 71 s measured; Ollama model download **untimed**). `ebbgate admit` marked experimental while paperclip#17402 is unmerged (#37, #38, #39).
- Interactive `ebbgate init` no longer crashes when an optional prompt is left blank, and no longer echoes `undefined` for a blank Paperclip company id (#18).
- `GET` / `HEAD /run` answer `405` with `Allow: POST`, so Paperclip's `http` adapter "Test Environment" probe passes and a new agent can leave `verifying` (#19).
- The runner shim forwards `Idempotency-Key` to the gateway (#21).
- A better-sqlite3 load failure, such as an ABI mismatch after switching Node versions, is reported in one line with the command that fixes it (#23).
- `ebbgate serve` starts without `PAPERCLIP_API_KEY` (with a warning): deferrals are still queued, and issue comments and wakes are skipped with a recorded reason until a key is set; `ebbgate doctor` warns instead of failing (#20).
- The runner shim's forward to the gateway is bounded by a timeout (default 10 minutes, like the dispatcher's `runnerTimeoutMs`; `EBBGATE_RUNNER_TIMEOUT_MS`) and answers 504 when it expires (#35).
- The npm package ships the SwiftBar plugin, and its `package.json` no longer lists the private `@ebbgate/*` packages or the source-only `ebbgate-source` export condition (#48).
- The README in the npm package links to the docs on GitHub at the release tag instead of relative paths that npmjs.com cannot resolve (#42).

### Known gaps

- npm publish has not happened yet.
- `ebbgate admit` is experimental: it targets an unmerged Paperclip PR (paperclipai/paperclip#17402), and Paperclip passes no run context to admission commands yet.
- The Paperclip integration was verified against Paperclip 2026.1207.0 (wake body, allowlist, adapter test, wake and comment with a board token); details still marked `TODO(verify-paperclip)` (labels, wake idempotency, the OpenClaw path, `secret_ref` headers) are untested. Paperclip sends no issue labels, so `match.label` rules never match a real wake (#26).

[0.1.0]: https://github.com/patilswapnilv/ebbgate/releases/tag/v0.1.0
