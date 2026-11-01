import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../runtime/src/player-one-db/database.js";
import { importLegacyFoldSourcesOnce } from "../../runtime/src/plugin-sdk/context-sources.js";
import {
  cleanupDeletedAgentLegacyContextDefaults,
  deleteSource,
  getProjectDirectSourceIds,
  listSources,
  repairOrphanedLegacyContextSourceImports,
} from "../../runtime/src/context-sources/service.js";
import { closeOrchestrationDb as closeDb, getOrchestrationDb as getDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../runtime/src/player-one-db/orchestration-store.js";
import {
  DEFAULT_PROJECT_ID,
  createProject,
  deleteLinksForEntity,
  linkEntity,
} from "player-one/plugin-sdk/projects";

let directory: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "context-sources-import-"));
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
  setDbPathForTests(join(directory, "orchestration.db"));
});

afterEach(() => {
  closeDb();
  closePlayerOneDb();
  setDbPathForTests(null);
  setPlayerOneDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

describe("legacy context source import", () => {
  it("maps each agent default to all of that agent's projects exactly once", () => {
    const first = createProject({ name: "First" });
    const second = createProject({ name: "Second" });
    linkEntity("agent", "agent-a", first.id);
    linkEntity("agent", "agent-a", second.id);

    const db = getDb();
    db.exec(`
      CREATE TABLE context_sources (
        id TEXT PRIMARY KEY,
        type TEXT NOT NULL,
        name TEXT NOT NULL,
        description TEXT,
        config TEXT NOT NULL,
        foldProjectId TEXT,
        createdAt TEXT NOT NULL,
        updatedAt TEXT NOT NULL
      );
      CREATE TABLE agent_context_defaults (
        agentId TEXT NOT NULL,
        sourceId TEXT NOT NULL,
        included INTEGER NOT NULL DEFAULT 1,
        maxResults INTEGER,
        priority INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (agentId, sourceId)
      );
    `);
    db.prepare(
      `INSERT INTO context_sources
         (id, type, name, description, config, createdAt, updatedAt)
       VALUES (?, 'fold', ?, NULL, ?, ?, ?)`,
    ).run(
      "fold:legacy",
      "Legacy",
      JSON.stringify({ slug: "legacy", projectId: "fold-project" }),
      "2026-01-01T00:00:00.000Z",
      "2026-01-02T00:00:00.000Z",
    );
    db.prepare(
      `INSERT INTO agent_context_defaults
         (agentId, sourceId, included, maxResults, priority)
       VALUES (?, ?, 1, NULL, 7)`,
    ).run("agent-a", "fold:legacy");
    db.prepare(
      `INSERT INTO agent_context_defaults
         (agentId, sourceId, included, maxResults, priority)
       VALUES (?, ?, 1, NULL, 3)`,
    ).run("unlinked-agent", "fold:orphaned");
    db.prepare(
      `INSERT INTO context_sources
         (id, type, name, description, config, createdAt, updatedAt)
       VALUES (?, 'fold', ?, NULL, ?, ?, ?)`,
    ).run(
      "fold:orphaned",
      "Deleted agent source",
      JSON.stringify({ slug: "orphaned", projectId: "orphaned-fold-project" }),
      "2026-01-01T00:00:00.000Z",
      "2026-01-02T00:00:00.000Z",
    );
    db.prepare(
      `INSERT INTO context_sources
         (id, type, name, description, config, createdAt, updatedAt)
       VALUES (?, 'other', ?, NULL, ?, ?, ?)`,
    ).run(
      "other:legacy",
      "Unsupported legacy source",
      JSON.stringify({ slug: "unsupported" }),
      "2026-01-01T00:00:00.000Z",
      "2026-01-02T00:00:00.000Z",
    );
    db.prepare(
      `INSERT INTO agent_context_defaults
         (agentId, sourceId, included, maxResults, priority)
       VALUES (?, ?, 1, NULL, 11)`,
    ).run("agent-a", "other:legacy");
    db.prepare(
      `INSERT INTO context_sources
         (id, type, name, description, config, foldProjectId, createdAt, updatedAt)
       VALUES (?, 'fold', ?, NULL, ?, ?, ?, ?)`,
    ).run(
      "fold:resource",
      "Resource",
      JSON.stringify({ slug: "resource" }),
      "fold-resource",
      "2026-01-01T00:00:00.000Z",
      "2026-01-02T00:00:00.000Z",
    );
    db.prepare(
      `INSERT INTO agent_context_defaults
         (agentId, sourceId, included, maxResults, priority)
       VALUES (?, ?, 1, NULL, 9)`,
    ).run("agent-a", "fold:resource");
    const now = new Date().toISOString();
    db.prepare(`INSERT INTO memory_systems (
      slug, workspace_path, system_root, audience, purpose, categories, access_json,
      fold_project, fold_project_id, is_legacy_engram, created_at, updated_at
    ) VALUES (?, ?, ?, 'internal', NULL, '[]', ?, ?, ?, 0, ?, ?)`).run(
      "resource",
      join(directory, "resource", "workspace"),
      join(directory, "resource", "memory"),
      JSON.stringify({
        audience: "internal",
        owners: ["agent-a"],
        agents: { "*": { r: false, w: false, s: false } },
      }),
      "resource",
      "fold-resource",
      now,
      now,
    );

    expect(listSources().map((source) => source.id)).toEqual([
      "fold:orphaned",
      "fold:legacy",
      "fold:resource",
    ]);
    // Resource-derived defaults are intentionally not imported as direct
    // project edges; the Memory Space link is the only authority for them.
    expect(getProjectDirectSourceIds(first.id)).toEqual(["fold:legacy"]);
    expect(getProjectDirectSourceIds(second.id)).toEqual(["fold:legacy"]);
    expect(getProjectDirectSourceIds(DEFAULT_PROJECT_ID)).toEqual([]);
    expect(listSources().find((source) => source.id === "fold:orphaned")).toMatchObject({
      isManual: false,
    });
    expect(repairOrphanedLegacyContextSourceImports()).toMatchObject({
      candidateSourceCount: 1,
      repairedSourceCount: 0,
      removedProjectSourceCount: 0,
    });

    // 1p.db's import marker is authoritative. Reopening the legacy plugin DB
    // after deleting the new source must not resurrect old defaults.
    deleteSource("fold:legacy");
    deleteSource("fold:orphaned");
    deleteSource("fold:resource");
    closeDb();
    expect(listSources()).toEqual([]);
    expect(getProjectDirectSourceIds(first.id)).toEqual([]);
    expect(getProjectDirectSourceIds(second.id)).toEqual([]);
    expect(getProjectDirectSourceIds(DEFAULT_PROJECT_ID)).toEqual([]);
  });

  it("repairs the legacy Default edge before deleting a removed agent's retry evidence", () => {
    const project = createProject({ name: "Agent source cleanup" });
    linkEntity("agent", "agent-doomed", project.id);
    const foldProjectId = "33333333-3333-4333-8333-333333333333";
    const now = new Date().toISOString();
    const db = getDb();
    db.exec(`
      CREATE TABLE context_sources (
        id TEXT PRIMARY KEY,
        type TEXT NOT NULL,
        name TEXT NOT NULL,
        description TEXT,
        config TEXT NOT NULL,
        foldProjectId TEXT,
        createdAt TEXT NOT NULL,
        updatedAt TEXT NOT NULL
      );
      CREATE TABLE agent_context_defaults (
        agentId TEXT NOT NULL,
        sourceId TEXT NOT NULL,
        included INTEGER NOT NULL DEFAULT 1,
        maxResults INTEGER,
        priority INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (agentId, sourceId)
      );
    `);
    db.prepare(
      `INSERT INTO context_sources
         (id, type, name, description, config, foldProjectId, createdAt, updatedAt)
       VALUES (?, 'fold', ?, NULL, ?, ?, ?, ?)`,
    ).run(
      "fold:agent-doomed",
      "Agent-owned source",
      JSON.stringify({
        slug: "agent-doomed",
        projectId: foldProjectId,
        url: "https://fold.example.test",
      }),
      foldProjectId,
      now,
      now,
    );
    db.prepare(
      `INSERT INTO agent_context_defaults
         (agentId, sourceId, included, maxResults, priority)
       VALUES (?, ?, 1, NULL, 4)`,
    ).run("agent-doomed", "fold:agent-doomed");
    importLegacyFoldSourcesOnce({
      sources: [{
        id: "fold:agent-doomed",
        name: "Agent-owned source",
        description: null,
        endpointUrl: "https://fold.example.test",
        foldProjectId,
        isManual: false,
        config: {
          slug: "agent-doomed",
          projectId: foldProjectId,
          url: "https://fold.example.test",
        },
        createdAt: now,
        updatedAt: now,
      }],
      projectSources: [{
        projectId: DEFAULT_PROJECT_ID,
        sourceId: "fold:agent-doomed",
        priority: 4,
        createdAt: now,
      }],
    });

    deleteLinksForEntity("agent", "agent-doomed");
    expect(cleanupDeletedAgentLegacyContextDefaults("agent-doomed")).toEqual({
      legacyDefaultCount: 1,
      importFound: true,
      repairedSourceCount: 1,
      removedProjectSourceCount: 1,
      skippedModifiedSourceCount: 0,
    });
    expect(getProjectDirectSourceIds(DEFAULT_PROJECT_ID)).toEqual([]);
    expect(listSources().find((source) => source.id === "fold:agent-doomed")).toMatchObject({
      isManual: false,
    });
    expect(
      db.prepare("SELECT COUNT(*) AS count FROM agent_context_defaults WHERE agentId = ?")
        .get("agent-doomed"),
    ).toEqual({ count: 0 });
  });

  it("preserves sources still used by an active agent or only present as a disabled default", () => {
    const removedProject = createProject({ name: "Removed agent project" });
    const activeProject = createProject({ name: "Active agent project" });
    linkEntity("agent", "agent-removed", removedProject.id);
    linkEntity("agent", "agent-active", activeProject.id);
    const db = getDb();
    db.exec(`
      CREATE TABLE context_sources (
        id TEXT PRIMARY KEY,
        type TEXT NOT NULL,
        name TEXT NOT NULL,
        description TEXT,
        config TEXT NOT NULL,
        foldProjectId TEXT,
        createdAt TEXT NOT NULL,
        updatedAt TEXT NOT NULL
      );
      CREATE TABLE agent_context_defaults (
        agentId TEXT NOT NULL,
        sourceId TEXT NOT NULL,
        included INTEGER NOT NULL DEFAULT 1,
        maxResults INTEGER,
        priority INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (agentId, sourceId)
      );
    `);
    const createdAt = "2026-01-01T00:00:00.000Z";
    const sources = [
      {
        id: "fold:shared-agent-source",
        name: "Shared agent source",
        foldProjectId: "55555555-5555-4555-8555-555555555555",
      },
      {
        id: "fold:disabled-default-source",
        name: "Disabled default source",
        foldProjectId: "66666666-6666-4666-8666-666666666666",
      },
    ];
    const insertSource = db.prepare(
      `INSERT INTO context_sources
         (id, type, name, description, config, foldProjectId, createdAt, updatedAt)
       VALUES (?, 'fold', ?, NULL, ?, ?, ?, ?)`,
    );
    for (const source of sources) {
      insertSource.run(
        source.id,
        source.name,
        JSON.stringify({
          slug: source.id.slice("fold:".length),
          projectId: source.foldProjectId,
          url: "https://fold.example.test",
        }),
        source.foldProjectId,
        createdAt,
        createdAt,
      );
    }
    const insertDefault = db.prepare(
      `INSERT INTO agent_context_defaults
         (agentId, sourceId, included, maxResults, priority)
       VALUES (?, ?, ?, NULL, ?)`,
    );
    insertDefault.run("agent-removed", sources[0].id, 1, 3);
    insertDefault.run("agent-active", sources[0].id, 1, 3);
    insertDefault.run("agent-removed", sources[1].id, 0, 2);
    importLegacyFoldSourcesOnce({
      sources: sources.map((source) => ({
        ...source,
        description: null,
        endpointUrl: "https://fold.example.test",
        isManual: false,
        config: {
          slug: source.id.slice("fold:".length),
          projectId: source.foldProjectId,
          url: "https://fold.example.test",
        },
        createdAt,
        updatedAt: createdAt,
      })),
      projectSources: sources.map((source, index) => ({
        projectId: DEFAULT_PROJECT_ID,
        sourceId: source.id,
        priority: 2 - index,
        createdAt,
      })),
    });

    deleteLinksForEntity("agent", "agent-removed");
    expect(cleanupDeletedAgentLegacyContextDefaults("agent-removed")).toEqual({
      legacyDefaultCount: 2,
      importFound: true,
      repairedSourceCount: 0,
      removedProjectSourceCount: 0,
      skippedModifiedSourceCount: 0,
    });
    expect(getProjectDirectSourceIds(DEFAULT_PROJECT_ID)).toEqual(sources.map((source) => source.id));
    expect(listSources().filter((source) => sources.some((item) => item.id === source.id)))
      .toEqual(expect.arrayContaining([
        expect.objectContaining({ id: sources[0].id, isManual: true }),
        expect.objectContaining({ id: sources[1].id, isManual: true }),
      ]));
    expect(
      db.prepare("SELECT agentId, sourceId FROM agent_context_defaults ORDER BY agentId, sourceId")
        .all(),
    ).toEqual([{ agentId: "agent-active", sourceId: sources[0].id }]);
  });

  it("repairs a source already imported for a deleted agent by the pre-fix cutover", () => {
    const db = getDb();
    db.exec(`
      CREATE TABLE context_sources (
        id TEXT PRIMARY KEY,
        type TEXT NOT NULL,
        name TEXT NOT NULL,
        description TEXT,
        config TEXT NOT NULL,
        foldProjectId TEXT,
        createdAt TEXT NOT NULL,
        updatedAt TEXT NOT NULL
      );
      CREATE TABLE agent_context_defaults (
        agentId TEXT NOT NULL,
        sourceId TEXT NOT NULL,
        included INTEGER NOT NULL DEFAULT 1,
        maxResults INTEGER,
        priority INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (agentId, sourceId)
      );
    `);
    const createdAt = "2026-01-01T00:00:00.000Z";
    const updatedAt = "2026-02-01T00:00:00.000Z";
    const foldProjectId = "44444444-4444-4444-8444-444444444444";
    const config = {
      slug: "deleted-agent",
      projectId: foldProjectId,
      url: "https://fold.example.test",
    };
    db.prepare(
      `INSERT INTO context_sources
         (id, type, name, description, config, foldProjectId, createdAt, updatedAt)
       VALUES (?, 'fold', ?, NULL, ?, ?, ?, ?)`,
    ).run(
      "fold:deleted-agent",
      "Deleted agent",
      JSON.stringify(config),
      foldProjectId,
      createdAt,
      updatedAt,
    );
    db.prepare(
      `INSERT INTO agent_context_defaults
         (agentId, sourceId, included, maxResults, priority)
       VALUES (?, ?, 1, NULL, 8)`,
    ).run("deleted-agent", "fold:deleted-agent");
    importLegacyFoldSourcesOnce({
      sources: [{
        id: "fold:deleted-agent",
        name: "Deleted agent",
        description: null,
        endpointUrl: "https://fold.example.test",
        foldProjectId,
        isManual: false,
        config,
        createdAt,
        updatedAt,
      }],
      projectSources: [{
        projectId: DEFAULT_PROJECT_ID,
        sourceId: "fold:deleted-agent",
        priority: 8,
        createdAt,
      }],
    });

    expect(repairOrphanedLegacyContextSourceImports()).toEqual({
      candidateSourceCount: 1,
      importFound: true,
      repairedSourceCount: 1,
      removedProjectSourceCount: 1,
      skippedModifiedSourceCount: 0,
    });
    expect(getProjectDirectSourceIds(DEFAULT_PROJECT_ID)).toEqual([]);
    expect(listSources().find((source) => source.id === "fold:deleted-agent")).toMatchObject({
      isManual: false,
    });
  });
});
