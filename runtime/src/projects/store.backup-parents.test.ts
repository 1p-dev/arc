import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import {
  createProject,
  exportProjectsBackupState,
  listProjects,
  restoreProjectsBackupState,
  setProjectParent,
  type ProjectsBackupState,
} from "./store.js";
import { DEFAULT_PROJECT_ID } from "./types.js";

let directory = "";

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "project-parents-backup-"));
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
});

afterEach(() => {
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

function holding() {
  const g1 = createProject({ name: "Northwind Holding" });
  const europe = createProject({ name: "Europe", parentId: g1.id });
  const acme = createProject({ name: "Acme Ltd", parentId: europe.id });
  return { g1, europe, acme };
}

function parents(): Record<string, string | null> {
  return Object.fromEntries(listProjects().map((project) => [project.name, project.parentId]));
}

const EXTRA = "bbbbbbbb-0000-4000-8000-000000000001";

function withProject(state: ProjectsBackupState, id: string, name: string, parentId: string | null) {
  const template = state.projects[0];
  return { ...state, projects: [...state.projects, { ...template, id, name, parentId, defaultWorkspaceId: null }] };
}

describe("project parents in the logical backup snapshot", () => {
  it("the logical snapshot round-trips parents", () => {
    const { g1, europe } = holding();
    const snapshot = exportProjectsBackupState();
    expect(snapshot.projects.find((project) => project.name === "Europe")?.parentId).toBe(g1.id);
    // Children listed before their parents still restore: the restore inserts parents first.
    restoreProjectsBackupState({ ...snapshot, projects: snapshot.projects.toReversed() });
    expect(parents()).toEqual({
      "Default Project": null,
      "Northwind Holding": null,
      Europe: g1.id,
      "Acme Ltd": europe.id,
    });
  });

  it("a snapshot without parentId restores flat", () => {
    holding();
    const snapshot = exportProjectsBackupState();
    const older = {
      ...snapshot,
      projects: snapshot.projects.map(({ parentId: _parentId, ...project }) => project),
    };
    restoreProjectsBackupState(older);
    expect(Object.values(parents()).every((parentId) => parentId === null)).toBe(true);
  });

  it("the restore's single DELETE of every project still succeeds with parents in place", () => {
    const { g1, europe } = holding();
    const snapshot = exportProjectsBackupState();
    setProjectParent(europe.id, null);
    restoreProjectsBackupState(snapshot);
    expect(parents().Europe).toBe(g1.id);
  });

  type Ids = ReturnType<typeof holding>;
  const crafted: Array<[string, (state: ProjectsBackupState, ids: Ids) => ProjectsBackupState, string]> = [
    [
      "a cycle",
      (state, ids) => ({
        ...state,
        projects: state.projects.map((project) =>
          project.id === ids.g1.id ? { ...project, parentId: ids.acme.id } : project,
        ),
      }),
      "project_parent_cycle",
    ],
    ["depth four", (state, ids) => withProject(state, EXTRA, "Lisbon", ids.acme.id), "project_parent_too_deep"],
    [
      "Default as parent",
      (state, ids) => ({
        ...state,
        projects: state.projects.map((project) =>
          project.id === ids.g1.id ? { ...project, parentId: DEFAULT_PROJECT_ID } : project,
        ),
      }),
      "project_parent_default_project",
    ],
    [
      "Default as child",
      (state, ids) => ({
        ...state,
        projects: state.projects.map((project) =>
          project.id === DEFAULT_PROJECT_ID ? { ...project, parentId: ids.g1.id } : project,
        ),
      }),
      "project_parent_default_project",
    ],
    [
      "an unknown parent",
      (state) => withProject(state, EXTRA, "Orphan", "cccccccc-0000-4000-8000-000000000001"),
      "project_parent_invalid",
    ],
    [
      "a path-like parent",
      (state) => withProject(state, EXTRA, "Escape", "../../projects/x"),
      "project_parent_invalid",
    ],
    [
      "a parent that is not a string",
      (state) => withProject(state, EXTRA, "Typed", 42 as unknown as string),
      "project_parent_invalid",
    ],
  ];
  it.each(crafted)("a crafted snapshot with %s is refused before any write", (_label, craft, code) => {
    const ids = holding();
    const snapshot = craft(exportProjectsBackupState(), ids);
    const loose = createProject({ name: "Made after the snapshot" });
    expect(() => restoreProjectsBackupState(snapshot)).toThrow(code);
    // Nothing was replaced: the project the snapshot does not hold is still here.
    expect(listProjects().some((project) => project.id === loose.id)).toBe(true);
    expect(parents().Europe).toBe(ids.g1.id);
  });
});
