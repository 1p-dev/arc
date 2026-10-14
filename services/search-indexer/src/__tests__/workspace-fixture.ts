import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import type { SearchIndexerConfig } from "../config.js";
import { ensureSchema, openDatabase, type Database } from "../db.js";
import { createServer } from "../server.js";
import type { SearchDocument } from "../types.js";

/**
 * Shared fixture for tests that drive the indexer's workspace paths: a real plugin DB
 * holding one workspace row, a real workspace tree on disk, and a real server over a
 * temp search DB -- the exact sweep, replace and delta paths a tenant runs.
 *
 * Every fixture is registered for teardown; call {@link closeWorkspaceFixtures} from an
 * `afterEach`.
 */

const tempDirs = new Set<string>();
const openServers = new Set<ReturnType<typeof createServer>>();

export const FIXTURE_WORKSPACE_ID = "ws-test";
export const FIXTURE_SCOPE_KEY = `workspace_files:${FIXTURE_WORKSPACE_ID}`;

export type WorkspaceFixture = {
  root: string;
  db: Database;
  config: SearchIndexerConfig;
  server: ReturnType<typeof createServer>;
  workspaceRoot: string;
};

export function createWorkspaceFixture(): WorkspaceFixture {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "search-indexer-ws-"));
  tempDirs.add(root);
  const stateDir = path.join(root, "state");
  fs.mkdirSync(stateDir, { recursive: true });
  // The skills tree belongs to the CONFIG HOME, and a tenant's state dir holds
  // no `skills/` at all. Building it the other way is what let #751 live in
  // this service unnoticed: the fixture reproduced the bug and then agreed
  // with it.
  const configHome = path.join(root, "config-home");
  fs.mkdirSync(path.join(configHome, "skills"), { recursive: true });
  const configPath = path.join(root, "1p.json");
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
  ).run(FIXTURE_WORKSPACE_ID, "testing", "Testing Workspace", "Default Workspace for Testing", workspaceRoot);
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
    playerOneConfigPath: configPath,
    playerOneStateDir: stateDir,
    playerOneConfigHome: configHome,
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

export async function closeWorkspaceFixtures(): Promise<void> {
  for (const server of openServers) {
    await new Promise((resolve) => server.close(resolve));
  }
  openServers.clear();
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
  tempDirs.clear();
}

export function ftsMatches(db: Database, query: string): Array<Record<string, unknown>> {
  return db.prepare(
    `SELECT d.doc_id, d.type, d.workspace_path
       FROM search_fts f
       JOIN search_documents d ON d.rowid = f.rowid
      WHERE search_fts MATCH ?`,
  ).all(query);
}

/** Mirror of the plugin's path-only workspace_file payload for one file on disk. */
export function pathOnlyDoc(workspaceRoot: string, relativePath: string, workspaceId = FIXTURE_WORKSPACE_ID): SearchDocument {
  const stat = fs.statSync(path.join(workspaceRoot, relativePath));
  return {
    id: `workspace_file:${workspaceId}:${relativePath}`,
    type: "workspace_file",
    source_id: `${workspaceId}:${relativePath}`,
    title: path.basename(relativePath),
    body: [relativePath, "Testing Workspace", "testing", "Default Workspace for Testing"].filter(Boolean).join("\n"),
    scope_key: `workspace_files:${workspaceId}`,
    updated_at: stat.mtime.toISOString(),
    workspace_id: workspaceId,
    workspace_path: relativePath,
    tags: ["workspace_file", path.extname(relativePath).replace(/^\./, "").toLowerCase() || "noext"],
  };
}

async function ensureListening(server: ReturnType<typeof createServer>): Promise<number> {
  if (!server.listening) {
    await new Promise<void>((resolve) => server.listen(0, resolve));
  }
  return (server.address() as AddressInfo).port;
}

export async function postIngest<T>(
  server: ReturnType<typeof createServer>,
  pathname: "/ingest/replace" | "/ingest/patch",
  body: unknown,
): Promise<{ status: number; json: T }> {
  const port = await ensureListening(server);
  const response = await fetch(`http://127.0.0.1:${port}${pathname}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: response.status, json: await response.json() as T };
}

export async function postReplace(
  server: ReturnType<typeof createServer>,
  documents: SearchDocument[],
  scopeKey = FIXTURE_SCOPE_KEY,
): Promise<{ ok: boolean; indexed: number; deleted: number }> {
  const { json } = await postIngest<{ ok: boolean; indexed: number; deleted: number }>(
    server,
    "/ingest/replace",
    { scopeKey, documents },
  );
  return json;
}
