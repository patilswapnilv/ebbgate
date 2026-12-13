import { ParseError, parseRun } from "./parse.js";
import type { PaperclipClient, TaskContextInput } from "./types.js";

export interface HttpPaperclipOptions {
  apiUrl: string;
  /** Without a key the client is `unavailable` and never sends a request. */
  apiKey?: string;
  /**
   * Fallback company id for label lookups. Normally unnecessary: the issue's own
   * companyId (from GET /api/issues/{id}) is used.
   */
  companyId?: string;
  fetch?: typeof fetch;
  /** Per-request timeout in milliseconds (default 15 s). */
  timeoutMs?: number;
  /**
   * Bound for `getIssueLabels` only (default 5 s). Ingress must not stall on a
   * slow Paperclip when resolving labels for `match.label` rules.
   */
  labelFetchTimeoutMs?: number;
}

/** Default bound for every Paperclip request, so a stalled call cannot hold a drain open. */
export const PAPERCLIP_TIMEOUT_MS = 15_000;

/** Default bound for issue-label lookups on `/run` (N4). */
export const PAPERCLIP_LABEL_FETCH_TIMEOUT_MS = 5_000;

/** Why the Paperclip API is skipped when `paperclip.apiKey` is not configured. */
export const NO_API_KEY_REASON = "no Paperclip API key (PAPERCLIP_API_KEY is not set)";

/** Thrown instead of sending a request when the client is `unavailable`. */
export class PaperclipUnavailableError extends Error {
  constructor(reason: string) {
    super(`paperclip API skipped: ${reason}`);
    this.name = "PaperclipUnavailableError";
  }
}

/** Release a response body we do not read, so the connection can be reused. */
async function discard(res: Response): Promise<void> {
  try {
    await res.body?.cancel();
  } catch {
    // Already consumed or closed: nothing to release.
  }
}

/**
 * Real Paperclip HTTP client.
 *
 * Wake + comment paths are confirmed in docs. Labels use GET /api/issues/{id}
 * (companyId, labelIds), GET/POST /api/companies/{companyId}/labels and
 * PATCH /api/issues/{id} with the full labelIds set.
 */
export function createHttpPaperclipClient(opts: HttpPaperclipOptions): PaperclipClient {
  const fetchFn = opts.fetch ?? fetch;
  const base = opts.apiUrl.replace(/\/$/, "");
  const unavailable = opts.apiKey ? undefined : NO_API_KEY_REASON;
  const defaultTimeoutMs = opts.timeoutMs ?? PAPERCLIP_TIMEOUT_MS;
  const labelTimeoutMs = opts.labelFetchTimeoutMs ?? PAPERCLIP_LABEL_FETCH_TIMEOUT_MS;

  async function api(
    method: string,
    path: string,
    body?: unknown,
    extraHeaders?: Record<string, string>,
    timeoutMs: number = defaultTimeoutMs,
  ): Promise<Response> {
    if (unavailable) throw new PaperclipUnavailableError(unavailable);
    const headers: Record<string, string> = {
      Authorization: `Bearer ${opts.apiKey}`,
      Accept: "application/json",
      ...extraHeaders,
    };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const init: RequestInit = {
      method,
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    };
    if (body !== undefined) init.body = JSON.stringify(body);
    return fetchFn(`${base}${path}`, init);
  }

  return {
    ...(unavailable ? { unavailable } : {}),
    parseRun(body: unknown, headers: Headers): TaskContextInput {
      return parseRun(body, headers);
    },

    async getIssueLabels(issueId: string): Promise<string[]> {
      // TODO(verify-paperclip): confirm whether GET /api/issues/{id} returns
      // `labels` as string names, `{ name }` objects, and/or only `labelIds`.
      const res = await api(
        "GET",
        `/api/issues/${encodeURIComponent(issueId)}`,
        undefined,
        undefined,
        labelTimeoutMs,
      );
      if (!res.ok) {
        await discard(res);
        throw new Error(`paperclip getIssueLabels failed: ${res.status}`);
      }
      let raw: unknown;
      try {
        raw = await res.json();
      } catch {
        throw new Error("paperclip getIssueLabels: invalid JSON");
      }
      return extractIssueLabelNames(raw, async (companyId, labelIds) => {
        const byId = await listCompanyLabelNames(companyId, labelTimeoutMs);
        return labelIds.map((id) => byId.get(id)).filter((n): n is string => n !== undefined);
      });
    },

    async wakeAgent(args): Promise<void> {
      // Confirmed: POST /api/agents/{agentId}/wakeup (body shape: fixtures/paperclip/wakeup-request.json)
      const payload: Record<string, unknown> = {
        source: "on_demand",
        triggerDetail: "system",
        reason: args.reason,
        forceFreshSession: false,
      };
      if (args.issueId) payload.payload = { issueId: args.issueId };
      const key =
        args.idempotencyKey ?? (args.issueId ? `ebbgate-defer-${args.issueId}` : undefined);
      if (key) payload.idempotencyKey = key;
      const res = await api(
        "POST",
        `/api/agents/${encodeURIComponent(args.agentId)}/wakeup`,
        payload,
      );
      await discard(res);
      if (!res.ok) {
        throw new Error(`paperclip wakeAgent failed: ${res.status}`);
      }
    },

    async commentOnIssue(issueId, body): Promise<void> {
      // Confirmed: POST /api/issues/{issueId}/comments
      const res = await api("POST", `/api/issues/${encodeURIComponent(issueId)}/comments`, {
        body,
      });
      await discard(res);
      if (!res.ok) {
        throw new Error(`paperclip commentOnIssue failed: ${res.status}`);
      }
    },

    async addLabel(issueId, label): Promise<void> {
      // 1. Read the issue: it carries its own companyId and current labelIds, so no
      //    company id has to be configured. (Issue object: companyId, labelIds.)
      const issue = await getIssue(issueId);
      const companyId = issue.companyId ?? opts.companyId;
      if (!companyId) {
        throw new Error("paperclip addLabel: issue response has no companyId");
      }

      // 2. Resolve (or create) the company label by name.
      const labelId = await resolveLabelId(companyId, label);
      if (issue.labelIds.includes(labelId)) return; // already labelled: nothing to write

      // 3. PATCH replaces the issue's full label set, so send existing + new.
      // TODO(verify-paperclip): Paperclip documents no concurrency check (ETag/If-Match/
      // version) for issue updates. A label change made by someone else between steps 1
      // and 3 could be lost. We re-read and retry once if our label did not stick, which
      // narrows but cannot close that window.
      await patchLabels(issueId, [...issue.labelIds, labelId]);
      const after = await getIssue(issueId);
      if (!after.labelIds.includes(labelId)) {
        await patchLabels(issueId, [...after.labelIds, labelId]);
      }
    },
  };

  async function getIssue(issueId: string): Promise<{ companyId?: string; labelIds: string[] }> {
    const res = await api("GET", `/api/issues/${encodeURIComponent(issueId)}`);
    if (!res.ok) {
      await discard(res);
      throw new Error(`paperclip get issue failed: ${res.status}`);
    }
    const raw = (await res.json()) as unknown;
    const obj = raw !== null && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
    const labelIds = Array.isArray(obj.labelIds)
      ? obj.labelIds.filter((v): v is string => typeof v === "string")
      : Array.isArray(obj.labels)
        ? obj.labels
            .map((l) =>
              l !== null && typeof l === "object" ? (l as { id?: unknown }).id : undefined,
            )
            .filter((v): v is string => typeof v === "string")
        : [];
    return {
      ...(typeof obj.companyId === "string" ? { companyId: obj.companyId } : {}),
      labelIds,
    };
  }

  async function listCompanyLabelNames(
    companyId: string,
    timeoutMs: number,
  ): Promise<Map<string, string>> {
    const listRes = await api(
      "GET",
      `/api/companies/${encodeURIComponent(companyId)}/labels`,
      undefined,
      undefined,
      timeoutMs,
    );
    if (!listRes.ok) {
      await discard(listRes);
      throw new Error(`paperclip list labels failed: ${listRes.status}`);
    }
    let listed: unknown;
    try {
      listed = await listRes.json();
    } catch {
      throw new Error("paperclip list labels: invalid JSON");
    }
    const labels = Array.isArray(listed)
      ? listed
      : listed !== null &&
          typeof listed === "object" &&
          Array.isArray((listed as { labels?: unknown }).labels)
        ? (listed as { labels: unknown[] }).labels
        : [];
    const byId = new Map<string, string>();
    for (const item of labels) {
      if (
        item !== null &&
        typeof item === "object" &&
        typeof (item as { id?: unknown }).id === "string" &&
        typeof (item as { name?: unknown }).name === "string"
      ) {
        byId.set((item as { id: string }).id, (item as { name: string }).name);
      }
    }
    return byId;
  }

  async function resolveLabelId(companyId: string, label: string): Promise<string> {
    const byId = await listCompanyLabelNames(companyId, defaultTimeoutMs);
    for (const [id, name] of byId) {
      if (name === label) return id;
    }
    const createRes = await api("POST", `/api/companies/${encodeURIComponent(companyId)}/labels`, {
      name: label,
      color: "#64748b",
    });
    if (!createRes.ok) {
      await discard(createRes);
      throw new Error(`paperclip create label failed: ${createRes.status}`);
    }
    const created = (await createRes.json()) as { id?: unknown };
    if (typeof created.id !== "string") {
      throw new Error("paperclip create label response missing id");
    }
    return created.id;
  }

  async function patchLabels(issueId: string, labelIds: string[]): Promise<void> {
    const res = await api("PATCH", `/api/issues/${encodeURIComponent(issueId)}`, {
      labelIds: [...new Set(labelIds)],
    });
    await discard(res);
    if (!res.ok) throw new Error(`paperclip addLabel patch failed: ${res.status}`);
  }
}

/**
 * Normalize label names the way `match.label` expects: trim, drop empties, dedupe
 * while preserving first-seen order (exact string match in `decide()`).
 */
export function normalizeLabelNames(names: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of names) {
    const name = raw.trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    out.push(name);
  }
  return out;
}

/**
 * Pull label names from a Paperclip issue JSON body.
 * Supports `labels: string[]`, `labels: Array<{ name }>`, and `labelIds` resolved
 * via the company label catalog.
 */
export async function extractIssueLabelNames(
  raw: unknown,
  resolveIds: (companyId: string, labelIds: string[]) => Promise<string[]>,
): Promise<string[]> {
  const obj = raw !== null && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  if (Array.isArray(obj.labels)) {
    if (obj.labels.every((l) => typeof l === "string")) {
      return normalizeLabelNames(obj.labels as string[]);
    }
    const fromObjects = obj.labels
      .map((l) =>
        l !== null && typeof l === "object" && typeof (l as { name?: unknown }).name === "string"
          ? (l as { name: string }).name
          : undefined,
      )
      .filter((v): v is string => v !== undefined);
    // Prefer names when any object carries them (even if some entries lack name).
    if (fromObjects.length > 0 || obj.labels.length === 0) {
      return normalizeLabelNames(fromObjects);
    }
  }
  const labelIds = Array.isArray(obj.labelIds)
    ? obj.labelIds.filter((v): v is string => typeof v === "string")
    : [];
  if (labelIds.length === 0) return [];
  const companyId = typeof obj.companyId === "string" ? obj.companyId : undefined;
  if (!companyId) {
    throw new Error("paperclip getIssueLabels: issue has labelIds but no companyId");
  }
  return normalizeLabelNames(await resolveIds(companyId, labelIds));
}

export type { PaperclipClient, TaskContextInput };
export { ParseError };
