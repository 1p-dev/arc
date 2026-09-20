import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { SystemNoticeCard } from "@/components/assistant-ui/thread/cards";

/**
 * The card exists so the owner sees a broken schedule even when no model turn
 * can run, which is exactly the case where every job on a tenant is failing.
 * It is built from the entry's data: the entry's text is written for the model
 * and ends by asking the agent to relay it.
 */
describe("SystemNoticeCard scheduled task alert", () => {
  const text = 'Scheduled task "Morning triage" (id 1667be77) ran out of time.\n\nTell the owner, in this conversation…';

  it("names the task, the ceiling and the failure count, not the model instructions", () => {
    render(
      <SystemNoticeCard
        system={{
          type: "scheduled-task-alert",
          severity: "warn",
          data: {
            jobId: "1667be77",
            jobName: "Morning triage",
            outcome: "timed-out",
            failureCount: 4,
            timeoutSeconds: 600,
          },
        }}
        text={text}
      />,
    );

    const card = screen.getByRole("status");
    expect(card).toHaveTextContent("Morning triage ran out of time at its 600s limit");
    expect(card).toHaveTextContent("4 failures since it last worked.");
    expect(card).not.toHaveTextContent("Tell the owner");
  });

  it("reads a delivery failure and a recovery differently", () => {
    const { rerender } = render(
      <SystemNoticeCard
        system={{
          type: "scheduled-task-alert",
          severity: "warn",
          data: { jobId: "1667be77", jobName: "Morning triage", outcome: "delivery-failed", failureCount: 1 },
        }}
        text={text}
      />,
    );
    expect(screen.getByRole("status")).toHaveTextContent("Morning triage could not deliver its result");

    rerender(
      <SystemNoticeCard
        system={{
          type: "scheduled-task-alert",
          severity: "info",
          data: { jobId: "1667be77", jobName: "Morning triage", outcome: "recovered", failureCount: 4 },
        }}
        text={text}
      />,
    );
    expect(screen.getByRole("status")).toHaveTextContent("Morning triage is working again");
    expect(screen.getByRole("status")).toHaveTextContent("It had failed 4 times.");
  });

  it("renders without data rather than showing the model's text", () => {
    render(<SystemNoticeCard system={{ type: "scheduled-task-alert", severity: "warn" }} text={text} />);
    const card = screen.getByRole("status");
    expect(card).toHaveTextContent("A scheduled task did not finish");
    expect(card).not.toHaveTextContent("Tell the owner");
  });
});
