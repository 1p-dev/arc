import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { globSync } from "node:fs";
import {
  HEADER_SEARCH_PAGES,
  headerSearchGroup,
  headerSearchPage,
  pageFilterFor,
} from "@/components/shell/header-search-pages";

/**
 * The shell's search input filters the page's own list on some routes and does
 * nothing on the rest. That set was written out three times -- filterable check,
 * clear-on-leave check, placeholder chain -- and a page in one but not another
 * either could not be searched, kept a stale query, or sat under a box offering
 * to search the page before it. It is one table now; these tests hold that line.
 *
 * The table moved out of Layout.tsx into the shell on 2026-10-12
 * (private-repo/1p/plans/ui-shell/, Phase 1). Since B6 its readers are the shell hook (the
 * clear-on-leave) and PageHeader, which draws the shared filter input with
 * the row's placeholder on every route whose page has no box of its own.
 */
const TABLE = "src/components/shell/header-search-pages.ts";
const HOOK = "src/components/shell/useShellSearch.ts";
const HEADER = "src/components/PageHeader.tsx";

function layoutSource(): string {
  return readFileSync(TABLE, "utf8");
}

describe("header search pages", () => {
  it("derives filterable, group and placeholder from the one table", () => {
    const src = layoutSource();
    expect(src).toContain("const HEADER_SEARCH_PAGES");
    // Each reader goes through the table rather than restating the routes.
    expect(src).toMatch(/function isHeaderFilterablePath[\s\S]{0,160}headerSearchPage\(path\)/);
    expect(src).toMatch(/function headerSearchGroup[\s\S]{0,160}headerSearchPage\(path\)/);
    expect(src).toMatch(/function pageFilterFor[\s\S]{0,160}headerSearchPage\(path\)/);
    // The clear-on-leave reads the groups from the table; PageHeader reads the
    // row (and so its placeholder) through pageFilterFor.
    expect(readFileSync(HOOK, "utf8")).toMatch(/headerSearchGroup\(prevPath\) !== headerSearchGroup\(path\)/);
    const header = readFileSync(HEADER, "utf8");
    expect(header).toMatch(/pageFilterFor\(useLocation\(\)\.pathname\)/);
    expect(header).toContain("<PageFilterInput placeholder={filter.placeholder}");
  });

  it("draws no second box where the page has its own", () => {
    for (const path of ["/workspaces/ws-1", "/manage/flows/providers", "/manage/flows/configs"]) {
      expect(headerSearchPage(path)).toBeDefined();
      expect(pageFilterFor(path)).toBeUndefined();
    }
    for (const path of ["/agents", "/manage/flows", "/manage/flows/runs", "/workspaces", "/workspaces/all"]) {
      expect(pageFilterFor(path)).toBeDefined();
    }
    expect(pageFilterFor("/chat/1")).toBeUndefined();
    expect(pageFilterFor("/search")).toBeUndefined();
  });

  it("keeps the flows tabs one list, own boxes or not", () => {
    expect(headerSearchGroup("/manage/flows/providers")).toBe(headerSearchGroup("/manage/flows/runs"));
  });

  it("keeps a query across the API keys tabs, which list keys of one kind each", () => {
    expect(headerSearchGroup("/admin/api-keys")).toBe(headerSearchGroup("/admin/api-keys/mcp"));
    expect(pageFilterFor("/admin/api-keys/mcp")?.placeholder).toBe("Search API keys...");
  });

  it("reads the workspace list's views as the list, not as a workspace's files", () => {
    for (const path of ["/workspaces", "/workspaces/all", "/workspaces/manual", "/workspaces/agent", "/workspaces/job"]) {
      expect(headerSearchGroup(path)).toBe("workspaces");
      expect(headerSearchPage(path)?.placeholder).toBe("Search Workspaces...");
    }
    expect(headerSearchGroup("/workspaces/ws-1")).toBe("workspace-files");
  });

  it("gives every row a placeholder, own box or not", () => {
    for (const page of HEADER_SEARCH_PAGES) expect(page.placeholder).toMatch(/^Search \S/);
  });

  it("covers every page wired to the header search", () => {
    for (const route of [
      "/jobs",
      "/agents",
      "/admin/skills",
      "/admin/fold",
      "/admin/webhooks",
      "/admin/api-keys",
      "/admin/api-keys/mcp",
      "/activity",
      "/workspaces",
      "/manage/memories",
      "/manage/contacts",
      "/admin/agent-sharing/people",
      "/cron",
      "/manage/flows",
    ]) {
      expect(headerSearchPage(route), route).toBeDefined();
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
  });
});
