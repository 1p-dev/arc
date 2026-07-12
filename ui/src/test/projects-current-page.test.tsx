/** @vitest-environment jsdom */

import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  selectedProject: {
    id: "project-current",
    name: "Current Project",
    description: null,
    createdAt: "2026-07-12T00:00:00.000Z",
    updatedAt: "2026-07-12T00:00:00.000Z",
    counts: { agent: 0, workspace: 0, memory: 0, job: 0, flow: 0, scheduled_task: 0, contact_list: 0 },
  },
}));

vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => ({ enabled: true, loading: false, selectedProject: state.selectedProject }),
}));
vi.mock("@/pages/projects/ProjectDashboard", () => ({
  ProjectDashboard: ({ project }: { project: { name: string } }) => <div>Managing {project.name}</div>,
}));
vi.mock("@/site-assist/SiteAssistContext", () => ({ useAssistDefinition: vi.fn() }));

import Projects from "@/pages/Projects";

beforeEach(() => vi.clearAllMocks());

describe("Manage Project page", () => {
  it("always opens the currently selected project", () => {
    render(<Projects />);
    expect(screen.getByText("Managing Current Project")).toBeInTheDocument();
  });
});
