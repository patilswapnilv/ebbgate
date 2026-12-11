# Changesets

Only the `ebbgate` npm package (`packages/cli`) is published; the `@ebbgate/*`
workspace packages are private and bundled into it.

- Add a changeset with every user-visible change: `pnpm changeset` (pick `ebbgate`).
- To cut a release in a PR against `develop`:
  1. Run `pnpm version-packages` (bumps `packages/cli/package.json` and writes
     notes into `packages/cli/CHANGELOG.md`).
  2. **Also update the root [`CHANGELOG.md`](../CHANGELOG.md):** add a
     `## [X.Y.Z] - YYYY-MM-DD` section (same notes) and a footer link
     `[X.Y.Z]: https://github.com/patilswapnilv/ebbgate/releases/tag/vX.Y.Z`.
     Release tests and `scripts/changelog-section.mjs` read the **root** file,
     not the package one.
  3. Merge through to `main`, then tag `vX.Y.Z` on that commit. Only a `v*` tag
     reachable from `main` publishes; a manual **Release** workflow run is
     dry-run only. Publish uses OIDC trusted publishing (`id-token: write` in
     `.github/workflows/release.yml`); configure the trusted publisher on
     npmjs.com for `patilswapnilv/ebbgate` + `release.yml`, then delete any
     leftover `NPM_TOKEN` repository secret.
- **Already-applied changesets:** if a release was version-bumped and recorded
  in the root `CHANGELOG.md` by hand (no `pnpm version-packages`), **delete**
  those `.changeset/*.md` files — do **not** run `version-packages` on them, or
  the package will bump again. Keep only changesets that are not yet in the
  changelog / package version.
