/** @vitest-environment jsdom */

import { readFileSync } from "node:fs";
import { fireEvent, render, screen, within } from "@testing-library/react";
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

let systems = [
  {
    slug: "writer-memory",
    memory_id: "id-writer-memory",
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
    memory_id: "id-legacy-research",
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
    memory_id: "id-global-handbook",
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
const allSystems = systems;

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
    systems = allSystems;
  });

  it("summarises primary, project and legacy memory without edit controls", () => {
    render(
      <MemoryRouter>
        <AgentMemoryAccess agentId="writer" />
        <LocationProbe />
      </MemoryRouter>,
    );

    expect(screen.getByText("Writer Memory")).toBeInTheDocument();
    expect(screen.getByText("Follows the agent")).toBeInTheDocument();
    expect(screen.getByText("Shared Research")).toBeInTheDocument();
    expect(screen.getByText("Use and update")).toBeInTheDocument();
    expect(screen.getByText("Global Handbook")).toBeInTheDocument();
    expect(screen.getByText("Legacy Research")).toBeInTheDocument();
    expect(screen.getByText("Kept for older setups")).toBeInTheDocument();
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
    expect(screen.queryByText("Projects are not available on this runtime.")).not.toBeInTheDocument();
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

    expect(screen.getByText("Projects are not available on this runtime.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Open Project Knowledge" })).not.toBeInTheDocument();
    expect(state.inspect).toHaveBeenCalledWith(
      expect.objectContaining({ project: "" }),
      { enabled: false },
    );
  });

  it("is one section on the page frame: an h2 with its count and one line, groups as h3, and no card inside a card", () => {
    const { container } = render(
      <MemoryRouter>
        <AgentMemoryAccess agentId="writer" />
      </MemoryRouter>,
    );

    const section = screen.getByTestId("agent-memory");
    const heading = within(section).getByRole("heading", { level: 2, name: "Memory" });
    const header = heading.closest("header")!;
    // Its own space, the global one, the project's and the older named one.
    expect(header.querySelector("[data-section-count]")).toHaveTextContent("4 Memory Spaces");
    expect(header).toHaveTextContent("The Memory Spaces this agent remembers with.");
    expect(within(section).getAllByRole("heading", { level: 3 }).map((h) => h.textContent)).toEqual([
      "Its own Memory Space",
      "Global Memory",
      "Project knowledge",
      "Older direct links",
    ]);
    // The section itself draws no surface, and no surface holds another.
    expect(section.className).not.toMatch(/bg-card|shadow-surface|border/);
    const surfaces = [...container.querySelectorAll(".shadow-surface, .bg-card, [class*='border-2'], .rounded-xl")];
    expect(surfaces.length).toBeGreaterThan(0);
    for (const surface of surfaces) {
      expect(surface.parentElement?.closest(".shadow-surface, .bg-card, .rounded-xl")).toBeNull();
    }
    // The old jargon is gone.
    expect(container).not.toHaveTextContent(/metadata|Effective memory scope|Compatibility only/i);
  });

  it("leaves out the older direct links when the agent has none", () => {
    systems = allSystems.filter((system) => (system as { slug: string }).slug !== "legacy-research");
    render(
      <MemoryRouter>
        <AgentMemoryAccess agentId="writer" />
      </MemoryRouter>,
    );

    expect(screen.queryByRole("heading", { name: "Older direct links" })).not.toBeInTheDocument();
    expect(screen.getByTestId("agent-memory").querySelector("[data-section-count]")).toHaveTextContent("3 Memory Spaces");
  });

  it("sits straight on the agent page, with no card around it", () => {
    const page = readFileSync("src/pages/AgentDetail.tsx", "utf8");
    expect(page).toMatch(/displaySettingsSubTab === "memory" && agentId && \(\s*<AgentMemoryAccess agentId=\{agentId\} \/>\s*\)/);
  });
});
