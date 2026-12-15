import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { SearchIndexerConfig } from "../config.js";
import { ensureSchema, openDatabase, type Database } from "../db.js";
import { createServer } from "../server.js";

const tempDirs = new Set<string>();

afterEach(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
  tempDirs.clear();
});

describe("workspaceIds scoping on /search without project membership", () => {
  it("scopes workspace_file rows via workspaceIds while keeping non-workspace rows", async () => {
    const fixture = createFixture();
    insertDoc(fixture.db, { docId: "own", type: "workspace_file", workspaceId: "ws-own", title: "budget", body: "budget own" });
    insertDoc(fixture.db, { docId: "global", type: "workspace_file", workspaceId: "ws-global", title: "budget", body: "budget global" });
    insertDoc(fixture.db, { docId: "private", type: "workspace_file", workspaceId: "ws-private-proj", title: "budget", body: "budget private" });
    insertDoc(fixture.db, { docId: "other-agent", type: "workspace_file", workspaceId: "ws-other-agent", title: "budget", body: "budget other" });
    insertDoc(fixture.db, { docId: "job", type: "job", jobId: "job-1", title: "budget", body: "budget job" });

    try {
      const base = await fixture.listen();
      const scoped = await search(base, {
        q: "budget",
        limit: 20,
        workspaceIds: ["ws-own", "ws-global"],
      });
      expect(scoped.hits.map((h) => h.id).sort()).toEqual([
        "job:job",
        "workspace_file:global",
        "workspace_file:own",
      ]);

      // Empty workspaceIds hides every workspace_file row while keeping non-workspace rows.
      const none = await search(base, {
        q: "budget",
        limit: 20,
        workspaceIds: [],
      });
      expect(none.hits.map((h) => h.id)).toEqual(["job:job"]);
    } finally {
      await fixture.close();
    }
  });

  it("pushes workspaceIds into SQL so unauthorised workspace_file noise cannot crowd out authorised hits", async () => {
    const fixture = createFixture();
    for (let i = 0; i < 80; i++) {
      insertDoc(fixture.db, {
        docId: `priv-${i}`,
        type: "workspace_file",
        workspaceId: "ws-private-proj",
        title: "roadmap",
        body: "roadmap roadmap roadmap roadmap",
      });
    }
    const filler = "unrelated prose ".repeat(60);
    insertDoc(fixture.db, {
      docId: "own-needle",
      type: "workspace_file",
      workspaceId: "ws-own",
      title: "Notes",
      body: `${filler} roadmap ${filler}`,
    });

    try {
      const base = await fixture.listen();
      const scoped = await search(base, {
        q: "roadmap",
        limit: 10,
        workspaceIds: ["ws-own"],
      });
      expect(scoped.hits.map((h) => h.id)).toEqual(["workspace_file:own-needle"]);
    } finally {
      await fixture.close();
    }
  });

  it("applies workspaceIds alongside caller filters and on empty-query scans", async () => {
    const fixture = createFixture();
    insertDoc(fixture.db, { docId: "own-new", type: "workspace_file", workspaceId: "ws-own", title: "budget", body: "budget own", updatedAtTs: 200 });
    insertDoc(fixture.db, { docId: "own-old", type: "workspace_file", workspaceId: "ws-own", title: "budget", body: "budget own old", updatedAtTs: 50 });
    insertDoc(fixture.db, { docId: "priv-new", type: "workspace_file", workspaceId: "ws-private-proj", title: "budget", body: "budget priv", updatedAtTs: 200 });

    try {
      const base = await fixture.listen();
      const filtered = await search(base, {
        q: "budget",
        filter: "updated_at_ts >= 100",
        limit: 20,
        workspaceIds: ["ws-own"],
      });
      expect(filtered.hits.map((h) => h.id)).toEqual(["workspace_file:own-new"]);

      const browse = await search(base, {
        q: "",
        limit: 20,
        workspaceIds: ["ws-own"],
      });
      expect(browse.hits.map((h) => h.id).sort()).toEqual([
        "workspace_file:own-new",
        "workspace_file:own-old",
      ]);
    } finally {
      await fixture.close();
    }
  });
});

function insertDoc(db: Database, params: {
  docId: string;
  type: string;
  title: string;
  body: string;
  jobId?: string | null;
  workspaceId?: string | null;
  updatedAtTs?: number;
}): void {
  db.prepare(`
    INSERT INTO search_documents
      (doc_id, type, source_id, title, body, scope_key, content_hash,
       session_key, job_id, workspace_id, agent_id, tags, updated_at_ts, indexed_at, status)
    VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, NULL, ?, ?, '2026-08-16', 'indexed')
  `).run(
    `${params.type}:${params.docId}`,
    params.type,
    params.docId,
    params.title,
    params.body,
    `scope:${params.docId}`,
    `hash:${params.docId}`,
    params.jobId ?? null,
    params.workspaceId ?? null,
    JSON.stringify([params.type]),
    params.updatedAtTs ?? 1,
  );
}

type Hit = Record<string, unknown>;

async function search(
  base: string,
  body: {
    q: string;
    filter?: string;
    limit?: number;
    workspaceIds?: string[];
  },
): Promise<{ hits: Hit[] }> {
  const res = await fetch(`${base}/search`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  expect(res.status).toBe(200);
  return await res.json() as { hits: Hit[] };
}

function createFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "search-indexer-ws-scope-"));
  tempDirs.add(root);
  const stateDir = path.join(root, "state");
  fs.mkdirSync(stateDir, { recursive: true });
  const configHome = path.join(root, "config-home");
  fs.mkdirSync(path.join(configHome, "skills"), { recursive: true });
  const configPath = path.join(root, "1p.json");
  fs.writeFileSync(configPath, "{}");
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
    pluginDbPath: path.join(root, "missing-plugin.db"),
    workspaceBasePath: path.join(root, "workspaces"),
    homeDir: path.join(root, "home"),
    logLevel: "error",
    reindexIntervalMs: 0,
    fullSweepRetryDelayMs: 0,
  };
  const server = createServer({ config, db, gatewayReader: {} as never });
  return {
    db,
    server,
    listen: async (): Promise<string> => {
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const address = server.address() as { port: number };
      return `http://127.0.0.1:${address.port}`;
    },
    close: async (): Promise<void> => {
      await new Promise<void>((resolve) => (server as http.Server).close(() => resolve()));
      db.close();
    },
  };
}
