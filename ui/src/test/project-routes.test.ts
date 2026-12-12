import { describe, expect, it } from "vitest";

import {
  allProjectsRouteDestination,
  projectAutomationRoute,
  projectEntityManageRoute,
  projectKnowledgeRoute,
  projectManageRoute,
  shouldOpenProjectDashboardAfterSwitch,
} from "@/lib/project-routes";
import { isNewChatPath } from "@/lib/chat-routes";
import { resolveNewChatProjectId } from "@/lib/project-scope";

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
    expect(projectEntityManageRoute("team")).toBe("/project/manage/team");
  });
});

describe("project switch navigation", () => {
  it.each([
    "/",
    "/chat",
    "/chat/main",
    "/CHAT",
    "/chat/agent%2Fwith%2Fslash",
    "/chat/%E0%A4%A",
    "/chat/agent/main/aa/123e4567-e89b-12d3-a456-426614174000",
    "/CHAT/agent/main/aa/id",
    "/chat/%61gent/main/aa/id",
  ])("matches blank-chat classification for %s", (pathname) => {
    expect(shouldOpenProjectDashboardAfterSwitch(pathname)).toBe(
      !isNewChatPath(pathname),
    );
  });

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
    "/manage/teams/team-1",
    "/manage/teams/team-1/members",
  ])("treats %s as a project-bound item", (pathname) => {
    expect(shouldOpenProjectDashboardAfterSwitch(pathname)).toBe(true);
  });

  it("preserves chat routes only for the switch into All projects", () => {
    expect(shouldOpenProjectDashboardAfterSwitch(
      "/chat/agent/main/aa/session-1",
      { preserveChatRoutes: true },
    )).toBe(false);
    expect(shouldOpenProjectDashboardAfterSwitch(
      "/agents/researcher",
      { preserveChatRoutes: true },
    )).toBe(true);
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
    "/manage/teams",
    "/project",
    "/project/agents",
    "/project/automations",
    "/project/automations/flows",
    "/project/automations/scheduled-tasks",
    "/project/manage",
    "/project/knowledge",
    "/admin/branding",
  ])("keeps %s in place", (pathname) => {
    expect(shouldOpenProjectDashboardAfterSwitch(pathname)).toBe(false);
  });
});

describe("All-projects route guard", () => {
  it.each([
    "/project",
    "/project/agents",
    "/PROJECT/knowledge",
  ])("redirects %s to Dashboard while All projects remains active", (pathname) => {
    expect(allProjectsRouteDestination(pathname, true)).toBe("/dashboard");
  });

  it.each([
    "/",
    "/chat",
    "/chat/main",
    "/dashboard",
    "/agents",
    "/manage/contacts",
    "/chat/agent/main/aa/session-1",
    "/CHAT/agent/main/aa/session-1",
  ])(
    "keeps %s available while All projects is active",
    (pathname) => {
      expect(allProjectsRouteDestination(pathname, true)).toBeNull();
    },
  );

  it("does not redirect restricted routes in a concrete project", () => {
    expect(allProjectsRouteDestination("/chat/agent/main/aa/session-1", false)).toBeNull();
    expect(allProjectsRouteDestination("/project", false)).toBeNull();
  });
});

describe("resolveNewChatProjectId", () => {
  const DEFAULT_ID = "00000000-0000-0000-0000-000000000000";

  it("uses scopeProjectId for a concrete non-default project and lastProjectId under All projects", () => {
    expect(
      resolveNewChatProjectId(
        { enabled: true, allProjects: false, scopeProjectId: "p-alpha", lastProjectId: "p-beta" },
        DEFAULT_ID,
      ),
    ).toBe("p-alpha");
    expect(
      resolveNewChatProjectId(
        { enabled: true, allProjects: true, scopeProjectId: undefined, lastProjectId: "p-beta" },
        DEFAULT_ID,
      ),
    ).toBe("p-beta");
  });

  it("returns undefined when disabled, default project, or unset", () => {
    expect(resolveNewChatProjectId(null, DEFAULT_ID)).toBeUndefined();
    expect(
      resolveNewChatProjectId(
        { enabled: false, allProjects: false, scopeProjectId: "p-alpha", lastProjectId: "p-alpha" },
        DEFAULT_ID,
      ),
    ).toBeUndefined();
    expect(
      resolveNewChatProjectId(
        { enabled: true, allProjects: true, scopeProjectId: undefined, lastProjectId: DEFAULT_ID },
        DEFAULT_ID,
      ),
    ).toBeUndefined();
    expect(
      resolveNewChatProjectId(
        { enabled: true, allProjects: false, scopeProjectId: DEFAULT_ID, lastProjectId: "p-alpha" },
        DEFAULT_ID,
      ),
    ).toBeUndefined();
  });
});
