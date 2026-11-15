/** @vitest-environment jsdom */

/**
 * A job an agent made in a web chat posts each answer back into that chat
 * (delivery "chat"). The form shows it as "This chat (<title>)" and can switch
 * it to no delivery or a channel; a job made on the Scheduled Tasks page has no
 * chat, so it is never offered there. The job's page names the chat and links
 * to it.
 */

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TooltipProvider } from "@/components/ui/tooltip";
import {
  chatDeliveryTarget,
  cloneJobToFormState,
  formToUpdatePatch,
  jobToFormState,
  type CronJob,
} from "@/components/cron/cron-utils";
import { deliveryWords } from "@/components/cron/scheduled-model";

vi.mock("@/monitors/hooks", () => ({
  useConnectedModels: () => ({ models: [], providers: [] }),
}));
vi.mock("@/components/projects/EntityProjectsTab", () => ({ EntityProjectsTab: () => null }));
vi.mock("@/gateway/sessionIndexReadCache", () => ({
  useSessionIndexEntry: (sessionKey: string | null) =>
    sessionKey === "agent:main:aa:chat-1" ? { sessionKey, title: "Weekly planning", pinLabel: null } : null,
}));

import CronJobForm from "@/components/cron/CronJobForm";
import { ChatDeliveryWords } from "@/components/cron/ChatDeliveryTitle";

const CHAT_KEY = "agent:main:aa:chat-1";

afterEach(cleanup);

function job(overrides: Partial<CronJob> = {}): CronJob {
  return {
    id: "job-1",
    name: "Monday summary",
    enabled: true,
    createdAtMs: 1,
    updatedAtMs: 1,
    schedule: { kind: "cron", expr: "0 9 * * 1" },
    sessionTarget: "isolated",
    sessionKey: CHAT_KEY,
    wakeMode: "now",
    payload: { kind: "agentTurn", message: "Summarise the week" },
    delivery: { mode: "chat", sessionKey: CHAT_KEY },
    state: {},
    ...overrides,
  };
}

function renderForm(editingJob: CronJob | null, onSubmit = vi.fn(async (_payload: Record<string, unknown>) => undefined)) {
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

describe("a job that posts into the chat it was made in, in the form", () => {
  it("says the answers go into that chat, by its title, and saves the mode with no channel or key", async () => {
    const onSubmit = renderForm(job());

    expect(screen.getByTestId("cron-chat-delivery-note").textContent).toBe(
      "Each answer is posted into Weekly planning as the agent's message. It starts no turn there.",
    );

    fireEvent.click(screen.getByRole("button", { name: "Update" }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0]?.[0]?.delivery).toEqual({ mode: "chat" });
  });

  it("switched to no delivery, sends that, so the job stops posting", () => {
    const form = { ...jobToFormState(job()), deliveryMode: "none" as const };
    expect(formToUpdatePatch(form, job()).delivery).toEqual({ mode: "none" });
  });

  it("switched to a channel, sends the channel and drops the chat", () => {
    const form = {
      ...jobToFormState(job()),
      deliveryMode: "announce" as const,
      deliveryChannel: "telegram",
      deliveryTo: "42",
    };
    expect(formToUpdatePatch(form, job()).delivery).toEqual({ mode: "announce", channel: "telegram", to: "42" });
  });
});

describe("where This chat is offered", () => {
  it("for a job an agent made in a chat, even one keeping its answers in its run history", () => {
    expect(chatDeliveryTarget(job({ delivery: { mode: "none" } }))).toBe(CHAT_KEY);
  });

  it("never for a job made on this page, a job bound to its chat, or a copy", () => {
    expect(chatDeliveryTarget(null)).toBeUndefined();
    expect(chatDeliveryTarget(job({ sessionKey: undefined, delivery: { mode: "none" } }))).toBeUndefined();
    expect(chatDeliveryTarget(job({ sessionTarget: `session:${CHAT_KEY}` }))).toBeUndefined();
    expect(cloneJobToFormState(job()).deliveryMode).toBe("none");
  });

  it("does not show the chat line on a new job", () => {
    renderForm(null);
    expect(screen.queryByTestId("cron-chat-delivery-note")).toBeNull();
  });
});

describe("a job that posts into its chat, on its page", () => {
  it("names the chat and links to it", () => {
    render(
      <MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
        <ChatDeliveryWords sessionKey={CHAT_KEY} />
      </MemoryRouter>,
    );
    expect(screen.getByTestId("cron-chat-delivery").textContent).toBe("Posted into its chat, Weekly planning");
    expect(screen.getByRole("link", { name: "Weekly planning" }).getAttribute("href")).toMatch(/chat-1/);
    expect(deliveryWords(job())).toBe("Posted into the chat it was made in");
  });
});
