# Contributing to Ebbgate

Thanks for helping. Ebbgate routes AI agent tasks between your machine and the cloud, and its main promise is that private work never reaches the cloud. Most of the rules below protect that promise.

## Before you start

- Read [`BUILD_SPEC.md`](./BUILD_SPEC.md) (shipped `v0.1.x` scope and architecture; current npm line is `ebbgate@0.1.2`; `v0.1.3` and `v0.2.0` are prepared on `develop`) and [`AGENTS.md`](./AGENTS.md) (conventions; written for coding agents, and they apply to people too). For `v0.2.0` two-axis work, also read [`docs/two-axis-routing.md`](./docs/two-axis-routing.md) and try [`examples/orchestra/`](./examples/orchestra/) (`node examples/orchestra/orchestra.mjs`).
- Node.js `^22.16.0 || >=24` and pnpm 10 (`corepack enable`). Day-to-day use is plain `npx ebbgate …` (built-in `node:sqlite`; no `--allow-scripts`).
- For a bug, open an issue with the output of `ebbgate doctor --json` (it never prints secrets). For a security problem, follow [`SECURITY.md`](./SECURITY.md) instead.

## Workflow

1. **Branch from `develop` and open your PR against `develop`.** `develop` is the default branch; `main` is protected and only receives `develop` → `main` release PRs.
2. **One change per PR.** Don't bundle unrelated fixes. If your change needs another open PR, say so in the description.
3. **Write a test first** where practical, and see it fail without your change. Every new routing path needs a privacy test (see [`packages/core/test/privacy.property.test.ts`](./packages/core/test/privacy.property.test.ts) and [`docs/privacy-guarantee.md`](./docs/privacy-guarantee.md)).
4. **Record user-visible changes.** Run `pnpm changeset` and pick `ebbgate`. See [`.changeset/README.md`](./.changeset/README.md). For a polish release already version-bumped by hand, update [`CHANGELOG.md`](./CHANGELOG.md) instead and leave no pending `.changeset/*.md` files.
5. **Run the same checks as CI, from a clean tree**, before you push:

   ```bash
   pnpm install
   rm -rf packages/*/dist && pnpm lint && pnpm typecheck && pnpm test && pnpm build && pnpm smoke
   ```

   If you change `docs/` or the VitePress config, also run `pnpm docs:build` (dead-link check). If you touch routing or the deferred queue, also run `pnpm test:privacy` and `pnpm test:privacy:mutants`.

## Rules that are easy to break

- **Privacy invariants** ([spec §1](./BUILD_SPEC.md#1-what-we-are-building)): a `private` task never goes to the cloud; an unknown tier is `private`; a deferred task is persisted before Ebbgate responds; secrets never appear in logs, errors or responses.
- **Keep `@ebbgate/core` free of I/O.**
- **Never invent Paperclip API shapes.** Check [docs.paperclip.ing](https://docs.paperclip.ing); otherwise add an interface, a fixture in `fixtures/paperclip/`, and a `TODO(verify-paperclip)` marker.
- **Bound every subprocess and HTTP call** with a timeout, and never overwrite a user's config without `--force` or a confirmation.
- **No real secrets in git**, including in test fixtures.

## Releases

Releases are cut by the maintainer: a `develop` → `main` PR, then a `v*` tag on a commit reachable from `main`. That tag run of the **Release** workflow publishes the `ebbgate` package to npm via OIDC trusted publishing (configure the trusted publisher on npmjs.com for this repo + `release.yml`; delete any leftover `NPM_TOKEN` secret after that works) and creates a GitHub Release with that version's CHANGELOG section as notes and the packed tarball attached. Starting the workflow by hand always packs and verifies only (never publishes or creates a release).
