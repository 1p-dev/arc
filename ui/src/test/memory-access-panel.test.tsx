/** @vitest-environment jsdom */

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  gateway: { request: vi.fn() },
  getGlobal: vi.fn(),
  setGlobal: vi.fn(),
  jobsApi: {
    getNamedWorkspace: vi.fn(),
    listNamedWorkspaces: vi.fn(),
    listRemotes: vi.fn(),
  },
  project: {
    enabled: true,
    ready: true,
    scopeProjectId: "project-a" as string | undefined,
    lastProjectId: "project-a",
  },
}));

vi.mock("@/contexts/ProjectContext", () => ({ useProject: () => state.project }));
vi.mock("@/gateway/jobsApi", () => ({ useJobsApi: () => state.jobsApi }));

vi.mock("@/monitors/memory-systems", async (importOriginal) => {
  const actual = await importOriginal<
    typeof import("@/monitors/memory-systems")
  >();
  return {
    ...actual,
    getGlobalMemoryAccess: state.getGlobal,
    setGlobalMemoryAccess: state.setGlobal,
  };
});

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

import { GatewayContext } from "@/gateway/store";
import { memorySystemMatchesProject } from "@/lib/memory-scope";
import { DEFAULT_PROJECT_ID } from "@/monitors/projects";
import { FilesTab, MemoryAccessPanel } from "@/pages/Memories";

const legacyAccess = {
  audience: "internal" as const,
  owners: ["writer"],
  agents: {
    "*": { r: true, w: false, s: false },
    legacy_writer: { r: true, w: true, s: true },
  },
};

beforeEach(() => {
  vi.clearAllMocks();
  state.getGlobal.mockResolvedValue({ enabled: false, linkPolicy: "use" });
  state.setGlobal.mockImplementation(
    async (_gateway, _slug, access: { enabled: boolean; linkPolicy: string }) =>
      access,
  );
  state.project = {
    enabled: true,
    ready: true,
    scopeProjectId: "project-a",
    lastProjectId: "project-a",
  };
  state.jobsApi.getNamedWorkspace.mockReset();
  state.jobsApi.listNamedWorkspaces.mockReset();
  state.jobsApi.listRemotes.mockReset();
});

describe("MemoryAccessPanel", () => {
  it("keeps a Global Memory visible outside its project links", () => {
    expect(
      memorySystemMatchesProject(
        {
          slug: "global-handbook",
          global_access: { enabled: true, linkPolicy: "use" },
        } as never,
        { "global-handbook": ["project-b"] },
        null,
        "project-a",
      ),
    ).toBe(true);
  });

  it("edits first-class Global Memory and leaves legacy ACL rows read-only", async () => {
    render(
      <GatewayContext.Provider value={state.gateway as never}>
        <MemoryAccessPanel
          slug="shared-research"
          initial={legacyAccess}
          audience="internal"
        />
      </GatewayContext.Provider>,
    );

    const globalSwitch = await screen.findByRole("switch", {
      name: "Available to all agents",
    });
    expect(screen.getByText("Legacy direct access")).toBeInTheDocument();
    expect(screen.getByText("Legacy search")).toBeInTheDocument();
    expect(screen.queryByLabelText(/Add agent/i)).not.toBeInTheDocument();
    expect(screen.getAllByRole("switch")).toHaveLength(1);

    fireEvent.click(globalSwitch);
    expect(
      screen.getByRole("radio", { name: /Read and search only/ }),
    ).toBeChecked();
    // Only the chosen row has an edge; the other keeps a clear one of the same width, so nothing moves.
    const rowOf = (name: RegExp) => screen.getByRole("radio", { name }).closest("label");
    expect(rowOf(/Read and search only/)).toHaveClass("border", "border-primary");
    expect(rowOf(/Read, search and update/)).toHaveClass("border", "border-transparent");
    fireEvent.click(
      screen.getByRole("radio", { name: /Read, search and update/ }),
    );

    const save = screen.getByRole("button", { name: "Save Global Memory" });
    expect(save).toBeDisabled();
    expect(
      screen.getByText("Global write access affects every agent"),
    ).toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("checkbox", {
        name: /I understand that every agent can update/i,
      }),
    );
    fireEvent.click(save);

    await waitFor(() =>
      expect(state.setGlobal).toHaveBeenCalledWith(
        state.gateway,
        "shared-research",
        { enabled: true, linkPolicy: "manage" },
        true,
      ),
    );
  });

  it("shows primary Memory as following its owner without loading Global access", () => {
    render(
      <GatewayContext.Provider value={state.gateway as never}>
        <MemoryAccessPanel
          slug="main-memory"
          initial={legacyAccess}
          audience="internal"
          spaceKind="agent"
          ownerAgentId="main"
        />
      </GatewayContext.Provider>,
    );

    expect(screen.getByText("Primary Memory")).toBeInTheDocument();
    expect(screen.getByText("Follows its agent")).toBeInTheDocument();
    expect(screen.getByText(/belongs to/)).toHaveTextContent(
      "This Memory Space belongs to main. It stays private to that agent and follows it between projects.",
    );
    expect(screen.queryByText("Global Memory")).not.toBeInTheDocument();
    expect(state.getGlobal).not.toHaveBeenCalled();
  });
});

describe("Memory files project scope", () => {
  it("shows the current-scope error instead of loading forever when no host workspace exists", async () => {
    state.jobsApi.listNamedWorkspaces.mockResolvedValue([]);
    state.jobsApi.listRemotes.mockResolvedValue([]);

    render(
      <FilesTab
        detail={{
          workspace_path: "/missing/workspace",
          system_root: "/missing/workspace/memory",
        } as never}
      />,
    );

    expect(await screen.findByText(/No registered workspace matches \/missing\/workspace/)).toBeInTheDocument();
    expect(screen.queryByText("Loading files…")).not.toBeInTheDocument();
    expect(state.jobsApi.listRemotes).toHaveBeenCalledWith(undefined, "project-a");
  });

  // Remotes are filtered by project ACCESS, so an absent id returns no
  // connection-backed remote at all rather than every one. A Projects-disabled
  // runtime has no scope to send, and sending nothing hid the operator's cloud
  // storage on this tab.
  it("names the concrete project for remotes when Projects are disabled", async () => {
    state.project = {
      enabled: false,
      ready: true,
      scopeProjectId: undefined,
      lastProjectId: DEFAULT_PROJECT_ID,
    };
    state.jobsApi.listNamedWorkspaces.mockResolvedValue([]);
    state.jobsApi.listRemotes.mockResolvedValue([]);

    render(
      <FilesTab
        detail={{
          workspace_path: "/missing/workspace",
          system_root: "/missing/workspace/memory",
        } as never}
      />,
    );

    await screen.findByText(/No registered workspace matches \/missing\/workspace/);
    expect(state.jobsApi.listRemotes).toHaveBeenCalledWith(
      undefined,
      DEFAULT_PROJECT_ID,
    );
  });
});
