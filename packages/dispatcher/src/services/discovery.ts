/**
 * Hardware + provider discovery for read-scoped AgentBar APIs.
 *
 * Probes are bounded, injectable, and never include API keys in snapshots.
 */

import { cpus, freemem, totalmem } from "node:os";
import {
  buildHardwareProfile,
  type EbbgateConfig,
  estimateLocalModel,
  filterLocalModels,
  type HardwareProfile,
  type LocalModelEstimate,
  type ProviderPublic,
  type ResolvedProvider,
  redactProviders,
  resolveProviders,
} from "@ebbgate/core";
import type { EventBus } from "./events.js";

export interface DiscoverySnapshot {
  hardware: HardwareProfile | null;
  providers: ProviderPublic[];
  models: LocalModelEstimate[];
  refreshedAt: string;
}

export interface DiscoveryService {
  /** Last snapshot (may be null hardware before the first refresh). */
  getSnapshot(opts?: { includeSlow?: boolean }): DiscoverySnapshot;
  /** Refresh hardware (optional injected profile) and re-probe local models. */
  refresh(opts?: { hardware?: HardwareProfile | null }): Promise<DiscoverySnapshot>;
  /** Resolved providers including secrets — never expose via HTTP. */
  resolvedProviders(): ResolvedProvider[];
}

export interface CreateDiscoveryOptions {
  config: EbbgateConfig;
  events: EventBus;
  now?: () => Date;
  fetch?: typeof fetch;
  /**
   * Optional hardware supplier (tests / agent-reported profile).
   * When omitted, a conservative CPU profile from process memory is used.
   */
  probeHardware?: () => Promise<HardwareProfile>;
}

export function createDiscoveryService(opts: CreateDiscoveryOptions): DiscoveryService {
  const now = opts.now ?? (() => new Date());
  const fetchFn = opts.fetch ?? fetch;
  let hardware: HardwareProfile | null = null;
  let modelLists = new Map<string, string[]>();
  let refreshedAt = now().toISOString();

  const resolved = () => resolveProviders(opts.config);

  const buildSnapshot = (includeSlow: boolean): DiscoverySnapshot => {
    const providers = resolved();
    const publicProviders = redactProviders(providers).map((p) => {
      const live = modelLists.get(p.id);
      return live ? { ...p, models: live } : p;
    });
    const estimates: LocalModelEstimate[] = [];
    if (hardware) {
      for (const p of publicProviders) {
        if (p.location !== "local" || !p.enabled) continue;
        for (const id of p.models) {
          estimates.push(estimateLocalModel(id, p.id, hardware));
        }
      }
    }
    const includeSlowCfg = includeSlow || opts.config.discovery?.includeSlowModels === true;
    return {
      hardware,
      providers: publicProviders,
      models: filterLocalModels(estimates, { includeSlow: includeSlowCfg }),
      refreshedAt,
    };
  };

  const emitUpdates = (snap: DiscoverySnapshot) => {
    if (snap.hardware) {
      opts.events.publish({
        type: "hardware.updated",
        data: {
          tier: snap.hardware.tier,
          accelerator: snap.hardware.accelerator,
          memory: snap.hardware.memory,
          ramGb: snap.hardware.ramGb,
          vramGb: snap.hardware.vramGb,
          modelBudgetGb: snap.hardware.modelBudgetGb,
          localModelsVisible: snap.models.length,
        },
      });
    }
    opts.events.publish({
      type: "providers.updated",
      data: {
        providers: snap.providers.map((p) => ({
          id: p.id,
          kind: p.kind,
          location: p.location,
          modelCount: p.models.length,
          hasApiKey: p.hasApiKey,
        })),
      },
    });
  };

  return {
    getSnapshot(o) {
      return buildSnapshot(o?.includeSlow === true);
    },

    async refresh(o) {
      if (o?.hardware !== undefined) {
        hardware = o.hardware;
      } else if (opts.probeHardware) {
        try {
          hardware = await opts.probeHardware();
        } catch {
          hardware = conservativeCpuProfile(now);
        }
      } else {
        hardware = conservativeCpuProfile(now);
      }

      const timeoutMs = opts.config.discovery?.probeTimeoutMs ?? 2_000;
      const next = new Map<string, string[]>();
      await Promise.all(
        resolved().map(async (p) => {
          if (!p.enabled || p.location !== "local" || !p.baseUrl) {
            next.set(p.id, [...p.models]);
            return;
          }
          const live = await probeProviderModels(fetchFn, p.kind, p.baseUrl, timeoutMs, p.apiKey);
          next.set(p.id, live ?? [...p.models]);
        }),
      );
      modelLists = next;
      refreshedAt = now().toISOString();
      const snap = buildSnapshot(false);
      emitUpdates(snap);
      return snap;
    },

    resolvedProviders() {
      return resolved();
    },
  };
}

function conservativeCpuProfile(now: () => Date): HardwareProfile {
  // Dispatcher host fallback when no dedicated probe is wired — never invents a GPU.
  const ramGb = Math.round((totalmem() / 1024 ** 3) * 10) / 10;
  return buildHardwareProfile({
    platform: process.platform,
    arch: process.arch,
    ramGb,
    freeRamGb: Math.round((freemem() / 1024 ** 3) * 10) / 10,
    vramGb: 0,
    memory: "system",
    accelerator: "cpu",
    cpuCores: cpus().length || 4,
    notes: ["dispatcher host CPU profile (no GPU probe wired on this process)"],
    now,
  });
}

async function probeProviderModels(
  fetchFn: typeof fetch,
  kind: string,
  baseUrl: string,
  timeoutMs: number,
  apiKey?: string,
): Promise<string[] | null> {
  try {
    const headers: Record<string, string> = {};
    if (apiKey) headers.authorization = `Bearer ${apiKey}`;
    if (kind === "ollama") {
      const res = await fetchFn(new URL("/api/tags", baseUrl), {
        signal: AbortSignal.timeout(timeoutMs),
        headers,
      });
      if (!res.ok) {
        void res.body?.cancel();
        return null;
      }
      const body = (await res.json()) as { models?: Array<{ name?: string }> };
      return (body.models ?? [])
        .map((m) => m.name)
        .filter((n): n is string => typeof n === "string" && n.length > 0);
    }
    const url = `${baseUrl.replace(/\/+$/, "")}/models`;
    const res = await fetchFn(url, { signal: AbortSignal.timeout(timeoutMs), headers });
    if (!res.ok) {
      void res.body?.cancel();
      return null;
    }
    const body = (await res.json()) as { data?: Array<{ id?: string }> };
    return (body.data ?? [])
      .map((m) => m.id)
      .filter((n): n is string => typeof n === "string" && n.length > 0);
  } catch {
    return null;
  }
}
