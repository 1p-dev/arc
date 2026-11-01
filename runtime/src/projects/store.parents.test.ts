import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveProjectAgentsFilePath } from "../instructions/store.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { onProjectsChanged } from "./events.js";
import { projectRefusalAnswer } from "./project-refusal.js";
import {
  createProject,
  deleteProject,
  getProject,
  listProjects,
  setProjectParent,
  setSessionProjectId,
  updateProject,
} from "./store.js";
import type { ProjectsChangedEvent } from "./types.js";

let directory = "";

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "project-parents-store-"));
  vi.stubEnv("PLAYER_ONE_STATE_DIR", join(directory, "state"));
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
});

afterEach(() => {
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

function captureEvents(): { events: ProjectsChangedEvent[]; stop: () => void } {
  const events: ProjectsChangedEvent[] = [];
  const stop = onProjectsChanged((event) => events.push(event));
  return { events, stop };
}

describe("project parents in the store", () => {
  it("deleting a project with children is refused before its instructions are touched", () => {
    const g1 = createProject({ name: "Northwind Holding" });
    createProject({ name: "Europe", parentId: g1.id });
    createProject({ name: "Beta GmbH", parentId: g1.id });
    // A project whose only content is its instruction file: the delete path
    // would clear that file first, so the refusal must come before it.
    const instructions = resolveProjectAgentsFilePath(g1.id);
    mkdirSync(dirname(instructions), { recursive: true });
    writeFileSync(instructions, "Group rules.\n");

    let refusal: unknown;
    try {
      deleteProject(g1.id);
    } catch (error) {
      refusal = error;
    }
    expect(projectRefusalAnswer(refusal)).toMatchObject({
      error: "project_has_children",
      message: "Move Beta GmbH and Europe out of Northwind Holding first.",
      children: [
        { id: expect.any(String), name: "Beta GmbH" },
        { id: expect.any(String), name: "Europe" },
      ],
    });
    expect(existsSync(instructions)).toBe(true);
    expect(getProject(g1.id)).not.toBeNull();
  });

  it("a refused parent creates no project", () => {
    const g1 = createProject({ name: "Northwind Holding" });
    const europe = createProject({ name: "Europe", parentId: g1.id });
    const acme = createProject({ name: "Acme Ltd", parentId: europe.id });
    const before = listProjects().map((project) => project.id);
    expect(() => createProject({ name: "Too Deep", parentId: acme.id })).toThrow("project_parent_too_deep");
    expect(() => createProject({ name: "Nowhere", parentId: "aaaaaaaa-0000-4000-8000-000000000009" })).toThrow(
      "project_parent_invalid",
    );
    expect(() => createProject({ name: "Path", parentId: "../../etc" })).toThrow("project_parent_invalid");
    expect(listProjects().map((project) => project.id)).toEqual(before);
  });

  it("a parent of null makes a project top level", () => {
    const g1 = createProject({ name: "Northwind Holding" });
    const europe = createProject({ name: "Europe", parentId: g1.id });
    expect(setProjectParent(europe.id, null).parentId).toBeNull();
    setProjectParent(europe.id, g1.id);
    // Undefined leaves the parent; null clears it.
    expect(updateProject(europe.id, { description: "EU arm" }).parentId).toBe(g1.id);
    expect(updateProject(europe.id, { parentId: null }).parentId).toBeNull();
  });

  it("a refused move leaves the rest of an update unwritten", () => {
    const g1 = createProject({ name: "Northwind Holding" });
    const europe = createProject({ name: "Europe", parentId: g1.id });
    expect(() => updateProject(g1.id, { name: "Renamed", parentId: europe.id })).toThrow("project_parent_cycle");
    expect(getProject(g1.id)).toMatchObject({ name: "Northwind Holding", parentId: null });
  });

  it("concurrent moves cannot build a cycle", () => {
    const a = createProject({ name: "Alpha" });
    const b = createProject({ name: "Bravo" });
    setProjectParent(a.id, b.id);
    // The second move reads the first one's write inside its own lock.
    expect(() => setProjectParent(b.id, a.id)).toThrow("project_parent_cycle");
    expect(getProject(b.id)?.parentId).toBeNull();
  });

  it("a move posts nothing to any chat", () => {
    const g1 = createProject({ name: "Northwind Holding" });
    const europe = createProject({ name: "Europe" });
    const acme = createProject({ name: "Acme Ltd", parentId: europe.id });
    setSessionProjectId("agent:main:europe-chat", europe.id);
    setSessionProjectId("agent:main:acme-chat", acme.id);
    const db = getPlayerOneDb();
    const sessionsBefore = db.prepare("SELECT * FROM session_projects ORDER BY session_key").all();
    const { events, stop } = captureEvents();
    try {
      setProjectParent(europe.id, g1.id);
    } finally {
      stop();
    }
    expect(db.prepare("SELECT * FROM session_projects ORDER BY session_key").all()).toEqual(sessionsBefore);
    expect(events).toEqual([{ action: "parent_set", projectId: europe.id, parentId: g1.id, previousParentId: null }]);
    expect(existsSync(join(directory, "state", "agents"))).toBe(false);
  });

  it("setting the parent it already has changes nothing and says nothing", () => {
    const g1 = createProject({ name: "Northwind Holding" });
    const europe = createProject({ name: "Europe", parentId: g1.id });
    const { events, stop } = captureEvents();
    try {
      setProjectParent(europe.id, g1.id);
    } finally {
      stop();
    }
    expect(events).toEqual([]);
  });
});
