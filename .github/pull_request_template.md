<!-- What problem does this fix, for whom? Paste exact error output if there is one. -->

## Change

## Verification

<!-- New tests (and that they fail without the change), plus any end-to-end check you ran. -->

## Checklist

- [ ] Targets `develop` (not `main`), and is one change.
- [ ] `rm -rf packages/*/dist && pnpm lint && pnpm typecheck && pnpm test && pnpm build && pnpm smoke` passes.
- [ ] Tests added or updated; any new routing path has a privacy test.
- [ ] User-visible change recorded: a changeset (`pnpm changeset`) or a `CHANGELOG.md` section for the version being cut.
- [ ] No secrets in code, fixtures, logs or this description.

Closes #
