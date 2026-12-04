import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { adminRouteForLegacyPath, LEGACY_ROUTE_MAP } from "@/lib/legacy-routes";
import { ADMIN_NAV, filterNavTree } from "@/components/nav/nav-tree";

/**
 * The migration's contract: no link breaks. Agents have written the old paths
 * into live transcripts and users have bookmarked them, so every one of them
 * must still resolve, and it must resolve to the right tab rather than dumping
 * the visitor on a section default.
 *
 * The legacy paths are built from fragments here on purpose: a repo-wide sweep
 * that rewrites old paths to new ones must not be able to silently rewrite the
 * very assertions that prove the old paths still work.
 */
const legacy = (...segments: string[]) => `/${segments.join("/")}`;
const SETTINGS = "settings";
const MANAGE = "manage";

describe("legacy route redirects", () => {
  it("redirects every moved Settings tab", () => {
    expect(adminRouteForLegacyPath(legacy(SETTINGS))).toBe("/admin/branding");
    expect(adminRouteForLegacyPath(legacy(SETTINGS, "providers"))).toBe("/admin/accounts");
    expect(adminRouteForLegacyPath(legacy(SETTINGS, "gateway"))).toBe("/admin/gateway");
    expect(adminRouteForLegacyPath(legacy(SETTINGS, "images"))).toBe("/admin/images");
    expect(adminRouteForLegacyPath(legacy(SETTINGS, "voice"))).toBe("/admin/voice");
    expect(adminRouteForLegacyPath(legacy(SETTINGS, "search"))).toBe("/admin/search");
    expect(adminRouteForLegacyPath(legacy(SETTINGS, "appearance"))).toBe("/admin/branding");
    expect(adminRouteForLegacyPath(legacy(SETTINGS, "development-testing")))
      .toBe("/admin/development-testing");
  });

  it("redirects every page that moved out of Manage", () => {
    expect(adminRouteForLegacyPath(legacy(MANAGE, "system"))).toBe("/admin/resources");
    expect(adminRouteForLegacyPath(legacy(MANAGE, "messaging"))).toBe("/admin/connections");
    expect(adminRouteForLegacyPath(legacy(MANAGE, "alerts"))).toBe("/admin/alerts");
    expect(adminRouteForLegacyPath(legacy(MANAGE, "webhooks"))).toBe("/admin/webhooks");
    expect(adminRouteForLegacyPath(legacy(MANAGE, "endpoints"))).toBe("/admin/harnesses?tab=endpoints");
    expect(adminRouteForLegacyPath(legacy("admin", "endpoints"))).toBe("/admin/harnesses?tab=endpoints");
    expect(adminRouteForLegacyPath(legacy(MANAGE, "fold"))).toBe("/admin/fold");
    expect(adminRouteForLegacyPath(legacy(MANAGE, "engram"))).toBe("/admin/engram");
    expect(adminRouteForLegacyPath(legacy(MANAGE, "observe"))).toBe("/admin/observe");
    expect(adminRouteForLegacyPath(legacy(MANAGE, "vault"))).toBe("/admin/vault");
    expect(adminRouteForLegacyPath(legacy("skills"))).toBe("/admin/skills");
    expect(adminRouteForLegacyPath(legacy("usage"))).toBe("/admin/usage");
    expect(adminRouteForLegacyPath(legacy("devices"))).toBe("/admin/devices");
    expect(adminRouteForLegacyPath(legacy("backups"))).toBe("/admin/backups");
    expect(adminRouteForLegacyPath(legacy("debug", "logs"))).toBe("/admin/logs");
  });

  it("sends the renamed Memory Models page to Embedding Models", () => {
    // Operator, 2026-09-25: the page is the installation's embedding model, so
    // its address says so. The old one is in shipped skills and in links agents
    // have already written, so it redirects rather than 404s.
    expect(adminRouteForLegacyPath(legacy("admin", "memory-models"))).toBe("/admin/embedding-models");
    const app = readFileSync("src/App.tsx", "utf8");
    expect(app).toContain('<Route path="/admin/embedding-models" element={<AdminMemoryModels />} />');
    // The map registers the old path; a route of its own would shadow the redirect.
    expect(app).not.toContain(`<Route path="${legacy("admin", "memory-models")}"`);
  });

  it("sends the renamed Providers page to Accounts", () => {
    // Operator, 2026-11-14: Providers became Accounts. The old address is in
    // shipped skills, in agent tool answers and in links agents have written,
    // so it redirects (the route component carries the query and the hash, and
    // replaces the entry so Back does not bounce) rather than 404s.
    expect(adminRouteForLegacyPath(legacy("admin", "providers"))).toBe("/admin/accounts");
    const app = readFileSync("src/App.tsx", "utf8");
    expect(app).toContain('<Route path="/admin/accounts" element={<AdminAccounts />} />');
    expect(app).not.toContain(`<Route path="${legacy("admin", "providers")}"`);
    expect(app).not.toContain(`<Route path="${legacy("admin", "endpoints")}"`);
    expect(app).toContain("<Navigate to={`${target}${search}${location.hash}`} replace />");
  });

  it("sends the renamed Judgement Models page to Decision Models", () => {
    // Operator, 2026-11-08: TypeSafe and the field call them decision models.
    // The old address is in shipped skills and in links agents have written.
    expect(adminRouteForLegacyPath(legacy("admin", "judgement-models"))).toBe("/admin/decision-models");
    const app = readFileSync("src/App.tsx", "utf8");
    expect(app).toContain('<Route path="/admin/decision-models" element={<AdminDecisionModels />} />');
    expect(app).not.toContain(`<Route path="${legacy("admin", "judgement-models")}"`);
  });

  it("keeps the sub-path, so a deep link lands on its own tab", () => {
    expect(adminRouteForLegacyPath(legacy(SETTINGS, "models", "routing")))
      .toBe("/admin/models/routing");
    expect(adminRouteForLegacyPath(legacy(SETTINGS, "models", "effort")))
      .toBe("/admin/models/effort");
    expect(adminRouteForLegacyPath(legacy(MANAGE, "vault", "requests")))
      .toBe("/admin/vault/requests");
    expect(adminRouteForLegacyPath(legacy(MANAGE, "engram", "history")))
      .toBe("/admin/engram/history");
    expect(adminRouteForLegacyPath(legacy(MANAGE, "observe", "conversations")))
      .toBe("/admin/observe/conversations");
  });

  it("leaves pages that stayed in the main menu alone", () => {
    for (const path of [
      legacy(MANAGE, "memories"),
      legacy(MANAGE, "contacts"),
      legacy(MANAGE, "flows"),
      legacy(MANAGE, "active-agents", "by-project"),
      legacy("agents"),
      legacy("workspaces"),
      legacy("activity"),
      legacy("jobs"),
      legacy("cron"),
      legacy("dashboard"),
      legacy("trash"),
    ]) {
      expect(adminRouteForLegacyPath(path)).toBeNull();
    }
  });

  it("matches on whole segments, never a partial prefix", () => {
    expect(adminRouteForLegacyPath(legacy("usages"))).toBeNull();
    expect(adminRouteForLegacyPath(`${legacy(SETTINGS)}x`)).toBeNull();
  });

  it("points every redirect at a route the Admin menu actually offers", () => {
    const menuRoutes = new Set(
      filterNavTree(ADMIN_NAV, { projects: true, concreteProject: true, advanced: true, development: true, promptCapture: true })
        .flatMap((node) => [node, ...(node.children ?? [])])
        .map((node) => node.to)
        .filter((to): to is string => Boolean(to)),
    );
    for (const [, to] of LEGACY_ROUTE_MAP) {
      const pathOnly = to.split("?")[0];
      const base = `/${pathOnly.split("/").slice(1, 3).join("/")}`;
      expect(menuRoutes.has(pathOnly) || menuRoutes.has(base)).toBe(true);
    }
  });
});
