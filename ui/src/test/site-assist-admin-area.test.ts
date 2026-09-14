import { describe, expect, it } from "vitest";
import { isAdminPath } from "@/lib/admin-routes";
import { ADMIN_NAV, filterNavTree } from "@/components/nav/nav-tree";

/**
 * Admin is one AREA, and every surface that needs to know it asks the same
 * helper: the sidebar swap, the mobile bottom tab, the assist edge tab, and the
 * assist panel's auto-open policy.
 *
 * The assist panel treats Admin as one auto-open AREA. Without that, it closed
 * on any Admin page carrying no assist definition (System Logs, Voice Harness)
 * and blinked on any page swapping between two definitions (Vault's list vs
 * item) -- and because closing resizes the shell, the blink came with a page
 * jump.
 */
describe("site assist Admin area", () => {
  it("covers every page the Admin menu can reach", () => {
    const routes = filterNavTree(ADMIN_NAV, { projects: true, concreteProject: true, advanced: true, development: true, promptCapture: true })
      .flatMap((node) => [node, ...(node.children ?? [])])
      .map((node) => node.to)
      .filter((to): to is string => Boolean(to));

    expect(routes.length).toBeGreaterThan(15);
    for (const route of routes) {
      expect(isAdminPath(route)).toBe(true);
    }
    // Sub-routes of those pages count too.
    expect(isAdminPath("/admin/vault/requests")).toBe(true);
    expect(isAdminPath("/admin/models/routing")).toBe(true);
  });

  it("does not claim the main site", () => {
    for (const path of ["/", "/dashboard", "/agents", "/manage/memories", "/jobs", "/adminx"]) {
      expect(isAdminPath(path)).toBe(false);
    }
  });
});
