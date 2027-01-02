import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  FIXTURE_SCOPE_KEY,
  closeWorkspaceFixtures,
  createWorkspaceFixture,
  ftsMatches,
  pathOnlyDoc,
  postIngest,
  postReplace,
} from "./workspace-fixture.js";
import { openDatabase } from "../db.js";

// The per-file delta verb (#535). /ingest/replace treats absence from the payload as
// the deletion signal, so it can never carry a partial scope: one changed file in a
// 2,350-file workspace had to re-ship all 2,350 documents. /ingest/patch is the verb
// where absence means nothing -- upserts are applied, deletes are explicit and scoped,
// and the rest of the scope is left exactly as it was.

type DeltaResponse = { ok: boolean; scopeKey?: string; indexed?: number; deleted?: number; scopeCount?: number; error?: string };

afterEach(async () => {
  await closeWorkspaceFixtures();
});

function writeWorkspaceFile(workspaceRoot: string, relativePath: string, text: string, mtimeMs?: number): void {
  const abs = path.join(workspaceRoot, relativePath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, text);
  if (mtimeMs !== undefined) fs.utimesSync(abs, new Date(mtimeMs), new Date(mtimeMs));
}

function scopeRows(db: { prepare: (sql: string) => { all: (...args: unknown[]) => unknown[] } }, scopeKey: string): Array<{ workspace_path: string }> {
  return db.prepare(
    "SELECT workspace_path FROM search_documents WHERE scope_key = ? ORDER BY workspace_path",
  ).all(scopeKey) as Array<{ workspace_path: string }>;
}

describe("POST /ingest/patch", () => {
  it("upserts what it is given and leaves the rest of the scope intact", async () => {
    const fixture = createWorkspaceFixture();
    for (const name of ["a.md", "b.md", "c.md"]) {
      writeWorkspaceFile(fixture.workspaceRoot, name, `${name} original`, 1_700_000_000_000);
    }
    const seeded = await postReplace(fixture.server, ["a.md", "b.md", "c.md"].map((n) => pathOnlyDoc(fixture.workspaceRoot, n)));
    expect(seeded.indexed).toBe(3);

    // One file changes. The plugin ships exactly that one document and nothing else.
    writeWorkspaceFile(fixture.workspaceRoot, "b.md", "b.md rewritten saffron-pier-3141", 1_700_000_900_000);
    const { status, json } = await postIngest<DeltaResponse>(fixture.server, "/ingest/patch", {
      scopeKey: FIXTURE_SCOPE_KEY,
      upserts: [pathOnlyDoc(fixture.workspaceRoot, "b.md")],
      deletes: [],
    });

    expect(status).toBe(200);
    expect(json).toMatchObject({ ok: true, scopeKey: FIXTURE_SCOPE_KEY, indexed: 1, deleted: 0, scopeCount: 3 });
    // The falsifier for "absence is deletion": a.md and c.md were not in the payload
    // and must still be there. Against /ingest/replace semantics this is the line that
    // fails.
    expect(scopeRows(fixture.db, FIXTURE_SCOPE_KEY).map((r) => r.workspace_path)).toEqual(["a.md", "b.md", "c.md"]);
    // And the one that was sent was enriched with its new content, like a replace would.
    expect(ftsMatches(fixture.db, "saffron pier 3141")).toEqual([
      expect.objectContaining({ type: "workspace_file", workspace_path: "b.md" }),
    ]);
  });

  it("deletes exactly the ids it is given, and only inside the named scope", async () => {
    const fixture = createWorkspaceFixture();
    for (const name of ["a.md", "b.md", "c.md"]) {
      writeWorkspaceFile(fixture.workspaceRoot, name, `${name} text`, 1_700_000_000_000);
    }
    await postReplace(fixture.server, ["a.md", "b.md", "c.md"].map((n) => pathOnlyDoc(fixture.workspaceRoot, n)));
    // A second scope holding a document whose id we will also name in the deletes. The
    // delta must not be able to reach it: a payload arriving over HTTP with the API key
    // is trusted to speak for ITS scope only.
    const otherScope = "workspace_files:ws-other";
    const otherDoc = { ...pathOnlyDoc(fixture.workspaceRoot, "a.md", "ws-other"), scope_key: otherScope };
    await postReplace(fixture.server, [otherDoc], otherScope);

    const { json } = await postIngest<DeltaResponse>(fixture.server, "/ingest/patch", {
      scopeKey: FIXTURE_SCOPE_KEY,
      upserts: [],
      deletes: [
        `workspace_file:ws-test:a.md`,
        otherDoc.id,
        `workspace_file:ws-test:never-existed.md`,
      ],
    });

    expect(json).toMatchObject({ ok: true, indexed: 0, deleted: 1, scopeCount: 2 });
    expect(scopeRows(fixture.db, FIXTURE_SCOPE_KEY).map((r) => r.workspace_path)).toEqual(["b.md", "c.md"]);
    expect(scopeRows(fixture.db, otherScope).map((r) => r.workspace_path)).toEqual(["a.md"]);
    // The FTS side follows the row (the delete trigger fired), so the removed file no
    // longer matches while its twin in the other scope still does.
    expect(ftsMatches(fixture.db, '"a.md"').map((r) => r.doc_id)).toHaveLength(1);
  });

  it("treats a re-sent unchanged document as free, and reports the scope count after applying", async () => {
    const fixture = createWorkspaceFixture();
    writeWorkspaceFile(fixture.workspaceRoot, "notes.md", "steady state", 1_700_000_000_000);
    writeWorkspaceFile(fixture.workspaceRoot, "new.md", "brand new", 1_700_000_000_000);
    await postReplace(fixture.server, [pathOnlyDoc(fixture.workspaceRoot, "notes.md")]);

    // Same path, same mtime: the staleness skip holds, so a conservative sender that
    // re-sends a doc pays nothing. The new one is written. The count is what the scope
    // holds afterwards, which is what the plugin compares against its crawl.
    const { json } = await postIngest<DeltaResponse>(fixture.server, "/ingest/patch", {
      scopeKey: FIXTURE_SCOPE_KEY,
      upserts: [pathOnlyDoc(fixture.workspaceRoot, "notes.md"), pathOnlyDoc(fixture.workspaceRoot, "new.md")],
      deletes: [],
    });
    expect(json).toMatchObject({ ok: true, indexed: 1, deleted: 0, scopeCount: 2 });
  });

  it("indexes the contents of a file saved in a workspace made just before", async () => {
    const fixture = createWorkspaceFixture();
    writeWorkspaceFile(fixture.workspaceRoot, "a.md", "first", 1_700_000_000_000);
    // An earlier save leaves the workspace list read and cached.
    await postReplace(fixture.server, [pathOnlyDoc(fixture.workspaceRoot, "a.md")]);

    const newRoot = path.join(fixture.root, "workspaces", "just-made");
    const pluginDb = openDatabase(fixture.config.pluginDbPath);
    pluginDb
      .prepare("INSERT INTO workspaces (id, slug, name, description, localPath) VALUES (?, ?, ?, ?, ?)")
      .run("ws-new", "just-made", "Just Made", "", newRoot);
    pluginDb.close();
    writeWorkspaceFile(newRoot, "b.md", "copper-lantern-2718");

    await postIngest<DeltaResponse>(fixture.server, "/ingest/patch", {
      scopeKey: "workspace_files:ws-new",
      upserts: [pathOnlyDoc(newRoot, "b.md", "ws-new")],
      deletes: [],
    });
    expect(ftsMatches(fixture.db, "copper lantern 2718")).toEqual([
      expect.objectContaining({ type: "workspace_file", workspace_path: "b.md" }),
    ]);
  });

  it("forces every upsert into the named scope, whatever the document claims", async () => {
    const fixture = createWorkspaceFixture();
    writeWorkspaceFile(fixture.workspaceRoot, "a.md", "a", 1_700_000_000_000);
    const doc = { ...pathOnlyDoc(fixture.workspaceRoot, "a.md"), scope_key: "workspace_files:somewhere-else" };

    const { json } = await postIngest<DeltaResponse>(fixture.server, "/ingest/patch", {
      scopeKey: FIXTURE_SCOPE_KEY,
      upserts: [doc],
      deletes: [],
    });

    expect(json).toMatchObject({ ok: true, indexed: 1, scopeCount: 1 });
    expect(scopeRows(fixture.db, FIXTURE_SCOPE_KEY).map((r) => r.workspace_path)).toEqual(["a.md"]);
    expect(scopeRows(fixture.db, "workspace_files:somewhere-else")).toHaveLength(0);
  });

  it("rejects a payload without a scope key", async () => {
    const fixture = createWorkspaceFixture();
    const { status, json } = await postIngest<DeltaResponse>(fixture.server, "/ingest/patch", {
      upserts: [],
      deletes: [],
    });
    expect(status).toBe(400);
    expect(json.ok).toBe(false);
  });

  it("records a run row the admin status can show", async () => {
    const fixture = createWorkspaceFixture();
    writeWorkspaceFile(fixture.workspaceRoot, "a.md", "a", 1_700_000_000_000);
    await postIngest<DeltaResponse>(fixture.server, "/ingest/patch", {
      scopeKey: FIXTURE_SCOPE_KEY,
      upserts: [pathOnlyDoc(fixture.workspaceRoot, "a.md")],
      deletes: ["workspace_file:ws-test:gone.md"],
    });
    const run = fixture.db.prepare(
      "SELECT run_type, source, status, processed_count, upserted_count, deleted_count FROM search_sync_runs ORDER BY started_at DESC LIMIT 1",
    ).get() as Record<string, unknown>;
    expect(run).toMatchObject({ run_type: "patch", source: "replace", status: "done", processed_count: 2, upserted_count: 1, deleted_count: 0 });
  });
});
