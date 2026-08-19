/** @vitest-environment jsdom */

import { render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

const projectState = vi.hoisted(() => ({
  enabled: true,
  allProjects: true,
  ready: true,
}));

vi.mock("@/contexts/ProjectContext", () => ({ useProject: () => projectState }));

import { ProjectScopeRouteGuard } from "@/components/ProjectScopeRouteGuard";

function renderRoute(pathname: string) {
  return render(
    <MemoryRouter initialEntries={[pathname]}>
      <Routes>
        <Route element={<ProjectScopeRouteGuard />}>
          <Route path="/" element={<div>New chat route</div>} />
          <Route path="/chat/*" element={<div>Chat route</div>} />
          <Route path="/project/*" element={<div>Project route</div>} />
        </Route>
        <Route path="/dashboard" element={<div>Dashboard route</div>} />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  projectState.enabled = true;
  projectState.allProjects = true;
  projectState.ready = true;
});

describe("ProjectScopeRouteGuard", () => {
  it("keeps an existing session reachable without leaving All projects", () => {
    renderRoute("/chat/agent/main/aa/session-1");
    expect(screen.getByText("Chat route")).toBeInTheDocument();
    expect(screen.queryByText("Dashboard route")).not.toBeInTheDocument();
    expect(projectState.allProjects).toBe(true);
  });

  it.each(["/", "/chat", "/chat/main", "/project", "/project/agents"])(
    "redirects a still-All restricted route %s to Dashboard",
    async (pathname) => {
      renderRoute(pathname);
      expect(await screen.findByText("Dashboard route")).toBeInTheDocument();
    },
  );

  it("preserves legacy routes when Projects is unavailable", () => {
    projectState.enabled = false;
    renderRoute("/project");
    expect(screen.getByText("Project route")).toBeInTheDocument();
  });
});
