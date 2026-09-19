import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  IMPORTED_AGENT_LOCAL_RESOURCE_DENIAL,
  invalidateImportedAgentCache,
  isImportedAgentId,
  listImportedAgentIds,
} from "../agents/policy/imported-agents.js";
import { resolveMemorySystemAccess } from "../knowledge/memory-system-access.js";
import type { Workspace } from "../orchestration/types.js";
import { listAccessibleWorkspaces, requireWorkspaceAccess, resolveWorkspaceCallerAccess } from "../workspaces/access.js";

/**
 * An imported agent is a dispatch identity, not a local resource principal.
 *
 * The case that BITES is
 * `denies an imported agent the memory space that names it as owner`: an
 * imported agent reaching a Memory Space is the resource-boundary breach the
 * whole feature is fenced against, and `primaryOwner` is the path that looks
 * legitimate -- it is how every LOCAL agent gets its own Memory. Remove the
 * imported clamp from `resolveMemorySystemAccess` and that case goes red while
 * nothing else does.
 *
 * The pins around it are the ways in: project membership, a global workspace
 * link, being named the canonical owner of a Workspace, and a forged caller id
 * that names an agent this instance never registered.
 *
 * ACP and ordinary local agents must be untouched, so every case has its local
 * twin.
 */

const IMPORTED = "acme-researcher";
const LOCAL = "wanda";
const ACP_LOCAL = "codey";

let directory: string;
let previousStateDir: string | undefined;
let previousConfigPath: string | undefined;

function writeAgentsConfig(agents: Array<Record<string, unknown>>): void {
  fs.writeFileSync(path.join(directory, "easy.json"), `${JSON.stringify({ agents: { list: agents } })}\n`);
  invalidateImportedAgentCache();
}

function workspaceOwnedBy(agentId: string): Workspace {
  return {
    id: `ws-${agentId}`,
    slug: agentId,
    name: agentId,
    localPath: path.join(directory, "workspaces", agentId),
    isDefault: false,
    isManual: false,
    agentId,
    kind: "agent",
    isPinned: false,
    createdAt: "2026-09-20T00:00:00.000Z",
    updatedAt: "2026-09-20T00:00:00.000Z",
  };
}

const AGENT_MEMORY_SPACE = {
  spaceKind: "agent" as const,
  ownerAgentId: IMPORTED,
  access: { audience: "internal" as const, owners: [] as string[], agents: {} },
  policy: { projectLinked: false, projectWrite: false, global: false, globalWrite: false },
};

const PROJECT_LINKED_SHARED_SPACE = {
  spaceKind: "shared" as const,
  ownerAgentId: null,
  // Everything an ordinary project member would need to read and write.
  access: { audience: "internal" as const, owners: [] as string[], agents: {} },
  policy: { projectLinked: true, projectWrite: true, global: true, globalWrite: true },
};

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "a2a-denial-"));
  previousStateDir = process.env.EASY_STATE_DIR;
  previousConfigPath = process.env.EASY_CONFIG_PATH;
  process.env.EASY_STATE_DIR = directory;
  process.env.EASY_CONFIG_PATH = path.join(directory, "easy.json");
  writeAgentsConfig([
    { id: IMPORTED, runtime: { type: "a2a" } },
    { id: LOCAL },
    { id: ACP_LOCAL, runtime: { type: "acp", acp: { agent: "codex" } } },
  ]);
});

afterEach(() => {
  invalidateImportedAgentCache();
  if (previousStateDir === undefined) {
    delete process.env.EASY_STATE_DIR;
  } else {
    process.env.EASY_STATE_DIR = previousStateDir;
  }
  if (previousConfigPath === undefined) {
    delete process.env.EASY_CONFIG_PATH;
  } else {
    process.env.EASY_CONFIG_PATH = previousConfigPath;
  }
  fs.rmSync(directory, { recursive: true, force: true });
});

describe("which ids are imported", () => {
  it("reads the answer off the canonical registration and nowhere else", () => {
    expect(isImportedAgentId(IMPORTED)).toBe(true);
    expect(isImportedAgentId(LOCAL)).toBe(false);
    expect(isImportedAgentId(ACP_LOCAL)).toBe(false);
    expect(listImportedAgentIds()).toEqual([IMPORTED]);
  });

  it("says nothing about an id that is not registered (regression pin: forged caller id)", () => {
    // A caller-supplied id names nothing. The boundaries refuse it for not
    // existing; what must never happen is the reverse, an id registered as a2a
    // reading as local.
    expect(isImportedAgentId("main-but-actually-remote")).toBe(false);
    expect(isImportedAgentId("")).toBe(false);
    expect(isImportedAgentId(undefined)).toBe(false);
  });

  it("notices a registration added after the first read", () => {
    expect(isImportedAgentId("late")).toBe(false);
    writeAgentsConfig([{ id: "late", runtime: { type: "a2a" } }]);
    expect(isImportedAgentId("late")).toBe(true);
  });
});

describe("memory", () => {
  // THE ONE THAT BITES.
  it("denies an imported agent the memory space that names it as owner", () => {
    const access = resolveMemorySystemAccess({ agentId: IMPORTED, ...AGENT_MEMORY_SPACE });
    expect(access).toMatchObject({ read: false, write: false, search: false, primaryOwner: false, scope: "none" });
  });

  it("still gives a local agent its own primary memory (control: the clamp is not global)", () => {
    const access = resolveMemorySystemAccess({
      agentId: LOCAL,
      ...AGENT_MEMORY_SPACE,
      ownerAgentId: LOCAL,
      sandboxed: false,
    });
    expect(access.primaryOwner).toBe(true);
    expect(access.read).toBe(true);
  });

  it("denies an imported agent a project-linked and globally shared space", () => {
    // Project membership grants no local resource access.
    const access = resolveMemorySystemAccess({ agentId: IMPORTED, ...PROJECT_LINKED_SHARED_SPACE });
    expect(access).toMatchObject({ read: false, write: false, search: false, scope: "none" });
  });

  it("gives a local agent that same project-linked space", () => {
    const access = resolveMemorySystemAccess({ agentId: LOCAL, ...PROJECT_LINKED_SHARED_SPACE, sandboxed: false });
    expect(access.read).toBe(true);
  });

  it("denies an imported agent an explicit named grant and the public fallback", () => {
    const access = resolveMemorySystemAccess({
      agentId: IMPORTED,
      spaceKind: "shared",
      ownerAgentId: null,
      access: {
        audience: "public",
        owners: [IMPORTED],
        agents: { [IMPORTED]: { r: true, w: true, s: true }, "*": { r: true, w: false, s: true } },
      },
      policy: { projectLinked: true, projectWrite: true, global: true, globalWrite: true },
    });
    expect(access).toMatchObject({
      read: false,
      write: false,
      search: false,
      legacyNamedOverlay: false,
      legacyOwnerOverlay: false,
      scope: "none",
    });
  });

  it("keeps the acp agent working exactly as before", () => {
    const access = resolveMemorySystemAccess({
      agentId: ACP_LOCAL,
      ...AGENT_MEMORY_SPACE,
      ownerAgentId: ACP_LOCAL,
      sandboxed: false,
    });
    expect(access.primaryOwner).toBe(true);
    expect(access.read).toBe(true);
  });
});

describe("workspaces", () => {
  it("denies an imported agent the workspace that carries its own id", () => {
    const access = resolveWorkspaceCallerAccess({
      workspace: workspaceOwnedBy(IMPORTED),
      context: { agentId: IMPORTED, sandboxed: false },
    });
    expect(access).toEqual({ use: false, manage: false, scope: "none" });
  });

  it("still gives a local agent its own workspace (control)", () => {
    const access = resolveWorkspaceCallerAccess({
      workspace: workspaceOwnedBy(LOCAL),
      context: { agentId: LOCAL, sandboxed: false },
    });
    expect(access.use).toBe(true);
  });

  it("denies an imported agent a workspace it is linked to through a project", () => {
    const access = resolveWorkspaceCallerAccess({
      workspace: { ...workspaceOwnedBy(LOCAL), kind: "workspace", agentId: undefined },
      context: { agentId: IMPORTED, projectId: "shared-project", sandboxed: false },
      connection: {
        entityType: "workspace",
        entityId: "ws-wanda",
        access: "manage",
        projectAccess: "manage",
        globalAccess: null,
        projectIds: ["shared-project"],
        global: false,
      },
    });
    expect(access).toEqual({ use: false, manage: false, scope: "none" });
  });

  it("refuses every workspace request from an imported agent with the one refusal code", async () => {
    await expect(
      requireWorkspaceAccess("any-workspace", { agentId: IMPORTED, sandboxed: false }, "use"),
    ).rejects.toThrow(new RegExp(`^${IMPORTED_AGENT_LOCAL_RESOURCE_DENIAL}:`));
  });

  it("lists no workspaces for an imported agent", async () => {
    await expect(listAccessibleWorkspaces({ agentId: IMPORTED, sandboxed: false })).resolves.toEqual([]);
  });
});
