import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createA2aTestEnvironment, type A2aTestEnvironment } from "../../a2a/a2a.test-helpers.js";
import { recordChosenAgentProfile } from "../../agents/agent-profiles/store.js";
import { invalidateAgentLocalResourcePrincipalCache } from "../../agents/policy/local-resource-principal.js";
import { setProjectMemoryAccess } from "../../memory-space-registry/attach.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../../player-one-db/orchestration-store.js";
import { createProject, setProjectLink, setSystemAgentIds } from "../../projects/store.js";
import { listAccessibleWorkspaces } from "../../workspaces/access.js";
import { workspaceCreate } from "../../workspaces/manager.js";
import { createWorkspaceWriteFileTool } from "../../workspaces/tools.js";
import { createSaveMemoryTool } from "./save-memory.js";

/**
 * T-1214 regression suite:
 * (a) A coding harness agent writing to a shared project Memory Space via
 *     `save_memory` -> `workspace_write_file`, even though `workspace_list`
 *     intentionally omits the Memory Systems container; `main` and ordinary
 *     workers remain unchanged.
 * (b) Mistyped Memory Space `workspaceId` refusals in `describeMissingWorkspace`
 *     clarify that Memory Spaces are not in "Workspaces you can reach", point
 *     back to `save_memory({ target_slug })`, and name a unique near-match
 *     accessible container UUID only when certain (never guessing or leaking).
 * (c) `save_memory` gives a plain refusal to callers that cannot execute
 *     `workspace_write_file` (imported `a2a` agents and sandboxed/jailed
 *     agents) instead of handing them an unreachable route, with zero
 *     existence oracle.
 */

const HARNESS = "agy-local";
const WORKER = "worker-a";
const JAILED = "front-desk";
const IMPORTED = "remote-peer";
const NO_PRINCIPAL = "future-remote";

let env: A2aTestEnvironment;

function firstJsonBlock(value: string): Record<string, string> {
  const match = value.match(/```json\r?\n([\s\S]*?)\r?\n```/);
  if (!match?.[1]) {
    throw new Error("workspace_target_missing");
  }
  return JSON.parse(match[1]) as Record<string, string>;
}

function toolPayload(result: { content?: Array<{ text?: string }> }): Record<string, unknown> {
  const text = result.content?.[0]?.text ?? "{}";
  return JSON.parse(text) as Record<string, unknown>;
}

function seedContracts(systemRoot: string, slug: string): void {
  mkdirSync(join(systemRoot, "system"), { recursive: true });
  mkdirSync(join(systemRoot, "memory", "inbox"), { recursive: true });
  mkdirSync(join(systemRoot, "memory", "library"), { recursive: true });
  writeFileSync(join(systemRoot, "README.md"), `# ${slug}\n`, "utf8");
  writeFileSync(join(systemRoot, "READ.md"), `# When to use ${slug}\n\nShared project knowledge.\n`, "utf8");
  writeFileSync(
    join(systemRoot, "WRITE.md"),
    `# Writing to ${slug}\n\nPut dated notes in \`memory/inbox/\`.\n`,
    "utf8",
  );
}

function insertMemorySpace(input: {
  slug: string;
  workspacePath: string;
  systemRoot: string;
  spaceKind?: "agent" | "shared";
  ownerAgentId?: string | null;
  agents?: Record<string, { r: boolean; w: boolean; s: boolean }>;
}): void {
  seedContracts(input.systemRoot, input.slug);
  const now = new Date().toISOString();
  const spaceKind = input.spaceKind ?? "shared";
  const ownerAgentId = input.ownerAgentId ?? null;
  const agents = input.agents ?? { "*": { r: false, w: false, s: false } };
  getOrchestrationDb()
    .prepare(
      `INSERT INTO memory_systems (
        slug, workspace_path, system_root, audience, purpose, summary, categories, access_json,
        is_legacy_engram, created_at, updated_at, space_kind, owner_agent_id
      ) VALUES (?, ?, ?, 'internal', NULL, ?, '[]', ?, 0, ?, ?, ?, ?)`,
    )
    .run(
      input.slug,
      input.workspacePath,
      input.systemRoot,
      `Shared memory for ${input.slug}.`,
      JSON.stringify({ audience: "internal", owners: ownerAgentId ? [ownerAgentId] : [], agents }),
      now,
      now,
      spaceKind,
      ownerAgentId,
    );
}

/** Mutate one or more hyphen groups of a UUID to build realistic typo fixtures. */
function mutateUuidGroups(uuid: string, replacements: Partial<Record<number, string>>): string {
  const parts = uuid.split("-");
  for (const [indexRaw, value] of Object.entries(replacements)) {
    const index = Number(indexRaw);
    if (value !== undefined) {
      parts[index] = value;
    }
  }
  return parts.join("-");
}

beforeEach(async () => {
  env = createA2aTestEnvironment("save-memory-harness-route-");
  vi.stubEnv("WORKSPACE_BASE_PATH", join(env.directory, "workspaces"));
  setPlayerOneDbPathForTests(join(env.directory, "1p.db"));
  setOrchestrationDbPathForTests(join(env.directory, "orchestration.db"));
  env.writeAgentsConfig([
    { id: "main" },
    { id: HARNESS },
    { id: WORKER },
    { id: JAILED, sandbox: { mode: "all" } },
    { id: IMPORTED, runtime: { type: "a2a" } },
    { id: NO_PRINCIPAL, runtime: { type: "unknown-future-kind" } },
  ]);
  invalidateAgentLocalResourcePrincipalCache();
  setSystemAgentIds([]);
  await recordChosenAgentProfile({ agentId: HARNESS, profile: "harness" });
});

afterEach(() => {
  closeOrchestrationDb();
  closePlayerOneDb();
  setOrchestrationDbPathForTests(null);
  setPlayerOneDbPathForTests(null);
  invalidateAgentLocalResourcePrincipalCache();
  vi.unstubAllEnvs();
  env.dispose();
});

describe("save_memory and workspace_write_file for harness agents (T-1214)", () => {
  it("(a) harness agent writes to a shared project Memory Space using save_memory's exact target while workspace_list omits the container; main and worker stay unchanged", async () => {
    const project = createProject({ name: "Shared Project" });
    const projectWs = await workspaceCreate({
      name: "Project Workspace",
      localPath: join(env.directory, "workspaces", "project-ws"),
      projectIds: [project.id],
    });
    setProjectLink({
      projectId: project.id,
      entityType: "workspace",
      entityId: projectWs.id,
      access: "manage",
    });

    const containerPath = join(env.directory, "workspaces", "memory-systems");
    const container = await workspaceCreate({
      name: "Memory systems",
      localPath: containerPath,
      projectLinkMode: "owner-managed",
    });
    const spaceRoot = join(containerPath, "memories", "local-arc-memory");
    insertMemorySpace({
      slug: "local-arc-memory",
      workspacePath: containerPath,
      systemRoot: spaceRoot,
    });
    setProjectMemoryAccess({
      projectId: project.id,
      memoryId: "local-arc-memory",
      linkPolicy: "manage",
    });

    // Confirm workspace_list / listAccessibleWorkspaces intentionally omits the Memory systems container.
    const accessibleForHarness = await listAccessibleWorkspaces({ agentId: HARNESS, projectId: project.id });
    expect(accessibleForHarness.map((entry) => entry.workspace.id)).toContain(projectWs.id);
    expect(accessibleForHarness.map((entry) => entry.workspace.id)).not.toContain(container.id);

    // A project that may only read the Space, and one with no link to it.
    const readOnlyProject = createProject({ name: "Read Only Project" });
    setProjectMemoryAccess({
      projectId: readOnlyProject.id,
      memoryId: "local-arc-memory",
      linkPolicy: "use",
    });
    const noAccessProject = createProject({ name: "No Access Project" });

    // Harness caller, main, and ordinary worker all get the same UUID-free
    // `memorySpace` target (#1415) and can write through it cleanly.
    for (const callerId of [HARNESS, "main", WORKER]) {
      const ctx = { agentId: callerId, projectId: project.id };
      const guide = await createSaveMemoryTool(undefined, ctx).execute("guide", {
        target_slug: "local-arc-memory",
      });
      expect(typeof guide).toBe("string");
      expect(guide as string).not.toContain(container.id);
      const target = firstJsonBlock(guide as string);
      expect(target).toEqual({
        memorySpace: "local-arc-memory",
        path: "memory/inbox/YYYY-MM-DD-short-slug.md",
      });

      const notePath = `memory/inbox/2026-12-14-${callerId}-lesson.md`;
      const write = await createWorkspaceWriteFileTool(ctx).execute("write", {
        memorySpace: target.memorySpace,
        path: notePath,
        content: `# Lesson from ${callerId}\n`,
      });
      expect(toolPayload(write)).toMatchObject({
        workspaceId: container.id,
        message: `File written: ${notePath}`,
      });
      expect(existsSync(join(spaceRoot, notePath))).toBe(true);
      expect(readFileSync(join(spaceRoot, notePath), "utf8")).toBe(`# Lesson from ${callerId}\n`);

      // The legacy container route still lands on the same file.
      const legacyPath = `memory/inbox/2026-12-14-${callerId}-legacy.md`;
      const legacy = await createWorkspaceWriteFileTool(ctx).execute("legacy", {
        workspaceId: container.id,
        basePath: "memories/local-arc-memory",
        path: legacyPath,
        content: "legacy\n",
      });
      expect(toolPayload(legacy)).toMatchObject({ workspaceId: container.id });
      expect(readFileSync(join(spaceRoot, legacyPath), "utf8")).toBe("legacy\n");

      // A Space the caller can only read is refused for writing by slug, and
      // by the legacy container route alike.
      const readOnlyCtx = { agentId: callerId, projectId: readOnlyProject.id };
      const readOnlyPath = `memory/inbox/2026-12-14-${callerId}-read-only.md`;
      const readOnlyWrite = await createWorkspaceWriteFileTool(readOnlyCtx).execute("ro", {
        memorySpace: "local-arc-memory",
        path: readOnlyPath,
        content: "nope\n",
      });
      expect(toolPayload(readOnlyWrite).error).toBe("memory_write_access_required");
      const readOnlyLegacy = await createWorkspaceWriteFileTool(readOnlyCtx).execute("ro-legacy", {
        workspaceId: container.id,
        basePath: "memories/local-arc-memory",
        path: readOnlyPath,
        content: "nope\n",
      });
      expect(toolPayload(readOnlyLegacy).error).toBeTruthy();
      expect(existsSync(join(spaceRoot, readOnlyPath))).toBe(false);

      // A Space the caller cannot reach at all answers as if it did not exist.
      const noAccessCtx = { agentId: callerId, projectId: noAccessProject.id };
      const noAccessPath = `memory/inbox/2026-12-14-${callerId}-no-access.md`;
      const noAccessWrite = await createWorkspaceWriteFileTool(noAccessCtx).execute("na", {
        memorySpace: "local-arc-memory",
        path: noAccessPath,
        content: "nope\n",
      });
      const missingWrite = await createWorkspaceWriteFileTool(noAccessCtx).execute("na-missing", {
        memorySpace: "no-such-space",
        path: noAccessPath,
        content: "nope\n",
      });
      expect(toolPayload(noAccessWrite).error).toBe("memory_space_not_found");
      expect(toolPayload(missingWrite).error).toBe("memory_space_not_found");
      expect(JSON.stringify(noAccessWrite)).not.toContain(container.id);
      const noAccessLegacy = await createWorkspaceWriteFileTool(noAccessCtx).execute("na-legacy", {
        workspaceId: container.id,
        basePath: "memories/local-arc-memory",
        path: noAccessPath,
        content: "nope\n",
      });
      expect(toolPayload(noAccessLegacy).error).toBeTruthy();
      expect(existsSync(join(spaceRoot, noAccessPath))).toBe(false);
    }
  });

  it("(b) missing-workspace refusal notes Memory Spaces are omitted from reachable workspaces and names a unique certain near-match container id without leaking or guessing", async () => {
    const project = createProject({ name: "Typo Check Project" });
    const otherProject = createProject({ name: "Other Project" });
    const projectWs = await workspaceCreate({
      name: "Project Workspace",
      localPath: join(env.directory, "workspaces", "typo-project-ws"),
      projectIds: [project.id],
    });
    setProjectLink({
      projectId: project.id,
      entityType: "workspace",
      entityId: projectWs.id,
      access: "manage",
    });

    const containerPath = join(env.directory, "workspaces", "memory-systems");
    const container = await workspaceCreate({
      name: "Memory systems",
      localPath: containerPath,
      projectLinkMode: "owner-managed",
    });
    const spaceRoot = join(containerPath, "memories", "local-arc-memory");
    insertMemorySpace({
      slug: "local-arc-memory",
      workspacePath: containerPath,
      systemRoot: spaceRoot,
    });
    setProjectMemoryAccess({
      projectId: project.id,
      memoryId: "local-arc-memory",
      linkPolicy: "manage",
    });

    const harnessCtx = { agentId: HARNESS, projectId: project.id };

    // 1. Sighting 2 shape: 1 UUID group altered (e.g. 498d vs 49f4) alongside basePath.
    const oneGroupOff = mutateUuidGroups(container.id, {
      2: container.id.split("-")[2] === "498d" ? "49f4" : "498d",
    });
    const res1 = await createWorkspaceWriteFileTool(harnessCtx).execute("w1", {
      workspaceId: oneGroupOff,
      basePath: "memories/local-arc-memory",
      path: "memory/inbox/2026-12-14-note.md",
      content: "note\n",
    });
    const body1 = toolPayload(res1);
    expect(body1.error).toBe("workspace_not_found_or_inaccessible");
    expect((res1 as { details?: Record<string, unknown> }).details?.refusal).toBe(true);
    expect(String(body1.message)).toContain(`No workspace '${oneGroupOff}' you can reach; check the id.`);
    expect(String(body1.message)).toContain('Memory Spaces are not in "Workspaces you can reach"');
    expect(String(body1.message)).toContain(`workspaceId '${container.id}'`);
    expect(String(body1.message)).toContain('save_memory({ target_slug: "local-arc-memory" })');

    // 2. Dropped hex chars in the 5th group without basePath (T-00cb3d0f6f57 shape).
    const droppedTail = mutateUuidGroups(container.id, {
      4: container.id.split("-")[4].slice(0, 10),
    });
    const res2 = await createWorkspaceWriteFileTool(harnessCtx).execute("w2", {
      workspaceId: droppedTail,
      path: "memory/inbox/2026-12-14-note.md",
      content: "note\n",
    });
    const body2 = toolPayload(res2);
    expect(body2.error).toBe("workspace_not_found_or_inaccessible");
    expect(String(body2.message)).toContain(`workspaceId '${container.id}'`);
    expect(String(body2.message)).toContain("save_memory({ target_slug })");

    // 3. Sighting 1 shape: trailing 3 groups drifted, confirmed by leading 2 UUID groups + exact accessible basePath.
    const tailDrifted = mutateUuidGroups(container.id, {
      2: "dead",
      3: "beef",
      4: "001122334455",
    });
    const res3 = await createWorkspaceWriteFileTool(harnessCtx).execute("w3", {
      workspaceId: tailDrifted,
      basePath: "memories/local-arc-memory",
      path: "memory/inbox/2026-12-14-note.md",
      content: "note\n",
    });
    const body3 = toolPayload(res3);
    expect(body3.error).toBe("workspace_not_found_or_inaccessible");
    expect(String(body3.message)).toContain(`workspaceId '${container.id}'`);
    expect(String(body3.message)).toContain('save_memory({ target_slug: "local-arc-memory" })');

    // 4. Completely unrelated bogus UUID: clarifies Memory Spaces aren't in the list, does NOT guess a container id.
    const unrelated = "11111111-2222-3333-4444-555555555555";
    const res4 = await createWorkspaceWriteFileTool(harnessCtx).execute("w4", {
      workspaceId: unrelated,
      path: "memory/inbox/2026-12-14-note.md",
      content: "note\n",
    });
    const body4 = toolPayload(res4);
    expect(body4.error).toBe("workspace_not_found_or_inaccessible");
    expect(String(body4.message)).toContain('Memory Spaces are not in "Workspaces you can reach"');
    expect(String(body4.message)).toContain("save_memory({ target_slug })");
    expect(String(body4.message)).not.toContain(container.id);

    // 5. Permission boundary: read-only (`use`), no-access, and jailed callers
    // never learn container.id or receive a Memory Spaces hint on a missing id.
    setProjectMemoryAccess({
      projectId: otherProject.id,
      memoryId: "local-arc-memory",
      linkPolicy: "use",
    });
    const readOnlyRes = await createWorkspaceWriteFileTool({
      agentId: HARNESS,
      projectId: otherProject.id,
    }).execute("w5", {
      workspaceId: oneGroupOff,
      basePath: "memories/local-arc-memory",
      path: "memory/inbox/2026-12-14-note.md",
      content: "note\n",
    });
    const readOnlyBody = toolPayload(readOnlyRes);
    expect(readOnlyBody.error).toBe("workspace_not_found_or_inaccessible");
    expect(String(readOnlyBody.message)).not.toContain(container.id);
    expect(String(readOnlyBody.message)).not.toContain("local-arc-memory");
    expect(String(readOnlyBody.message)).not.toContain("Memory Spaces");

    const noAccessProject = createProject({ name: "No Access Project" });
    const noAccessRes = await createWorkspaceWriteFileTool({
      agentId: HARNESS,
      projectId: noAccessProject.id,
    }).execute("w6", {
      workspaceId: oneGroupOff,
      basePath: "memories/local-arc-memory",
      path: "memory/inbox/2026-12-14-note.md",
      content: "note\n",
    });
    const noAccessBody = toolPayload(noAccessRes);
    expect(noAccessBody.error).toBe("workspace_not_found_or_inaccessible");
    expect(noAccessBody.message).toBe(`No workspace '${oneGroupOff}' you can reach; check the id.`);
    expect(String(noAccessBody.message)).not.toContain("Memory Spaces");
    expect(String(noAccessBody.message)).not.toContain("save_memory");
    expect(String(noAccessBody.message)).not.toContain(container.id);

    // Even when a jailed caller owns a primary Space inside the container, a
    // missing-workspace refusal stays plain with no Memory Space hint.
    insertMemorySpace({
      slug: "jailed-primary-in-container",
      workspacePath: containerPath,
      systemRoot: join(containerPath, "memories", "jailed-primary-in-container"),
      spaceKind: "agent",
      ownerAgentId: JAILED,
      agents: { "*": { r: false, w: false, s: false }, [JAILED]: { r: true, w: true, s: true } },
    });
    const jailedRes = await createWorkspaceWriteFileTool({
      agentId: JAILED,
      projectId: project.id,
    }).execute("w7", {
      workspaceId: oneGroupOff,
      basePath: "memories/jailed-primary-in-container",
      path: "memory/inbox/2026-12-14-note.md",
      content: "note\n",
    });
    const jailedBody = toolPayload(jailedRes);
    expect(jailedBody.error).toBe("workspace_not_found_or_inaccessible");
    expect(String(jailedBody.message)).toContain(`No workspace '${oneGroupOff}' you can reach; check the id.`);
    expect(String(jailedBody.message)).not.toContain("Memory Spaces");
    expect(String(jailedBody.message)).not.toContain("save_memory");
    expect(String(jailedBody.message)).not.toContain(container.id);
  });

  it("(b2) missing-workspace refusal refuses to guess when two accessible Memory Space containers are equally near", async () => {
    const project = createProject({ name: "Ambiguous Container Project" });
    const c1Path = join(env.directory, "workspaces", "mem-c1");
    const c2Path = join(env.directory, "workspaces", "mem-c2");
    const c1 = await workspaceCreate({ name: "Mem C1", localPath: c1Path, projectLinkMode: "owner-managed" });
    const c2 = await workspaceCreate({ name: "Mem C2", localPath: c2Path, projectLinkMode: "owner-managed" });

    // Pin two deterministic UUIDs that both differ from the probe by 1 group.
    const id1 = "69780ccc-348e-49f4-8e66-7ed5ec5c8c71";
    const id2 = "69780ccc-348e-49f5-8e66-7ed5ec5c8c71";
    const probe = "69780ccc-348e-498d-8e66-7ed5ec5c8c71";
    getOrchestrationDb().prepare("UPDATE workspaces SET id = ? WHERE id = ?").run(id1, c1.id);
    getOrchestrationDb().prepare("UPDATE workspaces SET id = ? WHERE id = ?").run(id2, c2.id);

    insertMemorySpace({ slug: "space-one", workspacePath: c1Path, systemRoot: join(c1Path, "space-one") });
    insertMemorySpace({ slug: "space-two", workspacePath: c2Path, systemRoot: join(c2Path, "space-two") });
    setProjectMemoryAccess({ projectId: project.id, memoryId: "space-one", linkPolicy: "manage" });
    setProjectMemoryAccess({ projectId: project.id, memoryId: "space-two", linkPolicy: "manage" });

    const res = await createWorkspaceWriteFileTool({ agentId: HARNESS, projectId: project.id }).execute("ambiguous", {
      workspaceId: probe,
      path: "memory/inbox/2026-12-14-note.md",
      content: "note\n",
    });
    const body = toolPayload(res);
    expect(body.error).toBe("workspace_not_found_or_inaccessible");
    expect(String(body.message)).toContain("save_memory({ target_slug })");
    expect(String(body.message)).not.toContain(id1);
    expect(String(body.message)).not.toContain(id2);
  });

  it("(c) save_memory refuses jailed/sandboxed and imported (a2a) callers plainly instead of returning an unreachable workspace_write_file route", async () => {
    const project = createProject({ name: "Principal Gate Project" });
    const containerPath = join(env.directory, "workspaces", "memory-systems");
    const container = await workspaceCreate({
      name: "Memory systems",
      localPath: containerPath,
      projectLinkMode: "owner-managed",
    });

    // Give the jailed agent a primary Memory Space AND give the imported agent a legacy write row:
    // neither can execute workspace_write_file, so save_memory must refuse both plainly.
    insertMemorySpace({
      slug: "jailed-own",
      workspacePath: containerPath,
      systemRoot: join(containerPath, "memories", "jailed-own"),
      spaceKind: "agent",
      ownerAgentId: JAILED,
      agents: { "*": { r: false, w: false, s: false }, [JAILED]: { r: true, w: true, s: true } },
    });
    insertMemorySpace({
      slug: "shared-space",
      workspacePath: containerPath,
      systemRoot: join(containerPath, "memories", "shared-space"),
      agents: {
        "*": { r: false, w: false, s: false },
        [IMPORTED]: { r: true, w: true, s: true },
        [NO_PRINCIPAL]: { r: true, w: true, s: true },
      },
    });
    setProjectMemoryAccess({ projectId: project.id, memoryId: "shared-space", linkPolicy: "manage" });

    // 1. Registered jailed agent (via config `sandbox: { mode: "all" }`).
    const jailedTool = createSaveMemoryTool(undefined, { agentId: JAILED, projectId: project.id });
    const jailedList = await jailedTool.execute("j1", {});
    const jailedReal = await jailedTool.execute("j2", { target_slug: "jailed-own" });
    const jailedFake = await jailedTool.execute("j3", { target_slug: "no-such-space" });
    const jailedSkill = await jailedTool.execute("j4", { skill: "demo-skill", lesson: "always verify" });

    for (const answer of [jailedList, jailedReal, jailedFake]) {
      expect(answer).toMatchObject({
        status: "error",
        error: "sandbox_forbidden",
      });
      expect(JSON.stringify(answer)).not.toContain(container.id);
      expect(JSON.stringify(answer)).toContain("workspace_write_file");
      expect(JSON.stringify(answer)).toContain("suggestion_record");
    }
    // Zero existence oracle: real space and fake space answer byte-for-byte identically.
    expect(jailedReal).toEqual(jailedFake);
    expect(jailedSkill).toMatchObject({ status: "error", error: "sandbox_forbidden" });
    expect(JSON.stringify(jailedSkill)).not.toContain("save_memory with target_slug");

    // 2. Explicit `context.sandboxed: true` on an otherwise ordinary caller.
    const explicitSandboxed = await createSaveMemoryTool(undefined, {
      agentId: WORKER,
      projectId: project.id,
      sandboxed: true,
    }).execute("j5", { target_slug: "shared-space" });
    expect(explicitSandboxed).toMatchObject({ status: "error", error: "sandbox_forbidden" });
    expect(JSON.stringify(explicitSandboxed)).not.toContain(container.id);

    // 3. Imported (`a2a`) agent: refused on {}, real target_slug, fake target_slug, and skill notes.
    const importedTool = createSaveMemoryTool(undefined, { agentId: IMPORTED, projectId: project.id });
    const importedList = await importedTool.execute("i1", {});
    const importedReal = await importedTool.execute("i2", { target_slug: "shared-space" });
    const importedFake = await importedTool.execute("i3", { target_slug: "no-such-space" });
    const importedSkill = await importedTool.execute("i4", { skill: "demo-skill", lesson: "always verify" });

    for (const answer of [importedList, importedReal, importedFake, importedSkill]) {
      expect(answer).toMatchObject({
        status: "error",
        error: "imported_agent_no_local_resources",
      });
      expect(JSON.stringify(answer)).not.toContain(container.id);
    }
    expect(importedReal).toEqual(importedFake);

    // 3b. Unrecognised/future execution kind (`principal === "none"`): fails closed identically.
    const noPrincipalTool = createSaveMemoryTool(undefined, { agentId: NO_PRINCIPAL, projectId: project.id });
    const noPrincipalList = await noPrincipalTool.execute("n1", {});
    const noPrincipalReal = await noPrincipalTool.execute("n2", { target_slug: "shared-space" });
    const noPrincipalFake = await noPrincipalTool.execute("n3", { target_slug: "no-such-space" });
    const noPrincipalSkill = await noPrincipalTool.execute("n4", { skill: "demo-skill", lesson: "always verify" });

    for (const answer of [noPrincipalList, noPrincipalReal, noPrincipalFake, noPrincipalSkill]) {
      expect(answer).toMatchObject({
        status: "error",
        error: "imported_agent_no_local_resources",
      });
      expect(JSON.stringify(answer)).not.toContain(container.id);
    }
    expect(noPrincipalReal).toEqual(noPrincipalFake);

    // 4. Unreadable agent registry: main and workers fail closed truthfully
    // without calling themselves sandboxed.
    writeFileSync(join(env.directory, "1p.json"), "{ invalid json", "utf8");
    invalidateAgentLocalResourcePrincipalCache();
    for (const callerId of ["main", WORKER]) {
      const tool = createSaveMemoryTool(undefined, { agentId: callerId, projectId: project.id });
      for (const answer of [
        await tool.execute("u1", {}),
        await tool.execute("u2", { target_slug: "shared-space" }),
        await tool.execute("u3", { skill: "demo-skill", lesson: "always verify" }),
      ]) {
        expect(answer).toMatchObject({
          status: "error",
          error: "sandbox_forbidden",
        });
        expect(JSON.stringify(answer)).toContain("agent registry unreadable");
        expect(JSON.stringify(answer)).not.toContain("Sandboxed agents");
        expect(JSON.stringify(answer)).not.toContain(container.id);
      }
    }
  });
});
