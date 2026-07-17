import { describe, expect, it } from "vitest";

import {
  projectAutomationRoute,
  projectEntityManageRoute,
  projectKnowledgeRoute,
  projectManageRoute,
  shouldOpenProjectDashboardAfterSwitch,
} from "@/lib/project-routes";

describe("Project Knowledge routes", () => {
  it.each([
    ["memory-spaces", "/project/knowledge"],
    ["workspaces", "/project/knowledge/workspaces"],
    ["fold-sources", "/project/knowledge/fold-sources"],
  ] as const)("maps %s to %s", (section, route) => {
    expect(projectKnowledgeRoute(section)).toBe(route);
  });
});

describe("Project Automations routes", () => {
  it.each([
    ["job", "/project/automations"],
    ["flow", "/project/automations/flows"],
    ["scheduled_task", "/project/automations/scheduled-tasks"],
  ] as const)("maps %s to %s", (section, route) => {
    expect(projectAutomationRoute(section)).toBe(route);
  });
});

describe("Project Manage routes", () => {
  it("uses Contact Lists as the default resource", () => {
    expect(projectManageRoute("contact_list")).toBe("/project/manage");
    expect(projectManageRoute("skills")).toBe("/project/manage/skills");
  });

  it("dispatches entities to their owning Project tab", () => {
    expect(projectEntityManageRoute("agent")).toBe("/project/agents");
    expect(projectEntityManageRoute("memory")).toBe("/project/knowledge");
    expect(projectEntityManageRoute("workspace")).toBe(
      "/project/knowledge/workspaces",
    );
    expect(projectEntityManageRoute("job")).toBe("/project/automations");
    expect(projectEntityManageRoute("flow")).toBe("/project/automations/flows");
    expect(projectEntityManageRoute("scheduled_task")).toBe(
      "/project/automations/scheduled-tasks",
    );
    expect(projectEntityManageRoute("contact_list")).toBe("/project/manage");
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
    "/project/agents",
    "/project/automations",
    "/project/automations/flows",
    "/project/automations/scheduled-tasks",
    "/project/manage",
    "/project/knowledge",
    "/settings/general",
  ])("keeps %s in place", (pathname) => {
    expect(shouldOpenProjectDashboardAfterSwitch(pathname)).toBe(false);
  });
});
