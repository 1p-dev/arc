/** @vitest-environment jsdom */

/**
 * The channel on an announce is optional. Morning briefing, Nightly report and Weekly digest start as Announce with no
 * channel, and the runtime keeps such a job's results in its run history (or sends them to the creating chat), so the form
 * does not ask for one: it says "Results are kept in this task's run history" beside the field, and saves as it is.
 */

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TooltipProvider } from "@/components/ui/tooltip";
import { announceHasNoChannel, type CronJob } from "@/components/cron/cron-utils";

vi.mock("@/monitors/hooks", () => ({
  useConnectedModels: () => ({ models: [], providers: [] }),
}));
vi.mock("@/components/projects/EntityProjectsTab", () => ({ EntityProjectsTab: () => null }));

import CronJobForm from "@/components/cron/CronJobForm";

afterEach(cleanup);

function renderNewJob(onSubmit = vi.fn(async (_payload: Record<string, unknown>) => undefined)) {
  render(
    <TooltipProvider>
      <CronJobForm open onClose={vi.fn()} onSubmit={onSubmit} agents={[]} runtimeTimezone="Europe/Malta" />
    </TooltipProvider>,
  );
  return onSubmit;
}

const pick = (label: RegExp) => fireEvent.click(screen.getByRole("button", { name: label }));
const channelField = () => screen.getByLabelText(/^Channel/) as HTMLInputElement;
const note = () => screen.queryByText("Results are kept in this task's run history");

describe("picking a template that announces with no channel", () => {
  it.each([/Morning briefing/, /Nightly report/, /Weekly digest/])(
    "shows the run-history line and does not ask for a channel, for %s",
    async (label) => {
      renderNewJob();
      pick(label);

      await waitFor(() => expect(channelField()).toBeInTheDocument());
      expect(channelField().value).toBe("");
      expect(channelField()).not.toHaveFocus();
      expect(note()).toBeInTheDocument();
      // The line is the field's description, so it is read with it.
      expect(channelField().getAttribute("aria-describedby")).toBe(note()?.id);
      expect(screen.queryByText("Choose where to send it.")).not.toBeInTheDocument();
    },
  );

  it("saves with no channel: the job is sent as an announce with no channel", async () => {
    const onSubmit = renderNewJob();
    pick(/Morning briefing/);
    await waitFor(() => expect(channelField()).toBeInTheDocument());

    fireEvent.click(screen.getByRole("button", { name: "Create" }));

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    const payload = onSubmit.mock.calls[0]?.[0] as { delivery?: Record<string, unknown>; name?: string; payload?: { message?: string } };
    expect(payload.delivery).toEqual({ mode: "announce" });
    expect(payload.delivery).not.toHaveProperty("channel");
    expect(payload.name).toBe("Morning briefing");
    expect(payload.payload?.message).toMatch(/^Give me a morning briefing\./);
    // No field is marked as an error.
    expect(document.querySelector(".text-destructive")).toBeNull();
  });

  it("drops the line once a channel is typed, brings it back when it is cleared, and sends an explicit channel as before", async () => {
    const onSubmit = renderNewJob();
    pick(/Nightly report/);
    await waitFor(() => expect(channelField()).toBeInTheDocument());

    fireEvent.change(channelField(), { target: { value: "telegram" } });
    expect(note()).not.toBeInTheDocument();
    expect(channelField().hasAttribute("aria-describedby")).toBe(false);
    fireEvent.change(channelField(), { target: { value: "" } });
    expect(note()).toBeInTheDocument();

    fireEvent.change(channelField(), { target: { value: "telegram" } });
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect((onSubmit.mock.calls[0]?.[0] as { delivery?: Record<string, unknown> }).delivery).toMatchObject({
      mode: "announce",
      channel: "telegram",
    });
  });
});

describe("the channel field's label", () => {
  const saved = (delivery: CronJob["delivery"]): CronJob => ({
    id: "job-2",
    name: "Morning briefing",
    enabled: true,
    createdAtMs: 1,
    updatedAtMs: 1,
    schedule: { kind: "cron", expr: "0 7 * * *" },
    sessionTarget: "isolated",
    wakeMode: "now",
    payload: { kind: "agentTurn", message: "Brief me" },
    delivery,
    state: {},
  });
  const renderSaved = (delivery: CronJob["delivery"]) =>
    render(
      <TooltipProvider>
        <CronJobForm open onClose={vi.fn()} onSubmit={vi.fn()} editingJob={saved(delivery)} agents={[]} runtimeTimezone="Europe/Malta" />
      </TooltipProvider>,
    );

  it("reads \"Channel (optional)\" for an announce, as does the recipient", async () => {
    renderNewJob();
    pick(/Morning briefing/);
    await waitFor(() => expect(channelField()).toBeInTheDocument());

    expect(screen.getByLabelText("Channel (optional)")).toBe(channelField());
    expect(screen.getByLabelText("To (optional)")).toBeInTheDocument();
  });

  it("reads the same for a saved announce, and shows the run-history line only while it has no channel", () => {
    renderSaved({ mode: "announce", channel: "telegram" });
    expect(screen.getByLabelText("Channel (optional)")).toHaveValue("telegram");
    expect(note()).not.toBeInTheDocument();
    cleanup();

    renderSaved({ mode: "announce" });
    expect(note()).toBeInTheDocument();
  });

  it("is on no other delivery: a webhook asks for its URL and a job with no delivery shows no channel", () => {
    // The channel field is part of Announce alone.
    renderSaved({ mode: "webhook", to: "https://example.test/hook" });
    expect(screen.getByLabelText("Webhook URL")).toBeInTheDocument();
    expect(screen.queryByLabelText(/Channel/)).not.toBeInTheDocument();
    cleanup();

    renderSaved(undefined);
    expect(screen.queryByLabelText(/Channel/)).not.toBeInTheDocument();
  });
});

describe("a template or a job that is not asking for a channel", () => {
  it.each([/Periodic health check/, /One-shot reminder/])("shows no channel field or run-history line for %s", async (label) => {
    renderNewJob();
    pick(label);

    await waitFor(() => expect(screen.getByRole("button", { name: "Create" })).toBeInTheDocument());
    expect(screen.queryByLabelText(/^Channel/)).not.toBeInTheDocument();
    expect(note()).not.toBeInTheDocument();
  });

  it("asks nothing of a blank new job, which has no delivery", () => {
    renderNewJob();
    expect(screen.queryByLabelText(/^Channel/)).not.toBeInTheDocument();
    expect(note()).not.toBeInTheDocument();
  });

  it("does not focus the channel when a saved job is edited, and says where an announce with no channel keeps its results", () => {
    const saved: CronJob = {
      id: "job-1",
      name: "Morning briefing",
      enabled: true,
      createdAtMs: 1,
      updatedAtMs: 1,
      schedule: { kind: "cron", expr: "0 7 * * *" },
      sessionTarget: "isolated",
      wakeMode: "now",
      payload: { kind: "agentTurn", message: "Brief me" },
      delivery: { mode: "announce" },
      state: {},
    };
    render(
      <TooltipProvider>
        <CronJobForm open onClose={vi.fn()} onSubmit={vi.fn()} editingJob={saved} agents={[]} runtimeTimezone="Europe/Malta" />
      </TooltipProvider>,
    );
    expect(channelField()).not.toHaveFocus();
    // It says where the results go, as it does for any announce with no channel.
    expect(note()).toBeInTheDocument();
  });
});

describe("which forms announce with no channel", () => {
  it("is an announce with no channel, or only blanks for one", () => {
    expect(announceHasNoChannel({ deliveryMode: "announce", deliveryChannel: "" })).toBe(true);
    expect(announceHasNoChannel({ deliveryMode: "announce", deliveryChannel: "   " })).toBe(true);
  });

  it("is not an announce that carries a channel, nor a delivery that is not an announce", () => {
    expect(announceHasNoChannel({ deliveryMode: "announce", deliveryChannel: "slack" })).toBe(false);
    expect(announceHasNoChannel({ deliveryMode: "none", deliveryChannel: "" })).toBe(false);
    expect(announceHasNoChannel({ deliveryMode: "webhook", deliveryChannel: "" })).toBe(false);
  });
});
