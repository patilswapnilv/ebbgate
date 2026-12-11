/**
 * Paperclip secret_ref helpers for the http adapter's Authorization header.
 *
 * Binding shape is from docs.paperclip.ing/reference/api/secrets/ (and
 * @paperclipai/shared envBindingSecretRefSchema): never invent fields.
 *
 * TODO(verify-paperclip): nested headers.Authorization secret_ref resolution
 * on wakes was not confirmed against Paperclip 2026.1207.0 (see
 * fixtures/paperclip/http-adapter-config-secret-ref.json).
 */

/** `{ type: "secret_ref", secretId, version? }` as documented for agent config. */
export interface PaperclipSecretRef {
  type: "secret_ref";
  secretId: string;
  version?: "latest" | number;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isPaperclipSecretRef(value: unknown): value is PaperclipSecretRef {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (record.type !== "secret_ref") return false;
  if (typeof record.secretId !== "string" || !UUID_RE.test(record.secretId.trim())) {
    return false;
  }
  if (record.version === undefined) return true;
  if (record.version === "latest") return true;
  return (
    typeof record.version === "number" && Number.isInteger(record.version) && record.version > 0
  );
}

/** Full Authorization header value stored in the Paperclip secret. */
export function authorizationHeaderValue(sharedSecret: string): string {
  const secret = sharedSecret.trim();
  if (!secret) throw new Error("shared secret is empty");
  return `Bearer ${secret}`;
}

/** POST /api/companies/{companyId}/secrets body (docs.paperclip.ing). */
export function buildCreateDispatcherSecretBody(args: { sharedSecret: string; name?: string }): {
  name: string;
  value: string;
} {
  return {
    name: args.name ?? "ebbgate-dispatcher-authorization",
    value: authorizationHeaderValue(args.sharedSecret),
  };
}

export function buildAuthorizationSecretRef(
  secretId: string,
  version: "latest" | number = "latest",
): PaperclipSecretRef {
  const id = secretId.trim();
  if (!UUID_RE.test(id)) {
    throw new Error("secretId must be a UUID");
  }
  return { type: "secret_ref", secretId: id, version };
}

/**
 * Margin above the dispatcher's `server.runnerTimeoutMs` for Paperclip's http
 * adapter `timeoutMs`. Paperclip aborts the adapter call at that deadline while
 * `/run` waits for the full runner response, so the adapter bound must cover
 * the dispatcher bound plus a little overhead.
 */
export const PAPERCLIP_ADAPTER_TIMEOUT_MARGIN_MS = 30_000;

/** Default dispatcher runner bound (matches core config / BUILD_SPEC). */
export const DEFAULT_RUNNER_TIMEOUT_MS = 10 * 60 * 1000;

/** Paperclip http adapter timeout derived from the dispatcher's runner bound. */
export function paperclipAdapterTimeoutMs(
  runnerTimeoutMs: number = DEFAULT_RUNNER_TIMEOUT_MS,
): number {
  const bound =
    Number.isFinite(runnerTimeoutMs) && runnerTimeoutMs > 0
      ? runnerTimeoutMs
      : DEFAULT_RUNNER_TIMEOUT_MS;
  return bound + PAPERCLIP_ADAPTER_TIMEOUT_MARGIN_MS;
}

/** http adapterConfig with Authorization as a secret_ref (not plaintext). */
export function buildHttpAdapterConfigWithSecretRef(args: {
  url: string;
  secretId: string;
  version?: "latest" | number;
  method?: string;
  /** Defaults to dispatcher runnerTimeoutMs + margin (not Paperclip's 10s). */
  timeoutMs?: number;
  /** Used when `timeoutMs` is omitted. */
  runnerTimeoutMs?: number;
}): {
  url: string;
  method: string;
  headers: { Authorization: PaperclipSecretRef };
  timeoutMs: number;
} {
  return {
    url: args.url,
    method: args.method ?? "POST",
    headers: {
      Authorization: buildAuthorizationSecretRef(args.secretId, args.version ?? "latest"),
    },
    timeoutMs: args.timeoutMs ?? paperclipAdapterTimeoutMs(args.runnerTimeoutMs),
  };
}

/**
 * True when adapterConfig.headers.Authorization is a non-empty string (the
 * echo-prone plaintext form), not a secret_ref binding.
 */
export function authorizationHeaderIsPlaintext(adapterConfig: unknown): boolean {
  const headers = readHeaders(adapterConfig);
  if (!headers) return false;
  const auth = headers.Authorization ?? headers.authorization;
  return typeof auth === "string" && auth.trim().length > 0;
}

/** True when a secret_ref binding is present for Authorization. */
export function authorizationHeaderIsSecretRef(adapterConfig: unknown): boolean {
  const headers = readHeaders(adapterConfig);
  if (!headers) return false;
  const auth = headers.Authorization ?? headers.authorization;
  return isPaperclipSecretRef(auth);
}

/**
 * True when the shared secret (or its Bearer form) appears anywhere in the
 * serialized adapterConfig — the failure mode Paperclip echoes on agent GET.
 */
export function adapterConfigLeaksSharedSecret(
  adapterConfig: unknown,
  sharedSecret: string,
): boolean {
  const secret = sharedSecret.trim();
  if (!secret) return false;
  const dumped = JSON.stringify(adapterConfig);
  if (!dumped) return false;
  return dumped.includes(secret) || dumped.includes(authorizationHeaderValue(secret));
}

function readHeaders(adapterConfig: unknown): Record<string, unknown> | null {
  if (!adapterConfig || typeof adapterConfig !== "object" || Array.isArray(adapterConfig)) {
    return null;
  }
  const headers = (adapterConfig as { headers?: unknown }).headers;
  if (!headers || typeof headers !== "object" || Array.isArray(headers)) return null;
  return headers as Record<string, unknown>;
}

/**
 * Parse the secret id from a Create Secret / List Secrets item.
 * Docs return secret metadata with `id` (never the plaintext value).
 * TODO(verify-paperclip): confirm whether some versions wrap as `{ secret: { id } }`.
 */
export function parsePaperclipSecretId(body: unknown): string | undefined {
  if (body === null || typeof body !== "object") return undefined;
  const direct = (body as { id?: unknown }).id;
  if (typeof direct === "string" && UUID_RE.test(direct.trim())) return direct.trim();
  const nested = (body as { secret?: { id?: unknown } }).secret;
  if (nested && typeof nested === "object") {
    const id = nested.id;
    if (typeof id === "string" && UUID_RE.test(id.trim())) return id.trim();
  }
  return undefined;
}

/** Find a secret id by exact name in a List Secrets response (array or `{ secrets: [] }`). */
export function findSecretIdByName(body: unknown, name: string): string | undefined {
  const arr = Array.isArray(body)
    ? body
    : body !== null &&
        typeof body === "object" &&
        Array.isArray((body as { secrets?: unknown }).secrets)
      ? (body as { secrets: unknown[] }).secrets
      : [];
  for (const item of arr) {
    if (item === null || typeof item !== "object") continue;
    const itemName = (item as { name?: unknown }).name;
    if (itemName !== name) continue;
    const id = parsePaperclipSecretId(item);
    if (id) return id;
  }
  return undefined;
}
