import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { SystemNoticeCard } from "@/components/assistant-ui/thread/cards";

/**
 * The coordinator side of a cancellation.
 *
 * When a job is cancelled, its coordinator is interrupted mid-turn so it cannot
 * carry on working the job. Without a card the chat simply stops mid-sentence
 * and reads as a crash, so the person is told plainly that work stopped and
 * why. The interrupt text itself is an instruction addressed to the agent and
 * must not be shown.
 */
describe("SystemNoticeCard job-cancelled-stop", () => {
  it("tells the person work stopped, and why", () => {
    render(
      <SystemNoticeCard
        system={{
          type: "job-cancelled-stop",
          severity: "info",
          data: {
            jobId: "job-1",
            jobTitle: "Shakedown Jobs Probe",
            reason: "The operator stopped it.",
          },
        }}
        text={
          'Job "Shakedown Jobs Probe" has been cancelled. Stop work on it now.\n' +
          "Do not add, retry or dispatch any further tasks"
        }
      />,
    );

    expect(screen.getByText('Stopped work on "Shakedown Jobs Probe"')).toBeInTheDocument();
    expect(screen.getByText(/The job was cancelled, so work stopped here/)).toBeInTheDocument();
    expect(screen.getByText(/The operator stopped it\./)).toBeInTheDocument();
    // The raw agent instruction is not shown to the person.
    expect(screen.queryByText(/Do not add, retry or dispatch/)).not.toBeInTheDocument();
  });

  it("still reads sensibly when no reason was recorded", () => {
    render(
      <SystemNoticeCard
        system={{
          type: "job-cancelled-stop",
          severity: "info",
          data: { jobId: "job-2" },
        }}
        text="Stop work now."
      />,
    );

    expect(screen.getByText('Stopped work on "this job"')).toBeInTheDocument();
    expect(screen.getByText("The job was cancelled, so work stopped here.")).toBeInTheDocument();
  });
});
