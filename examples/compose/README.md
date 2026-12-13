# Ebbgate Compose quickstart (M4)

Bring up the dispatcher, LiteLLM, and a **pinned Paperclip** image with a seeded demo company.

**Paperclip image:** `ghcr.io/paperclipai/paperclip:2026.1207.0` (digest-pinned in `docker-compose.yml`; same release verified in [`docs/getting-started.md`](../../docs/getting-started.md)).

Full walkthrough: [`docs/compose-m4.md`](../../docs/compose-m4.md).

## Prerequisites

- Docker Desktop (or Engine + Compose v2)
- Node 22.16+ or 24+ / pnpm 10 (for the local agent + runner, and for `accept.mjs`)

## 1. Configure secrets

```bash
cp examples/compose/.env.example examples/compose/.env
# edit .env — every *TOKEN / *SECRET must be ≥16 characters
# BETTER_AUTH_SECRET: openssl rand -hex 32
```

## 2. Start the stack

From the repo root:

```bash
docker compose -f examples/compose/docker-compose.yml up --build
```

- Dispatcher: http://127.0.0.1:8790/healthz
- Paperclip: http://127.0.0.1:3100 (`local_trusted`)
- LiteLLM: http://127.0.0.1:4000 (this machine only; requests need `Authorization: Bearer $LITELLM_MASTER_KEY`)

## 3. Seed the demo company

Idempotent (`seed.mjs`): creates (or reuses) company **Ebbgate Demo**, secret `ebbgate-dispatcher-authorization`, and http agent **Ebbgate Worker** with `Authorization` as a `secret_ref`.

```bash
docker compose -f examples/compose/docker-compose.yml --profile seed run --rm seed
# or: node examples/compose/seed.mjs   # when Paperclip is reachable with board access
```

Writes `examples/compose/seed-state.json` (gitignored). Re-run safely after recreating volumes.

## 4. M4 acceptance smoke

```bash
node examples/compose/accept.mjs
```

Expects: dispatcher health, seeded company visible, `POST /run` → `202` defer while no local node is present.

## 5. Local node (Mac)

A node needs exactly one secret: its own token. Put it in a node-only env file that only you can read. The agent never needs the dispatcher's Paperclip key or notifier tokens.

```bash
mkdir -p ~/.ebbgate
grep '^EG_NODE_MINI_TOKEN=' examples/compose/.env > ~/.ebbgate/.env
chmod 600 ~/.ebbgate/.env
```

```bash
# from the repo root
pnpm install && pnpm build
pnpm ebbgate agent install \
  --node mini \
  --dispatcher http://127.0.0.1:8790 \
  --config examples/compose/ebbgate.yaml \
  --env-file ~/.ebbgate/.env \
  --runner-host 0.0.0.0

# stable runner endpoint the dispatcher calls via host.docker.internal:8787
pnpm ebbgate runner
```

Check presence:

```bash
curl -s -H "Authorization: Bearer $EG_PAPERCLIP_SECRET" http://127.0.0.1:8790/status | jq .
```

## Wire Paperclip (manual)

Prefer the seed script above. For each additional agent, use a Paperclip `secret_ref` for `Authorization` (agent GET echoes `adapterConfig.headers`). See [`docs/getting-started.md`](../../docs/getting-started.md) and [`fixtures/paperclip/http-adapter-config-secret-ref.json`](../../fixtures/paperclip/http-adapter-config-secret-ref.json).

| Field                   | Value                                                                    |
| ----------------------- | ------------------------------------------------------------------------ |
| `adapterType`           | `http`                                                                   |
| `url`                   | `http://dispatcher:8790/run` (in Compose) or `http://127.0.0.1:8790/run` |
| `headers.Authorization` | `{ "type": "secret_ref", "secretId": "<id>", "version": "latest" }`      |

Allowlist origins are set via `PAPERCLIP_HTTP_ADAPTER_PRIVATE_ENDPOINT_ALLOWLIST` in `.env` (default: `http://dispatcher:8790,http://127.0.0.1:8790`).

## Fresh machine via init

```bash
# from the repo root, after pnpm install && pnpm build
pnpm ebbgate init
# or non-interactive:
pnpm ebbgate init --yes
```

`pnpm ebbgate` runs the built CLI (`packages/cli/dist/cli.js`) in the directory you call it from, so relative paths such as `--config ./ebbgate.yaml` resolve where you expect. It writes `ebbgate.yaml`, `.env` (generated secrets, mode 600), `.env.example` and `litellm.config.yaml` there, and refuses to replace existing files unless you pass `--force` (secrets already in `.env` are kept). Then run `pnpm ebbgate doctor` to check the setup.

`--config` is stored as an absolute path, so the installed agent finds it no matter where launchd starts it. `--runner-host 0.0.0.0` lets the dispatcher container reach the runner; on a shared network, prefer a VPN/Tailscale IP.
