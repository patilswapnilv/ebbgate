import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  buildHttpAdapterConfig,
  CONNECT_EXIT,
  CONNECT_USAGE,
  formatManualSteps,
  parseConnectPaperclipArgs,
  runConnectPaperclip,
} from "../src/connect-paperclip.js";
import { runInit } from "../src/init.js";

const PAPERCLIP_KEY = "pc-board-key-0123456789abcdef";
const COMPANY_ID = "11111111-1111-4111-8111-111111111111";
const AGENT_ID = "22222222-2222-4222-8222-222222222222";
const ISSUE_ID = "33333333-3333-4333-8333-333333333333";

const fixture = (name: string) =>
  JSON.parse(
    readFileSync(
      fileURLToPath(new URL(`../../../fixtures/paperclip/${name}`, import.meta.url)),
      "utf8",
    ),
  ) as Record<string, unknown>;

describe("fixtures/paperclip connect shapes", () => {
  it("records the documented test-environment request and pass response", () => {
    const req = fixture("test-environment-request.json");
    const res = fixture("test-environment-response-pass.json");
    expect(req.adapterConfig).toMatchObject({
      url: "http://127.0.0.1:8790/run",
      method: "POST",
      timeoutMs: 10000,
    });
    expect(res).toMatchObject({
      adapterType: "http",
      status: "pass",
      checks: expect.arrayContaining([
        expect.objectContaining({ code: "http_endpoint_probe_ok", level: "info" }),
      ]),
    });
  });

  it("records hire and sample-issue request bodies from the docs", () => {
    const hire = fixture("agent-hire-http-request.json");
    const issue = fixture("create-issue-sample-request.json");
    expect(hire).toMatchObject({
      name: "Ebbgate Worker",
      role: "engineer",
      adapterType: "http",
    });
    expect(issue).toMatchObject({
      status: "todo",
      assigneeAgentId: expect.any(String),
    });
  });
});

describe("parseConnectPaperclipArgs", () => {
  it("requires the paperclip target", () => {
    expect(() => parseConnectPaperclipArgs([])).toThrow(/paperclip/);
  });

  it("accepts --yes and optional ids", () => {
    const args = parseConnectPaperclipArgs([
      "paperclip",
      "--yes",
      "--company",
      COMPANY_ID,
      "--agent",
      AGENT_ID,
      "--name",
      "Ebbgate Worker",
    ]);
    expect(args).toMatchObject({
      yes: true,
      companyId: COMPANY_ID,
      agentId: AGENT_ID,
      agentName: "Ebbgate Worker",
    });
  });
});

describe("buildHttpAdapterConfig", () => {
  it("points at publicUrl/run with the shared secret header", () => {
    expect(buildHttpAdapterConfig("http://127.0.0.1:8790/", "sekret")).toEqual({
      url: "http://127.0.0.1:8790/run",
      method: "POST",
      headers: { Authorization: "Bearer sekret" },
      timeoutMs: 10000,
    });
  });
});

describe("ebbgate connect paperclip", () => {
  let dir: string;
  let secret = "";
  const lines: string[] = [];

  beforeEach(async () => {
    lines.length = 0;
    dir = mkdtempSync(join(tmpdir(), "ebbgate-connect-"));
    const r = await runInit({
      cwd: dir,
      yes: true,
      env: { PAPERCLIP_API_KEY: PAPERCLIP_KEY },
      fetch: (async () => {
        throw new Error("offline");
      }) as typeof fetch,
      answers: {
        nodes: [{ id: "mini", prefer: true }],
        publicUrl: "http://127.0.0.1:8790",
        paperclipApiUrl: "http://127.0.0.1:3100",
      },
    });
    secret = r.sharedSecret;
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  type Route = (url: URL, init?: RequestInit) => Response | Promise<Response>;

  function fakePaperclip(overrides: Record<string, Route> = {}) {
    const calls: Array<{ method: string; path: string; body?: unknown }> = [];
    const routes: Record<string, Route> = {
      "GET /api/companies": () =>
        Response.json([{ id: COMPANY_ID, name: "Demo Co", status: "active" }]),
      "POST /api/companies/.../adapters/http/test-environment": () =>
        Response.json({
          adapterType: "http",
          status: "pass",
          checks: [
            {
              code: "http_endpoint_probe_ok",
              level: "info",
              message: "Endpoint responded to a HEAD probe.",
            },
          ],
          testedAt: "2026-12-07T12:00:00.000Z",
        }),
      "POST /api/companies/.../agent-hires": () =>
        Response.json(
          {
            agent: {
              id: AGENT_ID,
              name: "Ebbgate Worker",
              adapterType: "http",
              companyId: COMPANY_ID,
            },
            approval: null,
          },
          { status: 201 },
        ),
      "PATCH /api/agents/...": () =>
        Response.json({
          id: AGENT_ID,
          name: "Ebbgate Worker",
          adapterType: "http",
          companyId: COMPANY_ID,
        }),
      "POST /api/companies/.../issues": () =>
        Response.json(
          {
            id: ISSUE_ID,
            identifier: "DEM-1",
            title: "Ebbgate connect smoke test",
            status: "todo",
            assigneeAgentId: AGENT_ID,
          },
          { status: 201 },
        ),
      "GET /decisions": () =>
        Response.json({
          decisions: [
            {
              taskId: ISSUE_ID,
              issueId: ISSUE_ID,
              agentId: AGENT_ID,
              kind: "route",
              decision: { action: "defer", reason: "no local node" },
              text: "no local node",
              code: "DEFER_NO_LOCAL",
            },
          ],
        }),
      ...overrides,
    };

    const route = (key: string, url: URL, init?: RequestInit): Promise<Response> | Response => {
      const handler = routes[key];
      if (!handler) throw new TypeError(`missing route ${key}`);
      return handler(url, init);
    };

    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      const method = (init?.method ?? "GET").toUpperCase();
      let body: unknown;
      if (init?.body && typeof init.body === "string") body = JSON.parse(init.body);
      calls.push({ method, path: url.pathname, body });

      const keyExact = `${method} ${url.host}${url.pathname}`;
      if (routes[keyExact]) return route(keyExact, url, init);

      if (method === "POST" && /\/adapters\/http\/test-environment$/.test(url.pathname)) {
        return route("POST /api/companies/.../adapters/http/test-environment", url, init);
      }
      if (method === "POST" && /\/agent-hires$/.test(url.pathname)) {
        return route("POST /api/companies/.../agent-hires", url, init);
      }
      if (method === "POST" && /\/issues$/.test(url.pathname)) {
        return route("POST /api/companies/.../issues", url, init);
      }
      if (method === "PATCH" && /\/api\/agents\//.test(url.pathname)) {
        return route("PATCH /api/agents/...", url, init);
      }
      if (method === "GET" && url.pathname === "/api/companies") {
        return route("GET /api/companies", url, init);
      }
      if (method === "GET" && url.pathname === "/decisions") {
        return route("GET /decisions", url, init);
      }
      throw new TypeError(`unexpected fetch ${method} ${url.href}`);
    }) as typeof fetch;

    return { fetchFn, calls };
  }

  const run = (argv: string[], net = fakePaperclip(), env: NodeJS.ProcessEnv = {}) =>
    runConnectPaperclip(argv, {
      cwd: dir,
      env: { ...env },
      fetch: net.fetchFn,
      out: (l) => lines.push(l),
      err: (l) => lines.push(l),
      confirm: async () => true,
      interactive: false,
    });

  it("prints usage for unknown flags", async () => {
    expect(await run(["paperclip", "--nope"])).toBe(CONNECT_EXIT.USAGE);
    expect(lines.join("\n")).toContain(CONNECT_USAGE);
  });

  it("refuses without consent when not interactive and no --yes", async () => {
    expect(await run(["paperclip"])).toBe(CONNECT_EXIT.USAGE);
    expect(lines.join("\n")).toMatch(/consent|--yes/i);
  });

  it("with consent: verifies allowlist, hires http agent, creates sample issue, reports dispatch", async () => {
    const net = fakePaperclip();
    expect(await run(["paperclip", "--yes", "--company", COMPANY_ID], net)).toBe(CONNECT_EXIT.OK);

    const testCall = net.calls.find((c) => c.path.endsWith("/adapters/http/test-environment"));
    expect(testCall).toBeDefined();
    expect(testCall?.body).toMatchObject({
      adapterConfig: {
        url: "http://127.0.0.1:8790/run",
        method: "POST",
        timeoutMs: 10000,
        headers: { Authorization: `Bearer ${secret}` },
      },
    });

    const hire = net.calls.find((c) => c.path.endsWith("/agent-hires"));
    expect(hire?.body).toMatchObject({
      name: "Ebbgate Worker",
      role: "engineer",
      adapterType: "http",
    });

    const issue = net.calls.find((c) => c.path.endsWith("/issues"));
    expect(issue?.body).toMatchObject({
      status: "todo",
      assigneeAgentId: AGENT_ID,
    });

    const out = lines.join("\n");
    expect(out).toContain(AGENT_ID);
    expect(out).toContain(ISSUE_ID);
    expect(out).toMatch(/dispatch|defer|routed|decision/i);
    expect(out).not.toContain(secret);
    expect(out).not.toContain(PAPERCLIP_KEY);
  });

  it("patches an existing agent when --agent is set", async () => {
    const net = fakePaperclip();
    expect(
      await run(["paperclip", "--yes", "--company", COMPANY_ID, "--agent", AGENT_ID], net),
    ).toBe(CONNECT_EXIT.OK);
    expect(net.calls.some((c) => c.path.endsWith("/agent-hires"))).toBe(false);
    expect(
      net.calls.some((c) => c.method === "PATCH" && c.path.includes(`/api/agents/${AGENT_ID}`)),
    ).toBe(true);
  });

  it("prints manual steps when the API forbids test-environment", async () => {
    const net = fakePaperclip({
      "POST /api/companies/.../adapters/http/test-environment": () =>
        Response.json({ error: "Forbidden" }, { status: 403 }),
    });
    expect(await run(["paperclip", "--yes", "--company", COMPANY_ID], net)).toBe(
      CONNECT_EXIT.MANUAL,
    );
    const out = lines.join("\n");
    expect(out).toContain("PAPERCLIP_HTTP_ADAPTER_PRIVATE_ENDPOINT_ALLOWLIST");
    expect(out).toContain("agent-hires");
    expect(out).toContain("/run");
    expect(out).not.toContain(secret);
    expect(
      formatManualSteps({ publicUrl: "http://127.0.0.1:8790", companyId: COMPANY_ID }),
    ).toContain("Test Environment");
  });

  it("prints allowlist steps when the probe fails on a private origin", async () => {
    const net = fakePaperclip({
      "POST /api/companies/.../adapters/http/test-environment": () =>
        Response.json({
          adapterType: "http",
          status: "warn",
          checks: [
            {
              code: "http_endpoint_probe_failed",
              level: "warn",
              message: "HTTP adapter endpoint blocked: private network address is not allowlisted",
              hint: "Add the origin to PAPERCLIP_HTTP_ADAPTER_PRIVATE_ENDPOINT_ALLOWLIST",
            },
          ],
          testedAt: "2026-12-07T12:00:00.000Z",
        }),
    });
    expect(await run(["paperclip", "--yes", "--company", COMPANY_ID], net)).toBe(
      CONNECT_EXIT.MANUAL,
    );
    expect(lines.join("\n")).toContain(
      "PAPERCLIP_HTTP_ADAPTER_PRIVATE_ENDPOINT_ALLOWLIST=http://127.0.0.1:8790",
    );
  });
});
