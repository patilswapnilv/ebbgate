/**
 * Live 1-token round-trip smoke tests for local/cloud LLM connectors.
 *
 * Privacy (I4): never log, return, or persist prompt text, completion bodies,
 * tokens, or API keys. Diagnostics name the connector, HTTP status class, and
 * failure kind only. Response bodies are discarded after the status check.
 */

export type SmokeConnectorId = "ollama" | "lmstudio" | "litellm";

export type SmokeStatus = "pass" | "fail" | "skipped";

/** Machine-readable failure class for tests and doctor JSON (no payload text). */
export type SmokeFailureKind =
  | "ok"
  | "unreachable"
  | "auth"
  | "timeout"
  | "model"
  | "error"
  | "skipped";

export interface SmokeResult {
  id: SmokeConnectorId;
  title: string;
  status: SmokeStatus;
  /** Safe to print: never contains prompt, completion, or secret values. */
  message: string;
  kind: SmokeFailureKind;
}

export interface SmokeTarget {
  id: SmokeConnectorId;
  /** Base URL already known to answer a listing probe (or attempted anyway). */
  baseUrl: string;
  /** Model id to request; omitted → connector-specific default / first available. */
  model?: string;
  /**
   * Optional bearer for OpenAI-compatible proxies (LiteLLM). The value is used
   * only in the Authorization header and never copied into the result.
   */
  apiKey?: string;
}

export interface SmokeOptions {
  fetch?: typeof fetch;
  timeoutMs?: number;
  /** When true, every target is reported as skipped without calling the network. */
  skip?: boolean;
  skipReason?: string;
}

/** Tiny fixed prompt used only for connectivity. Never logged. */
const SMOKE_PROMPT = ".";
const DEFAULT_TIMEOUT_MS = 4_000;

export function shouldSkipSmoke(opts: { args?: string[]; env?: NodeJS.ProcessEnv }): {
  skip: boolean;
  reason?: string;
} {
  const args = opts.args ?? [];
  const env = opts.env ?? process.env;
  if (args.includes("--skip-smoke")) {
    return { skip: true, reason: "Skipping smoke tests (--skip-smoke)." };
  }
  const flag = env.EBBGATE_SKIP_SMOKE;
  if (flag === "1" || flag?.toLowerCase() === "true" || flag?.toLowerCase() === "yes") {
    return { skip: true, reason: "Skipping smoke tests (EBBGATE_SKIP_SMOKE)." };
  }
  return { skip: false };
}

/**
 * Run a 1-token completion against each target. Failures never include response
 * bodies or credentials in `message`.
 */
export async function runConnectorSmokes(
  targets: readonly SmokeTarget[],
  opts: SmokeOptions = {},
): Promise<SmokeResult[]> {
  if (opts.skip) {
    const reason = opts.skipReason ?? "skipped";
    return targets.map((t) => ({
      id: t.id,
      title: smokeTitle(t.id),
      status: "skipped" as const,
      message: reason,
      kind: "skipped" as const,
    }));
  }
  const fetchFn = opts.fetch ?? fetch;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  return Promise.all(targets.map((t) => smokeOne(t, fetchFn, timeoutMs)));
}

function smokeTitle(id: SmokeConnectorId): string {
  switch (id) {
    case "ollama":
      return "Ollama smoke";
    case "lmstudio":
      return "LM Studio smoke";
    case "litellm":
      return "LiteLLM smoke";
  }
}

async function smokeOne(
  target: SmokeTarget,
  fetchFn: typeof fetch,
  timeoutMs: number,
): Promise<SmokeResult> {
  const title = smokeTitle(target.id);
  const base = target.baseUrl.replace(/\/$/, "");
  try {
    if (target.id === "ollama") {
      return await smokeOllama(target, base, title, fetchFn, timeoutMs);
    }
    return await smokeOpenAiCompat(target, base, title, fetchFn, timeoutMs);
  } catch (err) {
    return classifyFetchError(target.id, title, base, err);
  }
}

async function smokeOllama(
  target: SmokeTarget,
  base: string,
  title: string,
  fetchFn: typeof fetch,
  timeoutMs: number,
): Promise<SmokeResult> {
  const model = target.model ?? "llama3.2";
  const res = await fetchFn(`${base}/api/generate`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({
      model,
      prompt: SMOKE_PROMPT,
      stream: false,
      options: { num_predict: 1 },
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  // Discard body before branching so a failure path cannot leak completion text.
  await discardBody(res);
  return classifyHttp(target.id, title, base, res.status, model);
}

async function smokeOpenAiCompat(
  target: SmokeTarget,
  base: string,
  title: string,
  fetchFn: typeof fetch,
  timeoutMs: number,
): Promise<SmokeResult> {
  const model = target.model ?? (target.id === "lmstudio" ? "local-model" : "private-fast");
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json",
  };
  if (target.apiKey) {
    headers.authorization = `Bearer ${target.apiKey}`;
  }
  const res = await fetchFn(`${base}/v1/chat/completions`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      model,
      messages: [{ role: "user", content: SMOKE_PROMPT }],
      max_tokens: 1,
      stream: false,
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  await discardBody(res);
  return classifyHttp(target.id, title, base, res.status, model);
}

function classifyHttp(
  id: SmokeConnectorId,
  title: string,
  base: string,
  status: number,
  model: string,
): SmokeResult {
  if (status >= 200 && status < 300) {
    return {
      id,
      title,
      status: "pass",
      message: `${base} 1-token round-trip ok (model ${model})`,
      kind: "ok",
    };
  }
  if (status === 401 || status === 403) {
    return {
      id,
      title,
      status: "fail",
      message: `${base} rejected credentials (HTTP ${status})`,
      kind: "auth",
    };
  }
  if (status === 404) {
    return {
      id,
      title,
      status: "fail",
      message: `${base} has no completion route or model ${model} is missing (HTTP 404)`,
      kind: "model",
    };
  }
  if (status === 400 || status === 422) {
    return {
      id,
      title,
      status: "fail",
      message: `${base} refused the smoke request for model ${model} (HTTP ${status})`,
      kind: "model",
    };
  }
  if (status >= 500) {
    return {
      id,
      title,
      status: "fail",
      message: `${base} server error during smoke (HTTP ${status})`,
      kind: "error",
    };
  }
  return {
    id,
    title,
    status: "fail",
    message: `${base} smoke failed (HTTP ${status})`,
    kind: "error",
  };
}

function classifyFetchError(
  id: SmokeConnectorId,
  title: string,
  base: string,
  err: unknown,
): SmokeResult {
  if (err instanceof Error) {
    if (err.name === "TimeoutError" || err.name === "AbortError") {
      return {
        id,
        title,
        status: "fail",
        message: `${base} smoke timed out`,
        kind: "timeout",
      };
    }
    const cause = (err as { cause?: { code?: string } }).cause?.code;
    const code = cause ?? err.message.split("\n")[0]?.slice(0, 80) ?? "error";
    // Avoid echoing anything that looks like a URL query or token from a wrapped error.
    const safe = code.replace(/[?&#=].*$/, "").slice(0, 80);
    return {
      id,
      title,
      status: "fail",
      message: `${base} not reachable for smoke (${safe})`,
      kind: "unreachable",
    };
  }
  return {
    id,
    title,
    status: "fail",
    message: `${base} smoke failed`,
    kind: "error",
  };
}

async function discardBody(res: Response): Promise<void> {
  try {
    await res.body?.cancel();
  } catch {
    // Already consumed or closed.
  }
}

/** Map a smoke result onto doctor check status (skip → warn so CI opt-out stays green). */
export function smokeToCheckStatus(result: SmokeResult): "pass" | "warn" | "fail" {
  if (result.status === "pass") return "pass";
  if (result.status === "skipped") return "warn";
  // Auth / model readiness are actionable but should not hard-fail the whole doctor
  // run when the listing probe already passed — warn so setup can continue offline-ish.
  if (result.kind === "auth" || result.kind === "model") return "warn";
  if (result.kind === "unreachable" || result.kind === "timeout") return "warn";
  return "warn";
}

export function smokeFixHint(result: SmokeResult): string | undefined {
  if (result.status === "pass" || result.status === "skipped") return undefined;
  switch (result.kind) {
    case "auth":
      return result.id === "litellm"
        ? "set LITELLM_MASTER_KEY in .env to match the running LiteLLM proxy"
        : "check the connector's API key / server auth settings";
    case "model":
      return result.id === "ollama"
        ? "pull the configured model (`ollama pull …`), then re-run doctor"
        : "load or download a model in the connector, then re-run the smoke";
    case "timeout":
      return "the model may still be loading; wait and re-run, or raise load timeout";
    case "unreachable":
      return "start the connector, then re-run `ebbgate doctor`";
    default:
      return "check the connector logs; re-run with `--skip-smoke` to defer this check";
  }
}
