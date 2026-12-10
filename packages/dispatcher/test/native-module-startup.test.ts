import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The addon fails to load the way it does after a Node upgrade (ABI 127 → 137).
vi.mock("better-sqlite3", () => ({
  default: class {
    constructor() {
      const err = new Error(
        "The module '/home/me/.npm/_npx/0a1b2c3d/node_modules/better-sqlite3/build/Release/better_sqlite3.node'\n" +
          "was compiled against a different Node.js version using\n" +
          "NODE_MODULE_VERSION 127. This version of Node.js requires\n" +
          "NODE_MODULE_VERSION 137. Please try re-compiling or re-installing\n" +
          "the module (for instance, using `npm rebuild` or `npm install`).",
      ) as NodeJS.ErrnoException;
      err.code = "ERR_DLOPEN_FAILED";
      throw err;
    }
  },
}));

const { runMain } = await import("../src/start.js");
const { openDb } = await import("../src/db/index.js");
const { NativeModuleError } = await import("../src/db/native.js");

describe("better-sqlite3 load failure at startup", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "ebbgate-native-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("openDb throws a NativeModuleError that keeps the original as its cause", () => {
    let caught: unknown;
    try {
      openDb(":memory:");
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(NativeModuleError);
    expect((caught as Error).cause).toBeInstanceOf(Error);
  });

  it("prints exactly one line with the cause and the fix, and no stack trace", async () => {
    const config = join(dir, "ebbgate.yaml");
    writeFileSync(
      config,
      [
        "server:",
        "  port: 18797",
        "  publicUrl: http://127.0.0.1:18797",
        "nodes:",
        "  mini: { runner: http://127.0.0.1:8787, token: mini-token-0123456789abcdef }",
        "paperclip:",
        "  apiUrl: http://127.0.0.1:3100",
        "  apiKey: pc-key-0123456789",
        "  sharedSecret: shared-secret-0123456789",
        "policies:",
        "  - default: { available: local, busy: local-low, offline: defer }",
        "",
      ].join("\n"),
    );
    const lines: string[] = [];
    const result = await runMain(
      { EBBGATE_CONFIG: config, EBBGATE_DB: join(dir, "data", "e.db"), LOG_LEVEL: "silent" },
      (line) => lines.push(line),
    );

    expect(result.code).toBe(1);
    expect(lines).toHaveLength(1);
    const [line] = lines as [string];
    expect(line).not.toContain("\n");
    expect(line).not.toMatch(/\bat\s/);
    expect(line).toMatch(
      /^ebbgate: the SQLite module \(better-sqlite3\) was built for a different Node\.js version/,
    );
    expect(line).toContain("NODE_MODULE_VERSION 127");
    expect(line).toContain('rm -rf "$(npm config get cache)/_npx"');
  });
});
