import { describe, expect, it } from "vitest";
import { ADMIN_NAV, filterNavTree, type NavGates } from "@/components/nav/nav-tree";
import { adminSearchIndex, searchAdminPages } from "@/lib/admin-search";

const ALL: NavGates = { projects: true, concreteProject: true, advanced: true, development: true, promptCapture: true };
const PLAIN: NavGates = { projects: true, concreteProject: true, advanced: false, development: false, promptCapture: false };
const allTree = filterNavTree(ADMIN_NAV, ALL);
const plainTree = filterNavTree(ADMIN_NAV, PLAIN);

const routes = (query: string, tree = allTree) => searchAdminPages(query, tree).map((r) => r.to);

/**
 * The search at the top of the Admin Overview and the hub pages looks through
 * the MENU, so the operator finds a page by what it does in plain words
 * (Frank, 2026-11-15: "they just type account or machine and it finds fuzzy
 * matches"), from the same gated tree the menu draws.
 */
describe("admin search: what it holds", () => {
  it("holds the Overview, every section's hub and every page, in menu order, from the tree it is given", () => {
    const index = adminSearchIndex(allTree);
    expect(index[0]).toMatchObject({ to: "/admin", label: "Overview", group: "" });
    expect(index.map((r) => r.to)).toEqual(expect.arrayContaining(["/admin/installation", "/admin/communications", "/admin/vault"]));
    expect(index.every((row) => row.to.startsWith("/admin"))).toBe(true);
    // A page carries its section for the result row; a hub carries its summary as its line.
    expect(index.find((row) => row.to === "/admin/vault")?.group).toBe("Security");
    expect(index.find((row) => row.to === "/admin/security")).toMatchObject({ group: "", description: expect.stringContaining("Secrets") });
    const hub = index.findIndex((row) => row.to === "/admin/security");
    expect(index[hub + 1]?.group).toBe("Security");
  });

  it("finds nothing the menu hides: Advanced's pages, and a section left with none", () => {
    expect(routes("logs", plainTree)).not.toContain("/admin/logs");
    expect(routes("logs")).toContain("/admin/logs");
    expect(routes("chat index", plainTree)).not.toContain("/admin/search");
    expect(routes("voice", plainTree)).not.toContain("/admin/voice-harness");
    expect(routes("developer", plainTree)).not.toContain("/admin/developer");
    expect(routes("developer")).toContain("/admin/developer");
  });

  it("returns nothing for a blank query", () => {
    expect(searchAdminPages("", allTree)).toHaveLength(0);
    expect(searchAdminPages("   ", allTree)).toHaveLength(0);
    expect(searchAdminPages("-", allTree)).toHaveLength(0);
    expect(searchAdminPages("/ ?", allTree)).toHaveLength(0);
  });
});

describe("admin search: the words people type", () => {
  it('"account" finds every account page, Accounts first', () => {
    const found = routes("account");
    expect(found[0]).toBe("/admin/accounts");
    expect(found).toEqual(expect.arrayContaining(["/admin/memory/accounts", "/admin/user", "/admin/mcp", "/admin/connections"]));
  });

  it('"machine" finds the machine and its host: Installation, Resources and Runtime', () => {
    expect(routes("machine").slice(0, 3)).toEqual(["/admin/installation", "/admin/resources", "/admin/gateway"]);
  });

  it('"key" finds API keys first, then the pages that hold keys', () => {
    const found = routes("key");
    expect(found[0]).toBe("/admin/api-keys");
    expect(found).toEqual(expect.arrayContaining(["/admin/vault", "/admin/accounts"]));
  });

  it('"voice" finds the pages named for it, then Phone lines', () => {
    const found = routes("voice");
    expect(found.slice(0, 2)).toEqual(["/admin/voice-harness", "/admin/routing"]);
    expect(found).toContain("/admin/phone-lines");
    expect(routes("voice", plainTree)[0]).toBe("/admin/routing");
  });

  it('"memory" finds the Memory section first, its pages, and the pages about memory elsewhere', () => {
    const found = routes("memory");
    expect(found[0]).toBe("/admin/memory");
    expect(found).toEqual(expect.arrayContaining(["/admin/memory/accounts", "/admin/engram", "/admin/skills", "/admin/routing", "/admin/resources"]));
    expect(routes("memory accounts")[0]).toBe("/admin/memory/accounts");
  });

  it("forgives plurals, partial words, word order and a small typo", () => {
    expect(routes("backups")[0]).toBe("/admin/backups");
    expect(routes("backup")[0]).toBe("/admin/backups");
    expect(routes("memories")[0]).toBe("/admin/memory");
    expect(routes("acc")[0]).toBe("/admin/accounts");
    expect(routes("models voice")[0]).toBe("/admin/routing");
    expect(routes("acount")[0]).toBe("/admin/accounts");
    expect(routes("vioce")[0]).toBe("/admin/voice-harness");
    expect(routes("vioce", plainTree)[0]).toBe("/admin/routing");
    expect(routes("machne")).toEqual(expect.arrayContaining(["/admin/resources", "/admin/gateway"]));
  });

  it("finds a page by what it does", () => {
    expect(routes("spend")).toContain("/admin/usage");
    expect(routes("password")).toContain("/admin/vault");
    expect(routes("restart")).toContain("/admin/gateway");
  });

  it("finds a section's pages by the section's name", () => {
    expect(routes("ai providers")[0]).toBe("/admin/ai-providers");
    expect(routes("ai providers")).toContain("/admin/accounts");
  });
});

describe("admin search: the order", () => {
  it("puts the name as typed, then its start, before anything else", () => {
    expect(routes("vault")[0]).toBe("/admin/vault");
    expect(routes("voice models")[0]).toBe("/admin/routing");
    expect(routes("routing & models")[0]).toBe("/admin/routing");
    expect(routes("phone")[0]).toBe("/admin/phone-lines");
  });

  it("ranks every name match above every page that only mentions the word", () => {
    for (const query of ["voice", "key", "models", "memory", "account"]) {
      const named = searchAdminPages(query, allTree).map((r) => r.label.toLowerCase().includes(query));
      const firstOther = named.indexOf(false);
      expect(firstOther === -1 || named.lastIndexOf(true) < firstOther, query).toBe(true);
    }
  });

  it("forgives typos only when nothing matches as typed, so a short word stays exact", () => {
    // "api" is one letter from "ai" and "app": as typed it already matches, so AI Providers' pages are not dragged in.
    expect(routes("api")).not.toContain("/admin/decision-models");
    expect(routes("api")).toEqual(expect.arrayContaining(["/admin/api-keys", "/admin/vault"]));
  });
});
