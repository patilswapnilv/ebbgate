/**
 * Pure SwiftBar / xbar menu renderer for Ebbgate.
 *
 * Builds the plugin stdout (title + dropdown) from dispatcher `/status` JSON and
 * local presence context. Never includes payloads, prompts, or secrets. Every
 * display string is scrubbed of `|` / newlines so SwiftBar parameter parsing
 * cannot be poisoned by task text.
 */

import { formatAge } from "./status-format.js";

/** Live docs page linked from the menu. */
export const SWIFTBAR_DOCS_URL = "https://patilswapnilv.github.io/ebbgate/explainability";

/** How many waiting tasks appear in the dropdown. */
export const SWIFTBAR_WAITING_LIMIT = 5;

/** Max chars for any free-text menu line (reasons, task text). */
export const SWIFTBAR_TEXT_MAX = 80;

const STATE_ICON: Record<string, string> = {
  available: "●",
  busy: "◐",
  offline: "○",
  stopped: "○",
  auto: "○",
};

const str = (v: unknown, fallback = ""): string => (typeof v === "string" ? v : fallback);
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const obj = (v: unknown): Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

/** Strip SwiftBar metacharacters and truncate. Never throws. */
export function scrubSwiftBarText(value: unknown, max = SWIFTBAR_TEXT_MAX): string {
  return String(value ?? "")
    .replace(/[|\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

/** Task / agent ids used as bash params: allowlist only. */
export function scrubSwiftBarIdent(value: unknown, max = 160): string {
  return String(value ?? "")
    .replace(/[^A-Za-z0-9._:-]/g, "")
    .slice(0, max);
}

export type SwiftBarDispatcherState =
  | { kind: "ok"; body: unknown }
  | { kind: "stopped" }
  | { kind: "unauthorized" }
  | { kind: "no-secret" }
  | { kind: "error"; message?: string };

export interface SwiftBarFormatOptions {
  /** Local mode from `~/.ebbgate/mode` (`auto` / `busy` / `available`). */
  localMode: string;
  /** Preferred node id when known (`~/.ebbgate/node`). */
  nodeId?: string | null;
  /** Binary used in `bash=` menu actions. Defaults to `ebbgate`. */
  ebbgateBin?: string;
  /** Docs link. Defaults to {@link SWIFTBAR_DOCS_URL}. */
  docsUrl?: string;
  /** Dispatcher reachability + `/status` body when online. */
  dispatcher: SwiftBarDispatcherState;
  now?: Date;
}

interface ParsedNode {
  node: string;
  state: string;
  lastSeenAt: string | null;
  onBattery: boolean | null;
  userIdleSeconds: number | null;
  freeRamGb: number | null;
  mode: string | null;
}

interface ParsedWaiting {
  taskId: string;
  agentId: string;
  tier: string;
  code: string;
  text: string;
  since: string;
}

interface ParsedStatus {
  overall: string;
  nodes: ParsedNode[];
  held: number;
  pending: number;
  waking: number;
  done: number;
  expired: number;
  topReason: { code: string; text: string; count: number } | null;
  waiting: ParsedWaiting[];
  tiersHeld: string[];
}

function parseReport(raw: unknown): {
  onBattery: boolean | null;
  userIdleSeconds: number | null;
  freeRamGb: number | null;
  mode: string | null;
} {
  const r = obj(raw);
  return {
    onBattery: typeof r.onBattery === "boolean" ? r.onBattery : null,
    userIdleSeconds: typeof r.userIdleSeconds === "number" ? r.userIdleSeconds : null,
    freeRamGb: typeof r.freeRamGb === "number" ? r.freeRamGb : null,
    mode: typeof r.mode === "string" ? r.mode : null,
  };
}

function parseNode(raw: unknown): ParsedNode {
  const n = obj(raw);
  const report = parseReport(n.report);
  return {
    node: str(n.node, "?"),
    state: str(n.state, "unknown"),
    lastSeenAt: typeof n.lastSeenAt === "string" ? n.lastSeenAt : null,
    ...report,
  };
}

/** Defensive parse of untrusted `/status` JSON. */
export function parseSwiftBarStatus(body: unknown): ParsedStatus {
  const b = obj(body);
  const presence = obj(b.presence);
  const fromPresence = arr(presence.nodes).map(parseNode);
  const fromLegacy = arr(b.nodes).map(parseNode);
  // Prefer full node rows (with report) from the v0.1 `nodes` field when present.
  const byId = new Map<string, ParsedNode>();
  for (const n of fromPresence) byId.set(n.node, n);
  for (const n of fromLegacy) {
    const prev = byId.get(n.node);
    byId.set(n.node, prev ? { ...prev, ...n, ...pickReport(n, prev) } : n);
  }
  const nodes = [...byId.values()];
  const overall =
    str(presence.overall) ||
    (nodes.find((n) => n.state === "available")
      ? "available"
      : nodes.find((n) => n.state === "busy")
        ? "busy"
        : nodes.length > 0
          ? "offline"
          : "unknown");

  const q = obj(b.queue);
  const held = num(q.held ?? b.queueDepth);
  const waiting = arr(b.waiting)
    .map(obj)
    .slice(0, SWIFTBAR_WAITING_LIMIT)
    .map((w) => ({
      taskId: scrubSwiftBarIdent(w.taskId) || "?",
      agentId: scrubSwiftBarText(w.agentId, 40) || "?",
      tier: scrubSwiftBarText(w.tier, 16) || "?",
      code: scrubSwiftBarText(w.code, 40) || "?",
      text: scrubSwiftBarText(w.text),
      since: str(w.since),
    }));

  const tierSet = new Set<string>();
  for (const w of arr(b.waiting).map(obj)) {
    const t = str(w.tier);
    if (t) tierSet.add(t);
  }
  const top = obj(b.topReason);
  const topReason =
    typeof top.code === "string"
      ? {
          code: scrubSwiftBarText(top.code, 40),
          text: scrubSwiftBarText(top.text),
          count: num(top.count),
        }
      : null;

  return {
    overall,
    nodes,
    held,
    pending: num(q.pending),
    waking: num(q.waking),
    done: num(q.done),
    expired: num(q.expired),
    topReason,
    waiting,
    tiersHeld: [...tierSet].sort(),
  };
}

function pickReport(next: ParsedNode, prev: ParsedNode): Partial<ParsedNode> {
  return {
    onBattery: next.onBattery ?? prev.onBattery,
    userIdleSeconds: next.userIdleSeconds ?? prev.userIdleSeconds,
    freeRamGb: next.freeRamGb ?? prev.freeRamGb,
    mode: next.mode ?? prev.mode,
  };
}

function formatIdle(seconds: number | null): string | null {
  if (seconds === null || !Number.isFinite(seconds) || seconds < 0) return null;
  const s = Math.floor(seconds);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}

function pickFocusNode(nodes: ParsedNode[], nodeId: string | null | undefined): ParsedNode | null {
  if (nodes.length === 0) return null;
  if (nodeId) {
    const mine = nodes.find((n) => n.node === nodeId);
    if (mine) return mine;
  }
  return (
    nodes.find((n) => n.state === "available") ??
    nodes.find((n) => n.state === "busy") ??
    nodes[0] ??
    null
  );
}

function action(
  label: string,
  bin: string,
  params: string[],
  opts: { terminal?: boolean; refresh?: boolean; depth?: number } = {},
): string {
  const terminal = opts.terminal ?? false;
  const refresh = opts.refresh ?? false;
  const depth = opts.depth ?? 0;
  const prefix = depth > 0 ? `${"-".repeat(depth * 2)}` : "";
  const parts = [`${prefix}${scrubSwiftBarText(label, 120)}`, `bash=${JSON.stringify(bin)}`];
  params.forEach((p, i) => {
    parts.push(`param${i + 1}=${JSON.stringify(p)}`);
  });
  parts.push(`terminal=${terminal}`);
  if (refresh) parts.push("refresh=true");
  return parts.join(" | ");
}

/**
 * Render a full SwiftBar plugin document (title line + dropdown).
 * Always returns a non-empty string; never throws on malformed input.
 */
export function formatSwiftBarMenu(opts: SwiftBarFormatOptions): string {
  const bin = opts.ebbgateBin?.trim() || "ebbgate";
  const docsUrl = opts.docsUrl?.trim() || SWIFTBAR_DOCS_URL;
  const now = opts.now ?? new Date();
  const localMode = scrubSwiftBarText(opts.localMode || "auto", 16) || "auto";
  const nodeId = opts.nodeId ? scrubSwiftBarIdent(opts.nodeId) : "";
  const lines: string[] = [];

  if (opts.dispatcher.kind !== "ok") {
    return formatStoppedMenu({
      bin,
      docsUrl,
      localMode,
      nodeId,
      dispatcher: opts.dispatcher,
    });
  }

  let parsed: ParsedStatus;
  try {
    parsed = parseSwiftBarStatus(opts.dispatcher.body);
  } catch {
    return formatStoppedMenu({
      bin,
      docsUrl,
      localMode,
      nodeId,
      dispatcher: { kind: "error", message: "malformed /status" },
    });
  }

  const focus = pickFocusNode(parsed.nodes, nodeId || null);
  const displayState = focus?.state || parsed.overall || "unknown";
  const icon = STATE_ICON[displayState] ?? "?";
  const label = scrubSwiftBarText(displayState, 16) || "unknown";
  let title = `${icon} ${label}`;
  if (parsed.held > 0) title = `${title} · ${parsed.held}`;
  lines.push(title);
  lines.push("---");

  lines.push(`Presence: ${icon} ${label}`);
  lines.push(`Local mode: ${localMode}`);
  if (focus) {
    lines.push(`Node: ${scrubSwiftBarText(focus.node, 40)}`);
    if (focus.onBattery !== null) {
      lines.push(`Power: ${focus.onBattery ? "battery" : "AC"}`);
    }
    const idle = formatIdle(focus.userIdleSeconds);
    if (idle) lines.push(`Idle: ${idle}`);
    if (focus.freeRamGb !== null) {
      lines.push(`Free RAM: ${focus.freeRamGb.toFixed(1)} GB`);
    }
    if (focus.lastSeenAt) {
      lines.push(`Last seen: ${formatAge(focus.lastSeenAt, now)} ago`);
    }
  } else if (nodeId) {
    lines.push(`Node: ${nodeId} (not listed yet)`);
  }

  if (parsed.tiersHeld.length > 0) {
    lines.push(`Held tiers: ${parsed.tiersHeld.join(", ")}`);
  } else {
    lines.push("Active tiers: none held");
  }

  lines.push("Dispatcher: up");
  lines.push(
    `Queue: ${parsed.held} held (${parsed.pending} pending, ${parsed.waking} waking), ${parsed.done} done, ${parsed.expired} expired`,
  );

  if (parsed.topReason) {
    lines.push(
      `Top reason: ${parsed.topReason.code} (${parsed.topReason.count}): ${parsed.topReason.text}`,
    );
  }

  if (parsed.waiting.length === 0) {
    lines.push("Waiting: nothing at the gate");
  } else {
    lines.push("Waiting:");
    for (const w of parsed.waiting) {
      const age = formatAge(w.since, now);
      lines.push(`--${w.taskId} · ${w.tier} · ${age}: ${w.code}: ${w.text}`);
      lines.push(action(`Why? (${w.code})`, bin, ["why", w.taskId], { terminal: true, depth: 2 }));
    }
    if (parsed.held > parsed.waiting.length) {
      lines.push(`--… and ${parsed.held - parsed.waiting.length} more`);
    }
  }

  lines.push("---");
  lines.push("Mode");
  lines.push(action("Set available", bin, ["busy", "off"], { refresh: true }));
  lines.push(action("Set busy", bin, ["busy", "on"], { refresh: true }));
  lines.push(action("Set auto", bin, ["busy", "auto"], { refresh: true }));
  lines.push(action("Away (playground)", bin, ["away"], { refresh: true }));
  lines.push(action("Back (playground)", bin, ["back"], { refresh: true }));

  lines.push("---");
  lines.push(action("Doctor", bin, ["doctor"], { terminal: true }));
  lines.push(action("Status", bin, ["status"], { terminal: true }));
  lines.push(action("Decisions", bin, ["decisions"], { terminal: true }));
  lines.push(`Docs | href=${JSON.stringify(docsUrl)}`);

  return `${lines.join("\n")}\n`;
}

function formatStoppedMenu(opts: {
  bin: string;
  docsUrl: string;
  localMode: string;
  nodeId: string;
  dispatcher: Exclude<SwiftBarDispatcherState, { kind: "ok" }>;
}): string {
  const { bin, docsUrl, localMode, nodeId, dispatcher } = opts;
  const lines: string[] = [];
  lines.push("○ ebbgate stopped");
  lines.push("---");
  lines.push("Presence: ○ stopped");
  lines.push(`Local mode: ${localMode}`);
  if (nodeId) lines.push(`Node: ${nodeId}`);

  let health: string;
  switch (dispatcher.kind) {
    case "stopped":
      health = "Dispatcher: stopped (unreachable)";
      break;
    case "unauthorized":
      health = "Dispatcher: up (auth failed — check EG_PAPERCLIP_SECRET)";
      break;
    case "no-secret":
      health = "Dispatcher: skipped (no EG_PAPERCLIP_SECRET)";
      break;
    default:
      health = `Dispatcher: error${dispatcher.message ? ` (${scrubSwiftBarText(dispatcher.message, 60)})` : ""}`;
  }
  lines.push(health);
  lines.push("Queue: unknown");
  lines.push("---");
  lines.push("Start with `ebbgate serve` (or `ebbgate try`), then refresh.");
  lines.push(action("Doctor", bin, ["doctor"], { terminal: true }));
  lines.push(action("Serve", bin, ["serve"], { terminal: true }));
  lines.push(action("Status", bin, ["status"], { terminal: true }));
  lines.push("---");
  lines.push("Mode (local only until dispatcher is up)");
  lines.push(action("Set available", bin, ["busy", "off"], { refresh: true }));
  lines.push(action("Set busy", bin, ["busy", "on"], { refresh: true }));
  lines.push(action("Set auto", bin, ["busy", "auto"], { refresh: true }));
  lines.push("---");
  lines.push(`Docs | href=${JSON.stringify(docsUrl)}`);
  return `${lines.join("\n")}\n`;
}
