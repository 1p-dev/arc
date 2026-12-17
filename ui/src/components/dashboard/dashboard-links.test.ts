import { describe, expect, it } from "vitest";
import { dashboardHrefForAutomationsView, liveArcHrefForDashboardSearch, LIVE_ARC_PAGE_ROUTE } from "./dashboard-links";

describe("where a /dashboard link goes", () => {
  it("keeps the Dashboard's own links on the Dashboard", () => {
    for (const search of ["", "?", "?status=failed", "?status=active&kind=job", "?kind=cron"]) {
      expect([search, liveArcHrefForDashboardSearch(search)]).toEqual([search, null]);
    }
    expect(dashboardHrefForAutomationsView("failed")).toBe("/dashboard?status=failed");
  });

  it("sends Live arc's links on to Live arc's own page with the same query", () => {
    expect(LIVE_ARC_PAGE_ROUTE).toBe("/apps/arc/arc-live");
    expect(liveArcHrefForDashboardSearch("?tab=inbox")).toBe("/apps/arc/arc-live?tab=inbox");
    expect(liveArcHrefForDashboardSearch("?entry=req%3A1%2F2")).toBe("/apps/arc/arc-live?entry=req%3A1%2F2");
    expect(liveArcHrefForDashboardSearch("?tab=decisions&single=1")).toBe("/apps/arc/arc-live?tab=decisions&single=1");
    expect(liveArcHrefForDashboardSearch("?chat=agent%3Amain%3Amain&tab=activity")).toBe(
      "/apps/arc/arc-live?chat=agent%3Amain%3Amain&tab=activity",
    );
  });

  it("an empty Live arc key still means Live arc, and nothing outside the query moves along", () => {
    expect(liveArcHrefForDashboardSearch("?entry=")).toBe("/apps/arc/arc-live?entry=");
    expect(liveArcHrefForDashboardSearch("?status=failed&tab=inbox")).toBe("/apps/arc/arc-live?status=failed&tab=inbox");
  });
});
