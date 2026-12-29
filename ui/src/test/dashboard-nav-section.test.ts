import { describe, expect, it } from "vitest";

import { MAIN_NAV, navTreeForPresentation, openGroupForPath, type NavNode } from "@/components/nav/nav-tree";

/**
 * Automations folded into Dashboard (private-repo/1p/plans/ui-shell/ B65; operator,
 * 2026-10-13: "put the active/flows/jobs/scheduled under Dashboard - remove
 * 'automations'", and "active agents under that too"). Dashboard is a link and
 * a section, the shape Automations had. No route moved, so every old URL is a
 * Dashboard child's page and opens the section.
 */
// B70 (operator, 2026-10-13: "we can now get rid of the 'active' page"): the
// dashboard's own work list replaced Active, so it is no longer a child, and
// its old links redirect to the dashboard (App.tsx, components/dashboard/
// dashboard-links.ts).
const DASHBOARD_CHILDREN = [
  { label: "Flows", to: "/manage/flows" },
  { label: "Jobs", to: "/jobs" },
  { label: "Scheduled", to: "/cron" },
  { label: "Active Agents", to: "/manage/active-agents/by-project" },
];

function everyNode(tree: readonly NavNode[]): NavNode[] {
  return tree.flatMap((node) => [node, ...everyNode(node.children ?? [])]);
}

describe("the Dashboard section (B65)", () => {
  it("is a link to /dashboard and a section holding Active, Flows, Jobs, Scheduled and Active Agents, in that order", () => {
    const dashboard = MAIN_NAV.find((node) => node.key === "dashboard");
    expect(dashboard?.to).toBe("/dashboard");
    expect(dashboard?.label).toBe("Dashboard");
    expect(dashboard?.children?.map(({ label, to }) => ({ label, to }))).toEqual(DASHBOARD_CHILDREN);
    // The flow-run count moved with the section.
    expect(dashboard?.badge).toBe("activeFlowRuns");
    // No child shares the Dashboard's own route, so the row is its own page.
    expect(dashboard?.children?.some((child) => child.to === dashboard.to)).toBe(false);
  });

  it("leaves no Automations group, label or key anywhere in the main menu", () => {
    for (const node of everyNode(MAIN_NAV)) {
      expect(node.label, node.key).not.toMatch(/automation/i);
    }
    expect(MAIN_NAV.map((node) => node.key)).not.toContain("automations");
    // The Inbox row sits after New chat.
    expect(MAIN_NAV.map((node) => node.key)).toEqual(["new-chat", "inbox", "dashboard", "manage"]);
  });

  it("takes Active Agents out of Manage", () => {
    const manage = MAIN_NAV.find((node) => node.key === "manage");
    expect(manage?.children?.map((child) => child.to)).not.toContain("/manage/active-agents/by-project");
    expect(manage?.children?.map((child) => child.label)).toEqual(["Agents", "Teams", "Project", "Memories", "Files", "Contacts", "Apps"]);
    const homes = everyNode(MAIN_NAV).filter((node) => node.to === "/manage/active-agents/by-project");
    expect(homes).toHaveLength(1);
  });

  it("opens on its own page and stays open on every child's page, detail pages included", () => {
    for (const path of [
      "/dashboard",
      "/manage/flows",
      "/manage/flows/runs",
      "/manage/flows/run-1",
      "/jobs",
      "/jobs/job-1",
      "/cron",
      "/cron/abc",
      "/manage/active-agents/by-project",
      "/manage/active-agents/by-project/p1",
    ]) {
      expect(openGroupForPath(MAIN_NAV, path), path).toBe("dashboard");
    }
    // Nor does it hold a page of anything else: the phone's bottom bar lights its Home tab by this.
    for (const path of ["/chat/main", "/trash", "/manage/memories", "/agents", "/admin/fold"]) {
      expect(openGroupForPath(MAIN_NAV, path), path).not.toBe("dashboard");
    }
  });

  it("shows in the phone drawer too, because the bottom bar reaches none of its children", () => {
    const drawer = navTreeForPresentation(MAIN_NAV, "drawer");
    expect(drawer.map((node) => node.key)).toEqual(["inbox", "dashboard", "manage"]);
  });
});
