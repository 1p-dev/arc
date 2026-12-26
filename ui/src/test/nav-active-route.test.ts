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
    expect(activeNavRoute(ADMIN_NAV, "/admin/memory/accounts")).toBe("/admin/memory/accounts");
    expect(activeNavRoute(ADMIN_NAV, "/admin/memory")).toBe("/admin/memory");
    expect(activeNavRoute(ADMIN_NAV, "/admin/routing/effort")).toBe("/admin/routing");
    expect(activeNavRoute(ADMIN_NAV, "/admin/routing/other/images")).toBe("/admin/routing");
  });

  it("opens the group that owns the active route, and none for Overview", () => {
    expect(openGroupForPath(ADMIN_NAV, "/admin")).toBeNull();
    expect(openGroupForPath(ADMIN_NAV, "/admin/skills")).toBe("admin-memory");
    expect(openGroupForPath(ADMIN_NAV, "/admin/branding")).toBe("admin-instance");
    expect(openGroupForPath(ADMIN_NAV, "/admin/routing/effort")).toBe("admin-models");
    expect(openGroupForPath(ADMIN_NAV, "/admin/vault")).toBe("admin-security");
    expect(openGroupForPath(ADMIN_NAV, "/admin/fold")).toBe("admin-memory");
    expect(openGroupForPath(ADMIN_NAV, "/admin/memory/accounts")).toBe("admin-memory");
    // Routing & Models sub-routes stay under AI Providers.
    expect(activeNavRoute(ADMIN_NAV, "/admin/routing/other/embeddings")).toBe("/admin/routing");
    expect(openGroupForPath(ADMIN_NAV, "/admin/routing/other/embeddings")).toBe("admin-models");
    // Voice and its tabs are a page of their own beside it.
    expect(activeNavRoute(ADMIN_NAV, "/admin/voice/services")).toBe("/admin/voice");
    expect(activeNavRoute(ADMIN_NAV, "/admin/voice-harness")).toBe("/admin/voice-harness");
    expect(openGroupForPath(ADMIN_NAV, "/admin/voice/services")).toBe("admin-models");
    expect(activeNavRoute(ADMIN_NAV, "/admin/routing/other/vision")).toBe("/admin/routing");
    expect(openGroupForPath(ADMIN_NAV, "/admin/routing/other/vision")).toBe("admin-models");
    expect(openGroupForPath(ADMIN_NAV, "/admin/routing/other/decisions")).toBe("admin-models");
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

  it("lists exactly 4 pages in the AI Providers group (P5-1)", () => {
    const group = ADMIN_NAV.find((node) => node.key === "admin-models");
    expect(group?.label).toBe("AI Providers");
    expect((group?.children ?? []).map((node) => ({ key: node.key, label: node.label, to: node.to }))).toEqual([
      { key: "admin-providers", label: "Accounts & Pools", to: "/admin/accounts" },
      { key: "admin-routing", label: "Routing & Models", to: "/admin/routing" },
      { key: "admin-voice", label: "Voice", to: "/admin/voice" },
      { key: "admin-harnesses", label: "Harnesses", to: "/admin/harnesses" },
    ]);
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
