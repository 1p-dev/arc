import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { listProjectAncestors } from "./ancestry.js";
import { setKnowledgeSetting } from "./knowledge-settings.js";
import {
  createProject,
  listLinksForProject,
  resolveEntityLinks,
  setGlobalLink,
  setProjectLink,
  setProjectParent,
  setSystemAgentIds,
  type ResolvedEntityLink,
} from "./store.js";
import { DEFAULT_PROJECT_ID } from "./types.js";

/**
 * `resolveEntityLinks` is the one merge point for a project's Memory Spaces
 * and Workspaces (planning/projects/project-parents.md C4). These pin what it
 * takes from the project tree, what it never takes, and that it survives a
 * tree nobody should be able to build.
 */

let directory = "";

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "store-inherited-links-"));
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
  setSystemAgentIds([]);
});

afterEach(() => {
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

function byId(links: ResolvedEntityLink[]): Map<string, ResolvedEntityLink> {
  return new Map(links.map((link) => [link.entityId, link]));
}

function memoryIds(projectId: string): string[] {
  return resolveEntityLinks({ projectId, entityType: "memory" }).map((link) => link.entityId);
}

/** Write a parent pointer the store would refuse, as a hand-edited database would hold. */
function forceParent(projectId: string, parentId: string | null): void {
  getPlayerOneDb().prepare("UPDATE projects SET parent_id = ? WHERE id = ?").run(parentId, projectId);
}

describe("inherited links in resolveEntityLinks", () => {
  it("memory and workspace links include passed-on ancestor items with provenance, three levels deep", () => {
    const g1 = createProject({ name: "Northwind Holding" });
    const europe = createProject({ name: "Europe", parentId: g1.id });
    const acme = createProject({ name: "Acme Ltd", parentId: europe.id });
    setProjectLink({ projectId: g1.id, entityType: "memory", entityId: "group-policies", access: "manage" });
    setProjectLink({ projectId: europe.id, entityType: "memory", entityId: "eu-regulations", access: "use" });
    setProjectLink({ projectId: g1.id, entityType: "workspace", entityId: "group-contacts", access: "manage" });
    setProjectLink({ projectId: acme.id, entityType: "memory", entityId: "pricing", access: "use" });
    setProjectLink({ projectId: g1.id, entityType: "memory", entityId: "pricing", access: "manage" });

    const memories = byId(resolveEntityLinks({ projectId: acme.id, entityType: "memory" }));
    expect(memories.get("group-policies")).toMatchObject({
      access: "manage",
      projectAccess: null,
      projectIds: [],
      inherited: { access: "manage", fromProjectId: g1.id, fromProjectName: "Northwind Holding", depth: 2 },
    });
    expect(memories.get("eu-regulations")).toMatchObject({
      access: "use",
      inherited: { access: "use", fromProjectId: europe.id, depth: 1 },
    });
    // Acme's own `use` and the inherited `manage` combine to manage; the
    // direct half stays direct.
    expect(memories.get("pricing")).toMatchObject({
      access: "manage",
      projectAccess: "use",
      projectIds: [acme.id],
      inherited: { access: "manage", fromProjectId: g1.id },
    });
    expect(
      byId(resolveEntityLinks({ projectId: acme.id, entityType: "workspace" })).get("group-contacts"),
    ).toMatchObject({ access: "manage", inherited: { fromProjectId: g1.id, depth: 2 } });

    // Never materialized: the child's own rows are untouched.
    expect(listLinksForProject(acme.id, "memory").map((link) => link.entityId)).toEqual(["pricing"]);
    // Nothing flows up.
    expect(memoryIds(g1.id)).not.toContain("eu-regulations");
  });

  it("jobs and other entity types never inherit", () => {
    const parent = createProject({ name: "Parent" });
    const child = createProject({ name: "Child", parentId: parent.id });
    for (const entityType of ["job", "flow", "scheduled_task", "contact_list"] as const) {
      setProjectLink({ projectId: parent.id, entityType, entityId: `${entityType}-one`, access: "manage" });
      expect(resolveEntityLinks({ projectId: child.id, entityType })).toEqual([]);
    }
  });

  it("member projects (#285) are not walked for ancestors", () => {
    const memberParent = createProject({ name: "Member parent" });
    const member = createProject({ name: "Member", parentId: memberParent.id });
    const current = createProject({ name: "Current" });
    setProjectLink({ projectId: member.id, entityType: "workspace", entityId: "member-own", access: "manage" });
    setProjectLink({
      projectId: memberParent.id,
      entityType: "workspace",
      entityId: "member-parent",
      access: "manage",
    });

    const ids = resolveEntityLinks({
      projectId: current.id,
      memberProjectIds: [member.id],
      entityType: "workspace",
    }).map((link) => link.entityId);
    expect(ids).toEqual(["member-own"]);
    // With no current project the member stands in and still walks nothing.
    expect(
      resolveEntityLinks({ projectId: member.id, inheritFromAncestors: false, entityType: "workspace" }).map(
        (link) => link.entityId,
      ),
    ).toEqual(["member-own"]);
  });

  it("a pass-on change takes effect on the next call (nothing cached)", () => {
    const parent = createProject({ name: "Parent" });
    const child = createProject({ name: "Child" });
    setProjectLink({ projectId: parent.id, entityType: "memory", entityId: "policies", access: "use" });
    expect(memoryIds(child.id)).toEqual([]);

    setProjectParent(child.id, parent.id);
    expect(memoryIds(child.id)).toEqual(["policies"]);

    setKnowledgeSetting({ projectId: parent.id, itemType: "memory", itemId: "policies", passOn: false });
    expect(memoryIds(child.id)).toEqual([]);

    setKnowledgeSetting({ projectId: parent.id, itemType: "memory", itemId: "policies", passOn: true });
    setKnowledgeSetting({ projectId: child.id, itemType: "memory", itemId: "policies", inheritedAccess: "none" });
    expect(memoryIds(child.id)).toEqual([]);

    setProjectParent(child.id, null);
    setKnowledgeSetting({ projectId: child.id, itemType: "memory", itemId: "policies", inheritedAccess: null });
    expect(memoryIds(child.id)).toEqual([]);
  });

  it("an item removed at a middle level does not reach the grandchild", () => {
    const g1 = createProject({ name: "Northwind Holding" });
    const europe = createProject({ name: "Europe", parentId: g1.id });
    const acme = createProject({ name: "Acme Ltd", parentId: europe.id });
    setProjectLink({ projectId: g1.id, entityType: "memory", entityId: "treasury", access: "manage" });
    setKnowledgeSetting({ projectId: europe.id, itemType: "memory", itemId: "treasury", inheritedAccess: "none" });
    expect(memoryIds(europe.id)).not.toContain("treasury");
    expect(memoryIds(acme.id)).not.toContain("treasury");
  });

  it("a child cannot exceed the level above", () => {
    const g1 = createProject({ name: "Northwind Holding" });
    const europe = createProject({ name: "Europe", parentId: g1.id });
    const acme = createProject({ name: "Acme Ltd", parentId: europe.id });
    setProjectLink({ projectId: g1.id, entityType: "workspace", entityId: "contacts", access: "manage" });
    setKnowledgeSetting({ projectId: europe.id, itemType: "workspace", itemId: "contacts", inheritedAccess: "use" });
    expect(byId(resolveEntityLinks({ projectId: acme.id, entityType: "workspace" })).get("contacts")).toMatchObject({
      access: "use",
      inherited: { access: "use" },
    });
  });

  it("Global stays beside inheritance: the higher of the two wins", () => {
    const parent = createProject({ name: "Parent" });
    const child = createProject({ name: "Child", parentId: parent.id });
    setProjectLink({ projectId: parent.id, entityType: "memory", entityId: "handbook", access: "use" });
    setGlobalLink({ entityType: "memory", entityId: "handbook", access: "manage" });
    expect(byId(resolveEntityLinks({ projectId: child.id, entityType: "memory" })).get("handbook")).toMatchObject({
      access: "manage",
      global: true,
      globalAccess: "manage",
      inherited: { access: "use" },
    });
  });

  it("a cyclic chain written straight to the table terminates and inherits each item once", () => {
    const a = createProject({ name: "A" });
    const b = createProject({ name: "B" });
    setProjectLink({ projectId: a.id, entityType: "memory", entityId: "from-a", access: "use" });
    setProjectLink({ projectId: b.id, entityType: "memory", entityId: "from-b", access: "use" });
    forceParent(a.id, b.id);
    forceParent(b.id, a.id);

    expect(memoryIds(a.id)).toEqual(["from-a", "from-b"]);
    expect(memoryIds(b.id)).toEqual(["from-a", "from-b"]);
    forceParent(a.id, a.id);
    expect(memoryIds(a.id)).toEqual(["from-a"]);
  });

  it("a hand-edited chain four deep only passes down three levels", () => {
    const level1 = createProject({ name: "Level 1" });
    const level2 = createProject({ name: "Level 2", parentId: level1.id });
    const level3 = createProject({ name: "Level 3", parentId: level2.id });
    const level4 = createProject({ name: "Level 4" });
    forceParent(level4.id, level3.id);
    setProjectLink({ projectId: level1.id, entityType: "memory", entityId: "top", access: "use" });
    setProjectLink({ projectId: level2.id, entityType: "memory", entityId: "second", access: "use" });

    expect(memoryIds(level3.id)).toEqual(["second", "top"]);
    expect(memoryIds(level4.id)).toEqual(["second"]);
  });

  it("a hand-edited pointer never puts Default Project in the tree on the read path", () => {
    const top = createProject({ name: "Top" });
    const child = createProject({ name: "Child", parentId: top.id });
    setProjectLink({ projectId: top.id, entityType: "memory", entityId: "top-memory", access: "manage" });
    setProjectLink({ projectId: top.id, entityType: "workspace", entityId: "top-files", access: "manage" });
    setProjectLink({ projectId: DEFAULT_PROJECT_ID, entityType: "memory", entityId: "default-memory", access: "use" });
    const workspaceIds = (projectId: string) =>
      resolveEntityLinks({ projectId, entityType: "workspace" }).map((link) => link.entityId);

    // Default Project under Top: every unfiled session would get Top's knowledge.
    forceParent(DEFAULT_PROJECT_ID, top.id);
    expect(listProjectAncestors(DEFAULT_PROJECT_ID)).toEqual([]);
    expect(memoryIds(DEFAULT_PROJECT_ID)).toEqual(["default-memory"]);
    expect(workspaceIds(DEFAULT_PROJECT_ID)).not.toContain("top-files");
    forceParent(DEFAULT_PROJECT_ID, null);

    // Top under Default Project: Default's links would flow into Top and Child.
    forceParent(top.id, DEFAULT_PROJECT_ID);
    expect(listProjectAncestors(top.id)).toEqual([]);
    expect(listProjectAncestors(child.id).map((level) => level.id)).toEqual([top.id]);
    expect(memoryIds(top.id)).toEqual(["top-memory"]);
    expect(memoryIds(child.id)).toEqual(["top-memory"]);
  });
});
