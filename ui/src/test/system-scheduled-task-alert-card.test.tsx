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

  it("says a task that may have done part of its work is not run again", () => {
    render(
      <SystemNoticeCard
        system={{
          type: "scheduled-task-alert",
          severity: "warn",
          data: { jobId: "1667be77", jobName: "Send invoices", outcome: "failed", failureCount: 1, acted: true },
        }}
        text={text}
      />,
    );
    const card = screen.getByRole("status");
    expect(card).toHaveTextContent("Send invoices did not finish");
    expect(card).toHaveTextContent(
      "Part of its work may already be done, so Arc won't run it again. Check what was done, then run it again from its page if you still need it.",
    );
  });

  it.each([
    ["adds that the chat may carry on, for a task that ran in the main chat", true],
    ["says nothing of a chat for a task that ran in a session of its own", false],
  ])("%s", (_, mainChat) => {
    render(
      <SystemNoticeCard
        system={{
          type: "scheduled-task-alert",
          severity: "warn",
          data: {
            jobId: "1667be77",
            jobName: "Send invoices",
            outcome: "failed",
            failureCount: 1,
            acted: true,
            ...(mainChat ? { mainChat: true } : {}),
          },
        }}
        text={text}
      />,
    );
    const card = screen.getByRole("status");
    expect(card).toHaveTextContent("Arc won't run it again.");
    const sentence = "The chat may still carry on with the work.";
    if (mainChat) {
      expect(card).toHaveTextContent(sentence);
    } else {
      expect(card).not.toHaveTextContent(sentence);
    }
  });

  it.each([
    ["scheduled", "Nothing was started, and Arc will try it again by itself."],
    [
      "switched-off",
      "Nothing was started. The task is switched off, so run it from its page if you still need it.",
    ],
    [
      "scheduler-off",
      "Nothing was started. Scheduled tasks are switched off on this Arc, so run it from its page if you still need it.",
    ],
    ["unknown", "Nothing was started."],
    [undefined, "Nothing was started."],
  ])("for a task whose agent's settings could not be read, says only what holds when its retry is %s", (retry, words) => {
    render(
      <SystemNoticeCard
        system={{
          type: "scheduled-task-alert",
          severity: "warn",
          data: {
            jobId: "1667be77",
            jobName: "Send invoices",
            outcome: "failed",
            failureCount: 1,
            settingsUnreadable: true,
            ...(retry ? { settingsRetry: retry } : {}),
          },
        }}
        text={text}
      />,
    );
    const card = screen.getByRole("status");
    expect(card).toHaveTextContent("Send invoices did not run");
    expect(card.textContent?.endsWith(`Arc couldn't read its agent's settings. ${words}`)).toBe(true);
    expect(card).not.toHaveTextContent("did not finish");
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
