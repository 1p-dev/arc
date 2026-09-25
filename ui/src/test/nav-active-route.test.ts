import { describe, expect, it } from "vitest";
import { ADMIN_NAV, MAIN_NAV, activeNavRoute, openGroupForPath } from "@/components/nav/nav-tree";

/**
 * Routes nest, so "the current path starts with this route" is the wrong test:
 * `/admin` prefixes every Admin page and would light Overview up on all of
 * them. The longest matching route is the one the operator is actually on.
 */
describe("active nav route", () => {
  it("does not let Overview claim every page beneath /admin", () => {
    expect(activeNavRoute(ADMIN_NAV, "/admin")).toBe("/admin");
    expect(activeNavRoute(ADMIN_NAV, "/admin/branding")).toBe("/admin/branding");
    expect(activeNavRoute(ADMIN_NAV, "/admin/vault")).toBe("/admin/vault");
    expect(activeNavRoute(ADMIN_NAV, "/admin/engram/history")).toBe("/admin/engram");
    expect(activeNavRoute(ADMIN_NAV, "/admin/models/routing")).toBe("/admin/models");
  });

  it("opens the group that owns the active route, and none for Overview", () => {
    expect(openGroupForPath(ADMIN_NAV, "/admin")).toBeNull();
    expect(openGroupForPath(ADMIN_NAV, "/admin/skills")).toBe("admin-memory");
    expect(openGroupForPath(ADMIN_NAV, "/admin/branding")).toBe("admin-instance");
    expect(openGroupForPath(ADMIN_NAV, "/admin/models/effort")).toBe("admin-models");
    expect(openGroupForPath(ADMIN_NAV, "/admin/vault")).toBe("admin-security");
    expect(openGroupForPath(ADMIN_NAV, "/admin/fold")).toBe("admin-memory");
    // Listed in both Models and Memory; the Models group, where it belongs, opens.
    expect(activeNavRoute(ADMIN_NAV, "/admin/memory-models")).toBe("/admin/memory-models");
    expect(openGroupForPath(ADMIN_NAV, "/admin/memory-models")).toBe("admin-models");
    // Voice's Health and agents tab is Voice's own route.
    expect(activeNavRoute(ADMIN_NAV, "/admin/voice/health")).toBe("/admin/voice");
    expect(openGroupForPath(ADMIN_NAV, "/admin/voice/health")).toBe("admin-models");
    // So is Image Models' Vision tab.
    expect(activeNavRoute(ADMIN_NAV, "/admin/images/vision")).toBe("/admin/images");
    expect(openGroupForPath(ADMIN_NAV, "/admin/images/vision")).toBe("admin-models");
    expect(openGroupForPath(ADMIN_NAV, "/admin/judgement-models")).toBe("admin-models");
  });

  it("applies the same rule to the main menu", () => {
    expect(activeNavRoute(MAIN_NAV, "/")).toBe("/");
    expect(activeNavRoute(MAIN_NAV, "/agents")).toBe("/agents");
    expect(activeNavRoute(MAIN_NAV, "/agents/ada")).toBe("/agents");
    // "/" must never win over a longer route just by being a prefix.
    expect(activeNavRoute(MAIN_NAV, "/workspaces")).toBe("/workspaces");
    expect(openGroupForPath(MAIN_NAV, "/jobs")).toBe("automations");
    expect(openGroupForPath(MAIN_NAV, "/dashboard")).toBeNull();
  });

  // The menu row reads "Files" because that is what the space holds; the route,
  // the page and the workspace vocabulary underneath it are unchanged. Renaming
  // the row is a label edit ONLY -- moving the path would break every deep link
  // the assistant and the docs hand out.
  it("labels the workspaces row Files without moving its route", () => {
    const manage = MAIN_NAV.find((node) => node.key === "manage");
    const workspaces = manage?.children?.find((child) => child.key === "workspaces");
    expect(workspaces?.label).toBe("Files");
    expect(workspaces?.to).toBe("/workspaces");
  });
});
