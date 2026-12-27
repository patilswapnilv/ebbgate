import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  classifyRuntimePresence,
  formatRuntimePresenceLine,
  probeLitellmInstall,
  probeLmStudioInstall,
  probeOllamaInstall,
  type RuntimeInstallProbe,
  runtimeStartCommand,
} from "../src/runtime-install.js";

function probe(opts: {
  which?: string[];
  paths?: string[];
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  home?: string;
}): RuntimeInstallProbe {
  const which = new Set(opts.which ?? []);
  const paths = new Set(opts.paths ?? []);
  return {
    which: async (cmd) => which.has(cmd),
    pathExists: (p) => paths.has(p),
    homedir: () => opts.home ?? "/home/test",
    env: opts.env ?? {},
    platform: opts.platform ?? "linux",
  };
}

describe("probeOllamaInstall", () => {
  it("finds the CLI on PATH", async () => {
    const r = await probeOllamaInstall(probe({ which: ["ollama"] }));
    expect(r).toEqual({ installed: true, evidence: "`ollama` on PATH" });
  });

  it("finds the macOS app when the CLI is missing", async () => {
    const r = await probeOllamaInstall(
      probe({ platform: "darwin", paths: ["/Applications/Ollama.app"] }),
    );
    expect(r.installed).toBe(true);
    expect(r.evidence).toBe("/Applications/Ollama.app");
  });

  it("finds the Windows install under LOCALAPPDATA", async () => {
    // Use path.join so the probe's constructed path matches on this host OS.
    const local = join("C:", "Users", "me", "AppData", "Local");
    const exe = join(local, "Programs", "Ollama", "ollama.exe");
    const r = await probeOllamaInstall(
      probe({
        platform: "win32",
        env: { LOCALAPPDATA: local },
        paths: [exe],
      }),
    );
    expect(r).toEqual({ installed: true, evidence: exe });
  });

  it("reports missing when nothing matches", async () => {
    expect(await probeOllamaInstall(probe({}))).toEqual({ installed: false });
  });
});

describe("probeLmStudioInstall", () => {
  it("prefers `lms` on PATH", async () => {
    const r = await probeLmStudioInstall(probe({ which: ["lms"], platform: "darwin" }));
    expect(r.evidence).toBe("`lms` on PATH");
  });

  it("finds /Applications/LM Studio.app on macOS", async () => {
    const r = await probeLmStudioInstall(
      probe({ platform: "darwin", paths: ["/Applications/LM Studio.app"] }),
    );
    expect(r).toEqual({ installed: true, evidence: "/Applications/LM Studio.app" });
  });

  it("finds ~/.lmstudio/bin/lms on Linux", async () => {
    const r = await probeLmStudioInstall(
      probe({
        platform: "linux",
        home: "/home/test",
        paths: ["/home/test/.lmstudio/bin/lms"],
      }),
    );
    expect(r.installed).toBe(true);
    expect(r.evidence).toContain(".lmstudio/bin/lms");
  });

  it("finds LM Studio.exe under LOCALAPPDATA on Windows", async () => {
    const local = join("D:", "AppData", "Local");
    const exe = join(local, "Programs", "LM Studio", "LM Studio.exe");
    const r = await probeLmStudioInstall(
      probe({
        platform: "win32",
        env: { LOCALAPPDATA: local },
        paths: [exe],
      }),
    );
    expect(r).toEqual({ installed: true, evidence: exe });
  });
});

describe("probeLitellmInstall", () => {
  it("only checks PATH", async () => {
    expect(await probeLitellmInstall(probe({ which: ["litellm"] }))).toMatchObject({
      installed: true,
    });
    expect(await probeLitellmInstall(probe({}))).toEqual({ installed: false });
  });
});

describe("classifyRuntimePresence / formatRuntimePresenceLine", () => {
  it("maps url + install evidence to presence", () => {
    expect(classifyRuntimePresence("http://127.0.0.1:11434", { installed: false })).toBe("running");
    expect(classifyRuntimePresence(null, { installed: true })).toBe("installed");
    expect(classifyRuntimePresence(null, { installed: false })).toBe("missing");
  });

  it("formats installed-but-stopped with the start command", () => {
    const line = formatRuntimePresenceLine({
      presence: "installed",
      url: null,
      port: 11434,
      evidence: "`ollama` on PATH",
      startCommand: runtimeStartCommand("ollama", "linux"),
    });
    expect(line).toMatch(/installed but not running on :11434/);
    expect(line).toContain("`ollama` on PATH");
    expect(line).toContain("ollama serve");
  });
});
