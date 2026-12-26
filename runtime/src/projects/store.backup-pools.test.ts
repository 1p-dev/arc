import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { readProjectPoolPolicyStrict } from "./pool-read.js";
import {
  applyProjectGraph,
  createProject,
  exportProjectsBackupState,
  getProject,
  restoreProjectsBackupState,
  snapshotProjectGraph,
  updateProject,
  type ProjectsBackupState,
} from "./store.js";
import { DEFAULT_PROJECT_ID } from "./types.js";

let directory = "";

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "project-pools-backup-"));
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
});

afterEach(() => {
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

describe("project account pool fields in store, logical backup, and project graph", () => {
  it("creates, updates, clears, and round-trips allowedPools and defaultPoolId through backup snapshots", () => {
    const studio = createProject({
      name: "Studio",
      allowedPools: ["default", "studio-pool", "studio-pool"],
      defaultPoolId: "studio-pool",
    });
    expect(studio.allowedPools).toEqual(["default", "studio-pool"]);
    expect(studio.defaultPoolId).toBe("studio-pool");

    const plain = createProject({ name: "Plain" });
    expect(plain.allowedPools).toBeUndefined();
    expect(plain.defaultPoolId).toBeUndefined();

    const snapshot = exportProjectsBackupState();
    const exportedStudio = snapshot.projects.find((p) => p.id === studio.id);
    expect(exportedStudio?.allowedPools).toEqual(["default", "studio-pool"]);
    expect(exportedStudio?.defaultPoolId).toBe("studio-pool");
    expect(snapshot.projects.find((p) => p.id === plain.id)?.allowedPools).toBeUndefined();

    // Mutate and clear, then restore from snapshot.
    const cleared = updateProject(studio.id, { allowedPools: null, defaultPoolId: null });
    expect(cleared.allowedPools).toBeUndefined();
    expect(cleared.defaultPoolId).toBeUndefined();

    restoreProjectsBackupState(snapshot);
    expect(getProject(studio.id)?.allowedPools).toEqual(["default", "studio-pool"]);
    expect(getProject(studio.id)?.defaultPoolId).toBe("studio-pool");
    expect(getProject(plain.id)?.allowedPools).toBeUndefined();
    expect(getProject(plain.id)?.defaultPoolId).toBeUndefined();
  });

  it("restores older snapshots that omit allowedPools and defaultPoolId without error", () => {
    const project = createProject({
      name: "Legacy Test",
      allowedPools: ["default"],
      defaultPoolId: "default",
    });
    const snapshot = exportProjectsBackupState();
    const legacySnapshot: ProjectsBackupState = {
      ...snapshot,
      projects: snapshot.projects.map(({ allowedPools: _a, defaultPoolId: _d, ...rest }) => rest),
    };
    restoreProjectsBackupState(legacySnapshot);
    expect(getProject(project.id)?.allowedPools).toBeUndefined();
    expect(getProject(project.id)?.defaultPoolId).toBeUndefined();
  });

  it("rejects crafted pool IDs in backup snapshots before mutating any rows", () => {
    const project = createProject({
      name: "Guarded",
      allowedPools: ["default"],
      defaultPoolId: "default",
    });
    const snapshot = exportProjectsBackupState();

    const badDefault: ProjectsBackupState = {
      ...snapshot,
      projects: snapshot.projects.map((p) => (p.id === project.id ? { ...p, defaultPoolId: "../escape" } : p)),
    };
    expect(() => restoreProjectsBackupState(badDefault)).toThrow("project_pool_id_invalid");

    const badAllowed: ProjectsBackupState = {
      ...snapshot,
      projects: snapshot.projects.map((p) => (p.id === project.id ? { ...p, allowedPools: ["default", "   "] } : p)),
    };
    expect(() => restoreProjectsBackupState(badAllowed)).toThrow("project_allowed_pools_invalid");
    expect(getProject(project.id)?.defaultPoolId).toBe("default");
  });

  it("carries allowedPools and defaultPoolId through snapshotProjectGraph and applyProjectGraph", () => {
    const source = createProject({
      name: "Client Alpha",
      allowedPools: ["client-alpha", "default"],
      defaultPoolId: "client-alpha",
    });
    const graph = snapshotProjectGraph({ kind: "project", projectId: source.id });
    expect(graph.projects[0]?.allowedPools).toEqual(["client-alpha", "default"]);
    expect(graph.projects[0]?.defaultPoolId).toBe("client-alpha");

    const targetId = "aaaaaaaa-0000-4000-8000-000000000099";
    applyProjectGraph({
      projects: [
        {
          targetId,
          name: "Client Alpha Imported",
          description: null,
          create: true,
          allowedPools: graph.projects[0]?.allowedPools,
          defaultPoolId: graph.projects[0]?.defaultPoolId,
        },
      ],
      memberships: [],
    });
    expect(getProject(targetId)?.allowedPools).toEqual(["client-alpha", "default"]);
    expect(getProject(targetId)?.defaultPoolId).toBe("client-alpha");
    expect(getProject(DEFAULT_PROJECT_ID)?.defaultPoolId).toBeUndefined();

    // Existing project (e.g., Default Project on full restore) updates pools when supplied and preserves when omitted.
    applyProjectGraph({
      projects: [
        {
          targetId: DEFAULT_PROJECT_ID,
          name: "Default Project",
          description: null,
          create: false,
          allowedPools: ["default", "studio"],
          defaultPoolId: "studio",
        },
      ],
      memberships: [],
    });
    expect(getProject(DEFAULT_PROJECT_ID)?.allowedPools).toEqual(["default", "studio"]);
    expect(getProject(DEFAULT_PROJECT_ID)?.defaultPoolId).toBe("studio");

    applyProjectGraph({
      projects: [
        {
          targetId: DEFAULT_PROJECT_ID,
          name: "Default Project",
          description: null,
          create: false,
        },
      ],
      memberships: [],
    });
    expect(getProject(DEFAULT_PROJECT_ID)?.allowedPools).toEqual(["default", "studio"]);
    expect(getProject(DEFAULT_PROJECT_ID)?.defaultPoolId).toBe("studio");
  });
});

describe("a project whose stored allowed pools can't be read", () => {
  function damagedProject(): string {
    const { id } = createProject({ name: "Client work", allowedPools: ["studio"] });
    getPlayerOneDb().prepare("UPDATE projects SET allowed_pools_json = '[' WHERE id = ?").run(id);
    return id;
  }

  it("says so, and stays so when it is renamed or its default pool alone is changed", () => {
    const id = damagedProject();
    expect(getProject(id)).toMatchObject({ allowedPoolsUnreadable: true });
    updateProject(id, { name: "Client work, renamed" });
    updateProject(id, { defaultPoolId: "studio" });
    expect(getProject(id)).toMatchObject({ name: "Client work, renamed", allowedPoolsUnreadable: true });
    expect(readProjectPoolPolicyStrict(id).status).toBe("unavailable");
  });

  it.each([
    ["a new list", ["studio"], { allowedPools: ["studio"] }],
    ["no list", null, {}],
  ])("reads again once %s is saved", (_label, allowedPools, expected) => {
    const id = damagedProject();
    const saved = updateProject(id, { allowedPools });
    expect(saved).toMatchObject(expected);
    expect(saved).not.toHaveProperty("allowedPoolsUnreadable");
    expect(readProjectPoolPolicyStrict(id)).toEqual({ status: "present", ...expected });
  });

  it("is restored, and copied to another install, as unreadable", () => {
    const id = damagedProject();
    const graph = snapshotProjectGraph({ kind: "project", projectId: id });
    restoreProjectsBackupState(exportProjectsBackupState());
    expect(readProjectPoolPolicyStrict(id).status).toBe("unavailable");

    const targetId = "aaaaaaaa-0000-4000-8000-000000000098";
    applyProjectGraph({
      projects: [
        {
          targetId,
          name: "Copied",
          description: null,
          create: true,
          allowedPoolsUnreadable: graph.projects[0]?.allowedPoolsUnreadable,
        },
      ],
      memberships: [],
    });
    expect(readProjectPoolPolicyStrict(targetId).status).toBe("unavailable");
  });

  it("is given to a project already here, with its default pool, only when the graph says so", () => {
    updateProject(DEFAULT_PROJECT_ID, { allowedPools: ["studio"], defaultPoolId: "studio" });
    const project = { targetId: DEFAULT_PROJECT_ID, name: "Default Project", description: null, create: false };
    applyProjectGraph({ projects: [project], memberships: [] });
    expect(getProject(DEFAULT_PROJECT_ID)).toMatchObject({ allowedPools: ["studio"], defaultPoolId: "studio" });

    applyProjectGraph({
      projects: [{ ...project, allowedPoolsUnreadable: true, defaultPoolId: "client" }],
      memberships: [],
    });
    expect(getProject(DEFAULT_PROJECT_ID)).toMatchObject({ allowedPoolsUnreadable: true, defaultPoolId: "client" });
    expect(readProjectPoolPolicyStrict(DEFAULT_PROJECT_ID).status).toBe("unavailable");
  });
});
