# Compose stack + seeded Paperclip (M4)

Reproducible Docker Compose quickstart for **M4 acceptance**: dispatcher, LiteLLM, and a **pinned Paperclip** image with an idempotent company/agent seed.

This closes the post-release plan item **N7** ([#62](https://github.com/patilswapnilv/ebbgate/issues/62)): the compose path in [`BUILD_SPEC.md`](../BUILD_SPEC.md) §11 M4 (“dispatcher + LiteLLM + Paperclip with a seeded demo company”).

## What you get

| Service    | Address                          | Notes                                                             |
| ---------- | -------------------------------- | ----------------------------------------------------------------- |
| Dispatcher | http://127.0.0.1:8790            | `/healthz`, `/run`, `/status`                                     |
| Paperclip  | http://127.0.0.1:3100            | Image `ghcr.io/paperclipai/paperclip:2026.1207.0` (digest-pinned) |
| LiteLLM    | http://127.0.0.1:4000 (loopback) | Master key required                                               |

Files live under [`examples/compose/`](../examples/compose/):

- `docker-compose.yml` — pinned Paperclip tag/digest (never `:latest`)
- `.env.example` — placeholders only; copy to `.env`
- `seed.mjs` — idempotent company + `secret_ref` http agent
- `accept.mjs` — health + seed verify + `/run` deferral smoke
- `ebbgate.yaml` — dispatcher config (`paperclip.apiUrl: http://paperclip:3100`)

## Run

```bash
cp examples/compose/.env.example examples/compose/.env
# set BETTER_AUTH_SECRET=$(openssl rand -hex 32) and lengthen other *SECRET / *TOKEN values

docker compose -f examples/compose/docker-compose.yml up --build
docker compose -f examples/compose/docker-compose.yml --profile seed run --rm seed
node examples/compose/accept.mjs
```

`seed` uses `network_mode: service:paperclip` so Paperclip’s `local_trusted` loopback board access applies. It stores `Bearer <EG_PAPERCLIP_SECRET>` as company secret `ebbgate-dispatcher-authorization` and hires **Ebbgate Worker** with `headers.Authorization` as a documented `secret_ref` (see [`fixtures/paperclip/`](../fixtures/paperclip/)). Plaintext Bearer tokens are never written into `adapterConfig`.

`accept.mjs` expects a `202` defer on `POST /run` while no presence node is reporting (unknown/seeded agent → private → offline → defer). That is the M4 privacy-preserving round-trip without needing a live Mac node.

## Pin policy

- Verified Paperclip release in docs and fixtures: **2026.1207.0**
- Compose image: `ghcr.io/paperclipai/paperclip:2026.1207.0@sha256:587d4519df5ddeb56b1f23f69692211f959b6ce7ed64dab8c91e8bec89d114f2`
- CI validates the compose YAML pin and seed/accept logic with mocked HTTP (no Docker daemon)

## Related

- Quickstart notes: [`examples/compose/README.md`](../examples/compose/README.md)
- Adapter wiring: [Point Paperclip HTTP adapter at Ebbgate](./getting-started.md#point-paperclip-http-adapter-at-ebbgate)
- Privacy invariants: [`privacy-guarantee.md`](./privacy-guarantee.md)
