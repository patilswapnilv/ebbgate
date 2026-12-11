import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * Node 22 emits ExperimentalWarning when loading node:sqlite; our facade must
 * suppress it so CLI JSON on stdout/stderr stays clean. Node 24+ is already quiet.
 * Spawn a fresh process so other tests cannot have already loaded `node:sqlite`.
 */
describe("suppress SQLite ExperimentalWarning", () => {
  it("loads suppress-sqlite-warning then node:sqlite with empty stderr", () => {
    const suppressPath = fileURLToPath(
      new URL("../src/db/suppress-sqlite-warning.ts", import.meta.url),
    );
    const result = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "--experimental-strip-types",
        "-e",
        `
          await import(${JSON.stringify(suppressPath)});
          const { DatabaseSync } = await import("node:sqlite");
          new DatabaseSync(":memory:");
          process.stdout.write("ok");
        `,
      ],
      { encoding: "utf8", timeout: 15_000, env: { ...process.env, NODE_OPTIONS: "" } },
    );
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe("ok");
    expect(result.stderr).toBe("");
  });
});
