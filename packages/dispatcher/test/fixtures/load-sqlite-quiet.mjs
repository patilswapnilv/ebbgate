/**
 * Fresh-process fixture for suppress-sqlite-warning.test.ts.
 * Keep this as plain JS so the child does not need --experimental-strip-types
 * (which emits its own ExperimentalWarning on Node 22.16–22.17).
 */
const SQLITE_EXPERIMENTAL = /SQLite is an experimental feature/i;
const original = process.emitWarning.bind(process);
process.emitWarning = (warning, ...args) => {
  if (
    typeof warning === "string" &&
    args[0] === "ExperimentalWarning" &&
    SQLITE_EXPERIMENTAL.test(warning)
  ) {
    return;
  }
  if (
    typeof warning === "object" &&
    warning !== null &&
    "name" in warning &&
    warning.name === "ExperimentalWarning" &&
    SQLITE_EXPERIMENTAL.test(String(warning.message))
  ) {
    return;
  }
  return original(warning, ...args);
};

const { DatabaseSync } = await import("node:sqlite");
new DatabaseSync(":memory:");
process.stdout.write("ok");
