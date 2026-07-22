import { describe, expect, it } from "vitest";

import type { MailboxAlert } from "@/gateway/jobsApi";
import { isNegativeMailboxAlert } from "@/lib/operator-alert-tone";

function alert(overrides: Partial<MailboxAlert>): MailboxAlert {
  return {
    id: "alert-1",
    jobId: "job-1",
    fromAgentId: "orchestrator",
    toAgentId: "operator",
    subject: "Update",
    bodyPreview: "Update",
    sentAt: "2026-07-22T10:00:00.000Z",
    readBy: [],
    ...overrides,
  };
}

describe("operator alert tone", () => {
  it("treats a successful job as positive even when a legacy alert requests input", () => {
    expect(
      isNegativeMailboxAlert(
        alert({ subject: "Job complete: Quarterly report", inputNeeded: true }),
      ),
    ).toBe(false);
  });

  it("keeps failed and review-required jobs negative", () => {
    expect(isNegativeMailboxAlert(alert({ subject: "Job failed: Quarterly report" }))).toBe(
      true,
    );
    expect(
      isNegativeMailboxAlert(
        alert({ subject: "Job needs review: Quarterly report", inputNeeded: true }),
      ),
    ).toBe(true);
  });
});
