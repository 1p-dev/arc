/**
 * The Workspace / Memory-Space classification that decides which resources may
 * carry a Project link of their own.
 *
 * This is a project-isolation predicate: everything it calls "standalone" or
 * "shared" can be attached to a Project directly, and everything else follows
 * its owner. Getting it wrong in either direction is an access-control defect
 * (a private, agent-owned Space becoming Project-visible; a shared Workspace
 * losing the membership an operator set), so every branch is pinned here --
 * including the negative ones, which is where the interesting failures are.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closeOrchestrationDb as closeDb, getOrchestrationDb as getDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../runtime/src/player-one-db/orchestration-store.js";
import { isDirectProjectResourceLinkable, isStandaloneProjectWorkspaceId, projectWorkspaceOwnershipById } from "../../runtime/src/projects/workspace-scope.js";

let directory: string;

const TIMESTAMP = "2026-08-29T10:00:00.000Z";

function insertWorkspace(
  id: string,
  options: { localPath?: string; kind?: string | null; agentId?: string | null } = {},
): void {
  getDb()
    .prepare(
      `INSERT INTO workspaces (id, slug, name, localPath, kind, agentId, createdAt, updatedAt)
       VALUES (?, ?, ?, ?, COALESCE(?, 'workspace'), ?, ?, ?)`,
    )
    .run(
      id,
      id,
      id,
      options.localPath ?? `/srv/${id}`,
      options.kind ?? null,
      options.agentId ?? null,
      TIMESTAMP,
      TIMESTAMP,
    );
}

/** Registers a Space and answers its registry id, the id a Project link names it by. */
function insertMemorySystem(
  slug: string,
  options: { workspacePath?: string; spaceKind?: "agent" | "shared"; ownerAgentId?: string | null } = {},
): string {
  getDb()
    .prepare(
      `INSERT INTO memory_systems
         (slug, workspace_path, system_root, space_kind, owner_agent_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      slug,
      options.workspacePath ?? `/srv/${slug}`,
      `/srv/${slug}/memory`,
      options.spaceKind ?? "shared",
      options.ownerAgentId ?? null,
      TIMESTAMP,
      TIMESTAMP,
    );
  return (getDb().prepare("SELECT memory_id FROM memory_systems WHERE slug = ?").get(slug) as { memory_id: string })
    .memory_id;
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "player-one-workspace-scope-"));
  setDbPathForTests(join(directory, "test.db"));
});

afterEach(() => {
  closeDb();
  setDbPathForTests(null);
  try {
    rmSync(directory, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
});

describe("Workspace ownership classification", () => {
  it("calls a plain Workspace with no owner and no Memory Space standalone", () => {
    insertWorkspace("ws-plain");

    const ownership = projectWorkspaceOwnershipById();
    expect(ownership.get("ws-plain")).toEqual({ standalone: true, memorySpaceIds: [] });
    expect(isStandaloneProjectWorkspaceId("ws-plain")).toBe(true);
  });

  it("refuses standalone status to an agent-owned Workspace", () => {
    insertWorkspace("ws-agent", { agentId: "scout" });

    expect(projectWorkspaceOwnershipById().get("ws-agent")).toEqual({
      standalone: false,
      memorySpaceIds: [],
    });
    expect(isStandaloneProjectWorkspaceId("ws-agent")).toBe(false);
  });

  it("refuses standalone status on kind alone, even with no agent and no Space", () => {
    insertWorkspace("ws-kinded", { kind: "memory" });

    expect(isStandaloneProjectWorkspaceId("ws-kinded")).toBe(false);
  });

  it("treats the explicit 'workspace' kind exactly like the default", () => {
    insertWorkspace("ws-default");
    insertWorkspace("ws-explicit", { kind: "workspace" });

    const ownership = projectWorkspaceOwnershipById();
    expect(ownership.get("ws-default")).toEqual(ownership.get("ws-explicit"));
  });

  it("refuses standalone status to a Workspace that carries a Memory Space, and names it", () => {
    insertWorkspace("ws-memory", { localPath: "/srv/shared" });
    const spaceA = insertMemorySystem("space-a", { workspacePath: "/srv/shared" });

    expect(projectWorkspaceOwnershipById().get("ws-memory")).toEqual({
      standalone: false,
      memorySpaceIds: [spaceA],
    });
  });

  it("collects every Memory Space sharing one Workspace path", () => {
    insertWorkspace("ws-multi", { localPath: "/srv/multi" });
    const one = insertMemorySystem("space-one", { workspacePath: "/srv/multi" });
    const two = insertMemorySystem("space-two", { workspacePath: "/srv/multi" });

    expect(projectWorkspaceOwnershipById().get("ws-multi")?.memorySpaceIds.sort()).toEqual([one, two].sort());
  });

  it("matches Workspace and Memory-Space paths after resolution, not as raw strings", () => {
    insertWorkspace("ws-resolved", { localPath: "/srv/resolved" });
    const dotted = insertMemorySystem("space-dotted", { workspacePath: "/srv/nested/../resolved" });

    expect(projectWorkspaceOwnershipById().get("ws-resolved")).toEqual({
      standalone: false,
      memorySpaceIds: [dotted],
    });
  });

  it("does not attach a Memory Space that lives at a different path", () => {
    insertWorkspace("ws-elsewhere", { localPath: "/srv/elsewhere" });
    insertMemorySystem("space-far", { workspacePath: "/srv/somewhere-else" });

    expect(projectWorkspaceOwnershipById().get("ws-elsewhere")).toEqual({
      standalone: true,
      memorySpaceIds: [],
    });
  });

  it("classifies every registered Workspace in one pass and no unregistered id", () => {
    insertWorkspace("ws-a");
    insertWorkspace("ws-b", { agentId: "scout" });

    const ownership = projectWorkspaceOwnershipById();
    expect([...ownership.keys()].sort()).toEqual(["ws-a", "ws-b"]);
    expect(ownership.has("ws-missing")).toBe(false);
  });

  it("fails closed for a Workspace id that is not registered", () => {
    expect(isStandaloneProjectWorkspaceId("ws-never-existed")).toBe(false);
  });
});

describe("Memory Space project-link eligibility, by registry id", () => {
  it("allows a shared Space with no owner to carry its own Project link", () => {
    const id = insertMemorySystem("shared-space", { spaceKind: "shared", ownerAgentId: null });

    expect(isDirectProjectResourceLinkable("memory", id)).toBe(true);
  });

  it("refuses an agent-owned Space", () => {
    const id = insertMemorySystem("agent-space", { spaceKind: "agent", ownerAgentId: "scout" });

    expect(isDirectProjectResourceLinkable("memory", id)).toBe(false);
  });

  it("refuses a Space that is marked shared but still names an owner", () => {
    const id = insertMemorySystem("half-owned", { spaceKind: "shared", ownerAgentId: "scout" });

    expect(isDirectProjectResourceLinkable("memory", id)).toBe(false);
  });

  it("fails closed for a Space id that does not exist, and for a slug, which is no link's id", () => {
    insertMemorySystem("shared-space", { spaceKind: "shared" });

    expect(isDirectProjectResourceLinkable("memory", "no-such-space")).toBe(false);
    expect(isDirectProjectResourceLinkable("memory", "shared-space")).toBe(false);
  });
});

describe("isDirectProjectResourceLinkable", () => {
  it("routes memory ids to the Memory-Space rule", () => {
    const shared = insertMemorySystem("shared-space", { spaceKind: "shared" });
    const agent = insertMemorySystem("agent-space", { spaceKind: "agent", ownerAgentId: "scout" });

    expect(isDirectProjectResourceLinkable("memory", shared)).toBe(true);
    expect(isDirectProjectResourceLinkable("memory", agent)).toBe(false);
  });

  it("routes workspace ids to the Workspace rule", () => {
    insertWorkspace("ws-plain");
    insertWorkspace("ws-agent", { agentId: "scout" });

    expect(isDirectProjectResourceLinkable("workspace", "ws-plain")).toBe(true);
    expect(isDirectProjectResourceLinkable("workspace", "ws-agent")).toBe(false);
  });

  it("does not answer a Workspace question with the Memory-Space rule", () => {
    // Same id in both tables, opposite answers: proves the dispatch reads the
    // entity type rather than guessing from the id.
    insertWorkspace("twin", { agentId: "scout" });
    const twin = insertMemorySystem("twin", { spaceKind: "shared" });
    getDb().prepare("UPDATE memory_systems SET memory_id = 'twin' WHERE memory_id = ?").run(twin);

    expect(isDirectProjectResourceLinkable("workspace", "twin")).toBe(false);
    expect(isDirectProjectResourceLinkable("memory", "twin")).toBe(true);
  });
});
