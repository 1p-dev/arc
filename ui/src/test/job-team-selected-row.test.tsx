/** @vitest-environment jsdom */
import { act, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";

// The job's Team view: the session open in the chat is marked in the list, as
// the sidebar marks the open chat (private-repo/1p/plans/ui-shell/ B23, the Active tone).
// The old marker was 10% of `--sidebar-primary`, which the shell made pale, so
// nothing showed which session was open (operator, 2026-10-13).

const mocks = vi.hoisted(() => ({
  api: {
    listJobSessions: vi.fn(async () => [
      { sessionKey: "agent:coordinator:job-1", agentId: "coordinator", kind: "coordinator" },
      { sessionKey: "agent:wanda:job-1-t1", agentId: "wanda", kind: "worker", taskId: "t1", taskTitle: "Haiku 3", taskStatus: "done" },
    ]),
    resolveSessionKey: vi.fn(async (key: string) => key),
    getChatHistory: vi.fn(async () => []),
  },
}));

vi.mock("@/gateway/jobsApi", () => ({ useJobsApi: () => mocks.api }));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
vi.mock("@/components/chat-artifacts/ChatArtifactWorkspace", () => ({ default: () => <div data-testid="chat" /> }));

import JobTeamPanel from "@/components/JobTeamPanel";

describe("the job's Team list", () => {
  it("marks the open session with the sidebar's Active row, and only that one", async () => {
    render(
      <MemoryRouter>
        <JobTeamPanel
          jobId="job-1"
          workspaces={[]}
          agentMap={new Map()}
          coordinatorAgentId="coordinator"
          runs={[{ id: "run-1", status: "done", createdAt: "2026-09-16T12:15:00Z" } as never]}
          tasks={[]}
          initialTaskId={null}
          initialSessionId={null}
        />
      </MemoryRouter>,
    );
    await act(async () => {});
    const wanda = (await screen.findByText("wanda")).closest("button")!;
    fireEvent.click(wanda);
    await act(async () => {});

    expect(wanda.getAttribute("aria-current")).toBe("true");
    expect(wanda.className).toContain("bg-sidebar-primary");
    expect(wanda.className).not.toContain("bg-sidebar-primary/10");
    const coordinator = screen.getByText("coordinator").closest("button")!;
    expect(coordinator.getAttribute("aria-current")).toBeNull();
    expect(coordinator.className).not.toMatch(/(^|\s)bg-sidebar-primary(\s|$)/);
  });
});
