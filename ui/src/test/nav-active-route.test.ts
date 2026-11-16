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
    // Embedding Models is under AI Providers only: it is not about memory.
    expect(activeNavRoute(ADMIN_NAV, "/admin/embedding-models")).toBe("/admin/embedding-models");
    expect(openGroupForPath(ADMIN_NAV, "/admin/embedding-models")).toBe("admin-models");
    // Voice's Health and agents tab is Voice's own route.
    expect(activeNavRoute(ADMIN_NAV, "/admin/voice/health")).toBe("/admin/voice");
    expect(openGroupForPath(ADMIN_NAV, "/admin/voice/health")).toBe("admin-models");
    // So is Image Models' Vision tab.
    expect(activeNavRoute(ADMIN_NAV, "/admin/images/vision")).toBe("/admin/images");
    expect(openGroupForPath(ADMIN_NAV, "/admin/images/vision")).toBe("admin-models");
    expect(openGroupForPath(ADMIN_NAV, "/admin/decision-models")).toBe("admin-models");
  });

  it("puts each section's hub page in its section, so the menu and the rail mark it there", () => {
    expect(activeNavRoute(ADMIN_NAV, "/admin/communications")).toBe("/admin/communications");
    expect(openGroupForPath(ADMIN_NAV, "/admin/communications")).toBe("admin-connections");
    expect(openGroupForPath(ADMIN_NAV, "/admin/installation")).toBe("admin-instance");
    // The hub's path is no page's prefix: /admin/memory does not claim /admin/memory-models.
    expect(activeNavRoute(ADMIN_NAV, "/admin/memory-models")).toBeNull();
  });

  it("never shows Overview as the page on an Admin path the tree does not show", () => {
    const shown = ADMIN_NAV.filter((node) => node.key !== "admin-developer");
    expect(activeNavRoute(shown, "/admin/developer")).toBeNull();
    expect(activeNavRoute(shown, "/admin")).toBe("/admin");
  });

  it("lists Decision Models straight after Agent Models in the AI Providers group", () => {
    // Operator, 2026-11-12: the model pages the operator reaches for most come first.
    const group = ADMIN_NAV.find((node) => node.key === "admin-models");
    const keys = (group?.children ?? []).map((node) => node.key);
    expect(keys[0]).toBe("admin-providers");
    // Operator, 2026-11-14: the group is AI Providers and its first page Accounts.
    // The keys stay (a stored closed group and the Often used list read them).
    expect(group?.label).toBe("AI Providers");
    expect(group?.children?.[0]?.label).toBe("Accounts");
    expect(group?.children?.[0]?.to).toBe("/admin/accounts");
    expect(keys.indexOf("admin-decision-models")).toBe(keys.indexOf("admin-agent-models") + 1);
    expect(keys.indexOf("admin-agent-models")).toBeGreaterThan(-1);
  });

  it("applies the same rule to the main menu", () => {
    expect(activeNavRoute(MAIN_NAV, "/")).toBe("/");
    expect(activeNavRoute(MAIN_NAV, "/agents")).toBe("/agents");
    expect(activeNavRoute(MAIN_NAV, "/agents/ada")).toBe("/agents");
    // "/" must never win over a longer route just by being a prefix.
    expect(activeNavRoute(MAIN_NAV, "/workspaces")).toBe("/workspaces");
    // Dashboard is a link and a section (private-repo/1p/plans/ui-shell/ B65): its own page
    // and every child's page, detail pages included, open it.
    expect(openGroupForPath(MAIN_NAV, "/dashboard")).toBe("dashboard");
    for (const path of [
      "/jobs",
      "/manage/flows/run-1",
      "/jobs/job-1",
      "/cron/abc",
      "/manage/active-agents/by-project/p1",
    ]) {
      expect(openGroupForPath(MAIN_NAV, path), path).toBe("dashboard");
    }
    // The retired Active page (B70) is no longer in the tree at all.
    expect(activeNavRoute(MAIN_NAV, "/automations/failed")).not.toBe("/automations");
    expect(activeNavRoute(MAIN_NAV, "/dashboard")).toBe("/dashboard");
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
