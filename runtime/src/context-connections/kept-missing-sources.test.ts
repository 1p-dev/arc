/**
 * Fold sources whose project no longer exists, over the real stores: one that
 * is a Workspace's index stays and is listed with that reason, one that backs
 * nothing is removed, and one whose Fold could not be asked is neither.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ensureContextSourceStoreReady } from "../context-sources/service.js";
import { getFoldSource, setFoldSourceAvailability, upsertFoldSource } from "../context-sources/store.js";
import { getFoldSourcesService } from "../knowledge/fold-sources/default-service.js";
import type { FoldSourcesError } from "../knowledge/fold-sources/types.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../player-one-db/orchestration-store.js";
import { createProject, setSystemAgentIds } from "../projects/store.js";
import { clearContextConnectionsServiceForTests, getContextConnectionsService } from "./default-service.js";

vi.mock("../infra/domain-events/publishers.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  emitContextConnectionsUpdated: vi.fn(),
}));

const MISSING_SINCE = "2026-01-02T00:00:00.000Z";

let directory = "";

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "context-connections-kept-"));
  vi.stubEnv("PLAYER_ONE_STATE_DIR", join(directory, "state"));
  vi.stubEnv("WORKSPACE_BASE_PATH", join(directory, "workspaces"));
  vi.stubEnv("FOLD_URL", "https://fold.invalid");
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
  setOrchestrationDbPathForTests(join(directory, "orchestration.db"));
  setSystemAgentIds([]);
  // As at boot: the one-time import of older sources runs first, since it refuses a store that already has rows.
  ensureContextSourceStoreReady();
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

function discoveredSource(slug: string, availability: "missing" | "unreachable"): string {
  const id = `fold:${slug}`;
  upsertFoldSource({
    id,
    name: slug,
    config: { slug, projectId: `project-${slug}`, url: "https://fold.invalid", tokenVar: "FOLD_TOKEN" },
  });
  setFoldSourceAvailability([{ id, availability, reason: "test" }], new Date(MISSING_SINCE));
  return id;
}

/** A Workspace whose search index is the Fold project of the source with this slug. */
function workspaceIndexedBy(slug: string, name: string): void {
  const now = new Date().toISOString();
  getOrchestrationDb()
    .prepare(
      `INSERT INTO workspaces (id, slug, name, description, localPath, isDefault, createdAt, updatedAt, kind, foldProjectId)
       VALUES (?, ?, ?, NULL, ?, 0, ?, ?, 'workspace', ?)`,
    )
    .run(`ws-${slug}`, slug, name, join(directory, slug), now, now, `project-${slug}`);
}

describe("remove_stale and the sources it keeps", () => {
  it("lists a Workspace's index as kept, with the reason, and leaves it in place", async () => {
    const id = discoveredSource("probe", "missing");
    workspaceIndexedBy("probe", "Probe files");

    const result = await (await getContextConnectionsService()).removeStaleSources({ actor: "test" });

    expect(result.removed).toEqual([]);
    expect(result.kept).toEqual([
      {
        id,
        name: "probe",
        reason: "test",
        since: MISSING_SINCE,
        backing: { kind: "workspace", id: "ws-probe", name: "Probe files" },
        note: expect.stringContaining('the search index of the Workspace "Probe files"'),
      },
    ]);
    expect(result.kept[0]?.note).toContain("Nothing needs doing. This doesn't change the Workspace or its files;");
    expect(getFoldSource(id)?.availability).toBe("missing");
  });

  it("still removes a missing source that backs nothing", async () => {
    const id = discoveredSource("gone", "missing");

    const result = await (await getContextConnectionsService()).removeStaleSources({ actor: "test" });

    expect(result.removed.map((source) => source.id)).toEqual([id]);
    expect(result.kept).toEqual([]);
    expect(getFoldSource(id)).toBeNull();
  });

  it("neither removes nor lists a source whose Fold could not be asked", async () => {
    const plain = discoveredSource("away", "unreachable");
    const backing = discoveredSource("away-workspace", "unreachable");
    workspaceIndexedBy("away-workspace", "Away");

    const result = await (await getContextConnectionsService()).removeStaleSources({ actor: "test" });

    expect(result).toEqual({ removed: [], kept: [] });
    expect(getFoldSource(plain)?.availability).toBe("unreachable");
    expect(getFoldSource(backing)?.availability).toBe("unreachable");
  });
});

describe("fold_sources delete on a kept source", () => {
  it("says why it stays, names no other action, and removes nothing", async () => {
    const id = discoveredSource("probe", "missing");
    workspaceIndexedBy("probe", "Probe files");
    const project = createProject({ name: "Docs" }).id;

    const refusal = await (await getFoldSourcesService()).delete({ project, id, confirm: id }, { actor: "test" }).then(
      () => null,
      (error: unknown) => error as FoldSourcesError,
    );

    expect(refusal?.code).toBe("source_kept");
    expect(refusal?.message).toContain('the search index of the Workspace "Probe files"');
    expect(refusal?.message).not.toContain("remove_stale");
    expect(getFoldSource(id)).not.toBeNull();
  });
});
