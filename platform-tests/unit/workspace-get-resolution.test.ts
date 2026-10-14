import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { closeOrchestrationDb as closeDb, getOrchestrationDb as getDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../runtime/src/player-one-db/orchestration-store.js";
import { workspaceGet } from "../../runtime/src/workspaces/manager.js";

describe("workspaceGet reference resolution", () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "player-one-workspace-get-"));
    setDbPathForTests(path.join(root, "orchestration.db"));
  });

  afterEach(async () => {
    closeDb();
    setDbPathForTests(null);
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 10 });
  });

  function seed(
    id: string,
    slug: string,
    name: string,
    agentId: string | null,
    createdAt = "2026-01-01T00:00:00.000Z",
  ): void {
    getDb().prepare(
      `INSERT INTO workspaces (id, slug, name, localPath, agentId, kind, createdAt, updatedAt)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(id, slug, name, `/workspaces/${slug}`, agentId, agentId ? "agent" : "workspace", createdAt, createdAt);
  }

  it("resolves an agent id when it is neither a workspace id nor a slug", async () => {
    seed("550c5b0c-b38e-4778-bc93-61e1b181cc2f", "agency", "Agency", "main");

    // `workspace://main/...` is what agents emit when they substitute the agent id
    // for the UUID; it must open the agent's workspace rather than 404.
    const resolved = await workspaceGet("main");
    expect(resolved?.id).toBe("550c5b0c-b38e-4778-bc93-61e1b181cc2f");
  });

  it("prefers an exact id, then a slug, over an agent id of the same value", async () => {
    seed("00000000-0000-4000-8000-000000000001", "notes", "Notes", "shared");
    seed("00000000-0000-4000-8000-000000000002", "shared", "Shared", null);
    seed("00000000-0000-4000-8000-000000000003", "owned", "Owned", "notes");

    expect((await workspaceGet("shared"))?.id).toBe("00000000-0000-4000-8000-000000000002");
    expect((await workspaceGet("notes"))?.id).toBe("00000000-0000-4000-8000-000000000001");
  });

  it("returns null for an unknown reference", async () => {
    seed("00000000-0000-4000-8000-000000000004", "agency", "Agency", "main");

    expect(await workspaceGet("nobody")).toBeNull();
  });
});
