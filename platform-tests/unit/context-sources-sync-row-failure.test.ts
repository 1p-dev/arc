import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../runtime/src/player-one-db/database.js";
import { getSource, listSources, syncSources } from "../../runtime/src/context-sources/service.js";
import {
  addProjectFoldSource,
  createManualFoldSource,
  deleteManualFoldSource,
  listProjectFoldSources,
  upsertFoldSource,
} from "../../runtime/src/context-sources/store.js";
import { createProject } from "../../runtime/src/projects/store.js";
import {
  closeOrchestrationDb as closeDb,
  setOrchestrationDbPathForTests as setDbPathForTests,
} from "../../runtime/src/player-one-db/orchestration-store.js";

const ENDPOINT = "https://fold.invalid";
const RENAMED = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const BY_HAND = "33333333-3333-4333-8333-333333333333";
const UNNAMED = "44444444-4444-4444-8444-444444444444";

let directory: string;
let listed: Array<{ id: string; slug: string; name: string }>;

function foldProject(project: { id: string; slug: string; name: string }) {
  return {
    ...project,
    description: null,
    provider: "local",
    root_path: `/${project.slug}`,
    memory_count: 0,
    include: ["**/*"],
    exclude: [],
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
  };
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "context-sources-sync-row-failure-"));
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
  setDbPathForTests(join(directory, "orchestration.db"));
  vi.stubEnv("FOLD_URL", ENDPOINT);
  vi.stubEnv("FOLD_TOKEN", "test-token");
  listed = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(
    async () =>
      new Response(JSON.stringify({ projects: listed.map(foldProject), total: listed.length }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
  );
  // Settle the one-shot legacy import while the catalogue is still empty.
  listSources();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  closeDb();
  closePlayerOneDb();
  setDbPathForTests(null);
  setPlayerOneDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

describe("discovery's sync, one project at a time", () => {
  it("skips a project it cannot write and still writes the rest of the endpoint's list", async () => {
    // Fold lists the project with no name, which the store refuses to write.
    upsertFoldSource({
      id: "fold:unnamed",
      name: "Was named",
      config: { slug: "unnamed", projectId: UNNAMED, url: ENDPOINT },
    });
    listed = [
      { id: UNNAMED, slug: "unnamed", name: " " },
      { id: OTHER, slug: "other", name: "Other" },
    ];

    const { synced } = await syncSources();

    expect(synced).toBe(1);
    expect(getSource("fold:other")).toMatchObject({ name: "Other" });
    // The endpoint answered and listed the project, so its row is not judged missing.
    expect(getSource("fold:unnamed")).toMatchObject({ name: "Was named", availability: "ok" });
  });

  it("writes a project discovered after the source added by hand for it was deleted", async () => {
    const byHand = createManualFoldSource({
      id: "manual-fold:by-hand",
      name: "By hand",
      endpointUrl: ENDPOINT,
      foldProjectId: BY_HAND,
    });
    expect(deleteManualFoldSource(byHand.id)).toBe(true);
    listed = [{ id: BY_HAND, slug: "by-hand", name: "Found on Fold" }];

    const { synced } = await syncSources();

    expect(synced).toBe(1);
    expect(getSource(byHand.id)).toBeNull();
    expect(getSource("fold:by-hand")).toMatchObject({ name: "Found on Fold", isManual: false });
  });
});

describe("a Fold project renamed between two refreshes", () => {
  function bindProject(sourceId: string): string {
    const project = createProject({ name: "Docs" });
    addProjectFoldSource(project.id, sourceId, 1);
    return project.id;
  }

  it("stays one source, still bound, with the new slug and name", async () => {
    listed = [{ id: RENAMED, slug: "old-slug", name: "Old name" }];
    await syncSources();
    const projectId = bindProject("fold:old-slug");
    listed = [{ id: RENAMED, slug: "new-slug", name: "New name" }];

    const { synced, sources } = await syncSources();

    expect(synced).toBe(1);
    // One row, under the id the project was first stored with, which is what the link names.
    expect(sources).toHaveLength(1);
    expect(getSource("fold:new-slug")).toBeNull();
    expect(getSource("fold:old-slug")).toMatchObject({
      name: "New name",
      availability: "ok",
      config: { slug: "new-slug", projectId: RENAMED, rootPath: "/new-slug" },
    });
    expect(listProjectFoldSources(projectId).map((link) => link.sourceId)).toEqual(["fold:old-slug"]);
  });

  it("does not let a project that takes the old slug take over the renamed project's row", async () => {
    listed = [{ id: RENAMED, slug: "docs", name: "Docs" }];
    await syncSources();
    const projectId = bindProject("fold:docs");
    // The new project is listed first, so it is written before the rename is seen.
    listed = [
      { id: OTHER, slug: "docs", name: "New docs" },
      { id: RENAMED, slug: "handbook", name: "Handbook" },
    ];

    const { synced } = await syncSources();

    expect(synced).toBe(2);
    expect(getSource("fold:docs")).toMatchObject({
      name: "Handbook",
      config: { projectId: RENAMED, slug: "handbook" },
    });
    expect(getSource("fold:docs-22222222")).toMatchObject({
      name: "New docs",
      config: { projectId: OTHER, slug: "docs" },
    });
    expect(listSources()).toHaveLength(2);
    expect(listProjectFoldSources(projectId).map((link) => link.sourceId)).toEqual(["fold:docs"]);
  });
});
