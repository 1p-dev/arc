import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  closeEasyDb,
  setEasyDbPathForTests,
} from "../../easyclaw/src/easy-db/database.js";
import { closeDb, getDb, setDbPathForTests } from "../../plugin/src/db.js";
import { setProjectMemoryAccess } from "../../plugin/src/memory-connections.js";
import { createProject } from "../../plugin/src/projects.js";
import { createSaveMemoryTool } from "../../plugin/src/tools/save-memory.js";
import { createWorkspaceWriteFileTool } from "../../plugin/src/tools/workspace-files.js";
import { workspaceCreate } from "../../plugin/src/tools/workspace-manager.js";

let directory: string;

function createContracts(systemRoot: string): void {
  mkdirSync(join(systemRoot, "system"), { recursive: true });
  mkdirSync(join(systemRoot, "memory", "inbox"), { recursive: true });
  writeFileSync(join(systemRoot, "README.md"), "# Test Memory\n", "utf8");
  writeFileSync(
    join(systemRoot, "READ.md"),
    "# READ\n\nUse `memory/inbox/`.\n",
    "utf8",
  );
  writeFileSync(
    join(systemRoot, "WRITE.md"),
    "# WRITE\n\nSave dated notes under `memory/inbox/`.\n",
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
  const ownerAgentId = spaceKind === "agent" ? input.ownerAgentId ?? "worker" : null;
  const agents = input.legacyDirectWrite === false
    ? { "*": { r: false, w: false, s: false } }
    : {
        "*": { r: false, w: false, s: false },
        worker: { r: true, w: true, s: true },
      };
  getDb().prepare(`INSERT INTO memory_systems (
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

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "save-memory-workspace-target-"));
  setEasyDbPathForTests(join(directory, "easy.db"));
  setDbPathForTests(join(directory, "orchestration.db"));
});

afterEach(() => {
  closeDb();
  closeEasyDb();
  setDbPathForTests(null);
  setEasyDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

describe("save_memory guarded Workspace targets", () => {
  it("returns an exact UUID and basePath which can write inside a nested Memory root", async () => {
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
      workspaceId: workspace.id,
      basePath: "memories/research",
      path: "memory/<path-from-WRITE.md>.md",
    });

    const write = await createWorkspaceWriteFileTool(context).execute("write", {
      ...target,
      path: "memory/inbox/2026-07-16-target-check.md",
      content: "# Target check\n",
    });
    expect(JSON.parse(write.content[0]!.text)).toMatchObject({
      message: "File written: memory/inbox/2026-07-16-target-check.md",
    });
  });

  it("lists exact targets and omits basePath when the Memory root is the Workspace root", async () => {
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

    const result = await createSaveMemoryTool(undefined, {
      agentId: "worker",
    }).execute("list", {});

    expect(result).toEqual(expect.any(String));
    const output = result as string;
    expect(output).toContain(`"workspaceId": "${nestedWorkspace.id}"`);
    expect(output).toContain('"basePath": "memories/nested"');
    expect(output).toContain(`"workspaceId": "${dedicatedWorkspace.id}"`);
    expect(output).toContain("This Memory root is the Workspace root, so omit `basePath`.");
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
    expect(output).toMatch(/## 1\. `z-project`[\s\S]*?\*\*Writable through\*\*: current project/);
    expect(output).toMatch(/## 2\. `a-primary`[\s\S]*?\*\*Writable through\*\*: primary agent/);
    expect(await tool.execute("guide", {
      target_slug: "z-project",
    })).toContain("**Writable through**: current project");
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

    expect(await createSaveMemoryTool(undefined, {
      agentId: "worker",
    }).execute("guide", {
      target_slug: "orphan-memory",
    })).toMatchObject({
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

    expect(await createSaveMemoryTool(undefined, {
      agentId: "worker",
    }).execute("guide", {
      target_slug: "outside-memory",
    })).toMatchObject({
      status: "error",
      error: "memory_workspace_path_mismatch",
      message: expect.stringContaining("outside its registered Workspace"),
    });
  });
});
