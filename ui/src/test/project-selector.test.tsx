/** @vitest-environment jsdom */

import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  value: {
    enabled: true,
    projects: [],
    selectedProject: null,
    selectedProjectId: "project-1",
    setSelectedProjectId: vi.fn(),
  } as Record<string, unknown>,
}));

vi.mock("@/contexts/ProjectContext", () => ({ useProject: () => state.value }));

import { ProjectSelector } from "@/components/ProjectSelector";

const project = {
  id: "project-1",
  name: "Client Launch",
  description: null,
  createdAt: "2026-07-11T00:00:00.000Z",
  updatedAt: "2026-07-11T00:00:00.000Z",
  counts: { agent: 0, workspace: 0, memory: 0, job: 0, flow: 0, scheduled_task: 0, contact_list: 0 },
};

beforeEach(() => {
  state.value = {
    enabled: true,
    projects: [project],
    selectedProject: project,
    selectedProjectId: project.id,
    setSelectedProjectId: vi.fn(),
  };
});

function renderSelector(props?: { collapsed?: boolean; mobile?: boolean }) {
  return render(<MemoryRouter><ProjectSelector {...props} /></MemoryRouter>);
}

describe("ProjectSelector", () => {
  it("is absent when the gateway has no project capability", () => {
    state.value = { ...state.value, enabled: false };
    const { container } = renderSelector();
    expect(container).toBeEmptyDOMElement();
  });

  it("shows the selected project name in expanded and mobile layouts", () => {
    const { unmount } = renderSelector();
    expect(screen.getByRole("button")).toHaveTextContent("Client Launch");
    unmount();
    renderSelector({ mobile: true });
    expect(screen.getByRole("button")).toHaveTextContent("Client Launch");
  });

  it("uses the selected project as the accessible title when collapsed", () => {
    renderSelector({ collapsed: true });
    expect(screen.getByRole("button", { name: "Client Launch" })).toHaveAttribute("title", "Client Launch");
    expect(screen.queryByText("Client Launch")).not.toBeInTheDocument();
  });
});
