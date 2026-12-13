/**
 * Isolates all Paperclip HTTP API shapes behind this interface (BUILD_SPEC §7).
 * Implementations must not invent undocumented fields without TODO(verify-paperclip).
 */
export interface TaskContextInput {
  runId: string;
  agentId: string;
  companyId: string;
  issueId?: string;
  wakeReason?: string;
  labels: string[];
}

export interface PaperclipClient {
  /**
   * Set when the Paperclip API cannot be called (no API key). Callers skip
   * wakes, comments and labels and record this as the reason instead.
   */
  readonly unavailable?: string;
  parseRun(body: unknown, headers: Headers): TaskContextInput;
  wakeAgent(args: {
    agentId: string;
    issueId?: string;
    reason: string;
    /** Stable per deferral; reused on retries so Paperclip can deduplicate the wake. */
    idempotencyKey?: string;
  }): Promise<void>;
  commentOnIssue(issueId: string, body: string): Promise<void>;
  addLabel(issueId: string, label: string): Promise<void>;
  /**
   * Issue label *names* for `match.label` routing. Used when a wake has an
   * issue id but no labels and the loaded config has at least one label rule.
   * Must throw on any failure so `/run` can fail closed.
   */
  getIssueLabels(issueId: string): Promise<string[]>;
}
