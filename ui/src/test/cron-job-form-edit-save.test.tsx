/** @vitest-environment jsdom */

/**
 * The scheduled-task editor, opened on a saved job and saved: the patch it
 * sends leaves the schedule alone unless the operator changed it, an empty
 * timezone field shows the runtime's timezone without filling it in, and a
 * one-shot's time is in its date-time field.
 */

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { TooltipProvider } from "@/components/ui/tooltip";
import type { CronJob, CronSchedule } from "@/components/cron/cron-utils";

vi.mock("@/monitors/hooks", () => ({
  useConnectedModels: () => ({ models: [], providers: [] }),
}));
vi.mock("@/components/projects/EntityProjectsTab", () => ({ EntityProjectsTab: () => null }));

import CronJobForm from "@/components/cron/CronJobForm";

function job(schedule: CronSchedule): CronJob {
  return {
    id: "job-1",
    name: "Morning briefing",
    enabled: true,
    createdAtMs: 1,
    updatedAtMs: 1,
    schedule,
    sessionTarget: "isolated",
    wakeMode: "now",
    payload: { kind: "agentTurn", message: "Brief me" },
    state: {},
  };
}

function renderForm(editingJob: CronJob, onSubmit = vi.fn(async (_payload: Record<string, unknown>) => undefined)) {
  render(
    <TooltipProvider>
      <CronJobForm
        open
        onClose={vi.fn()}
        onSubmit={onSubmit}
        editingJob={editingJob}
        agents={[]}
        runtimeTimezone="Europe/Malta"
      />
    </TooltipProvider>,
  );
  return onSubmit;
}

describe("editing a scheduled task", () => {
  it("saves a cron job with no timezone without adding one, and shows the runtime's as a hint", async () => {
    const onSubmit = renderForm(job({ kind: "cron", expr: "0 7 * * *" }));

    const timezone = screen.getByLabelText("Timezone") as HTMLInputElement;
    expect(timezone.value).toBe("");
    expect(timezone.placeholder).toBe("Europe/Malta");

    fireEvent.click(screen.getByRole("button", { name: "Update" }));

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    const patch = onSubmit.mock.calls[0]?.[0];
    expect(patch).not.toHaveProperty("schedule");
    expect(patch?.name).toBe("Morning briefing");
  });

  it("shows a one-shot's stored time in its date-time field", () => {
    const at = new Date(2026, 9, 3, 7, 30).toISOString();
    const { container } = render(
      <TooltipProvider>
        <CronJobForm open onClose={vi.fn()} onSubmit={vi.fn()} editingJob={job({ kind: "at", at })} agents={[]} />
      </TooltipProvider>,
    );
    const input = (container.ownerDocument.querySelector('input[type="datetime-local"]') ??
      null) as HTMLInputElement | null;
    expect(input?.value).toBe("2026-10-03T07:30");
  });
});

describe("copying a scheduled task", () => {
  it("opens as a new job named as a copy, with the original's schedule, and creates it", async () => {
    const source = job({ kind: "cron", expr: "0 7 * * 1-5", tz: "Europe/Malta" });
    const onSubmit = vi.fn(async (_payload: Record<string, unknown>) => undefined);
    render(
      <TooltipProvider>
        <CronJobForm open onClose={vi.fn()} onSubmit={onSubmit} cloneSource={source} agents={[]} />
      </TooltipProvider>,
    );

    expect((screen.getByPlaceholderText("e.g. Morning briefing") as HTMLInputElement).value).toBe(
      "Copy of Morning briefing",
    );
    expect(screen.queryByRole("button", { name: "Update" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Create" }));

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0]?.[0]).toMatchObject({
      name: "Copy of Morning briefing",
      schedule: { kind: "cron", expr: "0 7 * * 1-5", tz: "Europe/Malta" },
      sessionTarget: "isolated",
      payload: { kind: "agentTurn", message: "Brief me" },
      enabled: true,
    });
    expect(onSubmit.mock.calls[0]?.[0]).not.toHaveProperty("id");
  });
});
