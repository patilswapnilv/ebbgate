import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { main } from "../src/cli.js";
import { runTaskCommand, TASK_EXIT } from "../src/task.js";
import { runTryCommand, startTryCommand, TRY_EXIT, type TryCliHandle } from "../src/try.js";

const FIVE_MIN_MS = 5 * 60 * 1000;

function fakeSignals() {
  const em = new EventEmitter();
  return {
    once: em.once.bind(em),
    off: em.off.bind(em),
    emit: (s: NodeJS.Signals) => em.emit(s, s),
  } as unknown as Pick<NodeJS.Process, "once" | "off"> & { emit(s: NodeJS.Signals): boolean };
}

describe("ebbgate try", () => {
  let handle: TryCliHandle | undefined;
  let stateDir: string;
  let signals: ReturnType<typeof fakeSignals>;

  afterEach(async () => {
    if (handle) {
      signals.emit("SIGTERM");
      await handle.done;
      handle = undefined;
    }
    if (stateDir) rmSync(stateDir, { recursive: true, force: true });
  });

  it("is listed in help", async () => {
    const out: string[] = [];
    const orig = console.log;
    console.log = (m: string) => out.push(m);
    try {
      await main(["--help"]);
    } finally {
      console.log = orig;
    }
    expect(out.join("\n")).toMatch(/ebbgate try/);
  });

  it("from one command to a completed task takes under five minutes (CI)", async () => {
    stateDir = mkdtempSync(join(tmpdir(), "ebbgate-try-cli-"));
    signals = fakeSignals();
    const lines: string[] = [];
    const started = Date.now();

    handle = await startTryCommand([], {
      stateDir,
      write: (l) => lines.push(l),
      forceEcho: true,
      presenceIntervalMs: 50,
      signals,
    });
    expect(handle.code).toBe(TRY_EXIT.OK);

    const text = lines.join("\n");
    expect(text).toMatch(/Next:/);
    expect(text).toMatch(/ebbgate task add/);
    expect(text).toContain(`--dispatcher ${handle.dispatcherUrl}`);
    expect(text).toContain(`--env ${handle.envPath}`);
    // Never print credentials.
    const secret = readFileSync(handle.envPath, "utf8").match(/^EG_PAPERCLIP_SECRET=(.+)$/m)?.[1];
    expect(secret).toBeTruthy();
    expect(text).not.toContain(secret as string);

    const out: string[] = [];
    const err: string[] = [];
    const code = await runTaskCommand(
      ["add", "playground hello", "--dispatcher", handle.dispatcherUrl, "--env", handle.envPath],
      {
        cwd: stateDir,
        env: { HOME: stateDir },
        out: (l) => out.push(l),
        err: (l) => err.push(l),
      },
    );
    expect(code).toBe(TASK_EXIT.OK);
    expect(out.join("\n")).toMatch(/outcome: completed \(HTTP 200\)/);
    expect(out.join("\n")).toMatch(/ebbgate-try echo|playground hello/);
    expect(`${out.join("\n")}\n${err.join("\n")}`).not.toContain(secret as string);
    expect(Date.now() - started).toBeLessThan(FIVE_MIN_MS);
  });

  it("runTryCommand exits cleanly after SIGTERM", async () => {
    stateDir = mkdtempSync(join(tmpdir(), "ebbgate-try-stop-"));
    signals = fakeSignals();
    const done = runTryCommand([], {
      stateDir,
      write: () => {},
      forceEcho: true,
      presenceIntervalMs: 50,
      signals,
    });
    // Give the playground a moment to bind, then stop.
    await new Promise((r) => setTimeout(r, 200));
    signals.emit("SIGINT");
    expect(await done).toBe(TRY_EXIT.OK);
  });
});
