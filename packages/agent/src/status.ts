import { sampleBattery } from "./collectors/battery.js";
import { sampleUserIdle } from "./collectors/idle.js";
import { loadAgentRuntime, readNodeId } from "./config.js";
import { readMode } from "./mode.js";
import { MODE_FILE, NODE_FILE } from "./paths.js";
import { formatDispatcherStatus } from "./status-format.js";

export interface PrintStatusOptions {
  /** Defaults to process.platform; injectable so tests can assert wording. */
  platform?: NodeJS.Platform;
  /** Override idle probe (tests). */
  sampleIdle?: typeof sampleUserIdle;
  /** Override battery probe (tests). */
  sampleBatt?: typeof sampleBattery;
}

/**
 * One-line summary of which presence collectors are live on this OS.
 * Exported for tests.
 */
export async function describeCollectors(opts: PrintStatusOptions = {}): Promise<string> {
  const platform = opts.platform ?? process.platform;
  if (platform === "darwin") {
    return "collectors: idle, battery, ram, ollama";
  }
  if (platform !== "linux" && platform !== "win32") {
    return `collectors: mode-only (idle/battery unavailable on ${platform}; presence follows \`ebbgate busy on|off|auto\`)`;
  }

  const idle = await (opts.sampleIdle ?? sampleUserIdle)({ platform });
  const batt = await (opts.sampleBatt ?? sampleBattery)({ platform });

  const idleOk =
    (platform === "linux" && idle.source === "loginctl") ||
    (platform === "win32" && idle.source === "lastinput");
  const battOk =
    (platform === "linux" && (batt.source === "upower" || batt.source === "sysfs")) ||
    (platform === "win32" && batt.source === "cim");

  const idleLabel = platform === "win32" ? "lastinput" : `loginctl${idle.locked ? ", locked" : ""}`;
  const battLabel = batt.source;

  if (idleOk && battOk) {
    return `collectors: idle (${idleLabel}), battery (${battLabel}), ram, ollama`;
  }

  const parts: string[] = [];
  const notes: string[] = [];
  if (idleOk) parts.push(`idle (${idleLabel})`);
  else notes.push(idle.diagnostic ?? "idle unavailable");
  if (battOk) parts.push(`battery (${battLabel})`);
  else notes.push(batt.diagnostic ?? "battery unavailable");
  parts.push("ram", "ollama");

  if (!idleOk && !battOk) {
    return `collectors: mode-only (${notes.join("; ")}; presence follows \`ebbgate busy on|off|auto\`)`;
  }
  return `collectors: ${parts.join(", ")} — note: ${notes.join("; ")}`;
}

export async function printStatus(
  env: NodeJS.ProcessEnv = process.env,
  fetchFn: typeof fetch = fetch,
  opts: PrintStatusOptions = {},
): Promise<string> {
  const lines: string[] = [];
  const platform = opts.platform ?? process.platform;
  const node = readNodeId(env);
  lines.push(`mode: ${readMode()} (${MODE_FILE})`);
  lines.push(`node: ${node ?? "(unset)"} ${node ? `(${NODE_FILE})` : ""}`);
  lines.push(await describeCollectors({ ...opts, platform }));

  try {
    const rt = loadAgentRuntime(env);
    lines.push(`dispatcher: ${rt.dispatcherUrl}`);
    lines.push(`gateway: ${rt.gatewayUrl}`);
    lines.push(`runnerPort: ${rt.runnerPort}`);
    lines.push(`config: ${rt.configPath}`);
    lines.push(`env file: ${rt.envFile ?? "(none)"}`);

    if (!rt.statusToken) {
      // A node does not hold the dispatcher's admin secret, and does not need it.
      lines.push("dispatcher /status: skipped (no admin secret available on this node)");
      return lines.join("\n");
    }
    try {
      const res = await fetchFn(`${rt.dispatcherUrl}/status`, {
        headers: { authorization: `Bearer ${rt.statusToken}` },
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) await res.body?.cancel();
      if (res.ok) {
        const body = (await res.json()) as {
          nodes?: Array<{ node: string; state: string; lastSeenAt: string | null }>;
        };
        const mine = Array.isArray(body.nodes)
          ? body.nodes.find((n) => n.node === rt.node)
          : undefined;
        if (mine) {
          lines.push(`dispatcher sees: ${mine.state} (lastSeenAt=${mine.lastSeenAt ?? "null"})`);
        } else {
          lines.push("dispatcher sees: (node not listed yet)");
        }
        lines.push("", ...formatDispatcherStatus(body));
      } else {
        lines.push(`dispatcher /status: HTTP ${res.status}`);
      }
    } catch (err) {
      lines.push(`dispatcher /status: unreachable (${String(err)})`);
    }
  } catch (err) {
    lines.push(`runtime: ${String(err)}`);
  }

  return lines.join("\n");
}
