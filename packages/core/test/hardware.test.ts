import { describe, expect, it } from "vitest";
import {
  buildHardwareProfile,
  classifyHardwareTier,
  estimateLocalModel,
  filterLocalModels,
  HARDWARE_TIERS,
  parseParameterCountB,
  SLOW_MODEL_TOK_PER_SEC,
} from "../src/hardware.js";

describe("hardware tiers", () => {
  it("classifies the five budget bands up to 96–128 GB class", () => {
    expect(classifyHardwareTier(0)).toBe("t1");
    expect(classifyHardwareTier(11.9)).toBe("t1");
    expect(classifyHardwareTier(12)).toBe("t2");
    expect(classifyHardwareTier(23.9)).toBe("t2");
    expect(classifyHardwareTier(24)).toBe("t3");
    expect(classifyHardwareTier(47.9)).toBe("t3");
    expect(classifyHardwareTier(48)).toBe("t4");
    expect(classifyHardwareTier(95.9)).toBe("t4");
    expect(classifyHardwareTier(96)).toBe("t5");
    expect(classifyHardwareTier(128)).toBe("t5");
    expect(HARDWARE_TIERS).toEqual(["t1", "t2", "t3", "t4", "t5"]);
  });

  it("builds Apple unified / NVIDIA / CPU profiles with budgets", () => {
    const apple = buildHardwareProfile({
      platform: "darwin",
      arch: "arm64",
      ramGb: 36,
      memory: "unified",
      accelerator: "metal",
      gpu: "Apple M3 Pro",
      probedAt: "2026-12-13T00:00:00.000Z",
    });
    expect(apple.tier).toBe("t3");
    expect(apple.modelBudgetGb).toBeGreaterThan(20);

    const nvidia = buildHardwareProfile({
      platform: "linux",
      arch: "x64",
      ramGb: 64,
      vramGb: 48,
      memory: "discrete",
      accelerator: "cuda",
      gpu: "RTX 6000",
      probedAt: "2026-12-13T00:00:00.000Z",
    });
    expect(nvidia.modelBudgetGb).toBe(43.2);
    expect(nvidia.tier).toBe("t3");

    const cpu = buildHardwareProfile({
      platform: "linux",
      arch: "x64",
      ramGb: 16,
      accelerator: "cpu",
      memory: "system",
      probedAt: "2026-12-13T00:00:00.000Z",
    });
    expect(cpu.modelBudgetGb).toBe(8);
    expect(cpu.tier).toBe("t1");
  });
});

describe("local model fit / speed", () => {
  const profile = buildHardwareProfile({
    platform: "darwin",
    arch: "arm64",
    ramGb: 36,
    memory: "unified",
    accelerator: "metal",
    probedAt: "2026-12-13T00:00:00.000Z",
  });

  it("parses parameter counts from common tags", () => {
    expect(parseParameterCountB("qwen2.5:7b")).toBe(7);
    expect(parseParameterCountB("llama3.1:70b-instruct")).toBe(70);
    expect(parseParameterCountB("mixtral-8x7b")).toBe(28);
  });

  it("marks huge models as no-fit and slow models as slow", () => {
    const small = estimateLocalModel("qwen2.5:7b", "ollama", profile);
    expect(small.fits).toBe(true);
    expect(small.slow).toBe(false);
    expect(small.predictedTokPerSec).toBeGreaterThanOrEqual(SLOW_MODEL_TOK_PER_SEC);

    const huge = estimateLocalModel("qwen2.5:72b", "ollama", profile);
    expect(huge.fits).toBe(false);
    expect(huge.predictedTokPerSec).toBe(0);
    expect(huge.slow).toBe(true);
  });

  it("hides slow models by default", () => {
    const cpu = buildHardwareProfile({
      platform: "linux",
      arch: "x64",
      ramGb: 32,
      accelerator: "cpu",
      memory: "system",
      cpuCores: 4,
      probedAt: "2026-12-13T00:00:00.000Z",
    });
    const m = estimateLocalModel("llama3.1:70b", "ollama", {
      ...cpu,
      modelBudgetGb: 80,
      tier: "t4",
    });
    expect(m.fits).toBe(true);
    expect(m.slow).toBe(true);
    expect(filterLocalModels([m])).toEqual([]);
    expect(filterLocalModels([m], { includeSlow: true })).toEqual([m]);
  });
});
