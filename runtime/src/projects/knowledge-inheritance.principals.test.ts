import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createA2aTestEnvironment, type A2aTestEnvironment } from "../a2a/a2a.test-helpers.js";
import { invalidateAgentLocalResourcePrincipalCache } from "../agents/policy/local-resource-principal.js";
import { getContextSourceResourceBindings, listSources } from "../context-sources/service.js";
import { createManualFoldSource } from "../context-sources/store.js";
import { memorySystemScopePolicy, resolveMemorySystemScopePolicies } from "../knowledge/memory-system-access-store.js";
import { resolveMemorySystemAccess } from "../knowledge/memory-system-access.js";
import { setProjectMemoryAccess } from "../memory-space-registry/attach.js";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../player-one-db/orchestration-store.js";
import { buildContextSearchResourceScope } from "../search/context-search-scope.js";
import { requireWorkspaceAccess } from "../workspaces/access.js";
import { workspaceCreate } from "../workspaces/manager.js";
import { createProject, setProjectLink, setSystemAgentIds } from "./store.js";

/**
 * Inherited knowledge behaves exactly like a direct connection at that level,
 * and so do the clamps that decide by principal (private-repo/1p/plans/projects/sections/07-project-parents.md
 * section 1): a jailed agent and an imported one get nothing a grandchild
 * inherits, while an ordinary local agent gets all of it.
 */

const LOCAL = "wanda";
const JAILED = "front-desk";
const IMPORTED = "acme-researcher";
const SHARED_ACCESS = { audience: "internal" as const, owners: [] as string[], agents: {} };

let env: A2aTestEnvironment;

beforeEach(() => {
  env = createA2aTestEnvironment("knowledge-principals-");
  vi.stubEnv("WORKSPACE_BASE_PATH", join(env.directory, "workspaces"));
  setOrchestrationDbPathForTests(join(env.directory, "orchestration.db"));
  env.writeAgentsConfig([
    { id: LOCAL },
    { id: JAILED, sandbox: { mode: "all" } },
    { id: IMPORTED, runtime: { type: "a2a" } },
  ]);
  invalidateAgentLocalResourcePrincipalCache();
  setSystemAgentIds([]);
});

afterEach(() => {
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  invalidateAgentLocalResourcePrincipalCache();
  vi.unstubAllEnvs();
  env.dispose();
});

async function tree() {
  const g1 = createProject({ name: "Northwind Holding" });
  const europe = createProject({ name: "Europe", parentId: g1.id });
  const acme = createProject({ name: "Acme Ltd", parentId: europe.id });
  const now = new Date().toISOString();
  getOrchestrationDb()
    .prepare(
      `INSERT INTO memory_systems (
         slug, workspace_path, system_root, audience, purpose, categories, access_json,
         is_legacy_engram, created_at, updated_at, space_kind, owner_agent_id
       ) VALUES ('group-notes', ?, ?, 'internal', NULL, '[]', ?, 0, ?, ?, 'shared', NULL)`,
    )
    .run(join(env.directory, "notes"), join(env.directory, "notes", "group"), JSON.stringify(SHARED_ACCESS), now, now);
  setProjectMemoryAccess({ projectId: g1.id, memoryId: "group-notes", linkPolicy: "manage" });

  const localPath = join(env.directory, "group-files");
  mkdirSync(localPath, { recursive: true });
  const workspace = await workspaceCreate({ name: "Group files", localPath, projectIds: [g1.id] });
  setProjectLink({ projectId: g1.id, entityType: "workspace", entityId: workspace.id, access: "manage" });
  const foldProjectId = "00000000-0000-4000-8000-0000000000aa";
  getOrchestrationDb().prepare("UPDATE workspaces SET foldProjectId = ? WHERE id = ?").run(foldProjectId, workspace.id);
  listSources();
  createManualFoldSource({
    id: "fold:group-files",
    name: "Group files",
    endpointUrl: "https://fold.example.test",
    foldProjectId,
  });
  return { g1, acme, workspace };
}

/** The space's registry id, the id its links name it by. */
function groupNotesId(): string {
  return (
    getOrchestrationDb().prepare("SELECT memory_id FROM memory_systems WHERE slug = 'group-notes'").get() as {
      memory_id: string;
    }
  ).memory_id;
}

function memoryAccess(agentId: string, projectId: string) {
  return resolveMemorySystemAccess({
    agentId,
    spaceKind: "shared",
    ownerAgentId: null,
    access: SHARED_ACCESS,
    policy: memorySystemScopePolicy(resolveMemorySystemScopePolicies(projectId), groupNotesId()),
  });
}

function workspaceSearchable(agentId: string, projectId: string, workspaceId: string): boolean {
  const bindings = getContextSourceResourceBindings(agentId, buildContextSearchResourceScope(projectId, agentId));
  return bindings.workspaces.find((binding) => binding.workspaceId === workspaceId)?.readAccess === true;
}

describe("principal clamps on inherited knowledge", () => {
  it("jailed and imported agents get nothing a grandchild inherits; a local agent gets all of it", async () => {
    const { g1, acme, workspace } = await tree();
    expect(memorySystemScopePolicy(resolveMemorySystemScopePolicies(acme.id), groupNotesId())).toMatchObject({
      projectLinked: true,
      projectWrite: true,
      inheritedFrom: { projectId: g1.id, projectName: "Northwind Holding", depth: 2 },
    });

    expect(memoryAccess(LOCAL, acme.id)).toMatchObject({ read: true, write: true, search: true, scope: "project" });
    expect(memoryAccess(JAILED, acme.id)).toMatchObject({ read: false, write: false, search: false });
    expect(memoryAccess(IMPORTED, acme.id)).toMatchObject({ read: false, write: false, search: false });

    await expect(
      requireWorkspaceAccess(workspace.id, { agentId: LOCAL, projectId: acme.id }, "manage"),
    ).resolves.toBeDefined();
    await expect(
      requireWorkspaceAccess(workspace.id, { agentId: IMPORTED, projectId: acme.id }, "use"),
    ).rejects.toThrow("imported_agent_no_local_resources");

    expect(workspaceSearchable(LOCAL, acme.id, workspace.id)).toBe(true);
    expect(workspaceSearchable(JAILED, acme.id, workspace.id)).toBe(false);
  });
});
