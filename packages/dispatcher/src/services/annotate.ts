import type { EbbgateConfig } from "@ebbgate/core";
import type { Db } from "../db/index.js";
import type { Logger } from "../logger.js";
import type { PaperclipClient } from "../paperclip/types.js";
import { listPendingAnnotations, markAnnotationPending, takePendingAnnotation } from "./queue.js";

export const WAITING_LABEL = "waiting-for-local";

interface AnnotateDeps {
  db: Db;
  config: EbbgateConfig;
  paperclip: PaperclipClient;
  logger: Logger;
}

async function post(deps: AnnotateDeps, issueId: string, body: string): Promise<void> {
  await deps.paperclip.commentOnIssue(issueId, body);
  if (deps.config.paperclip.labelDeferred) {
    await deps.paperclip.addLabel(issueId, WAITING_LABEL);
  }
}

/**
 * Comment on (and optionally label) the issue of a task that was just deferred.
 * Called after the row is persisted. Without a Paperclip key the comment is
 * kept on the row with the reason, and posted by `postPendingAnnotations` later.
 */
export async function annotateDeferral(
  deps: AnnotateDeps,
  args: { runId: string; issueId: string; body: string },
): Promise<void> {
  const { paperclip, logger } = deps;
  if (paperclip.unavailable) {
    markAnnotationPending(deps.db, args.runId, args.body, paperclip.unavailable);
    logger.warn(
      { runId: args.runId, reason: paperclip.unavailable },
      "paperclip defer annotations skipped",
    );
    return;
  }
  try {
    await post(deps, args.issueId, args.body);
  } catch (err) {
    logger.warn({ err: String(err) }, "paperclip defer annotations failed");
  }
}

/** Post the deferral comments that were skipped while no key was configured. */
export async function postPendingAnnotations(deps: AnnotateDeps): Promise<number> {
  if (deps.paperclip.unavailable) return 0;
  let posted = 0;
  for (const row of listPendingAnnotations(deps.db)) {
    if (!row.issue_id || row.annotation_pending === null) continue;
    if (!takePendingAnnotation(deps.db, row.id)) continue;
    try {
      await post(deps, row.issue_id, row.annotation_pending);
      posted += 1;
    } catch (err) {
      deps.logger.warn(
        { err: String(err), runId: row.run_id },
        "paperclip defer annotations failed",
      );
    }
  }
  return posted;
}
