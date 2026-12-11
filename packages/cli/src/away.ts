import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { configDispatcherUrl, loadEnvFile } from "@ebbgate/agent";
import { envKeyForNodeToken } from "./generate/secrets.js";
import { SECRETS_FILE } from "./generate/secrets-file.js";

/**
 * `ebbgate away` / `ebbgate back`: playground presence simulation.
 *
 * In playground mode (`ebbgate try`), away marks the node offline immediately
 * (no 90 s wait) and back clears the override so the deferred queue drains.
 * Against a production dispatcher these refuse unless `--allow-production` is
 * passed *and* the dispatcher was started with EG_DEMO=1.
 */

export const AWAY_EXIT = { OK: 0, FAILED: 1, USAGE: 2, REFUSED: 3 } as const;

export const AWAY_USAGE =
  "usage: ebbgate away|back [--dispatcher URL] [--node ID] [--env PATH] [--allow-production]";

const TIMEOUT_MS = 5_000;
const DEFAULT_NODE = "mini";

export interface AwayArgs {
  dispatcher?: string;
  node: string;
  envFile?: string;
  allowProduction: boolean;
}

export interface AwayDeps {
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  fetch?: typeof fetch;
  out?: (line: string) => void;
  err?: (line: string) => void;
}

export function parseAwayArgs(argv: string[]): AwayArgs {
  const out: AwayArgs = { node: DEFAULT_NODE, allowProduction: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] as string;
    if (a === "--allow-production") {
      out.allowProduction = true;
      continue;
    }
    if (!a.startsWith("--")) throw new Error(`unexpected argument: ${a}`);
    const value = argv[i + 1];
    if (value === undefined || value.startsWith("--")) throw new Error(`${a} needs a value`);
    i++;
    if (a === "--dispatcher") out.dispatcher = value;
    else if (a === "--node") out.node = value;
    else if (a === "--env" || a === "--env-file") out.envFile = value;
    else throw new Error(`unknown option: ${a}`);
  }
  return out;
}

interface Target {
  dispatcher: string;
  token: string;
  node: string;
}

function resolveTarget(
  args: AwayArgs,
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
  const tokenKey = envKeyForNodeToken(args.node);
  const token = merged[tokenKey]?.trim();
  if (!token) {
    throw new Error(
      `no ${tokenKey} in the environment or ${envPath}; use the .env from \`ebbgate try\`, or pass --env PATH`,
    );
  }

  const configPath = resolve(cwd, env.EBBGATE_CONFIG ?? "ebbgate.yaml");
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
  return { dispatcher, token, node: args.node };
}

const timedOut = (e: unknown) =>
  e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError");

async function isPlayground(
  dispatcher: string,
  fetchFn: typeof fetch,
): Promise<boolean | "unreachable"> {
  try {
    const res = await fetchFn(`${dispatcher}/healthz`, {
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) {
      await res.body?.cancel();
      return false;
    }
    const body = (await res.json()) as { playground?: unknown };
    return body.playground === true;
  } catch {
    return "unreachable";
  }
}

async function runSimulate(cmd: "away" | "back", argv: string[], deps: AwayDeps): Promise<number> {
  const env = deps.env ?? process.env;
  const cwd = resolve(deps.cwd ?? process.cwd());
  const fetchFn = deps.fetch ?? fetch;
  const out = deps.out ?? ((l: string) => process.stdout.write(`${l}\n`));
  const err = deps.err ?? ((l: string) => process.stderr.write(`${l}\n`));

  let args: AwayArgs;
  let target: Target;
  try {
    args = parseAwayArgs(argv);
  } catch (e) {
    err(`ebbgate ${cmd}: ${(e as Error).message}\n${AWAY_USAGE}`);
    return AWAY_EXIT.USAGE;
  }
  try {
    target = resolveTarget(args, env, cwd, err);
  } catch (e) {
    err(`ebbgate ${cmd}: ${(e as Error).message}`);
    return AWAY_EXIT.USAGE;
  }

  const playground = await isPlayground(target.dispatcher, fetchFn);
  if (playground === "unreachable") {
    err(
      `ebbgate ${cmd}: dispatcher unreachable at ${target.dispatcher}; start \`ebbgate try\` or pass --dispatcher URL`,
    );
    return AWAY_EXIT.FAILED;
  }
  if (!playground && !args.allowProduction) {
    err(
      `ebbgate ${cmd}: not available against a production dispatcher without --allow-production (and EG_DEMO=1 on that dispatcher). Use \`ebbgate try\` for the playground.`,
    );
    return AWAY_EXIT.REFUSED;
  }

  let res: Response;
  let bodyText: string;
  try {
    res = await fetchFn(`${target.dispatcher}/nodes/${encodeURIComponent(target.node)}/${cmd}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${target.token}`,
        "content-type": "application/json",
      },
      body: "{}",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    bodyText = await res.text();
  } catch (e) {
    err(
      timedOut(e)
        ? `ebbgate ${cmd}: no answer from the dispatcher within ${TIMEOUT_MS / 1000} s`
        : `ebbgate ${cmd}: dispatcher unreachable at ${target.dispatcher}`,
    );
    return AWAY_EXIT.FAILED;
  }

  if (res.status === 401) {
    err(
      `ebbgate ${cmd}: the dispatcher rejected ${envKeyForNodeToken(target.node)} (HTTP 401); is this its .env?`,
    );
    return AWAY_EXIT.FAILED;
  }
  if (res.status === 403) {
    err(
      `ebbgate ${cmd}: dispatcher refused simulate (HTTP 403). Start \`ebbgate try\`, or run the dispatcher with EG_DEMO=1 and pass --allow-production.`,
    );
    return AWAY_EXIT.REFUSED;
  }
  if (res.status === 404) {
    err(`ebbgate ${cmd}: unknown node ${target.node}`);
    return AWAY_EXIT.FAILED;
  }
  if (!res.ok) {
    err(`ebbgate ${cmd}: dispatcher answered HTTP ${res.status}`);
    return AWAY_EXIT.FAILED;
  }

  let parsed: { state?: unknown; node?: unknown } = {};
  try {
    parsed = JSON.parse(bodyText) as typeof parsed;
  } catch {
    // keep empty
  }
  const state =
    typeof parsed.state === "string" ? parsed.state : cmd === "away" ? "offline" : "available";
  if (cmd === "away") {
    out(`node ${target.node}: ${state} (simulated; heartbeats ignored until \`ebbgate back\`)`);
  } else {
    out(
      `node ${target.node}: ${state}${state === "available" ? " (deferred queue draining)" : ""}`,
    );
  }
  return AWAY_EXIT.OK;
}

/** `ebbgate away`: force the node offline in playground mode. */
export function runAwayCommand(argv: string[], deps: AwayDeps = {}): Promise<number> {
  return runSimulate("away", argv, deps);
}

/** `ebbgate back`: clear simulated away and drain. */
export function runBackCommand(argv: string[], deps: AwayDeps = {}): Promise<number> {
  return runSimulate("back", argv, deps);
}
