import { describe, expect, it } from "vitest";
import {
  dashboardHrefForAutomationsView,
  dashboardHrefForLiveArcTab,
  dashboardWorkHref,
  findRunningDashboardItemId,
  inboxHrefForOldLink,
  liveArcHrefForDashboardSearch,
  LIVE_ARC_PAGE_ROUTE,
  resolveDashboardItemId,
  runningHrefForDashboardSearch,
} from "./dashboard-links";
import type { PageItem } from "@/components/pages/page-types";

describe("where a /dashboard link goes", () => {
  it("keeps the Dashboard's own links on the Dashboard", () => {
    for (const search of ["", "?", "?status=failed", "?status=active&kind=job", "?kind=cron"]) {
      expect([search, inboxHrefForOldLink(search), liveArcHrefForDashboardSearch(search)]).toEqual([search, null, null]);
    }
    expect(dashboardHrefForAutomationsView("failed")).toBe("/dashboard?status=failed");
  });

  it("sends Live arc's links on to Live arc's own page with the same query", () => {
    expect(LIVE_ARC_PAGE_ROUTE).toBe("/apps/arc/arc-live");
    expect(liveArcHrefForDashboardSearch("?tab=decisions&single=1")).toBe("/apps/arc/arc-live?tab=decisions&single=1");
    expect(liveArcHrefForDashboardSearch("?chat=agent%3Amain%3Amain&tab=activity")).toBe(
      "/apps/arc/arc-live?chat=agent%3Amain%3Amain&tab=activity",
    );
    expect(liveArcHrefForDashboardSearch("?status=failed&tab=decisions")).toBe("/apps/arc/arc-live?status=failed&tab=decisions");
  });

  it("maps Live arc view links (?tab=activity|organization|tasks|decisions) to /dashboard/<view> unless a chat is named", () => {
    for (const view of ["activity", "organization", "tasks", "decisions"]) {
      expect(dashboardHrefForLiveArcTab(`?tab=${view}`)).toBe(`/dashboard/${view}`);
      expect(dashboardHrefForLiveArcTab(`?tab=${view}&single=1`)).toBe(`/dashboard/${view}`);
      expect(dashboardHrefForLiveArcTab(`?chat=agent%3Amain%3Amain&tab=${view}`)).toBeNull();
    }
    for (const search of ["", "?", "?tab=now", "?tab=inbox", "?tab=unknown", "?status=failed"]) {
      expect([search, dashboardHrefForLiveArcTab(search)]).toEqual([search, null]);
    }
  });
});

describe("where an old link to Live arc's Inbox goes", () => {
  it("opens the Inbox page: the list for its tab, the entry for an entry", () => {
    expect(inboxHrefForOldLink("?tab=inbox")).toBe("/inbox");
    expect(inboxHrefForOldLink("?status=failed&tab=inbox")).toBe("/inbox");
    expect(inboxHrefForOldLink("?entry=op_42")).toBe("/inbox/op_42");
    expect(inboxHrefForOldLink("?entry=req%3A1.v2")).toBe("/inbox/req%3A1.v2");
    expect(inboxHrefForOldLink("?chat=agent%3Amain%3Amain&tab=inbox&entry=op_42")).toBe("/inbox/op_42");
  });

  it("opens the list for an entry id the Inbox would not read as one", () => {
    for (const search of ["?entry=", "?entry=%20", "?entry=..%2Fescape", "?entry=a%2Fb", "?entry=history", "?entry=Others", "?entry=%3Cx%3E"]) {
      expect([search, inboxHrefForOldLink(search)]).toEqual([search, "/inbox"]);
    }
  });

  it("leaves Live arc's other pages alone", () => {
    for (const search of ["?tab=decisions", "?tab=now&single=1", "?chat=agent%3Amain%3Amain"]) {
      expect([search, inboxHrefForOldLink(search)]).toEqual([search, null]);
    }
  });
});

describe("Running tab link resolution across fresh, upgraded, and customized Dashboards", () => {
  const freshItems: PageItem[] = [
    { id: "board", title: "Board", scope: "project", what: { kind: "arc", page: "board" } },
    { id: "running", title: "Running", scope: "project", what: { kind: "arc", page: "dashboard" } },
  ];
  const upgradedItems: PageItem[] = [
    { id: "board", title: "Board", scope: "project", what: { kind: "arc", page: "board" } },
    { id: "dashboard", title: "Running", scope: "project", what: { kind: "arc", page: "dashboard" } },
  ];
  const removedRunningItems: PageItem[] = [
    { id: "board", title: "Board", scope: "project", what: { kind: "arc", page: "board" } },
    { id: "activity", title: "Activity", scope: "project", what: { kind: "app", ref: { source: "arc", name: "arc-live" }, view: "activity" } },
  ];

  it("finds Running by what=arc/dashboard on both fresh (id=running) and upgraded (id=dashboard) pages", () => {
    expect(findRunningDashboardItemId(freshItems)).toBe("running");
    expect(findRunningDashboardItemId(upgradedItems)).toBe("dashboard");
    expect(findRunningDashboardItemId(removedRunningItems)).toBeNull();
  });

  it("routes ?status= and ?kind= links to whichever tab holds Running, or returns null if Running was removed", () => {
    expect(runningHrefForDashboardSearch("?status=active", freshItems)).toBe("/dashboard/running?status=active");
    expect(runningHrefForDashboardSearch("?status=failed&kind=job", upgradedItems)).toBe("/dashboard/dashboard?status=failed&kind=job");
    expect(runningHrefForDashboardSearch("?status=active", removedRunningItems)).toBeNull();
    expect(runningHrefForDashboardSearch("", freshItems)).toBeNull();
  });

  it("builds dashboardWorkHref and dashboardHrefForAutomationsView using the actual Running tab id when items are supplied", () => {
    expect(dashboardWorkHref("active", freshItems)).toBe("/dashboard/running?status=active");
    expect(dashboardWorkHref("failed", upgradedItems)).toBe("/dashboard/dashboard?status=failed");
    expect(dashboardWorkHref("active", removedRunningItems)).toBe("/dashboard?status=active");
    expect(dashboardWorkHref("completed")).toBe("/dashboard?status=completed");
    expect(dashboardHrefForAutomationsView("active", freshItems)).toBe("/dashboard/running?status=active");
    expect(dashboardHrefForAutomationsView("failed", upgradedItems)).toBe("/dashboard/dashboard?status=failed");
    expect(dashboardHrefForAutomationsView("completed", removedRunningItems)).toBe("/dashboard?status=completed");
    expect(dashboardHrefForAutomationsView(undefined, upgradedItems)).toBe("/dashboard/dashboard");
    expect(dashboardHrefForAutomationsView(undefined, removedRunningItems)).toBe("/dashboard");
  });

  it("resolves /dashboard/dashboard and /dashboard/running bookmarks on both upgraded and fresh installs", () => {
    expect(resolveDashboardItemId("dashboard", upgradedItems)).toBe("dashboard");
    expect(resolveDashboardItemId("running", upgradedItems)).toBe("dashboard");
    expect(resolveDashboardItemId("dashboard", freshItems)).toBe("running");
    expect(resolveDashboardItemId("running", freshItems)).toBe("running");
    expect(resolveDashboardItemId("dashboard", removedRunningItems)).toBe("board");
    expect(resolveDashboardItemId("running", removedRunningItems)).toBe("board");
    expect(resolveDashboardItemId(undefined, freshItems)).toBe("board");
  });
});
