import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The boot's Memory Space memberships wait for the registry's level (section
 * 10): a space whose links still name it by its slug reads as having no
 * membership until the level rewrites them, and the backfill would then link
 * it to the Default Project, widening its access there. When the level fails,
 * the backfill is skipped until the next boot.
 */

const level = vi.hoisted(() => ({ fails: false }));

vi.mock("../memory-space-registry/level.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../memory-space-registry/level.js")>();
  return {
    ...actual,
    bringAllInstanceMemorySpacesLevel: () => {
      if (level.fails) {
        throw new Error("database is locked");
      }
      return actual.bringAllInstanceMemorySpacesLevel();
    },
  };
});

const { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } = await import("../player-one-db/database.js");
const { closeOrchestrationDb, getOrchestrationDb, setOrchestrationDbPathForTests } =
  await import("../player-one-db/orchestration-store.js");
const { reconcileOrphanProjectLinks } = await import("./entity-links.js");
const { createProject, setProjectLink } = await import("./store.js");
const { DEFAULT_PROJECT_ID } = await import("./types.js");

let scratch = "";

beforeEach(() => {
  level.fails = false;
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "entity-links-memory-level-"));
  setPlayerOneDbPathForTests(path.join(scratch, "1p.db"));
  setOrchestrationDbPathForTests(path.join(scratch, "orchestration.db"));
});

afterEach(() => {
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  fs.rmSync(scratch, { recursive: true, force: true });
});

/** A shared Space an older build linked to one project by its slug. */
function spaceLinkedBySlug(): { memoryId: string; projectId: string } {
  const now = new Date().toISOString();
  getOrchestrationDb()
    .prepare(
      `INSERT INTO memory_systems (slug, workspace_path, system_root, access_json, created_at, updated_at, space_kind)
       VALUES ('team-notes', ?, ?, '{"audience":"internal","owners":[],"agents":{}}', ?, ?, 'shared')`,
    )
    .run(scratch, path.join(scratch, "team-notes"), now, now);
  const { memory_id } = getOrchestrationDb()
    .prepare("SELECT memory_id FROM memory_systems WHERE slug = 'team-notes'")
    .get() as { memory_id: string };
  const project = createProject({ name: "Launches" });
  setProjectLink({ projectId: project.id, entityType: "memory", entityId: "team-notes", access: "use" });
  return { memoryId: memory_id, projectId: project.id };
}

function memoryLinks() {
  return getPlayerOneDb()
    .prepare("SELECT project_id, entity_id FROM project_links WHERE entity_type = 'memory' ORDER BY project_id")
    .all();
}

describe("the boot's Memory Space memberships", () => {
  it("are left alone when the registry's level fails, so no space is widened to the Default Project", () => {
    const { projectId } = spaceLinkedBySlug();
    level.fails = true;
    reconcileOrphanProjectLinks();
    expect(memoryLinks()).toEqual([{ project_id: projectId, entity_id: "team-notes" }]);
  });

  it("follow the level once it has run: the link names the registry id, and the space keeps its one project", () => {
    const { memoryId, projectId } = spaceLinkedBySlug();
    reconcileOrphanProjectLinks();
    expect(memoryLinks()).toEqual([{ project_id: projectId, entity_id: memoryId }]);
    expect(memoryLinks()).not.toContainEqual({ project_id: DEFAULT_PROJECT_ID, entity_id: memoryId });
  });
});
