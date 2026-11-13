/** @vitest-environment jsdom */

/**
 * The New job form asks for the delivery channel as soon as a template that announces is picked. Morning briefing, Nightly
 * report and Weekly digest start as Announce with no channel, and saving that is refused, on purpose: the operator used to
 * hear about it only then. The form now focuses the channel field and says "Choose where to send it." beside it, and leaves
 * the refusal as it is: nothing in the form blocks the save or changes what is sent.
 */

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TooltipProvider } from "@/components/ui/tooltip";
import { announceNeedsChannel, type CronJob } from "@/components/cron/cron-utils";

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
const prompt = () => screen.queryByText("Choose where to send it.");

describe("picking a template that announces with no channel", () => {
  it.each([/Morning briefing/, /Nightly report/, /Weekly digest/])(
    "focuses the channel field and says where to send it, for %s",
    async (label) => {
      renderNewJob();
      pick(label);

      await waitFor(() => expect(channelField()).toHaveFocus());
      expect(channelField().value).toBe("");
      expect(prompt()).toBeInTheDocument();
      // The prompt is the field's description, so it is read with it.
      expect(channelField().getAttribute("aria-describedby")).toBe(prompt()?.id);
      // It is a prompt, not an error: nothing is marked wrong yet.
      expect(prompt()?.className).not.toMatch(/destructive/);
    },
  );

  it("leaves the refusal on save as it is: the form still sends the job, announce with no channel", async () => {
    const onSubmit = renderNewJob();
    pick(/Morning briefing/);
    await waitFor(() => expect(channelField()).toHaveFocus());

    fireEvent.click(screen.getByRole("button", { name: "Create" }));

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    const payload = onSubmit.mock.calls[0]?.[0] as { delivery?: Record<string, unknown>; name?: string; payload?: { message?: string } };
    expect(payload.delivery).toEqual({ mode: "announce" });
    expect(payload.delivery).not.toHaveProperty("channel");
    // What the template delivers is unchanged.
    expect(payload.name).toBe("Morning briefing");
    expect(payload.payload?.message).toMatch(/^Give me a morning briefing\./);
    // And the form adds no refusal of its own: no field is marked as an error.
    expect(document.querySelector(".text-destructive")).toBeNull();
  });

  it("drops the prompt once a channel is typed, and sends it", async () => {
    const onSubmit = renderNewJob();
    pick(/Nightly report/);
    await waitFor(() => expect(channelField()).toHaveFocus());

    fireEvent.change(channelField(), { target: { value: "telegram" } });
    expect(prompt()).not.toBeInTheDocument();
    expect(channelField().hasAttribute("aria-describedby")).toBe(false);
    // Clearing it again is the person's choice: the prompt does not come back to nag.
    fireEvent.change(channelField(), { target: { value: "" } });
    expect(prompt()).not.toBeInTheDocument();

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

  it("reads \"Channel\", not \"(optional)\", for an announce, which is refused without one; the recipient stays optional", async () => {
    renderNewJob();
    pick(/Morning briefing/);
    await waitFor(() => expect(channelField()).toHaveFocus());

    expect(screen.getByLabelText("Channel")).toBe(channelField());
    expect(screen.queryByText("Channel (optional)")).not.toBeInTheDocument();
    // The recipient is the one field of the two that really is optional.
    expect(screen.getByLabelText("To (optional)")).toBeInTheDocument();
  });

  it("reads the same for a saved announce, with or without a channel", () => {
    renderSaved({ mode: "announce", channel: "telegram" });
    expect(screen.getByLabelText("Channel")).toHaveValue("telegram");
    expect(screen.queryByText("Channel (optional)")).not.toBeInTheDocument();
  });

  it("is on no other delivery: a webhook asks for its URL and a job with no delivery shows no channel", () => {
    // The channel field is part of Announce alone, so there is no mode in which a channel is optional to label as such.
    renderSaved({ mode: "webhook", to: "https://example.test/hook" });
    expect(screen.getByLabelText("Webhook URL")).toBeInTheDocument();
    expect(screen.queryByLabelText(/Channel/)).not.toBeInTheDocument();
    cleanup();

    renderSaved(undefined);
    expect(screen.queryByLabelText(/Channel/)).not.toBeInTheDocument();
  });
});

describe("a template or a job that is not asking for a channel", () => {
  it.each([/Periodic health check/, /One-shot reminder/])("shows no channel field, prompt or focus for %s", async (label) => {
    renderNewJob();
    pick(label);

    await waitFor(() => expect(screen.getByRole("button", { name: "Create" })).toBeInTheDocument());
    expect(screen.queryByLabelText(/^Channel/)).not.toBeInTheDocument();
    expect(prompt()).not.toBeInTheDocument();
  });

  it("asks nothing of a blank new job, which has no delivery", () => {
    renderNewJob();
    expect(screen.queryByLabelText(/^Channel/)).not.toBeInTheDocument();
    expect(prompt()).not.toBeInTheDocument();
  });

  it("asks nothing when a saved job is edited, even one that announces with no channel", () => {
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
    expect(prompt()).not.toBeInTheDocument();
  });
});

describe("which forms need a channel", () => {
  it("is an announce with no channel, or only blanks for one", () => {
    expect(announceNeedsChannel({ deliveryMode: "announce", deliveryChannel: "" })).toBe(true);
    expect(announceNeedsChannel({ deliveryMode: "announce", deliveryChannel: "   " })).toBe(true);
  });

  it("is not an announce that carries a channel, nor a delivery that is not an announce", () => {
    expect(announceNeedsChannel({ deliveryMode: "announce", deliveryChannel: "slack" })).toBe(false);
    expect(announceNeedsChannel({ deliveryMode: "none", deliveryChannel: "" })).toBe(false);
    expect(announceNeedsChannel({ deliveryMode: "webhook", deliveryChannel: "" })).toBe(false);
  });
});
