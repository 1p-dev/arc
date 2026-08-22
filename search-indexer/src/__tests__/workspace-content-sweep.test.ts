import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readMetaCursorValue } from "../tracking.js";
import {
  WORKSPACE_CONTENT_VERSION,
  WORKSPACE_CONTENT_VERSION_CURSOR,
} from "../sources/workspace-content.js";
import {
  closeWorkspaceFixtures,
  createWorkspaceFixture,
  ftsMatches,
  pathOnlyDoc,
  postReplace,
} from "./workspace-fixture.js";

afterEach(async () => {
  await closeWorkspaceFixtures();
});

describe("workspaces scope sweep", () => {
  it("indexes file content searchable through FTS, leaving other doc types alone", async () => {
    const fixture = createWorkspaceFixture();
    fs.mkdirSync(path.join(fixture.workspaceRoot, "fold"), { recursive: true });
    fs.writeFileSync(
      path.join(fixture.workspaceRoot, "fold", "needle.txt"),
      "Fold regression phrase: cobalt-harbour-9827",
    );
    // An unrelated doc type must survive the workspaces sweep untouched.
    fixture.db.prepare(
      `INSERT INTO search_documents (doc_id, type, source_id, title, body, scope_key, content_hash, indexed_at, status)
       VALUES ('session:keep', 'session', 'keep', 'Keep', 'session body text', 'session:keep', 'hash', '2026-01-01T00:00:00Z', 'indexed')`,
    ).run();

    const result = await fixture.server.runWorkspacesReindex();

    expect(result.ok).toBe(true);
    expect(result.indexed).toBeGreaterThan(0);
    // The exact query shape the shakedown ran: a phrase from INSIDE the file.
    const hits = ftsMatches(fixture.db, "cobalt harbour 9827");
    expect(hits).toEqual([
      expect.objectContaining({ type: "workspace_file", workspace_path: "fold/needle.txt" }),
    ]);
    const session = fixture.db.prepare(
      "SELECT body FROM search_documents WHERE doc_id = 'session:keep'",
    ).get();
    expect(session?.body).toBe("session body text");
    expect(readMetaCursorValue(fixture.db, WORKSPACE_CONTENT_VERSION_CURSOR)).toBe(String(WORKSPACE_CONTENT_VERSION));
  });

  it("does not churn against the plugin's path-only replace payloads", async () => {
    const fixture = createWorkspaceFixture();
    const file = path.join(fixture.workspaceRoot, "notes.md");
    fs.writeFileSync(file, "original crimson-jetty-4411 content");

    await fixture.server.runWorkspacesReindex();

    // Steady state: the plugin re-ships the same path-only doc (same mtime). The pinned
    // base hash must classify it as unchanged -- zero upserts, no content re-read.
    const unchanged = await postReplace(fixture.server, [pathOnlyDoc(fixture.workspaceRoot, "notes.md")]);
    expect(unchanged.ok).toBe(true);
    expect(unchanged.indexed).toBe(0);
    expect(unchanged.deleted).toBe(0);

    // A real edit bumps mtime; the replace payload classifies stale and the upsert
    // re-reads fresh content.
    fs.writeFileSync(file, "rewritten emerald-quay-7733 content");
    fs.utimesSync(file, new Date(), new Date(Date.now() + 5_000));
    const changed = await postReplace(fixture.server, [pathOnlyDoc(fixture.workspaceRoot, "notes.md")]);
    expect(changed.indexed).toBe(1);

    expect(ftsMatches(fixture.db, "emerald quay 7733")).toHaveLength(1);
    expect(ftsMatches(fixture.db, "crimson jetty 4411")).toHaveLength(0);
  });
});
