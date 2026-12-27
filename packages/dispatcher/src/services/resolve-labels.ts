import {
  type Decision,
  type EbbgateConfig,
  isDefaultRule,
  reasonFor,
  type TaskContext,
  type Tier,
} from "@ebbgate/core";
import { normalizeLabelNames } from "../paperclip/client.js";
import type { PaperclipClient } from "../paperclip/types.js";

/** True when any non-default policy rule matches on a label. */
export function policiesUseLabelMatch(policies: EbbgateConfig["policies"]): boolean {
  return policies.some((r) => !isDefaultRule(r) && r.match.label !== undefined);
}

export type LabelResolution =
  | { ok: true; labels: string[]; fetched: boolean }
  | { ok: false; error: string };

/**
 * Resolve labels for routing.
 *
 * - Payload labels win (CLI `--label`, mocks): no Paperclip call.
 * - CLI / direct wakes (`ebbgate_cli`, `ebbgate_direct`) never call Paperclip for labels.
 * - Configs without `match.label` rules: no call (zero extra latency).
 * - Otherwise, when `issueId` is present and labels are empty, fetch from Paperclip.
 * - Any fetch failure returns `{ ok: false }` so the caller can fail closed.
 */
export async function resolveLabelsForRouting(args: {
  labels: readonly string[];
  issueId?: string;
  wakeReason?: string;
  policies: EbbgateConfig["policies"];
  paperclip: PaperclipClient;
}): Promise<LabelResolution> {
  if (args.labels.length > 0) {
    return { ok: true, labels: [...args.labels], fetched: false };
  }
  if (args.wakeReason === "ebbgate_cli" || args.wakeReason === "ebbgate_direct") {
    return { ok: true, labels: [], fetched: false };
  }
  if (!policiesUseLabelMatch(args.policies)) {
    return { ok: true, labels: [], fetched: false };
  }
  if (!args.issueId) {
    return { ok: true, labels: [], fetched: false };
  }
  try {
    const names = await args.paperclip.getIssueLabels(args.issueId);
    return { ok: true, labels: normalizeLabelNames(names), fetched: true };
  } catch (err) {
    return { ok: false, error: String(err) };
  }
}

/** Copy a Paperclip wake body with `context.labels` set (for durable recovery). */
export function bodyWithLabels(body: unknown, labels: readonly string[]): unknown {
  if (body === null || typeof body !== "object" || Array.isArray(body)) return body;
  const o = { ...(body as Record<string, unknown>) };
  const ctx =
    o.context !== null && typeof o.context === "object" && !Array.isArray(o.context)
      ? { ...(o.context as Record<string, unknown>) }
      : {};
  ctx.labels = [...labels];
  o.context = ctx;
  return o;
}

export type ResolvedTaskLabels = {
  labels: string[];
  /** Body to persist (enriched when labels were fetched). Forward the original to runners. */
  storeBody: unknown;
  /**
   * When set, label lookup failed: force this tier (`private`) and empty labels,
   * then still call `decide()` so an available Mac can run the work locally.
   * Never send to cloud.
   */
  failClosed?: { error: string; tier: Tier };
};

/**
 * Apply label resolution to an ingress or recovery task. On lookup failure,
 * returns `failClosed` so the caller treats the task as private (empty labels)
 * before `decide()`.
 */
export async function applyResolvedLabels(args: {
  task: TaskContext;
  body: unknown;
  policies: EbbgateConfig["policies"];
  paperclip: PaperclipClient;
}): Promise<ResolvedTaskLabels> {
  const resolved = await resolveLabelsForRouting({
    labels: args.task.labels,
    ...(args.task.issueId ? { issueId: args.task.issueId } : {}),
    ...(args.task.wakeReason ? { wakeReason: args.task.wakeReason } : {}),
    policies: args.policies,
    paperclip: args.paperclip,
  });
  if (!resolved.ok) {
    return {
      labels: [],
      storeBody: args.body,
      failClosed: { error: resolved.error, tier: "private" },
    };
  }
  return {
    labels: resolved.labels,
    storeBody: resolved.fetched ? bodyWithLabels(args.body, resolved.labels) : args.body,
  };
}

/**
 * When label lookup failed closed and the policy holds the task, rewrite the
 * structured reason so `/status` / `ebbgate why` show `HELD_LABEL_LOOKUP_FAILED`.
 * Local decisions keep their RUN_* reason (the warn log already recorded the failure).
 */
export function annotateFailClosedDefer(decision: Decision, error: string): Decision {
  if (decision.action !== "defer") return decision;
  return {
    action: "defer",
    notify: true,
    reason: `label lookup failed; failing closed so match.label rules cannot be skipped; ${decision.reason}`,
    rule: decision.rule,
    why: reasonFor("HELD_LABEL_LOOKUP_FAILED", {
      tier: "private",
      presence: decision.why.presence,
      rule: decision.rule,
      detail: error,
    }),
  };
}
