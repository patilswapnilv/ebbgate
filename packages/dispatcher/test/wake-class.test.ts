import { describe, expect, it } from "vitest";
import {
  classifyPaperclipWake,
  ISSUE_DISPOSITION_REPAIR,
  SCHEDULED_RETRY,
  wakeResponseMeta,
} from "../src/paperclip/wake-class.js";

describe("classifyPaperclipWake", () => {
  it("classifies ebbgate_cli", () => {
    expect(classifyPaperclipWake({ wakeReason: "ebbgate_cli" })).toEqual({
      class: "ebbgate_cli",
      isRecovery: false,
    });
  });

  it("classifies issue_disposition_repair from wakeReason and attempt counts", () => {
    expect(
      classifyPaperclipWake({
        wakeReason: ISSUE_DISPOSITION_REPAIR,
        retryReason: ISSUE_DISPOSITION_REPAIR,
        source: "issue.deliberate_wait_disposition_repair",
        dispositionRepairAttempt: 1,
        dispositionRepairMaxAttempts: 2,
        retryOfRunId: "run-prior",
      }),
    ).toEqual({
      class: "issue_disposition_repair",
      isRecovery: true,
      attempt: 1,
      maxAttempts: 2,
      retryOfRunId: "run-prior",
    });
  });

  it("classifies disposition repair from source alone", () => {
    expect(
      classifyPaperclipWake({ source: "issue.deliberate_wait_disposition_repair" }),
    ).toMatchObject({ class: "issue_disposition_repair", isRecovery: true });
  });

  it("classifies delayed repair via scheduledRetryReason as disposition_repair", () => {
    expect(
      classifyPaperclipWake({
        wakeReason: ISSUE_DISPOSITION_REPAIR,
        scheduledRetryReason: ISSUE_DISPOSITION_REPAIR,
        dispositionRepairAttempt: 2,
      }),
    ).toMatchObject({ class: "issue_disposition_repair", isRecovery: true, attempt: 2 });
  });

  it("classifies an explicit scheduled_retry wakeReason as recovery", () => {
    // TODO(verify-paperclip): literal wakeReason scheduled_retry not captured on the wire.
    expect(classifyPaperclipWake({ wakeReason: SCHEDULED_RETRY })).toEqual({
      class: "scheduled_retry",
      isRecovery: true,
    });
  });

  it("classifies other scheduledRetryReason values as scheduled_retry recovery", () => {
    expect(classifyPaperclipWake({ scheduledRetryReason: "provider_quota_recovery" })).toEqual({
      class: "scheduled_retry",
      isRecovery: true,
    });
  });

  it("leaves ordinary assignment wakes as other", () => {
    expect(classifyPaperclipWake({ wakeReason: "issue_assigned" })).toEqual({
      class: "other",
      isRecovery: false,
    });
  });

  it("wakeResponseMeta omits undefined fields and never invents payload data", () => {
    expect(
      wakeResponseMeta(
        {
          class: "issue_disposition_repair",
          isRecovery: true,
          attempt: 1,
          maxAttempts: 2,
          retryOfRunId: "prior",
        },
        { coveringRunId: "cover" },
      ),
    ).toEqual({
      class: "issue_disposition_repair",
      attempt: 1,
      maxAttempts: 2,
      retryOfRunId: "prior",
      coveringRunId: "cover",
    });
  });
});
