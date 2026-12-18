import { type ResolvedProvider, resolveProviders } from "@ebbgate/core";
import { describe, expect, it } from "vitest";
import { chatCompletionsUrl } from "../../src/proxy/forward.js";

function provider(overrides: Partial<ResolvedProvider>): ResolvedProvider {
  return {
    id: "p",
    kind: "openai",
    location: "hosted",
    models: [],
    allowedFor: ["internal", "public"],
    enabled: true,
    ...overrides,
  };
}

describe("proxy: chatCompletionsUrl", () => {
  it("appends /v1 for an Ollama server root", () => {
    expect(
      chatCompletionsUrl(
        provider({ kind: "ollama", location: "local", baseUrl: "http://127.0.0.1:11434" }),
      ),
    ).toBe("http://127.0.0.1:11434/v1/chat/completions");
  });

  it("handles an Ollama base URL with a trailing slash", () => {
    expect(
      chatCompletionsUrl(
        provider({ kind: "ollama", location: "local", baseUrl: "http://127.0.0.1:11434/" }),
      ),
    ).toBe("http://127.0.0.1:11434/v1/chat/completions");
  });

  it("does not double /v1 when the Ollama base already has it", () => {
    expect(
      chatCompletionsUrl(
        provider({ kind: "ollama", location: "local", baseUrl: "http://127.0.0.1:11434/v1" }),
      ),
    ).toBe("http://127.0.0.1:11434/v1/chat/completions");
  });

  it("leaves vendor prefixes unchanged", () => {
    expect(
      chatCompletionsUrl(
        provider({ kind: "openai", baseUrl: "https://api.openai.com/v1" }),
      ),
    ).toBe("https://api.openai.com/v1/chat/completions");
    expect(
      chatCompletionsUrl(
        provider({ kind: "openrouter", baseUrl: "https://openrouter.ai/api/v1" }),
      ),
    ).toBe("https://openrouter.ai/api/v1/chat/completions");
  });

  it("appends /v1 to the synthesized legacy Ollama provider from local.ollamaUrl", () => {
    const providers = resolveProviders({
      local: { ollamaUrl: "http://127.0.0.1:11434", model: "llama3.2" },
    });
    const ollama = providers.find((p) => p.kind === "ollama");
    expect(ollama).toBeDefined();
    expect(chatCompletionsUrl(ollama as ResolvedProvider)).toBe(
      "http://127.0.0.1:11434/v1/chat/completions",
    );
  });
});
