import { describe, expect, it } from "vitest";
import { parseConfig } from "../src/config.js";
import {
  assertRouteProvidersAllowed,
  defaultProviderLocation,
  mayUseProvider,
  modelsListUrl,
  publicBaseUrl,
  redactProviders,
  resolveProviderModel,
  resolveProviders,
  selectProvidersForTier,
  validateProviderPrivacy,
} from "../src/providers.js";

function baseRaw(extra: Record<string, unknown> = {}) {
  return {
    server: { publicUrl: "http://127.0.0.1:8790" },
    nodes: { mini: { runner: "http://127.0.0.1:1/run", token: "mini-token-0123456789abcdef" } },
    cloud: { runner: "http://127.0.0.1:2/run" },
    paperclip: {
      apiUrl: "http://127.0.0.1:3100",
      apiKey: "k",
      sharedSecret: "shared-secret-0123456789abcdef",
    },
    agents: { agent_inbox: { tier: "private" }, agent_ops: { tier: "internal" } },
    policies: [
      { match: { tier: "private" }, available: "local", busy: "local-low", offline: "defer" },
      { default: { available: "cloud", busy: "cloud", offline: "cloud" } },
    ],
    ...extra,
  };
}

describe("provider registry", () => {
  it("synthesizes ollama from legacy local.ollamaUrl", () => {
    const config = parseConfig(
      baseRaw({ local: { ollamaUrl: "http://127.0.0.1:11434", model: "llama3.2" } }),
    );
    const providers = resolveProviders(config);
    expect(providers).toEqual([
      expect.objectContaining({
        id: "ollama",
        kind: "ollama",
        location: "local",
        baseUrl: "http://127.0.0.1:11434",
        models: ["llama3.2"],
      }),
    ]);
  });

  it("keeps explicit providers and does not duplicate ollama", () => {
    const config = parseConfig(
      baseRaw({
        local: { ollamaUrl: "http://127.0.0.1:11434", model: "llama3.2" },
        providers: {
          ollama: {
            kind: "ollama",
            baseUrl: "http://127.0.0.1:11434",
            models: ["qwen2.5:7b"],
          },
          anthropic: { kind: "anthropic", apiKey: "sk-ant-test-key-012345" },
          lmstudio: {
            kind: "openai-compat",
            baseUrl: "http://127.0.0.1:1234/v1",
            location: "local",
          },
          groq: {
            kind: "openai-compat",
            baseUrl: "https://api.groq.com/openai/v1",
            apiKey: "gsk-test-key-01234567",
          },
        },
      }),
    );
    const providers = resolveProviders(config);
    expect(providers.map((p) => p.id).sort()).toEqual(["anthropic", "groq", "lmstudio", "ollama"]);
    expect(providers.find((p) => p.id === "ollama")?.models).toEqual(["qwen2.5:7b"]);
    expect(providers.find((p) => p.id === "groq")?.location).toBe("hosted");
    expect(providers.find((p) => p.id === "lmstudio")?.location).toBe("local");
  });

  it("redacts api keys from public views", () => {
    const providers = resolveProviders(
      parseConfig(
        baseRaw({
          providers: {
            openai: { kind: "openai", apiKey: "sk-secret-must-not-leak" },
          },
        }),
      ),
    );
    const pub = redactProviders(providers);
    expect(JSON.stringify(pub)).not.toContain("sk-secret");
    expect(pub[0]).toMatchObject({ id: "openai", hasApiKey: true });
    expect(pub[0]).not.toHaveProperty("apiKey");
  });

  it("rejects hosted providers that allow private", () => {
    expect(
      validateProviderPrivacy({
        anthropic: {
          kind: "anthropic",
          apiKey: "sk-ant",
          allowedFor: ["private", "public"],
          models: [],
          enabled: true,
        },
      }),
    ).toEqual([
      expect.objectContaining({
        path: "providers.anthropic.allowedFor",
      }),
    ]);
  });
});

describe("provider tier eligibility", () => {
  const providers = resolveProviders(
    parseConfig(
      baseRaw({
        providers: {
          ollama: { kind: "ollama", baseUrl: "http://127.0.0.1:11434" },
          anthropic: { kind: "anthropic", apiKey: "sk-ant-test-key-012345" },
        },
      }),
    ),
  );

  it("private may only use local providers", () => {
    const { local, hosted, eligible } = selectProvidersForTier("private", providers);
    expect(local.map((p) => p.id)).toEqual(["ollama"]);
    expect(hosted).toEqual([]);
    expect(eligible.map((p) => p.id)).toEqual(["ollama"]);
    const anthropic = providers.find((p) => p.id === "anthropic");
    expect(anthropic).toBeDefined();
    if (anthropic) expect(mayUseProvider("private", anthropic)).toBe(false);
  });

  it("internal is local-first then permitted hosted", () => {
    const { eligible } = selectProvidersForTier("internal", providers);
    expect(eligible.map((p) => p.id)).toEqual(["ollama", "anthropic"]);
  });

  it("fail-closes private cloud and private local without local providers", () => {
    const hostedOnly = providers.filter((p) => p.location === "hosted");
    expect(assertRouteProvidersAllowed("private", "cloud", hostedOnly)).toEqual({
      ok: false,
      code: "HELD_PRIVATE_HOSTED_BLOCKED",
    });
    expect(assertRouteProvidersAllowed("private", "local", hostedOnly)).toEqual({
      ok: false,
      code: "HELD_PRIVATE_NO_LOCAL_PROVIDER",
    });
    expect(assertRouteProvidersAllowed("private", "local", providers).ok).toBe(true);
  });

  it("leaves legacy configs (no providers) unchanged", () => {
    expect(assertRouteProvidersAllowed("private", "local", []).ok).toBe(true);
    expect(assertRouteProvidersAllowed("private", "cloud", []).ok).toBe(true);
  });

  it("treats bracketed IPv6 loopback as local", () => {
    expect(defaultProviderLocation("openai-compat", "http://[::1]:1234/v1")).toBe("local");
  });

  it("does not treat public hostnames that start with 127. as local", () => {
    expect(defaultProviderLocation("openai-compat", "https://127.models.example.com/v1")).toBe(
      "hosted",
    );
    expect(defaultProviderLocation("openai-compat", "http://127.0.0.1:1234/v1")).toBe("local");
    expect(defaultProviderLocation("openai-compat", "http://127.1.2.3:9/v1")).toBe("local");
  });

  it("strips credentials from public base URLs", () => {
    expect(publicBaseUrl("https://user:sekrit@api.example/v1?api_key=QUERY&x=1")).toBe(
      "https://api.example/v1?x=1",
    );
    expect(publicBaseUrl("https://api.example/v1?api-key=HYPHEN&ok=1")).toBe(
      "https://api.example/v1?ok=1",
    );
    expect(publicBaseUrl("https://api.example/v1#access_token=SECRET")).toBe(
      "https://api.example/v1",
    );
    const pub = redactProviders([
      {
        id: "p",
        kind: "openai-compat",
        location: "hosted",
        baseUrl: "https://tok:pass@host.example/v1?token=abc",
        apiKey: "sk-x",
        models: [],
        allowedFor: ["public"],
        enabled: true,
      },
    ]);
    expect(JSON.stringify(pub)).not.toContain("pass");
    expect(JSON.stringify(pub)).not.toContain("token=abc");
    expect(pub[0]?.baseUrl).toBe("https://host.example/v1");
  });

  it("appends /models to the pathname without corrupting query auth", () => {
    expect(modelsListUrl("http://127.0.0.1:1234/v1")).toBe("http://127.0.0.1:1234/v1/models");
    expect(modelsListUrl("https://api.example/v1?api_key=SECRET")).toBe(
      "https://api.example/v1/models?api_key=SECRET",
    );
    expect(modelsListUrl("https://api.example/v1/models")).toBe("https://api.example/v1/models");
  });

  it("synthesizes a non-colliding id when providers.ollama is openai-compat", () => {
    const providers = resolveProviders(
      parseConfig(
        baseRaw({
          local: { ollamaUrl: "http://127.0.0.1:11434", model: "llama3.2" },
          providers: {
            ollama: {
              kind: "openai-compat",
              baseUrl: "http://127.0.0.1:1234/v1",
              location: "local",
            },
          },
        }),
      ),
    );
    const ids = providers.map((p) => p.id).sort();
    expect(ids).toEqual(["ollama", "ollama-local"]);
    expect(providers.find((p) => p.kind === "ollama")?.id).toBe("ollama-local");
  });
});

describe("resolveProviderModel route lookup", () => {
  const providers = resolveProviders(
    parseConfig(
      baseRaw({
        providers: {
          ollama: {
            kind: "ollama",
            baseUrl: "http://127.0.0.1:11434",
            models: ["constructor", "toString", "llama3.2"],
          },
        },
      }),
    ),
  );

  it("does not treat inherited Object properties as configured routes", () => {
    const res = resolveProviderModel("constructor", providers, {});
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.provider.id).toBe("ollama");
      expect(res.model).toBe("constructor");
    }
    const res2 = resolveProviderModel("toString", providers, {});
    expect(res2.ok).toBe(true);
    if (res2.ok) expect(res2.model).toBe("toString");
  });

  it("still honours explicit own-property route aliases", () => {
    const res = resolveProviderModel("alias", providers, {
      alias: { provider: "ollama", model: "llama3.2" },
    });
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.model).toBe("llama3.2");
  });
});
