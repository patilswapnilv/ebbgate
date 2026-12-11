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

/** http adapterConfig with Authorization as a secret_ref (not plaintext). */
export function buildHttpAdapterConfigWithSecretRef(args: {
  url: string;
  secretId: string;
  version?: "latest" | number;
  method?: string;
  timeoutMs?: number;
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
    timeoutMs: args.timeoutMs ?? 10_000,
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
