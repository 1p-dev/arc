import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { updateKnowledgeInheritance } from "./knowledge-inheritance-update.js";
import { readNamedOnlyItemIds, readPassOnOffItemIds } from "./knowledge-inheritance.js";
import { exportKnowledgeSettings, readKnowledgeSetting, setKnowledgeSetting } from "./knowledge-settings.js";
import {
  createProject,
  deleteLinksForEntity,
  deleteProject,
  setProjectDefaultWorkspace,
  setProjectLink,
  setSystemAgentIds,
} from "./store.js";

let directory = "";

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "knowledge-settings-"));
  vi.stubEnv("PLAYER_ONE_STATE_DIR", join(directory, "state"));
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
  setSystemAgentIds([]);
});

afterEach(() => {
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

function rowCount(): number {
  return (getPlayerOneDb().prepare("SELECT COUNT(*) AS n FROM project_knowledge_settings").get() as { n: number }).n;
}

describe("project_knowledge_settings", () => {
  it("defaults store no row and a row back at defaults is deleted", () => {
    const project = createProject({ name: "Holding" });
    setKnowledgeSetting({ projectId: project.id, itemType: "memory", itemId: "policies", passOn: true });
    expect(rowCount()).toBe(0);

    setKnowledgeSetting({ projectId: project.id, itemType: "memory", itemId: "policies", passOn: false });
    expect(readKnowledgeSetting(getPlayerOneDb(), project.id, "memory", "policies")).toEqual({
      passOn: false,
      inheritedAccess: null,
    });
    expect(rowCount()).toBe(1);

    // Repeating the same write changes nothing.
    setKnowledgeSetting({ projectId: project.id, itemType: "memory", itemId: "policies", passOn: false });
    expect(rowCount()).toBe(1);

    setKnowledgeSetting({ projectId: project.id, itemType: "memory", itemId: "policies", passOn: true });
    expect(rowCount()).toBe(0);
    expect(exportKnowledgeSettings()).toEqual([]);
  });

  it("manage is never stored: following the level above is no row at all", () => {
    const parent = createProject({ name: "Parent" });
    const child = createProject({ name: "Child", parentId: parent.id });
    setProjectLink({ projectId: parent.id, entityType: "memory", entityId: "policies", access: "manage" });

    updateKnowledgeInheritance({ projectId: child.id, itemType: "memory", itemId: "policies", access: "use" });
    expect(exportKnowledgeSettings()).toEqual([expect.objectContaining({ inheritedAccess: "use" })]);
    const result = updateKnowledgeInheritance({
      projectId: child.id,
      itemType: "memory",
      itemId: "policies",
      access: "manage",
    });
    expect(result).toMatchObject({ access: "manage", passOn: true });
    expect(rowCount()).toBe(0);

    // The column refuses it too, whatever writes there.
    expect(() =>
      getPlayerOneDb()
        .prepare(
          `INSERT INTO project_knowledge_settings (project_id, item_type, item_id, pass_on, inherited_access, updated_at)
           VALUES (?, 'memory', 'policies', 1, 'manage', '2026-11-01T00:00:00.000Z')`,
        )
        .run(child.id),
    ).toThrow(/CHECK constraint failed/);
  });

  it("settings go with a deleted item and with a deleted project", () => {
    const parent = createProject({ name: "Parent" });
    const child = createProject({ name: "Child", parentId: parent.id });
    setProjectLink({ projectId: parent.id, entityType: "memory", entityId: "policies", access: "manage" });
    setProjectLink({ projectId: parent.id, entityType: "workspace", entityId: "contacts", access: "manage" });
    setKnowledgeSetting({ projectId: parent.id, itemType: "memory", itemId: "policies", passOn: false });
    setKnowledgeSetting({ projectId: child.id, itemType: "memory", itemId: "policies", inheritedAccess: "none" });
    setKnowledgeSetting({ projectId: child.id, itemType: "workspace", itemId: "contacts", inheritedAccess: "use" });

    deleteLinksForEntity("memory", "policies");
    expect(exportKnowledgeSettings().map((row) => row.itemId)).toEqual(["contacts"]);

    deleteProject(child.id);
    expect(exportKnowledgeSettings()).toEqual([]);
  });

  it("the settings row is the exception in both directions", () => {
    const project = createProject({ name: "Holding" });
    setProjectLink({ projectId: project.id, entityType: "workspace", entityId: "holding-files", access: "manage" });
    setProjectDefaultWorkspace(project.id, "holding-files");
    setProjectLink({ projectId: project.id, entityType: "workspace", entityId: "contacts", access: "manage" });
    const read = (itemId: string) => readKnowledgeSetting(getPlayerOneDb(), project.id, "workspace", itemId);
    const write = (itemId: string, passOn: boolean) =>
      setKnowledgeSetting({ projectId: project.id, itemType: "workspace", itemId, passOn });

    // The defaults: the project's own default Workspace off, every other item on, and no rows.
    expect(read("holding-files")).toEqual({ passOn: false, inheritedAccess: null });
    expect(read("contacts")).toEqual({ passOn: true, inheritedAccess: null });
    expect([...readPassOnOffItemIds(project.id, "workspace")]).toEqual(["holding-files"]);
    write("holding-files", false);
    write("contacts", true);
    expect(rowCount()).toBe(0);

    // On is the stored exception for the default Workspace, off for everything else.
    write("holding-files", true);
    write("contacts", false);
    expect(exportKnowledgeSettings().map((row) => [row.itemId, row.passOn])).toEqual([
      ["contacts", false],
      ["holding-files", true],
    ]);
    expect([...readPassOnOffItemIds(project.id, "workspace")]).toEqual(["contacts"]);

    // Back at the defaults, both rows go.
    write("holding-files", false);
    write("contacts", true);
    expect(rowCount()).toBe(0);
  });

  // Frank, 2026-11-20: a repository space is searched only when named unless a
  // project switches it to automatic, as a rule in search rather than rows
  // written per project. The caller hands the rule the items named by default.
  it("automatic is stored outright only for an item named by default, and the default needs no row", () => {
    const project = createProject({ name: "Holding" });
    setProjectLink({ projectId: project.id, entityType: "memory", entityId: "repo", access: "use" });
    setProjectLink({ projectId: project.id, entityType: "memory", entityId: "notes", access: "use" });
    const byDefault = new Set(["repo"]);
    expect([...readNamedOnlyItemIds(project.id, "memory", byDefault)]).toEqual(["repo"]);
    expect(rowCount()).toBe(0);

    const auto = (itemId: string, namedByDefault: boolean) =>
      updateKnowledgeInheritance({
        projectId: project.id,
        itemType: "memory",
        itemId,
        searchMode: "auto",
        namedByDefault,
      });
    expect(auto("repo", true)).toMatchObject({ searchMode: "auto" });
    expect(auto("notes", false)).toMatchObject({ searchMode: "auto" });
    expect(exportKnowledgeSettings()).toEqual([expect.objectContaining({ itemId: "repo", searchMode: "auto" })]);
    expect([...readNamedOnlyItemIds(project.id, "memory", byDefault)]).toEqual([]);

    // Named again is stored as named; the default answers a project that stores nothing.
    expect(
      updateKnowledgeInheritance({
        projectId: project.id,
        itemType: "memory",
        itemId: "repo",
        searchMode: "named",
        namedByDefault: true,
      }),
    ).toMatchObject({ searchMode: "named" });
    expect([...readNamedOnlyItemIds(project.id, "memory", byDefault)]).toEqual(["repo"]);
  });

  it("named on a level above holds over automatic below, and automatic above passes down", () => {
    const parent = createProject({ name: "Parent" });
    const child = createProject({ name: "Child", parentId: parent.id });
    const later = createProject({ name: "Made later" });
    const byDefault = new Set(["repo"]);
    setKnowledgeSetting({ projectId: parent.id, itemType: "memory", itemId: "repo", searchMode: "auto" });
    expect(readNamedOnlyItemIds(child.id, "memory", byDefault).has("repo")).toBe(false);
    expect(readNamedOnlyItemIds(later.id, "memory", byDefault).has("repo")).toBe(true);

    setKnowledgeSetting({ projectId: parent.id, itemType: "memory", itemId: "repo", searchMode: "named" });
    setKnowledgeSetting({ projectId: child.id, itemType: "memory", itemId: "repo", searchMode: "auto" });
    expect(readNamedOnlyItemIds(child.id, "memory", byDefault).has("repo")).toBe(true);
  });

  it("the column takes named and auto and refuses anything else", () => {
    const project = createProject({ name: "Holding" });
    const insert = (itemId: string, mode: string) =>
      getPlayerOneDb()
        .prepare(
          `INSERT INTO project_knowledge_settings (project_id, item_type, item_id, pass_on, inherited_access, updated_at, search_mode)
           VALUES (?, 'memory', ?, 1, NULL, '2026-11-20T00:00:00.000Z', ?)`,
        )
        .run(project.id, itemId, mode);
    insert("a", "named");
    insert("b", "auto");
    expect(() => insert("c", "sometimes")).toThrow(/CHECK constraint failed/);
  });
});
