import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * A run's Start on a job's Tasks board. When the runtime refuses the start,
 * the person is shown the runtime's own sentence in the error toast; before,
 * the button stopped spinning and nothing else happened.
 */

const mocks = vi.hoisted(() => ({
  startRun: vi.fn(),
  resolveSessionKey: vi.fn(async (key: string) => key),
  refresh: vi.fn(),
  toastError: vi.fn(),
}));

vi.mock("sonner", async (importOriginal) => {
  const actual = await importOriginal<typeof import("sonner")>();
  return { ...actual, toast: Object.assign(vi.fn(), actual.toast, { error: mocks.toastError }) };
});

vi.mock("@/gateway/jobsApi", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/gateway/jobsApi")>();
  const T0 = "2026-12-16T09:00:00.000Z";
  const job = {
    id: "job-1",
    title: "Refresh the docs site",
    description: "Bring the getting-started pages up to date.",
    status: "active",
    createdAt: T0,
    updatedAt: T0,
    workspaces: [],
    team: {
      coordinator: { agentId: "coordinator", role: "coordinator", mode: "normal" },
      members: [],
      config: { planApproval: false },
    },
    runs: ["run-1"],
  };
  const runs = [
    { id: "run-1", jobId: "job-1", instruction: "Review and publish", createdAt: T0, status: "planned", tasks: ["task-1"], dependsOn: [], order: 1 },
  ];
  const tasks = [
    { id: "task-1", jobId: "job-1", runId: "run-1", title: "Check every link", description: "Check every link", status: "pending", dependsOn: [], createdBy: "coordinator", createdAt: T0 },
  ];
  const api = {
    startRun: mocks.startRun,
    resolveSessionKey: mocks.resolveSessionKey,
  };
  return {
    ...actual,
    useJobsApi: () => api,
    useJobDetail: () => ({ job, tasks, messages: [], runs, loading: false, refresh: mocks.refresh }),
    useJobActivities: () => ({ activities: [], refresh: vi.fn() }),
  };
});

vi.mock("@/contexts/ProjectContext", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/contexts/ProjectContext")>()),
  useProject: () => ({ enabled: false, ready: true, allProjects: false, projects: [] }),
}));

vi.mock("@/monitors/hooks", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/monitors/hooks")>()),
  useAgentsMonitor: () => ({ data: { agents: [] } }),
}));

vi.mock("@/site-assist/SiteAssistContext", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/site-assist/SiteAssistContext")>()),
  useAssistDefinition: () => {},
}));

import Jobs from "@/pages/Jobs";

function renderTasksTab() {
  render(
    <MemoryRouter initialEntries={["/jobs/job-1/tasks"]}>
      <Routes>
        <Route path="/jobs/:jobId/*" element={<Jobs />} />
        <Route path="/" element={<div>chat page</div>} />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  mocks.startRun.mockReset();
  mocks.toastError.mockReset();
  mocks.refresh.mockReset();
});

describe("Jobs: starting a run", () => {
  it("shows the runtime's refusal in the error toast and stays on the page", async () => {
    const refusal = "Couldn't read this job's project, so it didn't start. Try again in a moment.";
    mocks.startRun.mockResolvedValue({ ok: false, error: { code: "UNAVAILABLE", message: refusal } });
    renderTasksTab();

    fireEvent.click(await screen.findByRole("button", { name: "Start" }));

    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith(refusal));
    expect(mocks.startRun).toHaveBeenCalledWith("job-1", "run-1");
    // The button is back for another try, and nothing navigated away.
    expect(await screen.findByRole("button", { name: "Start" })).toBeEnabled();
    expect(screen.queryByText("chat page")).not.toBeInTheDocument();
  });

  it("says the run didn't start when a refusal carries no message", async () => {
    mocks.startRun.mockResolvedValue({ ok: false });
    renderTasksTab();

    fireEvent.click(await screen.findByRole("button", { name: "Start" }));

    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith("This run didn't start."));
  });

  it("shows no error toast when the run starts", async () => {
    mocks.startRun.mockResolvedValue({ ok: true, payload: { sessionKey: "agent:coordinator:job:run-1" } });
    renderTasksTab();

    fireEvent.click(await screen.findByRole("button", { name: "Start" }));

    expect(await screen.findByText("chat page")).toBeInTheDocument();
    expect(mocks.toastError).not.toHaveBeenCalled();
  });
});
