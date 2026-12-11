# Changesets

Only the `ebbgate` npm package (`packages/cli`) is published; the `@ebbgate/*`
workspace packages are private and bundled into it.

- Add a changeset with every user-visible change: `pnpm changeset` (pick `ebbgate`).
- To cut a release: `pnpm version-packages` in a PR against `develop`, merge through
  to `main`, then tag `vX.Y.Z` on that commit. Only a `v*` tag reachable from `main`
  publishes; a manual **Release** workflow run is dry-run only. Publish uses OIDC
  trusted publishing (`id-token: write` in `.github/workflows/release.yml`); configure
  the trusted publisher on npmjs.com for `patilswapnilv/ebbgate` + `release.yml`,
  then delete any leftover `NPM_TOKEN` repository secret.
- Do not leave pending `.changeset/*.md` files that have already been applied to
  `CHANGELOG.md` / the package version; consume them with `pnpm version-packages`.
