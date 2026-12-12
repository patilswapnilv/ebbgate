import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * Node 22 emits ExperimentalWarning when loading node:sqlite; our facade must
 * suppress it so CLI JSON on stdout/stderr stays clean. Node 24+ is already quiet.
 * Spawn a fresh process so other tests cannot have already loaded `node:sqlite`.
 *
 * Uses a plain .mjs fixture (not --experimental-strip-types) so Node 22.16–22.17
 * do not emit an unrelated type-stripping ExperimentalWarning onto stderr.
 */
describe("suppress SQLite ExperimentalWarning", () => {
  it("loads the suppress filter then node:sqlite with empty stderr", () => {
    const fixture = fileURLToPath(new URL("./fixtures/load-sqlite-quiet.mjs", import.meta.url));
    const result = spawnSync(process.execPath, [fixture], {
      encoding: "utf8",
      timeout: 15_000,
      env: { ...process.env, NODE_OPTIONS: "" },
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe("ok");
    expect(result.stderr).toBe("");
  });
});
