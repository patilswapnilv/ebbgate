import { describe, expect, it } from "vitest";
import {
  acceptsTier,
  fits,
  INTENSITY_RANK,
  intensityAtLeast,
  intensityFromBudget,
  isIntensity,
  isTwoAxisMode,
  raiseIntensity,
} from "../src/capability.js";
import { parseConfig } from "../src/config.js";
import { INTENSITIES } from "../src/types.js";

function baseRaw(overrides: Record<string, unknown> = {}) {
  return {
    server: { publicUrl: "http://cloud:8790" },
    nodes: {
      laptop: {
        runner: "http://laptop:8787",
        token: "t".repeat(16),
        prefer: true,
        capability: {
          maxIntensity: "medium",
          models: ["qwen2.5:7b", "qwen2.5:14b"],
          runtimes: ["ollama"],
        },
      },
    },
    cloud: { runner: "http://cloud:18789" },
    paperclip: { apiUrl: "http://p:3100", apiKey: "k", sharedSecret: "s".repeat(16) },
    agents: { a: { tier: "public", intensity: "light" } },
    policies: [{ default: { available: "local", busy: "defer", offline: "defer" } }],
    routing: { mode: "two-axis" },
    ...overrides,
  };
}

describe("capability helpers", () => {
  it("ranks intensities and raiseIntensity only raises", () => {
    expect(INTENSITY_RANK.light).toBeLessThan(INTENSITY_RANK.medium);
    expect(INTENSITY_RANK.medium).toBeLessThan(INTENSITY_RANK.heavy);
    expect(intensityAtLeast("heavy", "light")).toBe(true);
    expect(intensityAtLeast("light", "heavy")).toBe(false);
    expect(raiseIntensity("light", "heavy")).toBe("heavy");
    expect(raiseIntensity("heavy", "light")).toBe("heavy");
    expect(raiseIntensity("medium")).toBe("medium");
  });

  it("maps model budget to intensity (D11 thresholds)", () => {
    expect(intensityFromBudget(0)).toBe("light");
    expect(intensityFromBudget(11.9)).toBe("light");
    expect(intensityFromBudget(12)).toBe("medium");
    expect(intensityFromBudget(47.9)).toBe("medium");
    expect(intensityFromBudget(48)).toBe("heavy");
    expect(intensityFromBudget(Number.NaN)).toBe("light");
  });

  it("fits(): absent capability is unbounded; intensity and model pin filter", () => {
    expect(fits(undefined, { intensity: "heavy" })).toBe(true);
    expect(fits({ maxIntensity: "medium" }, { intensity: "medium" })).toBe(true);
    expect(fits({ maxIntensity: "medium" }, { intensity: "heavy" })).toBe(false);
    expect(
      fits(
        { maxIntensity: "heavy", models: ["qwen2.5:7b"] },
        { intensity: "light", models: { local: "qwen2.5:72b" } },
      ),
    ).toBe(false);
    expect(
      fits(
        { maxIntensity: "heavy", models: ["qwen2.5:72b"] },
        { intensity: "heavy", models: { local: "qwen2.5:72b" } },
      ),
    ).toBe(true);
    expect(fits({ maxIntensity: "heavy", models: [] }, { intensity: "light", models: {} })).toBe(
      true,
    );
  });

  it("acceptsTier / isTwoAxisMode / isIntensity defaults", () => {
    expect(acceptsTier(undefined, "private")).toBe(true);
    expect(acceptsTier(["private"], "private")).toBe(true);
    expect(acceptsTier(["public"], "private")).toBe(false);
    expect(isTwoAxisMode(undefined)).toBe(false);
    expect(isTwoAxisMode({ mode: "presence-only" })).toBe(false);
    expect(isTwoAxisMode({ mode: "two-axis" })).toBe(true);
    for (const i of INTENSITIES) expect(isIntensity(i)).toBe(true);
    expect(isIntensity("Light")).toBe(false);
  });
});

describe("capability schema", () => {
  it("parses a two-axis node capability and rejects bad shapes", () => {
    const cfg = parseConfig(baseRaw());
    expect(cfg.nodes.laptop?.capability).toMatchObject({
      maxIntensity: "medium",
      models: ["qwen2.5:7b", "qwen2.5:14b"],
      runtimes: ["ollama"],
    });
    expect(cfg.routing?.mode).toBe("two-axis");
    expect(() =>
      parseConfig(
        baseRaw({
          nodes: {
            laptop: {
              runner: "http://laptop:8787",
              token: "t".repeat(16),
              capability: { models: ["x"] },
            },
          },
        }),
      ),
    ).toThrow(/maxIntensity/);
    expect(() =>
      parseConfig(
        baseRaw({
          nodes: {
            laptop: {
              runner: "http://laptop:8787",
              token: "t".repeat(16),
              capability: { maxIntensity: "medium", extra: true },
            },
          },
        }),
      ),
    ).toThrow();
  });

  it("defaults runtimes/models to empty arrays and accepts optional cloud.models", () => {
    const cfg = parseConfig(
      baseRaw({
        nodes: {
          laptop: {
            runner: "http://laptop:8787",
            token: "t".repeat(16),
            capability: { maxIntensity: "light" },
          },
        },
        cloud: {
          runner: "http://cloud:18789",
          models: { light: "gpt-4o-mini", heavy: "claude-sonnet" },
        },
      }),
    );
    expect(cfg.nodes.laptop?.capability).toMatchObject({
      maxIntensity: "light",
      runtimes: [],
      models: [],
    });
    expect(cfg.cloud?.models).toEqual({ light: "gpt-4o-mini", heavy: "claude-sonnet" });
  });
});
