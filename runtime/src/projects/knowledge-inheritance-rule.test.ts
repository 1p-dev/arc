import { describe, expect, it } from "vitest";
import {
  resolveInheritance,
  type KnowledgeAccess,
  type KnowledgeItemType,
  type KnowledgeLevel,
  type KnowledgeSetting,
} from "./knowledge-inheritance-rule.js";

/**
 * The rule in private-repo/1p/plans/projects/sections/07-project-parents.md section 1, as a pure
 * function. The worked example is the plan's table, row by row: Northwind Holding
 * (level 1) › Europe (level 2) › Acme Ltd (level 3).
 */

type LevelSpec = {
  direct?: Record<string, KnowledgeAccess>;
  settings?: Record<string, Partial<KnowledgeSetting>>;
  defaultWorkspaceId?: string;
};

function level(projectId: string, projectName: string, spec: LevelSpec = {}): KnowledgeLevel {
  return {
    projectId,
    projectName,
    direct: new Map(Object.entries(spec.direct ?? {})),
    settings: new Map(
      Object.entries(spec.settings ?? {}).map(([itemId, setting]) => [
        itemId,
        { passOn: setting.passOn ?? true, inheritedAccess: setting.inheritedAccess ?? null },
      ]),
    ),
    defaultWorkspaceId: spec.defaultWorkspaceId ?? null,
  };
}

function resolve(itemType: KnowledgeItemType, levels: KnowledgeLevel[]) {
  return resolveInheritance(levels, itemType);
}

describe("the knowledge-inheritance rule", () => {
  it("the worked example resolves row by row", () => {
    const g1 = (spec: LevelSpec) => level("g1", "Northwind Holding", spec);
    const europe = (spec: LevelSpec) => level("europe", "Europe", spec);
    const acme = (spec: LevelSpec) => level("acme", "Acme Ltd", spec);

    const spaces = resolve("memory", [
      g1({
        direct: {
          "group-policies": "manage",
          "brand-and-tone": "use",
          "board-minutes": "manage",
          treasury: "manage",
          pricing: "manage",
        },
        settings: { "board-minutes": { passOn: false } },
      }),
      europe({ direct: { "eu-regulations": "manage" }, settings: { treasury: { passOn: false } } }),
      acme({ direct: { pricing: "use" } }),
    ]);
    // Group policies: From Northwind Holding, Use and update.
    expect(spaces.get("group-policies")).toMatchObject({
      access: "manage",
      ceiling: "manage",
      fromProjectId: "g1",
      fromProjectName: "Northwind Holding",
      depth: 2,
      ceilingProjectId: "g1",
      setting: null,
    });
    // Brand and tone: Use as knowledge; Use and update disabled, named after Northwind Holding.
    expect(spaces.get("brand-and-tone")).toMatchObject({
      access: "use",
      ceiling: "use",
      ceilingProjectName: "Northwind Holding",
      depth: 2,
    });
    // Board minutes: G1 does not pass it on, so it is not listed.
    expect(spaces.has("board-minutes")).toBe(false);
    // EU regulations: From Europe, Use and update.
    expect(spaces.get("eu-regulations")).toMatchObject({
      access: "manage",
      fromProjectName: "Europe",
      depth: 1,
      ceilingProjectName: "Europe",
    });
    // Treasury: Europe does not pass it on, so it is not listed.
    expect(spaces.has("treasury")).toBe(false);
    // Pricing: Acme's own `use` sits beside the inherited `manage`; the rule
    // reports the inherited half, the resolver takes the higher.
    expect(spaces.get("pricing")).toMatchObject({ access: "manage", fromProjectName: "Northwind Holding", depth: 2 });

    const workspaces = resolve("workspace", [
      g1({ direct: { "group-contacts": "manage", "g1-files": "manage" }, defaultWorkspaceId: "g1-files" }),
      europe({ settings: { "group-contacts": { inheritedAccess: "use" } } }),
      acme({}),
    ]);
    // G1 files: Northwind Holding's own default Workspace, which it does not pass on
    // unless switched on, so it is not listed.
    expect(workspaces.has("g1-files")).toBe(false);
    // Group contacts: Use files; the reason names Europe, the ceiling project.
    expect(workspaces.get("group-contacts")).toMatchObject({
      access: "use",
      ceiling: "use",
      fromProjectName: "Northwind Holding",
      depth: 2,
      ceilingProjectId: "europe",
      ceilingProjectName: "Europe",
    });

    const sources = resolve("source", [
      g1({ direct: { "market-data": "use" } }),
      europe({}),
      acme({ settings: { "market-data": { inheritedAccess: "none" } } }),
    ]);
    // Market data: removed at Acme, so it is listed with access none.
    expect(sources.get("market-data")).toMatchObject({
      itemType: "source",
      access: "none",
      ceiling: "use",
      setting: "none",
      fromProjectName: "Northwind Holding",
    });
  });

  it("nothing flows up or sideways", () => {
    const parent = level("parent", "Parent", { direct: { shared: "use" } });
    const child = level("child", "Child", { direct: { "child-only": "manage" } });
    const sibling = level("sibling", "Sibling", { direct: { "sibling-only": "manage" } });

    expect([...resolve("memory", [parent]).keys()]).toEqual([]);
    expect([...resolve("memory", [parent, child]).keys()]).toEqual(["shared"]);
    expect([...resolve("memory", [parent, sibling]).keys()]).toEqual(["shared"]);
    expect(resolve("memory", [parent, sibling]).has("child-only")).toBe(false);
  });

  it("a child never exceeds the level above", () => {
    const resolved = resolve("memory", [
      level("parent", "Parent", { direct: { notes: "use" } }),
      level("child", "Child", { settings: { notes: { inheritedAccess: null } } }),
    ]);
    expect(resolved.get("notes")).toMatchObject({ access: "use", ceiling: "use" });
  });

  it("pass-on off at a middle level stops a grandparent item", () => {
    const resolved = resolve("memory", [
      level("g1", "Northwind Holding", { direct: { policies: "manage" } }),
      level("europe", "Europe", { settings: { policies: { passOn: false } } }),
      level("acme", "Acme Ltd"),
    ]);
    expect(resolved.has("policies")).toBe(false);
  });

  it("an item removed at a middle level does not reach the level below", () => {
    const resolved = resolve("memory", [
      level("g1", "Northwind Holding", { direct: { policies: "manage" } }),
      level("europe", "Europe", { settings: { policies: { inheritedAccess: "none" } } }),
      level("acme", "Acme Ltd"),
    ]);
    expect(resolved.has("policies")).toBe(false);
  });

  it("a direct connection and an inherited one take the higher, and settings never lower a direct one", () => {
    // Europe connects it directly at `use` and caps what it inherits at none:
    // its own connection still reaches Acme.
    const resolved = resolve("memory", [
      level("g1", "Northwind Holding", { direct: { pricing: "manage" } }),
      level("europe", "Europe", { direct: { pricing: "use" }, settings: { pricing: { inheritedAccess: "none" } } }),
      level("acme", "Acme Ltd"),
    ]);
    expect(resolved.get("pricing")).toMatchObject({ access: "use", fromProjectId: "europe", depth: 1 });
  });

  it("Global stays outside the recursion", () => {
    // A level's input is its own connections only; a Global link is not one,
    // so an item connected nowhere in the chain never appears however it is
    // shared instance-wide.
    const resolved = resolve("memory", [level("parent", "Parent"), level("child", "Child")]);
    expect(resolved.size).toBe(0);
  });

  it("the origin is the nearest direct level and the ceiling project is the first level at the ceiling", () => {
    const resolved = resolve("workspace", [
      level("g1", "Northwind Holding", { direct: { contacts: "manage" } }),
      level("europe", "Europe", { direct: { contacts: "use" } }),
      level("acme", "Acme Ltd"),
    ]);
    // Europe connects it itself, so it is the origin; it also inherits manage
    // from G1, which makes its effective access manage, so it sets the ceiling.
    expect(resolved.get("contacts")).toMatchObject({
      fromProjectId: "europe",
      depth: 1,
      ceiling: "manage",
      ceilingProjectId: "europe",
      access: "manage",
    });
  });
});
