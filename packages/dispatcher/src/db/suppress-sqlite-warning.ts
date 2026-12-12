/**
 * Node 22 prints an ExperimentalWarning when `node:sqlite` is first loaded;
 * Node 24+ is quiet. Suppress only that warning so CLI stdout/stderr stay
 * parseable (JSON `--json` output, doctor, status). Import this module before
 * any `node:sqlite` import.
 */

const SQLITE_EXPERIMENTAL = /SQLite is an experimental feature/i;

type EmitWarning = typeof process.emitWarning;
const original: EmitWarning = process.emitWarning.bind(process);

process.emitWarning = ((warning: string | Error, ...args: unknown[]) => {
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
    (warning as Error).name === "ExperimentalWarning" &&
    SQLITE_EXPERIMENTAL.test(String((warning as Error).message))
  ) {
    return;
  }
  return (original as (...a: unknown[]) => void)(warning, ...args);
}) as EmitWarning;
