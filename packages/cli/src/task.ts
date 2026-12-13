import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import {
  configDispatcherUrl,
  formatDecisionLine,
  loadEnvFile,
  type StatusDecision,
} from "@ebbgate/agent";
import { SECRETS_FILE } from "./generate/secrets-file.js";

/**
 * `ebbgate task add "<text>"`: submit one task to a dispatcher the way Paperclip's
 * `http` adapter does, then print the routing decision and the outcome. For trying
 * Ebbgate without Paperclip (`ebbgate try`) and for checking a real `serve`.
 *
 * The secret is read from EG_PAPERCLIP_SECRET in the environment or ./.env (the
 * environment wins), never from argv, and is never printed.
 */

export const TASK_EXIT = { OK: 0, FAILED: 1, USAGE: 2 } as const;
export const TASK_USAGE =
  'usage: ebbgate task add "<text>" [--agent ID] [--label L]... [--dispatcher URL] [--config PATH] [--env PATH] [--timeout SECONDS]';

/** Not listed under `agents` in a default config, so the dispatcher treats it as private. */
export const DEFAULT_TASK_AGENT = "ebbgate-cli";
/**
 * wakeReason stamped on CLI-origin `/run` bodies. The dispatcher persists these
 * deferrals with resume_via=replay so they drain by re-dispatching the stored
 * payload instead of calling Paperclip wakeAgent (no real issue/agent exists).
 */
export const CLI_WAKE_REASON = "ebbgate_cli";
/** A little over the dispatcher's default runner timeout (10 min), which bounds a local run. */
export const DEFAULT_TASK_TIMEOUT_MS = 11 * 60 * 1000;
const DECISION_TIMEOUT_MS = 5_000;
const BODY_PREVIEW_CHARS = 2_000;

export interface TaskAddArgs {
  text: string;
  agent: string;
  labels: string[];
  dispatcher?: string;
  config?: string;
  envFile?: string;
  timeoutMs: number;
}

export function parseTaskAddArgs(argv: string[]): TaskAddArgs {
  const out: Omit<TaskAddArgs, "text"> & { text?: string } = {
    agent: DEFAULT_TASK_AGENT,
    labels: [],
    timeoutMs: DEFAULT_TASK_TIMEOUT_MS,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] as string;
    if (!a.startsWith("--")) {
      if (out.text !== undefined) throw new Error(`unexpected argument: ${a} (quote the text)`);
      out.text = a;
      continue;
    }
    const value = argv[i + 1];
    if (value === undefined || value.startsWith("--")) throw new Error(`${a} needs a value`);
    i++;
    if (a === "--agent") out.agent = value;
    else if (a === "--label") out.labels.push(value);
    else if (a === "--dispatcher") out.dispatcher = value;
    else if (a === "--config" || a === "-c") out.config = value;
    else if (a === "--env" || a === "--env-file") out.envFile = value;
    else if (a === "--timeout") {
      const seconds = Number(value);
      if (!Number.isFinite(seconds) || seconds <= 0) throw new Error("--timeout must be seconds");
      out.timeoutMs = Math.round(seconds * 1000);
    } else throw new Error(`unknown option: ${a}`);
  }
  if (!out.text?.trim()) throw new Error("the task text is required");
  return { ...out, text: out.text };
}

/**
 * The body Paperclip's `http` adapter POSTs, as verified against Paperclip
 * 2026.1207.0: `{...payloadTemplate, agentId, runId, context, connectionInstructions}`.
 * On an assignment wake `context.taskId` and `context.issueId` are both the issue id.
 * Real Paperclip wakes omit `context.labels` (and the issue text): `--label` is
 * here to try `match.label` rules without a Paperclip round-trip, and the text
 * travels as a `prompt`
 * field, the way a key from the agent's `payloadTemplate` would.
 */
export function buildRunPayload(args: {
  text: string;
  agent: string;
  labels: string[];
  runId: string;
  taskId: string;
}): Record<string, unknown> {
  return {
    prompt: args.text,
    agentId: args.agent,
    runId: args.runId,
    context: {
      taskId: args.taskId,
      issueId: args.taskId,
      wakeReason: CLI_WAKE_REASON,
      ...(args.labels.length > 0 ? { labels: args.labels } : {}),
    },
    connectionInstructions: null,
  };
}

export interface TaskDeps {
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  fetch?: typeof fetch;
  out?: (line: string) => void;
  err?: (line: string) => void;
  /** Fixed ids for tests. */
  ids?: () => { runId: string; taskId: string };
}

interface Target {
  dispatcher: string;
  secret: string;
}

/** Dispatcher URL: --dispatcher → EBBGATE_DISPATCHER_URL → server.publicUrl → loopback default. */
function resolveTarget(
  args: TaskAddArgs,
  env: NodeJS.ProcessEnv,
  cwd: string,
  err: (l: string) => void,
): Target {
  const explicitEnv = args.envFile ?? env.EBBGATE_ENV_FILE;
  const envPath = explicitEnv ? resolve(cwd, explicitEnv) : resolve(cwd, SECRETS_FILE);
  let fileVars: Record<string, string> = {};
  if (explicitEnv || existsSync(envPath)) {
    const loaded = loadEnvFile(envPath);
    if (loaded.warning) err(`warning: ${loaded.warning}`);
    fileVars = loaded.vars;
  }
  const merged = { ...fileVars, ...env };
  const secret = merged.EG_PAPERCLIP_SECRET?.trim();
  if (!secret) {
    throw new Error(
      `no EG_PAPERCLIP_SECRET in the environment or ${envPath}; run this in the folder with ebbgate.yaml and .env, or pass --env PATH`,
    );
  }

  const configPath = resolve(cwd, args.config ?? env.EBBGATE_CONFIG ?? "ebbgate.yaml");
  if (args.config && !existsSync(configPath)) throw new Error(`config not found: ${configPath}`);
  const dispatcher = (
    args.dispatcher ??
    merged.EBBGATE_DISPATCHER_URL ??
    (existsSync(configPath) ? configDispatcherUrl(configPath) : undefined) ??
    "http://127.0.0.1:8790"
  ).replace(/\/+$/, "");
  try {
    const url = new URL(dispatcher);
    if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error();
  } catch {
    throw new Error("--dispatcher must be an http(s) URL");
  }
  return { dispatcher, secret };
}

const timedOut = (e: unknown) =>
  e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError");

async function latestDecision(
  t: Target,
  runId: string,
  fetchFn: typeof fetch,
): Promise<StatusDecision | string> {
  try {
    const res = await fetchFn(
      `${t.dispatcher}/decisions?taskId=${encodeURIComponent(runId)}&kind=route&limit=1`,
      {
        headers: { authorization: `Bearer ${t.secret}` },
        signal: AbortSignal.timeout(DECISION_TIMEOUT_MS),
      },
    );
    if (!res.ok) {
      await res.body?.cancel();
      return `dispatcher answered HTTP ${res.status}`;
    }
    const body = (await res.json()) as { decisions?: StatusDecision[] };
    return body.decisions?.[0] ?? "no decision recorded";
  } catch (e) {
    return timedOut(e) ? "dispatcher did not answer in time" : "dispatcher unreachable";
  }
}

function preview(text: string): string {
  const flat = text.trim();
  return flat.length > BODY_PREVIEW_CHARS ? `${flat.slice(0, BODY_PREVIEW_CHARS)}…` : flat;
}

/** `ebbgate task add`: exit 0 when the dispatcher accepted the task, 1 when the run failed. */
export async function runTaskCommand(argv: string[], deps: TaskDeps = {}): Promise<number> {
  const env = deps.env ?? process.env;
  const cwd = resolve(deps.cwd ?? process.cwd());
  const fetchFn = deps.fetch ?? fetch;
  const out = deps.out ?? ((l: string) => process.stdout.write(`${l}\n`));
  const err = deps.err ?? ((l: string) => process.stderr.write(`${l}\n`));

  const [sub, ...rest] = argv;
  if (sub !== "add") {
    err(`ebbgate task: ${sub ? `unknown subcommand ${sub}` : "missing subcommand"}\n${TASK_USAGE}`);
    return TASK_EXIT.USAGE;
  }
  let args: TaskAddArgs;
  let target: Target;
  try {
    args = parseTaskAddArgs(rest);
  } catch (e) {
    err(`ebbgate task add: ${(e as Error).message}\n${TASK_USAGE}`);
    return TASK_EXIT.USAGE;
  }
  try {
    target = resolveTarget(args, env, cwd, err);
  } catch (e) {
    err(`ebbgate task add: ${(e as Error).message}`);
    return TASK_EXIT.USAGE;
  }

  const short = randomUUID().slice(0, 8);
  const { runId, taskId } = deps.ids?.() ?? { runId: `run-${short}`, taskId: `task-${short}` };
  out(`task ${taskId} (run ${runId}, agent ${args.agent}) → ${target.dispatcher}/run`);

  let res: Response;
  let body: string;
  try {
    res = await fetchFn(`${target.dispatcher}/run`, {
      method: "POST",
      headers: { authorization: `Bearer ${target.secret}`, "content-type": "application/json" },
      body: JSON.stringify(buildRunPayload({ ...args, runId, taskId })),
      signal: AbortSignal.timeout(args.timeoutMs),
    });
    body = await res.text();
  } catch (e) {
    err(
      timedOut(e)
        ? `ebbgate task add: no answer from the dispatcher within ${Math.round(args.timeoutMs / 1000)} s; check \`ebbgate why ${runId}\``
        : `ebbgate task add: dispatcher unreachable at ${target.dispatcher}; start it with \`ebbgate serve\`, or pass --dispatcher URL`,
    );
    return TASK_EXIT.FAILED;
  }

  if (res.status === 401) {
    err(
      "ebbgate task add: the dispatcher rejected EG_PAPERCLIP_SECRET (HTTP 401); is this its .env?",
    );
    return TASK_EXIT.FAILED;
  }

  // The audit log keys decisions by run id.
  const decision = await latestDecision(target, runId, fetchFn);
  out(
    `decision: ${typeof decision === "string" ? `unavailable (${decision})` : formatDecisionLine(decision)}`,
  );

  let parsed: { action?: unknown; reason?: unknown } = {};
  try {
    parsed = JSON.parse(body) as typeof parsed;
  } catch {
    // a runner may answer with any body
  }
  if (res.status === 202 && parsed.action === "defer") {
    out(`outcome: deferred, waits for a local node (${String(parsed.reason ?? "")})`);
    out(`  follow it with: ebbgate why ${runId}`);
    return TASK_EXIT.OK;
  }
  const ok = res.status >= 200 && res.status < 300;
  out(`outcome: ${ok ? "completed" : "failed"} (HTTP ${res.status})`);
  if (body.trim()) out(`  ${preview(body)}`);
  return ok ? TASK_EXIT.OK : TASK_EXIT.FAILED;
}
