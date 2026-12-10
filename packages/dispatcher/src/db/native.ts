/**
 * Turn a failure to load better-sqlite3's native addon into one line that names the
 * cause and the command that fixes it. The usual case is an ABI mismatch: the addon
 * was built under one Node.js version (for example by `npx`, whose cache is shared
 * across Node versions) and is now loaded by another.
 */

export class NativeModuleError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "NativeModuleError";
  }
}

export interface NativeLoadContext {
  /** e.g. "v24.11.0" */
  nodeVersion: string;
  /** process.versions.modules, e.g. "137" */
  abi: string;
}

const ABI_MISMATCH =
  /NODE_MODULE_VERSION (\d+)\.\s+This version of Node\.js requires\s+NODE_MODULE_VERSION (\d+)/;
const MISSING_BINDINGS = /Could not locate the bindings file/;

/** The addon path from the loader's message, used to pick the right fix command. */
function addonPath(message: string): string {
  const m = /(['"]?)(\S*better[-_]sqlite3\S*?\.node)\1/.exec(message);
  return m?.[2] ?? message;
}

/** The command that rebuilds the addon for the running Node, by how ebbgate was installed. */
export function rebuildCommand(path: string): string {
  const p = path.replaceAll("\\", "/");
  if (p.includes("/_npx/")) {
    return 'clear the npx cache with `rm -rf "$(npm config get cache)/_npx"` and run the npx command again';
  }
  if (p.includes("/node_modules/.pnpm/")) return "run `pnpm -r rebuild better-sqlite3`";
  if (p.includes("/lib/node_modules/ebbgate/")) return "run `npm install -g ebbgate`";
  return "run `npm rebuild better-sqlite3`";
}

/**
 * A one-line explanation if `err` is a better-sqlite3 load failure, else undefined
 * (so unrelated errors keep their own message).
 */
export function describeNativeLoadError(
  err: unknown,
  ctx: NativeLoadContext = { nodeVersion: process.version, abi: process.versions.modules },
): string | undefined {
  if (!(err instanceof Error)) return undefined;
  const message = err.message;
  const code = (err as NodeJS.ErrnoException).code;
  const fix = rebuildCommand(addonPath(message));

  const abi = ABI_MISMATCH.exec(message);
  if (abi) {
    return (
      `the SQLite module (better-sqlite3) was built for a different Node.js version ` +
      `(NODE_MODULE_VERSION ${abi[1]}; Node ${ctx.nodeVersion} needs ${abi[2]}), ` +
      `usually after switching Node versions. To fix it, ${fix}.`
    );
  }
  if (MISSING_BINDINGS.test(message)) {
    return (
      "the SQLite module (better-sqlite3) is installed but was never built for " +
      `Node ${ctx.nodeVersion} (its install script did not run). To fix it, ${fix}.`
    );
  }
  if (code === "ERR_DLOPEN_FAILED" && /better[-_]sqlite3/.test(message)) {
    return (
      `the SQLite module (better-sqlite3) could not be loaded by Node ${ctx.nodeVersion} ` +
      `(ABI ${ctx.abi}) on this platform. To fix it, ${fix}.`
    );
  }
  return undefined;
}
