import { describe, expect, it } from "vitest";
import { detectEnvironment, detectServices, formatDetectionSummary } from "../src/detect.js";
import { listPaperclipAgents } from "../src/paperclip-agents.js";
import type { RuntimeInstallProbe } from "../src/runtime-install.js";

function installProbe(opts: {
  which?: string[];
  paths?: string[];
  platform?: NodeJS.Platform;
}): RuntimeInstallProbe {
  const which = new Set(opts.which ?? []);
  const paths = new Set(opts.paths ?? []);
  return {
    which: async (cmd) => which.has(cmd),
    pathExists: (p) => paths.has(p),
    homedir: () => "/home/test",
    env: {},
    platform: opts.platform ?? "linux",
  };
}

describe("detectServices", () => {
  it("returns nulls when nothing is listening", async () => {
    const d = await detectServices(async () => {
      throw new Error("down");
    }, 50);
    expect(d).toEqual({ ollama: null, lmstudio: null, litellm: null, paperclip: null });
  });

  it("records URLs that respond, including LM Studio", async () => {
    const d = await detectServices(async (url) => {
      const u = String(url);
      if (u.includes(":11434")) return new Response("{}", { status: 200 });
      if (u.includes(":1234")) return new Response("{}", { status: 200 });
      if (u.includes(":4000")) return new Response("{}", { status: 200 });
      return new Response("nope", { status: 503 });
    }, 50);
    expect(d.ollama).toBe("http://127.0.0.1:11434");
    expect(d.lmstudio).toBe("http://127.0.0.1:1234");
    expect(d.litellm).toBe("http://127.0.0.1:4000");
    expect(d.paperclip).toBeNull();
  });
});

describe("detectEnvironment (offline)", () => {
  it("reports unset services and the OS presence method", async () => {
    const d = await detectEnvironment({
      fetch: async () => {
        throw new Error("down");
      },
      platform: "darwin",
      env: {},
      timeoutMs: 50,
      smoke: false,
      installProbe: installProbe({ platform: "darwin" }),
    });
    expect(d.ollama).toMatchObject({ url: null, presence: "missing", models: [] });
    expect(d.lmstudio.presence).toBe("missing");
    expect(d.litellm.presence).toBe("missing");
    expect(d.paperclip.key).toBe("unset");
    expect(d.presence.kind).toBe("launchd");
    expect(formatDetectionSummary(d)).toContain("not installed");
  });

  it("distinguishes installed-but-stopped from missing", async () => {
    const d = await detectEnvironment({
      fetch: async () => {
        throw new Error("down");
      },
      platform: "darwin",
      env: {},
      timeoutMs: 50,
      smoke: false,
      installProbe: installProbe({
        platform: "darwin",
        which: ["ollama", "litellm"],
        paths: ["/Applications/LM Studio.app"],
      }),
    });
    expect(d.ollama.presence).toBe("installed");
    expect(d.ollama.evidence).toMatch(/ollama/);
    expect(d.lmstudio.presence).toBe("installed");
    expect(d.lmstudio.evidence).toContain("LM Studio.app");
    expect(d.litellm.presence).toBe("installed");
    const text = formatDetectionSummary(d);
    expect(text).toMatch(/installed but not running/);
    expect(text).toMatch(/ollama serve|brew services start ollama|open -a Ollama/);
    expect(text).toMatch(/LM Studio/);
  });
});

describe("listPaperclipAgents", () => {
  it("parses array payloads", async () => {
    const agents = await listPaperclipAgents(
      "http://paperclip.test",
      "key",
      "co-1",
      async () =>
        new Response(JSON.stringify([{ id: "a1", name: "Inbox" }, { id: "a2" }]), {
          status: 200,
        }),
    );
    expect(agents).toEqual([{ id: "a1", name: "Inbox" }, { id: "a2" }]);
  });

  it("returns empty on failure", async () => {
    const agents = await listPaperclipAgents("http://paperclip.test", "key", "co-1", async () => {
      throw new Error("nope");
    });
    expect(agents).toEqual([]);
  });
});
