import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  IMPORTED_AGENT_LOCAL_RESOURCE_DENIAL,
  isImportedAgentId,
  listImportedAgentIds,
} from "../agents/policy/imported-agents.js";
import { resolveAgentWorkspaceDirSync } from "../agents/registry/agent-workspace.js";
import { resolveAgentTools } from "../agents/registry/provision-tool-policy.js";
import { resolveAgentSkillRole } from "../agents/skills/agent-skill-role.js";
import { allowlistFromConfig } from "../agents/tools/policy/allowlist.js";
import { getAgentFoldStatus } from "../context-sources/service.js";
import { resolveMemorySystemAccess } from "../knowledge/memory-system-access.js";
import { jailReadAccess } from "../knowledge/sandbox-memory-search.js";
import { getAgentScopedMediaLocalRoots } from "../media/local-roots.js";
import type { Workspace } from "../orchestration/types.js";
import { isVaultAgentSurfaceAllowed } from "../vault/access.js";
import {
  listAccessibleWorkspaces,
  requireWorkspaceAccess,
  resolveWorkspaceCallerAccess,
} from "../workspaces/access.js";
import { type A2aTestEnvironment, createA2aTestEnvironment } from "./a2a.test-helpers.js";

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

let env: A2aTestEnvironment;
let directory: string;

function writeAgentsConfig(agents: Array<Record<string, unknown>>): void {
  env.writeAgentsConfig(agents);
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
  env = createA2aTestEnvironment("a2a-denial-");
  directory = env.directory;
  writeAgentsConfig([
    { id: IMPORTED, runtime: { type: "a2a" } },
    { id: LOCAL },
    { id: ACP_LOCAL, runtime: { type: "acp", acp: { agent: "codex" } } },
  ]);
});

afterEach(() => {
  env.dispose();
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
        inherited: null,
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

/**
 * The resolvers milestone 1 depends on, each keyed on an agent id.
 *
 * The chunk A review found these by reading every caller of an agent id rather
 * than every caller of the execution kind, and none of them consulted it. They
 * are listed together because "no local resource access" is one promise, and a
 * promise kept in seven places and broken in an eighth is broken.
 *
 * Credentials come first because they are the worst of them: a Vault grant
 * naming an imported agent would be a grant a person could write and that would
 * then work.
 */
describe("the other resolvers keyed on an agent id", () => {
  it("gives an imported agent no Vault surface (control: a local agent has one)", () => {
    expect(isVaultAgentSurfaceAllowed({ agentId: IMPORTED } as never)).toBe(false);
    expect(isVaultAgentSurfaceAllowed({ agentId: LOCAL } as never)).toBe(true);
  });

  it("gives it no workspace directory here", () => {
    expect(() => resolveAgentWorkspaceDirSync(IMPORTED)).toThrow(
      new RegExp(`^${IMPORTED_AGENT_LOCAL_RESOURCE_DENIAL}:`),
    );
    expect(() => resolveAgentWorkspaceDirSync(LOCAL)).not.toThrow();
  });

  it("gives it no tools, as a ceiling rather than an absent policy", () => {
    // An empty set is the ceiling. Null would mean "no policy for this agent",
    // which every caller reads as unclamped.
    const config = { agents: { list: [{ id: IMPORTED, tools: { allow: ["read", "exec"] } }] } };
    expect(allowlistFromConfig(config as never, IMPORTED)?.size).toBe(0);
    expect(resolveAgentTools(IMPORTED, "worker", false)).toMatchObject({ allow: [], deny: [] });
  });

  it("gives it no role in this instance's skills tree", () => {
    expect(resolveAgentSkillRole(IMPORTED)).toBeNull();
    expect(resolveAgentSkillRole(LOCAL)).toBe("worker");
  });

  it("gives it nothing through the jail's own memory reader", () => {
    // The second memory ACL has to agree with the first, or it is the way back
    // in for the primary the first one denies.
    const row = {
      access_json: { audience: "internal", owners: [IMPORTED], agents: { [IMPORTED]: { r: true, w: true, s: true } } },
    };
    expect(jailReadAccess(row as never, IMPORTED)).toBeNull();
    expect(jailReadAccess(row as never, LOCAL)).toBeNull();
  });

  it("adds no agent workspace to the media roots it may read", () => {
    const cfg = { agents: { list: [{ id: IMPORTED }, { id: LOCAL }] } } as never;
    const importedRoots = getAgentScopedMediaLocalRoots(cfg, IMPORTED);
    const localRoots = getAgentScopedMediaLocalRoots(cfg, LOCAL);
    expect(importedRoots.length).toBeLessThan(localRoots.length);
  });

  it("reports no indexed workspace for it", () => {
    expect(getAgentFoldStatus(IMPORTED)).toEqual({ kind: "no_agent_workspace" });
  });
});
