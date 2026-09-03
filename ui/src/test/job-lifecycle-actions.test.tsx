/** @vitest-environment jsdom */

// The job page's actions menu offered Archive and Delete only, so stopping,
// resuming or closing a job meant asking for it in chat. It now offers Stop,
// Resume and Close, each shown only in the state the runtime will accept it.
// These assertions pin both halves of that: which control appears in which
// state, and that clicking one makes the call it claims to make.

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => ({ enabled: false, projects: [] }),
}));
vi.mock("@/hooks/useProjectLinks", () => ({
  useProjectLinks: () => null,
}));

import { JobDetailsPanel } from "@/components/JobDotsMenu";
import { jobActionAvailability } from "@/lib/jobState";
import type { JobSummary } from "@/gateway/jobsApi";

function job(over: Partial<JobSummary> = {}): JobSummary {
  return {
    id: "job-1",
    title: "Ship the thing",
    description: "",
    status: "active",
    createdAt: "2026-09-01T09:00:00.000Z",
    updatedAt: "2026-09-01T09:00:00.000Z",
    workspaces: [],
    team: {
      coordinator: { agentId: "coordinator", role: "coordinator" },
      members: [],
      config: {},
    },
    ...over,
  } as JobSummary;
}

describe("job action availability", () => {
  it("lets an active job be stopped or closed, but not resumed", () => {
    expect(jobActionAvailability(job({ status: "active" }))).toEqual({
      canStop: true,
      canResume: false,
      canClose: true,
    });
  });

  it("lets a cancelled job be resumed, and nothing else", () => {
    expect(jobActionAvailability(job({ status: "cancelled" }))).toEqual({
      canStop: false,
      canResume: true,
      canClose: false,
    });
  });

  it("lets a job the orchestrator parked for attention be resumed while it is still live", () => {
    const parked = job({
      status: "active",
      orchestrator: { needsOperatorAt: "2026-09-01T10:00:00.000Z" },
    } as Partial<JobSummary>);
    expect(jobActionAvailability(parked)).toMatchObject({ canStop: true, canResume: true });
  });

  it("does not offer Resume for a job waiting on an operator answer", () => {
    // The runtime refuses this one with pending_review: the question needs
    // answering, not a resume. Better to hide the control than to let the
    // operator find out by clicking it.
    const awaiting = job({
      status: "cancelled",
      orchestrator: { pendingReview: { summary: "Which account?" } },
    } as Partial<JobSummary>);
    expect(jobActionAvailability(awaiting).canResume).toBe(false);
  });

  it("offers nothing on a completed or archived job", () => {
    expect(jobActionAvailability(job({ status: "completed" }))).toEqual({
      canStop: false,
      canResume: false,
      canClose: false,
    });
    expect(jobActionAvailability(job({ status: "archived" }))).toEqual({
      canStop: false,
      canResume: false,
      canClose: false,
    });
  });
});

describe("job actions menu", () => {
  const onStop = vi.fn();
  const onResume = vi.fn();
  const onCloseJob = vi.fn();

  beforeEach(() => {
    onStop.mockReset();
    onResume.mockReset();
    onCloseJob.mockReset();
  });

  function panel(summary: JobSummary) {
    return render(
      <JobDetailsPanel
        job={summary}
        onStop={onStop}
        onResume={onResume}
        onCloseJob={onCloseJob}
      />,
    );
  }

  it("shows Stop and Close on a live job, and hides Resume", () => {
    panel(job({ status: "active" }));

    expect(screen.getByRole("button", { name: "Stop job" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Close job" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Resume job" })).toBeNull();
  });

  it("shows Resume on a stopped job, and hides Stop and Close", () => {
    panel(job({ status: "cancelled" }));

    expect(screen.getByRole("button", { name: "Resume job" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Stop job" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Close job" })).toBeNull();
  });

  it("shows none of the three on a completed job", () => {
    panel(job({ status: "completed" }));

    expect(screen.queryByRole("button", { name: "Stop job" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Resume job" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Close job" })).toBeNull();
  });

  it("runs the action the clicked control names", async () => {
    const { unmount } = panel(job({ status: "active" }));
    fireEvent.click(screen.getByRole("button", { name: "Stop job" }));
    await waitFor(() => expect(onStop).toHaveBeenCalledTimes(1));
    expect(onResume).not.toHaveBeenCalled();
    expect(onCloseJob).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Close job" }));
    await waitFor(() => expect(onCloseJob).toHaveBeenCalledTimes(1));
    unmount();

    panel(job({ status: "cancelled" }));
    fireEvent.click(screen.getByRole("button", { name: "Resume job" }));
    await waitFor(() => expect(onResume).toHaveBeenCalledTimes(1));
  });

  it("keeps the other actions disabled while one is in flight", async () => {
    let release: () => void = () => {};
    onStop.mockImplementation(() => new Promise<void>((resolve) => { release = resolve; }));

    panel(job({ status: "active" }));
    fireEvent.click(screen.getByRole("button", { name: "Stop job" }));

    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Close job" })).toBeDisabled(),
    );
    expect(screen.getByRole("button", { name: "Stop job" })).toBeDisabled();

    release();
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Close job" })).not.toBeDisabled(),
    );
  });
});
