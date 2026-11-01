import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import {
  deleteGlobalMemoryConnection,
  deleteProjectMemoryConnection,
  getGlobalMemoryConnection,
  getProjectMemoryConnection,
  listGlobalMemoryConnections,
  listProjectMemoryConnections,
  resolveMemoryConnections,
  setGlobalMemoryConnection,
  setProjectMemoryConnection,
} from "./memory-connections.js";
import {
  createProject,
  deleteLinksForEntity,
  getGlobalLink,
  getProjectLink,
  resolveEntityLinks,
  setGlobalLink,
  setProjectLink,
  setSystemAgentIds,
} from "./store.js";

let directory = "";

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "player-one-db-memory-connections-"));
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
  setSystemAgentIds([]);
});

afterEach(() => {
  setSystemAgentIds([]);
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

describe("Memory project connections", () => {
  it("defaults project links to read/search knowledge and persists explicit write access", () => {
    const project = createProject({ name: "One" });

    expect(setProjectMemoryConnection({ projectId: project.id, memoryId: "docs" })).toEqual(
      expect.objectContaining({
        scope: "project",
        projectId: project.id,
        memoryId: "docs",
        access: "knowledge",
      }),
    );
    expect(getProjectLink(project.id, "memory", "docs")?.access).toBe("use");

    setProjectMemoryConnection({
      projectId: project.id,
      memoryId: "docs",
      access: "knowledge_write",
    });
    expect(getProjectMemoryConnection(project.id, "docs")?.access).toBe("knowledge_write");
    expect(listProjectMemoryConnections(project.id)).toEqual([
      expect.objectContaining({ memoryId: "docs", access: "knowledge_write" }),
    ]);
    expect(() =>
      setProjectMemoryConnection({
        projectId: project.id,
        memoryId: "bad",
        access: "owner" as "knowledge",
      }),
    ).toThrow("invalid_memory_connection_access");
  });

  it("stores global policy independently and resolves the strongest of direct, parent and Global access", () => {
    const parent = createProject({ name: "Parent" });
    const child = createProject({ name: "Child", parentId: parent.id });
    setProjectMemoryConnection({ projectId: child.id, memoryId: "child-only" });
    setProjectMemoryConnection({ projectId: parent.id, memoryId: "shared" });
    setGlobalMemoryConnection({ memoryId: "shared", access: "knowledge_write" });
    setGlobalMemoryConnection({ memoryId: "global-only" });
    setProjectMemoryConnection({
      projectId: parent.id,
      memoryId: "inherited-write",
      access: "knowledge_write",
    });
    setGlobalMemoryConnection({ memoryId: "inherited-write" });

    expect(getGlobalMemoryConnection("shared")?.access).toBe("knowledge_write");
    expect(getGlobalLink("memory", "shared")?.access).toBe("manage");
    expect(
      listGlobalMemoryConnections()
        .map((connection) => connection.memoryId)
        .toSorted(),
    ).toEqual(["global-only", "inherited-write", "shared"]);
    const fromParent = { fromProjectId: parent.id, fromProjectName: "Parent", depth: 1 };
    // projectIds and projectAccess stay direct-only: the parent's links reach
    // the child as `inherited`, never as a link the child holds.
    expect(resolveMemoryConnections({ projectId: child.id })).toEqual([
      {
        memoryId: "child-only",
        access: "knowledge",
        projectAccess: "knowledge",
        globalAccess: null,
        projectIds: [child.id],
        global: false,
        inherited: null,
      },
      {
        memoryId: "global-only",
        access: "knowledge",
        projectAccess: null,
        globalAccess: "knowledge",
        projectIds: [],
        global: true,
        inherited: null,
      },
      {
        memoryId: "inherited-write",
        access: "knowledge_write",
        projectAccess: null,
        globalAccess: "knowledge",
        projectIds: [],
        global: true,
        inherited: { access: "knowledge_write", ...fromParent },
      },
      {
        memoryId: "shared",
        access: "knowledge_write",
        projectAccess: null,
        globalAccess: "knowledge_write",
        projectIds: [],
        global: true,
        inherited: { access: "knowledge", ...fromParent },
      },
    ]);
    // Nothing flows up: the parent never sees the child's own connection.
    expect(resolveMemoryConnections({ projectId: parent.id }).map((connection) => connection.memoryId)).not.toContain(
      "child-only",
    );
  });

  it("deletes exact project and global scopes without creating a Default Project fallback", () => {
    const project = createProject({ name: "One" });
    setProjectMemoryConnection({ projectId: project.id, memoryId: "docs" });
    setGlobalMemoryConnection({ memoryId: "docs" });

    expect(deleteProjectMemoryConnection(project.id, "docs")).toBe(true);
    expect(deleteProjectMemoryConnection(project.id, "docs")).toBe(false);
    expect(getProjectMemoryConnection(project.id, "docs")).toBeNull();
    expect(deleteGlobalMemoryConnection("docs")).toBe(true);
    expect(deleteGlobalMemoryConnection("docs")).toBe(false);
  });

  it("removes project and global scopes together when the resource is deleted", () => {
    const project = createProject({ name: "One" });
    setProjectMemoryConnection({ projectId: project.id, memoryId: "docs" });
    setGlobalMemoryConnection({ memoryId: "docs", access: "knowledge_write" });

    expect(deleteLinksForEntity("memory", "docs")).toBe(2);
    expect(getProjectMemoryConnection(project.id, "docs")).toBeNull();
    expect(getGlobalMemoryConnection("docs")).toBeNull();
    expect(deleteLinksForEntity("memory", "docs")).toBe(0);
  });

  it("exposes the same project, parent and global resolver for Workspaces", () => {
    const parent = createProject({ name: "Parent" });
    const child = createProject({ name: "Child", parentId: parent.id });
    setProjectLink({
      projectId: parent.id,
      entityType: "workspace",
      entityId: "workspace-one",
      access: "use",
    });
    setGlobalLink({ entityType: "workspace", entityId: "workspace-one", access: "manage" });
    setGlobalLink({ entityType: "workspace", entityId: "workspace-global" });

    expect(resolveEntityLinks({ projectId: child.id, entityType: "workspace" })).toEqual([
      {
        entityType: "workspace",
        entityId: "workspace-global",
        access: "use",
        projectAccess: null,
        globalAccess: "use",
        projectIds: [],
        global: true,
        inherited: null,
      },
      {
        entityType: "workspace",
        entityId: "workspace-one",
        access: "manage",
        projectAccess: null,
        globalAccess: "manage",
        projectIds: [],
        global: true,
        inherited: { access: "use", fromProjectId: parent.id, fromProjectName: "Parent", depth: 1 },
      },
    ]);
  });
});
