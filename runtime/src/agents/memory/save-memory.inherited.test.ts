import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setProjectMemoryAccess } from "../../memory-space-registry/attach.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../../player-one-db/orchestration-store.js";
import { createProject, setSystemAgentIds } from "../../projects/store.js";
import { workspaceCreate } from "../../workspaces/manager.js";
import { createSaveMemoryTool } from "./save-memory.js";

/**
 * save_memory with project parents (private-repo/1p/plans/projects/sections/07-project-parents.md,
 * save_memory): the project's own writable Spaces come first, a Space it gets
 * from above says which project it comes from, and the tool never falls back
 * silently into an inherited Space as the only writable target.
 */

let directory = "";

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "save-memory-inherited-"));
  vi.stubEnv("PLAYER_ONE_STATE_DIR", join(directory, "state"));
  vi.stubEnv("WORKSPACE_BASE_PATH", join(directory, "workspaces"));
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
  setOrchestrationDbPathForTests(join(directory, "orchestration.db"));
  setSystemAgentIds([]);
});

afterEach(() => {
  closeOrchestrationDb();
  closePlayerOneDb();
  setOrchestrationDbPathForTests(null);
  setPlayerOneDbPathForTests(null);
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

async function sharedSpace(slug: string, projectId: string): Promise<void> {
  const workspacePath = join(directory, `${slug}-container`);
  const systemRoot = join(workspacePath, slug);
  mkdirSync(join(systemRoot, "memory", "inbox"), { recursive: true });
  writeFileSync(join(systemRoot, "READ.md"), `# ${slug}\n`, "utf8");
  writeFileSync(join(systemRoot, "WRITE.md"), "# Capture\n\nUse the inbox.\n", "utf8");
  await workspaceCreate({ name: `${slug} container`, localPath: workspacePath, projectIds: [projectId] });
  const now = new Date().toISOString();
  getOrchestrationDb()
    .prepare(
      `INSERT INTO memory_systems (
         slug, workspace_path, system_root, audience, purpose, categories, access_json,
         is_legacy_engram, created_at, updated_at, space_kind, owner_agent_id
       ) VALUES (?, ?, ?, 'internal', NULL, '[]', ?, 0, ?, ?, 'shared', NULL)`,
    )
    .run(
      slug,
      workspacePath,
      systemRoot,
      JSON.stringify({ audience: "internal", owners: [], agents: { "*": { r: false, w: false, s: false } } }),
      now,
      now,
    );
  setProjectMemoryAccess({ projectId, memoryId: slug, linkPolicy: "manage" });
}

async function listWritable(projectId: string): Promise<string> {
  const result = await createSaveMemoryTool(undefined, { agentId: "worker-a", projectId }).execute("save", {});
  if (typeof result !== "string") {
    throw new Error(`expected the writable list, got ${JSON.stringify(result)}`);
  }
  return result;
}

describe("save_memory with project parents", () => {
  it("own writable Spaces come before inherited ones, nearest level first", async () => {
    const g1 = createProject({ name: "Northwind Holding" });
    const europe = createProject({ name: "Europe", parentId: g1.id });
    const acme = createProject({ name: "Acme Ltd", parentId: europe.id });
    await sharedSpace("a-group-notes", g1.id);
    await sharedSpace("b-europe-notes", europe.id);
    await sharedSpace("z-acme-notes", acme.id);

    const list = await listWritable(acme.id);
    const order = ["z-acme-notes", "b-europe-notes", "a-group-notes"].map((slug) => list.indexOf(`\`${slug}\``));
    expect(order.every((index) => index >= 0)).toBe(true);
    expect(order).toEqual(order.toSorted((left, right) => left - right));
  });

  it("an inherited target is labelled with its project", async () => {
    const parent = createProject({ name: "Northwind Holding" });
    const child = createProject({ name: "Acme Ltd", parentId: parent.id });
    await sharedSpace("group-notes", parent.id);
    await sharedSpace("acme-notes", child.id);

    const list = await listWritable(child.id);
    expect(list).toMatch(
      /### From project Northwind Holding: only what is about that project\n\n2\. `group-notes` \(system: instance\)/,
    );
    expect(list).toMatch(
      /### This project's memory: what holds for this project\n\n1\. `acme-notes` \(system: instance\)/,
    );
  });

  it("a sole writable inherited Space returns the list, not the guide", async () => {
    const parent = createProject({ name: "Northwind Holding" });
    const child = createProject({ name: "Acme Ltd", parentId: parent.id });
    await sharedSpace("group-notes", parent.id);

    const fromChild = await listWritable(child.id);
    expect(fromChild).toContain("# Where to save");
    expect(fromChild).toContain("1. `group-notes` (system: instance)");
    expect(fromChild).not.toContain("# Memory System:");
    // Control: in the project that owns it, the sole Space still gets its guide.
    expect(await listWritable(parent.id)).toContain("# Memory System: `group-notes`");
    // Naming it is still allowed from the child.
    expect(
      await createSaveMemoryTool(undefined, { agentId: "worker-a", projectId: child.id }).execute("save", {
        target_slug: "group-notes",
      }),
    ).toContain("# Memory System: `group-notes`");
  });
});
