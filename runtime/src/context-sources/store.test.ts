import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { createProject } from "../projects/store.js";
import { DEFAULT_PROJECT_ID } from "../projects/types.js";
import {
  addProjectFoldSource,
  countFoldSourceProjectLinks,
  createManualFoldSource,
  createOrPromoteManualFoldSource,
  deleteManualFoldSource,
  deleteFoldSource,
  findFoldSourceByIdentity,
  getFoldSource,
  getManualFoldSource,
  importLegacyFoldSourcesOnce,
  listFoldSources,
  listFoldSourceProjectLinks,
  listManualFoldSources,
  listManualFoldSourcesPage,
  listProjectFoldSources,
  repairLegacyOrphanFoldSourceImports,
  replaceProjectFoldSources,
  resolveProjectFoldSourceIds,
  updateManualFoldSource,
  upsertFoldSource,
  type LegacyFoldSource,
} from "./store.js";

let directory = "";

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "player-one-db-fold-sources-"));
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
});

afterEach(() => {
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

function legacySource(id: string, name: string): LegacyFoldSource {
  const foldProjectId = `${id}-uuid`;
  return {
    id,
    name,
    description: `${name} description`,
    endpointUrl: null,
    foldProjectId,
    isManual: false,
    config: { slug: id.slice("fold:".length), projectId: foldProjectId, nested: { ok: true } },
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-02-01T00:00:00.000Z",
  };
}

describe("1p.db Fold-source store", () => {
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
    expect(listManualFoldSources()).toEqual([]);
    const original = getFoldSource("fold:zeta");
    expect(original).toEqual(
      expect.objectContaining({
        id: "fold:zeta",
        description: null,
        endpointUrl: null,
        foldProjectId: "zeta-id",
        isManual: false,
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

    closePlayerOneDb();
    expect(getFoldSource("fold:alpha")).toEqual(
      expect.objectContaining({ name: "Alpha", description: "Alpha source" }),
    );
    expect(getFoldSource("fold:missing")).toBeNull();
  });

  it("promotes discovered identities, supports opaque manual IDs, and refuses linked deletion", () => {
    const project = createProject({ name: "Manual knowledge" });
    upsertFoldSource({
      id: "fold:discovered",
      name: "Discovered",
      config: {
        slug: "discovered",
        projectId: "AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA",
        url: "https://FOLD.example.test/",
        tokenVar: "FOLD_TOKEN",
      },
    });
    expect(findFoldSourceByIdentity("https://fold.example.test", "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")).toMatchObject(
      { id: "fold:discovered", isManual: false },
    );

    const promoted = createOrPromoteManualFoldSource(
      {
        id: "caller-id-is-not-used-for-an-existing-identity",
        name: "Product handbook",
        description: "Customer-facing product knowledge",
        endpointUrl: "https://fold.example.test/",
        foldProjectId: "AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA",
        config: { slug: "product-handbook", tokenVar: "FOLD_TOKEN" },
      },
      { projectId: project.id, priority: 7 },
    );

    expect(promoted).toMatchObject({
      id: "fold:discovered",
      name: "Product handbook",
      endpointUrl: "https://fold.example.test",
      foldProjectId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      isManual: true,
    });
    expect(getManualFoldSource(promoted.id)).toEqual(promoted);
    expect(listManualFoldSources().map((source) => source.id)).toEqual([promoted.id]);
    expect(listFoldSourceProjectLinks(promoted.id)).toEqual([
      expect.objectContaining({ projectId: project.id, sourceId: promoted.id, priority: 7 }),
    ]);
    expect(countFoldSourceProjectLinks(promoted.id)).toBe(1);
    expect(() => deleteManualFoldSource(promoted.id)).toThrow("fold_source_in_use");

    const opaque = createManualFoldSource({
      name: "Opaque source",
      endpointUrl: "https://other-fold.example.test",
      foldProjectId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      config: { slug: "opaque", tokenVar: "OTHER_FOLD_TOKEN" },
    });
    expect(opaque.id).toMatch(/^fold-source:[0-9a-f-]{36}$/);
    expect(opaque.isManual).toBe(true);
    expect(() =>
      updateManualFoldSource(opaque.id, {
        name: "Collision",
        endpointUrl: promoted.endpointUrl!,
        foldProjectId: promoted.foldProjectId!,
      }),
    ).toThrow("fold_source_identity_conflict");
    expect(
      updateManualFoldSource(opaque.id, {
        name: "Opaque source renamed",
        endpointUrl: "https://other-fold.example.test/",
        foldProjectId: "BBBBBBBB-BBBB-4BBB-8BBB-BBBBBBBBBBBB",
        config: { slug: "opaque-renamed" },
      }),
    ).toMatchObject({
      id: opaque.id,
      name: "Opaque source renamed",
      foldProjectId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      isManual: true,
    });

    replaceProjectFoldSources(project.id, []);
    expect(deleteManualFoldSource(promoted.id)).toBe(true);
    expect(getManualFoldSource(promoted.id)).toBeNull();
    expect(getFoldSource(promoted.id)).toMatchObject({ isManual: false });

    expect(() =>
      createOrPromoteManualFoldSource(
        {
          name: "Rolled back",
          endpointUrl: "https://rollback.example.test",
          foldProjectId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
        },
        { projectId: "missing-project" },
      ),
    ).toThrow("project_not_found");
    expect(
      findFoldSourceByIdentity("https://rollback.example.test", "cccccccc-cccc-4ccc-8ccc-cccccccccccc"),
    ).toBeNull();
  });

  it("gives a discovered row back as discovery left it when the source made from it is deleted", () => {
    const discoveredConfig = {
      slug: "own-fold",
      projectId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
      url: "https://fold.example.test",
      tokenVar: "FOLD_TOKEN",
    };
    upsertFoldSource({ id: "fold:own-fold", name: "Own Fold", description: "From Fold", config: discoveredConfig });
    const identity = { endpointUrl: "https://fold.example.test", foldProjectId: discoveredConfig.projectId };

    const promoted = createOrPromoteManualFoldSource({
      ...identity,
      name: "Roll own Fold",
      config: {
        slug: "custom-slug",
        credentialRef: { source: "vault", provider: "player-one", id: "captured" },
        // A caller cannot choose what a delete restores.
        discovered: { name: "Forged", config: {} },
      },
    });
    expect(promoted).toMatchObject({ id: "fold:own-fold", name: "Roll own Fold", isManual: true });
    // Neither an edit nor a second create on the same identity replaces what was saved.
    updateManualFoldSource(promoted.id, { ...identity, name: "Renamed", config: { slug: "renamed" } });
    createOrPromoteManualFoldSource({ ...identity, name: "Created again" });

    expect(deleteManualFoldSource(promoted.id)).toBe(true);
    expect(getFoldSource(promoted.id)).toMatchObject({
      name: "Own Fold",
      description: "From Fold",
      isManual: false,
      config: discoveredConfig,
    });

    // A source nobody discovered has nothing to go back to, so it goes, and its
    // project's identity is free for discovery to write when the endpoint lists it.
    const opaque = createManualFoldSource({
      name: "Added by hand",
      endpointUrl: "https://other-fold.example.test",
      foldProjectId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
    });
    expect(deleteManualFoldSource(opaque.id)).toBe(true);
    expect(getFoldSource(opaque.id)).toBeNull();
    upsertFoldSource({
      id: "fold:found-later",
      name: "Found later",
      config: {
        slug: "found-later",
        projectId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
        url: "https://other-fold.example.test",
      },
    });
    expect(getFoldSource("fold:found-later")).toMatchObject({ name: "Found later", isManual: false });
  });

  describe("discovery's sync and the rows somebody made their own", () => {
    const endpointUrl = "https://fold.example.test";
    const foldProjectId = "ffffffff-ffff-4fff-8fff-ffffffffffff";
    const credentialRef = { source: "vault", provider: "player-one", id: "captured" };
    const found = (name: string, extra: Record<string, unknown> = {}) => ({
      id: "fold:own-fold",
      name,
      description: `${name} on Fold`,
      config: { slug: "own-fold", projectId: foldProjectId, url: endpointUrl, tokenVar: "FOLD_TOKEN", ...extra },
    });

    it("keeps a promoted source's name and credential, and a delete restores what discovery last found", () => {
      upsertFoldSource(found("Own Fold"));
      const promoted = createOrPromoteManualFoldSource({
        endpointUrl,
        foldProjectId,
        name: "My own Fold",
        config: { slug: "own-fold", credentialRef },
      });

      upsertFoldSource(found("Own Fold renamed", { rootPath: "/srv/renamed" }));
      const synced = getFoldSource(promoted.id);
      expect(synced).toMatchObject({ name: "My own Fold", description: null, isManual: true });
      expect(synced?.config).toMatchObject({ credentialRef });
      expect(synced?.config).not.toHaveProperty("rootPath");

      expect(deleteManualFoldSource(promoted.id)).toBe(true);
      expect(getFoldSource(promoted.id)).toMatchObject({
        name: "Own Fold renamed",
        description: "Own Fold renamed on Fold",
        isManual: false,
        config: found("Own Fold renamed", { rootPath: "/srv/renamed" }).config,
      });

      // Discovered again, the row is discovery's to rewrite.
      upsertFoldSource(found("Own Fold again"));
      expect(getFoldSource(promoted.id)).toMatchObject({
        name: "Own Fold again",
        description: "Own Fold again on Fold",
        config: found("Own Fold again").config,
      });
    });

    it("gives a row promoted before copies were kept one at the next sync", () => {
      upsertFoldSource(found("Own Fold"));
      const promoted = createOrPromoteManualFoldSource({ endpointUrl, foldProjectId, name: "My own Fold" });
      getPlayerOneDb()
        .prepare("UPDATE fold_sources SET config_json = ? WHERE id = ?")
        .run(JSON.stringify({ slug: "own-fold", projectId: foldProjectId, url: endpointUrl }), promoted.id);

      upsertFoldSource(found("Own Fold"));
      expect(getFoldSource(promoted.id)?.name).toBe("My own Fold");
      expect(deleteManualFoldSource(promoted.id)).toBe(true);
      expect(getFoldSource(promoted.id)).toMatchObject({ name: "Own Fold", config: found("Own Fold").config });
    });

    it("writes a renamed project to its promoted row, which keeps its name and restores the new slug on a delete", () => {
      upsertFoldSource(found("Own Fold"));
      const promoted = createOrPromoteManualFoldSource({
        endpointUrl,
        foldProjectId,
        name: "My own Fold",
        config: { slug: "own-fold", credentialRef },
      });
      const renamed = {
        id: "fold:own-fold-renamed",
        name: "Own Fold renamed",
        description: "Own Fold renamed on Fold",
        config: { slug: "own-fold-renamed", projectId: foldProjectId, url: endpointUrl, tokenVar: "FOLD_TOKEN" },
      };

      upsertFoldSource(renamed);

      expect(listFoldSources()).toHaveLength(1);
      expect(getFoldSource(renamed.id)).toBeNull();
      expect(getFoldSource(promoted.id)).toMatchObject({ name: "My own Fold", isManual: true });
      expect(getFoldSource(promoted.id)?.config).toMatchObject({ credentialRef });
      expect(deleteManualFoldSource(promoted.id)).toBe(true);
      expect(getFoldSource(promoted.id)).toMatchObject({
        name: "Own Fold renamed",
        isManual: false,
        config: renamed.config,
      });
    });

    it("leaves a project held by a source added by hand under its own id, without failing the sync", () => {
      const byHand = createManualFoldSource({
        id: "manual-fold:by-hand",
        name: "By hand",
        endpointUrl,
        foldProjectId,
        config: { credentialRef },
      });

      expect(() => upsertFoldSource(found("Found later"))).not.toThrow();
      expect(getFoldSource("fold:own-fold")).toBeNull();
      const kept = getFoldSource(byHand.id);
      expect(kept).toMatchObject({ name: "By hand", isManual: true, config: { credentialRef } });
      expect(kept?.config).not.toHaveProperty("discovered");
    });
  });

  it("manages direct project edges atomically and keeps effective resolution behind one seam", () => {
    const project = createProject({ name: "Search context" });
    for (const [id, foldProjectId] of [
      ["fold:one", "11111111-1111-4111-8111-111111111111"],
      ["fold:two", "22222222-2222-4222-8222-222222222222"],
    ] as const) {
      createManualFoldSource({
        id,
        name: id,
        endpointUrl: "https://fold.example.test",
        foldProjectId,
        config: { slug: id },
      });
    }
    upsertFoldSource({
      id: "fold:derived",
      name: "Workspace-derived source",
      config: { slug: "derived", projectId: "33333333-3333-4333-8333-333333333333" },
      endpointUrl: "https://fold.example.test",
      foldProjectId: "33333333-3333-4333-8333-333333333333",
    });

    expect(() => addProjectFoldSource(project.id, "fold:derived", 3)).toThrow("fold_source_not_manual");
    expect(() => replaceProjectFoldSources(project.id, ["fold:derived"])).toThrow("fold_source_not_manual");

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
    expect(() => addProjectFoldSource(project.id, "fold:missing", 8)).toThrow("fold_source_not_found");
    expect(() => addProjectFoldSource(project.id, "fold:one", 1.5)).toThrow("invalid_project_fold_source_priority");

    expect(() => replaceProjectFoldSources(project.id, ["fold:two", "fold:missing"])).toThrow("fold_source_not_found");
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

  it("searches and pages manual sources in SQLite with bulk project-link metadata", () => {
    const project = createProject({ name: "Large source catalogue" });
    for (let index = 1; index <= 6; index += 1) {
      const source = createManualFoldSource({
        id: `manual:${index}`,
        name: index <= 5 ? `Handbook ${index}` : "Release notes",
        description: index === 5 ? "Finance reference" : null,
        endpointUrl: `https://fold-${index}.example.test`,
        foldProjectId: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
      });
      if (index % 2 === 0) {
        addProjectFoldSource(project.id, source.id, index);
      }
    }

    const first = listManualFoldSourcesPage({ query: "HANDBOOK", limit: 2, offset: 0 });
    expect(first.items.map((item) => item.id)).toEqual(["manual:1", "manual:2"]);
    expect(first.total).toBe(5);
    expect(first.projectIdsBySourceId.get("manual:1")).toEqual([]);
    expect(first.projectIdsBySourceId.get("manual:2")).toEqual([project.id]);
    const second = listManualFoldSourcesPage({ query: "handbook", limit: 2, offset: 2 });
    expect(second.items.map((item) => item.id)).toEqual(["manual:3", "manual:4"]);

    const withoutDerivedBindings = listManualFoldSourcesPage({
      query: "handbook",
      limit: 10,
      offset: 0,
      excludeSourceIds: ["manual:2", "manual:5", "manual:2", ""],
    });
    expect(withoutDerivedBindings.items.map((item) => item.id)).toEqual(["manual:1", "manual:3", "manual:4"]);
    expect(withoutDerivedBindings.total).toBe(3);

    const linked = listManualFoldSourcesPage({
      query: "fold-",
      limit: 10,
      offset: 0,
      projectId: project.id,
    });
    expect(linked.items.map((item) => item.id)).toEqual(["manual:2", "manual:4", "manual:6"]);
    expect(linked.total).toBe(3);
    expect(linked.projectIdsBySourceId.get("manual:6")).toEqual([project.id]);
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
    expect(getFoldSource("fold:legacy")).toEqual({
      ...legacySource("fold:legacy", "Legacy"),
      isManual: true,
      // An imported row has never been looked at, and reads as available:
      // nothing about a tenant's search changes until a sweep has run (#700).
      availability: "ok",
      availabilityCheckedAt: null,
      availabilityReason: null,
    });
    expect(listProjectFoldSources(DEFAULT_PROJECT_ID)).toEqual([
      {
        projectId: DEFAULT_PROJECT_ID,
        sourceId: "fold:legacy",
        priority: 4,
        createdAt: "2026-03-01T00:00:00.000Z",
      },
    ]);

    deleteFoldSource("fold:legacy");
    closePlayerOneDb();
    expect(importLegacyFoldSourcesOnce(snapshot)).toEqual({
      imported: false,
      sourceCount: 0,
      projectSourceCount: 0,
      skippedOrphanProjectSourceCount: 0,
    });
    expect(listFoldSources()).toEqual([]);
    expect(resolveProjectFoldSourceIds(DEFAULT_PROJECT_ID)).toEqual([]);
  });

  it("repairs only legacy Default links and preserves explicit or modified sources", () => {
    const stale = legacySource("fold:stale-agent", "Stale agent");
    const shared = legacySource("fold:shared", "Shared source");
    const confirmed = legacySource("fold:confirmed", "Confirmed source");
    const intentionalProject = createProject({ name: "Intentional source project" });
    expect(
      importLegacyFoldSourcesOnce({
        sources: [stale, shared, confirmed],
        projectSources: [
          ...[stale, shared, confirmed].map((source, index) => ({
            projectId: DEFAULT_PROJECT_ID,
            sourceId: source.id,
            priority: index + 1,
            createdAt: "2026-03-01T00:00:00.000Z",
          })),
          {
            projectId: intentionalProject.id,
            sourceId: shared.id,
            priority: 9,
            createdAt: "2026-03-01T00:00:00.000Z",
          },
        ],
      }),
    ).toEqual(expect.objectContaining({ imported: true, projectSourceCount: 4 }));
    getPlayerOneDb()
      .prepare("UPDATE fold_sources SET updated_at = ? WHERE id = ?")
      .run("2099-01-01T00:00:00.000Z", confirmed.id);

    expect(repairLegacyOrphanFoldSourceImports([stale.id, shared.id, confirmed.id, stale.id])).toEqual({
      importFound: true,
      repairedSourceCount: 1,
      removedProjectSourceCount: 2,
      skippedModifiedSourceCount: 1,
    });
    expect(getFoldSource(stale.id)).toMatchObject({ isManual: false });
    expect(getFoldSource(shared.id)).toMatchObject({ isManual: true });
    expect(getFoldSource(confirmed.id)).toMatchObject({ isManual: true });
    expect(resolveProjectFoldSourceIds(DEFAULT_PROJECT_ID)).toEqual([confirmed.id]);
    expect(resolveProjectFoldSourceIds(intentionalProject.id)).toEqual([shared.id]);

    expect(repairLegacyOrphanFoldSourceImports([stale.id, shared.id, confirmed.id])).toEqual({
      importFound: true,
      repairedSourceCount: 0,
      removedProjectSourceCount: 0,
      skippedModifiedSourceCount: 1,
    });
  });

  it("deduplicates legacy sources by durable endpoint/project identity during import", () => {
    const foldProjectId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
    const old = {
      ...legacySource("fold:old-slug", "Old slug"),
      endpointUrl: "https://fold.example.test",
      foldProjectId,
      config: {
        slug: "old-slug",
        projectId: foldProjectId,
        url: "https://fold.example.test/",
      },
    };
    const renamed = {
      ...legacySource("fold:new-slug", "New slug"),
      endpointUrl: "https://FOLD.example.test/",
      foldProjectId: foldProjectId.toUpperCase(),
      config: {
        slug: "new-slug",
        projectId: foldProjectId.toUpperCase(),
        url: "https://FOLD.example.test",
      },
    };

    expect(
      importLegacyFoldSourcesOnce({
        sources: [old, renamed],
        projectSources: [
          {
            projectId: DEFAULT_PROJECT_ID,
            sourceId: old.id,
            priority: 2,
            createdAt: "2026-03-02T00:00:00.000Z",
          },
          {
            projectId: DEFAULT_PROJECT_ID,
            sourceId: renamed.id,
            priority: 5,
            createdAt: "2026-03-01T00:00:00.000Z",
          },
        ],
      }),
    ).toEqual({
      imported: true,
      sourceCount: 1,
      projectSourceCount: 1,
      skippedOrphanProjectSourceCount: 0,
    });
    expect(listFoldSources()).toEqual([
      expect.objectContaining({
        id: old.id,
        endpointUrl: "https://fold.example.test",
        foldProjectId,
        isManual: true,
      }),
    ]);
    expect(listProjectFoldSources(DEFAULT_PROJECT_ID)).toEqual([
      expect.objectContaining({
        sourceId: old.id,
        priority: 5,
        createdAt: "2026-03-01T00:00:00.000Z",
      }),
    ]);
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

    expect(() => importLegacyFoldSourcesOnce(snapshot)).toThrow("fold_sources_legacy_import_destination_not_empty");
    expect(listFoldSources().map((source) => source.id)).toEqual(["fold:existing"]);

    deleteFoldSource("fold:existing");
    expect(importLegacyFoldSourcesOnce(snapshot)).toEqual(expect.objectContaining({ imported: true, sourceCount: 1 }));
  });
});
