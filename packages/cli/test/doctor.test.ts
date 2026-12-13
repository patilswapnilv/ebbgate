import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type CheckResult,
  checkNode,
  type DoctorReport,
  type FixResult,
  formatDoctorReport,
  runDoctor,
  runDoctorCommand,
  runnerHealthzUrl,
} from "../src/doctor.js";
import { runInit } from "../src/init.js";
import type { RuntimeInstallProbe } from "../src/runtime-install.js";

const NOW = new Date("2026-11-23T10:00:00Z");
const PAPERCLIP_KEY = "pc-live-key-0123456789";

type Route = (url: URL, init?: RequestInit) => Response | Promise<Response>;

function stubInstall(which: string[] = []): RuntimeInstallProbe {
  const set = new Set(which);
  return {
    which: async (cmd) => set.has(cmd),
    pathExists: () => false,
    homedir: () => "/tmp",
    env: {},
    platform: "linux",
  };
}

/** A fake network: dispatcher, runner, gateway, Ollama and Paperclip, each overridable. */
function fakeNet(overrides: Record<string, Route> = {}, secret?: () => string) {
  const calls: string[] = [];
  const bodies: string[] = [];
  const routes: Record<string, Route> = {
    "127.0.0.1:8790/healthz": () => Response.json({ ok: true }),
    "127.0.0.1:8790/status": (_u, init) => {
      const auth = new Headers(init?.headers).get("authorization");
      if (secret && auth !== `Bearer ${secret()}`) return Response.json({}, { status: 401 });
      return Response.json({
        nodes: [{ node: "mini", state: "available", lastSeenAt: "2026-11-23T09:59:40Z" }],
      });
    },
    "127.0.0.1:8787/healthz": () => Response.json({ ok: true }),
    "127.0.0.1:18789/paperclip": () => new Response(null, { status: 405 }),
    "127.0.0.1:11434/api/tags": () => Response.json({ models: [{ name: "llama3.2" }] }),
    "127.0.0.1:11434/api/generate": () =>
      Response.json({ response: "SMOKE_BODY_MUST_NOT_LEAK", done: true }),
    // Authenticated: /api/health ignores the bearer, so doctor must not use it.
    "127.0.0.1:3100/api/companies": (_u, init) => {
      const auth = new Headers(init?.headers).get("authorization");
      if (auth !== `Bearer ${PAPERCLIP_KEY}`)
        return Response.json({ error: "unauthorized" }, { status: 401 });
      return Response.json([{ id: "company-1", name: "Test" }]);
    },
    ...overrides,
  };
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    calls.push(`${url.host}${url.pathname}`);
    if (typeof init?.body === "string") bodies.push(init.body);
    const route = routes[`${url.host}${url.pathname}`];
    if (!route) throw new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } });
    return route(url, init);
  }) as typeof fetch;
  return { fetchFn, calls, bodies };
}

const down: Route = () => {
  throw new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } });
};

function byId(report: DoctorReport, id: string): CheckResult {
  const c = report.checks.find((x) => x.id === id);
  if (!c) throw new Error(`no check ${id}`);
  return c;
}

describe("ebbgate doctor", () => {
  let dir: string;
  let secret = "";
  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "ebbgate-doctor-"));
    const r = await runInit({
      cwd: dir,
      yes: true,
      env: { PAPERCLIP_API_KEY: PAPERCLIP_KEY },
      fetch: (async () => {
        throw new Error("offline");
      }) as typeof fetch,
      answers: { nodes: [{ id: "mini", prefer: true }] },
    });
    secret = r.sharedSecret;
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const doctor = (
    net = fakeNet({}, () => secret),
    env: NodeJS.ProcessEnv = {},
    extra: Parameters<typeof runDoctor>[0] = {},
  ) =>
    runDoctor({
      cwd: dir,
      env,
      fetch: net.fetchFn,
      now: () => NOW,
      nodeVersion: "22.12.0",
      installProbe: stubInstall(),
      ...extra,
    });

  it("passes every check on a fresh init with everything running", async () => {
    const report = await doctor();
    expect(report.checks.map((c) => [c.id, c.status])).toEqual([
      ["node", "pass"],
      ["config", "pass"],
      ["secrets", "pass"],
      ["dispatcher", "pass"],
      ["dispatcher-auth", "pass"],
      ["heartbeat", "pass"],
      ["runner", "pass"],
      ["gateway", "pass"],
      ["ollama", "pass"],
      ["lmstudio", "pass"],
      ["litellm", "pass"],
      ["smoke-ollama", "pass"],
      ["cloud", "pass"],
      ["sqlite", "pass"],
      ["paperclip", "pass"],
    ]);
    expect(report.ok).toBe(true);
    expect(byId(report, "cloud").message).toMatch(/nothing leaves your machines/);
  });

  it("never prints a secret or smoke completion body, in text or JSON", async () => {
    const out: string[] = [];
    const net = fakeNet({}, () => secret);
    for (const args of [[], ["--json"]]) {
      await runDoctorCommand(args, {
        cwd: dir,
        env: {},
        fetch: net.fetchFn,
        now: () => NOW,
        nodeVersion: "22.12.0",
        installProbe: stubInstall(),
        write: (s) => out.push(s),
      });
    }
    const text = out.join("\n");
    expect(text).not.toContain(secret);
    expect(text).not.toContain(PAPERCLIP_KEY);
    expect(text).not.toContain("SMOKE_BODY_MUST_NOT_LEAK");
  });

  it("fails with a fix when there is no config, and exits 1", async () => {
    const empty = mkdtempSync(join(tmpdir(), "ebbgate-doctor-empty-"));
    try {
      const out: string[] = [];
      const code = await runDoctorCommand([], {
        cwd: empty,
        env: {},
        fetch: fakeNet().fetchFn,
        nodeVersion: "22.12.0",
        write: (s) => out.push(s),
      });
      expect(code).toBe(1);
      expect(out.join("\n")).toMatch(/FAIL\s+Config\s+no ebbgate\.yaml/);
      expect(out.join("\n")).toContain("fix: run `ebbgate init`");
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  });

  it("names a missing secret variable and still checks the rest", async () => {
    writeFileSync(join(dir, ".env"), "EG_NODE_MINI_TOKEN=node-token-0123456789\n", {
      mode: 0o600,
    });
    const report = await doctor(fakeNet());
    const config = byId(report, "config");
    expect(config.status).toBe("fail");
    expect(config.message).toContain("EG_PAPERCLIP_SECRET");
    // The Paperclip key is optional (degraded mode), so it is a warning, not part of the failure.
    expect(config.message).not.toContain("PAPERCLIP_API_KEY");
    expect(config.fix).toContain(join(dir, ".env"));
    expect(byId(report, "dispatcher").status).toBe("pass"); // URL still known
    expect(byId(report, "dispatcher-auth").status).toBe("warn");
    expect(byId(report, "paperclip").status).toBe("warn");
    expect(report.ok).toBe(false);
  });

  it("warns, never fails, when only PAPERCLIP_API_KEY is missing", async () => {
    const envPath = join(dir, ".env");
    const withoutKey = readFileSync(envPath, "utf8")
      .split("\n")
      .filter((l) => !l.startsWith("PAPERCLIP_API_KEY="))
      .join("\n");
    writeFileSync(envPath, withoutKey, { mode: 0o600 });
    const report = await doctor();
    expect(byId(report, "config").status).toBe("pass");
    const paperclip = byId(report, "paperclip");
    expect(paperclip.status).toBe("warn");
    expect(paperclip.message).toContain("PAPERCLIP_API_KEY");
    expect(paperclip.fix).toContain("PAPERCLIP_API_KEY");
    expect(report.checks.filter((c) => c.status === "fail")).toEqual([]);
    expect(report.ok).toBe(true);
  });

  it("fails when the secrets file is readable by others", async () => {
    chmodSync(join(dir, ".env"), 0o644);
    const s = byId(await doctor(), "secrets");
    expect(s.status).toBe("fail");
    expect(s.fix).toMatch(/doctor --fix|chmod 600/);
    expect(s.fix).toContain(join(dir, ".env"));
  });

  it("fails when the dispatcher is down, and skips the heartbeat", async () => {
    const report = await doctor(fakeNet({ "127.0.0.1:8790/healthz": down }));
    expect(byId(report, "dispatcher").status).toBe("fail");
    expect(byId(report, "dispatcher").message).toContain("ECONNREFUSED");
    expect(byId(report, "heartbeat").status).toBe("warn");
    expect(report.ok).toBe(false);
  });

  it("fails auth when the running dispatcher has a different secret", async () => {
    const report = await doctor(fakeNet({}, () => "some-other-secret-0123456789"));
    expect(byId(report, "dispatcher-auth").status).toBe("fail");
  });

  it("warns on a stale or missing heartbeat", async () => {
    const stale = fakeNet({
      "127.0.0.1:8790/status": () =>
        Response.json({ nodes: [{ node: "mini", lastSeenAt: "2026-11-23T09:50:00Z" }] }),
    });
    const hb = byId(await doctor(stale), "heartbeat");
    expect(hb.status).toBe("warn");
    expect(hb.message).toMatch(/mini: last seen 600s ago/);
    expect(hb.fix).toMatch(
      process.platform === "darwin"
        ? /ebbgate agent install --node mini/
        : /ebbgate serve --with-agent|ebbgate agent run/,
    );

    const never = fakeNet({ "127.0.0.1:8790/status": () => Response.json({ nodes: [] }) });
    expect(byId(await doctor(never), "heartbeat").message).toMatch(/mini: never reported/);
  });

  it("warns when Ollama is unreachable or has no models", async () => {
    const off = byId(await doctor(fakeNet({ "127.0.0.1:11434/api/tags": down })), "ollama");
    expect(off.status).toBe("warn");
    expect(off.message).toMatch(/not installed/);
    const empty = byId(
      await doctor(fakeNet({ "127.0.0.1:11434/api/tags": () => Response.json({ models: [] }) })),
      "ollama",
    );
    expect(empty.fix).toContain("ollama pull");
  });

  it("distinguishes installed-but-stopped Ollama from not installed", async () => {
    const report = await doctor(
      fakeNet({ "127.0.0.1:11434/api/tags": down }),
      {},
      {
        installProbe: stubInstall(["ollama"]),
      },
    );
    const ollama = byId(report, "ollama");
    expect(ollama.status).toBe("warn");
    expect(ollama.message).toMatch(/installed but not running/);
    expect(ollama.fix).toMatch(/ollama serve|systemctl/);
    expect(ollama.message).not.toMatch(/not installed/);
  });

  it("warns when LM Studio / LiteLLM are installed but stopped", async () => {
    const report = await doctor(fakeNet(), {}, { installProbe: stubInstall(["lms", "litellm"]) });
    expect(byId(report, "lmstudio").message).toMatch(/installed but not running/);
    expect(byId(report, "lmstudio").fix).toMatch(/lms server start|LM Studio/);
    expect(byId(report, "litellm").message).toMatch(/installed but not running/);
    expect(byId(report, "litellm").fix).toMatch(/litellm --config/);
  });

  it("runs a 1-token Ollama smoke and can skip it", async () => {
    const net = fakeNet({}, () => secret);
    const report = await doctor(net);
    expect(byId(report, "smoke-ollama").status).toBe("pass");
    expect(net.calls).toContain("127.0.0.1:11434/api/generate");

    const skipped = await doctor(net, {}, { skipSmoke: true });
    expect(byId(skipped, "smoke-ollama").status).toBe("warn");
    expect(byId(skipped, "smoke-ollama").message).toMatch(/skip/i);
  });

  it("doctor --fix skips starting stopped runtimes with the start command", async () => {
    const report = await runDoctor({
      cwd: dir,
      env: {},
      fetch: fakeNet({ "127.0.0.1:11434/api/tags": down }).fetchFn,
      now: () => NOW,
      nodeVersion: "22.12.0",
      installProbe: stubInstall(["ollama"]),
      fix: true,
      skipSmoke: true,
    });
    const fix = report.fixes?.find((f) => f.id === "ollama");
    expect(fix?.status).toBe("skipped");
    expect(fix?.message).toMatch(/not auto-fixable|unsafe|ollama serve/);
  });

  it("follows EBBGATE_OLLAMA_URL and EBBGATE_DISPATCHER_URL", async () => {
    const net = fakeNet({
      "studio:11434/api/tags": () => Response.json({ models: [{ name: "llama3.2:latest" }] }),
      "disp:9000/healthz": () => Response.json({ ok: true }),
    });
    const report = await doctor(net, {
      EBBGATE_OLLAMA_URL: "http://studio:11434",
      EBBGATE_DISPATCHER_URL: "http://disp:9000/",
    });
    expect(byId(report, "ollama").status).toBe("pass");
    expect(net.calls).toContain("disp:9000/healthz");
  });

  it("fails when the runner shim is down", async () => {
    const report = await doctor(fakeNet({ "127.0.0.1:8787/healthz": down }));
    const runner = byId(report, "runner");
    expect(runner.status).toBe("fail");
    expect(runner.message).toMatch(/8787/);
    expect(runner.message).toContain("ECONNREFUSED");
    expect(runner.fix).toMatch(/ebbgate serve --with-runner|ebbgate runner/);
    expect(report.ok).toBe(false);
  });

  it("probes /healthz on the runner origin even when runner URL includes /run", async () => {
    expect(runnerHealthzUrl("http://127.0.0.1:8787/run")).toBe("http://127.0.0.1:8787/healthz");
    expect(runnerHealthzUrl("http://127.0.0.1:8787/run/")).toBe("http://127.0.0.1:8787/healthz");
    // Rewrite config so the node runner has a /run path (as ebbgate init writes).
    const yaml = readFileSync(join(dir, "ebbgate.yaml"), "utf8").replace(
      /runner:\s*http:\/\/127\.0\.0\.1:8787\b/,
      "runner: http://127.0.0.1:8787/run",
    );
    writeFileSync(join(dir, "ebbgate.yaml"), yaml);
    const net = fakeNet();
    const report = await doctor(net);
    expect(byId(report, "runner").status).toBe("pass");
    expect(net.calls).toContain("127.0.0.1:8787/healthz");
    expect(net.calls).not.toContain("127.0.0.1:8787/run/healthz");
  });

  it("warns when the OpenClaw gateway is unreachable, with a docs link", async () => {
    const report = await doctor(fakeNet({ "127.0.0.1:18789/paperclip": down }));
    const gateway = byId(report, "gateway");
    expect(gateway.status).toBe("warn");
    expect(gateway.message).toMatch(/18789/);
    expect(gateway.fix).toMatch(/docs\.openclaw\.ai/);
    expect(report.ok).toBe(true);
  });

  it("follows EBBGATE_GATEWAY_URL for the gateway check", async () => {
    const net = fakeNet({
      "gw:19999/paperclip": () => new Response(null, { status: 405 }),
    });
    const report = await doctor(net, { EBBGATE_GATEWAY_URL: "http://gw:19999/paperclip" });
    expect(byId(report, "gateway").status).toBe("pass");
    expect(net.calls).toContain("gw:19999/paperclip");
  });

  it("fails when Paperclip rejects the API key (401), not just when /api/health is up", async () => {
    const net = fakeNet({
      "127.0.0.1:3100/api/health": () => Response.json({ ok: true }),
      "127.0.0.1:3100/api/companies": () =>
        Response.json({ error: "unauthorized" }, { status: 401 }),
    });
    const report = await doctor(net);
    const paperclip = byId(report, "paperclip");
    expect(paperclip.status).toBe("fail");
    expect(paperclip.message).toMatch(/401|rejected|invalid/i);
    expect(paperclip.fix).toMatch(/PAPERCLIP_API_KEY/);
    expect(paperclip.message).not.toContain(PAPERCLIP_KEY);
    expect(paperclip.fix).not.toContain(PAPERCLIP_KEY);
    // Must hit an authenticated route; /api/health alone is not enough.
    expect(net.calls).toContain("127.0.0.1:3100/api/companies");
    expect(report.ok).toBe(false);
  });

  it("warns about a plain-http cloud runner on a public host", async () => {
    const yaml = join(dir, "ebbgate.yaml");
    const text = readFileSync(yaml, "utf8").replace(
      /\n# No cloud runner[\s\S]*?# {3}runner: \S+\n/,
      "\ncloud:\n  runner: http://cloud.example.com/run\n",
    );
    writeFileSync(yaml, text);
    const c = byId(await doctor(), "cloud");
    expect(c.status).toBe("warn");
    expect(c.message).toMatch(/plain http/);
  });

  it("reports config errors by field without quoting values", async () => {
    writeFileSync(
      join(dir, "ebbgate.yaml"),
      "server: { port: 8790, publicUrl: http://127.0.0.1:8790 }\nnodes: {}\n",
    );
    const c = byId(await doctor(), "config");
    expect(c.status).toBe("fail");
    expect(c.message).toMatch(/nodes: configure at least one node/);
  });

  it("checks that the SQLite path is writable and really a database", async () => {
    writeFileSync(join(dir, "data", "ebbgate.db"), "not a database at all");
    const bad = byId(await doctor(), "sqlite");
    expect(bad.status).toBe("fail");
    expect(bad.message).toMatch(/not a SQLite database/);

    const missing = join(dir, "no-such-queue-dir");
    const missingReport = await doctor(undefined, { EBBGATE_DB: join(missing, "q.db") });
    expect(byId(missingReport, "sqlite").status).toBe("fail");
    expect(byId(missingReport, "sqlite").message).toMatch(/does not exist yet/);
    expect(existsSync(missing)).toBe(false);

    const ro = join(dir, "ro");
    mkdirSync(ro, { mode: 0o500 });
    const report = await doctor(undefined, { EBBGATE_DB: join(ro, "q.db") });
    // root can write anywhere; only assert when permissions apply
    if (process.getuid?.() !== 0) expect(byId(report, "sqlite").status).toBe("fail");
  });

  it("fails on an old Node version", () => {
    expect(checkNode("20.11.1").status).toBe("fail");
    expect(checkNode("v22.0.0").status).toBe("pass");
  });

  it("prints one PASS/WARN/FAIL line per check, and JSON with --json", async () => {
    const report = await doctor(fakeNet({ "127.0.0.1:11434/api/tags": down }));
    const text = formatDoctorReport(report);
    const statusLines = text.split("\n").filter((l) => /^(PASS|WARN|FAIL) /.test(l));
    expect(statusLines).toHaveLength(report.checks.length);
    expect(text).toMatch(/All required checks passed, 1 warning/);
    expect(text).toContain("docs/troubleshooting.md");

    const out: string[] = [];
    const code = await runDoctorCommand(["--json"], {
      cwd: dir,
      env: {},
      fetch: fakeNet({}, () => secret).fetchFn,
      now: () => NOW,
      nodeVersion: "22.12.0",
      installProbe: stubInstall(),
      write: (s) => out.push(s),
    });
    expect(code).toBe(0);
    const parsed = JSON.parse(out[0] ?? "") as DoctorReport;
    expect(parsed.ok).toBe(true);
    expect(parsed.fixes).toBeUndefined();
    expect(parsed.checks).toHaveLength(15);
    expect(parsed.checks.map((c) => c.id)).toEqual([
      "node",
      "config",
      "secrets",
      "dispatcher",
      "dispatcher-auth",
      "heartbeat",
      "runner",
      "gateway",
      "ollama",
      "lmstudio",
      "litellm",
      "smoke-ollama",
      "cloud",
      "sqlite",
      "paperclip",
    ]);
  });

  it("without --fix stays read-only: does not chmod or create dirs", async () => {
    chmodSync(join(dir, ".env"), 0o644);
    const missingParent = join(dir, "queue-parent");
    const dbPath = join(missingParent, "q.db");
    expect(existsSync(missingParent)).toBe(false);

    const beforeMode = statSync(join(dir, ".env")).mode & 0o777;
    const report = await runDoctor({
      cwd: dir,
      env: { EBBGATE_DB: dbPath },
      fetch: fakeNet({}, () => secret).fetchFn,
      now: () => NOW,
      nodeVersion: "22.12.0",
      installProbe: stubInstall(),
    });

    expect(byId(report, "secrets").status).toBe("fail");
    expect(byId(report, "sqlite").status).toBe("fail");
    expect(report.fixes).toBeUndefined();
    expect(statSync(join(dir, ".env")).mode & 0o777).toBe(beforeMode);
    expect(existsSync(missingParent)).toBe(false);
  });

  it("doctor --fix repairs loose .env perms and missing SQLite parents", async () => {
    // Skip chmod assertions on Windows where mode bits are not enforced the same way.
    if (process.platform === "win32") return;

    chmodSync(join(dir, ".env"), 0o644);
    const missingParent = join(dir, "queue-parent");
    const dbPath = join(missingParent, "q.db");
    rmSync(missingParent, { recursive: true, force: true });

    const out: string[] = [];
    const code = await runDoctorCommand(["--fix", "--json"], {
      cwd: dir,
      env: { EBBGATE_DB: dbPath },
      fetch: fakeNet({}, () => secret).fetchFn,
      now: () => NOW,
      nodeVersion: "22.12.0",
      installProbe: stubInstall(),
      write: (s) => out.push(s),
    });

    expect(code).toBe(0);
    const parsed = JSON.parse(out[0] ?? "") as DoctorReport;
    expect(parsed.ok).toBe(true);
    expect(byId(parsed, "secrets").status).toBe("pass");
    expect(byId(parsed, "sqlite").status).toBe("pass");
    expect(statSync(join(dir, ".env")).mode & 0o777).toBe(0o600);
    expect(existsSync(missingParent)).toBe(true);

    const byFix = (id: string): FixResult => {
      const f = parsed.fixes?.find((x) => x.id === id);
      if (!f) throw new Error(`no fix ${id}`);
      return f;
    };
    expect(byFix("secrets").status).toBe("fixed");
    expect(byFix("secrets").message).toMatch(/644 → 600|tightened/);
    expect(byFix("sqlite").status).toBe("fixed");
    expect(byFix("sqlite").message).toContain(missingParent);
  });

  it("re-running doctor --fix is a clean no-op", async () => {
    if (process.platform === "win32") return;

    chmodSync(join(dir, ".env"), 0o644);
    const first = await runDoctor({
      cwd: dir,
      env: {},
      fetch: fakeNet({}, () => secret).fetchFn,
      now: () => NOW,
      nodeVersion: "22.12.0",
      installProbe: stubInstall(),
      fix: true,
    });
    expect(first.fixes?.some((f) => f.id === "secrets" && f.status === "fixed")).toBe(true);
    expect(byId(first, "secrets").status).toBe("pass");

    const second = await runDoctor({
      cwd: dir,
      env: {},
      fetch: fakeNet({}, () => secret).fetchFn,
      now: () => NOW,
      nodeVersion: "22.12.0",
      installProbe: stubInstall(),
      fix: true,
    });
    expect(second.ok).toBe(true);
    expect(second.fixes).toEqual([]);
    expect(formatDoctorReport(second)).toContain("No automatic fixes needed.");
  });

  it("leaves unfixable issues untouched and reports them as skipped", async () => {
    if (process.platform === "win32") {
      // Still assert skip entries for network fails without relying on chmod.
    } else {
      chmodSync(join(dir, ".env"), 0o644);
    }

    const report = await runDoctor({
      cwd: dir,
      env: {},
      fetch: fakeNet({ "127.0.0.1:8790/healthz": down }).fetchFn,
      now: () => NOW,
      nodeVersion: "22.12.0",
      installProbe: stubInstall(),
      fix: true,
    });

    expect(report.ok).toBe(false);
    expect(byId(report, "dispatcher").status).toBe("fail");
    const skipped = report.fixes?.find((f) => f.id === "dispatcher");
    expect(skipped?.status).toBe("skipped");
    expect(skipped?.message).toMatch(/not auto-fixable/);
    expect(skipped?.message).toMatch(/ebbgate serve/);

    if (process.platform !== "win32") {
      expect(report.fixes?.find((f) => f.id === "secrets")?.status).toBe("fixed");
      expect(byId(report, "secrets").status).toBe("pass");
    }
  });
});
