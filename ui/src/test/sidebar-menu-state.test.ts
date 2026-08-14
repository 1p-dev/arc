import { describe, expect, it } from "vitest";

import {
  sidebarMenuStateForPath,
  sidebarNavItemsForPresentation,
} from "@/components/sidebar/nav-items";

describe("sidebar presentation navigation", () => {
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
