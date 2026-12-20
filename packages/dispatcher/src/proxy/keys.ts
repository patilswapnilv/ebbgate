/**
 * Provider API-key resolver for the proxy.
 *
 * Order per provider:
 *   1. `providers.<id>.apiKey` (already `${ENV}`-interpolated at config load)
 *   2. an environment variable by convention (OPENAI_API_KEY, …)
 *   3. on macOS only, the login Keychain via `security find-generic-password`
 *      (short timeout, cached in memory). On other platforms, or when the item
 *      is missing, this is a graceful no-op.
 *
 * Keys are never logged, never returned by an endpoint, never written to config.
 */

import { execFile as nodeExecFile } from "node:child_process";
import type { ProviderKind, ResolvedProvider } from "@ebbgate/core";

export const KEYCHAIN_SERVICE = "ebbgate";
export const KEYCHAIN_TIMEOUT_MS = 2_000;
/** A Keychain miss is cached only this long, so provisioning/transients recover. */
export const KEYCHAIN_MISS_TTL_MS = 5_000;

/** Environment variable consulted per provider kind. */
export const ENV_KEY_BY_KIND: Readonly<Partial<Record<ProviderKind, string>>> = {
  openai: "OPENAI_API_KEY",
  openrouter: "OPENROUTER_API_KEY",
  xai: "XAI_API_KEY",
  anthropic: "ANTHROPIC_API_KEY",
};

export type ExecFileFn = (
  file: string,
  args: readonly string[],
  options: { timeout: number },
  callback: (error: Error | null, stdout: string | Buffer) => void,
) => unknown;

export interface KeyResolverDeps {
  platform: NodeJS.Platform;
  env: Record<string, string | undefined>;
  execFile: ExecFileFn;
}

export interface KeyResolver {
  /** The key for a provider, or null when none is available. */
  resolve(provider: ResolvedProvider): Promise<string | null>;
  /** Drop the in-memory Keychain cache (tests / config reload). */
  clearCache(): void;
}

async function keychainLookup(execFile: ExecFileFn, account: string): Promise<string | null> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: string | null): void => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    try {
      execFile(
        "/usr/bin/security",
        ["find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", account, "-w"],
        { timeout: KEYCHAIN_TIMEOUT_MS },
        (error, stdout) => {
          if (error) return finish(null);
          const key = String(stdout).trim();
          finish(key.length > 0 ? key : null);
        },
      );
    } catch {
      finish(null);
    }
  });
}

export function createKeyResolver(deps: Partial<KeyResolverDeps> = {}): KeyResolver {
  const platform = deps.platform ?? process.platform;
  const env = deps.env ?? process.env;
  const execFile = deps.execFile ?? (nodeExecFile as unknown as ExecFileFn);
  const cache = new Map<string, { value: string | null; expiresAt: number }>();

  return {
    async resolve(provider: ResolvedProvider): Promise<string | null> {
      if (provider.apiKey) return provider.apiKey;
      const envName = provider.location === "hosted" ? ENV_KEY_BY_KIND[provider.kind] : undefined;
      const envValue = envName ? env[envName] : undefined;
      if (envValue) return envValue;
      const cached = cache.get(provider.id);
      if (cached && cached.expiresAt > Date.now()) return cached.value;
      const key = platform === "darwin" ? await keychainLookup(execFile, provider.id) : null;
      // Successful lookups are cached indefinitely; a miss is cached only briefly
      // so a newly provisioned or transiently unavailable item can recover.
      cache.set(provider.id, {
        value: key,
        expiresAt: key !== null ? Number.POSITIVE_INFINITY : Date.now() + KEYCHAIN_MISS_TTL_MS,
      });
      return key;
    },
    clearCache(): void {
      cache.clear();
    },
  };
}
