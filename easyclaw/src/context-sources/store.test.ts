import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closeEasyDb, setEasyDbPathForTests } from "../easy-db/database.js";
import { createProject } from "../projects/store.js";
import { DEFAULT_PROJECT_ID } from "../projects/types.js";
import {
  addProjectFoldSource,
  deleteFoldSource,
  getFoldSource,
  importLegacyFoldSourcesOnce,
  listFoldSources,
  listProjectFoldSources,
  replaceProjectFoldSources,
  resolveProjectFoldSourceIds,
  upsertFoldSource,
  type FoldSource,
} from "./store.js";

let directory = "";

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "easy-db-fold-sources-"));
  setEasyDbPathForTests(join(directory, "easy.db"));
});

afterEach(() => {
  closeEasyDb();
  setEasyDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

function legacySource(id: string, name: string): FoldSource {
  return {
    id,
    name,
    description: `${name} description`,
    config: { slug: id.slice("fold:".length), projectId: `${id}-uuid`, nested: { ok: true } },
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-02-01T00:00:00.000Z",
  };
}

describe("easy.db Fold-source store", () => {
  it("round-trips source CRUD, stable ordering, JSON configuration, and optional fields", () => {
    upsertFoldSource({
      id: "fold:zeta",
      name: "Zeta",
      config: { slug: "zeta", projectId: "zeta-id", flags: ["one", "two"] },
    });
    upsertFoldSource({
      id: "fold:alpha",
      name: "Alpha",
      description: "Alpha source",
      config: { slug: "alpha", projectId: "alpha-id" },
    });

    expect(listFoldSources().map((source) => source.id)).toEqual(["fold:alpha", "fold:zeta"]);
    const original = getFoldSource("fold:zeta");
    expect(original).toEqual(
      expect.objectContaining({
        id: "fold:zeta",
        description: null,
        config: { slug: "zeta", projectId: "zeta-id", flags: ["one", "two"] },
      }),
    );

    upsertFoldSource({
      id: "fold:zeta",
      name: "Zeta renamed",
      description: null,
      config: { slug: "zeta-renamed", projectId: "zeta-id" },
    });
    expect(getFoldSource("fold:zeta")).toEqual(
      expect.objectContaining({
        name: "Zeta renamed",
        description: null,
        config: { slug: "zeta-renamed", projectId: "zeta-id" },
        createdAt: original?.createdAt,
      }),
    );

    closeEasyDb();
    expect(getFoldSource("fold:alpha")).toEqual(
      expect.objectContaining({ name: "Alpha", description: "Alpha source" }),
    );
    expect(getFoldSource("fold:missing")).toBeNull();
  });

  it("manages direct project edges atomically and keeps effective resolution behind one seam", () => {
    const project = createProject({ name: "Search context" });
    for (const id of ["fold:one", "fold:two"]) {
      upsertFoldSource({ id, name: id, config: { slug: id } });
    }

    replaceProjectFoldSources(project.id, ["fold:one", "fold:two"]);
    const direct = listProjectFoldSources(project.id);
    expect(direct).toEqual([
      expect.objectContaining({ projectId: project.id, sourceId: "fold:one", priority: 2 }),
      expect.objectContaining({ projectId: project.id, sourceId: "fold:two", priority: 1 }),
    ]);
    expect(direct.every((entry) => Number.isFinite(Date.parse(entry.createdAt)))).toBe(true);
    expect(resolveProjectFoldSourceIds(project.id)).toEqual(["fold:one", "fold:two"]);

    const oneCreatedAt = direct.find((entry) => entry.sourceId === "fold:one")?.createdAt;
    addProjectFoldSource(project.id, "fold:two", 9);
    expect(listProjectFoldSources(project.id)).toEqual([
      expect.objectContaining({ sourceId: "fold:two", priority: 9 }),
      expect.objectContaining({ sourceId: "fold:one", priority: 2, createdAt: oneCreatedAt }),
    ]);
    expect(() => addProjectFoldSource(project.id, "fold:missing", 8)).toThrow(
      "fold_source_not_found",
    );
    expect(() => addProjectFoldSource(project.id, "fold:one", 1.5)).toThrow(
      "invalid_project_fold_source_priority",
    );

    expect(() => replaceProjectFoldSources(project.id, ["fold:two", "fold:missing"])).toThrow(
      /FOREIGN KEY constraint failed/,
    );
    expect(resolveProjectFoldSourceIds(project.id)).toEqual(["fold:two", "fold:one"]);

    const originalCreatedAt = direct.find((entry) => entry.sourceId === "fold:two")?.createdAt;
    replaceProjectFoldSources(project.id, ["fold:two", "fold:two"]);
    expect(listProjectFoldSources(project.id)[0]?.createdAt).toBe(originalCreatedAt);
    expect(resolveProjectFoldSourceIds(project.id)).toEqual(["fold:two"]);

    deleteFoldSource("fold:two");
    expect(resolveProjectFoldSourceIds(project.id)).toEqual([]);
    expect(() => listProjectFoldSources("missing-project")).toThrow("project_not_found");
    expect(() => replaceProjectFoldSources("missing-project", [])).toThrow("project_not_found");
  });

  it("imports one resolved legacy snapshot, skips orphan links, and never resurrects it", () => {
    const snapshot = {
      sources: [legacySource("fold:legacy", "Legacy")],
      projectSources: [
        {
          projectId: DEFAULT_PROJECT_ID,
          sourceId: "fold:legacy",
          priority: 4,
          createdAt: "2026-03-01T00:00:00.000Z",
        },
        {
          projectId: DEFAULT_PROJECT_ID,
          sourceId: "fold:orphan",
          priority: 3,
          createdAt: "2026-03-01T00:00:00.000Z",
        },
        {
          projectId: "missing-project",
          sourceId: "fold:legacy",
          priority: 2,
          createdAt: "2026-03-01T00:00:00.000Z",
        },
      ],
    };

    expect(importLegacyFoldSourcesOnce(snapshot)).toEqual({
      imported: true,
      sourceCount: 1,
      projectSourceCount: 1,
      skippedOrphanProjectSourceCount: 2,
    });
    expect(getFoldSource("fold:legacy")).toEqual(legacySource("fold:legacy", "Legacy"));
    expect(listProjectFoldSources(DEFAULT_PROJECT_ID)).toEqual([
      {
        projectId: DEFAULT_PROJECT_ID,
        sourceId: "fold:legacy",
        priority: 4,
        createdAt: "2026-03-01T00:00:00.000Z",
      },
    ]);

    deleteFoldSource("fold:legacy");
    closeEasyDb();
    expect(importLegacyFoldSourcesOnce(snapshot)).toEqual({
      imported: false,
      sourceCount: 0,
      projectSourceCount: 0,
      skippedOrphanProjectSourceCount: 0,
    });
    expect(listFoldSources()).toEqual([]);
    expect(resolveProjectFoldSourceIds(DEFAULT_PROJECT_ID)).toEqual([]);
  });

  it("rejects an unmarked populated destination without recording the marker", () => {
    upsertFoldSource({
      id: "fold:existing",
      name: "Existing",
      config: { slug: "existing" },
    });
    const snapshot = {
      sources: [legacySource("fold:legacy", "Legacy")],
      projectSources: [],
    };

    expect(() => importLegacyFoldSourcesOnce(snapshot)).toThrow(
      "fold_sources_legacy_import_destination_not_empty",
    );
    expect(listFoldSources().map((source) => source.id)).toEqual(["fold:existing"]);

    deleteFoldSource("fold:existing");
    expect(importLegacyFoldSourcesOnce(snapshot)).toEqual(
      expect.objectContaining({ imported: true, sourceCount: 1 }),
    );
  });
});
