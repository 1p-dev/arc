/** @vitest-environment jsdom */

/**
 * The scheduled-task form's model picker opens over the form's sheet, which has the body at pointer-events none. The
 * picker takes presses itself and leaves the body to the sheet, so nothing is left behind when the sheet goes first.
 */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

vi.mock("@/monitors/hooks", async (original) => ({
  ...(await original<typeof import("@/monitors/hooks")>()),
  useConnectedModels: () => ({ models: [], providers: [] }),
}));
vi.mock("@/gateway/jobsApi", async (original) => ({
  ...(await original<typeof import("@/gateway/jobsApi")>()),
  useProviderAccounts: () => ({ data: null }),
}));
vi.mock("@/hooks/useOperatorProviderOrder", () => ({ useOperatorProviderOrder: () => [] }));
vi.mock("@/components/projects/EntityProjectsTab", () => ({ EntityProjectsTab: () => null }));

import CronJobForm from "@/components/cron/CronJobForm";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { CronJob } from "@/components/cron/cron-utils";

const JOB: CronJob = {
  id: "job-1",
  name: "Morning briefing",
  enabled: true,
  createdAtMs: 1,
  updatedAtMs: 1,
  schedule: { kind: "cron", expr: "0 7 * * *" },
  sessionTarget: "isolated",
  wakeMode: "now",
  payload: { kind: "agentTurn", message: "Brief me" },
  state: {},
};
const AGENTS: [] = [];
const noop = () => {};

const form = (open: boolean) => (
  <TooltipProvider>
    <CronJobForm open={open} onClose={noop} onSubmit={vi.fn()} editingJob={JOB} agents={AGENTS} />
  </TooltipProvider>
);

afterEach(() => {
  cleanup();
  document.body.style.pointerEvents = "";
});

it("leaves the body usable when the form goes before its model picker, and takes presses over the form", () => {
  const { rerender } = render(form(true));
  expect(document.body.style.pointerEvents).toBe("none");
  fireEvent.click(screen.getByRole("button", { name: "Select model" }));
  const close = screen.getByLabelText("Close model picker");
  expect(close.closest(".pointer-events-auto")).not.toBeNull();
  expect(document.body.style.pointerEvents).toBe("none");

  rerender(form(false));
  fireEvent.click(screen.getByLabelText("Close model picker"));
  expect(screen.queryByLabelText("Close model picker")).toBeNull();
  expect(document.body.style.pointerEvents).toBe("");
});
