import { describe, expect, it } from "vitest";

import {
  projectKnowledgeRoute,
  projectManageRoute,
  shouldOpenProjectDashboardAfterSwitch,
} from "@/lib/project-routes";

describe("Project Knowledge routes", () => {
  it.each([
    ["agents", "/project/knowledge"],
    ["memory-spaces", "/project/knowledge/memory-spaces"],
    ["workspaces", "/project/knowledge/workspaces"],
    ["fold-sources", "/project/knowledge/fold-sources"],
  ] as const)("maps %s to %s", (section, route) => {
    expect(projectKnowledgeRoute(section)).toBe(route);
  });
});

describe("Project Manage routes", () => {
  it("uses Jobs as the default operational resource", () => {
    expect(projectManageRoute("job")).toBe("/project/manage");
    expect(projectManageRoute("flow")).toBe("/project/manage/flow");
  });
});

describe("project switch navigation", () => {
  it.each([
    "/chat/agent/main/aa/session-1",
    "/agents/researcher",
    "/agents/researcher/projects",
    "/jobs/job-1",
    "/jobs/job-1/team",
    "/workspaces/workspace-1",
    "/cron/scheduled-task-1",
    "/cron/scheduled-task-1/123456",
    "/manage/flows/run-1",
    "/manage/memories/customer-support",
  ])("treats %s as a project-bound item", (pathname) => {
    expect(shouldOpenProjectDashboardAfterSwitch(pathname)).toBe(true);
  });

  it.each([
    "/",
    "/dashboard",
    "/chat",
    "/chat/main",
    "/agents",
    "/jobs",
    "/workspaces",
    "/cron",
    "/manage/flows",
    "/manage/flows/library",
    "/manage/flows/runs",
    "/manage/flows/providers",
    "/manage/flows/configs",
    "/manage/memories",
    "/project",
    "/project/manage",
    "/settings/general",
  ])("keeps %s in place", (pathname) => {
    expect(shouldOpenProjectDashboardAfterSwitch(pathname)).toBe(false);
  });
});
