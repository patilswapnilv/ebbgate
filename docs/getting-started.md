# Getting started

This is the from-zero path: a machine with none of the stack installed, through to a working Ebbgate setup in front of Paperclip.

**Honest time (from the onboarding audit):** not five minutes from a blank machine. `npx paperclipai onboard --yes` took **71 seconds (~1–2 min)** on the audit machine. The Ollama **model download was not timed** and is usually the longest step (a few GB, bandwidth-bound). With Node already installed and a model already pulled, Ebbgate itself is about five minutes. Steps below are marked **macOS**, **Linux**, or both where the path differs.

If you only want to see what Ebbgate does, skip this page and run the playground or the demo. Neither needs Paperclip, OpenClaw, a config file, or API keys. `npx ebbgate demo` finishes in **about 7 seconds** (measured; the README's old "60 seconds" line was a pacing budget, not wall-clock). CI asserts a completed `ebbgate try` task in **under five minutes**. Hosted docs: [https://patilswapnilv.github.io/ebbgate/](https://patilswapnilv.github.io/ebbgate/).

This page is the **`v0.1.x` (presence-only)** install path. For the proposed **`v0.2.0` two-axis** design (intensity × capability), see [Two-axis routing](./two-axis-routing.md); from a clone you can preview it with `node examples/orchestra/orchestra.mjs` (simulated runners, no Paperclip).

```bash
# playground: real dispatcher on loopback; submit a task with the printed next command
npx ebbgate try
# in another terminal (paths come from the try output):
#   ebbgate task add "say hello" --dispatcher http://127.0.0.1:PORT --env /path/to/.env
#   ebbgate away / back / status  — live handover + private deferral

# or the scripted routing story (~7 s measured):
npx ebbgate demo
```

`ebbgate try` uses Ollama when it is already running, otherwise a labelled echo runner. Presence is in-process (any OS). Secrets stay in a mode-600 env file and are never printed.

![ebbgate try: away, private deferral with HELD_PRIVATE_MAC_OFFLINE, then back drains the queue](./try-handover.gif)

## Before you start: install Paperclip

Ebbgate is a presence-aware router for [Paperclip](https://paperclip.ing) agent tasks. It does not replace Paperclip. Install and run Paperclip first, then come back here. **macOS / Linux.**

**Tested with Paperclip 2026.1207.0** (`npx paperclipai onboard --yes`, `local_trusted` mode on loopback; onboard measured at 71 s). The Paperclip steps on this page that say "verified" were run against that version; newer versions may differ.

For a reproducible Docker stack with that same pinned image and a seeded demo company (M4 acceptance), see [Compose M4 stack](./compose-m4.md) (`examples/compose`).

Follow Paperclip's own docs — do not invent commands, and if a step below is marked `TODO(verify-paperclip)`, treat the official page as the source of truth:

- [Installation (local or self-hosted)](https://docs.paperclip.ing/guides/getting-started/installation/)
- [Installing the CLI](https://docs.paperclip.ing/reference/cli/installation/)
- [Create your first company](https://docs.paperclip.ing/guides/getting-started/your-first-company/)
- Repo and alternate install methods: [paperclipai/paperclip](https://github.com/paperclipai/paperclip), including [`doc/INSTALLING.md`](https://github.com/paperclipai/paperclip/blob/HEAD/doc/INSTALLING.md)

### Node.js 24.11 or newer

Paperclip requires **Node.js 24.11.0 or newer**. Ebbgate needs Node **22.16+** or **24+** (for built-in `node:sqlite`), so one 24.11+ install covers both. Check first:

```bash
node --version   # must report v24.11.0 or higher
```

If you don't have that, download the LTS installer from [nodejs.org](https://nodejs.org) and run it, as the [Paperclip installation guide](https://docs.paperclip.ing/guides/getting-started/installation/) describes.

Install Node before you install or build Ebbgate. The deferred queue uses Node's built-in `node:sqlite` (no native addon or install scripts), so plain `npx -y ebbgate@0.1.3 demo` (or `@latest`) works on npm 11 and npm 12+ without `allowScripts` or `--allow-scripts` — verified post-publish for `0.1.2` on macOS npm 12 ([#50](https://github.com/patilswapnilv/ebbgate/issues/50)).

A managed `paperclipai` install refuses to run on an older Node. An `npx` install on Node 22 or 23 may print a warning and continue, but Paperclip's docs are explicit: that is not support — upgrade before you rely on it.

Paperclip's installation guide also has you install [pnpm](https://pnpm.io) (via Corepack). You only need pnpm for Ebbgate if you develop from a checkout; day-to-day use is `npx ebbgate …` or a global `npm i -g ebbgate`:

```bash
npm install -g corepack
corepack enable
corepack prepare pnpm@latest --activate
```

Those three lines are copied from Paperclip's installation guide.

### Install and start Paperclip

Do **not** run this with `sudo` or from a root/admin shell. The default setup starts embedded PostgreSQL, which refuses to run as an administrative user. Run it as your normal user.

The canonical first command, from the official installation and CLI docs:

```bash
npx paperclipai onboard --yes
```

That downloads Paperclip, writes config under `~/.paperclip/`, initialises an embedded database, and starts the server at [http://localhost:3100](http://localhost:3100). `--yes` accepts the Quickstart defaults; omit it if you want to customise deployment mode, database, or storage.

To start Paperclip again later (for example after a reboot):

```bash
npx paperclipai run
```

If you used `npx` for setup, keep using `npx paperclipai …` for later commands. The bare `paperclipai` binary is on your `PATH` only after a managed or global install.

For a longer-lived install you can update, roll back, and run as a background service, see the [managed install](https://docs.paperclip.ing/reference/cli/installation/) (`npx paperclipai install`, then `paperclipai onboard` and optionally `paperclipai service install`). There is also a checksummed bootstrap script documented in [`doc/INSTALLING.md`](https://github.com/paperclipai/paperclip/blob/HEAD/doc/INSTALLING.md).

### Create a company

Open [http://localhost:3100](http://localhost:3100) (Paperclip often opens it for you). You land in the setup wizard: name an organization, hire a first agent, and connect a model. That walkthrough is [Create your first company](https://docs.paperclip.ing/guides/getting-started/your-first-company/). In the app the container is labelled an "organization"; the rest of the docs still say "company".

## Prerequisites, in order

### 1. Node.js and pnpm — ~5 minutes · macOS / Linux

Install Node.js **24.11.0 or newer** and pnpm, as above. Ebbgate alone accepts Node 22.16+ or 24+, but you need 24.11+ for Paperclip. This step was not timed in the audit.

### 2. Ollama and a model — install is short; model download **untimed** · macOS / Linux

Ebbgate routes private and on-machine work to a local model runtime. [Ollama](https://ollama.com) is the default it checks for (`http://127.0.0.1:11434`).

Install Ollama from the official pages; do not improvise an installer. Paths differ by OS:

- Download: [ollama.com/download](https://ollama.com/download)
- **macOS:** [docs.ollama.com/macos](https://docs.ollama.com/macos) — mount the `.dmg` and drag Ollama into `/Applications`. On first start it can add the `ollama` CLI to `/usr/local/bin`.
- **Linux:** [docs.ollama.com/linux](https://docs.ollama.com/linux)

Then pull a model with the official CLI (`ollama pull <model>`). See the [Ollama quickstart](https://docs.ollama.com/quickstart) for current model names. Models are several GB. **The audit did not time the model download**; on a clean machine it is usually the longest step and depends on your link.

Or skip this step: `ebbgate init` offers to do it for you. On **macOS** it runs `brew install ollama && brew services start ollama` (or points you to the download page if you have no Homebrew); on **Linux** it runs the official install script, but only after you type yes yourself, never from `--yes`. It then pulls a small default model, `llama3.2` (about 2 GB; pick another with `--model NAME`), and records the Ollama URL and model in the `local:` section of `ebbgate.yaml`. `--yes` accepts the rest of the offer, `--no-ollama` skips it, and without a terminal (CI) nothing is installed unless you pass `--yes`.

`ebbgate doctor` later checks that Ollama is reachable and that the model from `ebbgate.yaml` is pulled.

### 3. Paperclip and an API key — onboard ~1–2 min (measured) · macOS / Linux

Complete [Before you start: install Paperclip](#before-you-start-install-paperclip) first: Node 24.11+, `npx paperclipai onboard --yes` (**71 s / ~1–2 min** in the audit), a company in the wizard, then mint an API key for Ebbgate. The company wizard and token mint are interactive and were not separately timed.

#### Get `PAPERCLIP_API_KEY`

Ebbgate's dispatcher calls back into the Paperclip API (to wake an agent, comment on an issue, or add a label when work is deferred). Put that credential in Ebbgate's `.env` as `PAPERCLIP_API_KEY`. It is **not** the same secret Paperclip will later send to Ebbgate's `/run` endpoint (that one is `EG_PAPERCLIP_SECRET`, generated by `ebbgate init`).

You can start without it: `ebbgate serve` then prints a `WARN` line, still queues deferred work, and skips the comments, labels and wakes until you add the key and restart. `ebbgate doctor` reports it as a warning.

The token string is shown **once** at creation time. There is no "show token again" command. Capture it immediately into `.env` (mode 600) or your secret store.

Official ways to mint one:

1. **Connect wizard** (interactive, fastest). From the [authentication docs](https://docs.paperclip.ing/reference/cli/authentication/):

   ```bash
   npx paperclipai connect
   ```

   The wizard health-checks the instance, logs you in, lets you pick a board or agent persona, mints a token, and prints shell exports, including `PAPERCLIP_API_KEY`. Copy that value.

2. **CLI token commands**, once you already have a working CLI login. From the [token reference](https://docs.paperclip.ing/reference/cli/token/):

   ```bash
   # Board token — full board authority on the instance
   npx paperclipai token board create --name ebbgate-dispatcher

   # Agent key — scoped to one company and one agent
   npx paperclipai token agent create --company-id <company-id> --agent <agent> --name ebbgate
   ```

3. **In the Paperclip UI**, for an agent key: open any of the agent's pages and change the last part of the address to `api-keys` (for example `…/agents/ada/overview` → `…/agents/ada/api-keys`). Under **Create API Key**, type a name, click Create, and copy the token from the banner. This is documented in [Agents → API Keys](https://docs.paperclip.ing/guides/org/agents/).

**Use a board token for the dispatcher.** Verified with Paperclip 2026.1207.0: a board token from `npx paperclipai token board create --name ebbgate-dispatcher` works for waking an agent (`POST /api/agents/{id}/wakeup`) and commenting on an issue (`POST /api/issues/{id}/comments`). An agent API key was not tested for these calls, and labelling (`labelDeferred: true`) was not tested with either kind.

Two things to know about that token:

- **It expires after 30 days.** `token board create` prints an `expiresAt` 30 days out. After that the dispatcher's calls are rejected (an invalid token gets `401`). Deferred work stays safely queued, but the "waiting for local" comment is skipped (logged as `paperclip defer annotations failed`), and the wake when your Mac returns fails and is retried with backoff until `queue.maxAttempts`, then dead-lettered. Rotate before then: mint a new token, replace `PAPERCLIP_API_KEY` in `.env`, and restart `ebbgate serve`.
- **Run the CLI without an old key in your shell.** If `PAPERCLIP_API_KEY` is already exported (for example after sourcing Ebbgate's `.env`) and is invalid, `paperclipai token board create` fails with `API error 401: Agent token did not verify`. Run it in a shell without that variable.

When you run `ebbgate init`, it picks up `PAPERCLIP_API_KEY` from the environment or prompts for it, and writes it into `.env`. You can also add this line yourself afterwards, with the real token:

```bash
PAPERCLIP_API_KEY=<token-shown-once>
```

Never commit `.env`. `init` sets the file to mode 600.

### 4. Ebbgate — ~5–10 minutes · macOS / Linux

Once Node, Ollama, and Paperclip are ready, follow the **Quickstart** in the [README](../README.md). Ebbgate **v0.1.3** is on npm (**macOS / Linux / Windows** presence):

```bash
mkdir -p ~/ebbgate-site && cd ~/ebbgate-site
npx ebbgate init      # writes ebbgate.yaml (with a local: section) and .env, including EG_PAPERCLIP_SECRET
npx ebbgate doctor
npx ebbgate serve     # the dispatcher; leave it running in its own terminal
```

`npx` does not put `ebbgate` on your `PATH`. Later examples on this page use the bare `ebbgate` binary — install it once with `npm i -g ebbgate`, or keep prefixing with `npx` (for example `npx ebbgate task add …`).

To hack on Ebbgate itself from a checkout instead: `git clone https://github.com/patilswapnilv/ebbgate.git && cd ebbgate && pnpm install && pnpm build`, then `pnpm ebbgate …` (or `alias ebbgate="node …/packages/cli/dist/cli.js"`).

`init` also offers the Ollama install and model pull from step 2 if you skipped it. `serve` loads `ebbgate.yaml` and the `.env` next to it, prints the URL it listens on and the `/run` URL for Paperclip, and stops cleanly on Ctrl-C. In a terminal its logs are human-readable; piped, or with `--json-logs`, they are pino JSON on stdout. If the dispatcher and the runner are on the same machine, `ebbgate serve --with-runner` starts the runner shim too, so there is no separate `ebbgate runner` terminal. Local runs still need the OpenClaw gateway it forwards to (`--gateway URL`, default `http://127.0.0.1:18789/paperclip`); `serve` warns if nothing answers there.

To check the dispatcher before Paperclip is connected, submit a task from the same folder (**macOS / Linux**):

```bash
ebbgate task add "summarise my notes"             # --agent ID, --label L (repeatable), --dispatcher URL
```

It posts the same body as Paperclip's `http` adapter, signed with `EG_PAPERCLIP_SECRET` from `./.env` (the environment wins; the secret is never a flag), then prints the routing decision and the outcome: the runner's answer, or that the task is deferred until a local node is back. The default agent, `ebbgate-cli`, is not listed under `agents`, so it is treated as private. `--label` puts labels on the wake body so you can try `match.label` rules without a Paperclip round-trip; real Paperclip wakes omit labels, and `/run` fetches them from the issue API when your config has label rules (fail closed on lookup failure — see [`policy.md`](./policy.md)).

The Quickstart then has you start the presence agent (`ebbgate agent install` on macOS, `ebbgate agent install --systemd` on Linux, `ebbgate agent install --schtasks` on Windows, or `ebbgate serve --with-agent` / `ebbgate agent run` — see [Linux / Windows presence](#linux-presence)) and point Paperclip at Ebbgate. On **macOS**, optionally install the [SwiftBar menu-bar plugin](#macos-menu-bar-swiftbar). The next section is that last step in more detail.

## macOS menu bar (SwiftBar)

**macOS only.** After `ebbgate serve` and `ebbgate agent install`, the SwiftBar plugin shows live presence, held-queue count, battery/AC and idle, and one-click `busy` / `away` / `back` / `doctor` actions. Details: [Explainability → SwiftBar](./explainability.md#swiftbar-macos-menu-bar).

```bash
# Install SwiftBar from https://github.com/swiftbar/SwiftBar, then:
npm i -g ebbgate
ebbgate swiftbar install
# preview the menu without SwiftBar:
ebbgate status --swiftbar
```

Put `EG_PAPERCLIP_SECRET` in SwiftBar's environment (or keep a mode-600 `.env` where `status` can load it). If the dispatcher is down, the title shows `○ ebbgate stopped` instead of crashing the menu bar. Uninstall with `ebbgate swiftbar uninstall`.

## Linux / Windows presence

Linux and Windows nodes report real idle and battery/AC when the host provides them, and install a user-scoped background job the same way macOS uses launchd.

### Collectors

| Signal       | Linux                                                              | Windows                                                  | Fallback                                 |
| ------------ | ------------------------------------------------------------------ | -------------------------------------------------------- | ---------------------------------------- |
| Idle / lock  | `loginctl` (`LockedHint`, `IdleHint`, `IdleSinceHint` / monotonic) | Win32 `GetLastInputInfo` / `GetTickCount64` (PowerShell) | mode-only                                |
| Battery / AC | `upower` (DisplayDevice), else `/sys/class/power_supply`           | `Get-CimInstance Win32_Battery`                          | treat as AC / mode-only note in `status` |
| RAM / Ollama | `os.freemem()` (+ optional probes) / Ollama HTTP                   | same                                                     | empty lists / 0                          |

Desktops without a battery stay AC-powered. Headless hosts without logind / an interactive desktop never crash: presence keeps heartbeating and `ebbgate status` prints `collectors: mode-only (…)` with the diagnostic. Use `ebbgate busy on|off|auto` when you need to force available vs busy.

### Install (Linux systemd)

```bash
npm i -g ebbgate   # stable path (avoid relying on the npx cache under systemd)
ebbgate agent install --systemd \
  [--node <id>] [--dispatcher URL] [--gateway URL] [--config PATH] \
  [--runner-host HOST] [--env-file PATH]
```

On Linux, `ebbgate agent install` defaults to systemd (you can still pass `--systemd` explicitly). It writes `~/.config/systemd/user/ebbgate-agent.service` (honours `XDG_CONFIG_HOME`), records the same resolved settings as macOS launchd (config path, env-file **path** only — never secret values), then runs:

```bash
systemctl --user daemon-reload
systemctl --user enable --now ebbgate-agent.service
```

`ebbgate agent uninstall` stops/disables the unit, removes the file, and reloads the user daemon.

If `systemctl --user` cannot reach a session bus (common on headless hosts), the unit file is still written and the error points at `loginctl enable-linger $USER`.

### Install (Windows Task Scheduler)

```powershell
npm i -g ebbgate   # stable path (avoid relying on the npx cache under the task)
ebbgate agent install --schtasks `
  [--node <id>] [--dispatcher URL] [--gateway URL] [--config PATH] `
  [--runner-host HOST] [--env-file PATH]
```

On Windows, `ebbgate agent install` defaults to Task Scheduler (you can still pass `--schtasks` explicitly). It writes `%USERPROFILE%\.ebbgate\ebbgate-agent.cmd` (env-file **path** only — never secret values; paths with spaces are quoted), then registers a current-user `ONLOGON` task named `EbbgateAgent` at least privilege (`/RL LIMITED` — no admin/UAC elevation):

```text
schtasks /Create /TN EbbgateAgent /TR …\ebbgate-agent.cmd /SC ONLOGON /RL LIMITED /F
```

`ebbgate agent uninstall` deletes the task and removes the wrapper. Check with `schtasks /Query /TN EbbgateAgent` or `ebbgate status`.

### Run without a service

1. **One process:** from the folder with `ebbgate.yaml` and `.env`:

   ```bash
   ebbgate serve --with-agent                 # dispatcher + presence
   ebbgate serve --with-runner --with-agent   # + runner shim on one machine
   ```

   A one-node config (the `init` default) needs no `--node`. With several nodes, pass `--node <id>`.

2. **Separate presence process:** `ebbgate agent run` infers the node from a one-node config (or uses `EBBGATE_NODE` / `--node`). Point it at the dispatcher with `EBBGATE_DISPATCHER_URL` (default `http://127.0.0.1:8790`).

## Point Paperclip HTTP adapter at Ebbgate

**macOS / Linux** (Paperclip host and Ebbgate dispatcher). Paperclip should POST heartbeat wakes to Ebbgate's `/run` URL, with the shared secret that `ebbgate init` wrote.

| Direction                       | Credential                                    | Where it lives                        |
| ------------------------------- | --------------------------------------------- | ------------------------------------- |
| Paperclip → Ebbgate `POST /run` | `Authorization: Bearer <EG_PAPERCLIP_SECRET>` | Ebbgate's `.env`, generated by `init` |
| Ebbgate → Paperclip API         | `Authorization: Bearer <PAPERCLIP_API_KEY>`   | same `.env`, minted in Paperclip      |

These are two different secrets. Do not swap them.

Official references (use these; do not invent field names):

- [HTTP webhook adapter](https://docs.paperclip.ing/reference/adapters/http/)
- [Bring your own agent](https://docs.paperclip.ing/how-to/bring-your-own-agent/) (Option B)
- [Agents API](https://docs.paperclip.ing/reference/api/agents/)

The `http` adapter is a built-in internal adapter. It is **not** listed in the agent form's Harness dropdown, so you cannot select it manually in the UI today. Paperclip's docs say: configure the agent via the API or an imported company export. An agent already saved with `http` keeps that harness when you edit other settings.

### Allow the local dispatcher URL

By default the HTTP adapter **rejects loopback and private addresses**, including `localhost` and `127.0.0.1`. A local Ebbgate dispatcher at `http://127.0.0.1:8790/run` will not be reached until you opt that origin in.

On the **Paperclip host**, set [PAPERCLIP_HTTP_ADAPTER_PRIVATE_ENDPOINT_ALLOWLIST](https://docs.paperclip.ing/reference/deploy/environment-variables/) to a comma-separated list of exact origins (scheme, host, and port; no path). For the default local dispatcher:

```bash
PAPERCLIP_HTTP_ADAPTER_PRIVATE_ENDPOINT_ALLOWLIST=http://127.0.0.1:8790
```

Matching is exact and case-insensitive. `http://127.0.0.1:8790` and `http://localhost:8790` are different origins — allowlist the same host and port you put in the adapter `url` (without the `/run` path). Link-local metadata addresses cannot be opted back in.

**Verified with Paperclip 2026.1207.0:** add the line to the instance's `.env` next to its `config.json` (by default `~/.paperclip/instances/default/.env`), then restart Paperclip (`npx paperclipai run`, or `paperclipai service restart` if you installed the service). After the restart, Paperclip's requests and its adapter probe reached the dispatcher. If a request still never lands, re-check the [environment variables reference](https://docs.paperclip.ing/reference/deploy/environment-variables/) and the [HTTP adapter](https://docs.paperclip.ing/reference/adapters/http/) "Private vs public endpoints" section.

### One command: `ebbgate connect paperclip`

With `ebbgate serve` running and a board `PAPERCLIP_API_KEY` in `.env`, from the same folder:

```bash
ebbgate connect paperclip --yes
# optional: --company ID  --agent ID (patch instead of hire)  --name "Ebbgate Worker"
```

With consent it calls Paperclip's documented APIs only: `POST .../secrets` (stores `Bearer <EG_PAPERCLIP_SECRET>` as a company secret), `POST .../adapters/http/test-environment` (checks the private-origin allowlist / HEAD probe), `POST .../agent-hires` or `PATCH /api/agents/{id}` with `headers.Authorization` as that `secret_ref` (never a plaintext Bearer string — agent GET echoes headers), then `POST .../issues` with `status: "todo"` assigned to that agent, and reports the routing decision from the dispatcher when one appears. If the API returns 403 or the probe shows the origin is not allowlisted, it prints the same manual steps as below instead of inventing other calls.

### Configure the adapter

Paperclip's agent API **echoes `adapterConfig.headers` as stored**. A plaintext
`Authorization: Bearer …` header therefore leaks `EG_PAPERCLIP_SECRET` to anyone
who can read the agent. Prefer a Paperclip [secret](https://docs.paperclip.ing/reference/api/secrets/)
and a `secret_ref` binding (same shape as env bindings in that reference):

```json
{
  "type": "secret_ref",
  "secretId": "<uuid from create-secret>",
  "version": "latest"
}
```

Fixtures: [`create-secret-request.json`](../fixtures/paperclip/create-secret-request.json),
[`http-adapter-config-secret-ref.json`](../fixtures/paperclip/http-adapter-config-secret-ref.json),
[`http-adapter-agent-get-secret-ref.json`](../fixtures/paperclip/http-adapter-agent-get-secret-ref.json).

To apply it, use the documented API with a **board** token (or whatever credential your Paperclip login uses). Examples below follow the official [bring-your-own-agent](https://docs.paperclip.ing/how-to/bring-your-own-agent/), [Secrets API](https://docs.paperclip.ing/reference/api/secrets/), and [Agents API](https://docs.paperclip.ing/reference/api/agents/) pages. Substitute your API base (default `http://localhost:3100`), company id, and agent id. Do not put the secret in a file you will commit.

1. Create a company secret whose **value is the full Authorization header**
   (`Bearer` + the value of `EG_PAPERCLIP_SECRET` from Ebbgate's `.env`, not
   `PAPERCLIP_API_KEY`):

```bash
# EG_PAPERCLIP_SECRET is the value from Ebbgate's .env
curl -s -X POST "$PAPERCLIP_API_URL/api/companies/$COMPANY_ID/secrets" \
  -H "Authorization: Bearer $PAPERCLIP_API_KEY" \
  -H "Content-Type: application/json" \
  -d "{
    \"name\": \"ebbgate-dispatcher-authorization\",
    \"value\": \"Bearer ${EG_PAPERCLIP_SECRET}\"
  }"
# Save the returned secret id as SECRET_ID (metadata only; the value is not returned again).
```

2. Hire (or patch) the agent with `headers.Authorization` as that `secret_ref`
   (`POST /api/companies/{companyId}/agent-hires`):

```bash
curl -X POST "$PAPERCLIP_API_URL/api/companies/$COMPANY_ID/agent-hires" \
  -H "Authorization: Bearer $PAPERCLIP_API_KEY" \
  -H "Content-Type: application/json" \
  -d "{
    \"name\": \"Ebbgate Worker\",
    \"role\": \"engineer\",
    \"adapterType\": \"http\",
    \"adapterConfig\": {
      \"url\": \"http://127.0.0.1:8790/run\",
      \"method\": \"POST\",
      \"headers\": {
        \"Authorization\": {
          \"type\": \"secret_ref\",
          \"secretId\": \"${SECRET_ID}\",
          \"version\": \"latest\"
        }
      },
      \"timeoutMs\": 10000
    }
  }"
```

Or update an existing agent (`PATCH /api/agents/{agentId}`):

```bash
curl -s -X PATCH \
  "$PAPERCLIP_API_URL/api/agents/$AGENT_ID" \
  -H "Authorization: Bearer $PAPERCLIP_API_KEY" \
  -H "Content-Type: application/json" \
  -d "{
    \"adapterType\": \"http\",
    \"adapterConfig\": {
      \"url\": \"http://127.0.0.1:8790/run\",
      \"method\": \"POST\",
      \"headers\": {
        \"Authorization\": {
          \"type\": \"secret_ref\",
          \"secretId\": \"${SECRET_ID}\",
          \"version\": \"latest\"
        }
      },
      \"timeoutMs\": 10000
    }
  }"
```

**Verified with Paperclip 2026.1207.0:** hiring with a _plaintext_
`Authorization: Bearer …` header creates the agent and, once the adapter test
passes (next section), wakes reach Ebbgate's `/run` and are routed by policy. A
deferred task is answered with `202` in milliseconds, well inside
`timeoutMs: 10000`. The `PATCH` of an existing agent was not run.

`TODO(verify-paperclip)`: confirm on a live instance that
`headers.Authorization` as a `secret_ref` is resolved before the http adapter
sends the wake (as of `@paperclipai/server` 2026.1207.0,
`resolveAdapterConfigForRuntime` materializes `env.*` and top-level schema
secret fields, and does not document walking nested `headers.*`). The binding
shape above is the documented `secret_ref` object from the Secrets API, not an
invented field set. If wakes fail auth after switching, check that TODO before
falling back to plaintext (and rotate `EG_PAPERCLIP_SECRET` if it was ever
stored as plaintext).

What Paperclip sends: each wake is a JSON body with `runId`, `agentId`, `context` and `connectionInstructions` (a redacted real example is [`fixtures/paperclip/http-adapter-run.json`](../fixtures/paperclip/http-adapter-run.json)). On a wake for an assigned issue, `context.taskId` is the issue id. Paperclip does **not** send the issue's labels or the company id in the wake body; when your config has `match.label` rules, Ebbgate fetches labels from the Paperclip issue API before routing (fail closed on failure — see [`policy.md`](./policy.md)).

### Response semantics (§4) and post-202 recovery wakes

Paperclip expects a **2xx** from `/run` when the wake was **accepted**, not when the work has finished. Ebbgate returns 2xx (including `202` when a task is deferred). Paperclip 2026.1207.0 treats **any 2xx as success and ignores the body**, so a deferred run shows as `succeeded` in Paperclip even though Ebbgate is still holding it.

Because that run ended without a Paperclip disposition, recovery may schedule an `issue_disposition_repair` re-wake (sometimes delayed as a heartbeat run with status `scheduled_retry`). Each such wake is a **new** `runId` for the same issue. Ebbgate classifies those wakes and handles them as follows (N5):

| Situation                                                            | Behaviour                                                                                                                                                                                   |
| -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Issue already held (`pending` / `waking`) and the node is still away | `202 { duplicate: true, wake: { class: "issue_disposition_repair", … } }`, linked to the covering deferral — no second queue row, no second comment, no label re-fetch, info-level log only |
| Local (or allowed cloud) path is open when the repair arrives        | Supersede the held deferral and dispatch the repair run through the normal policy path                                                                                                      |
| Private / unknown agent                                              | Still fail closed — never cloud, even for repair / scheduled-retry wakes                                                                                                                    |

`ebbgate why` / `ebbgate status` keep showing the covering hold reason (`HELD_*`). The `202` body and the decisions table record that a Paperclip recovery wake was acknowledged. A held-run Paperclip plugin (roadmap) could eventually advertise an intentional wait upstream; until then, issue-level dedupe is what stops repair storms.

### Run the adapter test

A newly hired or re-configured agent starts out `paused` and is verified before it runs. Paperclip's verification runs the adapter's **Test Environment** check, which sends a `HEAD` probe (no headers) to the adapter `url`. Ebbgate answers `HEAD` and `GET /run` with `405 Method Not Allowed` and `Allow: POST`, which Paperclip accepts. Open the agent's configuration and click **Test Environment** after you point it at Ebbgate:

- **Pass** (`Endpoint responded to a HEAD probe`): the agent can run, and wakes reach Ebbgate.
- **`Endpoint probe returned HTTP 404`**: the URL does not end in `/run`, or the dispatcher predates this probe support.
- **Any other probe failure**: check that `ebbgate serve` is running and that the exact origin is in `PAPERCLIP_HTTP_ADAPTER_PRIVATE_ENDPOINT_ALLOWLIST` (see above); the probe is subject to the same private-address rule as real requests.

Admission-based environment overflow (`ebbgate admit`, **experimental**, proposed in [paperclip#17402](https://github.com/paperclipai/paperclip/pull/17402)) is a separate, still-unmerged path. See [`paperclip-admission.md`](./paperclip-admission.md).

## Check the setup

From the folder with `ebbgate.yaml` and `.env`:

```bash
npx ebbgate init --yes    # once, if you have not already
npx ebbgate doctor
# safe repairs only: npx ebbgate doctor --fix
# or, from a checkout: pnpm ebbgate doctor
```

![ebbgate init then ebbgate doctor with all checks passed](./setup-doctor.gif)

Work through FAIL lines until they are gone. `doctor` is read-only by default: it checks Node, the config, `.env` permissions, the dispatcher, presence, Ollama, the queue, and Paperclip reachability. `doctor --fix` applies only safe, idempotent repairs (tighten `.env` to mode `600`; create a missing SQLite parent directory) and re-checks so the exit code reflects the post-fix state. It never prints a secret. Each printed error string (and the other onboarding failures) has a cause and fix in [`troubleshooting.md`](./troubleshooting.md).

## Time, at a glance

Numbers marked **measured** come from the onboarding audit. Everything else is still an estimate. The README "Quickstart (5 minutes)" starts after these prerequisites.

| Step                                                | Time                                    | Platform                | Notes                                                                                                                                  |
| --------------------------------------------------- | --------------------------------------- | ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| Node.js 24.11+ and pnpm                             | ~5 minutes (not timed)                  | macOS / Linux           | Required by Paperclip; also covers Ebbgate                                                                                             |
| Ollama install                                      | a few minutes (not timed)               | macOS / Linux           | Install paths differ; see step 2                                                                                                       |
| Ollama model download                               | **untimed**                             | macOS / Linux           | Usually the longest step; bandwidth-bound (~2 GB for `llama3.2`). Called out because the audit did not time it                         |
| Paperclip onboard (`npx paperclipai onboard --yes`) | **~1–2 min (71 s measured)**            | macOS / Linux           | Plus company wizard and minting a board token (interactive; not separately timed). **Token expires in 30 days** — rotate before then   |
| Ebbgate (`init`, `doctor`, `serve`, adapter)        | ~5–10 minutes (not timed)               | macOS / Linux           | `npx ebbgate …` (no clone). Includes **allowlist**, hire, and **Test Environment** verification                                        |
| Presence agent (`ebbgate agent install`)            | ~1 minute (not timed)                   | macOS / Linux / Windows | launchd; `--systemd` (loginctl/upower); `--schtasks` (Win32 last-input/CIM); mode-only fallback                                        |
| **Total from a clean machine**                      | dominated by the **untimed** model pull | macOS / Linux           | Paperclip is no longer the unknown (~1–2 min). Without a model download, the rest is tens of minutes, not "about an hour" of guesswork |
| Playground (`ebbgate try`)                          | **under 5 min** (CI-asserted)           | macOS / Linux           | No Paperclip, OpenClaw, config, or keys; onboarding CI (ubuntu + macOS) asserts try+task ≤5 min, init+doctor ≤5 min                    |
| Demo only (`ebbgate demo`)                          | **~7 s measured**                       | macOS / Linux           | No Paperclip, Ollama, or keys; onboarding CI asserts demo ≤60s; `npx ebbgate demo`                                                     |

Verified Paperclip steps (2026.1207.0) that the table's "adapter" row covers: private-endpoint **allowlist**, agent hire with the `http` adapter, **Test Environment** (`HEAD` probe → `405`), board-token wake/comment, and **30-day token expiry**. Details are in [Point Paperclip HTTP adapter at Ebbgate](#point-paperclip-http-adapter-at-ebbgate) and [Get `PAPERCLIP_API_KEY`](#get-paperclip_api_key).

## Official sources

- Paperclip: [paperclip.ing](https://paperclip.ing), [installation](https://docs.paperclip.ing/guides/getting-started/installation/), [CLI installation](https://docs.paperclip.ing/reference/cli/installation/), [first company](https://docs.paperclip.ing/guides/getting-started/your-first-company/), [authentication](https://docs.paperclip.ing/reference/cli/authentication/), [token commands](https://docs.paperclip.ing/reference/cli/token/), [Agents / API Keys](https://docs.paperclip.ing/guides/org/agents/), [HTTP adapter](https://docs.paperclip.ing/reference/adapters/http/), [environment variables](https://docs.paperclip.ing/reference/deploy/environment-variables/), [bring your own agent](https://docs.paperclip.ing/how-to/bring-your-own-agent/), [GitHub repo / INSTALLING.md](https://github.com/paperclipai/paperclip/blob/HEAD/doc/INSTALLING.md)
- Ollama: [download](https://ollama.com/download), [macOS](https://docs.ollama.com/macos), [Linux](https://docs.ollama.com/linux), [quickstart](https://docs.ollama.com/quickstart)
- Ebbgate: [README Quickstart](../README.md)
