import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it } from "vitest";

import type { CronJob } from "@/components/cron/cron-utils";
import { ScheduledJobFailure } from "@/components/cron/ScheduledJobDetail";

function oneTimeJob(state: CronJob["state"], overrides: Partial<CronJob> = {}): CronJob {
  return {
    id: "send-invoices",
    name: "Send invoices",
    enabled: false,
    createdAtMs: 1,
    updatedAtMs: 1,
    schedule: { kind: "at", at: "2026-02-06T10:00:00.000Z" },
    sessionTarget: "isolated",
    wakeMode: "now",
    payload: { kind: "agentTurn", message: "Send the invoices" },
    ...overrides,
    state,
  };
}

// A one-time task that stopped after it may have done part of its work says so on its page, whether or not its
// failure notices are on.
describe("ScheduledJobFailure for a task stopped after acting", () => {
  it("says it stopped, why, and that part of its work may be done", () => {
    render(
      <ScheduledJobFailure
        job={oneTimeJob(
          { lastStatus: "error", lastError: "429 rate limit exceeded", stoppedAfterActing: true },
          { failureAlert: false },
        )}
        recent={[]}
        now={Date.parse("2026-02-06T11:00:00.000Z")}
      />,
      { wrapper: MemoryRouter },
    );
    const notice = screen.getByRole("alert");
    expect(notice).toHaveTextContent("Stopped");
    expect(notice).toHaveTextContent("429 rate limit exceeded");
    expect(notice).toHaveTextContent("Part of its work may already be done, so Arc won't run it again.");
  });

  it("control: a task that finished shows nothing", () => {
    const { container } = render(
      <ScheduledJobFailure
        job={oneTimeJob({ lastStatus: "ok" })}
        recent={[]}
        now={Date.parse("2026-02-06T11:00:00.000Z")}
      />,
      { wrapper: MemoryRouter },
    );
    expect(container).toBeEmptyDOMElement();
  });
});
