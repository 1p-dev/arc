import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("easy/plugin-sdk/easy-gateway", () => ({
  // Full surface: this seam carries both the loopback client and the subagent
  // backends, so a factory naming only what this file stubs would blank the
  // rest for every other importer in the graph. Entries below override these.
  withLoopbackGateway: vi.fn(),
  connectGatewayClient: vi.fn(),
  LoopbackGatewayClient: class {},
  createPluginSubagentBackend: () => ({ run: async () => ({}), close: async () => undefined }),
  createLoopbackGatewaySubagentBackend: async () => ({
    run: async () => ({}),
    close: async () => undefined,
  }),
  shouldFallbackToLoopbackSubagent: () => false,
}));
import { closeEasyDb, setEasyDbPathForTests } from "../../easyclaw/src/easy-db/database.js";
import { closeDb, getDb, setDbPathForTests } from "easy/plugin-sdk/easy-orchestration-db";
import {
  formatSearchableSkillLocation,
  publicSkillLocationFields,
} from "../../easyclaw/src/agents/skills/output.js";
import { createProject, linkEntity } from "easy/plugin-sdk/projects";
import { sessionIndexSetProjectId } from "../../easyclaw/src/chat-catalog/session-index.js";
import {
  buildProjectContextSearchScope,
  filterProjectSkillShadows,
  projectScopeIncludesFlow,
  projectScopeIncludesRuntimeHit,
} from "../../easyclaw/src/search/context-search.js";
import { workspaceCreate } from "../../easyclaw/src/workspaces/manager.js";

let directory: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "projects-context-search-"));
  setDbPathForTests(join(directory, "orchestration.db"));
  setEasyDbPathForTests(join(directory, "easy.db"));
});

afterEach(() => {
  closeDb();
  closeEasyDb();
  setDbPathForTests(null);
  setEasyDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

describe("agent context_search project scope", () => {
  it("builds one membership snapshot for every entity-backed search provider", async () => {
    const project = createProject({ name: "Search Scope" });
    const workspace = await workspaceCreate({
      name: "Search Workspace",
      localPath: join(directory, "workspace-a"),
      projectIds: [project.id],
    });
    linkEntity("agent", "agent-a", project.id);
    linkEntity("job", "job-a", project.id);
    linkEntity("flow", `${workspace.id}::flow-a`, project.id);
    sessionIndexSetProjectId("agent:main:aa:scope", project.id);

    const scope = buildProjectContextSearchScope(project.id);
    expect(scope.projectId).toBe(project.id);
    expect(scope.agents).toContain("agent-a");
    expect(scope.workspaces).toEqual(new Set([workspace.id]));
    expect(scope.jobs).toEqual(new Set(["job-a"]));
    expect(scope.sessions).toEqual(new Set(["agent:main:aa:scope"]));
    expect(scope.flows).toEqual(new Set([`${workspace.id}::flow-a`]));
  });

  it("filters authored flows, runtime triggers, and providers by their owning project", async () => {
    const project = createProject({ name: "Runtime Scope" });
    const workspace = await workspaceCreate({
      name: "Runtime Workspace",
      localPath: join(directory, "runtime-workspace"),
      projectIds: [project.id],
    });
    linkEntity("flow", `${workspace.id}::flow-a`, project.id);
    const scope = buildProjectContextSearchScope(project.id);

    expect(projectScopeIncludesFlow(scope, workspace.id, "flow-a")).toBe(true);
    expect(projectScopeIncludesFlow(scope, "workspace-b", "flow-a")).toBe(false);
    expect(projectScopeIncludesFlow(scope, undefined, "flow-a")).toBe(false);
    expect(projectScopeIncludesRuntimeHit(scope, {
      kind: "provider",
      id: "provider-a",
      name: "Provider A",
      workspaceId: workspace.id,
      providerKind: "webhook",
      state: "active",
      description: "",
      lastError: null,
      score: 1,
    })).toBe(true);
    expect(projectScopeIncludesRuntimeHit(scope, {
      kind: "trigger",
      id: "trigger-b",
      flowName: "flow-b",
      workspaceId: workspace.id,
      triggerType: "event",
      state: "active",
      fireCount: 0,
      lastError: null,
      binding: "event.test",
      score: 1,
    })).toBe(false);
  });

  it("ignores stale project links to agent and Memory-Space-owned Workspaces", async () => {
    const project = createProject({ name: "Owned Workspace Scope" });
    const agentWorkspace = await workspaceCreate({
      name: "Another Agent Workspace",
      localPath: join(directory, "agent-workspace"),
      projectIds: [project.id],
    });
    const memoryWorkspace = await workspaceCreate({
      name: "Memory Container",
      localPath: join(directory, "memory-workspace"),
      projectIds: [project.id],
    });
    getDb().prepare(
      "UPDATE workspaces SET kind = 'agent', agentId = ? WHERE id = ?",
    ).run("agent-b", agentWorkspace.id);
    const now = new Date().toISOString();
    getDb().prepare(`INSERT INTO memory_systems (
      slug, workspace_path, system_root, audience, purpose, categories, access_json,
      is_legacy_engram, created_at, updated_at, space_kind, owner_agent_id
    ) VALUES (?, ?, ?, 'internal', NULL, '[]', '{}', 0, ?, ?, 'shared', NULL)`)
      .run(
        "shared-memory",
        memoryWorkspace.localPath,
        join(memoryWorkspace.localPath, "memories", "shared-memory"),
        now,
        now,
      );

    const scope = buildProjectContextSearchScope(project.id, "agent-a");
    expect(scope.workspaces).not.toContain(agentWorkspace.id);
    expect(scope.workspaces).not.toContain(memoryWorkspace.id);
  });

  it("removes lower-scope skill index hits shadowed by the active project", () => {
    const hits = [
      { type: "skill", skill_key: "project-process", body: "Shared version" },
      { type: "skill", skill_key: "other-process", body: "Other shared skill" },
      { type: "job", job_id: "job-a", title: "Project work" },
    ];
    expect(filterProjectSkillShadows(hits, new Set(["project-process"]))).toEqual([
      hits[1],
      hits[2],
    ]);
  });

  it("formats project skill hits with logical ownership instead of storage paths", () => {
    const output = formatSearchableSkillLocation({
      name: "project-path-safe",
      description: "Private project path marker.",
      tags: [],
      tier: "deferred",
      path: "C:\\state\\projects\\project-a\\skills\\project-path-safe\\SKILL.md",
      isProjectLocal: true,
      projectId: "project-a",
      projectLibrary: "skills",
    });

    expect(output).toBe("project-path-safe [project/skills; project project-a]");
    expect(output).not.toContain("C:\\state");
  });

  it("shows the logical name instead of the path for non-project skill hits", () => {
    const skill = {
      name: "shared-skill",
      description: "Shared skill.",
      tags: [],
      tier: "deferred" as const,
      path: "C:\\state\\skills\\shared-skill\\SKILL.md",
    };

    expect(publicSkillLocationFields(skill)).toEqual({ path: skill.path });
    expect(formatSearchableSkillLocation(skill)).toBe("shared-skill");
  });
});
