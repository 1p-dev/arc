import { describe, expect, it } from "vitest";

import {
  isNewChatPath as sidebarIsNewChatPath,
  sidebarMenuStateForPath,
  sidebarNavItemsForPresentation,
} from "@/components/sidebar/nav-items";
import { isNewChatPath } from "@/lib/chat-routes";
import { filterNavTree, MAIN_NAV } from "@/components/nav/nav-tree";

describe("sidebar chat route classification", () => {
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
    "/dashboard",
    "/project",
  ])("uses the shared blank-chat result for %s", (pathname) => {
    expect(sidebarIsNewChatPath(pathname)).toBe(isNewChatPath(pathname));
  });
});

describe("sidebar presentation navigation", () => {
  const flattenRoutes = (tree: ReturnType<typeof filterNavTree>) =>
    tree.flatMap((node) => [node.to, ...(node.children ?? []).map((child) => child.to)]);

  it("hides New chat and Project only while Projects is enabled in All projects", () => {
    const allRoutes = flattenRoutes(filterNavTree(MAIN_NAV, {
      projects: true,
      concreteProject: false,
      advanced: false,
      development: false,
      promptCapture: false,
    }));
    expect(allRoutes).not.toContain("/");
    expect(allRoutes).not.toContain("/project");

    const projectRoutes = flattenRoutes(filterNavTree(MAIN_NAV, {
      projects: true,
      concreteProject: true,
      advanced: false,
      development: false,
      promptCapture: false,
    }));
    expect(projectRoutes).toEqual(expect.arrayContaining(["/", "/project"]));

    const legacyRoutes = flattenRoutes(filterNavTree(MAIN_NAV, {
      projects: false,
      concreteProject: true,
      advanced: false,
      development: false,
      promptCapture: false,
    }));
    expect(legacyRoutes).toContain("/");
    expect(legacyRoutes).not.toContain("/project");
  });

  // The drawer keeps the Dashboard section (private-repo/1p/plans/ui-shell/ B65): it holds
  // pages the phone's bottom bar does not reach. New chat stays desktop-only.
  it("keeps New chat on desktop only, and Dashboard as a section in both", () => {
    const desktopRoutes = sidebarNavItemsForPresentation("desktop").map((item) => item.to);
    const drawerRoutes = sidebarNavItemsForPresentation("drawer").map((item) => item.to);

    expect(desktopRoutes).toEqual(expect.arrayContaining(["/", "/dashboard"]));
    expect(drawerRoutes).not.toContain("/");
    expect(drawerRoutes).toContain("/dashboard");
    expect(drawerRoutes).not.toContain("/automations");
    const drawerDashboard = sidebarNavItemsForPresentation("drawer").find((item) => item.key === "dashboard");
    expect(drawerDashboard?.children?.map((child) => child.to)).toEqual([
      "/manage/flows",
      "/jobs",
      "/cron",
      "/manage/active-agents/by-project",
    ]);
  });

  it("carries Agents inside Manage, not at top level, and Active Agents under Dashboard", () => {
    const tree = sidebarNavItemsForPresentation("desktop");
    expect(tree.map((item) => item.to)).not.toContain("/agents");

    const manage = tree.find((item) => item.key === "manage");
    expect(manage?.children?.map((child) => child.to)).toEqual([
      "/agents",
      "/manage/teams",
      "/project",
      "/manage/memories",
      "/workspaces",
      "/manage/contacts",
      "/apps",
    ]);
  });

  // /activity stays a reachable route, it is just not worth a menu row.
  it("keeps Messages out of the menu", () => {
    const manage = sidebarNavItemsForPresentation("desktop").find((item) => item.key === "manage");
    expect(manage?.children?.map((child) => child.to)).not.toContain("/activity");
  });

  it("has no third level: every Manage child is a leaf", () => {
    const manage = sidebarNavItemsForPresentation("desktop").find((item) => item.key === "manage");
    for (const child of manage?.children ?? []) {
      expect(child.children).toBeUndefined();
    }
  });
});

describe("sidebar route-derived menu state", () => {
  it("starts collapsed away from a nested sidebar section", () => {
    expect(sidebarMenuStateForPath("/chat/main")).toEqual({ openMenu: null });
    expect(sidebarMenuStateForPath("/trash")).toEqual({ openMenu: null });
  });

  it("opens the Dashboard section on its own page and on its children's pages", () => {
    expect(sidebarMenuStateForPath("/dashboard")).toEqual({ openMenu: "dashboard" });
    expect(sidebarMenuStateForPath("/jobs/job-1")).toEqual({ openMenu: "dashboard" });
    expect(sidebarMenuStateForPath("/manage/active-agents/by-project/p1")).toEqual({ openMenu: "dashboard" });
  });

  it("opens Manage for a Manage page", () => {
    expect(sidebarMenuStateForPath("/manage/memories")).toEqual({ openMenu: "manage" });
    expect(sidebarMenuStateForPath("/agents")).toEqual({ openMenu: "manage" });
  });

  it("leaves both sections closed for a page that moved to Admin", () => {
    expect(sidebarMenuStateForPath("/admin/fold")).toEqual({ openMenu: null });
    expect(sidebarMenuStateForPath("/admin/branding")).toEqual({ openMenu: null });
  });
});
