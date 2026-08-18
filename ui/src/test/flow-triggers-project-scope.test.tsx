/** @vitest-environment jsdom */

import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  projectsEnabled: true,
  scopeReady: true,
  allProjects: false,
  flowHookCalls: 0,
  membership: { "workspace-a::Alpha flow": ["project-a"] } as Record<string, string[]> | null,
  membershipReady: true,
}));

vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => ({
    enabled: state.projectsEnabled,
    ready: state.scopeReady,
    allProjects: state.allProjects,
    scopeProjectId: state.scopeReady && state.projectsEnabled && !state.allProjects
      ? "project-a"
      : undefined,
  }),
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
  useFlows: () => {
    state.flowHookCalls += 1;
    return {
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
    };
  },
}));

import FlowTriggersSection from "@/components/cron/FlowTriggersSection";

beforeEach(() => {
  state.projectsEnabled = true;
  state.scopeReady = true;
  state.allProjects = false;
  state.flowHookCalls = 0;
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

    state.allProjects = true;
    rerender(<MemoryRouter><FlowTriggersSection /></MemoryRouter>);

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

    state.allProjects = true;
    rerender(<MemoryRouter><FlowTriggersSection /></MemoryRouter>);

    expect(screen.getByText("Alpha flow")).toBeInTheDocument();
    expect(screen.getByText("Beta flow")).toBeInTheDocument();
  });

  it("does not mount flow reads while project scope is unresolved", () => {
    state.scopeReady = false;

    render(<MemoryRouter><FlowTriggersSection /></MemoryRouter>);

    expect(state.flowHookCalls).toBe(0);
    expect(screen.queryByText("Alpha flow")).not.toBeInTheDocument();
    expect(screen.queryByText("Beta flow")).not.toBeInTheDocument();
  });

  it("keeps Projects-disabled links in the legacy global mode without scope chrome", () => {
    state.projectsEnabled = false;
    state.allProjects = true;

    render(<MemoryRouter><FlowTriggersSection /></MemoryRouter>);

    expect(screen.getByText("Alpha flow")).toBeInTheDocument();
    expect(screen.getByText("Beta flow")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Open library/ })).toHaveAttribute(
      "href",
      "/manage/flows/library",
    );
    expect(screen.getByRole("link", { name: /^Beta flow/ }).getAttribute("href"))
      .not.toContain("scope=all");
  });
});
