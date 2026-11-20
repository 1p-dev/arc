/**
 * Who set "Only when asked for" (Frank, 2026-11-20, ruling 5 for repository
 * spaces): `context_connections` inspect names the nearest project above that
 * set a row's search to named, since named from any level above holds and the
 * project cannot make the row automatic itself. A row the project set named on
 * its own, or that nothing set, names no project. Over the real stores.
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
import { createProject, setProjectLink, setSystemAgentIds } from "../projects/store.js";
import { clearContextConnectionsServiceForTests, getContextConnectionsService } from "./default-service.js";
import type { ContextConnectionWorkspaceItem } from "./types.js";

let directory = "";

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "context-connections-search-mode-from-"));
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

function standaloneWorkspace(id: string): string {
  const now = new Date().toISOString();
  getOrchestrationDb()
    .prepare(
      `INSERT INTO workspaces (id, slug, name, description, localPath, isDefault, createdAt, updatedAt, kind)
       VALUES (?, ?, ?, NULL, ?, 0, ?, ?, 'workspace')`,
    )
    .run(id, id, id, join(directory, id), now, now);
  return id;
}

async function rows(projectId: string): Promise<Map<string, ContextConnectionWorkspaceItem>> {
  const service = await getContextConnectionsService();
  const result = await service.inspect(
    { project: projectId, kind: "workspaces", membership: "linked" },
    { actor: "test" },
  );
  return new Map((result.items as ContextConnectionWorkspaceItem[]).map((item) => [item.id, item]));
}

async function named(projectId: string, itemId: string): Promise<void> {
  const service = await getContextConnectionsService();
  await service.inheritanceUpdate({ project: projectId, itemType: "workspace", itemId, searchMode: "named" } as never, {
    actor: "test",
  });
}

describe("a row's named-only search, set a level above", () => {
  it("names the nearest project above that set it, and no project where this project set it or nothing did", async () => {
    const group = createProject({ name: "Northwind Holding" });
    const europe = createProject({ name: "Europe", parentId: group.id });
    const acme = createProject({ name: "Acme Ltd", parentId: europe.id });
    for (const [projectId, workspaceId] of [
      [group.id, "ws-group"],
      [europe.id, "ws-europe"],
      [acme.id, "ws-acme"],
    ] as const) {
      setProjectLink({ projectId, entityType: "workspace", entityId: standaloneWorkspace(workspaceId), access: "use" });
    }
    await named(group.id, "ws-group");
    await named(europe.id, "ws-group");
    await named(acme.id, "ws-acme");

    const seen = await rows(acme.id);
    expect(seen.get("ws-group")).toMatchObject({
      searchMode: "named",
      searchModeFrom: { projectId: europe.id, projectName: "Europe" },
    });
    expect(seen.get("ws-acme")?.searchMode).toBe("named");
    expect(seen.get("ws-acme")).not.toHaveProperty("searchModeFrom");
    expect(seen.get("ws-europe")?.searchMode).toBe("auto");
    expect(seen.get("ws-europe")).not.toHaveProperty("searchModeFrom");

    // The project that set it reads its own setting, with no project named.
    expect((await rows(group.id)).get("ws-group")).not.toHaveProperty("searchModeFrom");
  });
});
