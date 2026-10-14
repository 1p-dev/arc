import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const events = vi.hoisted(() => ({
  emitContextConnectionsUpdated: vi.fn(),
}));

// The runtime module the service calls directly since chunk 08 moved it.
// Mocking the `player-one/plugin-sdk/player-one-domain-events` subpath here would be an
// inert double: a different module id, which nothing in this graph imports.
// importOriginal plus overrides, because the publishers module carries more
// than this file stubs and a factory naming only these would blank the rest.
vi.mock("../../runtime/src/infra/domain-events/publishers.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  ...events,
}));

import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../runtime/src/player-one-db/database.js";
import { listSources, syncSources } from "../../runtime/src/context-sources/service.js";
import { closeOrchestrationDb as closeDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../runtime/src/player-one-db/orchestration-store.js";

let directory: string;
let projectName: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "context-sources-sync-event-"));
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
  setDbPathForTests(join(directory, "orchestration.db"));
  vi.stubEnv("FOLD_URL", "https://fold.invalid");
  vi.stubEnv("FOLD_TOKEN", "test-token");
  projectName = "Catalogue source";
  events.emitContextConnectionsUpdated.mockReset();
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(
    JSON.stringify({
      projects: [{
        id: "fold-project-1",
        slug: "catalogue-source",
        name: projectName,
        description: "Searchable catalogue",
        provider: "local",
        root_path: "/catalogue",
        memory_count: 0,
        include: ["**/*"],
        exclude: [],
        created_at: "2026-01-01T00:00:00.000Z",
        updated_at: "2026-01-01T00:00:00.000Z",
      }],
      total: 1,
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  ));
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

describe("context source catalogue sync events", () => {
  it("publishes one global invalidation only when the catalogue changes", async () => {
    await syncSources();

    expect(listSources()).toEqual([
      expect.objectContaining({ id: "fold:catalogue-source", name: "Catalogue source" }),
    ]);
    expect(events.emitContextConnectionsUpdated).toHaveBeenCalledTimes(1);
    expect(events.emitContextConnectionsUpdated).toHaveBeenCalledWith(
      [],
      { reason: "fold_sources_synced" },
    );

    events.emitContextConnectionsUpdated.mockClear();
    await syncSources();
    expect(events.emitContextConnectionsUpdated).not.toHaveBeenCalled();

    projectName = "Catalogue source renamed";
    await syncSources();
    expect(events.emitContextConnectionsUpdated).toHaveBeenCalledTimes(1);
    expect(listSources()[0]?.name).toBe("Catalogue source renamed");
  });
});
