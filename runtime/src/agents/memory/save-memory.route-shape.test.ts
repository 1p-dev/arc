import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { newMemorySpaceWriteContract } from "../../knowledge/memory-system-scaffold.js";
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
 * `save_memory({})` (Frank, 2026-11-20: no wasted calls or tokens): each
 * writable space with its ref, its one description and how to save there, so
 * an agent that must choose picks and writes with no second call. A space's
 * full guide is pointed to only where its WRITE.md has rules of its own, and a
 * ref the answer gave is taken back as `target_slug`.
 */

let directory = "";

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "save-memory-shape-"));
  vi.stubEnv("PLAYER_ONE_STATE_DIR", join(directory, "state"));
  vi.stubEnv("WORKSPACE_BASE_PATH", join(directory, "workspaces"));
  vi.stubEnv("PLAYER_ONE_PUBLIC_URL", "https://arc.example.com");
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

async function sharedSpace(slug: string, projectId: string, summary: string, write: string): Promise<string> {
  const workspacePath = join(directory, `${slug}-container`);
  const systemRoot = join(workspacePath, slug);
  mkdirSync(join(systemRoot, "memory", "inbox"), { recursive: true });
  mkdirSync(join(systemRoot, "memory", "library"), { recursive: true });
  writeFileSync(join(systemRoot, "READ.md"), `# ${slug}\n`, "utf8");
  writeFileSync(join(systemRoot, "WRITE.md"), write, "utf8");
  await workspaceCreate({ name: `${slug} container`, localPath: workspacePath, projectIds: [projectId] });
  const now = new Date().toISOString();
  getOrchestrationDb()
    .prepare(
      `INSERT INTO memory_systems (
         slug, workspace_path, system_root, audience, purpose, summary, categories, access_json,
         is_legacy_engram, created_at, updated_at, space_kind, owner_agent_id
       ) VALUES (?, ?, ?, 'internal', NULL, ?, '[]', ?, 0, ?, ?, 'shared', NULL)`,
    )
    .run(
      slug,
      workspacePath,
      systemRoot,
      summary,
      JSON.stringify({ audience: "internal", owners: [], agents: { "*": { r: false, w: false, s: false } } }),
      now,
      now,
    );
  setProjectMemoryAccess({ projectId, memoryId: slug, linkPolicy: "manage" });
  const row = getOrchestrationDb().prepare("SELECT memory_id FROM memory_systems WHERE slug = ?").get(slug) as {
    memory_id: string;
  };
  return row.memory_id;
}

async function save(projectId: string, params: Record<string, unknown>): Promise<unknown> {
  return await createSaveMemoryTool(undefined, { agentId: "worker-a", projectId }).execute("save", params);
}

describe("save_memory({}) gives each writable space its ref, description and how to save there", () => {
  it("lists each location with its ref, its one description and a save line with its guarded target", async () => {
    const project = createProject({ name: "Acme" });
    const pricing = await sharedSpace(
      "pricing",
      project.id,
      "Pricing decisions and seat plans.",
      newMemorySpaceWriteContract(),
    );
    const ops = await sharedSpace(
      "ops",
      project.id,
      "The operations runbook.",
      "# Ops rules\n\nOne note per incident, named for the service.\n",
    );

    const answer = await save(project.id, {});
    expect(typeof answer).toBe("string");
    const text = String(answer);

    expect(text).toContain(`\`pricing\` arc://arc.example.com/${pricing} (system: instance)`);
    expect(text).toContain(`\`ops\` arc://arc.example.com/${ops} (system: instance)`);
    expect(text).toContain("Pricing decisions and seat plans.");
    expect(text).toMatch(
      /Save: a dated note with workspace_write_file\(\{"workspaceId":"[^"]+".*"path":"[^"]*inbox\/YYYY-MM-DD-short-slug\.md"\}\)\./,
    );
    // Only the space whose WRITE.md has rules of its own sends the agent to its guide.
    const pricingBlock = text.slice(
      text.indexOf("`pricing`"),
      text.indexOf("`ops`") > text.indexOf("`pricing`") ? text.indexOf("`ops`") : undefined,
    );
    expect(pricingBlock).not.toContain("target_slug");
    expect(text).toContain('save_memory({ target_slug: "ops" })');
    expect(text).not.toContain("For one space's own guide");
  });

  it("takes a space's ref back as target_slug and returns that space's full guide", async () => {
    const project = createProject({ name: "Acme" });
    const pricing = await sharedSpace("pricing", project.id, "Pricing decisions.", newMemorySpaceWriteContract());
    await sharedSpace("ops", project.id, "The runbook.", newMemorySpaceWriteContract());

    const guide = await save(project.id, { target_slug: `arc://arc.example.com/${pricing}` });
    expect(String(guide)).toContain("# Memory System: `pricing`");
  });
});
