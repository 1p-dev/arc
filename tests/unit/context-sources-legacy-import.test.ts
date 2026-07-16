import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { closeEasyDb, setEasyDbPathForTests } from "../../easyclaw/src/easy-db/database.js";
import {
  deleteSource,
  getProjectSourceIds,
  listSources,
} from "../../plugin/src/context-sources.js";
import { closeDb, getDb, setDbPathForTests } from "../../plugin/src/db.js";
import {
  DEFAULT_PROJECT_ID,
  createProject,
  linkEntity,
} from "../../plugin/src/projects.js";

let directory: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "context-sources-import-"));
  setEasyDbPathForTests(join(directory, "easy.db"));
  setDbPathForTests(join(directory, "orchestration.db"));
});

afterEach(() => {
  closeDb();
  closeEasyDb();
  setDbPathForTests(null);
  setEasyDbPathForTests(null);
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
    ).run("unlinked-agent", "fold:legacy");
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
      "fold:legacy",
      "fold:resource",
    ]);
    // Resource-derived defaults are intentionally not imported as direct
    // project edges; the Memory Space link is the only authority for them.
    expect(getProjectSourceIds(first.id)).toEqual(["fold:legacy"]);
    expect(getProjectSourceIds(second.id)).toEqual(["fold:legacy"]);
    expect(getProjectSourceIds(DEFAULT_PROJECT_ID)).toEqual(["fold:legacy"]);

    // easy.db's import marker is authoritative. Reopening the legacy plugin DB
    // after deleting the new source must not resurrect old defaults.
    deleteSource("fold:legacy");
    deleteSource("fold:resource");
    closeDb();
    expect(listSources()).toEqual([]);
    expect(getProjectSourceIds(first.id)).toEqual([]);
    expect(getProjectSourceIds(second.id)).toEqual([]);
    expect(getProjectSourceIds(DEFAULT_PROJECT_ID)).toEqual([]);
  });
});
