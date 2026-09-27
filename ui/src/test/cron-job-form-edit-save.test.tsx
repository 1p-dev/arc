/** @vitest-environment jsdom */

/**
 * The scheduled-task editor, opened on a saved job and saved: the patch it
 * sends leaves the schedule alone unless the operator changed it, an empty
 * timezone field shows the runtime's timezone without filling it in, and a
 * one-shot's time is in its date-time field.
 */

import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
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
  const monAndThu = job({
    kind: "times",
    rules: [
      { days: ["mon"], times: ["14:00", "16:00"] },
      { days: ["thu"], times: ["13:00", "20:00"] },
    ],
  });

  const rule = (n: number) => within(screen.getByRole("group", { name: `Rule ${n}` }));
  const timeValues = (n: number) =>
    (rule(n).getAllByLabelText(/^Time \d+$/) as HTMLInputElement[]).map((input) => input.value);
  const day = (n: number, weekday: Parameters<typeof formatWeekday>[0]) =>
    rule(n).getByRole("button", { name: formatWeekday(weekday) });

  it("shows one row per rule with its own days and times, and saves a rename without the schedule", async () => {
    const onSubmit = renderForm(monAndThu);

    expect(screen.getByRole("tab", { name: "Times" }).getAttribute("aria-selected")).toBe("true");
    expect(timeValues(1)).toEqual(["14:00", "16:00"]);
    expect(timeValues(2)).toEqual(["13:00", "20:00"]);
    expect(day(1, "mon").getAttribute("aria-pressed")).toBe("true");
    expect(day(1, "thu").getAttribute("aria-pressed")).toBe("false");
    expect(day(2, "thu").getAttribute("aria-pressed")).toBe("true");
    // No timezone of its own, so the runtime's shows as the hint.
    expect((screen.getByLabelText("Timezone") as HTMLInputElement).placeholder).toBe("Europe/Malta");

    fireEvent.change(screen.getByPlaceholderText("e.g. Morning briefing"), { target: { value: "Clinic" } });
    fireEvent.click(screen.getByRole("button", { name: "Update" }));

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    const patch = onSubmit.mock.calls[0]?.[0];
    expect(patch).not.toHaveProperty("schedule");
    expect(patch?.name).toBe("Clinic");
  });

  it("saves a time added to one rule and a day changed on the other as the new schedule", async () => {
    const onSubmit = renderForm(monAndThu);

    fireEvent.click(rule(1).getByRole("button", { name: "Add time" }));
    expect(timeValues(1)).toEqual(["14:00", "16:00", "17:00"]);
    fireEvent.change(rule(1).getAllByLabelText(/^Time \d+$/)[2] as HTMLInputElement, { target: { value: "09:15" } });
    fireEvent.click(day(2, "fri"));
    fireEvent.click(screen.getByRole("button", { name: "Update" }));

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0]?.[0]?.schedule).toEqual({
      kind: "times",
      rules: [
        { days: ["mon"], times: ["09:15", "14:00", "16:00"] },
        { days: ["thu", "fri"], times: ["13:00", "20:00"] },
      ],
    });
  });

  it("removes a time and a rule", async () => {
    const onSubmit = renderForm(monAndThu);

    fireEvent.click(rule(2).getByRole("button", { name: "Remove time 1" }));
    expect(timeValues(2)).toEqual(["20:00"]);
    // A rule's last time cannot be removed: a rule needs one.
    expect((rule(2).getByRole("button", { name: "Remove time 1" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(rule(1).getByRole("button", { name: "Remove rule 1" }));
    expect(screen.queryByRole("group", { name: "Rule 2" })).toBeNull();
    // The last rule cannot be removed either.
    expect((rule(1).getByRole("button", { name: "Remove rule 1" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Update" }));

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0]?.[0]?.schedule).toEqual({ kind: "times", rules: [{ days: ["thu"], times: ["20:00"] }] });
  });

  it("is copied with its rules by Clone, and created", async () => {
    const onSubmit = vi.fn(async (_payload: Record<string, unknown>) => undefined);
    render(
      <TooltipProvider>
        <CronJobForm open onClose={vi.fn()} onSubmit={onSubmit} cloneSource={monAndThu} agents={[]} />
      </TooltipProvider>,
    );

    expect(timeValues(2)).toEqual(["13:00", "20:00"]);
    fireEvent.click(screen.getByRole("button", { name: "Create" }));

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0]?.[0]).toMatchObject({
      name: "Copy of Morning briefing",
      schedule: monAndThu.schedule,
    });
  });
});

describe("creating a job on the Times tab", () => {
  it("sends two rules, each with its own days and times, in the browser's timezone", async () => {
    const onSubmit = vi.fn(async (_payload: Record<string, unknown>) => undefined);
    render(
      <TooltipProvider>
        <CronJobForm open onClose={vi.fn()} onSubmit={onSubmit} agents={[]} />
      </TooltipProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Or start blank" }));
    fireEvent.change(screen.getByPlaceholderText("e.g. Morning briefing"), { target: { value: "Clinic" } });
    fireEvent.change(screen.getByPlaceholderText("Give me a morning briefing..."), { target: { value: "Check in" } });
    fireEvent.mouseDown(screen.getByRole("tab", { name: "Times" }));

    const rule = (n: number) => within(screen.getByRole("group", { name: `Rule ${n}` }));
    // Rule 1 starts on every day: keep Monday only, at 14:00 and 16:00.
    for (const weekday of ["tue", "wed", "thu", "fri", "sat", "sun"] as const) {
      fireEvent.click(rule(1).getByRole("button", { name: formatWeekday(weekday) }));
    }
    fireEvent.change(rule(1).getByLabelText("Time 1"), { target: { value: "14:00" } });
    fireEvent.click(rule(1).getByRole("button", { name: "Add time" }));
    fireEvent.change(rule(1).getByLabelText("Time 2"), { target: { value: "16:00" } });

    // Rule 2: Thursday at 13:00 and 20:00.
    fireEvent.click(screen.getByRole("button", { name: "Add rule" }));
    fireEvent.click(rule(2).getByRole("button", { name: formatWeekday("thu") }));
    fireEvent.change(rule(2).getByLabelText("Time 1"), { target: { value: "13:00" } });
    fireEvent.click(rule(2).getByRole("button", { name: "Add time" }));
    fireEvent.change(rule(2).getByLabelText("Time 2"), { target: { value: "20:00" } });

    fireEvent.click(screen.getByRole("button", { name: "Create" }));

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0]?.[0]).toMatchObject({
      name: "Clinic",
      schedule: {
        kind: "times",
        rules: [
          { days: ["mon"], times: ["14:00", "16:00"] },
          { days: ["thu"], times: ["13:00", "20:00"] },
        ],
        tz: Intl.DateTimeFormat().resolvedOptions().timeZone,
      },
    });
  });

  it("will not save a rule with no day picked", async () => {
    const onSubmit = vi.fn(async (_payload: Record<string, unknown>) => undefined);
    render(
      <TooltipProvider>
        <CronJobForm open onClose={vi.fn()} onSubmit={onSubmit} agents={[]} />
      </TooltipProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Or start blank" }));
    fireEvent.change(screen.getByPlaceholderText("e.g. Morning briefing"), { target: { value: "Clinic" } });
    fireEvent.change(screen.getByPlaceholderText("Give me a morning briefing..."), { target: { value: "Check in" } });
    fireEvent.mouseDown(screen.getByRole("tab", { name: "Times" }));
    fireEvent.click(screen.getByRole("button", { name: "Add rule" }));
    fireEvent.click(screen.getByRole("button", { name: "Create" }));

    expect(await screen.findByText("Pick at least one day")).toBeTruthy();
    expect(onSubmit).not.toHaveBeenCalled();
  });
});
