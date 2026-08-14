import { describe, expect, it } from "vitest";
import { searchTabForPath } from "@/pages/admin/AdminSearch";

/**
 * Search Index is three routed tabs, not one long scroll. Each is a real URL so
 * a deep link opens the view it names and Back walks between them.
 */
describe("Search Index tabs", () => {
  it("resolves every tab from its own route", () => {
    expect(searchTabForPath("/admin/search")).toBe("session");
    expect(searchTabForPath("/admin/search/index")).toBe("index");
    expect(searchTabForPath("/admin/search/runs")).toBe("runs");
  });

  it("falls back to the default tab for an unknown segment", () => {
    expect(searchTabForPath("/admin/search/nonsense")).toBe("session");
    expect(searchTabForPath("/admin/search/")).toBe("session");
  });
});
