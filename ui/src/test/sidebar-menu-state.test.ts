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

  it("keeps New chat and Dashboard on desktop but omits them from the drawer", () => {
    const desktopRoutes = sidebarNavItemsForPresentation("desktop").map((item) => item.to);
    const drawerRoutes = sidebarNavItemsForPresentation("drawer").map((item) => item.to);

    expect(desktopRoutes).toEqual(expect.arrayContaining(["/", "/dashboard"]));
    expect(drawerRoutes).not.toContain("/");
    expect(drawerRoutes).not.toContain("/dashboard");
    expect(drawerRoutes).toEqual(expect.arrayContaining(["/automations"]));
  });

  it("carries Agents and Active agents inside Manage, not at top level", () => {
    const tree = sidebarNavItemsForPresentation("desktop");
    expect(tree.map((item) => item.to)).not.toContain("/agents");

    const manage = tree.find((item) => item.key === "manage");
    expect(manage?.children?.map((child) => child.to)).toEqual([
      "/agents",
      "/manage/active-agents/by-project",
      "/project",
      "/manage/memories",
      "/workspaces",
      "/manage/contacts",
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
    expect(sidebarMenuStateForPath("/dashboard")).toEqual({ openMenu: null });
  });

  it("opens only the active Automations section", () => {
    expect(sidebarMenuStateForPath("/jobs/job-1")).toEqual({ openMenu: "automations" });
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
