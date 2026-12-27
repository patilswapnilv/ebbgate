# Troubleshooting

Exact error strings from the v0.1.0 onboarding audit (§3 timed walkthrough), plus the doctor / serve / init / runner messages you still hit on current `develop`. Each entry quotes the string as printed, then the cause and the fix. `ebbgate doctor` points here when anything fails or warns.

Run `ebbgate doctor` first. It never prints secret values. For safe automatic repairs (tighten `.env` to mode `600`, create a missing SQLite parent directory), use `ebbgate doctor --fix`. Plain `doctor` stays read-only.

## npm / install

### `npm error 404 Not Found - GET https://registry.npmjs.org/ebbgate - Not found`

**Cause:** A stale npm cache, a typo in the package name, or a registry mirror that has not synced `ebbgate` yet. The package is published as [`ebbgate`](https://www.npmjs.com/package/ebbgate) (audit F1 originally hit this before v0.1.0).

**Fix:** Confirm the name and clear the cache, then retry:

```bash
npm view ebbgate version
npm cache clean --force
npx ebbgate demo
```

From a checkout instead: `git clone https://github.com/patilswapnilv/ebbgate.git && cd ebbgate && pnpm install && pnpm build && pnpm ebbgate demo`. Or install a packed tarball: `pnpm --filter ebbgate pack` then `npm install ./ebbgate-*.tgz`.

---

### `npm warn install-scripts: better-sqlite3 …` / ABI `NODE_MODULE_VERSION` errors (pre-`node:sqlite`)

Raw form the v0.1.0 onboarding audit also saw:

```text
better_sqlite3.node was compiled against a different Node.js version using NODE_MODULE_VERSION 127. This version of Node.js requires NODE_MODULE_VERSION 137.
```

**Cause:** Older `ebbgate` releases depended on the native `better-sqlite3` addon. npm 12 blocks install scripts by default (so the addon never builds), and switching Node majors could leave a stale ABI in the `npx` cache (audit F11 / B6). Current Ebbgate uses Node's built-in `node:sqlite` instead — no install scripts, no rebuild.

**Fix:** Upgrade to **`ebbgate@0.1.2` or newer** (`npx -y ebbgate@0.2.0 …` / `@latest`), which uses built-in `node:sqlite` and needs no install scripts. Prefer one Node major (Paperclip needs 24.11+) for Ebbgate and Paperclip together. If you are still on a pre-migration build and see `NODE_MODULE_VERSION`, clear the npx cache (`rm -rf "$(npm config get cache)/_npx"`) only after upgrading; rebuilds of `better-sqlite3` are no longer part of the supported path.

---

## `ebbgate init`

### `Cannot read properties of undefined (reading 'trim')`

**Cause:** Interactive `init` used to crash when you pressed Enter on optional prompts (cloud runner URL, non-private agents). Audit F2 / B1. Exit 1, no files written; a space at the company-id prompt could also echo the literal `undefined`.

**Fix:** Fixed on current builds. Press Enter through every optional prompt, or use `ebbgate init --yes`. If you still see this, upgrade past the B1 fix.

---

## `ebbgate serve` / config

### `Invalid Ebbgate config: - paperclip.apiKey: environment variable PAPERCLIP_API_KEY is not set`

**Cause:** Older builds hard-required `PAPERCLIP_API_KEY` even though `init` called the key optional (audit F3 / B3).

**Fix:** Current `ebbgate serve` starts without the key and prints a WARN instead (see next). Add a real board token when you want comments and wakes:

```bash
# in .env next to ebbgate.yaml
PAPERCLIP_API_KEY=<token from: npx paperclipai token board create --name ebbgate-dispatcher>
```

Then restart `ebbgate serve`. Unset a placeholder key in the shell before minting a token, or Paperclip returns `API error 401: Agent token did not verify`.

---

### `PAPERCLIP_API_KEY is not set: deferred tasks are still queued, but issue comments, labels and wakes are skipped until you set it and restart`

**Cause:** Degraded mode (B3). Deferrals still persist (privacy invariant); Paperclip API calls wait for a key.

**Fix:** Same as above — put a valid `PAPERCLIP_API_KEY` in `.env` and restart. Doctor reports this as a WARN, not a FAIL.

---

### `no ebbgate.yaml in this directory; run \`ebbgate init\` or pass --config`

**Cause:** `serve` / doctor were started outside the folder with the config.

**Fix:** `cd` to the folder where you ran `init`, or pass `--config /path/to/ebbgate.yaml` (and `--env` if the secrets file is elsewhere).

---

## `ebbgate doctor`

Doctor prints `PASS` / `WARN` / `FAIL` with a `fix:` line under each problem. The strings below are the check **messages** (and common substrings).

### `no ebbgate.yaml in this directory` / `… needs EG_PAPERCLIP_SECRET, …`

**Cause:** Missing config or unset `${VARS}` referenced by `ebbgate.yaml`.

**Fix:** `ebbgate init`, or add the named variables to `.env` (mode 600). Doctor never prints the values.

---

### `… is readable by other users (mode …)`

**Cause:** `.env` is group/world-readable.

**Fix:** `ebbgate doctor --fix` (chmod `600`), or `chmod 600 .env` (or the path doctor names).

---

### `… does not exist yet` (SQLite queue parent directory)

**Cause:** The parent folder for `EBBGATE_DB` (default `./data/ebbgate.db`) is missing. Plain `doctor` does not create directories.

**Fix:** `ebbgate doctor --fix` (creates the parent with mode `0700`), or `mkdir -p` that path. `ebbgate init` creates `./data` for the default layout; `ebbgate serve` also creates the parent when it opens the database.

---

### `http://127.0.0.1:8790 not reachable (ECONNREFUSED)` (Dispatcher)

**Cause:** The dispatcher is not running, or `server.publicUrl` / `EBBGATE_DISPATCHER_URL` points elsewhere.

**Fix:** In the folder with `ebbgate.yaml`:

```bash
ebbgate serve
# one machine: ebbgate serve --with-runner
```

Then re-run `ebbgate doctor`.

---

### `the running dispatcher rejects EG_PAPERCLIP_SECRET from .env`

**Cause:** The secret in `.env` does not match the process that started `serve`.

**Fix:** Restart `ebbgate serve` from this folder so it loads the same `.env`, or copy the dispatcher’s `EG_PAPERCLIP_SECRET` into this file.

---

### `PAPERCLIP_API_KEY not configured: …` / `… not reachable (…)`

**Cause:** No key, unreachable `paperclip.apiUrl`, or (before B7) a placeholder key that only hit `/api/health`.

**Fix:** Start Paperclip, set `paperclip.apiUrl`, and put a valid board token in `.env`. When doctor checks an authenticated endpoint, a `401` means rotate the token (board tokens expire after 30 days).

---

### Ollama: `… not reachable (…); local runs need a local model`

**Cause:** Nothing answers at `local.ollamaUrl` / `EBBGATE_OLLAMA_URL` (default `http://127.0.0.1:11434`). Doctor distinguishes **installed but not running** (binary/`Ollama.app` found) from **not installed**.

**Fix:** If installed: start Ollama (`ollama serve`, or the app / `brew services start ollama` on macOS). If not installed: follow doctor’s platform hint, or `ebbgate init --force` (secrets are kept). `doctor --fix` never starts services (unsafe); it prints the start command instead. Presence and LiteLLM aliases use Ollama; the dispatch path itself does not call it (except the optional 1-token smoke in `init` / `doctor`, opt out with `--skip-smoke`).

---

## Presence / agent / status

### `ebbgate agent install --systemd is only supported on Linux`

**Cause:** `--systemd` selects the Linux user-unit installer; macOS uses launchd and Windows uses Task Scheduler.

**Fix:** On Linux run `ebbgate agent install` or `ebbgate agent install --systemd`. On macOS omit `--systemd` (or use `ebbgate agent install` for launchd). On Windows use `ebbgate agent install` or `ebbgate agent install --schtasks`.

---

### `ebbgate agent install --schtasks is only supported on Windows`

**Cause:** `--schtasks` selects the Windows Task Scheduler installer.

**Fix:** On Windows run `ebbgate agent install` or `ebbgate agent install --schtasks`. On macOS/Linux omit `--schtasks`.

---

### `wrote …/ebbgate-agent.cmd but schtasks was not found` / Task Scheduler errors

**Cause:** `schtasks` is missing from `PATH`, or the current user cannot register a logon task. The wrapper `.cmd` is still written under `%USERPROFILE%\.ebbgate\`.

**Fix:** Ensure Task Scheduler / `schtasks` is available (standard on Windows), re-run `ebbgate agent install --schtasks`, or skip the task: `ebbgate agent run` / `ebbgate serve --with-agent`.

---

### `wrote …/ebbgate-agent.service but could not enable the systemd user service` / `Failed to connect to bus`

**Cause:** No systemd user session (headless SSH, container, or linger disabled). The unit file is still on disk under `$XDG_CONFIG_HOME/systemd/user/` (default `~/.config/systemd/user/`).

**Fix:**

```bash
loginctl enable-linger "$USER"
systemctl --user daemon-reload
systemctl --user enable --now ebbgate-agent.service
```

Or skip the service: `ebbgate agent run` / `ebbgate serve --with-agent`.

---

### `collectors: mode-only (loginctl unavailable…)` on Linux

**Cause:** No `systemd-logind` session (or `loginctl` / `upower` missing). Presence still heartbeats; idle/battery stay at safe defaults (0 / AC).

**Fix:** Run on a desktop/session with logind, install `upower` (or rely on `/sys/class/power_supply`), or drive state with `ebbgate busy on|off|auto`.

---

### `collectors: mode-only (Win32 idle unavailable…)` on Windows

**Cause:** No interactive desktop (Session 0 / headless / CI), or PowerShell / CIM probes failed. Presence still heartbeats; idle/battery stay at safe defaults (0 / AC).

**Fix:** Run under an interactive user session, or drive state with `ebbgate busy on|off|auto`.

---

### `set EBBGATE_NODE or write ~/.ebbgate/node (ebbgate agent install --node <id>)`

**Cause:** No node id in the environment or `~/.ebbgate/node` when the config has several nodes (or none yet).

**Fix:** `export EBBGATE_NODE=<id>` (or write that id to `~/.ebbgate/node`). `ebbgate agent install --node <id>` (macOS launchd, Linux `--systemd`, or Windows `--schtasks`) does both.

---

### `runtime: Error: set EBBGATE_NODE or write ~/.ebbgate/node …` (from `ebbgate status`)

**Cause:** Audit F8: `status` / `why` / `decisions` without a node id (and historically without reading `./.env` the way `serve` / `doctor` do) print an agent-side error and can still exit 0.

**Fix:** Export `EG_PAPERCLIP_SECRET` (and `EBBGATE_NODE` when needed) from `.env`, or run from a setup that loads them. Prefer `ebbgate doctor` for setup health.

---

## Local runs (runner shim + gateway)

### `{"error":"local runner unreachable"}` (HTTP 502)

**Cause:** The dispatcher forwarded a local run to `nodes.<id>.runner` (default `http://127.0.0.1:8787`) and nothing answered. Init’s “next steps” used to omit the shim (audit F5).

**Fix:** Start the shim:

```bash
ebbgate runner
# or on one machine:
ebbgate serve --with-runner
```

See [What actually runs a task](./architecture.md#what-actually-runs-a-task).

---

### `{"error":"gateway unreachable"}` (HTTP 502)

**Cause:** The runner shim is up, but the agent runtime behind it is not. Default forward target is `http://127.0.0.1:18789/paperclip` (OpenClaw). Audit F5 / D6.

**Fix:** Start OpenClaw (or another runtime that accepts Paperclip’s `http` adapter body), or point the shim elsewhere:

```bash
export EBBGATE_GATEWAY_URL=http://127.0.0.1:18789/paperclip
ebbgate serve --with-runner --gateway "$EBBGATE_GATEWAY_URL"
```

`serve --with-runner` also warns: `warning: no OpenClaw gateway answers at … local runs fail with 502 until it is up`.

---

### `ebbgate runner: forward failed: TypeError: fetch failed`

**Cause:** Same as gateway unreachable — the shim’s fetch to the gateway failed (connection refused / DNS / etc.).

**Fix:** Same as gateway unreachable. Confirm something listens on the gateway URL (`curl -I` is enough; any HTTP response counts as reachable for the serve probe).

---

### `{"error":"gateway timeout"}` (HTTP 504)

**Cause:** The gateway accepted the connection but did not finish within the shim timeout (`EBBGATE_RUNNER_TIMEOUT_MS`, default matches the dispatcher’s `runnerTimeoutMs`, 10 minutes).

**Fix:** Check the agent runtime logs; raise the timeout only if the run is legitimately long.

---

## Paperclip adapter

### `Endpoint probe returned HTTP 404`

**Cause:** Paperclip’s “Test Environment” sends `HEAD` to the adapter URL. Older Ebbgate answered `/run` with 404 for non-POST (audit F4 / B2), so agents stayed `paused` / `verifying`.

**Fix:** Current builds answer `HEAD` / `GET /run` with `405 Method Not Allowed` and `Allow: POST`. Upgrade, ensure the adapter URL ends in `/run`, allowlist the loopback origin in Paperclip, restart Paperclip, then click **Test Environment** again. Details: [Getting started → Run the adapter test](./getting-started.md#run-the-adapter-test).

---

### `Execution configuration check failed. The execution test did not pass.`

**Cause:** Paperclip’s adapter verification failed (404 above, allowlist miss, or dispatcher down).

**Fix:** Dispatcher up (`ebbgate serve`), allowlist set, URL exactly `…/run`, then re-test. A pass looks like `Endpoint responded to a HEAD probe`.

---

### `API error 401` / `Agent token did not verify` / silent `paperclip defer annotations failed`

**Cause:** Invalid or expired `PAPERCLIP_API_KEY` (board tokens expire in ~30 days), or a placeholder key left in the shell when minting a new one (audit F10).

**Fix:** Mint a fresh board token with the placeholder unset, replace `PAPERCLIP_API_KEY` in `.env`, restart `ebbgate serve`. Doctor should FAIL (not PASS) on a bad key once the authenticated check is in place (B7).

---

## Queue / drain

### Paperclip shows a deferred run as succeeded, then sends `issue_disposition_repair`

**Cause:** Paperclip 2026.1207.0 treats any `/run` 2xx as success and ignores the body. Ebbgate's deferred `202` therefore looks like a finished run with no disposition, so recovery schedules `issue_disposition_repair` (sometimes after a `scheduled_retry` delay).

**Fix:** None required on the Paperclip board for a normal hold. Ebbgate links those recovery wakes to the covering deferral (`202 { duplicate: true, wake: { class: "issue_disposition_repair", … } }`) while the node is away, and dispatches them when a local path is open. Check `ebbgate status` / `ebbgate why <runId>` for the `HELD_*` reason. See [response semantics](./getting-started.md#response-semantics-4-and-post-202-recovery-wakes).

### `wakeAgent failed; will retry` (log)

**Cause:** Drain tried to wake Paperclip (node back online) and the API call failed — often no/invalid key, or Paperclip down. `status` can still show a stale hold reason (`HELD_PRIVATE_MAC_OFFLINE`) while wakes fail (audit F9).

**Fix:** Fix Paperclip reachability and `PAPERCLIP_API_KEY`, restart `serve`, wait for backoff. After `queue.maxAttempts` the row is dead-lettered with `last_error`. See [durable queue](./durable-queue.md).

---

## Quick map: doctor check → this page

| Doctor check id   | Typical message fragment                                            | Section                             |
| ----------------- | ------------------------------------------------------------------- | ----------------------------------- |
| `config`          | `no ebbgate.yaml` / `needs …`                                       | doctor                              |
| `secrets`         | `readable by other users`                                           | doctor                              |
| `dispatcher`      | `not reachable (ECONNREFUSED)`                                      | doctor                              |
| `dispatcher-auth` | `rejects EG_PAPERCLIP_SECRET`                                       | doctor                              |
| `ollama`          | `not reachable` / `installed but not running` / `is not pulled`     | doctor                              |
| `lmstudio`        | `installed but not running`                                         | doctor                              |
| `litellm`         | `installed but not running`                                         | doctor                              |
| `smoke-*`         | `1-token` / `rejected credentials` / `timed out` / `Skipping smoke` | doctor (`--skip-smoke` to opt out)  |
| `paperclip`       | `PAPERCLIP_API_KEY not configured` / unreachable                    | doctor                              |
| `sqlite`          | `does not exist yet` / `is not writable` / `not a SQLite database`  | doctor (`--fix` for missing parent) |
| (legacy install)  | `install-scripts` / `NODE_MODULE_VERSION` (old)                     | npm                                 |
| (serve WARN)      | `PAPERCLIP_API_KEY is not set`                                      | serve                               |
| (HTTP 502)        | `local runner unreachable` / `gateway unreachable`                  | local runs                          |
