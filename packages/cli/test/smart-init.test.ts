import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DETECT_DEFAULTS,
  detectEnvironment,
  formatDetectionSummary,
  pickDefaultModel,
  presenceMethod,
} from "../src/detect.js";
import { DEFAULT_OLLAMA_MODEL } from "../src/ollama-setup.js";

const prompts = vi.hoisted(() => ({
  texts: [] as Array<{ message: string; initialValue?: string }>,
  confirms: [] as Array<{ message: string; initialValue?: boolean }>,
  notes: [] as string[],
  logs: [] as string[],
}));

vi.mock("@clack/prompts", () => ({
  intro: () => {},
  outro: () => {},
  note: (body: string) => {
    prompts.notes.push(body);
  },
  cancel: () => {},
  log: {
    info: (m: string) => prompts.logs.push(m),
    success: (m: string) => prompts.logs.push(m),
    warn: (m: string) => prompts.logs.push(m),
    error: (m: string) => prompts.logs.push(m),
    message: (m: string) => prompts.logs.push(m),
  },
  isCancel: () => false,
  text: async (opts: { message: string; initialValue?: string; defaultValue?: string }) => {
    prompts.texts.push(opts);
    return opts.initialValue ?? opts.defaultValue ?? "";
  },
  password: async () => undefined,
  confirm: async (opts: { message: string; initialValue?: boolean }) => {
    prompts.confirms.push(opts);
    return opts.initialValue ?? true;
  },
  select: async (opts: { initialValue?: unknown }) => opts.initialValue,
}));

const { runInit } = await import("../src/init.js");
const { setupOllama } = await import("../src/ollama-setup.js");

function fetchMap(
  routes: Record<string, (url: URL, init?: RequestInit) => Response | Promise<Response>>,
): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(
      typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
    );
    const key = `${url.host}${url.pathname}`;
    const route = routes[key];
    if (!route) throw new TypeError(`offline: ${key}`);
    return route(url, init);
  }) as typeof fetch;
}

describe("presenceMethod", () => {
  it("describes launchd on macOS, systemd on Linux, and schtasks on Windows", () => {
    expect(presenceMethod("darwin").summary).toMatch(/macOS.*launchd/i);
    expect(presenceMethod("darwin").machine).toBe("Mac");
    expect(presenceMethod("darwin").kind).toBe("launchd");
    expect(presenceMethod("linux").summary).toMatch(/Linux.*systemd/i);
    expect(presenceMethod("linux").kind).toBe("systemd");
    expect(presenceMethod("linux").machine).toBe("machine");
    expect(presenceMethod("linux").installStep("mini")).toMatch(/agent install --systemd/);
    expect(presenceMethod("linux").installStep("mini")).toMatch(/--node mini/);
    expect(presenceMethod("darwin").installStep("mini")).toMatch(/agent install/);
    expect(presenceMethod("win32").kind).toBe("schtasks");
    expect(presenceMethod("win32").summary).toMatch(/Windows.*Task Scheduler/i);
    expect(presenceMethod("win32").installStep("mini")).toMatch(/agent install --schtasks/);
    expect(presenceMethod("win32").installStep("mini")).toMatch(/--node mini/);
  });
});

describe("pickDefaultModel", () => {
  it("prefers the built-in default when it is installed, else the first installed model", () => {
    expect(pickDefaultModel(["qwen2.5:1.5b", "llama3.2:latest"])).toBe(DEFAULT_OLLAMA_MODEL);
    expect(pickDefaultModel(["qwen2.5:1.5b", "nomic-embed-text"])).toBe("qwen2.5:1.5b");
    expect(pickDefaultModel([])).toBe(DEFAULT_OLLAMA_MODEL);
  });
});

describe("detectEnvironment", () => {
  it("summarises Ollama models, Paperclip version/mode/key, and OS presence", async () => {
    const fetchFn = fetchMap({
      "127.0.0.1:11434/api/tags": () =>
        Response.json({ models: [{ name: "llama3.2:latest" }, { name: "qwen2.5:1.5b" }] }),
      "127.0.0.1:4000/health": () => new Response("ok", { status: 200 }),
      "127.0.0.1:3100/api/health": () =>
        Response.json({
          status: "ok",
          version: "2026.1207.0",
          deploymentMode: "local_trusted",
        }),
      "127.0.0.1:3100/api/companies": (_u, init) => {
        const auth = new Headers(init?.headers).get("authorization");
        if (auth !== "Bearer good-key") return Response.json({ error: "nope" }, { status: 401 });
        return Response.json([{ id: "co-1" }]);
      },
    });

    const d = await detectEnvironment({
      fetch: fetchFn,
      platform: "linux",
      env: { PAPERCLIP_API_KEY: "good-key" },
      timeoutMs: 200,
      smoke: false,
    });

    expect(d.ollama.url).toBe(DETECT_DEFAULTS.ollama);
    expect(d.ollama.models).toEqual(["llama3.2:latest", "qwen2.5:1.5b"]);
    expect(d.ollama.presence).toBe("running");
    expect(d.paperclip.url).toBe(DETECT_DEFAULTS.paperclip);
    expect(d.paperclip.version).toBe("2026.1207.0");
    expect(d.paperclip.deploymentMode).toBe("local_trusted");
    expect(d.paperclip.key).toBe("valid");
    expect(d.presence.kind).toBe("systemd");

    const text = formatDetectionSummary(d);
    expect(text).toContain("Ollama");
    expect(text).toContain("llama3.2:latest");
    expect(text).toContain("LM Studio");
    expect(text).toContain("LiteLLM");
    expect(text).toContain("2026.1207.0");
    expect(text).toContain("local_trusted");
    expect(text).toMatch(/API key.*valid/i);
    expect(text).toMatch(/systemd/i);
  });

  it("marks a missing or rejected Paperclip key without printing it", async () => {
    const fetchFn = fetchMap({
      "127.0.0.1:11434/api/tags": () => {
        throw new TypeError("down");
      },
      "127.0.0.1:4000/health": () => {
        throw new TypeError("down");
      },
      "127.0.0.1:3100/api/health": () =>
        Response.json({ status: "ok", version: "2026.1207.0", deploymentMode: "authenticated" }),
      "127.0.0.1:3100/api/companies": () =>
        Response.json({ error: "unauthorized" }, { status: 401 }),
    });

    const unset = await detectEnvironment({
      fetch: fetchFn,
      platform: "darwin",
      env: {},
      timeoutMs: 200,
      smoke: false,
    });
    expect(unset.paperclip.key).toBe("unset");
    expect(formatDetectionSummary(unset)).not.toMatch(/Bearer|secret|token=/i);

    const bad = await detectEnvironment({
      fetch: fetchFn,
      platform: "darwin",
      env: { PAPERCLIP_API_KEY: "bad-secret-should-not-leak" },
      timeoutMs: 200,
      smoke: false,
    });
    expect(bad.paperclip.key).toBe("invalid");
    expect(formatDetectionSummary(bad)).not.toContain("bad-secret-should-not-leak");
  });
});

describe("ebbgate init (smart, platform-aware)", () => {
  let dir: string;
  beforeEach(() => {
    prompts.texts.length = 0;
    prompts.confirms.length = 0;
    prompts.notes.length = 0;
    prompts.logs.length = 0;
    dir = mkdtempSync(join(tmpdir(), "ebbgate-smart-init-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("shows a detection summary first and skips prompts for what was detected", async () => {
    const fetchFn = fetchMap({
      "127.0.0.1:11434/api/tags": () =>
        Response.json({ models: [{ name: "llama3.2:latest" }, { name: "qwen2.5:1.5b" }] }),
      "127.0.0.1:4000/health": () => new Response("ok", { status: 200 }),
      "127.0.0.1:3100/api/health": () =>
        Response.json({
          status: "ok",
          version: "2026.1207.0",
          deploymentMode: "local_trusted",
        }),
      "127.0.0.1:3100/api/companies": () => Response.json([{ id: "co-1" }]),
    });

    await runInit({
      cwd: dir,
      fetch: fetchFn,
      env: { PAPERCLIP_API_KEY: "good-key" },
      platform: "linux",
      smoke: false,
      ollama: { mode: "skip", skipReason: "test", platform: "linux", log: () => {} },
    });

    const asked = prompts.texts.map((t) => t.message).join("\n");
    expect(asked).not.toMatch(/Ollama URL/);
    expect(asked).not.toMatch(/Paperclip API URL/);
    expect(prompts.logs.join("\n") + prompts.notes.join("\n")).toMatch(/Detected|Ollama|Paperclip/);
  });

  it("defaults the model to an installed one", async () => {
    const fetchFn = fetchMap({
      "127.0.0.1:11434/api/tags": () => Response.json({ models: [{ name: "qwen2.5:1.5b" }] }),
      "127.0.0.1:4000/health": () => {
        throw new TypeError("down");
      },
      "127.0.0.1:3100/api/health": () => {
        throw new TypeError("down");
      },
    });

    const result = await runInit({
      cwd: dir,
      yes: true,
      fetch: fetchFn,
      env: {},
      platform: "linux",
      smoke: false,
    });
    expect(result.answers.model).toBe("qwen2.5:1.5b");
  });

  it("uses Linux wording and lists runner + gateway in next steps", async () => {
    const offline = (async () => {
      throw new Error("offline");
    }) as typeof fetch;

    const result = await runInit({
      cwd: dir,
      yes: true,
      fetch: offline,
      env: {},
      platform: "linux",
    });

    expect(result.summary).toMatch(/agent install --systemd/);
    expect(result.summary).not.toMatch(/this Mac \(launchd\)/);
    expect(result.summary).toMatch(/serve --with-runner/);
    expect(result.summary).toMatch(/gateway|OpenClaw|18789/i);
  });

  it("uses macOS wording for presence install on darwin", async () => {
    const offline = (async () => {
      throw new Error("offline");
    }) as typeof fetch;

    const result = await runInit({
      cwd: dir,
      yes: true,
      fetch: offline,
      env: {},
      platform: "darwin",
      answers: { nodes: [{ id: "mini", prefer: true }] },
    });

    expect(result.summary).toMatch(/agent install --node mini/);
    expect(result.summary).toMatch(/Mac|launchd/i);
    expect(result.summary).toMatch(/serve --with-runner/);
    expect(result.summary).toMatch(/gateway|OpenClaw|18789/i);
  });
});

describe("D11: Linux remote installer defaults to No", () => {
  it("passes initialValue:false for the curl|sh confirm", async () => {
    const asked: Array<{ message: string; initialValue?: boolean }> = [];
    const fetchFn = (async () => {
      throw new TypeError("down");
    }) as typeof fetch;
    const runner = {
      which: async (cmd: string) => cmd === "curl",
      run: async () => 0,
      spawnDetached: () => {},
    };

    await setupOllama({
      ollamaUrl: "http://127.0.0.1:11434",
      model: DEFAULT_OLLAMA_MODEL,
      mode: "ask",
      platform: "linux",
      runner,
      fetch: fetchFn,
      confirm: async (message, opts) => {
        asked.push(
          opts?.initialValue === undefined
            ? { message }
            : { message, initialValue: opts.initialValue },
        );
        return false;
      },
      log: () => {},
      sleep: async () => {},
      waitMs: 0,
    });

    expect(asked[0]?.message).toMatch(/official script/);
    expect(asked[0]?.initialValue).toBe(false);
  });
});
