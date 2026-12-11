# Changesets

Only the `ebbgate` npm package (`packages/cli`) is published; the `@ebbgate/*`
workspace packages are private and bundled into it.

- **Until `v0.1.0` is tagged, do not add changesets.** The package already says
  `0.1.0`, so any pending changeset would make `pnpm version-packages` bump it to
  0.1.1 or 0.2.0. Add user-visible changes to the `[0.1.0]` section of
  `CHANGELOG.md` by hand instead. The "before the first release" block in
  `packages/cli/test/release.test.ts` enforces this.
- After `v0.1.0` is tagged: delete that test block, then add a changeset with every
  user-visible change: `pnpm changeset` (pick `ebbgate`).
- To cut a release: `pnpm version-packages` in a PR, merge to `main`, then tag
  `vX.Y.Z` on that commit. Only a `v*` tag reachable from `main` publishes; a
  manual **Release** workflow run is dry-run only. Publish uses OIDC trusted
  publishing (`id-token: write` in `.github/workflows/release.yml`); configure
  the trusted publisher on npmjs.com for `patilswapnilv/ebbgate` + `release.yml`,
  then delete any leftover `NPM_TOKEN` repository secret.
