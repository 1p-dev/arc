import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../runtime/src/player-one-db/database.js";
import { getSource, listSources, syncSources } from "../../runtime/src/context-sources/service.js";
import {
  createManualFoldSource,
  deleteManualFoldSource,
  upsertFoldSource,
} from "../../runtime/src/context-sources/store.js";
import {
  closeOrchestrationDb as closeDb,
  setOrchestrationDbPathForTests as setDbPathForTests,
} from "../../runtime/src/player-one-db/orchestration-store.js";

const ENDPOINT = "https://fold.invalid";
const RENAMED = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const BY_HAND = "33333333-3333-4333-8333-333333333333";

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
    // The project was discovered under its old slug; Fold now lists it under a
    // new one, whose row the identity index refuses.
    upsertFoldSource({
      id: "fold:old-slug",
      name: "Old slug",
      config: { slug: "old-slug", projectId: RENAMED, url: ENDPOINT },
    });
    listed = [
      { id: RENAMED, slug: "new-slug", name: "New slug" },
      { id: OTHER, slug: "other", name: "Other" },
    ];

    const { synced } = await syncSources();

    expect(synced).toBe(1);
    expect(getSource("fold:new-slug")).toBeNull();
    expect(getSource("fold:other")).toMatchObject({ name: "Other" });
    // The endpoint answered and listed the project, so its row is not judged missing.
    expect(getSource("fold:old-slug")).toMatchObject({ name: "Old slug", availability: "ok" });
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
