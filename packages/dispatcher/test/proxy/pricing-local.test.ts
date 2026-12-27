import type { PricingConfig } from "@ebbgate/core";
import { describe, expect, it } from "vitest";
import {
  estimateRequestCostUsd,
  hostedCost,
  localCostMicroUsd,
  MICRO_USD,
} from "../../src/proxy/pricing.js";

function pricing(overrides: Partial<PricingConfig> = {}): PricingConfig {
  return {
    models: {},
    unknownModelUsdPerMTok: null,
    useBundledTable: false,
    local: { mode: "zero", usdPerGpuHour: 0, usdPerKwh: 0, avgWatts: 0 },
    ...overrides,
  };
}

describe("proxy: pricing", () => {
  it("prefers provider-reported cost", () => {
    const p = pricing({ models: { "openai/x": { inputPerMTok: 1, outputPerMTok: 1 } } });
    const cost = hostedCost(p, "openai", "x", {
      promptTokens: 100,
      completionTokens: 100,
      costUsd: 0.5,
    });
    expect(cost.costSource).toBe("provider");
    expect(cost.costMicroUsd).toBe(0.5 * MICRO_USD);
  });

  it("falls back to the pricing table", () => {
    const p = pricing({ models: { "openai/x": { inputPerMTok: 0.15, outputPerMTok: 0.6 } } });
    const cost = hostedCost(p, "openai", "x", { promptTokens: 10, completionTokens: 5 });
    expect(cost.costSource).toBe("table");
    expect(cost.costMicroUsd).toBe(5);
  });

  it("uses unknownModelUsdPerMTok when there is no table entry", () => {
    const p = pricing({ unknownModelUsdPerMTok: 2 });
    const cost = hostedCost(p, "openai", "unknown", {
      promptTokens: 1_000_000,
      completionTokens: 0,
    });
    expect(cost.costSource).toBe("table");
    expect(cost.costMicroUsd).toBe(2 * MICRO_USD);
  });

  it("records unpriced as zero when nothing is configured", () => {
    const cost = hostedCost(pricing(), "openai", "unknown", {
      promptTokens: 1000,
      completionTokens: 1000,
    });
    expect(cost.costSource).toBe("unpriced");
    expect(cost.costMicroUsd).toBe(0);
  });

  it("estimates request cost from the table", () => {
    const p = pricing({ models: { "openai/x": { inputPerMTok: 1_000_000, outputPerMTok: 0 } } });
    expect(estimateRequestCostUsd(p, "openai", "x", 2, 0)).toBe(2);
  });

  it("prices the prompt at the input rate and the completion reserve at the output rate", () => {
    const p = pricing({ models: { "openai/x": { inputPerMTok: 1, outputPerMTok: 100 } } });
    // 1M prompt * $1 + 100k completion * $100 per 1M = $1 + $10.
    expect(estimateRequestCostUsd(p, "openai", "x", 1_000_000, 100_000)).toBe(11);
  });

  it("reserves prompt tokens at the highest input or cache rate", () => {
    const p = pricing({
      models: {
        "openai/x": {
          inputPerMTok: 10,
          outputPerMTok: 0,
          cacheReadPerMTok: 8,
          cacheWritePerMTok: 12.5,
        },
      },
    });
    // 1000 prompt tokens at the $12.50 cache-write rate, not the $10 input rate.
    expect(estimateRequestCostUsd(p, "openai", "x", 1000, 0)).toBe(0.0125);

    const settled = hostedCost(p, "openai", "x", {
      promptTokens: 1000,
      completionTokens: 0,
      cacheWriteTokens: 1000,
    });
    expect(settled.costMicroUsd / MICRO_USD).toBe(0.0125);
    expect(settled.costMicroUsd / MICRO_USD).toBeLessThanOrEqual(
      estimateRequestCostUsd(p, "openai", "x", 1000, 0),
    );

    const cheaperRead = pricing({
      models: {
        "openai/x": {
          inputPerMTok: 10,
          outputPerMTok: 2,
          cacheReadPerMTok: 1,
        },
      },
    });
    // A cache-read rate below the input rate must not lower the reservation.
    expect(estimateRequestCostUsd(cheaperRead, "openai", "x", 1000, 500)).toBe(0.011);
  });

  it("applies unknownModelUsdPerMTok to both parts", () => {
    const p = pricing({ unknownModelUsdPerMTok: 2 });
    expect(estimateRequestCostUsd(p, "openai", "unknown", 1_000_000, 1_000_000)).toBe(4);
  });

  it("returns 0 for an unpriced model", () => {
    expect(estimateRequestCostUsd(pricing(), "openai", "unknown", 1000, 1000)).toBe(0);
  });

  it("computes local cost by mode", () => {
    const zero = pricing({
      local: { mode: "zero", usdPerGpuHour: 5, usdPerKwh: 1, avgWatts: 100 },
    });
    expect(localCostMicroUsd(zero, 3_600_000)).toBe(0);

    const gpu = pricing({
      local: { mode: "gpu-hour", usdPerGpuHour: 2, usdPerKwh: 0, avgWatts: 0 },
    });
    expect(localCostMicroUsd(gpu, 1_800_000)).toBe(1 * MICRO_USD);

    const electricity = pricing({
      local: { mode: "electricity", usdPerGpuHour: 0, usdPerKwh: 0.5, avgWatts: 200 },
    });
    // 1 hour * (200/1000) kW * 0.5 USD/kWh = 0.1 USD.
    expect(localCostMicroUsd(electricity, 3_600_000)).toBe(0.1 * MICRO_USD);
  });
});
