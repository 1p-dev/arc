/**
 * Regression cover for issue #258: project filtering used to run AFTER ranking and
 * limiting, so an authorised hit ranked below the fetch cutoff was lost for good.
 *
 * The reproduction these tests encode was measured on the developer's own runtime:
 * a 114-session project whose chats are named after "email" returned ZERO results
 * for that word, because none of its documents reached the globally ranked page.
 */
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { SearchIndexerConfig } from "../config.js";
import { ensureSchema, openDatabase, type Database } from "../db.js";
import { buildMembershipFilter, buildWorkspaceScopeFilter, createServer } from "../server.js";

const tempDirs = new Set<string>();

afterEach(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
  tempDirs.clear();
});

describe("buildMembershipFilter", () => {
  it("mirrors the gateway's per-type membership rules", () => {
    const { sql, params } = buildMembershipFilter({
      sessions: ["s1"],
      jobs: ["j1"],
      workspaces: ["w1"],
      agents: ["a1"],
    });

    expect(sql).toContain("d.type IN ('session','session_message','compaction_report')");
    expect(sql).toContain("d.type IN ('job','task')");
    expect(sql).toContain("d.type = 'workspace_file'");
    // Agent rows identify themselves by either column, so both are checked.
    expect(sql).toContain("d.agent_id IN");
    expect(sql).toContain("d.source_id IN");
    // Skills are catalogue rows, visible from inside every project.
    expect(sql).toContain("d.type = 'skill'");
    expect(params).toEqual(['["s1"]', '["j1"]', '["w1"]', '["a1"]', '["a1"]']);
  });

  it("matches only skills when a project owns nothing", () => {
    const { sql, params } = buildMembershipFilter({});
    expect(sql).toBe("d.type = 'skill'");
    expect(params).toEqual([]);
  });

  it("stays absent when no membership is supplied", () => {
    expect(buildMembershipFilter(undefined)).toEqual({ sql: "", params: [] });
  });
});

describe("buildWorkspaceScopeFilter", () => {
  it("stays absent when workspaceIds is undefined", () => {
    expect(buildWorkspaceScopeFilter(undefined)).toEqual({ sql: "", params: [] });
  });

  it("excludes all workspace_file rows when workspaceIds is empty", () => {
    expect(buildWorkspaceScopeFilter([])).toEqual({ sql: "d.type != 'workspace_file'", params: [] });
  });

  it("restricts workspace_file rows to authorised workspaceIds while keeping other types", () => {
    const { sql, params } = buildWorkspaceScopeFilter(["ws-own", "ws-global"]);
    expect(sql).toBe("d.type != 'workspace_file' OR d.workspace_id IN (SELECT value FROM json_each(?))");
    expect(params).toEqual(['["ws-own","ws-global"]']);
  });
});

describe("project-scoped search ranks inside the authorised set (#258)", () => {
  it("returns authorised hits that rank below the global fetch cutoff", async () => {
    const fixture = createFixture();
    // 140 chats in other projects, each a dense match: they own the whole top page.
    for (let i = 0; i < 140; i++) {
      insertMessage(fixture.db, {
        docId: `out-${i}`,
        sessionKey: `out-${i}`,
        title: "quarterly budget",
        body: "quarterly budget quarterly budget quarterly budget",
      });
    }
    // 25 chats in the project. They match, but rank far below the others.
    const filler = "unrelated narrative text ".repeat(60);
    for (let i = 0; i < 25; i++) {
      insertMessage(fixture.db, {
        docId: `proj-${i}`,
        sessionKey: `proj-${i}`,
        title: "Planning notes",
        body: `${filler} quarterly budget ${filler}`,
      });
    }
    const projectSessions = Array.from({ length: 25 }, (_, i) => `proj-${i}`);

    try {
      const base = await fixture.listen();

      // The old shape: fetch a globally ranked page, filter afterwards. Even at three
      // times the requested limit, not one authorised document survives.
      const global = await search(base, { q: "quarterly budget", limit: 60 });
      expect(global.hits).toHaveLength(60);
      expect(global.hits.filter((h) => projectSessions.includes(String(h.session_key)))).toHaveLength(0);

      // With membership pushed into the query, the same corpus fills the page.
      const scoped = await search(base, {
        q: "quarterly budget",
        limit: 20,
        membership: { sessions: projectSessions },
      });
      expect(scoped.hits).toHaveLength(20);
      expect(scoped.hits.every((h) => projectSessions.includes(String(h.session_key)))).toBe(true);
    } finally {
      await fixture.close();
    }
  });

  it("keeps the caller's own filter, and never widens beyond the membership", async () => {
    const fixture = createFixture();
    insertMessage(fixture.db, { docId: "in", sessionKey: "mine", title: "budget", body: "budget review" });
    insertMessage(fixture.db, { docId: "out", sessionKey: "theirs", title: "budget", body: "budget review" });
    insertMessage(fixture.db, {
      docId: "skill",
      sessionKey: null,
      type: "skill",
      title: "budget skill",
      body: "budget helper",
    });

    try {
      const base = await fixture.listen();

      const scoped = await search(base, {
        q: "budget",
        membership: { sessions: ["mine"] },
      });
      const ids = scoped.hits.map((h) => h.id).sort();
      // The other project's chat is gone; the global skill row stays visible.
      expect(ids).toEqual(["session_message:in", "skill:skill"]);

      // A type filter from the caller still narrows on top of membership.
      const typed = await search(base, {
        q: "budget",
        type: "session_message",
        membership: { sessions: ["mine"] },
      });
      expect(typed.hits.map((h) => h.id)).toEqual(["session_message:in"]);

      // An empty membership authorises nothing but the catalogue.
      const empty = await search(base, { q: "budget", membership: { sessions: [] } });
      expect(empty.hits.map((h) => h.id)).toEqual(["skill:skill"]);
    } finally {
      await fixture.close();
    }
  });

  it("matches every membership dimension on its own column", async () => {
    const fixture = createFixture();
    // One authorised and one unauthorised document per dimension, so a branch that
    // reads the wrong column or the wrong type name fails here rather than passing
    // a SQL-substring assertion.
    const rows: Array<[string, string, Record<string, string>]> = [
      ["job-in", "job", { jobId: "job-1" }],
      ["job-out", "job", { jobId: "job-9" }],
      ["task-in", "task", { jobId: "job-1" }],
      ["task-out", "task", { jobId: "job-9" }],
      ["ws-in", "workspace_file", { workspaceId: "ws-1" }],
      ["ws-out", "workspace_file", { workspaceId: "ws-9" }],
      ["agent-in", "agent", { agentId: "agent-1" }],
      ["agent-out", "agent", { agentId: "agent-9" }],
      ["chat-in", "session_message", { sessionKey: "sess-1" }],
      ["chat-out", "session_message", { sessionKey: "sess-9" }],
    ];
    for (const [docId, type, cols] of rows) {
      insertDoc(fixture.db, { docId, type, title: "budget", body: "budget review", ...cols });
    }
    // An agent row identified only by source_id: the runtime filter reads
    // `agent_id || source_id`, so the query has to check both columns.
    insertDoc(fixture.db, {
      docId: "agent-by-source", type: "agent", sourceId: "agent-2",
      title: "budget", body: "budget review",
    });
    insertDoc(fixture.db, { docId: "skill", type: "skill", title: "budget", body: "budget helper" });

    try {
      const base = await fixture.listen();
      const scoped = await search(base, {
        q: "budget",
        limit: 50,
        membership: {
          sessions: ["sess-1"],
          jobs: ["job-1"],
          workspaces: ["ws-1"],
          agents: ["agent-1", "agent-2"],
        },
      });

      expect(scoped.hits.map((h) => h.id).sort()).toEqual([
        "agent:agent-by-source",
        "agent:agent-in",
        "job:job-in",
        "session_message:chat-in",
        "skill:skill",
        "task:task-in",
        "workspace_file:ws-in",
      ]);
    } finally {
      await fixture.close();
    }
  });

  it("executes a membership far larger than a query string could carry", async () => {
    const fixture = createFixture();
    // The size that motivated POST in the first place. One bound JSON array per
    // dimension keeps this off SQLite's parameter limit, but only running it proves
    // the query is accepted rather than rejected or silently truncated.
    const sessions = Array.from({ length: 600 }, (_, i) => `agent:main:aa:session-${i}`);
    for (let i = 0; i < 60; i++) {
      insertDoc(fixture.db, {
        docId: `noise-${i}`, type: "session_message", sessionKey: `outside-${i}`,
        title: "budget", body: "budget budget budget",
      });
    }
    // The only authorised match, and the last id in the set: a filter that dropped
    // or truncated the tail of the array would miss it.
    insertDoc(fixture.db, {
      docId: "needle", type: "session_message", sessionKey: sessions[599] as string,
      title: "Planning", body: `${"filler ".repeat(80)} budget`,
    });

    try {
      const base = await fixture.listen();
      const scoped = await search(base, { q: "budget", limit: 20, membership: { sessions } });
      expect(scoped.hits.map((h) => h.id)).toEqual(["session_message:needle"]);
    } finally {
      await fixture.close();
    }
  });

  it("scopes workspace_file rows via workspaceIds when there is no project membership", async () => {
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
});

/**
 * Insert a document of any type, setting whichever membership column that type is
 * matched on. The session-only helper below cannot reach the job, workspace or
 * agent branches, and those branches are exactly where a wrong column or type name
 * would survive a unit test that only asserts the SQL string.
 */
function insertDoc(db: Database, params: {
  docId: string;
  type: string;
  sourceId?: string;
  title: string;
  body: string;
  sessionKey?: string | null;
  jobId?: string | null;
  workspaceId?: string | null;
  agentId?: string | null;
}): void {
  db.prepare(`
    INSERT INTO search_documents
      (doc_id, type, source_id, title, body, scope_key, content_hash,
       session_key, job_id, workspace_id, agent_id, tags, updated_at_ts, indexed_at, status)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, '2026-08-16', 'indexed')
  `).run(
    `${params.type}:${params.docId}`,
    params.type,
    params.sourceId ?? params.docId,
    params.title,
    params.body,
    `scope:${params.docId}`,
    `hash:${params.docId}`,
    params.sessionKey ?? null,
    params.jobId ?? null,
    params.workspaceId ?? null,
    params.agentId ?? null,
    JSON.stringify([params.type]),
  );
}

type Hit = Record<string, unknown>;

async function search(
  base: string,
  body: {
    q: string;
    type?: string;
    limit?: number;
    membership?: Record<string, string[]>;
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

function insertMessage(db: Database, params: {
  docId: string;
  sessionKey: string | null;
  title: string;
  body: string;
  type?: string;
}): void {
  const type = params.type ?? "session_message";
  db.prepare(`
    INSERT INTO search_documents
      (doc_id, type, source_id, title, body, scope_key, content_hash, session_key,
       session_title, lineage, seq, message_role, tags, updated_at_ts, indexed_at, status)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'main', 1, 'user', ?, 1, '2026-08-16', 'indexed')
  `).run(
    `${type}:${params.docId}`,
    type,
    params.docId,
    params.title,
    params.body,
    `scope:${params.docId}`,
    `hash:${params.docId}`,
    params.sessionKey,
    params.sessionKey ? `Chat ${params.docId}` : null,
    JSON.stringify([type]),
  );
}

function createFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "search-indexer-membership-"));
  tempDirs.add(root);
  const stateDir = path.join(root, "state");
  fs.mkdirSync(stateDir, { recursive: true });
  // Skills live under the CONFIG HOME, not the state dir (#751).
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
