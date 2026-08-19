/** @vitest-environment jsdom */

import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  project: {
    enabled: true,
    ready: true,
    allProjects: false,
    scopeProjectId: "project-a" as string | undefined,
    selectedProject: { id: "project-a", name: "Client Launch" } as {
      id: string;
      name: string;
    } | null,
  },
  inspect: vi.fn(),
}));

const systems = [
  {
    slug: "writer-memory",
    title: "Writer Memory",
    summary: "Primary notes",
    audience: "internal" as const,
    space_kind: "agent" as const,
    owner_agent_id: "writer",
    access_json: {
      audience: "internal" as const,
      owners: ["writer"],
      agents: { writer: { r: true, w: true, s: true } },
    },
  },
  {
    slug: "legacy-research",
    title: "Legacy Research",
    summary: null,
    audience: "internal" as const,
    space_kind: "shared" as const,
    owner_agent_id: null,
    access_json: {
      audience: "internal" as const,
      owners: [],
      agents: { writer: { r: true, w: false, s: true } },
    },
  },
  {
    slug: "global-handbook",
    title: "Global Handbook",
    summary: null,
    audience: "internal" as const,
    space_kind: "shared" as const,
    owner_agent_id: null,
    global_access: { enabled: true, linkPolicy: "use" as const },
    access_json: {
      audience: "internal" as const,
      owners: [],
      agents: {},
    },
  },
] as never[];

vi.mock("@/monitors/hooks", () => ({
  useMemorySystemList: () => systems,
}));

vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => state.project,
}));

vi.mock("@/gateway/contextConnectionsApi", () => ({
  useContextConnectionsInspect: (request: unknown, options: unknown) => {
    state.inspect(request, options);
    return {
      data: {
        pages: [
          {
            total: 1,
            items: [
              {
                entityType: "memory",
                id: "shared-research",
                name: "Shared Research",
                linked: true,
                linkPolicy: "manage",
              },
            ],
          },
        ],
      },
      isPending: false,
      isError: false,
    };
  },
}));

import { AgentMemoryAccess } from "@/components/agent-memory/AgentMemoryAccess";

function LocationProbe() {
  const location = useLocation();
  return <output aria-label="Current route">{location.pathname}</output>;
}

describe("AgentMemoryAccess", () => {
  beforeEach(() => {
    state.project.enabled = true;
    state.project.ready = true;
    state.project.allProjects = false;
    state.project.scopeProjectId = "project-a";
    state.project.selectedProject = { id: "project-a", name: "Client Launch" };
    state.inspect.mockClear();
  });

  it("summarises primary, project and legacy memory without edit controls", () => {
    render(
      <MemoryRouter>
        <AgentMemoryAccess agentId="writer" />
        <LocationProbe />
      </MemoryRouter>,
    );

    expect(screen.getByText("Writer Memory")).toBeInTheDocument();
    expect(screen.getByText("Follows agent")).toBeInTheDocument();
    expect(screen.getByText("Shared Research")).toBeInTheDocument();
    expect(screen.getByText("Use and update")).toBeInTheDocument();
    expect(screen.getByText("Global Handbook")).toBeInTheDocument();
    expect(screen.getByText("Legacy Research")).toBeInTheDocument();
    expect(screen.getByText("Compatibility only")).toBeInTheDocument();
    expect(screen.getByText("Search")).toBeInTheDocument();
    expect(screen.queryByRole("switch")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Add/i })).not.toBeInTheDocument();

    fireEvent.click(
      screen.getByRole("button", { name: "Open Project Knowledge" }),
    );
    expect(screen.getByLabelText("Current route")).toHaveTextContent(
      "/project/knowledge",
    );
    expect(state.inspect).toHaveBeenCalledWith(
      expect.objectContaining({ project: "project-a" }),
      { enabled: true },
    );
  });

  it("does not expose the hidden last project's knowledge in All projects", () => {
    state.project.allProjects = true;
    state.project.scopeProjectId = undefined;
    state.project.selectedProject = null;

    render(
      <MemoryRouter>
        <AgentMemoryAccess agentId="writer" />
      </MemoryRouter>,
    );

    expect(screen.getByText("Writer Memory")).toBeInTheDocument();
    expect(screen.getByText("Global Handbook")).toBeInTheDocument();
    expect(screen.queryByText("Project knowledge")).not.toBeInTheDocument();
    expect(screen.queryByText("Shared Research")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Open Project Knowledge" })).not.toBeInTheDocument();
    expect(state.inspect).toHaveBeenCalledWith(
      expect.objectContaining({ project: "" }),
      { enabled: false },
    );
  });

  it("does not query or paint project knowledge while scope is unresolved", () => {
    state.project.enabled = false;
    state.project.ready = false;
    state.project.scopeProjectId = undefined;
    state.project.selectedProject = null;

    render(
      <MemoryRouter>
        <AgentMemoryAccess agentId="writer" />
      </MemoryRouter>,
    );

    expect(screen.queryByText("Project knowledge")).not.toBeInTheDocument();
    expect(screen.queryByText("Projects are not available on this gateway.")).not.toBeInTheDocument();
    expect(screen.queryByText("Shared Research")).not.toBeInTheDocument();
    expect(state.inspect).toHaveBeenCalledWith(
      expect.objectContaining({ project: "" }),
      { enabled: false },
    );
  });

  it("retains the legacy Projects-disabled explanation without a project query", () => {
    state.project.enabled = false;
    state.project.scopeProjectId = undefined;
    state.project.selectedProject = null;

    render(
      <MemoryRouter>
        <AgentMemoryAccess agentId="writer" />
      </MemoryRouter>,
    );

    expect(screen.getByText("Projects are not available on this gateway.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Open Project Knowledge" })).not.toBeInTheDocument();
    expect(state.inspect).toHaveBeenCalledWith(
      expect.objectContaining({ project: "" }),
      { enabled: false },
    );
  });
});
