import { describe, expect, it } from "vitest";

import {
  sidebarMenuStateForPath,
  sidebarNavItemsForPresentation,
} from "@/components/Sidebar";

describe("sidebar presentation navigation", () => {
  it("keeps New chat and Dashboard on desktop but omits them from the drawer", () => {
    const desktopRoutes = sidebarNavItemsForPresentation("desktop").map((item) => item.to);
    const drawerRoutes = sidebarNavItemsForPresentation("drawer").map((item) => item.to);

    expect(desktopRoutes).toEqual(expect.arrayContaining(["/", "/dashboard"]));
    expect(drawerRoutes).not.toContain("/");
    expect(drawerRoutes).not.toContain("/dashboard");
    expect(drawerRoutes).toEqual(expect.arrayContaining(["/agents", "/automations"]));
  });
});

describe("sidebar route-derived menu state", () => {
  it("starts collapsed away from a nested sidebar section", () => {
    expect(sidebarMenuStateForPath("/dashboard")).toEqual({
      openMenu: null,
      systemSubOpen: false,
      advancedSubOpen: false,
    });
  });

  it("opens only the active Automations section", () => {
    expect(sidebarMenuStateForPath("/jobs/job-1")).toEqual({
      openMenu: "/automations",
      systemSubOpen: false,
      advancedSubOpen: false,
    });
  });

  it("opens Manage and System for a System page", () => {
    expect(sidebarMenuStateForPath("/manage/engram")).toEqual({
      openMenu: "manage",
      systemSubOpen: true,
      advancedSubOpen: false,
    });
  });

  it("opens Manage and Advanced only for a visible Advanced page", () => {
    expect(sidebarMenuStateForPath("/manage/fold", [{ to: "/manage/fold" }])).toEqual({
      openMenu: "manage",
      systemSubOpen: false,
      advancedSubOpen: true,
    });
    expect(sidebarMenuStateForPath("/debug/logs", [])).toEqual({
      openMenu: null,
      systemSubOpen: false,
      advancedSubOpen: false,
    });
  });
});
