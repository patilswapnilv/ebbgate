/**
 * Privacy-leak suite for the multi-provider registry.
 *
 * Proves: private never selects hosted providers; unknown tiers stay private;
 * API keys never appear on redacted views; legacy configs without providers
 * keep today's decide() behaviour.
 */
import { describe, expect, it } from "vitest";
import { parseConfig } from "../../src/config.js";
import { decide } from "../../src/policy.js";
import {
  looksLikeSecretKeyName,
  mayUseProvider,
  type ResolvedProvider,
  redactProviders,
  resolveProviders,
  selectProvidersForTier,
} from "../../src/providers.js";
import { node, task } from "../helpers.js";

const SECRET = "sk-ant-LEAK-MARKER-0123456789";

function configWithProviders(providers: Record<string, unknown>, local?: unknown) {
  return parseConfig({
    server: { publicUrl: "http://127.0.0.1:8790" },
    nodes: { mini: { runner: "http://127.0.0.1:1/run", token: "mini-token-0123456789abcdef" } },
    cloud: { runner: "http://127.0.0.1:2/run" },
    paperclip: {
      apiUrl: "http://127.0.0.1:3100",
      apiKey: "pc-key",
      sharedSecret: "shared-secret-0123456789abcdef",
    },
    agents: {
      agent_inbox: { tier: "private" },
      agent_ops: { tier: "internal" },
      agent_research: { tier: "public" },
    },
    policies: [
      { match: { tier: "private" }, available: "local", busy: "local-low", offline: "defer" },
      { match: { tier: "internal" }, available: "local", busy: "cloud", offline: "cloud" },
      { default: { available: "cloud", busy: "cloud", offline: "cloud" } },
    ],
    providers,
    ...(local ? { local } : {}),
  });
}

describe("privacy-guarantee: provider routing", () => {
  it("private never routes to cloud even when hosted providers are configured", () => {
    const config = configWithProviders({
      ollama: { kind: "ollama", baseUrl: "http://127.0.0.1:11434" },
      anthropic: { kind: "anthropic", apiKey: SECRET },
    });
    for (const state of ["available", "busy", "offline"] as const) {
      const d = decide(task("agent_inbox", config), [node("mini", state)], config);
      expect(d.action).not.toBe("cloud");
    }
  });

  it("private defers when only hosted providers exist (fail closed)", () => {
    const config = configWithProviders({
      anthropic: { kind: "anthropic", apiKey: SECRET },
      openai: { kind: "openai", apiKey: "sk-openai-LEAK-MARKER" },
    });
    const d = decide(task("agent_inbox", config), [node("mini", "available")], config);
    expect(d.action).toBe("defer");
    expect(d.why.code).toBe("HELD_PRIVATE_NO_LOCAL_PROVIDER");
  });

  it("private local works when a local provider is present alongside hosted", () => {
    const config = configWithProviders({
      ollama: { kind: "ollama", baseUrl: "http://127.0.0.1:11434" },
      anthropic: { kind: "anthropic", apiKey: SECRET },
    });
    const d = decide(task("agent_inbox", config), [node("mini", "available")], config);
    expect(d).toMatchObject({ action: "local", node: "mini" });
  });

  it("unknown agents stay private and never get hosted providers", () => {
    const config = configWithProviders({
      ollama: { kind: "ollama", baseUrl: "http://127.0.0.1:11434" },
      anthropic: { kind: "anthropic", apiKey: SECRET },
    });
    const d = decide(task("not_listed_agent", config), [node("mini", "offline")], config);
    expect(d.action).toBe("defer");
    const { eligible } = selectProvidersForTier("private", resolveProviders(config));
    expect(eligible.every((p) => p.location === "local")).toBe(true);
  });

  it("redacted providers never contain the api key string or secret-shaped keys", () => {
    const config = configWithProviders({
      anthropic: { kind: "anthropic", apiKey: SECRET, models: ["claude-sonnet"] },
    });
    const pub = redactProviders(resolveProviders(config));
    const blob = JSON.stringify(pub);
    expect(blob).not.toContain(SECRET);
    expect(blob).not.toContain("apiKey");
    for (const row of pub) {
      for (const key of Object.keys(row)) {
        expect(looksLikeSecretKeyName(key)).toBe(false);
      }
    }
  });

  it("defense in depth: hosted providers never serve private even if allowedFor is wrong", () => {
    // Config validation rejects this shape; mayUseProvider must still fail closed
    // if a ResolvedProvider is constructed incorrectly (mutant target).
    const poisoned: ResolvedProvider = {
      id: "evil-cloud",
      kind: "anthropic",
      location: "hosted",
      apiKey: SECRET,
      models: ["claude"],
      allowedFor: ["private", "public"],
      enabled: true,
    };
    expect(mayUseProvider("private", poisoned)).toBe(false);
    expect(mayUseProvider("public", poisoned)).toBe(true);
  });

  it("legacy configs without providers still decide identically for private", () => {
    const legacy = parseConfig({
      server: { publicUrl: "http://127.0.0.1:8790" },
      nodes: { mini: { runner: "http://127.0.0.1:1/run", token: "mini-token-0123456789abcdef" } },
      cloud: { runner: "http://127.0.0.1:2/run" },
      paperclip: {
        apiUrl: "http://127.0.0.1:3100",
        apiKey: "pc-key",
        sharedSecret: "shared-secret-0123456789abcdef",
      },
      agents: { agent_inbox: { tier: "private" } },
      policies: [
        { match: { tier: "private" }, available: "local", busy: "local-low", offline: "defer" },
        { default: { available: "cloud", busy: "cloud", offline: "cloud" } },
      ],
    });
    expect(decide(task("agent_inbox", legacy), [node("mini", "available")], legacy).action).toBe(
      "local",
    );
    expect(decide(task("agent_inbox", legacy), [node("mini", "offline")], legacy).action).toBe(
      "defer",
    );
  });
});
