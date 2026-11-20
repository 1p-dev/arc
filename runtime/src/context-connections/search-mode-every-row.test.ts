/**
 * Every row a project reaches carries its search mode, and only those
 * (Frank, 2026-11-20, from a live check where `context_connections` inspect
 * gave three memory rows "auto" and a fourth none): the effective mode on the
 * project's own link, a Global link, a row from above and a row from above
 * that a project there set named (with `searchModeFrom`); none on an
 * Available row or on a row the project stopped getting from above, which
 * `inheritance_update` now refuses a search mode for, with the step that
 * shows it again. Over the real stores, on memory rows.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../player-one-db/orchestration-store.js";
import { createProject, setGlobalLink, setProjectLink, setSystemAgentIds } from "../projects/store.js";
import { clearContextConnectionsServiceForTests, getContextConnectionsService } from "./default-service.js";
import type { ContextConnectionMemoryItem } from "./types.js";

let directory = "";

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "context-connections-search-mode-rows-"));
  vi.stubEnv("PLAYER_ONE_STATE_DIR", join(directory, "state"));
  vi.stubEnv("WORKSPACE_BASE_PATH", join(directory, "workspaces"));
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
  setOrchestrationDbPathForTests(join(directory, "orchestration.db"));
  setSystemAgentIds([]);
  clearContextConnectionsServiceForTests();
});

afterEach(() => {
  clearContextConnectionsServiceForTests();
  closeOrchestrationDb();
  closePlayerOneDb();
  setOrchestrationDbPathForTests(null);
  setPlayerOneDbPathForTests(null);
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

/** A shared Memory Space of the instance's own, whose registry id is its slug. */
function sharedSpace(id: string): string {
  const now = new Date().toISOString();
  getOrchestrationDb()
    .prepare(
      `INSERT INTO memory_systems (slug, memory_id, workspace_path, system_root, access_json, created_at, updated_at, space_kind)
       VALUES (?, ?, ?, ?, '{"audience":"internal","owners":[],"agents":{}}', ?, ?, 'shared')`,
    )
    .run(id, id, join(directory, "workspaces"), join(directory, "workspaces", id), now, now);
  return id;
}

async function service() {
  return await getContextConnectionsService();
}

async function memoryRows(projectId: string): Promise<Map<string, ContextConnectionMemoryItem>> {
  const result = await (
    await service()
  ).inspect({ project: projectId, kind: "memory_spaces", membership: "all" }, { actor: "test" });
  return new Map((result.items as ContextConnectionMemoryItem[]).map((item) => [item.id, item]));
}

async function update(input: Record<string, unknown>) {
  return (await service()).inheritanceUpdate(input as never, { actor: "test" });
}

/** Northwind Holding above Acme Ltd, with one memory row of each standing on Acme Ltd. */
async function acmeRows() {
  const group = createProject({ name: "Northwind Holding" });
  const acme = createProject({ name: "Acme Ltd", parentId: group.id });
  setProjectLink({ projectId: acme.id, entityType: "memory", entityId: sharedSpace("own-notes"), access: "use" });
  setGlobalLink({ entityType: "memory", entityId: sharedSpace("every-project"), access: "use" });
  setProjectLink({ projectId: group.id, entityType: "memory", entityId: sharedSpace("group-notes"), access: "use" });
  setProjectLink({ projectId: group.id, entityType: "memory", entityId: sharedSpace("group-policy"), access: "use" });
  setProjectLink({ projectId: group.id, entityType: "memory", entityId: sharedSpace("brand-tone"), access: "use" });
  sharedSpace("archive");
  await update({ project: group.id, itemType: "memory", itemId: "group-policy", searchMode: "named" });
  await update({ project: acme.id, itemType: "memory", itemId: "brand-tone", access: "none" });
  return { group, acme };
}

describe("a memory row's search mode on inspect", () => {
  it("every row the project reaches carries its effective mode, and where a project above set it named, that project", async () => {
    const { group, acme } = await acmeRows();
    const rows = await memoryRows(acme.id);

    expect(rows.get("own-notes")).toMatchObject({ membership: "direct", linked: true, searchMode: "auto" });
    expect(rows.get("every-project")).toMatchObject({ global: true, linked: true, searchMode: "auto" });
    expect(rows.get("group-notes")).toMatchObject({ membership: "from_project", linked: true, searchMode: "auto" });
    expect(rows.get("group-policy")).toMatchObject({
      membership: "from_project",
      searchMode: "named",
      searchModeFrom: { projectId: group.id, projectName: "Northwind Holding" },
    });
  });

  it("a row the project does not reach carries none: an Available row, and one it stopped getting from above", async () => {
    const { acme } = await acmeRows();
    const rows = await memoryRows(acme.id);

    expect(rows.get("archive")).toMatchObject({ membership: "available", linked: false });
    expect(rows.get("archive")).not.toHaveProperty("searchMode");
    expect(rows.get("brand-tone")).toMatchObject({ membership: "from_project", linked: false });
    expect(rows.get("brand-tone")?.fromProject?.access).toBe("none");
    expect(rows.get("brand-tone")).not.toHaveProperty("searchMode");
  });
});

describe("a search mode is set only on a row the project reaches", () => {
  it("is taken on every row inspect gives one, and each row reads it back", async () => {
    const { acme } = await acmeRows();
    for (const itemId of ["own-notes", "every-project", "group-notes"]) {
      await expect(
        update({ project: acme.id, itemType: "memory", itemId, searchMode: "named" }),
      ).resolves.toMatchObject({ searchMode: "named" });
    }
    const rows = await memoryRows(acme.id);
    expect(["own-notes", "every-project", "group-notes"].map((id) => rows.get(id)?.searchMode)).toEqual([
      "named",
      "named",
      "named",
    ]);
  });

  it("is refused on a row the project stopped getting from above, with the step that shows it again, and nothing is stored", async () => {
    const { acme } = await acmeRows();

    await expect(
      update({ project: acme.id, itemType: "memory", itemId: "brand-tone", searchMode: "named" }),
    ).rejects.toMatchObject({
      code: "project_knowledge_item_not_connected",
      message: expect.stringContaining("stopped getting that item from Northwind Holding"),
    });
    await expect(
      update({ project: acme.id, itemType: "memory", itemId: "brand-tone", searchMode: "named" }),
    ).rejects.toThrow(/show it again first/);
    expect((await memoryRows(acme.id)).get("brand-tone")).not.toHaveProperty("searchMode");
  });

  it("is taken with the change that shows the row again, which then reads it", async () => {
    const { acme } = await acmeRows();

    await update({ project: acme.id, itemType: "memory", itemId: "brand-tone", access: "use", searchMode: "named" });

    expect((await memoryRows(acme.id)).get("brand-tone")).toMatchObject({ linked: true, searchMode: "named" });
  });

  it("is refused on an Available row, as before", async () => {
    const { acme } = await acmeRows();

    await expect(
      update({ project: acme.id, itemType: "memory", itemId: "archive", searchMode: "named" }),
    ).rejects.toThrow(/doesn't reach that item: connect it first/);
  });
});
