import { describe, expect, it } from "vitest";
import { discoverLocalRuntimes, probeHardware } from "../src/hardware-probe.js";

describe("hardware probe", () => {
  it("builds an Apple Silicon profile from sysctl fixtures", async () => {
    const profile = await probeHardware({
      platform: "darwin",
      arch: "arm64",
      totalRamBytes: () => 36 * 1024 ** 3,
      freeRamBytes: () => 20 * 1024 ** 3,
      cpuCount: () => 12,
      exec: async (file, args) => {
        if (file === "sysctl" && args.includes("hw.memsize")) {
          return { stdout: String(36 * 1024 ** 3), stderr: "" };
        }
        if (file === "sysctl" && args.includes("machdep.cpu.brand_string")) {
          return { stdout: "Apple M3 Pro\n", stderr: "" };
        }
        throw new Error(`unexpected ${file}`);
      },
      now: () => new Date("2026-12-13T00:00:00.000Z"),
    });
    expect(profile).toMatchObject({
      platform: "darwin",
      arch: "arm64",
      accelerator: "metal",
      memory: "unified",
      gpu: "Apple M3 Pro",
      tier: "t3",
    });
    expect(profile.modelBudgetGb).toBeGreaterThan(20);
  });

  it("uses nvidia-smi when present and falls back when absent", async () => {
    const withGpu = await probeHardware({
      platform: "linux",
      arch: "x64",
      totalRamBytes: () => 64 * 1024 ** 3,
      freeRamBytes: () => 40 * 1024 ** 3,
      cpuCount: () => 16,
      readFile: async (path) => {
        if (path === "/proc/meminfo") {
          return "MemTotal:       67108864 kB\nMemAvailable:   41943040 kB\n";
        }
        if (path === "/proc/cpuinfo") {
          return "flags\t\t: fpu avx2 avx sse4_2\n";
        }
        throw new Error("missing");
      },
      exec: async (file) => {
        if (file === "nvidia-smi") {
          return { stdout: "NVIDIA RTX 4090, 24564\n", stderr: "" };
        }
        throw new Error("missing");
      },
      now: () => new Date("2026-12-13T00:00:00.000Z"),
    });
    expect(withGpu.accelerator).toBe("cuda");
    expect(withGpu.vramGb).toBeGreaterThan(20);
    expect(withGpu.gpu).toContain("4090");

    const cpuOnly = await probeHardware({
      platform: "linux",
      arch: "x64",
      totalRamBytes: () => 16 * 1024 ** 3,
      freeRamBytes: () => 8 * 1024 ** 3,
      cpuCount: () => 8,
      readFile: async (path) => {
        if (path === "/proc/meminfo") return "MemTotal: 16777216 kB\nMemAvailable: 8388608 kB\n";
        if (path === "/proc/cpuinfo") return "flags : sse4_2\n";
        throw new Error("missing");
      },
      exec: async () => {
        throw new Error("ENOENT");
      },
      now: () => new Date("2026-12-13T00:00:00.000Z"),
    });
    expect(cpuOnly.accelerator).toBe("cpu");
    expect(cpuOnly.tier).toBe("t1");
    expect(cpuOnly.notes.some((n) => /nvidia-smi|rocm-smi|CPU-only/i.test(n))).toBe(true);
  });

  it("discovers Ollama and OpenAI-compat runtimes; offline hosts return empty", async () => {
    const fetchFn: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes(":11434")) {
        return new Response(JSON.stringify({ models: [{ name: "llama3.2:latest" }] }), {
          status: 200,
        });
      }
      if (url.includes(":1234")) {
        return new Response(JSON.stringify({ data: [{ id: "local-model" }] }), { status: 200 });
      }
      throw new Error("ECONNREFUSED");
    };
    const found = await discoverLocalRuntimes({ fetch: fetchFn, timeoutMs: 200 });
    expect(found.map((r) => r.id).sort()).toEqual(["lmstudio", "ollama"]);

    const offline = await discoverLocalRuntimes({
      fetch: async () => {
        throw new Error("offline");
      },
      timeoutMs: 50,
    });
    expect(offline).toEqual([]);
  });
});
