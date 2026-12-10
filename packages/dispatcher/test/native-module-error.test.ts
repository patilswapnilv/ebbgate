import { describe, expect, it } from "vitest";
import { describeNativeLoadError, rebuildCommand } from "../src/db/native.js";

const CTX = { nodeVersion: "v24.24.0", abi: "137" };

/** Exactly what Node throws when the addon was built under Node 22 and loaded by Node 24. */
function abiError(addon: string): Error {
  const err = new Error(
    `The module '${addon}'\n` +
      "was compiled against a different Node.js version using\n" +
      "NODE_MODULE_VERSION 127. This version of Node.js requires\n" +
      "NODE_MODULE_VERSION 137. Please try re-compiling or re-installing\n" +
      "the module (for instance, using `npm rebuild` or `npm install`).",
  ) as NodeJS.ErrnoException;
  err.code = "ERR_DLOPEN_FAILED";
  return err;
}

const PNPM_ADDON =
  "/home/me/ebbgate/node_modules/.pnpm/better-sqlite3@12.11.1/node_modules/better-sqlite3/build/Release/better_sqlite3.node";
const NPX_ADDON =
  "/home/me/.npm/_npx/0a1b2c3d4e5f6a7b/node_modules/better-sqlite3/build/Release/better_sqlite3.node";

describe("describeNativeLoadError", () => {
  it("names the ABI mismatch and the pnpm fix for a checkout, on one line", () => {
    const line = describeNativeLoadError(abiError(PNPM_ADDON), CTX);
    expect(line).toBe(
      "the SQLite module (better-sqlite3) was built for a different Node.js version " +
        "(NODE_MODULE_VERSION 127; Node v24.24.0 needs 137), usually after switching " +
        "Node versions. To fix it, run `pnpm -r rebuild better-sqlite3`.",
    );
    expect(line).not.toContain("\n");
  });

  it("tells npx users to clear the npx cache", () => {
    const line = describeNativeLoadError(abiError(NPX_ADDON), CTX);
    expect(line).toContain('rm -rf "$(npm config get cache)/_npx"');
    expect(line).not.toContain("\n");
  });

  it("explains an addon that was never built", () => {
    const err = new Error(
      "Could not locate the bindings file. Tried:\n" +
        ` → /srv/app/node_modules/better-sqlite3/build/better_sqlite3.node\n` +
        ` → /srv/app/node_modules/better-sqlite3/build/Release/better_sqlite3.node`,
    );
    const line = describeNativeLoadError(err, CTX);
    expect(line).toContain("was never built for Node v24.24.0");
    expect(line).toContain("`npm rebuild better-sqlite3`");
    expect(line).not.toContain("\n");
  });

  it("covers other dlopen failures of the addon", () => {
    const err = new Error(
      `dlopen(${PNPM_ADDON}, 0x0001): tried: '${PNPM_ADDON}' (mach-o file, but is an incompatible architecture)`,
    ) as NodeJS.ErrnoException;
    err.code = "ERR_DLOPEN_FAILED";
    expect(describeNativeLoadError(err, CTX)).toContain("could not be loaded by Node v24.24.0");
  });

  it("leaves unrelated errors alone", () => {
    expect(
      describeNativeLoadError(new Error("SQLITE_CANTOPEN: unable to open database file"), CTX),
    ).toBe(undefined);
    expect(describeNativeLoadError("not an error", CTX)).toBeUndefined();
  });
});

describe("rebuildCommand", () => {
  it.each([
    [NPX_ADDON, "npx cache"],
    [PNPM_ADDON, "`pnpm -r rebuild better-sqlite3`"],
    [
      "/usr/local/lib/node_modules/ebbgate/node_modules/better-sqlite3/build/Release/better_sqlite3.node",
      "`npm install -g ebbgate`",
    ],
    [
      "C:\\Users\\me\\AppData\\Local\\npm-cache\\_npx\\0a1b\\node_modules\\better-sqlite3\\build\\Release\\better_sqlite3.node",
      "npx cache",
    ],
    [
      "/srv/app/node_modules/better-sqlite3/build/Release/better_sqlite3.node",
      "`npm rebuild better-sqlite3`",
    ],
  ])("%s", (path, expected) => {
    expect(rebuildCommand(path)).toContain(expected);
  });
});
