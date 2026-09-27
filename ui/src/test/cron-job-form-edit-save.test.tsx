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
import { formatWeekday, type CronJob, type CronSchedule } from "@/components/cron/cron-utils";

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

describe("a times job in the editor", () => {
  const weekdays = job({ kind: "times", times: ["08:00", "17:30"], days: ["mon", "tue", "wed", "thu", "fri"] });

  function timeInputs(): HTMLInputElement[] {
    return screen.getAllByLabelText(/^Time \d+$/) as HTMLInputElement[];
  }

  it("shows its times and days, and saves a rename without touching the schedule", async () => {
    const onSubmit = renderForm(weekdays);

    expect(screen.getByRole("tab", { name: "Times" }).getAttribute("aria-selected")).toBe("true");
    expect(timeInputs().map((input) => input.value)).toEqual(["08:00", "17:30"]);
    expect(screen.getByRole("button", { name: formatWeekday("mon") }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("button", { name: formatWeekday("sat") }).getAttribute("aria-pressed")).toBe("false");
    // A timezone of its own is absent, so the runtime's shows as the hint.
    expect((screen.getByLabelText("Timezone") as HTMLInputElement).placeholder).toBe("Europe/Malta");

    fireEvent.change(screen.getByPlaceholderText("e.g. Morning briefing"), { target: { value: "Check-in" } });
    fireEvent.click(screen.getByRole("button", { name: "Update" }));

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    const patch = onSubmit.mock.calls[0]?.[0];
    expect(patch).not.toHaveProperty("schedule");
    expect(patch?.name).toBe("Check-in");
  });

  it("saves an added time and a changed day as the new schedule", async () => {
    const onSubmit = renderForm(weekdays);

    fireEvent.click(screen.getByRole("button", { name: "Add time" }));
    const added = timeInputs()[2];
    expect(added?.value).toBe("18:00");
    fireEvent.change(added as HTMLInputElement, { target: { value: "12:15" } });
    fireEvent.click(screen.getByRole("button", { name: formatWeekday("fri") }));
    fireEvent.click(screen.getByRole("button", { name: "Update" }));

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0]?.[0]?.schedule).toEqual({
      kind: "times",
      times: ["08:00", "12:15", "17:30"],
      days: ["mon", "tue", "wed", "thu"],
    });
  });

  it("removes a time", async () => {
    const onSubmit = renderForm(weekdays);

    fireEvent.click(screen.getByRole("button", { name: "Remove time 1" }));
    expect(timeInputs().map((input) => input.value)).toEqual(["17:30"]);
    // The last time cannot be removed: a schedule needs one.
    expect((screen.getByRole("button", { name: "Remove time 1" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Update" }));

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0]?.[0]?.schedule).toEqual({
      kind: "times",
      times: ["17:30"],
      days: ["mon", "tue", "wed", "thu", "fri"],
    });
  });

  it("is copied with its times by Clone, and created", async () => {
    const onSubmit = vi.fn(async (_payload: Record<string, unknown>) => undefined);
    render(
      <TooltipProvider>
        <CronJobForm open onClose={vi.fn()} onSubmit={onSubmit} cloneSource={weekdays} agents={[]} />
      </TooltipProvider>,
    );

    expect(timeInputs().map((input) => input.value)).toEqual(["08:00", "17:30"]);
    fireEvent.click(screen.getByRole("button", { name: "Create" }));

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0]?.[0]).toMatchObject({
      name: "Copy of Morning briefing",
      schedule: weekdays.schedule,
    });
  });
});

describe("creating a job on the Times tab", () => {
  it("sends a times schedule with the browser's timezone", async () => {
    const onSubmit = vi.fn(async (_payload: Record<string, unknown>) => undefined);
    render(
      <TooltipProvider>
        <CronJobForm open onClose={vi.fn()} onSubmit={onSubmit} agents={[]} />
      </TooltipProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Or start blank" }));
    fireEvent.change(screen.getByPlaceholderText("e.g. Morning briefing"), { target: { value: "Check-in" } });
    fireEvent.change(screen.getByPlaceholderText("Give me a morning briefing..."), { target: { value: "Check in" } });
    fireEvent.mouseDown(screen.getByRole("tab", { name: "Times" }));
    fireEvent.change(screen.getAllByLabelText(/^Time \d+$/)[0] as HTMLInputElement, { target: { value: "07:45" } });
    fireEvent.click(screen.getByRole("button", { name: "Add time" }));
    fireEvent.click(screen.getByRole("button", { name: formatWeekday("sat") }));
    fireEvent.click(screen.getByRole("button", { name: formatWeekday("sun") }));
    fireEvent.click(screen.getByRole("button", { name: "Create" }));

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0]?.[0]).toMatchObject({
      name: "Check-in",
      schedule: {
        kind: "times",
        times: ["07:45", "08:00"],
        days: ["mon", "tue", "wed", "thu", "fri"],
        tz: Intl.DateTimeFormat().resolvedOptions().timeZone,
      },
    });
  });
});
