import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ADMIN_NAV } from "@/components/nav/nav-tree";

/**
 * Operator ruling, 2026-09-04: the Admin group is "Communications" and the
 * channels page beneath it is "Messaging". The labels live in the nav tree
 * and the Layout title table; the slugs did not move (neither was derived
 * from its label), so the old Manage redirect still lands on /admin/channels.
 */
describe("the Communications group and the Messaging page", () => {
  it("names the group Communications and its pages Sharing, MCP, Connections, Messaging, Phone lines, Webhooks, Alerts", () => {
    const group = ADMIN_NAV.find((node) => node.key === "admin-connections");
    expect(group?.label).toBe("Communications");
    expect((group?.children ?? []).map((child) => [child.label, child.to])).toEqual([
      // Operator, 2026-09-23: moved here from Security, renamed from
      // Connections, and put first; "Sharing" since the sharing round.
      ["Sharing", "/admin/agent-sharing"],
      // Operator, 2026-09-23: how a coding harness connects, right after
      // Sharing.
      ["MCP", "/admin/mcp"],
      ["Connections", "/admin/connections"],
      ["Messaging", "/admin/channels"],
      ["Phone lines", "/admin/phone-lines"],
      ["Webhooks", "/admin/webhooks"],
      ["Alerts", "/admin/alerts"],
    ]);
  });

  it("titles the channels page Messaging and keeps its slug and redirect", () => {
    expect(readFileSync("src/components/Layout.tsx", "utf8")).toContain('"/admin/channels": { title: "Messaging"');
    expect(readFileSync("src/App.tsx", "utf8")).toContain('path="/admin/channels"');
    expect(readFileSync("src/lib/legacy-routes.ts", "utf8")).toContain('["/manage/messaging", "/admin/channels"]');
  });
});
