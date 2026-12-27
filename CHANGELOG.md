# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [Semantic Versioning](https://semver.org/).

## [0.2.0] - 2026-12-27

AgentBar control plane, hardware-aware discovery & multi-provider registry, optional two-axis routing (PR A and dispatcher wiring in PR B), init/doctor runtime smoke, and the localhost OpenAI-compatible proxy with its AgentBar control plane, cache-token metering, bundled offline pricing and burn-down pace, on top of the `0.1.3` line.

### Added

- **Hardware-aware local discovery & multi-provider registry** — five hardware tiers with model fit/speed estimates; multi-provider registry (Ollama + OpenAI-compat local + hosted Anthropic/OpenAI/xAI/OpenRouter); read-scoped `GET /hardware` + `GET /providers`, `POST /discovery/refresh`, and `ebbgate probe`; fail-closed private→local-only provider enforcement with privacy-leak tests (#122).
- **AgentBar control plane** — direct `POST /tasks` (shared privacy gate / audit / queue / SSE with `/run`); spend budgets with soft warnings and a hard cap on recorded spend, checked before dispatch (`budgets:` + `spend_ledger`); safe stop (`POST /runs/:id/stop`, SIGINT→grace→SIGTERM, never auto-SIGKILL) with append-only `control_audit` (#123).
- **Two-axis routing (PR A)** — optional intensity / capability / tiers in the core decision engine; legacy presence-only configs keep identical behaviour; set `routing.mode: two-axis` to filter candidates by node capability before presence (#127).
- **Init/doctor runtime smoke** — detect installed-but-stopped local runtimes (Ollama, LM Studio, LiteLLM) via PATH/app probes; optional privacy-safe 1-token smoke completions (`--skip-smoke` / `EBBGATE_SKIP_SMOKE` to opt out). `doctor --fix` still never starts services (#126).
- **Two-axis routing (PR B)** — opt-in dispatcher wiring (`routing.mode` defaults to `presence-only`): with `routing.mode: two-axis`, `/run`, `POST /tasks`, deferred replays, interrupted-run recovery and the drain pre-check resolve intensity/role/models from config (a payload intensity hint may only raise, never lower). Deferred tasks held for capability no longer spend drain attempts toward dead-letter. Runners receive `x-ebbgate-model`, `x-ebbgate-intensity`, `x-ebbgate-role` and `x-ebbgate-decision` headers (body unchanged). `x-ebbgate-model` is sent only when the decision has a model and `x-ebbgate-role` only when the task has a role; an agent `role` must be header-safe. The decision audit records `intensity`/`model`, returned by `/decisions` and `ebbgate why --json`; `ebbgate status` shows `needs <intensity> (<model>)` for waiting tasks (#129).
- **Localhost OpenAI-compatible proxy (PR 1)** — optional `proxy:` / `pricing:` config (off by default; always bound to 127.0.0.1) with `GET /healthz`, `GET /v1/models` and `POST /v1/chat/completions` (JSON and SSE). Enforces the privacy tier (private work is local-only, with a `localFallbackModel` reroute and a host re-check), a persisted pause/stop gate, and spend budgets including in-flight reservations. Requests that reach the gates, forwarding or an upstream error are metered in `proxy_requests` (migration 016) with provider/table/local/unpriced costs in micro-USD; provider keys resolve from config → env → macOS Keychain and are never logged (#130).
- **Proxy control plane for AgentBar (PR 2)** — `GET /api/proxy/spend` (spend + budget-pace summary), `GET /api/proxy/events` (filtered SSE of proxy events and budget alerts), `POST /api/proxy/stop` (pause, or pause + abort in-flight) with the `POST /api/proxy/pause` alias, and `POST /api/proxy/resume` (per-project or global), using the existing `read`/`control` token scopes. Adds `proxy.request.started`, `proxy.request.completed`, `proxy.request.blocked` and `proxy.state.changed` events to `@ebbgate/core`. CLI: `ebbgate proxy status|spend|events|pause|stop|resume` and `ebbgate budget` (`--json` on every command, live NDJSON from `proxy events`), plus a compact `proxy` summary in `ebbgate status --json` (#131).
- **Proxy metering and pace (PR 2.5)** — cache-read/cache-write tokens recorded on `proxy_requests` and `spend_ledger` (migration `017_proxy_cache_tokens.sql`) and priced at cache rates (provider-reported cost still wins). Hosted models listed in a bundled, versioned offline snapshot are priced out of the box (models missing from the snapshot stay unpriced unless rates are configured); `pricing.useBundledTable` defaults to true and makes no network call. `GET /api/proxy/spend` adds `pace.*.exhaustion` ("Lasts until reset" / "Runs out in X" / "Cap reached"), a cache `tokens` breakdown, and `reserve` and `pricing` objects. `budgets.reservePct` (0–50) holds back part of each cap for `interactive` projects, enforced against `background` projects. CLI: `ebbgate proxy status --oneline` prints a one-line ASCII statusline; human `proxy status`/`spend`/`budget` output adds exhaustion, cache and reserve lines. Existing endpoints, configs and CLI output stay backward compatible (#132).

## [0.1.3] - 2026-12-13

Cross-platform presence, AgentBar-ready events, Paperclip label/disposition handling, and setup polish on top of the `0.1.2` `node:sqlite` line.

### Added

- **`ebbgate doctor --fix`** — applies safe, idempotent repairs (tighten `.env` to mode `600`; create a missing SQLite parent directory). Plain `doctor` stays read-only (#113).
- **Fail-closed Paperclip label fetch** — when `match.label` rules are configured and the wake omitted labels, `/run` fetches issue labels from Paperclip and fails closed on lookup failure (#114, #59).
- **Linux presence collectors + systemd install** — `loginctl` idle/lock and `upower`/`sysfs` battery collectors; `ebbgate agent install --systemd` / `uninstall` for a systemd user service (#115, part of #56).
- **Windows presence collectors + Task Scheduler install** — Win32 last-input idle and CIM `Win32_Battery` collectors; `ebbgate agent install --schtasks` / `uninstall` for a current-user Task Scheduler logon task (#116, closes #56).
- **Richer SwiftBar menu** — `ebbgate status --swiftbar` renderer (presence, battery/AC, idle, held queue, mode toggles, doctor/docs) plus `ebbgate swiftbar install|uninstall` (#117, closes #64).
- **Docker Compose Paperclip stack** — compose quickstart pins Paperclip `2026.1207.0` and ships an idempotent company/agent seed plus M4 accept smoke (`examples/compose`, `docs/compose-m4.md`) (#118).
- **AgentBar-ready v1 event stream & scoped API tokens** — shared v1 operational event schema in `@ebbgate/core`, live `GET /events` SSE on the dispatcher, and scoped `read` / `control` API tokens (legacy `paperclip.sharedSecret` keeps full access) (#120).
- **Paperclip `issue_disposition_repair` / `scheduled_retry` wakes** — classify them, dedupe onto the covering deferral while held, dispatch when a local path is open, and document §4 response semantics (#121, closes #60).

### Changed

- **Experimental `ebbgate admit` fail-closed hardening** — clearer `--help` / CLI experimental marking, stricter fail-closed parsing, and tighter tests for malformed input, exit codes, and JSON output against the current paperclip#17402 contract (still unmerged) (#119, #57).

## [0.1.2] - 2026-12-12

Built-in SQLite: the deferred queue uses Node's `node:sqlite`, so plain `npx ebbgate` works on npm 12 without install scripts or ABI rebuilds. Published as `latest` on npm with SLSA v1 provenance.

### Changed

- **Replace `better-sqlite3` with Node's built-in `node:sqlite`** — thin sync facade over `DatabaseSync` in `packages/dispatcher/src/db/` (prepare / exec / close, pragma, nested transactions, WAL + `synchronous=FULL` + `busy_timeout`); drop the native addon and its types from dispatcher + CLI; no install scripts or Node ABI rebuilds for `npx` on npm 11 and npm 12+ (#58, #107).
- **Node 22 ExperimentalWarning** for `node:sqlite` is suppressed at load so CLI stderr stays clean on Node 22 and 24.
- **Docs / engines** — getting started and troubleshooting describe the built-in path; engines stay `^22.16.0 || >=24` (the versions that ship `node:sqlite`).

### Verified

Post-publish smoke on macOS (`arm64`, Darwin 25.6.0), Node `v24.17.0`, npm `12.1.0` — plain `npx`, no `--allow-scripts` (#50):

- Cold `npx -y ebbgate@0.1.2 demo` (fresh npm cache): exit `0` in **10.01s**, zero native build errors or warnings.
- `npx -y ebbgate@0.1.2 try --echo` + `task add`: exit `0` in **3.03s** (`RUN_LOCAL`, HTTP 200 completed).
- Fresh `npm install ebbgate@0.1.2` + `npm audit signatures`: 21 packages in **336ms**, 21 verified registry signatures, 6 verified attestations (including SLSA v1 provenance on `ebbgate@0.1.2`).

## [0.1.1] - 2026-12-12

npm package polish: Homepage points at the docs site, and the packaged README is clearer for npmjs.com visitors.

### Changed

- **`homepage`** in `packages/cli/package.json` is `https://patilswapnilv.github.io/ebbgate/` so npm's Homepage link opens the VitePress docs instead of duplicating the Repository/GitHub link.
- **README above the fold** — npm version and Docs badges beside CI and License; a short product overview; `npx ebbgate demo` / `npx ebbgate try` quick-try table; and a docs table for getting started, architecture, policy, privacy guarantee, security, and troubleshooting.
- **`scripts/npm-readme.mjs`** — relative `docs/*.md` links in the packed README rewrite to the live docs site (`homepage`); images and GIFs still use `raw.githubusercontent.com` at the release tag so they render on npmjs.com; other relative files stay on GitHub at `v<version>`.
- **Status claims** — `AGENTS.md` and `.cursor/rules/ebbgate.mdc` no longer say v0.1.0 is unreleased; they match npm (`ebbgate@0.1.0` published, `v0.1.1` on `develop`, `develop` as the default branch) (#25, #43).

## [0.1.0] - 2026-12-11

First usable release: M1–M5 from `BUILD_SPEC.md`.

### Added

- **Docs site (VitePress)** — VitePress over `docs/` with home page, sidebar (Getting Started / Concepts / Operations / Reference), local search, and `base: '/ebbgate/'` for GitHub Pages at https://patilswapnilv.github.io/ebbgate/. Workflow `.github/workflows/docs.yml` builds and deploys on pushes to `main` (and `workflow_dispatch`). Extra VHS tapes/GIFs: `try-handover`, `setup-doctor`, `explainability` (plus helpers under `docs/scripts/`).
- **Core + policy (M1)** — `@ebbgate/core`: YAML policy loader, first-match routing rules, privacy tiers (`private`, `internal`, `public`), unknown agents treated as private, private→cloud rejected at load time and at runtime, property tests for the privacy invariants.
- **Dispatcher (M2)** — `@ebbgate/dispatcher`: Paperclip `http` adapter endpoint (`/run`), presence endpoint, local / cloud / defer routing, SQLite deferred queue that drains when the node returns, constant-time token checks, log redaction, bounded forwards, crash-safe dispatch.
- **Presence agent (M3)** — `@ebbgate/agent`: macOS daemon reporting available / busy / offline (idle, battery, RAM, Ollama, limits collectors), `busy` CLI, runner shim, launchd install with per-node token env files; SwiftBar plugin under `plugins/swiftbar`.
- **CLI + compose (M4)** — `@ebbgate/cli`: `ebbgate init` wizard (never overwrites without `--force`), `agent install`, `runner`; Docker Compose quickstart in `examples/compose` (dispatcher + LiteLLM, local-first model aliases).
- **Docs + demo logging (M5)** — README, `docs/architecture.md`, `docs/policy.md`, `docs/security.md`, `docs/why-not-litellm-fallbacks.md`; `EG_DEMO=1` plain-text decision blocks.

- **`ebbgate demo`** — zero-setup simulation (real dispatcher in-process, fake Paperclip and runners): local routing, cloud for non-private work, a private task deferred while offline and drained on return (**~7 s measured** once built; live pacing still uses short step delays).
- **npm package `ebbgate`** — publishable CLI bundling the workspace packages; changesets; tag/manual Release workflow publishes via npm Trusted Publishing (OIDC + provenance; no long-lived `NPM_TOKEN` in the workflow); macOS CI job. Owner must configure the trusted publisher on npmjs.com for `patilswapnilv/ebbgate` + workflow `release.yml`, then delete any leftover `NPM_TOKEN` secret (#45).
- **GitHub Release on tag** — after a successful npm publish from a `v*` tag, the Release workflow creates the matching GitHub Release with that version's CHANGELOG section as notes and the packed `ebbgate-*.tgz` attached (#47).

- **`ebbgate admit`** — admission probe for Paperclip's proposed per-environment `admissionCommand` (paperclip#17402): exit 0 admits, non-zero refuses; private + node offline refuses everywhere so Paperclip holds the run; fails closed on any error or timeout. Backed by a read-only dispatcher `POST /admit` and `decideAdmission()` in `@ebbgate/core`. Docs: `docs/paperclip-admission.md`.
- **Tested privacy guarantee** — adversarial `pnpm test:privacy` suite (unknown agents, spoofed payloads, broken policy files, stale or skewed heartbeats, crashes mid-route, concurrency, fuzzing) plus `pnpm test:privacy:mutants`, which removes each of the 12 privacy defences in turn and checks a test fails. Fixes found by it: unrecognised tiers fail closed to private (`mayRunInCloud`), prototype-safe node lookups, and cloud forwards no longer carry the dispatcher's shared secret. Docs: `docs/privacy-guarantee.md`.
- **Durable defer queue** — crash-safe wake claims (leases, reclaimed at startup and when they expire), one idempotency key per task with dedupe of re-submitted runs at `/run`, bounded retries with exponential backoff, a `dead` state with the last error recorded, per-task TTL (`agents.<id>.deferTtlHours`) with a recorded terminal reason, graceful shutdown that releases claims, WAL + `synchronous=FULL` + `busy_timeout`. New `queue:` config section and migration `005_durable_queue.sql`. Docs: `docs/durable-queue.md`.
- **Explainable decisions** — every `decide()` / `decideAdmission()` result carries `why`: a stable reason code plus a short sentence (e.g. `HELD_PRIVATE_MAC_OFFLINE`: "held because it's private and your Mac is offline"), with tier, presence and matched rule. Append-only `decision_audit` table (no payloads; retention via optional `audit.retentionDays` / `audit.maxRows`); `GET /status` lists why each waiting task waits; new `GET /decisions`; `ebbgate status [--json]`, `ebbgate why <taskId>`, `ebbgate decisions`; SwiftBar shows held count and top reason. Docs: `docs/explainability.md`.
- **Five-minute setup** — `ebbgate init` writes secure defaults (every agent private, no cloud unless configured, secrets in a mode-600 `.env` and never printed; `--force` keeps existing secrets), `ebbgate doctor` checks Node, config, secrets-file permissions, dispatcher reachability and auth, presence heartbeat, runner shim `/healthz`, OpenClaw gateway reachability, Ollama, cloud runner, SQLite and Paperclip with a fix hint per check, `--json`, and a non-zero exit on failure, and one-command launchd install for the presence agent (`ebbgate agent install` infers the node from a one-node config). `cloud:` is now optional; without it, rules may not use `cloud`.
- **`ebbgate serve`** — start the dispatcher in one command from the folder with `ebbgate.yaml` (loads `.env` beside it; `--config` / `--env` for other paths), print its listen and `/run` URLs, and shut down cleanly on SIGINT/SIGTERM. `ebbgate agent install` defaults the dispatcher URL to `server.publicUrl` from the config; `ebbgate doctor` and `ebbgate init` point at `ebbgate serve`.
- **A working local model from `init`** — if Ollama isn't reachable, `ebbgate init` explains why it's needed and offers to install it (`brew install ollama` on macOS, the download link without Homebrew, the official install script on Linux only after an interactive yes), starts it, and offers to pull a small default model (`llama3.2`, or `--model NAME`). The model is recorded under a new optional `local:` section in `ebbgate.yaml` and used for every local LiteLLM alias (`private-fast`, `private-smart`, `internal-smart`). `--yes` accepts, `--no-ollama` skips, and non-interactive runs skip with a message. `ebbgate doctor` gives the same platform-specific hints and warns when the configured model isn't pulled.
- **`ebbgate serve --with-runner`** — dispatcher and runner shim in one process for one-machine setups, with a warning when no OpenClaw gateway answers; human-readable logs in a terminal, JSON when piped or with `--json-logs` (#35).
- **Basic cross-platform presence** — `agent run` infers the node from a one-node config on every OS (no hand-set `EBBGATE_NODE`); `serve --with-agent` runs presence in-process; `status` says `mode-only` on non-macOS; docs cover a manual Linux systemd unit (no full installer yet) (#33).
- **`ebbgate task add "<text>"`** — submit a task the way Paperclip's `http` adapter does (secret from `./.env`, never argv) and print the routing decision and the outcome; `--agent`, `--label`, `--dispatcher` (#31).
- **`ebbgate try`** — one-command playground (no config, no Paperclip, no OpenClaw): real dispatcher on loopback, mock Paperclip (demo fake), local runner (Ollama when available, else a labelled echo), cloud echo for non-private work, and in-process presence on any OS. Prints the next `task add` / `status` commands; secrets stay in a mode-600 env file. Private-never-cloud property tests cover it; CI asserts a completed task in under five minutes (#30).
- **`ebbgate away` / `back`** — in playground mode, mark the node offline immediately (no 90 s wait) and clear the override so the deferred queue drains; not available against a production dispatcher without `--allow-production` and `EG_DEMO=1` (#28).
- **`ebbgate connect paperclip`** — with consent (`--yes` or interactive confirm): verify the allowlist via Paperclip's `test-environment` API, hire or patch the `http` agent (documented endpoints only), create a sample issue, and report the dispatch; prints the manual curl / allowlist steps when the API is not permitted (#32).
- **From-zero getting started guide** — `docs/getting-started.md` and a short README Prerequisites block: Node, Ollama, Paperclip (including how to get `PAPERCLIP_API_KEY` and point the `http` adapter at Ebbgate), and honest time estimates.
- **Troubleshooting guide** — `docs/troubleshooting.md` lists each onboarding-audit §3 error string with its cause and fix; `ebbgate doctor` points at it when anything fails or warns (#40).
- **Reproducible demo GIF** — `docs/demo.tape` (vhs) records `pnpm ebbgate demo` into `docs/demo.gif`; the README embeds it with alt text (#38).
- **Onboarding end-to-end CI** — ubuntu + macOS job packs the npm tarball, installs it, then times `demo`, `try` + `task add`, and `init --yes` + `doctor`, failing if any stage exceeds its budget (#36).

### Changed

- **Smart, platform-aware `init`** — shows a detection summary first (Ollama + installed models, Paperclip version, deployment mode and key validity, OS presence method), asks only what wasn't detected, uses Linux/macOS wording, defaults the Linux remote Ollama installer to No (D11), defaults the model to an installed one when present, and lists runner + OpenClaw gateway in the next steps (#29).
- Paperclip http adapter setup uses a company `secret_ref` for
  `headers.Authorization` instead of a plaintext Bearer header (Paperclip echoes
  `adapterConfig.headers` on agent GET). `ebbgate connect paperclip` creates (or
  rotates) the company secret then hires/patches with the binding; fixtures, CLI
  helpers, `init` summary, and getting-started / compose docs updated (#61).

### Fixed

- README above the fold: one-liner, demo GIF (`docs/demo.gif` / `docs/demo.tape`), `npx ebbgate demo` then `npx ebbgate try`, measured times (~7 s demo; try under five minutes), OS support matrix, and a Status box that says **v0.1.0 in preparation — not published to npm yet**. Getting-started times match the onboarding audit (Paperclip onboard **~1–2 min** / 71 s measured; Ollama model download **untimed**). `ebbgate admit` marked experimental while paperclip#17402 is unmerged (#37, #38, #39).
- The Release workflow publishes only from a `v*` **tag push** whose commit is reachable from `main` (`github.event_name == 'push'` and the tag prefix); `workflow_dispatch` on a tag ref stays dry-run only. It checks the package version on every run, runs `npm publish --dry-run` plus a pack-contents check, smoke-tests the tarball (`demo`, `init --yes`, `doctor --json`, `serve` start/stop, and async `try` start/stop), and verifies on ubuntu/macOS × Node 22/24 (#46, #103).
- Copilot review on the develop→main release PR (#103): Paperclip http adapter `timeoutMs` follows `server.runnerTimeoutMs` plus a margin; CLI-origin deferred tasks resume by replaying the stored payload; `/healthz` advertises `playground` only for `ebbgate try` (not EG_DEMO alone); duplicate deferral run ids are stored as durable aliases; run-outcome prefix match no longer uses unescaped SQL `LIKE`; release tarball smoke handles long-lived `try`; VHS doctor prep no longer `fuser -k`s unrelated listeners; connect manual curl bodies expand env at runtime; connect dispatch matching uses public audit `issueId` / string `decision`; `agent run --node` / `EBBGATE_NODE` work for multi-node setups; doctor probes runner `/healthz` on the origin; `ebbgate try` re-submits held tasks after a mock Paperclip wake.
- Generated `litellm.config.yaml` uses only the model `ebbgate init` pulled (default `llama3.2`, or `--model`) for `private-fast`, `private-smart`, and `internal-smart`, instead of hardcoding an unpulled `llama3.1` (#65).
- `ebbgate status` / `why` / `decisions` read `EG_PAPERCLIP_SECRET` from `./.env` like `serve` (environment still wins; `--env` / `--secret-file` supported) and exit non-zero on error. `why` shows the run outcome (`completed`/`failed` + HTTP status); waking/retrying tasks show attempt count, next attempt and last error class (#34).
- Interactive `ebbgate init` no longer crashes when an optional prompt is left blank, and no longer echoes `undefined` for a blank Paperclip company id (#18).
- `GET` / `HEAD /run` answer `405` with `Allow: POST`, so Paperclip's `http` adapter "Test Environment" probe passes and a new agent can leave `verifying` (#19).
- The runner shim forwards `Idempotency-Key` to the gateway (#21).
- A second `/run` for an issue that already has a pending or waking deferral is acked `202` and linked to the existing row instead of queuing again, so the drain wakes once per issue (#22).
- A better-sqlite3 load failure, such as an ABI mismatch after switching Node versions, is reported in one line with the command that fixes it (#23).
- `ebbgate serve` starts without `PAPERCLIP_API_KEY` (with a warning): deferrals are still queued, and issue comments and wakes are skipped with a recorded reason until a key is set; `ebbgate doctor` warns instead of failing (#20).
- `ebbgate doctor` checks the runner shim and OpenClaw gateway (so a green doctor cannot hide local 502s), and validates `PAPERCLIP_API_KEY` against an authenticated Paperclip endpoint instead of `/api/health`, which ignores auth (#24).
- The runner shim's forward to the gateway is bounded by a timeout (default 10 minutes, like the dispatcher's `runnerTimeoutMs`; `EBBGATE_RUNNER_TIMEOUT_MS`) and answers 504 when it expires (#35).
- The npm package ships the SwiftBar plugin, and its `package.json` no longer lists the private `@ebbgate/*` packages or the source-only `ebbgate-source` export condition (#48).
- The README in the npm package links to the docs on GitHub at the release tag instead of relative paths that npmjs.com cannot resolve (#42).

### Known gaps

- `ebbgate admit` is **experimental** (decision D9): it targets an unmerged Paperclip PR (paperclipai/paperclip#17402, still open as of 13 Dec 2026), and Paperclip passes no run context to admission commands yet (`stdio: "ignore"`, static argv). Re-check the upstream contract when #17402 merges (#57).
- The Paperclip integration was verified against Paperclip 2026.1207.0 (wake body, allowlist, adapter test, wake and comment with a board token); details still marked `TODO(verify-paperclip)` (label response shapes, wake idempotency, the OpenClaw path, nested `headers.Authorization` `secret_ref` resolution on wakes) are untested. Paperclip wakes omit issue labels; `/run` fetches them when `match.label` rules are configured (#26, #59).

[0.2.0]: https://github.com/patilswapnilv/ebbgate/releases/tag/v0.2.0
[0.1.3]: https://github.com/patilswapnilv/ebbgate/releases/tag/v0.1.3
[0.1.2]: https://github.com/patilswapnilv/ebbgate/releases/tag/v0.1.2
[0.1.1]: https://github.com/patilswapnilv/ebbgate/releases/tag/v0.1.1
[0.1.0]: https://github.com/patilswapnilv/ebbgate/releases/tag/v0.1.0
