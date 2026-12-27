/**
 * OpenAI-shaped error responses. Every proxy error uses
 * `{ "error": { message, type, code } }` so OpenAI-compatible clients can parse it.
 */

export interface OpenAiErrorBody {
  error: { message: string; type: string; code: string | null };
}

export function openAiError(
  status: number,
  message: string,
  type: string,
  code: string | null,
): Response {
  return Response.json({ error: { message, type, code } } satisfies OpenAiErrorBody, { status });
}

export const errors = {
  invalidRequest: (message: string, code = "invalid_request") =>
    openAiError(400, message, "invalid_request_error", code),
  modelNotFound: (model: string) =>
    openAiError(
      404,
      `The model '${model}' does not exist or is not available.`,
      "invalid_request_error",
      "model_not_found",
    ),
  ambiguousModel: (model: string) =>
    openAiError(
      400,
      `The model '${model}' is ambiguous; qualify it as provider/model.`,
      "invalid_request_error",
      "model_ambiguous",
    ),
  unauthorized: (message = "Missing or invalid API key.") =>
    openAiError(401, message, "authentication_error", "invalid_api_key"),
  privateLocalOnly: () =>
    openAiError(
      403,
      "This request is private and may only use local models.",
      "permission_error",
      "ebbgate_private_local_only",
    ),
  providerNotAllowed: (tier: string) =>
    openAiError(
      403,
      `No ${tier}-tier eligible provider is available for this model.`,
      "permission_error",
      "ebbgate_provider_not_allowed",
    ),
  paused: (scope: string) =>
    openAiError(
      429,
      `Ebbgate proxy is paused (${scope}). Resume it to send requests.`,
      "rate_limit_error",
      "ebbgate_proxy_paused",
    ),
  budgetExceeded: (message: string) =>
    openAiError(429, message, "insufficient_quota", "ebbgate_budget_exceeded"),
  providerKeyMissing: (provider: string) =>
    openAiError(
      503,
      `No API key is configured for provider '${provider}'.`,
      "api_error",
      "ebbgate_provider_key_missing",
    ),
  notImplemented: (message: string) =>
    openAiError(501, message, "invalid_request_error", "ebbgate_not_implemented"),
  upstreamError: (message = "Upstream provider request failed.") =>
    openAiError(502, message, "api_error", "ebbgate_upstream_error"),
};
