import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../../player-one-db/orchestration-store.js";
import { askOperator, buildListOperatorRequestsQuery, listOperatorRequests, notifyOperator } from "./registry.js";

const require = createRequire(import.meta.url);
const { DatabaseSync: Sqlite } = require("node:sqlite") as typeof import("node:sqlite");

function explainDetails(db: DatabaseSync, sql: string, params: readonly unknown[]): string[] {
  const rows = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...(params as string[])) as Array<{
    detail: string;
  }>;
  return rows.map((row) => row.detail);
}

describe("operator_request_tags index and zero-full-scan queries (N-12)", () => {
  let dir = "";
  let dbFile = "";

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "p1-operator-tag-index-"));
    dbFile = join(dir, "orchestration.db");
    closeOrchestrationDb();
    setOrchestrationDbPathForTests(dbFile);
  });

  afterEach(() => {
    closeOrchestrationDb();
    setOrchestrationDbPathForTests(null);
    rmSync(dir, { recursive: true, force: true });
  });

  it("creates operator_request_tags with (tag, requestId) PK and requestId index, and backfills existing JSON tags idempotently", () => {
    const legacy: DatabaseSync = new Sqlite(dbFile);
    legacy.exec(`
      CREATE TABLE operator_requests (
        id TEXT PRIMARY KEY, token TEXT NOT NULL UNIQUE, question TEXT NOT NULL, context TEXT, source TEXT NOT NULL,
        urgency TEXT NOT NULL DEFAULT 'normal', channels TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT 'pending', answer TEXT, answeredAt TEXT, answeredVia TEXT, answeredFrom TEXT,
        createdAt TEXT NOT NULL, deadline TEXT, timedOutAt TEXT, cancelledAt TEXT, cancelReason TEXT,
        expectsReply INTEGER, options TEXT, remindAt TEXT, escalatedAt TEXT, recommendation TEXT, explainRequestedAt TEXT,
        pretend INTEGER, tags TEXT
      );
      INSERT INTO operator_requests (id, token, question, source, channels, createdAt, expectsReply, tags)
        VALUES ('r-flow', 'k-1', 'Approve invoice?', '{"kind":"flow","runId":"r1","dispatchId":"d1","stepName":"s1"}', '["telegram","in-app"]', '2026-11-25T10:00:00.000Z', 1, '["source:flow","kind:question","recipient:operator","billing"]');
      INSERT INTO operator_requests (id, token, question, source, channels, createdAt, expectsReply, tags)
        VALUES ('r-null', 'k-2', 'Legacy untagged?', '{"kind":"agent","agentId":"main"}', '["in-app"]', '2026-11-25T10:01:00.000Z', 1, NULL);
      INSERT INTO operator_requests (id, token, question, source, channels, createdAt, expectsReply, tags)
        VALUES ('r-bad', 'k-3', 'Corrupt json', '{"kind":"agent","agentId":"main"}', '["in-app"]', '2026-11-25T10:02:00.000Z', 1, '{not-json');
    `);
    legacy.close();

    const db = getOrchestrationDb();

    // Table and index structure.
    const tableInfo = db.prepare("PRAGMA table_info(operator_request_tags)").all() as Array<{
      name: string;
      pk: number;
    }>;
    expect(tableInfo.map((c) => [c.name, c.pk])).toEqual([
      ["requestId", 2],
      ["tag", 1],
    ]);

    const indexes = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'operator_request_tags'")
      .all() as Array<{ name: string }>;
    expect(indexes.map((i) => i.name)).toContain("idx_operator_request_tags_requestId");

    // Backfill populated both pre-tagged rows and NULL-backfilled rows, ignoring corrupt JSON.
    const flowTags = db
      .prepare("SELECT tag FROM operator_request_tags WHERE requestId = 'r-flow' ORDER BY tag ASC")
      .all() as Array<{ tag: string }>;
    expect(flowTags.map((r) => r.tag)).toEqual(["billing", "kind:question", "recipient:operator", "source:flow"]);

    const nullTags = db
      .prepare("SELECT tag FROM operator_request_tags WHERE requestId = 'r-null' ORDER BY tag ASC")
      .all() as Array<{ tag: string }>;
    expect(nullTags.map((r) => r.tag)).toEqual([
      "channel:in-app",
      "kind:question",
      "recipient:operator",
      "source:agent",
    ]);

    const badTags = db.prepare("SELECT tag FROM operator_request_tags WHERE requestId = 'r-bad'").all();
    expect(badTags).toEqual([]);

    // Reopen is idempotent and preserves rows.
    closeOrchestrationDb();
    const reopened = getOrchestrationDb();
    const countAfterReopen = (
      reopened.prepare("SELECT COUNT(*) AS cnt FROM operator_request_tags").get() as { cnt: number }
    ).cnt;
    expect(countAfterReopen).toBe(8);
  });

  it("maintains operator_request_tags atomically on askOperator, notifyOperator, and row deletion", async () => {
    const db = getOrchestrationDb();

    const ask = await askOperator({
      question: "Ship release?",
      source: { kind: "flow", runId: "run-1", dispatchId: "disp-1", stepName: "approve" },
      tags: ["release"],
    });
    const askTags = (
      db
        .prepare("SELECT tag FROM operator_request_tags WHERE requestId = ? ORDER BY tag ASC")
        .all(ask.requestId) as Array<{ tag: string }>
    ).map((r) => r.tag);
    expect(askTags).toContain("source:flow");
    expect(askTags).toContain("kind:question");
    expect(askTags).toContain("recipient:operator");
    expect(askTags).toContain("release");

    const notice = await notifyOperator({
      message: "Deploy complete",
      source: { kind: "agent", agentId: "ops" },
      tags: ["deploy"],
    });
    const noticeTags = (
      db
        .prepare("SELECT tag FROM operator_request_tags WHERE requestId = ? ORDER BY tag ASC")
        .all(notice.requestId) as Array<{ tag: string }>
    ).map((r) => r.tag);
    expect(noticeTags).toContain("source:agent");
    expect(noticeTags).toContain("kind:notice");
    expect(noticeTags).toContain("deploy");

    // Deleting the request cleans up its tag index rows via trigger.
    db.prepare("DELETE FROM operator_requests WHERE id = ?").run(notice.requestId);
    const remaining = db.prepare("SELECT tag FROM operator_request_tags WHERE requestId = ?").all(notice.requestId);
    expect(remaining).toEqual([]);
  });

  it("proves zero full-table scans via EXPLAIN QUERY PLAN and sub-10ms reads at 5,000 inbox items / 10,000 sessions", () => {
    const db = getOrchestrationDb();

    // Seed 5,000 inbox items + 10,000 session rows to match mai's scale.
    db.exec("BEGIN IMMEDIATE");
    try {
      const insertReq = db.prepare(
        `INSERT INTO operator_requests
          (id, token, question, source, urgency, channels, status, createdAt, expectsReply, noticeUnread, tags)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const insertTag = db.prepare("INSERT OR IGNORE INTO operator_request_tags (requestId, tag) VALUES (?, ?)");
      const baseMs = Date.UTC(2026, 10, 1, 0, 0, 0);
      for (let i = 0; i < 5000; i++) {
        const id = `req-${String(i).padStart(5, "0")}`;
        const rowKey = `k-${String(i).padStart(5, "0")}`;
        const isFlow = i % 25 === 0; // 200 flow items
        const isNotice = i % 5 === 0; // 1,000 notices
        const isPending = i >= 4960 && !isNotice; // ~32 pending questions
        const noticeUnread = i >= 4950 && isNotice ? 1 : null;
        const status = isNotice ? "cancelled" : isPending ? "pending" : "answered";
        const source = isFlow
          ? JSON.stringify({ kind: "flow", runId: `r-${i}`, dispatchId: `d-${i}`, stepName: "ask" })
          : JSON.stringify({
              kind: "agent",
              agentId: "main",
              sessionKey: `agent:main:webchat:s-${i % 1000}`,
            });
        const tags = [
          isFlow ? "source:flow" : "source:agent",
          isNotice ? "kind:notice" : "kind:question",
          "recipient:operator",
          "channel:in-app",
          ...(i % 100 === 0 ? ["billing"] : []),
        ];
        const createdAt = new Date(baseMs + i * 1000).toISOString();
        insertReq.run(
          id,
          rowKey,
          `Item ${i}`,
          source,
          i % 50 === 0 ? "urgent" : "normal",
          '["in-app"]',
          status,
          createdAt,
          isNotice ? 0 : 1,
          noticeUnread,
          JSON.stringify(tags),
        );
        for (const tag of tags) {
          insertTag.run(id, tag);
        }
      }

      const insertSession = db.prepare(
        "INSERT INTO session_nudge_state (sessionKey, count, lastNudgeAt) VALUES (?, 0, ?)",
      );
      const nowIso = new Date(baseMs).toISOString();
      for (let s = 0; s < 10_000; s++) {
        insertSession.run(`agent:main:webchat:session-${String(s).padStart(5, "0")}`, nowIso);
      }
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }

    // 1. EXPLAIN QUERY PLAN assertions across all tag-filtered query shapes.
    const planCases = [
      { name: "single all tag", params: { tags: { all: ["source:flow"] }, limit: 50 } },
      {
        name: "multi all tags",
        params: { tags: { all: ["source:flow", "kind:question"] }, limit: 50 },
      },
      {
        name: "any tags",
        params: { tags: { any: ["source:flow", "billing"] }, limit: 50 },
      },
      {
        name: "all + exclude",
        params: { tags: { all: ["source:flow"], exclude: ["kind:notice"] }, limit: 50 },
      },
      {
        name: "pending + tag",
        params: { status: "pending" as const, tags: { all: ["source:flow"] }, limit: 50 },
      },
      {
        name: "unreadNotices + tag",
        params: { unreadNotices: true, tags: { all: ["kind:notice"] }, limit: 50 },
      },
    ];

    for (const testCase of planCases) {
      const built = buildListOperatorRequestsQuery(testCase.params);
      expect(built.sql).not.toContain("json_each");
      expect(built.sql).not.toMatch(/\bLIKE\b/i);

      const details = explainDetails(db, built.sql, built.params);
      const joined = details.join("\n");
      expect(joined, `Expected SEARCH operator_request_tags for ${testCase.name}:\n${joined}`).toMatch(
        /SEARCH (?:operator_request_tags|t)\b.*USING (?:COVERING )?INDEX/i,
      );
      expect(joined, `Unexpected full table SCAN operator_requests for ${testCase.name}:\n${joined}`).not.toMatch(
        /\bSCAN operator_requests\b(?! USING (?:COVERING )?INDEX)/i,
      );
    }

    // 2. Functional accuracy + sub-10ms scale timing proof.
    // Warm up query cache once, then measure median across 5 iterations per query.
    const flowItems = listOperatorRequests({ tags: { all: ["source:flow"] }, limit: 50 });
    expect(flowItems).toHaveLength(50);
    expect(flowItems.every((r) => r.tags?.includes("source:flow"))).toBe(true);

    const billingItems = listOperatorRequests({ tags: { all: ["billing"] }, limit: 100 });
    expect(billingItems).toHaveLength(50);

    const pendingFlow = listOperatorRequests({
      status: "pending",
      tags: { all: ["source:flow"] },
      limit: 50,
    });
    expect(pendingFlow.every((r) => r.status === "pending" && r.tags?.includes("source:flow"))).toBe(true);

    for (const testCase of planCases) {
      const samples: number[] = [];
      for (let run = 0; run < 5; run++) {
        const start = performance.now();
        listOperatorRequests(testCase.params);
        samples.push(performance.now() - start);
      }
      samples.sort((a, b) => a - b);
      const medianMs = samples[2];
      expect(
        medianMs,
        `Query "${testCase.name}" median ${medianMs.toFixed(2)}ms exceeded 10ms budget (samples: ${samples.map((n) => n.toFixed(2)).join(", ")})`,
      ).toBeLessThan(10);
    }
  });
});
