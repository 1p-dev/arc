/**
 * The one registry of memory spaces arriving in 1p.db (section 10, "The
 * migration"): one row for each provider and space id, and the memories
 * connected from an account moved out of their Fold sources with every link,
 * in one step that deletes the old copies and changes nothing the second time.
 */

import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";

const logged = vi.hoisted(() => ({ lines: [] as string[] }));

vi.mock("../logging/subsystem.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../logging/subsystem.js")>();
  return {
    ...actual,
    createSubsystemLogger: (name: string) => {
      const logger = actual.createSubsystemLogger(name);
      return new Proxy(logger, {
        get(target, key, receiver) {
          if (key === "info") {
            return (line: string) => logged.lines.push(line);
          }
          return Reflect.get(target, key, receiver);
        },
      });
    },
  };
});

const { PLAYER_ONE_DB_SCHEMA_VERSION, migratePlayerOneDb } = await import("./schema.js");

const NOW = "2026-11-20T10:00:00.000Z";

function freshDb(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON;");
  migratePlayerOneDb(db);
  return db;
}

/** A memory account here, as its store writes one. */
function memoryAccount(db: DatabaseSync, id: string, provider = "fold-cloud"): void {
  db.prepare(
    `INSERT INTO memory_accounts (id, provider, name, url, place, confirmed_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'automatic', 1, 1, 1)`,
  ).run(id, provider, id, `https://${id.replace(/[^a-z0-9]/g, "-")}.example`);
}

function project(db: DatabaseSync, id: string): void {
  db.prepare("INSERT INTO projects (id, name, description, created_at, updated_at) VALUES (?, ?, NULL, ?, ?)").run(
    id,
    id,
    NOW,
    NOW,
  );
}

/** A memory connected from an account the way the build before the registry kept it: on its Fold source's config. */
function oldConnectedMemory(
  db: DatabaseSync,
  input: {
    id: string;
    space: string;
    backend?: string;
    memory: Record<string, unknown>;
    projects: string[];
    endpoint?: string;
  },
): void {
  const endpoint = input.endpoint ?? "https://query.fold.example";
  const config = {
    slug: input.space,
    projectId: input.space,
    url: endpoint,
    ...(input.backend ? { backend: input.backend, space: input.space } : {}),
    memory: input.memory,
  };
  db.prepare(
    `INSERT INTO fold_sources (id, name, description, config_json, created_at, updated_at, endpoint_url, fold_project_id, is_manual)
     VALUES (?, ?, NULL, ?, ?, ?, ?, ?, 1)`,
  ).run(input.id, `Memory ${input.space}`, JSON.stringify(config), NOW, NOW, endpoint, input.space);
  for (const projectId of input.projects) {
    db.prepare(
      "INSERT INTO project_fold_sources (project_id, source_id, priority, created_at) VALUES (?, ?, 0, ?)",
    ).run(projectId, input.id, NOW);
  }
}

function tables(db: DatabaseSync) {
  return {
    spaces: db.prepare("SELECT * FROM memory_spaces ORDER BY id").all(),
    links: db.prepare("SELECT * FROM project_links WHERE entity_type = 'memory' ORDER BY project_id, entity_id").all(),
    global: db.prepare("SELECT * FROM global_links WHERE entity_type = 'memory' ORDER BY entity_id").all(),
    settings: db.prepare("SELECT * FROM project_knowledge_settings ORDER BY project_id, item_type, item_id").all(),
    edges: db.prepare("SELECT * FROM project_fold_sources ORDER BY project_id, source_id").all(),
    sources: db.prepare("SELECT id, config_json FROM fold_sources ORDER BY id").all(),
  };
}

describe("the schema version", () => {
  it("is a named constant chained after paired computers, never a literal, and the one harness agents follow", () => {
    const source = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "schema.ts"), "utf8");
    expect(source).toMatch(/const MEMORY_SPACES_SCHEMA_VERSION = MACHINES_PAIRED_COMPUTERS_SCHEMA_VERSION \+ 1;/);
    expect(source).toMatch(/const AGENT_HARNESS_SCHEMA_VERSION = MEMORY_SPACES_SCHEMA_VERSION \+ 1;/);
    const db = freshDb();
    try {
      expect(db.prepare("SELECT value FROM player_one_meta WHERE key = 'schema_version'").get()).toEqual({
        value: String(PLAYER_ONE_DB_SCHEMA_VERSION),
      });
    } finally {
      db.close();
    }
  });
});

describe("one row for each provider and space id", () => {
  it("refuses a second row for a space the registry already holds, at any registry id", () => {
    const db = freshDb();
    try {
      const insert = db.prepare(
        `INSERT INTO memory_spaces (id, kind, provider, space_id, created_at, updated_at) VALUES (?, 'connected', ?, ?, 1, 1)`,
      );
      insert.run("first", "fold-cloud", "docs-1");
      expect(() => insert.run("second", "fold-cloud", "docs-1")).toThrow(/UNIQUE/);
      // The same id at another provider is another space.
      insert.run("third", "fold-community", "docs-1");
      // A space id that differs only by case is another provider id, and so another space.
      insert.run("fourth", "fold-cloud", "DOCS-1");
      expect(db.prepare("SELECT count(*) AS n FROM memory_spaces").get()).toEqual({ n: 3 });
    } finally {
      db.close();
    }
  });
});

describe("the migration of connected memories", () => {
  it("moves each one into the registry with its project links, every-project link and search settings, and deletes the old copies", () => {
    const db = freshDb();
    try {
      project(db, "alpha");
      project(db, "beta");
      memoryAccount(db, "fold-cloud:1");
      memoryAccount(db, "fold-community:2", "fold-community");
      oldConnectedMemory(db, {
        id: "manual-fold:docs",
        space: "docs-1",
        backend: "fold-spaces",
        memory: {
          account: "fold-cloud:1",
          everyProject: true,
          access: "update",
          held: { level: "edit", payer: "you" },
        },
        projects: ["alpha", "beta"],
      });
      oldConnectedMemory(db, {
        id: "manual-fold:notes",
        space: "notes-1",
        memory: { account: "fold-community:2", everyProject: false, access: "use", yes: "migrated" },
        projects: ["alpha"],
      });
      db.prepare(
        `INSERT INTO project_knowledge_settings (project_id, item_type, item_id, pass_on, inherited_access, updated_at, search_mode)
         VALUES ('alpha', 'source', 'manual-fold:notes', 1, NULL, ?, 'named')`,
      ).run(NOW);
      // A plain Fold source beside them is no memory and stays as it is.
      db.prepare(
        `INSERT INTO fold_sources (id, name, config_json, created_at, updated_at, endpoint_url, fold_project_id, is_manual)
         VALUES ('manual-fold:plain', 'Plain', '{"slug":"plain"}', ?, ?, 'https://fold.example', 'plain-1', 1)`,
      ).run(NOW, NOW);
      db.prepare(
        "INSERT INTO project_fold_sources (project_id, source_id, priority, created_at) VALUES ('beta', 'manual-fold:plain', 0, ?)",
      ).run(NOW);

      migratePlayerOneDb(db);

      const spaces = db.prepare("SELECT * FROM memory_spaces ORDER BY space_id").all() as Array<
        Record<string, unknown>
      >;
      expect(
        spaces.map((row) => [row.kind, row.provider, row.space_id, row.account, row.index_source, row.yes]),
      ).toEqual([
        ["connected", "fold-cloud", "docs-1", "fold-cloud:1", "manual-fold:docs", null],
        ["connected", "fold-community", "notes-1", "fold-community:2", "manual-fold:notes", "migrated"],
      ]);
      expect(JSON.parse(String(spaces[0]?.held_json))).toEqual({ level: "edit", payer: "you" });
      const docs = String(spaces[0]?.id);
      const notes = String(spaces[1]?.id);
      // Links by registry id, update mapped to manage.
      const links = db
        .prepare("SELECT project_id, entity_id, access FROM project_links WHERE entity_type = 'memory'")
        .all();
      expect(links).toHaveLength(3);
      expect(links).toEqual(
        expect.arrayContaining([
          { project_id: "alpha", entity_id: docs, access: "manage" },
          { project_id: "alpha", entity_id: notes, access: "use" },
          { project_id: "beta", entity_id: docs, access: "manage" },
        ]),
      );
      expect(db.prepare("SELECT entity_id, access FROM global_links WHERE entity_type = 'memory'").all()).toEqual([
        { entity_id: docs, access: "manage" },
      ]);
      expect(
        db.prepare("SELECT project_id, item_type, item_id, search_mode FROM project_knowledge_settings").all(),
      ).toEqual([{ project_id: "alpha", item_type: "memory", item_id: notes, search_mode: "named" }]);
      // The old copies are gone: no source edge, no connection on the config; the plain source keeps its edge.
      expect(db.prepare("SELECT project_id, source_id FROM project_fold_sources").all()).toEqual([
        { project_id: "beta", source_id: "manual-fold:plain" },
      ]);
      const configs = db.prepare("SELECT id, config_json FROM fold_sources ORDER BY id").all() as Array<{
        id: string;
        config_json: string;
      }>;
      expect(configs.map((row) => [row.id, "memory" in JSON.parse(row.config_json)])).toEqual([
        ["manual-fold:docs", false],
        ["manual-fold:notes", false],
        ["manual-fold:plain", false],
      ]);
    } finally {
      db.close();
    }
  });

  it("changes nothing on a second run", () => {
    const db = freshDb();
    try {
      project(db, "alpha");
      memoryAccount(db, "fold-cloud:1");
      oldConnectedMemory(db, {
        id: "manual-fold:docs",
        space: "docs-1",
        backend: "fold-spaces",
        memory: { account: "fold-cloud:1", everyProject: true, access: "update" },
        projects: ["alpha"],
      });
      migratePlayerOneDb(db);
      const once = tables(db);
      migratePlayerOneDb(db);
      expect(tables(db)).toEqual(once);
    } finally {
      db.close();
    }
  });

  it("keeps the row the registry already holds for a space, so a restored older copy joins it rather than doubling it", () => {
    const db = freshDb();
    try {
      project(db, "alpha");
      db.prepare(
        `INSERT INTO memory_spaces (id, kind, provider, space_id, title, account, index_source, created_at, updated_at)
         VALUES ('held-already', 'connected', 'fold-cloud', 'docs-1', 'Docs', 'fold-cloud:1', 'manual-fold:docs', 1, 1)`,
      ).run();
      oldConnectedMemory(db, {
        id: "manual-fold:docs",
        space: "docs-1",
        backend: "fold-spaces",
        memory: { account: "fold-cloud:1", everyProject: false, access: "use" },
        projects: ["alpha"],
      });
      migratePlayerOneDb(db);
      expect(db.prepare("SELECT id FROM memory_spaces").all()).toEqual([{ id: "held-already" }]);
      expect(db.prepare("SELECT entity_id FROM project_links WHERE entity_type = 'memory'").all()).toEqual([
        { entity_id: "held-already" },
      ]);
    } finally {
      db.close();
    }
  });

  it("drops an old connection it cannot read rather than guessing at it, and moves nothing for it", () => {
    const db = freshDb();
    try {
      project(db, "alpha");
      oldConnectedMemory(db, {
        id: "manual-fold:broken",
        space: "broken-1",
        memory: { everyProject: true },
        projects: ["alpha"],
      });
      migratePlayerOneDb(db);
      expect(db.prepare("SELECT count(*) AS n FROM memory_spaces").get()).toEqual({ n: 0 });
      // With no account it could only ever have read as a plain source, which it stays.
      expect(db.prepare("SELECT project_id, source_id FROM project_fold_sources").all()).toEqual([
        { project_id: "alpha", source_id: "manual-fold:broken" },
      ]);
      const row = db.prepare("SELECT config_json FROM fold_sources").get() as { config_json: string };
      expect("memory" in JSON.parse(row.config_json)).toBe(false);
    } finally {
      db.close();
    }
  });
});

describe("the migration's access, accounts and doubles", () => {
  it("gives manage only within the attach path's cap: Fold at Contributor or above, said; never Fold Community's", () => {
    const db = freshDb();
    try {
      project(db, "alpha");
      memoryAccount(db, "fold-cloud:1");
      memoryAccount(db, "fold-community:2", "fold-community");
      const update = (id: string, space: string, extra: Record<string, unknown>, backend?: string) =>
        oldConnectedMemory(db, {
          id,
          space,
          ...(backend ? { backend } : {}),
          memory: { everyProject: false, access: "update", ...extra },
          projects: ["alpha"],
        });
      update(
        "manual-fold:contributor",
        "contrib-1",
        { account: "fold-cloud:1", held: { level: "contribute" } },
        "fold-spaces",
      );
      update("manual-fold:viewer", "viewer-1", { account: "fold-cloud:1", held: { level: "read" } }, "fold-spaces");
      update("manual-fold:unknown", "unknown-1", { account: "fold-cloud:1" }, "fold-spaces");
      update("manual-fold:community", "community-1", { account: "fold-community:2" });

      migratePlayerOneDb(db);

      const access = db
        .prepare(
          `SELECT s.space_id AS space, l.access AS access FROM project_links l
             JOIN memory_spaces s ON s.id = l.entity_id ORDER BY s.space_id`,
        )
        .all();
      expect(access).toEqual([
        { space: "community-1", access: "use" },
        { space: "contrib-1", access: "manage" },
        { space: "unknown-1", access: "use" },
        { space: "viewer-1", access: "use" },
      ]);
    } finally {
      db.close();
    }
  });

  it("keeps a memory whose account is not here without that account, its record and places intact, to be connected again", () => {
    const db = freshDb();
    try {
      project(db, "alpha");
      oldConnectedMemory(db, {
        id: "manual-fold:orphan",
        space: "orphan-1",
        backend: "fold-spaces",
        memory: { account: "fold-cloud:gone", everyProject: false, access: "use" },
        projects: ["alpha"],
      });
      migratePlayerOneDb(db);
      expect(db.prepare("SELECT account, index_source FROM memory_spaces").all()).toEqual([
        { account: null, index_source: "manual-fold:orphan" },
      ]);
      expect(db.prepare("SELECT project_id FROM project_links WHERE entity_type = 'memory'").all()).toEqual([
        { project_id: "alpha" },
      ]);
    } finally {
      db.close();
    }
  });

  it("makes two sources of one space one memory, kept by the one whose account is here, and records which and why", () => {
    const db = freshDb();
    try {
      logged.lines = [];
      project(db, "alpha");
      project(db, "beta");
      memoryAccount(db, "fold-cloud:2");
      // Connected first, from an account that has gone since.
      oldConnectedMemory(db, {
        id: "manual-fold:first",
        space: "docs-1",
        backend: "fold-spaces",
        memory: { account: "fold-cloud:gone", everyProject: false, access: "use" },
        projects: ["alpha"],
      });
      oldConnectedMemory(db, {
        id: "manual-fold:second",
        space: "DOCS-1",
        endpoint: "https://query-two.fold.example",
        backend: "fold-spaces",
        memory: { account: "fold-cloud:2", everyProject: false, access: "update", held: { level: "admin" } },
        projects: ["alpha", "beta"],
      });

      migratePlayerOneDb(db);

      const spaces = db.prepare("SELECT id, space_id, account, index_source FROM memory_spaces").all() as Array<
        Record<string, unknown>
      >;
      expect(spaces).toEqual([
        expect.objectContaining({ space_id: "docs-1", account: "fold-cloud:2", index_source: "manual-fold:second" }),
      ]);
      expect(
        db
          .prepare("SELECT project_id, access FROM project_links WHERE entity_type = 'memory' ORDER BY project_id")
          .all(),
      ).toEqual([
        { project_id: "alpha", access: "manage" },
        { project_id: "beta", access: "manage" },
      ]);
      expect(logged.lines.join("\n")).toMatch(
        /evt=memory_spaces_migration_kept .*kept_account=fold-cloud:2 .*other_account=fold-cloud:gone other_source=manual-fold:first reason=/,
      );
    } finally {
      db.close();
    }
  });
});
