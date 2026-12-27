# AGENTS.md

Guidance for coding agents (Cursor, Claude Code, Codex) working on Ebbgate.

1. Read `BUILD_SPEC.md` first. It is the source of truth for the shipped `v0.1.x` scope, architecture and milestones. For the **`v0.2.0` two-axis routing** line (presence × intensity/capability, hardware probe, `POST /tasks` / `ebbgate run`), read [`docs/two-axis-routing.md`](./docs/two-axis-routing.md) and the runnable preview in [`examples/orchestra/`](./examples/orchestra/).
2. Current status: **M1–M5 shipped; `ebbgate@0.1.2` is published on npm** (`latest`, tagged `v0.1.2`; built-in `node:sqlite`, plain `npx` on npm 12, post-publish smoke closed in #50). **`v0.1.3` and `v0.2.0` are prepared on `develop`.** The default branch is `develop` (integration); `main` is protected and only receives `develop` → `main` release PRs. New work goes in small PRs against `develop`. Record user-visible changes with `pnpm changeset` (or a hand-edited `CHANGELOG.md` section when cutting a polish release). Open Paperclip assumptions are marked `TODO(verify-paperclip)`.
3. Work one milestone at a time and stop with a summary: what was built, test results, open `TODO(verify-paperclip)` items, decisions made. Two-axis product work follows the phased PR plan **A–E** in `docs/two-axis-routing.md` (one PR per letter; do not stack). **PR A** shipped in `v0.2.0`; continue with **B–E**.
4. Never break the privacy invariants in `BUILD_SPEC.md` §1 (I1–I4). They are covered by tests in `packages/core/test/privacy.property.test.ts`; add equivalent tests for every new routing path. The two-axis line adds **I5–I9** (capability may only narrow; every branch through `guard()`; no attempt-burn on unplaceable drains; config-only intensity/models/tier; private agents cannot name a cloud model) — enforce those when implementing PRs A–C.
5. Do not invent Paperclip API shapes; see `BUILD_SPEC.md` §7.
6. Checks before you finish: `pnpm lint && pnpm typecheck && pnpm test && pnpm build`. When touching the orchestra preview, also run `node examples/orchestra/orchestra.mjs`. When changing docs, also run `pnpm docs:build`.

## Branches and pull requests

- **One milestone per PR.** Never push a new milestone onto an open PR. Start a branch from `origin/develop` and open the PR against `develop`, never against `main`. If the change needs an unmerged PR, say so in the description and rebase once that PR merges.
- Review fixes for a milestone go on that milestone's branch. If later milestones are stacked on top, rebase them afterwards.

## Workspace packages

- **Every package must resolve from source for typecheck and tests.** CI runs `pnpm typecheck` and `pnpm test` before `pnpm build`, so `dist/` does not exist yet. Each package's `package.json` `exports["."]` starts with `"ebbgate-source": "./src/index.ts"` (as in `packages/core`), each `tsconfig.build.json` sets `"customConditions": []`, and `vitest.config.ts` aliases every `@ebbgate/*` package to its `src/index.ts`.
- The packed `ebbgate` manifest drops the `ebbgate-source` condition, `devDependencies` and `scripts` in the root `.pnpmfile.cjs` (`beforePacking`), so the checked-in manifests keep them. `prepack` writes the tarball's README with `scripts/npm-readme.mjs`: relative `docs/*.md` links become the live docs site (`package.json` `homepage`), images use `raw.githubusercontent.com` at `v<version>`, and other relative files stay on GitHub at the release tag — keep README links relative. `packages/cli/test/pack.test.ts` packs the CLI and checks the result.
- Verify the CI order from a clean tree: `rm -rf packages/*/dist && pnpm lint && pnpm typecheck && pnpm test && pnpm build`.

## Patterns that already exist (reuse them, do not reinvent)

- **Entrypoints:** use `isEntrypoint(import.meta.url)` (`packages/dispatcher/src/main.ts`). It compares realpath'd URLs, so bins work through symlinks.
- **Network listeners:** every server takes a configurable `host`. The default is loopback, and docs must say how other machines reach it.
- **Subprocesses and outbound HTTP:** always bounded by a timeout (`execFile` `timeout`, `AbortSignal.timeout`). Release response bodies you do not read.
- **Secrets:** never log or print config contents. Errors describe _where_ something is wrong, not _what_ the value was.
- **Concurrency:** state transitions in SQLite are conditional (`... WHERE status = ?`) and checked via `changes`. Serialized async passes start with `Promise.resolve().then(...)`, so the in-flight promise is assigned before the pass can finish.
- **Writing user files:** never overwrite an existing config without an explicit `--force` or a confirmation.

Toolchain notes: Node `^22.16.0 || >=24` (engines), pnpm 10, TypeScript 7 (type declarations are emitted with `tsc -p tsconfig.build.json`, not tsup's dts plugin), Biome 2, Vitest. The deferred queue uses Node's built-in `node:sqlite` (`DatabaseSync`) via a thin facade in `packages/dispatcher/src/db/` — do not reintroduce native SQLite addons (they break plain `npx` on npm 12).
