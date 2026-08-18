import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AddressInfo } from "node:net";
import type { SearchIndexerConfig } from "../config.js";
import { ensureSchema, openDatabase, type Database } from "../db.js";
import { createServer } from "../server.js";
import { readMetaCursorValue } from "../tracking.js";
import type { SearchDocument } from "../types.js";
import {
  WORKSPACE_CONTENT_VERSION,
  WORKSPACE_CONTENT_VERSION_CURSOR,
} from "../sources/workspace-content.js";

const tempDirs = new Set<string>();
const openServers = new Set<ReturnType<typeof createServer>>();

afterEach(async () => {
  for (const server of openServers) {
    await new Promise((resolve) => server.close(resolve));
  }
  openServers.clear();
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
  tempDirs.clear();
});

/**
 * Fixture with a real plugin DB (workspaces table) and a real workspace tree on disk,
 * exercising the exact sweep and replace paths a tenant runs.
 */
function createWorkspaceFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "search-indexer-ws-"));
  tempDirs.add(root);
  const stateDir = path.join(root, "state");
  fs.mkdirSync(path.join(stateDir, "skills"), { recursive: true });
  const configPath = path.join(root, "openclaw.json");
  fs.writeFileSync(configPath, "{}");

  const workspaceRoot = path.join(root, "workspaces", "testing");
  fs.mkdirSync(workspaceRoot, { recursive: true });

  const pluginDbPath = path.join(root, "orchestration.db");
  const pluginDb = openDatabase(pluginDbPath);
  pluginDb.exec(`
    CREATE TABLE workspaces (
      id TEXT PRIMARY KEY,
      slug TEXT,
      name TEXT,
      description TEXT,
      localPath TEXT
    )
  `);
  pluginDb.prepare(
    "INSERT INTO workspaces (id, slug, name, description, localPath) VALUES (?, ?, ?, ?, ?)",
  ).run("ws-test", "testing", "Testing Workspace", "Default Workspace for Testing", workspaceRoot);
  pluginDb.close();

  const db = openDatabase(path.join(root, "search.db"));
  ensureSchema(db);

  const config: SearchIndexerConfig = {
    port: 0,
    apiKey: "",
    dbPath: path.join(root, "search.db"),
    gatewayUrl: "http://gateway:18789",
    gatewayApiKeyFile: path.join(root, "history-read.token"),
    gatewayRequestTimeoutMs: 1_000,
    sessionPaceMs: 0,
    openclawConfigPath: configPath,
    openclawStateDir: stateDir,
    pluginDbPath,
    workspaceBasePath: path.join(root, "workspaces"),
    homeDir: path.join(root, "home"),
    logLevel: "error",
    reindexIntervalMs: 0,
    fullSweepRetryDelayMs: 0,
  };
  const server = createServer({ config, db });
  openServers.add(server);
  return { root, db, config, server, workspaceRoot };
}

function ftsMatches(db: Database, query: string): Array<Record<string, unknown>> {
  return db.prepare(
    `SELECT d.doc_id, d.type, d.workspace_path
       FROM search_fts f
       JOIN search_documents d ON d.rowid = f.rowid
      WHERE search_fts MATCH ?`,
  ).all(query);
}

/** Mirror of the plugin's path-only workspace_file payload for one file on disk. */
function pathOnlyDoc(workspaceRoot: string, relativePath: string): SearchDocument {
  const stat = fs.statSync(path.join(workspaceRoot, relativePath));
  return {
    id: `workspace_file:ws-test:${relativePath}`,
    type: "workspace_file",
    source_id: `ws-test:${relativePath}`,
    title: path.basename(relativePath),
    body: [relativePath, "Testing Workspace", "testing", "Default Workspace for Testing"].filter(Boolean).join("\n"),
    scope_key: "workspace_files:ws-test",
    updated_at: stat.mtime.toISOString(),
    workspace_id: "ws-test",
    workspace_path: relativePath,
    tags: ["workspace_file", path.extname(relativePath).replace(/^\./, "").toLowerCase() || "noext"],
  };
}

async function postReplace(
  server: ReturnType<typeof createServer>,
  documents: SearchDocument[],
): Promise<{ ok: boolean; indexed: number; deleted: number }> {
  if (!server.listening) {
    await new Promise<void>((resolve) => server.listen(0, resolve));
  }
  const { port } = server.address() as AddressInfo;
  const response = await fetch(`http://127.0.0.1:${port}/ingest/replace`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ scopeKey: "workspace_files:ws-test", documents }),
  });
  return await response.json() as { ok: boolean; indexed: number; deleted: number };
}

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
