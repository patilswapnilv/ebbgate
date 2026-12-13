/**
 * CI-safe validation for examples/compose (N7 / M4).
 * Does not require a Docker daemon — compose YAML structure, pin policy,
 * seed payload/idempotency with mocked HTTP, and no leaked secrets.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const repo = (p: string) => fileURLToPath(new URL(`../../../${p}`, import.meta.url));
const read = (p: string) => readFileSync(repo(p), "utf8");

const SECRET = "compose-shared-secret-change-me";
const COMPANY_ID = "00000000-0000-4000-8000-0000000000c1";
const SECRET_ID = "00000000-0000-4000-8000-0000000000aa";
const AGENT_ID = "00000000-0000-4000-8000-0000000000a1";

type ComposeFile = {
  services: Record<
    string,
    {
      image?: string;
      ports?: string[];
      environment?: Record<string, string>;
      profiles?: string[];
      network_mode?: string;
      depends_on?: Record<string, unknown> | string[];
    }
  >;
};

describe("examples/compose stack (N7)", () => {
  const compose = parse(read("examples/compose/docker-compose.yml")) as ComposeFile;
  const envExample = read("examples/compose/.env.example");
  const composeText = read("examples/compose/docker-compose.yml");

  it("pins Paperclip by tag and digest, never :latest", () => {
    const image = compose.services.paperclip?.image ?? "";
    expect(image).toMatch(/^ghcr\.io\/paperclipai\/paperclip:2026\.1207\.0@sha256:[a-f0-9]{64}$/);
    expect(composeText).not.toMatch(/paperclip:latest/);
    expect(compose.services.seed?.profiles).toEqual(["seed"]);
    expect(compose.services.seed?.network_mode).toBe("service:paperclip");
  });

  it("wires dispatcher to the paperclip service and requires auth secrets", () => {
    expect(compose.services.dispatcher?.depends_on).toBeTruthy();
    const deps = compose.services.dispatcher?.depends_on;
    expect(
      deps && typeof deps === "object" && !Array.isArray(deps) ? "paperclip" in deps : false,
    ).toBe(true);
    expect(compose.services.paperclip?.environment?.BETTER_AUTH_SECRET).toMatch(
      /^\$\{BETTER_AUTH_SECRET:\?/,
    );
    expect(envExample).toMatch(/^BETTER_AUTH_SECRET=/m);
    expect(envExample).toMatch(/^EG_PAPERCLIP_SECRET=/m);
    expect(envExample).toMatch(/PAPERCLIP_HTTP_ADAPTER_PRIVATE_ENDPOINT_ALLOWLIST=/);
  });

  it(".env.example has only placeholders (no sk-live / hex dump secrets)", () => {
    expect(envExample).not.toMatch(/sk-live-/i);
    expect(envExample).not.toMatch(/sk_pap_[a-zA-Z0-9]{20,}/);
    expect(envExample).not.toMatch(/\b[a-f0-9]{64}\b/);
    expect(envExample).toContain("change-me");
    expect(envExample).toContain("openssl rand -hex 32");
  });

  it("documents seed + accept and links the M4 guide", () => {
    expect(read("examples/compose/README.md")).toContain("seed.mjs");
    expect(read("examples/compose/README.md")).toContain("accept.mjs");
    expect(read("docs/compose-m4.md")).toContain("2026.1207.0");
    expect(read("docs/compose-m4.md")).toContain("examples/compose");
    expect(read("README.md")).toContain("docs/compose-m4.md");
    expect(read("docs/getting-started.md")).toContain("compose-m4");
    expect(read("docs/.vitepress/config.ts")).toContain("/compose-m4");
  });
});

describe("compose seed.mjs (mocked HTTP)", () => {
  it("builds hire/secret payloads with secret_ref and no plaintext leak", async () => {
    const seedUrl = pathToFileURL(repo("examples/compose/seed.mjs")).href;
    const seed = await import(seedUrl);
    const secretBody = seed.buildCreateSecretBody(SECRET);
    expect(secretBody.name).toBe("ebbgate-dispatcher-authorization");
    expect(secretBody.value).toBe(`Bearer ${SECRET}`);
    expect(secretBody.value).not.toContain("PAPERCLIP_API_KEY");

    const hire = seed.buildHireBody({ secretId: SECRET_ID, url: "http://dispatcher:8790/run" });
    expect(hire.adapterType).toBe("http");
    expect(hire.adapterConfig.headers.Authorization).toEqual({
      type: "secret_ref",
      secretId: SECRET_ID,
      version: "latest",
    });
    expect(seed.authorizationIsSecretRef(hire.adapterConfig)).toBe(true);
    expect(seed.adapterConfigLeaksSecret(hire.adapterConfig, SECRET)).toBe(false);
    expect(JSON.stringify(hire)).not.toContain(SECRET);
  });

  it("is idempotent: reuses company/secret/agent on second run", async () => {
    const seedUrl = pathToFileURL(repo("examples/compose/seed.mjs")).href;
    const seed = await import(seedUrl);
    const calls: Array<{ method: string; path: string; body?: unknown }> = [];

    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      const method = (init?.method ?? "GET").toUpperCase();
      const path = url.pathname;
      let body: unknown;
      if (typeof init?.body === "string" && init.body) body = JSON.parse(init.body);
      calls.push({ method, path, body });

      if (method === "GET" && path === "/api/companies") {
        return Response.json([{ id: COMPANY_ID, name: seed.DEMO_COMPANY_NAME }]);
      }
      if (method === "POST" && path.endsWith("/secrets")) {
        return new Response(JSON.stringify({ error: "conflict" }), { status: 409 });
      }
      if (method === "GET" && path.endsWith("/secrets")) {
        return Response.json([{ id: SECRET_ID, name: seed.SECRET_NAME }]);
      }
      if (method === "POST" && /\/api\/secrets\/[^/]+\/rotate$/.test(path)) {
        return Response.json({ id: SECRET_ID });
      }
      if (method === "GET" && path.endsWith("/agents")) {
        return Response.json([
          {
            id: AGENT_ID,
            name: seed.DEMO_AGENT_NAME,
            adapterType: "http",
            adapterConfig: seed.buildHttpAdapterConfig({
              secretId: SECRET_ID,
              url: "http://dispatcher:8790/run",
            }),
          },
        ]);
      }
      if (method === "PATCH" && path.startsWith("/api/agents/")) {
        return Response.json({ id: AGENT_ID });
      }
      if (method === "POST" && path.endsWith("/test-environment")) {
        return Response.json({ status: "pass", checks: [] });
      }
      return new Response(`unexpected ${method} ${path}`, { status: 500 });
    }) as typeof fetch;

    const logs: string[] = [];
    const state = await seed.seedPaperclip({
      fetchFn,
      apiUrl: "http://paperclip.test",
      sharedSecret: SECRET,
      out: (line: string) => logs.push(line),
    });

    expect(state.companyId).toBe(COMPANY_ID);
    expect(state.secretId).toBe(SECRET_ID);
    expect(state.agentId).toBe(AGENT_ID);
    expect(state.authorization).toBe("secret_ref");
    expect(calls.some((c) => c.method === "POST" && c.path === "/api/companies")).toBe(false);
    expect(calls.some((c) => c.method === "POST" && c.path.endsWith("/agent-hires"))).toBe(false);
    expect(calls.some((c) => c.method === "PATCH" && c.path === `/api/agents/${AGENT_ID}`)).toBe(
      true,
    );
    expect(logs.join("\n")).not.toContain(SECRET);
    expect(logs.join("\n")).not.toContain(`Bearer ${SECRET}`);
  });

  it("creates company, secret, and agent on a fresh instance", async () => {
    const seedUrl = pathToFileURL(repo("examples/compose/seed.mjs")).href;
    const seed = await import(seedUrl);
    let companies: Array<{ id: string; name: string }> = [];
    let secrets: Array<{ id: string; name: string }> = [];
    let agents: Array<{ id: string; name: string }> = [];

    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      const method = (init?.method ?? "GET").toUpperCase();
      const path = url.pathname;
      const body = typeof init?.body === "string" && init.body ? JSON.parse(init.body) : undefined;

      if (method === "GET" && path === "/api/companies") return Response.json(companies);
      if (method === "POST" && path === "/api/companies") {
        const row = { id: COMPANY_ID, name: body.name };
        companies = [row];
        return Response.json(row, { status: 201 });
      }
      if (method === "POST" && path.endsWith("/secrets")) {
        expect(body.value).toBe(`Bearer ${SECRET}`);
        expect(JSON.stringify(body)).not.toMatch(/sk_pap_/);
        const row = { id: SECRET_ID, name: body.name };
        secrets = [row];
        return Response.json(row, { status: 201 });
      }
      if (method === "GET" && path.endsWith("/agents")) return Response.json(agents);
      if (method === "POST" && path.endsWith("/agent-hires")) {
        expect(body.adapterConfig.headers.Authorization.type).toBe("secret_ref");
        expect(JSON.stringify(body)).not.toContain(SECRET);
        const row = { id: AGENT_ID, name: body.name };
        agents = [row];
        return Response.json({ agent: row }, { status: 201 });
      }
      if (method === "POST" && path.endsWith("/test-environment")) {
        return Response.json({ status: "pass", checks: [] });
      }
      return new Response(`unexpected ${method} ${path}`, { status: 500 });
    }) as typeof fetch;

    const state = await seed.seedPaperclip({
      fetchFn,
      apiUrl: "http://paperclip.test",
      sharedSecret: SECRET,
      out: () => {},
    });
    expect(state.companyId).toBe(COMPANY_ID);
    expect(state.agentId).toBe(AGENT_ID);
    expect(state.paperclipVersion).toBe("2026.1207.0");
    expect(companies).toHaveLength(1);
    expect(secrets).toHaveLength(1);
    expect(agents).toHaveLength(1);
  });
});

describe("compose accept.mjs (mocked HTTP)", () => {
  it("passes health + company + deferral checks", async () => {
    const acceptUrl = pathToFileURL(repo("examples/compose/accept.mjs")).href;
    const accept = await import(acceptUrl);

    const state = {
      paperclipVersion: "2026.1207.0",
      companyId: COMPANY_ID,
      companyName: "Ebbgate Demo",
      secretId: SECRET_ID,
      agentId: AGENT_ID,
      adapterUrl: "http://dispatcher:8790/run",
    };

    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      const method = (init?.method ?? "GET").toUpperCase();
      if (method === "GET" && url.pathname === "/healthz") {
        return new Response("ok", { status: 200 });
      }
      if (method === "GET" && url.pathname === "/api/companies") {
        return Response.json([{ id: COMPANY_ID, name: "Ebbgate Demo" }]);
      }
      if (method === "POST" && url.pathname === "/run") {
        const auth = (init?.headers as Record<string, string>)?.Authorization;
        expect(auth).toBe(`Bearer ${SECRET}`);
        const body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
        expect(body.agentId).toBe(AGENT_ID);
        expect(body.context?.taskId).toBeTruthy();
        return Response.json({ action: "defer", reason: "offline" }, { status: 202 });
      }
      return new Response(`unexpected ${method} ${url.pathname}`, { status: 500 });
    }) as typeof fetch;

    const lines: string[] = [];
    const result = await accept.runAcceptance({
      fetchFn,
      dispatcherUrl: "http://dispatcher.test",
      apiUrl: "http://paperclip.test",
      sharedSecret: SECRET,
      state,
      out: (line: string) => lines.push(line),
    });
    expect(result.ok).toBe(true);
    expect(result.checks.every((c: { ok: boolean }) => c.ok)).toBe(true);
    expect(lines.join("\n")).not.toContain(SECRET);
    expect(accept.assertDeferred({ status: 202, body: { action: "defer" } })).toBe(true);
    expect(() => accept.assertDeferred({ status: 200, body: { action: "local" } })).toThrow(/202/);
  });

  it("buildWakePayload matches Paperclip-shaped fields Ebbgate reads", async () => {
    const acceptUrl = pathToFileURL(repo("examples/compose/accept.mjs")).href;
    const accept = await import(acceptUrl);
    const wake = accept.buildWakePayload({ agentId: AGENT_ID, issueId: COMPANY_ID });
    expect(wake.agentId).toBe(AGENT_ID);
    expect(wake.runId).toMatch(UUID_RE);
    expect(wake.context.taskId).toBe(COMPANY_ID);
    expect(wake.context.issueId).toBe(COMPANY_ID);
    expect(wake.context.wakeReason).toBe("ebbgate_compose_accept");
  });
});

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
