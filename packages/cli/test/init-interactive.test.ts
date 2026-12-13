import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

interface TextOpts {
  message: string;
  initialValue?: string;
  defaultValue?: string;
  placeholder?: string;
  validate?: (v: string | undefined) => string | Error | undefined;
}

const prompts = vi.hoisted(() => ({ texts: [] as TextOpts[] }));

// Pressing Enter on every prompt, with @clack/core's finalize rule: an empty value
// becomes `defaultValue`, which is undefined unless the prompt sets one.
vi.mock("@clack/prompts", () => ({
  intro: () => {},
  outro: () => {},
  note: () => {},
  cancel: () => {},
  log: { info: () => {}, success: () => {}, warn: () => {}, error: () => {}, message: () => {} },
  isCancel: () => false,
  text: async (opts: TextOpts) => {
    prompts.texts.push(opts);
    const submitted = opts.initialValue ?? "";
    const error = opts.validate?.(submitted);
    if (error) throw new Error(`blank answer rejected for "${opts.message}": ${String(error)}`);
    return submitted || opts.defaultValue;
  },
  password: async () => undefined,
  confirm: async (opts: { message?: string; initialValue?: boolean }) => opts.initialValue ?? true,
  select: async (opts: { initialValue?: unknown }) => opts.initialValue,
}));

const { runInit, INIT_FILES } = await import("../src/init.js");

const offline = (async () => {
  throw new Error("offline");
}) as typeof fetch;

describe("ebbgate init (interactive, Enter on every prompt)", () => {
  let interactiveDir: string;
  let yesDir: string;
  beforeEach(() => {
    prompts.texts.length = 0;
    interactiveDir = mkdtempSync(join(tmpdir(), "ebbgate-init-i-"));
    yesDir = mkdtempSync(join(tmpdir(), "ebbgate-init-y-"));
  });
  afterEach(() => {
    rmSync(interactiveDir, { recursive: true, force: true });
    rmSync(yesDir, { recursive: true, force: true });
  });

  it("completes and writes the same files as --yes", async () => {
    const interactive = await runInit({ cwd: interactiveDir, fetch: offline, env: {} });
    const yes = await runInit({ cwd: yesDir, yes: true, fetch: offline, env: {} });

    // `data/` is the default SQLite parent (not in INIT_FILES: serve may create it too).
    expect(readdirSync(interactiveDir).sort()).toEqual([...INIT_FILES, "data"].sort());
    expect(readdirSync(interactiveDir).sort()).toEqual(readdirSync(yesDir).sort());
    for (const file of ["ebbgate.yaml", ".env.example", "litellm.config.yaml"]) {
      expect(readFileSync(join(interactiveDir, file), "utf8")).toBe(
        readFileSync(join(yesDir, file), "utf8"),
      );
    }
    expect(interactive.answers).toEqual(yes.answers);
    expect(interactive.answers.cloudRunner).toBeUndefined();
    expect(interactive.answers.agents).toEqual([]);
  });

  it("asks every optional question and none of them finalizes to undefined", async () => {
    await runInit({ cwd: interactiveDir, fetch: offline, env: {} });

    const messages = prompts.texts.map((t) => t.message);
    expect(messages).toEqual(
      expect.arrayContaining([
        expect.stringContaining("Cloud runner URL"),
        expect.stringContaining("Paperclip company id"),
        expect.stringContaining("Non-private agents"),
      ]),
    );
    // clack echoes a submitted text prompt as `value || placeholder`: blank with
    // neither shows the literal "undefined".
    for (const t of prompts.texts) {
      expect(t.initialValue || t.defaultValue || t.placeholder, t.message).toBeTruthy();
    }
  });
});
