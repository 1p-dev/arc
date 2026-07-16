/** @vitest-environment jsdom */

import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";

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
  useProject: () => ({
    enabled: true,
    selectedProjectId: "project-a",
    selectedProject: { id: "project-a", name: "Client Launch" },
  }),
}));

vi.mock("@/gateway/contextConnectionsApi", () => ({
  useContextConnectionsInspect: () => ({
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
  }),
}));

import { AgentMemoryAccess } from "@/components/agent-memory/AgentMemoryAccess";

function LocationProbe() {
  const location = useLocation();
  return <output aria-label="Current route">{location.pathname}</output>;
}

describe("AgentMemoryAccess", () => {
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
      "/project/knowledge/memory-spaces",
    );
  });
});
