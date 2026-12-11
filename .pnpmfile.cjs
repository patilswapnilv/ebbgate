// pnpm hooks (https://pnpm.io/pnpmfile). Only `beforePacking` is used: it shapes the
// package.json inside the tarball that `pnpm pack` / `pnpm publish` writes, and never
// touches the checked-in manifests, so the workspace still resolves from source.

function stripSourceCondition(exports) {
  if (Array.isArray(exports)) return exports.map(stripSourceCondition);
  if (exports === null || typeof exports !== "object") return exports;
  const out = {};
  for (const [key, value] of Object.entries(exports)) {
    if (key === "ebbgate-source") continue;
    out[key] = stripSourceCondition(value);
  }
  return out;
}

function beforePacking(pkg) {
  if (pkg.exports !== undefined) pkg.exports = stripSourceCondition(pkg.exports);
  // devDependencies only link the private @ebbgate/* packages for bundling; the
  // build scripts reference sibling folders that are not in the tarball.
  delete pkg.devDependencies;
  delete pkg.scripts;
  return pkg;
}

module.exports = { hooks: { beforePacking } };
