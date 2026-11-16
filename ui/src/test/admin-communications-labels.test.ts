import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ADMIN_NAV } from "@/components/nav/nav-tree";

/**
 * Operator ruling, 2026-09-04: the Admin group is "Communications". Its
 * Messaging page folded into Connections on 2026-11-09, so the old addresses,
 * /admin/channels and the Manage one before it, land on /admin/connections.
 */
describe("the Communications group, and Messaging inside Connections", () => {
  it("names the group Communications and its pages Sharing, MCP, Connections, Phone lines, Webhooks, Alerts", () => {
    const group = ADMIN_NAV.find((node) => node.key === "admin-connections");
    expect(group?.label).toBe("Communications");
    expect((group?.children ?? []).map((child) => [child.label, child.to])).toEqual([
      // Operator, 2026-09-23: moved here from Security, renamed from
      // Connections, and put first; "Sharing" since the sharing round.
      ["Sharing", "/admin/agent-sharing"],
      // Operator, 2026-09-23: how a coding harness connects, right after
      // Sharing.
      ["MCP", "/admin/mcp"],
      // Operator, 2026-11-09: Messaging folded into Connections, one page for everything that connects.
      ["Connections", "/admin/connections"],
      ["Phone lines", "/admin/phone-lines"],
      ["Webhooks", "/admin/webhooks"],
      ["Alerts", "/admin/alerts"],
    ]);
  });

  it("sends the old Messaging addresses to Connections, which holds every messaging app", () => {
    const routes = readFileSync("src/lib/legacy-routes.ts", "utf8");
    expect(routes).toContain('["/admin/channels", "/admin/connections"]');
    expect(routes).toContain('["/manage/messaging", "/admin/connections"]');
    expect(readFileSync("src/App.tsx", "utf8")).not.toContain('path="/admin/channels"');
    expect(readFileSync("src/components/Layout.tsx", "utf8")).toContain('"/admin/connections": { title: "Connections"');
  });
});
