import { describe, expect, it } from "vitest";

import {
  filterProjectTreeRows,
  projectAncestors,
  projectBreadcrumb,
  projectChildren,
  projectDescendants,
  projectTreeRows,
  separatesPinnedGroup,
  validParentOptions,
  type ProjectTreeInput,
} from "@/lib/project-tree";
import { DEFAULT_PROJECT_ID } from "@/monitors/projects";

/**
 * The project tree the UI lists (private-repo/1p/plans/projects/sections/07-project-parents.md, U1),
 * on the plan's worked example: Northwind Holding › Europe › Acme Ltd, with Beta
 * GmbH beside Europe, House move on its own and Default Project.
 */
const G1: ProjectTreeInput = { id: "g1", name: "Northwind Holding", parentId: null };
const EUROPE: ProjectTreeInput = { id: "europe", name: "Europe", parentId: "g1" };
const ACME: ProjectTreeInput = { id: "acme", name: "Acme Ltd", description: "Customer accounts", parentId: "europe" };
const BETA: ProjectTreeInput = { id: "beta", name: "Beta GmbH", parentId: "g1" };
const HOUSE: ProjectTreeInput = { id: "house", name: "House move", parentId: null };
const DEFAULT: ProjectTreeInput = { id: DEFAULT_PROJECT_ID, name: "Default Project", parentId: null };
const ALL = [DEFAULT, HOUSE, ACME, BETA, EUROPE, G1];

const NO_PINS = new Set<string>();

function names(rows: Array<{ project: ProjectTreeInput; depth: number }>): string[] {
  return rows.map(({ project, depth }) => `${"  ".repeat(depth)}${project.name}`);
}

describe("projectTreeRows", () => {
  it("groups sort by the top-level project's pin and recency", () => {
    // Acme is the most recent of all, but its group sorts by Northwind Holding's own
    // use, and Europe by its own, not by Acme's.
    const rows = projectTreeRows(ALL, new Set([HOUSE.id]), { acme: 900, g1: 10, [DEFAULT_PROJECT_ID]: 50 });

    expect(names(rows)).toEqual([
      "House move",
      "Default Project",
      "Northwind Holding",
      "  Beta GmbH",
      "  Europe",
      "    Acme Ltd",
    ]);
  });

  it("children sort the same way inside their parent", () => {
    const rows = projectTreeRows(ALL, new Set([BETA.id]), { europe: 5 });

    expect(names(rows).filter((name) => name.startsWith("  ") && !name.startsWith("    "))).toEqual([
      "  Beta GmbH",
      "  Europe",
    ]);
    const recent = projectTreeRows(ALL, NO_PINS, { beta: 1, europe: 2 });
    expect(names(recent).filter((name) => /^ {2}\S/.test(name))).toEqual(["  Europe", "  Beta GmbH"]);
  });

  it("a pinned child stays under its parent", () => {
    const rows = projectTreeRows(ALL, new Set([ACME.id]), { house: 10 });

    expect(names(rows)).toEqual([
      "House move",
      "Default Project",
      "Northwind Holding",
      "  Beta GmbH",
      "  Europe",
      "    Acme Ltd",
    ]);
  });

  it("pinning the parent brings the group to the top", () => {
    const rows = projectTreeRows(ALL, new Set([G1.id]), { house: 10 });

    expect(names(rows)).toEqual([
      "Northwind Holding",
      "  Beta GmbH",
      "  Europe",
      "    Acme Ltd",
      "House move",
      "Default Project",
    ]);
  });

  it("lists a project whose parent is not in the list at the top level", () => {
    const rows = projectTreeRows([ACME, HOUSE], NO_PINS, {});

    expect(rows.map((row) => [row.project.id, row.depth])).toEqual([["acme", 0], ["house", 0]]);
  });

  it("ends on a parent cycle and still lists every project once", () => {
    const a = { id: "a", name: "A", parentId: "b" };
    const b = { id: "b", name: "B", parentId: "a" };
    const self = { id: "self", name: "Self", parentId: "self" };
    const rows = projectTreeRows([a, b, self], NO_PINS, {});

    expect(rows.map((row) => row.project.id).sort()).toEqual(["a", "b", "self"]);
    expect(rows.find((row) => row.project.id === "self")?.depth).toBe(0);
  });
});

describe("separatesPinnedGroup", () => {
  it("splits the pinned groups from the rest at a top-level row only", () => {
    const pins = new Set([G1.id, ACME.id]);
    const rows = projectTreeRows(ALL, pins, { house: 2 });
    const splits = rows.filter((_row, index) => separatesPinnedGroup(rows, index, pins));

    // Northwind Holding's group is pinned; Acme's own pin, inside it, splits nothing.
    expect(splits.map((row) => row.project.name)).toEqual(["House move"]);
    expect(separatesPinnedGroup(rows, 0, pins)).toBe(false);
  });
});

describe("filterProjectTreeRows", () => {
  const rows = projectTreeRows(ALL, NO_PINS, { g1: 3, house: 2, [DEFAULT_PROJECT_ID]: 1 });

  it("a search match keeps its ancestors", () => {
    expect(names(filterProjectTreeRows(rows, "acme"))).toEqual(["Northwind Holding", "  Europe", "    Acme Ltd"]);
    // A description matches as the name does.
    expect(names(filterProjectTreeRows(rows, "CUSTOMER"))).toEqual(["Northwind Holding", "  Europe", "    Acme Ltd"]);
    expect(filterProjectTreeRows(rows, "nothing like it")).toEqual([]);
  });

  it("an excluded project keeps its ancestors and children", () => {
    // A leaf goes, and its parents stay.
    expect(names(filterProjectTreeRows(rows, "", ["acme"]))).toEqual([
      "Northwind Holding",
      "  Beta GmbH",
      "  Europe",
      "House move",
      "Default Project",
    ]);
    // A parent stays only as an excluded row, so Acme never reads as Beta's child.
    const withoutEurope = filterProjectTreeRows(rows, "", ["europe"]);
    expect(names(withoutEurope)).toEqual([
      "Northwind Holding",
      "  Beta GmbH",
      "  Europe",
      "    Acme Ltd",
      "House move",
      "Default Project",
    ]);
    expect(withoutEurope.filter((row) => row.excluded).map((row) => row.project.id)).toEqual(["europe"]);
    // Excluding the whole branch leaves nothing of it to hold up.
    expect(names(filterProjectTreeRows(rows, "", ["europe", "acme"]))).not.toContain("  Europe");
  });

  it("marks the ancestors a search keeps only to say where a match sits", () => {
    const flags = (filtered: ReturnType<typeof filterProjectTreeRows>) =>
      filtered.map((row) => [row.project.id, row.context === true]);
    expect(flags(filterProjectTreeRows(rows, "acme"))).toEqual([
      ["g1", true],
      ["europe", true],
      ["acme", false],
    ]);
    // An ancestor that matches as well is a result of its own.
    expect(flags(filterProjectTreeRows(rows, "o")).slice(0, 3)).toEqual([
      ["g1", false],
      ["europe", false],
      ["acme", false],
    ]);
    // With no search every row stands for itself; an excluded parent is `excluded`, not context.
    expect(filterProjectTreeRows(rows, "", ["europe"]).some((row) => row.context)).toBe(false);
  });

  it("an excluded match neither shows nor keeps its ancestors", () => {
    expect(names(filterProjectTreeRows(rows, "acme", ["acme"]))).toEqual([]);
  });
});

describe("validParentOptions", () => {
  it("valid parents exclude Default, the project, its descendants and anything too deep", () => {
    const ids = (projectId: string | null) =>
      validParentOptions(ALL, projectId, 3).map((project) => project.id).sort();

    // A new project can sit under any level-1 or level-2 project.
    expect(ids(null)).toEqual(["beta", "europe", "g1", "house"]);
    // Europe moves with Acme under it, so only a level-1 parent keeps the tree within three.
    expect(ids("europe")).toEqual(["g1", "house"]);
    // Northwind Holding's subtree is already three levels, so nothing can hold it.
    expect(ids("g1")).toEqual([]);
    // Acme has no children, so any level-1 or level-2 project can hold it.
    expect(ids("acme")).toEqual(["beta", "europe", "g1", "house"]);
    // Default Project is never offered, and a runtime with no tree offers nothing.
    expect(validParentOptions(ALL, null, 1)).toEqual([]);
  });
});

describe("projectAncestors, projectBreadcrumb and projectChildren", () => {
  it("the breadcrumb reads top level first", () => {
    expect(projectAncestors(ALL, "acme").map((project) => project.id)).toEqual(["europe", "g1"]);
    expect(projectBreadcrumb(ALL, "acme")).toBe("Northwind Holding › Europe");
    expect(projectBreadcrumb(ALL, "acme", { includeSelf: true })).toBe("Northwind Holding › Europe › Acme Ltd");
    expect(projectBreadcrumb(ALL, "g1")).toBe("");
    expect(projectBreadcrumb(ALL, "g1", { includeSelf: true })).toBe("");
  });

  it("lists a project's children by name", () => {
    expect(projectChildren(ALL, "g1").map((project) => project.name)).toEqual(["Beta GmbH", "Europe"]);
    expect(projectChildren(ALL, "house")).toEqual([]);
  });

  it("stops an ancestor walk on a parent cycle", () => {
    const a = { id: "a", name: "A", parentId: "b" };
    const b = { id: "b", name: "B", parentId: "a" };
    expect(projectAncestors([a, b], "a").map((project) => project.id)).toEqual(["b"]);
  });
});

describe("projectDescendants", () => {
  it("lists every level below a project, nearest level first", () => {
    expect(projectDescendants(ALL, "g1").map((project) => project.name)).toEqual(["Beta GmbH", "Europe", "Acme Ltd"]);
    expect(projectDescendants(ALL, "europe").map((project) => project.name)).toEqual(["Acme Ltd"]);
    expect(projectDescendants(ALL, "acme")).toEqual([]);
  });

  it("ends on a parent cycle without listing the project itself", () => {
    const a = { id: "a", name: "A", parentId: "b" };
    const b = { id: "b", name: "B", parentId: "a" };
    expect(projectDescendants([a, b], "a").map((project) => project.id)).toEqual(["b"]);
  });
});
