import { mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { EXPLAIN_EXIT, runStatusCommand } from "../src/explain.js";
import { resolveSwiftBarPluginScript, runSwiftBarCommand } from "../src/swiftbar.js";

const repoPlugin = fileURLToPath(
  new URL("../../../plugins/swiftbar/ebbgate.30s.sh", import.meta.url),
);

describe("ebbgate status --swiftbar", () => {
  const now = new Date("2026-11-23T12:00:00.000Z");

  it("prints a stopped menu and exits 0 when there is no secret", async () => {
    const out: string[] = [];
    const code = await runStatusCommand(["--swiftbar"], {
      env: { EG_PAPERCLIP_SECRET: undefined },
      out: (l) => out.push(l),
      err: () => {},
      now: () => now,
    });
    expect(code).toBe(EXPLAIN_EXIT.ok);
    expect(out.join("\n")).toContain("○ ebbgate stopped");
    expect(out.join("\n")).toContain("no EG_PAPERCLIP_SECRET");
  });

  it("prints an online menu from /status JSON", async () => {
    const out: string[] = [];
    const body = {
      presence: {
        overall: "available",
        nodes: [{ node: "mini", state: "available", lastSeenAt: null }],
      },
      nodes: [
        {
          node: "mini",
          state: "available",
          lastSeenAt: "2026-11-23T11:59:00.000Z",
          report: {
            onBattery: false,
            userIdleSeconds: 5,
            freeRamGb: 16,
            mode: "auto",
          },
        },
      ],
      queue: { pending: 0, waking: 0, done: 0, expired: 0, held: 0 },
      waiting: [],
      topReason: null,
    };
    const fetchFn: typeof fetch = async () =>
      new Response(JSON.stringify(body), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    const code = await runStatusCommand(["--swiftbar"], {
      env: { EG_PAPERCLIP_SECRET: "shared-secret-0123456789abcdef", EBBGATE_NODE: "mini" },
      fetch: fetchFn,
      out: (l) => out.push(l),
      err: () => {},
      now: () => now,
    });
    expect(code).toBe(EXPLAIN_EXIT.ok);
    const text = out.join("\n");
    expect(text.split("\n")[0]).toBe("● available");
    expect(text).toContain("Power: AC");
    expect(text).toContain("Dispatcher: up");
  });

  it("treats dispatcher failures as stopped and still exits 0", async () => {
    const out: string[] = [];
    const fetchFn: typeof fetch = async () => {
      throw new Error("ECONNREFUSED");
    };
    const code = await runStatusCommand(["--swiftbar"], {
      env: { EG_PAPERCLIP_SECRET: "shared-secret-0123456789abcdef" },
      fetch: fetchFn,
      out: (l) => out.push(l),
      err: () => {},
      now: () => now,
    });
    expect(code).toBe(EXPLAIN_EXIT.ok);
    expect(out.join("\n")).toContain("○ ebbgate stopped");
  });

  it("still exits 0 when --json and --swiftbar are combined", async () => {
    const out: string[] = [];
    const code = await runStatusCommand(["--json", "--swiftbar"], {
      env: { EG_PAPERCLIP_SECRET: "x" },
      out: (l) => out.push(l),
      err: () => {},
    });
    // Conflicting flags: prefer a non-crashing SwiftBar document over a hard fail.
    expect(code).toBe(EXPLAIN_EXIT.ok);
    expect(out.join("\n")).toContain("○ ebbgate stopped");
  });
});

describe("ebbgate swiftbar install / uninstall", () => {
  it("resolves the repo plugin script", () => {
    expect(resolveSwiftBarPluginScript()).toBe(repoPlugin);
    expect(readFileSync(resolveSwiftBarPluginScript(), "utf8")).toContain("status --swiftbar");
  });

  it("symlinks into --dir and uninstalls", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ebbgate-swiftbar-"));
    const source = join(dir, "source.sh");
    writeFileSync(source, "#!/bin/sh\necho ok\n", { mode: 0o755 });
    const out: string[] = [];
    const err: string[] = [];

    expect(
      await runSwiftBarCommand(["install", "--dir", dir], {
        out: (l) => out.push(l),
        err: (l) => err.push(l),
        resolvePlugin: () => source,
      }),
    ).toBe(0);
    expect(out.join("\n")).toContain(`linked ${join(dir, "ebbgate.30s.sh")}`);

    out.length = 0;
    expect(
      await runSwiftBarCommand(["uninstall", "--dir", dir], {
        out: (l) => out.push(l),
        err: (l) => err.push(l),
      }),
    ).toBe(0);
    expect(out.join("\n")).toContain("removed");
  });

  it("refuses to overwrite a real file without --force", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ebbgate-swiftbar-"));
    const target = join(dir, "ebbgate.30s.sh");
    writeFileSync(target, "keep\n");
    const source = join(dir, "source.sh");
    writeFileSync(source, "#!/bin/sh\n", { mode: 0o755 });
    const err: string[] = [];
    expect(
      await runSwiftBarCommand(["install", "--dir", dir], {
        out: () => {},
        err: (l) => err.push(l),
        resolvePlugin: () => source,
      }),
    ).toBe(1);
    expect(err.join("\n")).toMatch(/already exists/);
    expect(readFileSync(target, "utf8")).toBe("keep\n");

    expect(
      await runSwiftBarCommand(["install", "--dir", dir, "--force"], {
        out: () => {},
        err: () => {},
        resolvePlugin: () => source,
      }),
    ).toBe(0);
  });

  it("replaces an existing symlink without --force", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ebbgate-swiftbar-"));
    const oldSource = join(dir, "old.sh");
    const newSource = join(dir, "new.sh");
    writeFileSync(oldSource, "old\n", { mode: 0o755 });
    writeFileSync(newSource, "new\n", { mode: 0o755 });
    symlinkSync(oldSource, join(dir, "ebbgate.30s.sh"));
    expect(
      await runSwiftBarCommand(["install", "--dir", dir], {
        out: () => {},
        err: () => {},
        resolvePlugin: () => newSource,
      }),
    ).toBe(0);
  });
});
