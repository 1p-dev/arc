import { existsSync, mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProject } from "player-one/plugin-sdk/projects";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { recordChosenAgentProfile } from "../../runtime/src/agents/agent-profiles/store.js";
import { createSaveMemoryTool } from "../../runtime/src/agents/memory/save-memory.js";
import { setProjectMemoryAccess } from "../../runtime/src/memory-space-registry/attach.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../runtime/src/player-one-db/database.js";
import {
  closeOrchestrationDb as closeDb,
  getOrchestrationDb as getDb,
  setOrchestrationDbPathForTests as setDbPathForTests,
} from "../../runtime/src/player-one-db/orchestration-store.js";
import { workspaceCreate } from "../../runtime/src/workspaces/manager.js";
import { createWorkspaceWriteFileTool } from "../../runtime/src/workspaces/tools.js";

let directory: string;

function createContracts(systemRoot: string): void {
  mkdirSync(join(systemRoot, "system"), { recursive: true });
  mkdirSync(join(systemRoot, "memory", "inbox"), { recursive: true });
  mkdirSync(join(systemRoot, "memory", "library"), { recursive: true });
  writeFileSync(join(systemRoot, "README.md"), "# Test Memory\n", "utf8");
  writeFileSync(
    join(systemRoot, "READ.md"),
    "# When to use this Memory Space\n\nResearch decisions and source-backed findings.\n\nRemember durable research knowledge here when it may help future work. Recall this Space when prior findings or decisions may help the current task.\n",
    "utf8",
  );
  writeFileSync(
    join(systemRoot, "WRITE.md"),
    "# Writing to this Memory Space\n\nSave ordinary notes under `memory/inbox/` and intact sources under `memory/library/`. Make each note self-contained and retrievable by naming its subject, context, provenance and uncertainty.\n",
    "utf8",
  );
}

function insertWritableMemory(input: {
  slug: string;
  workspacePath: string;
  systemRoot: string;
  legacy?: boolean;
  spaceKind?: "agent" | "shared";
  ownerAgentId?: string;
  legacyDirectWrite?: boolean;
}): void {
  createContracts(input.systemRoot);
  const now = new Date().toISOString();
  const spaceKind = input.spaceKind ?? "shared";
  const ownerAgentId = spaceKind === "agent" ? (input.ownerAgentId ?? "worker") : null;
  const agents =
    input.legacyDirectWrite === false
      ? { "*": { r: false, w: false, s: false } }
      : {
          "*": { r: false, w: false, s: false },
          worker: { r: true, w: true, s: true },
        };
  getDb()
    .prepare(`INSERT INTO memory_systems (
    slug, workspace_path, system_root, audience, purpose, categories, access_json,
    is_legacy_engram, created_at, updated_at, space_kind, owner_agent_id
  ) VALUES (?, ?, ?, 'internal', NULL, '[]', ?, ?, ?, ?, ?, ?)`)
    .run(
      input.slug,
      input.workspacePath,
      input.systemRoot,
      JSON.stringify({
        audience: "internal",
        owners: ownerAgentId ? [ownerAgentId] : [],
        agents,
      }),
      input.legacy ? 1 : 0,
      now,
      now,
      spaceKind,
      ownerAgentId,
    );
}

function firstJsonBlock(value: string): Record<string, string> {
  const match = value.match(/```json\r?\n([\s\S]*?)\r?\n```/);
  if (!match?.[1]) throw new Error("workspace_target_missing");
  return JSON.parse(match[1]) as Record<string, string>;
}

function createDirectoryLink(target: string, link: string): boolean {
  try {
    symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");
    return true;
  } catch {
    return false;
  }
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "save-memory-workspace-target-"));
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
  setDbPathForTests(join(directory, "orchestration.db"));
});

afterEach(() => {
  closeDb();
  closePlayerOneDb();
  setDbPathForTests(null);
  setPlayerOneDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

describe("save_memory guarded Workspace targets", () => {
  it("describes skill notes as future-use guidance and gates nano-saving-memory sentences by profile", async () => {
    const workerTool = createSaveMemoryTool(undefined, { agentId: "worker" });
    expect(workerTool.description).toContain("one future-facing correction or addition");
    expect(workerTool.description).toContain("4 KiB persisted UTF-8");
    // Worker carries nano-saving-memory in NANO_BASELINE, so B4 omits the repeated two-part test and job-facts lines.
    expect(workerTool.description).not.toContain("no memory search or memory skill load is required first");
    expect(workerTool.parameters.properties.lesson.description).toContain(
      "one concise, future-facing rule distilled from experience",
    );
    expect(workerTool.parameters.properties.notes.description).toContain("anything you leave out is deleted");
    expect(workerTool.parameters.properties.notes.description).toContain(
      "The replacement plus its stored final newline must fit the 4 KiB persisted UTF-8 file limit.",
    );
    expect(workerTool.parameters.properties.kind.description).not.toContain("[preference]");
    expect(workerTool.parameters.properties.kind.description).not.toContain("[decision]");
    expect(workerTool.parameters.properties.kind.description).not.toContain("[fact]");

    // Profiles without nano-saving-memory (harness, coding) keep the full F1 + D-1201 Repair #1 intro.
    await recordChosenAgentProfile({ agentId: "claude-test", profile: "harness" });
    await recordChosenAgentProfile({ agentId: "coder-test", profile: "coding" });
    for (const agentId of ["claude-test", "coder-test"]) {
      const fullTool = createSaveMemoryTool(undefined, { agentId });
      expect(fullTool.description, agentId).toContain("no memory search or memory skill load is required first");
      expect(fullTool.description, agentId).toContain("since every load pays for it");
      expect(fullTool.description, agentId).toContain(
        "Job facts, outputs, paths, IDs, dates and status stay in the task or session record.",
      );
    }
  });

  it("returns a UUID-free memorySpace target which can write inside a nested Memory root (and keeps legacy workspaceId compatible)", async () => {
    const container = join(directory, "memory-systems");
    const systemRoot = join(container, "memories", "research");
    const workspace = await workspaceCreate({
      name: "Memory systems",
      localPath: container,
    });
    insertWritableMemory({
      slug: "research",
      workspacePath: container,
      systemRoot,
    });

    const context = { agentId: "worker" };
    const guide = await createSaveMemoryTool(undefined, context).execute("guide", {
      target_slug: "research",
    });

    expect(guide).toEqual(expect.any(String));
    const target = firstJsonBlock(guide as string);
    expect(target).toEqual({
      memorySpace: "research",
      path: "memory/inbox/YYYY-MM-DD-short-slug.md",
    });
    expect(guide).not.toContain(workspace.id);
    expect(guide).not.toContain("**Root**");
    expect(guide).not.toContain(systemRoot);
    expect(guide).toContain("## READ.md (when this Space applies)");
    expect(guide).toContain("Remember durable research knowledge here");
    expect(guide).toContain("## WRITE.md (where and how to write)");
    expect(guide).toContain("self-contained and retrievable");
    expect(guide).not.toContain("## READ.md (layout");
    expect(guide).not.toContain("destabilise its structure");
    expect(guide).not.toContain("**Categories**");

    const write = await createWorkspaceWriteFileTool(context).execute("write", {
      ...target,
      path: "memory/inbox/2026-07-16-target-check.md",
      content: "# Target check\n",
    });
    expect(JSON.parse(write.content[0]!.text)).toMatchObject({
      workspaceId: workspace.id,
      message: "File written: memory/inbox/2026-07-16-target-check.md",
    });

    const legacyWrite = await createWorkspaceWriteFileTool(context).execute("legacy-write", {
      workspaceId: workspace.id,
      basePath: "memories/research",
      path: "memory/inbox/2026-07-16-legacy-check.md",
      content: "# Legacy check\n",
    });
    expect(JSON.parse(legacyWrite.content[0]!.text)).toMatchObject({
      workspaceId: workspace.id,
      message: "File written: memory/inbox/2026-07-16-legacy-check.md",
    });
  });

  it("reuses an unchanged guide within one conversation and refreshes safely", async () => {
    const container = join(directory, "cached-memory-container");
    const systemRoot = join(container, "cached-memory");
    await workspaceCreate({ name: "Cached Memory", localPath: container });
    insertWritableMemory({
      slug: "cached-memory",
      workspacePath: container,
      systemRoot,
    });

    const conversation = {
      agentId: "worker",
      sessionId: "save-memory-cache-conversation",
    };
    const tool = createSaveMemoryTool(undefined, conversation);
    const discovered = await tool.execute("discover", {});
    expect(discovered).toEqual(expect.any(String));
    expect(discovered).toContain("## READ.md");

    const repeated = await createSaveMemoryTool(undefined, conversation).execute("repeat", {
      target_slug: "cached-memory",
    });
    expect(repeated).toMatchObject({
      status: "unchanged",
      target_slug: "cached-memory",
      message: expect.stringContaining("refresh: true"),
    });
    expect(JSON.stringify(repeated)).not.toContain("## READ.md");

    writeFileSync(join(systemRoot, "WRITE.md"), "# WRITE\n\nUpdated writer guidance.\n", "utf8");
    const changed = await tool.execute("changed", { target_slug: "cached-memory" });
    expect(changed).toEqual(expect.any(String));
    expect(changed).toContain("Updated writer guidance.");

    const refreshed = await tool.execute("refresh", {
      target_slug: "cached-memory",
      refresh: true,
    });
    expect(refreshed).toEqual(expect.any(String));
    expect(refreshed).toContain("## READ.md");

    const otherConversation = await createSaveMemoryTool(undefined, {
      agentId: "worker",
      sessionId: "save-memory-cache-other-conversation",
    }).execute("other-conversation", { target_slug: "cached-memory" });
    expect(otherConversation).toEqual(expect.any(String));
    expect(otherConversation).toContain("## READ.md");
  });

  it("keeps an unslept Memory Space on its guarded inbox path", async () => {
    const container = join(directory, "new-memory-container");
    const systemRoot = join(container, "new-memory");
    await workspaceCreate({
      name: "New Memory container",
      localPath: container,
    });
    insertWritableMemory({
      slug: "new-memory",
      workspacePath: container,
      systemRoot,
    });
    writeFileSync(join(systemRoot, "WRITE.md"), "new engram space, not slept yet\n\n# Writing\n", "utf8");

    const result = await createSaveMemoryTool(undefined, {
      agentId: "worker",
    }).execute("guide", {
      target_slug: "new-memory",
    });

    expect(result).toEqual(expect.any(String));
    const output = result as string;
    expect(firstJsonBlock(output)).toMatchObject({
      path: "memory/inbox/YYYY-MM-DD-short-slug.md",
    });
    expect(output).toContain("This Space has not slept yet. Use the inbox for every ordinary note");
  });

  it("uses the real inbox and library routes for a wrapped legacy Space", async () => {
    const container = join(directory, "wrapped-legacy-container");
    const systemRoot = join(container, "wrapped-legacy");
    await workspaceCreate({ name: "Wrapped legacy", localPath: container });
    insertWritableMemory({
      slug: "wrapped-legacy",
      workspacePath: container,
      systemRoot,
      legacy: true,
    });
    rmSync(join(systemRoot, "memory"), { recursive: true, force: true });
    mkdirSync(join(systemRoot, "engram", "inbox"), { recursive: true });
    mkdirSync(join(systemRoot, "engram", "library"), { recursive: true });

    const result = await createSaveMemoryTool(undefined, { agentId: "worker" }).execute("guide", {
      target_slug: "wrapped-legacy",
    });
    expect(result).toEqual(expect.any(String));
    expect(firstJsonBlock(result as string)).toMatchObject({
      path: "engram/inbox/YYYY-MM-DD-short-slug.md",
    });
    expect(result).toContain("`engram/library/`");
  });

  it("uses the resolved wrapped-legacy inbox without inventing scope from missing contracts", async () => {
    const container = join(directory, "wrapped-fallback-container");
    const systemRoot = join(container, "wrapped-fallback");
    await workspaceCreate({ name: "Wrapped fallback", localPath: container });
    insertWritableMemory({
      slug: "wrapped-fallback",
      workspacePath: container,
      systemRoot,
      legacy: true,
    });
    rmSync(join(systemRoot, "memory"), { recursive: true, force: true });
    rmSync(join(systemRoot, "READ.md"));
    rmSync(join(systemRoot, "WRITE.md"));
    mkdirSync(join(systemRoot, "engram", "inbox"), { recursive: true });

    const result = await createSaveMemoryTool(undefined, { agentId: "worker" }).execute("guide", {
      target_slug: "wrapped-fallback",
    });
    expect(result).toEqual(expect.any(String));
    expect(result).toContain("Put ordinary content in `engram/inbox/`");
    expect(result).toContain("Use the Space's stated purpose");
    expect(result).toContain("do not infer its scope from the folder layout");
    expect(result).toContain("self-contained and searchable");
    expect(result).toContain("Sleep cannot run until an operator repairs this contract");
    expect(result).not.toContain("Put ordinary content in `inbox/`");
  });

  it("recognises only the exact first-line unslept marker", async () => {
    const container = join(directory, "marker-container");
    const systemRoot = join(container, "marker-memory");
    await workspaceCreate({ name: "Marker container", localPath: container });
    insertWritableMemory({ slug: "marker-memory", workspacePath: container, systemRoot });
    writeFileSync(join(systemRoot, "WRITE.md"), "  new engram space, not slept yet\n\n# Existing rules\n", "utf8");

    const result = await createSaveMemoryTool(undefined, { agentId: "worker" }).execute("guide", {
      target_slug: "marker-memory",
    });
    expect(result).toEqual(expect.any(String));
    expect(result).not.toContain("This Space has not slept yet");
  });

  it("uses an old root inbox without inventing a missing library", async () => {
    const container = join(directory, "root-legacy-container");
    const systemRoot = join(container, "root-legacy");
    await workspaceCreate({ name: "Root legacy", localPath: container });
    insertWritableMemory({
      slug: "root-legacy",
      workspacePath: container,
      systemRoot,
      legacy: true,
    });
    rmSync(join(systemRoot, "memory"), { recursive: true, force: true });
    mkdirSync(join(systemRoot, "inbox"), { recursive: true });

    const result = await createSaveMemoryTool(undefined, { agentId: "worker" }).execute("guide", {
      target_slug: "root-legacy",
    });
    expect(result).toEqual(expect.any(String));
    expect(firstJsonBlock(result as string)).toMatchObject({
      path: "inbox/YYYY-MM-DD-short-slug.md",
    });
    expect(result).toContain("no established library route");
    expect(result).not.toContain("`library/`");
  });

  it("names its system once, lists each Space under it, and gives each Space's exact target in its guide", async () => {
    const nestedContainer = join(directory, "nested-container");
    const nestedRoot = join(nestedContainer, "memories", "nested");
    const nestedWorkspace = await workspaceCreate({
      name: "Nested container",
      localPath: nestedContainer,
    });
    insertWritableMemory({
      slug: "nested",
      workspacePath: nestedContainer,
      systemRoot: nestedRoot,
    });

    const dedicatedRoot = join(directory, "dedicated-memory");
    const dedicatedWorkspace = await workspaceCreate({
      name: "Dedicated Memory",
      localPath: dedicatedRoot,
    });
    insertWritableMemory({
      slug: "dedicated",
      workspacePath: dedicatedRoot,
      systemRoot: dedicatedRoot,
    });

    const tool = createSaveMemoryTool(undefined, { agentId: "worker" });
    const result = await tool.execute("list", {});

    expect(result).toEqual(expect.any(String));
    const output = result as string;
    // How to save is said once, for the system, target included; a location
    // gives its slug, so an agent writes with no second call.
    expect(output.match(/^- \*\*instance\*\*: /gm)).toHaveLength(1);
    expect(output).toContain("1. `dedicated` (system: instance)");
    expect(output).toContain("2. `nested` (system: instance)");
    expect(output.match(/workspace_write_file\(/g)).toHaveLength(1);
    expect(output).toContain(
      'workspace_write_file({"memorySpace":"<slug>","path":"memory/inbox/YYYY-MM-DD-short-slug.md"})',
    );
    expect(output).not.toContain("Path: ");
    expect(output).not.toContain(nestedWorkspace.id);
    expect(output).not.toContain(dedicatedWorkspace.id);

    const nested = (await tool.execute("guide", { target_slug: "nested" })) as string;
    expect(nested).toContain('"memorySpace": "nested"');
    expect(nested).not.toContain(nestedWorkspace.id);
    const dedicated = (await tool.execute("guide", { target_slug: "dedicated" })) as string;
    expect(dedicated).toContain('"memorySpace": "dedicated"');
    expect(dedicated).not.toContain(dedicatedWorkspace.id);
    expect(dedicated).toContain("Use this `memorySpace` slug (no `workspaceId` or `basePath` needed).");
  });

  it("gives a Space whose inbox is not at the standard path its own path in the list", async () => {
    const container = join(directory, "older-container");
    await workspaceCreate({ name: "Older container", localPath: container });
    const olderRoot = join(container, "older");
    insertWritableMemory({ slug: "older", workspacePath: container, systemRoot: olderRoot, legacy: true });
    rmSync(join(olderRoot, "memory"), { recursive: true, force: true });
    mkdirSync(join(olderRoot, "inbox"), { recursive: true });
    insertWritableMemory({
      slug: "standard",
      workspacePath: container,
      systemRoot: join(container, "standard"),
    });

    const output = String(await createSaveMemoryTool(undefined, { agentId: "worker" }).execute("list", {}));

    expect(output).toMatch(
      /`older` \(system: instance\)\n(?: {3}[^\n]*\n)*? {3}Path: `inbox\/YYYY-MM-DD-short-slug\.md`/,
    );
    expect(output.match(/Path: `/g)).toHaveLength(1);
  });

  it("labels and prioritises a writable current-project Memory Space", async () => {
    const project = createProject({ name: "Save Memory project" });
    const container = join(directory, "scoped-memories");
    await workspaceCreate({
      name: "Scoped memories",
      localPath: container,
    });
    insertWritableMemory({
      slug: "a-primary",
      workspacePath: container,
      systemRoot: join(container, "a-primary"),
      spaceKind: "agent",
      legacyDirectWrite: false,
    });
    insertWritableMemory({
      slug: "z-project",
      workspacePath: container,
      systemRoot: join(container, "z-project"),
      legacyDirectWrite: false,
    });
    setProjectMemoryAccess({
      projectId: project.id,
      memoryId: "z-project",
      linkPolicy: "manage",
    });

    const tool = createSaveMemoryTool(undefined, {
      agentId: "worker",
      projectId: project.id,
    });
    const result = await tool.execute("list", {});

    expect(result).toEqual(expect.any(String));
    const output = result as string;
    expect(output).toMatch(/### This project's memory[^\n]*\n\n1\. `z-project` \(system: instance\)/);
    expect(output).toMatch(/### Your own memory[^\n]*\n\n2\. `a-primary` \(system: instance\)/);
    expect(
      await tool.execute("guide", {
        target_slug: "z-project",
      }),
    ).toContain("**Writable through**: current project");
  });

  it("fails instead of inferring a Workspace from a matching name", async () => {
    const configuredContainer = join(directory, "unregistered-container");
    const wrongContainer = join(directory, "wrong-container");
    await workspaceCreate({
      name: "orphan-memory",
      localPath: wrongContainer,
    });
    insertWritableMemory({
      slug: "orphan-memory",
      workspacePath: configuredContainer,
      systemRoot: join(configuredContainer, "orphan-memory"),
    });

    expect(
      await createSaveMemoryTool(undefined, {
        agentId: "worker",
      }).execute("guide", {
        target_slug: "orphan-memory",
      }),
    ).toMatchObject({
      status: "error",
      error: "memory_workspace_not_registered",
      message: expect.stringContaining("configured container path"),
    });
  });

  it("rejects a Memory root outside its registered container", async () => {
    const container = join(directory, "registered-container");
    await workspaceCreate({
      name: "Registered container",
      localPath: container,
    });
    insertWritableMemory({
      slug: "outside-memory",
      workspacePath: container,
      systemRoot: join(directory, "outside-memory"),
    });

    expect(
      await createSaveMemoryTool(undefined, {
        agentId: "worker",
      }).execute("guide", {
        target_slug: "outside-memory",
      }),
    ).toMatchObject({
      status: "error",
      error: "memory_workspace_path_mismatch",
      message: expect.stringContaining("outside its registered Workspace"),
    });
  });

  it("rejects linked inboxes, keeps healthy discovery available, and blocks the physical write", async () => {
    const container = join(directory, "linked-container");
    const workspace = await workspaceCreate({ name: "Linked container", localPath: container });
    const linkedRoot = join(container, "linked-memory");
    const healthyRoot = join(container, "healthy-memory");
    insertWritableMemory({ slug: "linked-memory", workspacePath: container, systemRoot: linkedRoot });
    insertWritableMemory({ slug: "healthy-memory", workspacePath: container, systemRoot: healthyRoot });

    const outside = join(directory, "outside-inbox");
    mkdirSync(outside, { recursive: true });
    rmSync(join(linkedRoot, "memory", "inbox"), { recursive: true, force: true });
    if (!createDirectoryLink(outside, join(linkedRoot, "memory", "inbox"))) return;

    const tool = createSaveMemoryTool(undefined, { agentId: "worker" });
    expect(await tool.execute("guide", { target_slug: "linked-memory" })).toMatchObject({
      status: "error",
      error: "memory_workspace_path_unsafe",
      message: expect.stringContaining("linked inbox directory"),
    });

    const listed = await tool.execute("list", {});
    expect(listed).toEqual(expect.any(String));
    // Both keep their places; only the linked one says it cannot take a save now.
    expect(listed).toContain("1. `healthy-memory` (system: instance)");
    expect(listed).toContain("2. `linked-memory` (system: instance)");
    expect((listed as string).match(/Not available now: /g)).toHaveLength(1);
    expect(listed).toMatch(/`linked-memory`[\s\S]*Not available now: [^\n]*linked inbox directory/);

    const write = await createWorkspaceWriteFileTool({ agentId: "worker" }).execute("write", {
      workspaceId: workspace.id,
      basePath: "linked-memory",
      path: "memory/inbox/escape.md",
      content: "must not escape",
    });
    expect(JSON.parse(write.content[0]!.text)).toMatchObject({
      error: "workspace_write_file_failed",
      message: expect.stringMatching(/symlink|physical|workspace_path/i),
    });
    expect(existsSync(join(outside, "escape.md"))).toBe(false);
  });
});
