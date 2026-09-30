/** @vitest-environment jsdom */

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { GatewayContext } from "@/gateway/store";
import ProjectsPanel from "@/pages/backups/ProjectsPanel";

vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => ({
    selectedProjectId: "project-a",
    projects: [{ id: "project-a", name: "Project A" }],
    pinnedProjectIds: new Set(),
  }),
}));
vi.mock("@/hooks/useRecentProjects", () => ({ useRecentProjects: () => new Map() }));

const request = vi.fn();
const gateway = {
  status: "connected",
  request,
  onStatus: vi.fn(() => () => undefined),
};

beforeEach(() => {
  request.mockReset().mockImplementation(async (method: string) => {
    if (method === "backup.export.list") return { ok: true, payload: { items: [], nextCursor: null, total: 0 } };
    if (method === "backup.export.counts") return { ok: true, payload: { counts: { agent: 3, chat: 5000 } } };
    if (method === "backup.export.start") return { ok: true, payload: { exportId: "export-a", mode: "wholeSet" } };
    throw new Error(`Unexpected method: ${method}`);
  });
});

function renderPanel() {
  return render(
    <MemoryRouter>
      <GatewayContext.Provider value={gateway as never}>
        <ProjectsPanel />
      </GatewayContext.Provider>
    </MemoryRouter>,
  );
}

describe("Projects backup panel", () => {
  it("counts everything in scope with one call, never nine full lists", async () => {
    renderPanel();
    await waitFor(() => expect(screen.getByText(/3 in scope/)).toBeInTheDocument());
    expect(screen.getByText(/5000 in scope/)).toBeInTheDocument();
    const methods = request.mock.calls.map(([method]) => method);
    expect(methods.filter((method) => method === "backup.export.counts")).toHaveLength(1);
    expect(methods).not.toContain("backup.export.candidates");
    expect(request).toHaveBeenCalledWith("backup.export.counts", { scope: { kind: "project", projectId: "project-a" } });
  });

  it("lists only its own section's exports, from the server", async () => {
    renderPanel();
    await waitFor(() =>
      expect(request).toHaveBeenCalledWith("backup.export.list", { section: "projectBundle", cursor: undefined, limit: 20 }),
    );
  });

  it("starts a project bundle export with safe flags", async () => {
    renderPanel();
    fireEvent.click(screen.getByRole("button", { name: "Create Project bundle" }));
    await waitFor(() => expect(request).toHaveBeenCalledWith("backup.export.start", {
      scope: { kind: "project", projectId: "project-a" },
      selection: {
        projectSkills: "all",
        agents: "all",
        workspaces: "all",
        memorySystems: "all",
        flows: "all",
        jobs: "all",
        scheduledTasks: "all",
        contactLists: "all",
      },
      flags: {
        includeDependencies: true,
        includeWorkspaceFiles: false,
        includeSecrets: false,
        includeAgentSkills: false,
        skipOnError: true,
      },
    }));
  });
});
