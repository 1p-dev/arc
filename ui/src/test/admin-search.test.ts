import { describe, expect, it } from "vitest";
import { adminSearchIndex, searchAdminPages } from "@/lib/admin-search";

const ALL = { projects: true, concreteProject: true, advanced: true, development: true, promptCapture: true };
const PLAIN = { projects: true, concreteProject: true, advanced: false, development: false, promptCapture: false };

/**
 * In Admin the header box searches the MENU, so the operator can find a page by
 * what it does rather than by the name we happened to give it.
 */
describe("admin search", () => {
  it("indexes every reachable Admin page", () => {
    const index = adminSearchIndex(ALL);
    expect(index.length).toBeGreaterThan(20);
    expect(index.every((row) => row.to.startsWith("/admin"))).toBe(true);
    // Group is carried for context on nested pages.
    expect(index.find((row) => row.to === "/admin/vault")?.group).toBe("Security");
  });

  it("respects the gates, so a hidden page is not findable", () => {
    expect(searchAdminPages("logs", PLAIN)).toHaveLength(0);
    expect(searchAdminPages("logs", ALL).map((r) => r.to)).toContain("/admin/logs");
  });

  it("finds a page by name", () => {
    expect(searchAdminPages("vault", ALL)[0]?.to).toBe("/admin/vault");
    expect(searchAdminPages("backup", ALL)[0]?.to).toBe("/admin/backups");
  });

  it("finds a page by what it does, in the operator's words", () => {
    expect(searchAdminPages("spend", ALL).map((r) => r.to)).toContain("/admin/usage");
    expect(searchAdminPages("password", ALL).map((r) => r.to)).toContain("/admin/vault");
    expect(searchAdminPages("restart", ALL).map((r) => r.to)).toContain("/admin/gateway");
    expect(searchAdminPages("branding", ALL).map((r) => r.to)).toContain("/admin/branding");
  });

  it("finds the Accounts page by name, under the AI Providers group", () => {
    const [first] = searchAdminPages("accounts", ALL);
    expect(first).toMatchObject({ label: "Accounts", group: "AI Providers", to: "/admin/accounts" });
    expect(searchAdminPages("ai providers", ALL).map((r) => r.to)).toContain("/admin/accounts");
  });

  it("ranks a name match above a description mention", () => {
    // "voice" names two pages (Voice Models and Voice Harness), which tie and
    // sort by label; any page that only mentions it in its description follows.
    const results = searchAdminPages("voice", ALL);
    const named = results.map((r) => r.label.toLowerCase().includes("voice"));
    const firstDescriptionOnly = named.indexOf(false);
    expect(named[0]).toBe(true);
    expect(firstDescriptionOnly === -1 || named.lastIndexOf(true) < firstDescriptionOnly).toBe(true);
    expect(results.map((r) => r.to)).toContain("/admin/voice");
  });

  it("returns nothing for an empty query", () => {
    expect(searchAdminPages("", ALL)).toHaveLength(0);
    expect(searchAdminPages("   ", ALL)).toHaveLength(0);
  });
});
