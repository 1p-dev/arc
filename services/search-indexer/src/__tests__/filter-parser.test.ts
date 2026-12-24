import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { SearchIndexerConfig } from "../config.js";
import { ensureSchema, openDatabase, type Database } from "../db.js";
import {
  compileSearchQueryInputs,
  parseMeiliFilter,
  parseSortClauses,
  parseTypeParam,
  SearchInputError,
} from "../filter-parser.js";
import { createServer } from "../server.js";

const tempDirs = new Set<string>();

afterEach(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
  tempDirs.clear();
});

describe("filter-parser unit behaviour", () => {
  it("compiles all standard caller filter shapes into parameterised SQL", () => {
    // UI Search page: chat types + agent + epoch date range
    const chatSearch = compileSearchQueryInputs({
      filterParam:
        '(type = "session" OR type = "session_message" OR type = "compaction_report") AND (agent_id = "main") AND (updated_at_ts >= 1700000000 AND updated_at_ts <= 1700086399)',
      sort: ["updated_at_ts:desc"],
    });
    expect(chatSearch.typeValues).toEqual(["session", "session_message", "compaction_report"]);
    expect(chatSearch.userFilter.sql).toBe(
      "(d.agent_id = ?) AND (d.updated_at_ts >= ?) AND (d.updated_at_ts <= ?)",
    );
    expect(chatSearch.userFilter.params).toEqual(["main", 1700000000, 1700086399]);
    expect(chatSearch.orderBySql).toBe("d.updated_at_ts DESC");

    // Sidebar chat search with JSON-stringified agent_id containing escapes
    const sidebar = compileSearchQueryInputs({
      filterParam: `(type = "session" OR type = "session_message" OR type = "compaction_report") AND (agent_id = ${JSON.stringify('agent-"a"\\1')})`,
    });
    expect(sidebar.typeValues).toEqual(["session", "session_message", "compaction_report"]);
    expect(sidebar.userFilter).toEqual({ sql: "d.agent_id = ?", params: ['agent-"a"\\1'] });

    // context_search FTS5 provider: types + ISO date bounds
    const contextSearch = compileSearchQueryInputs({
      filterParam: '(type = "job" OR type = "task") AND updated_at >= "2026-04-01" AND updated_at <= "2026-04-30"',
    });
    expect(contextSearch.typeValues).toEqual(["job", "task"]);
    expect(contextSearch.userFilter).toEqual({
      sql: "(d.updated_at >= ?) AND (d.updated_at <= ?)",
      params: ["2026-04-01", "2026-04-30"],
    });

    // files_search: workspace_file + workspace_id
    const filesSearch = compileSearchQueryInputs({
      filterParam: 'type = "workspace_file" AND workspace_id = "ws-123"',
    });
    expect(filesSearch.typeValues).toEqual(["workspace_file"]);
    expect(filesSearch.userFilter).toEqual({ sql: "d.workspace_id = ?", params: ["ws-123"] });

    // search_query single-field scope_key or session_key filter
    const sessionFilter = compileSearchQueryInputs({
      filterParam: 'session_key = "agent:main:aa:1"',
    });
    expect(sessionFilter.typeValues).toEqual([]);
    expect(sessionFilter.userFilter).toEqual({ sql: "d.session_key = ?", params: ["agent:main:aa:1"] });
  });

  it("preserves operator precedence, single-quoted strings, and negative/decimal numbers", () => {
    const parsed = parseMeiliFilter("agent_id = 'a' OR agent_id = 'b' AND seq >= -1.5");
    expect(parsed).toEqual({
      sql: "((d.agent_id = ? OR (d.agent_id = ? AND d.seq >= ?)))",
      params: ["a", "b", -1.5],
    });
  });

  it("keeps mixed OR type filters and secondary type filters in the SQL WHERE clause", () => {
    const mixedOr = compileSearchQueryInputs({
      filterParam: '(type = "session" OR agent_id = "main")',
    });
    expect(mixedOr.typeValues).toEqual([]);
    expect(mixedOr.userFilter).toEqual({
      sql: "(d.type = ? OR d.agent_id = ?)",
      params: ["session", "main"],
    });

    const bothTypeAndFilter = compileSearchQueryInputs({
      type: "job",
      filterParam: 'type = "session"',
    });
    expect(bothTypeAndFilter.typeValues).toEqual(["job"]);
    expect(bothTypeAndFilter.userFilter).toEqual({
      sql: "d.type = ?",
      params: ["session"],
    });
  });

  it("rejects unknown fields, malformed syntax, unbalanced parentheses, and over-limit inputs", () => {
    const invalidFilters = [
      'unknown_column = "x"',
      'status = "indexed"',
      'content_hash = "abc"',
      'agent_id = unquoted',
      '1 = 1',
      'agent_id = "a") OR (agent_id = "b"',
      '(agent_id = "a"',
      'agent_id = "a")',
      'agent_id = "a" OR 1',
      'agent_id = "a" AND',
      'OR agent_id = "a"',
      'agent_id = "a"; extra',
      'agent_id = "a" @ trailing',
      'agent_id LIKE "a%"',
      'agent_id IN ("a")',
      'agent_id IS NULL',
      'agent_id = "unterminated',
      '()',
      "(".repeat(40) + 'agent_id = "a"' + ")".repeat(40),
      Array.from({ length: 65 }, (_, i) => `seq = ${i}`).join(" OR "),
      `agent_id = "${"a".repeat(4_100)}"`,
    ];

    for (const bad of invalidFilters) {
      expect(() => compileSearchQueryInputs({ filterParam: bad }), `expected rejection for: ${bad}`).toThrow(
        SearchInputError,
      );
    }
  });

  it("validates sort clauses and type parameters strictly", () => {
    expect(parseSortClauses(["updated_at_ts:desc", "created_at_ts:asc", "seq"])).toBe(
      "d.updated_at_ts DESC, d.created_at_ts ASC, d.seq DESC",
    );
    expect(parseSortClauses([])).toBe("");
    expect(parseTypeParam("session_message")).toBe("session_message");
    expect(parseTypeParam("  ")).toBeUndefined();

    for (const badSort of [
      ["unknown_col:desc"],
      ["updated_at_ts:sideways"],
      ["updated_at_ts extra:asc"],
      ["updated_at_ts:asc:extra"],
      [":asc"],
      Array.from({ length: 9 }, () => "updated_at_ts:desc"),
    ]) {
      expect(() => parseSortClauses(badSort), `expected sort rejection for: ${badSort.join(",")}`).toThrow(
        SearchInputError,
      );
    }

    for (const badType of ["job OR task", 'job"', "tags:job", "a-b", "x".repeat(65)]) {
      expect(() => parseTypeParam(badType), `expected type rejection for: ${badType}`).toThrow(SearchInputError);
    }
  });
});

describe("/search HTTP parameter validation", () => {
  it("returns 400 for malformed filter, sort, or type on both GET and POST", async () => {
    const fixture = createFixture();
    insertDoc(fixture.db, {
      docId: "a",
      type: "session_message",
      sessionKey: "sess-a",
      title: "budget",
      body: "budget alpha record",
      updatedAtTs: 200,
    });
    insertDoc(fixture.db, {
      docId: "b",
      type: "session_message",
      sessionKey: "sess-b",
      title: "budget",
      body: "budget beta record",
      updatedAtTs: 100,
    });

    try {
      const base = await fixture.listen();

      const badFilterPost = await fetch(`${base}/search`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          q: "budget",
          filter: '(session_key = "sess-a"',
          membership: { sessions: ["sess-a"] },
        }),
      });
      expect(badFilterPost.status).toBe(400);
      expect(await badFilterPost.json()).toMatchObject({ ok: false, error: "invalid_search_params" });

      const badSortGet = await fetch(`${base}/search?q=budget&sort=nonexistent:desc`);
      expect(badSortGet.status).toBe(400);
      expect(await badSortGet.json()).toMatchObject({ ok: false, error: "invalid_search_params" });

      const badTypeGet = await fetch(`${base}/search?q=budget&type=${encodeURIComponent("job OR skill")}`);
      expect(badTypeGet.status).toBe(400);
      expect(await badTypeGet.json()).toMatchObject({ ok: false, error: "invalid_search_params" });

      // Valid filter + sort + membership still returns only matching authorised rows.
      const validPost = await fetch(`${base}/search`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          q: "budget",
          filter: 'type = "session_message" AND updated_at_ts >= 150',
          sort: ["updated_at_ts:desc"],
          membership: { sessions: ["sess-a"] },
        }),
      });
      expect(validPost.status).toBe(200);
      const body = (await validPost.json()) as { hits: Array<{ id: string }> };
      expect(body.hits.map((h) => h.id)).toEqual(["session_message:a"]);

      // Non-array membership fields are normalised rather than accepted as scalars.
      const malformedMembership = await fetch(`${base}/search`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          q: "budget",
          membership: { sessions: "sess-a" },
        }),
      });
      expect(malformedMembership.status).toBe(200);
      const normalizedBody = (await malformedMembership.json()) as { hits: Array<{ id: string }> };
      expect(normalizedBody.hits).toEqual([]);

      // Uppercase FTS5 keyword tokens are quoted in tags MATCH clauses and return 200 with no hits.
      for (const keyword of ["NOT", "AND", "OR", "NEAR"]) {
        const byType = await fetch(`${base}/search?q=budget&type=${keyword}`);
        expect(byType.status).toBe(200);
        expect(((await byType.json()) as { hits: unknown[] }).hits).toEqual([]);

        const byFilter = await fetch(`${base}/search`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ q: "budget", filter: `type = "${keyword}"` }),
        });
        expect(byFilter.status).toBe(200);
        expect(((await byFilter.json()) as { hits: unknown[] }).hits).toEqual([]);
      }
    } finally {
      await fixture.close();
    }
  });
});

function insertDoc(
  db: Database,
  params: {
    docId: string;
    type: string;
    sessionKey?: string | null;
    title: string;
    body: string;
    updatedAtTs?: number;
  },
): void {
  db.prepare(`
    INSERT INTO search_documents
      (doc_id, type, source_id, title, body, scope_key, content_hash,
       session_key, tags, updated_at_ts, indexed_at, status)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '2026-08-16', 'indexed')
  `).run(
    `${params.type}:${params.docId}`,
    params.type,
    params.docId,
    params.title,
    params.body,
    `scope:${params.docId}`,
    `hash:${params.docId}`,
    params.sessionKey ?? null,
    JSON.stringify([params.type]),
    params.updatedAtTs ?? 1,
  );
}

function createFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "search-indexer-filter-parser-"));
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
    homeDir: root,
    reindexIntervalMs: 0,
    fullSweepRetryDelayMs: 0,
    logLevel: "error",
  };
  const server = createServer({ config, db });

  return {
    db,
    async listen(): Promise<string> {
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("server failed to bind");
      return `http://127.0.0.1:${address.port}`;
    },
    async close(): Promise<void> {
      if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
      db.close();
    },
  };
}
