/** @vitest-environment jsdom */

import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  membership: { "workspace-a::Alpha flow": ["project-a"] } as Record<string, string[]> | null,
  membershipReady: true,
}));

vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => ({ enabled: true, selectedProjectId: "project-a" }),
}));

vi.mock("@/hooks/useProjectLinks", () => ({
  useProjectLinksState: () => ({
    membership: state.membership,
    ready: state.membershipReady,
  }),
  isEntityInProject: (
    membership: Record<string, string[]> | null,
    entityId: string,
    projectId: string,
  ) => membership === null || membership[entityId]?.includes(projectId) === true,
}));

vi.mock("@/hooks/useFlows", () => ({
  useFlows: () => ({
    flows: [
      {
        name: "Alpha flow",
        description: "Selected project",
        workspaceId: "workspace-a",
        workspaceName: "Workspace A",
        triggers: [{
          subscriptionId: "alpha-cron",
          type: "cron",
          state: "active",
          declaration: { schedule: "0 * * * *" },
          fireCount: 2,
        }],
      },
      {
        name: "Beta flow",
        description: "Another project",
        workspaceId: "workspace-b",
        workspaceName: "Workspace B",
        triggers: [{
          subscriptionId: "beta-cron",
          type: "cron",
          state: "active",
          declaration: { schedule: "30 * * * *" },
          fireCount: 3,
        }],
      },
    ],
  }),
}));

import FlowTriggersSection from "@/components/cron/FlowTriggersSection";

beforeEach(() => {
  state.membership = { "workspace-a::Alpha flow": ["project-a"] };
  state.membershipReady = true;
});

describe("scheduled flow-trigger project scope", () => {
  it("follows the Scheduled page scope and preserves all-project links", () => {
    const { rerender } = render(
      <MemoryRouter>
        <FlowTriggersSection />
      </MemoryRouter>,
    );

    expect(screen.getByText("Alpha flow")).toBeInTheDocument();
    expect(screen.queryByText("Beta flow")).not.toBeInTheDocument();

    rerender(
      <MemoryRouter>
        <FlowTriggersSection allProjects />
      </MemoryRouter>,
    );

    expect(screen.getByText("Beta flow")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Open library/ })).toHaveAttribute(
      "href",
      "/manage/flows/library?scope=all",
    );
    expect(screen.getByRole("link", { name: /^Beta flow/ })).toHaveAttribute(
      "href",
      expect.stringContaining("scope=all"),
    );
  });

  it("hides selected-project triggers until membership is authoritative", () => {
    state.membership = null;
    state.membershipReady = false;
    const { rerender } = render(
      <MemoryRouter>
        <FlowTriggersSection />
      </MemoryRouter>,
    );

    expect(screen.queryByText("Alpha flow")).not.toBeInTheDocument();
    expect(screen.queryByText("Beta flow")).not.toBeInTheDocument();

    state.membershipReady = true;
    rerender(
      <MemoryRouter>
        <FlowTriggersSection />
      </MemoryRouter>,
    );

    expect(screen.queryByText("Alpha flow")).not.toBeInTheDocument();
    expect(screen.queryByText("Beta flow")).not.toBeInTheDocument();

    rerender(
      <MemoryRouter>
        <FlowTriggersSection allProjects />
      </MemoryRouter>,
    );

    expect(screen.getByText("Alpha flow")).toBeInTheDocument();
    expect(screen.getByText("Beta flow")).toBeInTheDocument();
  });
});
