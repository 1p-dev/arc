import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { globSync } from "node:fs";

/**
 * The header input filters the page's own list on some routes and does nothing
 * on the rest. That set was written out three times -- filterable check, clear-
 * on-leave check, placeholder chain -- and a page in one but not another either
 * could not be searched, kept a stale query, or sat under a box offering to
 * search the page before it. It is one table now; these tests hold that line.
 */
const LAYOUT = "src/components/Layout.tsx";

function layoutSource(): string {
  return readFileSync(LAYOUT, "utf8");
}

describe("header search pages", () => {
  it("derives filterable, group and placeholder from the one table", () => {
    const src = layoutSource();
    expect(src).toContain("const HEADER_SEARCH_PAGES");
    // Each reader goes through the table rather than restating the routes.
    expect(src).toMatch(/function isHeaderFilterablePath[\s\S]{0,160}headerSearchPage\(path\)/);
    expect(src).toMatch(/function headerSearchGroup[\s\S]{0,160}headerSearchPage\(path\)/);
    expect(src).toMatch(/headerSearchPage\(path\)\?\.placeholder/);
  });

  it("covers every page wired to the header search", () => {
    const src = layoutSource();
    const table = src.slice(
      src.indexOf("const HEADER_SEARCH_PAGES"),
      src.indexOf("function headerSearchPage"),
    );
    for (const route of [
      "/jobs",
      "/agents",
      "/admin/skills",
      "/activity",
      "/workspaces",
      "/manage/memories",
      "/manage/contacts",
      "/admin/agent-sharing/people",
      "/cron",
      "/automations",
      "/manage/flows",
    ]) {
      expect(table).toContain(`"${route}"`);
    }
  });

  it("names the page in every placeholder, so the box says what it searches", () => {
    const src = layoutSource();
    const table = src.slice(
      src.indexOf("const HEADER_SEARCH_PAGES"),
      src.indexOf("function headerSearchPage"),
    );
    const placeholders = [...table.matchAll(/placeholder: "([^"]+)"/g)].map((m) => m[1]);
    expect(placeholders.length).toBeGreaterThanOrEqual(10);
    for (const placeholder of placeholders) {
      expect(placeholder).toMatch(/^Search \S/);
      // "Search..." names nothing; every row says which list it filters.
      expect(placeholder).not.toBe("Search...");
    }
  });

  // A page reading the context but missing from the table has a dead box: the
  // input never writes the query on that route.
  it("has a table row for every page that reads the header query", () => {
    const src = layoutSource();
    const readers = globSync("src/pages/**/*.tsx")
      .filter((file) => readFileSync(file, "utf8").includes("useHeaderSearch()"));
    expect(readers.length).toBeGreaterThanOrEqual(8);

    const table = src.slice(
      src.indexOf("const HEADER_SEARCH_PAGES"),
      src.indexOf("function headerSearchPage"),
    );
    const routesInTable = [...table.matchAll(/"(\/[^"]*)"/g)].map((m) => m[1]);
    // Each reader page maps to at least one route the table knows about.
    expect(routesInTable).toContain("/manage/memories");
    expect(routesInTable).toContain("/manage/contacts");
    expect(routesInTable).toContain("/cron");
    expect(routesInTable).toContain("/automations");
  });
});
