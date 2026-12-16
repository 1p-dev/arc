import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createContact, deleteContact, MAIN_LIST_ID, updateContact } from "../../flowdown/runtime/contacts.js";
import { operatorHandlers } from "../../gateway/server-methods/operator.js";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../../player-one-db/orchestration-store.js";
import {
  askOperator,
  buildListOperatorRequestsQuery,
  getOperatorRequest,
  listOperatorRequests,
  notifyOperator,
  setOperatorPretendOrigin,
  type OperatorRequestSource,
} from "./registry.js";

const require = createRequire(import.meta.url);
const { DatabaseSync: Sqlite } = require("node:sqlite") as typeof import("node:sqlite");

function explainDetails(db: DatabaseSync, sql: string, params: readonly unknown[]): string[] {
  const rows = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...(params as string[])) as Array<{
    detail: string;
  }>;
  return rows.map((row) => row.detail);
}

async function callOperatorRpc(
  method: "operator.listRequests" | "operator.getRequest",
  params: Record<string, unknown>,
): Promise<{ ok: boolean; payload: Record<string, unknown> }> {
  let result: { ok: boolean; payload: Record<string, unknown> } = { ok: false, payload: {} };
  await operatorHandlers[method]({
    req: { type: "req", id: "req-1", method, params },
    params,
    client: null,
    isWebchatConnect: () => false,
    respond: (ok, payload) => {
      result = { ok, payload: (payload ?? {}) as Record<string, unknown> };
    },
    context: {} as never,
  });
  return result;
}

describe("operator_requests recipient, sender normalization, and recipient filter (N-13)", () => {
  let dir = "";
  let dbFile = "";

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "p1-operator-recipient-sender-"));
    dbFile = join(dir, "orchestration.db");
    closeOrchestrationDb();
    setOrchestrationDbPathForTests(dbFile);
    setOperatorPretendOrigin(null);
  });

  afterEach(() => {
    setOperatorPretendOrigin(null);
    closeOrchestrationDb();
    setOrchestrationDbPathForTests(null);
    rmSync(dir, { recursive: true, force: true });
  });

  it("migrates legacy mai-shaped DB (1,500+ rows) in one transaction without meta markers and is idempotent", () => {
    const legacy: DatabaseSync = new Sqlite(dbFile);
    legacy.exec(`
      CREATE TABLE contacts (
        id TEXT PRIMARY KEY,
        listId TEXT NOT NULL DEFAULT 'list_main',
        workspaceId TEXT NOT NULL DEFAULT 'default',
        displayName TEXT NOT NULL,
        kind TEXT NOT NULL,
        isPrimary INTEGER NOT NULL DEFAULT 0,
        metadata TEXT,
        createdAt TEXT NOT NULL,
        updatedAt TEXT NOT NULL
      );
      INSERT INTO contacts (id, listId, workspaceId, displayName, kind, isPrimary, createdAt, updatedAt)
        VALUES ('contact_op_primary', 'list_main', 'default', 'Primary Operator', 'operator', 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');

      CREATE TABLE operator_requests (
        id TEXT PRIMARY KEY, token TEXT NOT NULL UNIQUE, question TEXT NOT NULL, context TEXT, source TEXT NOT NULL,
        urgency TEXT NOT NULL DEFAULT 'normal', channels TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT 'pending', answer TEXT, answeredAt TEXT, answeredVia TEXT, answeredFrom TEXT,
        createdAt TEXT NOT NULL, deadline TEXT, timedOutAt TEXT, cancelledAt TEXT, cancelReason TEXT,
        expectsReply INTEGER, options TEXT, remindAt TEXT, escalatedAt TEXT, recommendation TEXT, explainRequestedAt TEXT,
        pretend INTEGER, tags TEXT, reason TEXT, escalationStep INTEGER
      );
    `);

    const insert = legacy.prepare(
      `INSERT INTO operator_requests (id, token, question, source, urgency, channels, status, createdAt, expectsReply, tags)
       VALUES (?, ?, ?, ?, 'normal', '["in-app"]', ?, ?, 1, ?)`,
    );
    legacy.exec("BEGIN IMMEDIATE");
    const baseMs = Date.UTC(2026, 10, 1, 0, 0, 0);
    for (let i = 0; i < 1530; i++) {
      const id = `legacy_${String(i).padStart(4, "0")}`;
      const status = i >= 1520 ? "pending" : i % 3 === 0 ? "cancelled" : "answered";
      insert.run(
        id,
        `tok_${i}`,
        `Legacy item ${i}`,
        JSON.stringify({ kind: "agent", agentId: "main" }),
        status,
        new Date(baseMs + i * 1000).toISOString(),
        JSON.stringify(["source:agent", "kind:question", "recipient:operator", "channel:in-app"]),
      );
    }
    legacy.exec("COMMIT");
    legacy.close();

    const db = getOrchestrationDb();

    const columns = (db.prepare("PRAGMA table_info(operator_requests)").all() as Array<{ name: string }>).map(
      (c) => c.name,
    );
    expect(columns).toContain("recipientContactId");
    expect(columns).toContain("recipientDisplayName");

    const indexes = (
      db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'operator_requests'")
        .all() as Array<{ name: string }>
    ).map((i) => i.name);
    expect(indexes).toContain("idx_operator_requests_recipient_status_created");

    const backfilledCount = (
      db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM operator_requests
           WHERE recipientContactId = 'contact_op_primary' AND recipientDisplayName = 'Primary Operator'`,
        )
        .get() as { cnt: number }
    ).cnt;
    expect(backfilledCount).toBe(1530);

    const operatorTagCount = (
      db.prepare("SELECT COUNT(*) AS cnt FROM operator_request_tags WHERE tag = 'recipient:operator'").get() as {
        cnt: number;
      }
    ).cnt;
    expect(operatorTagCount).toBe(1530);

    // Marker-free migration: no recipient backfill key in meta.
    const recipientMeta = db.prepare("SELECT key FROM meta WHERE key LIKE '%recipient%'").all();
    expect(recipientMeta).toEqual([]);

    // Reopening is idempotent.
    closeOrchestrationDb();
    const reopened = getOrchestrationDb();
    const afterReopen = (
      reopened
        .prepare("SELECT COUNT(*) AS cnt FROM operator_requests WHERE recipientContactId = 'contact_op_primary'")
        .get() as { cnt: number }
    ).cnt;
    expect(afterReopen).toBe(1530);
  });

  it("handles empty DB (no primary operator contact) cleanly without failing", () => {
    const legacy: DatabaseSync = new Sqlite(dbFile);
    legacy.exec(`
      CREATE TABLE operator_requests (
        id TEXT PRIMARY KEY, token TEXT NOT NULL UNIQUE, question TEXT NOT NULL, context TEXT, source TEXT NOT NULL,
        urgency TEXT NOT NULL DEFAULT 'normal', channels TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT 'pending', createdAt TEXT NOT NULL, deadline TEXT, expectsReply INTEGER, tags TEXT
      );
      INSERT INTO operator_requests (id, token, question, source, createdAt, expectsReply, tags)
        VALUES ('r-empty', 'k-empty', 'Orphan operator ask', '{"kind":"agent","agentId":"main"}', '2026-11-25T10:00:00.000Z', 1, '["source:agent","kind:question","recipient:operator"]');
    `);
    legacy.close();

    const db = getOrchestrationDb();
    const row = db
      .prepare("SELECT recipientContactId, recipientDisplayName FROM operator_requests WHERE id = 'r-empty'")
      .get() as { recipientContactId: string | null; recipientDisplayName: string | null };
    expect(row.recipientContactId).toBeNull();
    expect(row.recipientDisplayName).toBeNull();

    // Still visible under default "mine" list.
    const mine = listOperatorRequests();
    expect(mine.map((r) => r.id)).toEqual(["r-empty"]);
  });

  it("stores recipientContactId, recipientDisplayName, and recipient tags on askOperator and notifyOperator, and handles renamed/deleted contacts", async () => {
    getOrchestrationDb();
    const op = createContact({
      listId: MAIN_LIST_ID,
      displayName: "Owner Alex",
      kind: "operator",
      isPrimary: true,
    });
    const alice = createContact({
      listId: MAIN_LIST_ID,
      displayName: "Alice Original",
      kind: "customer",
    });

    // Default ask targets primary operator.
    const opAsk = await askOperator({
      question: "Approve budget?",
      source: { kind: "agent", agentId: "finance", sessionKey: "agent:finance:webchat:s1" },
    });
    const opReq = getOperatorRequest(opAsk.requestId);
    expect(opReq?.recipientContactId).toBe(op.id);
    expect(opReq?.recipientDisplayName).toBe("Owner Alex");
    expect(opReq?.tags).toContain("recipient:operator");
    expect(opReq?.tags).not.toContain("recipient:other");

    // Non-operator ask resolves displayName from contacts and writes recipient:other + recipient:contact:<id>.
    const aliceAsk = await askOperator({
      question: "Confirm delivery window?",
      source: { kind: "flow", runId: "run_42", dispatchId: "disp_1", stepName: "confirm_delivery" },
      recipientContactId: alice.id,
    });
    const aliceReq = getOperatorRequest(aliceAsk.requestId);
    expect(aliceReq?.recipientContactId).toBe(alice.id);
    expect(aliceReq?.recipientDisplayName).toBe("Alice Original");
    expect(aliceReq?.tags).toContain("recipient:other");
    expect(aliceReq?.tags).toContain(`recipient:contact:${alice.id}`);
    expect(aliceReq?.tags).not.toContain("recipient:operator");

    const indexedTags = (
      getOrchestrationDb()
        .prepare("SELECT tag FROM operator_request_tags WHERE requestId = ? ORDER BY tag ASC")
        .all(aliceAsk.requestId) as Array<{ tag: string }>
    ).map((r) => r.tag);
    expect(indexedTags).toContain("recipient:other");
    expect(indexedTags).toContain(`recipient:contact:${alice.id}`);

    // Non-operator notify supports explicit recipientDisplayName snapshot even for unknown contact id
    // and does not mark the operator's personal unread bell by default.
    const extNotice = await notifyOperator({
      message: "Shipment dispatched",
      source: { kind: "flow", runId: "run_43", dispatchId: "disp_2", stepName: "notify_dispatch" },
      recipientContactId: "contact_ext_99",
      recipientDisplayName: "External Vendor",
    });
    const extReq = getOperatorRequest(extNotice.requestId);
    expect(extReq?.recipientContactId).toBe("contact_ext_99");
    expect(extReq?.recipientDisplayName).toBe("External Vendor");
    expect(extReq?.tags).toContain("recipient:other");
    expect(extReq?.tags).toContain("recipient:contact:contact_ext_99");
    expect(listOperatorRequests({ unreadNotices: true }).map((r) => r.id)).not.toContain(extNotice.requestId);

    // Renaming Alice updates recipientDisplayName on read.
    updateContact(alice.id, { displayName: "Alice Renamed" });
    expect(getOperatorRequest(aliceAsk.requestId)?.recipientDisplayName).toBe("Alice Renamed");
    expect(
      listOperatorRequests({ recipient: "others" }).find((r) => r.id === aliceAsk.requestId)?.recipientDisplayName,
    ).toBe("Alice Renamed");

    // Deleting Alice falls back cleanly to the denormalized snapshot stored on the row.
    deleteContact(alice.id);
    expect(getOperatorRequest(aliceAsk.requestId)?.recipientDisplayName).toBe("Alice Original");
    expect(
      listOperatorRequests({ recipient: "others" }).find((r) => r.id === aliceAsk.requestId)?.recipientDisplayName,
    ).toBe("Alice Original");
  });

  it("normalizes sender across agent, flow, harness, contact, and system sources while preserving source", async () => {
    getOrchestrationDb();
    createContact({
      listId: MAIN_LIST_ID,
      displayName: "Owner Alex",
      kind: "operator",
      isPrimary: true,
    });

    const cases: Array<{
      name: string;
      source: OperatorRequestSource;
      expectedSender: Record<string, unknown>;
    }> = [
      {
        name: "agent",
        source: { kind: "agent", agentId: "main", sessionKey: "agent:main:webchat:chat-1" },
        expectedSender: {
          kind: "agent",
          id: "main",
          label: "main",
          sessionKey: "agent:main:webchat:chat-1",
        },
      },
      {
        name: "flow",
        source: { kind: "flow", runId: "run-9", dispatchId: "disp-9", stepName: "approve_invoice" },
        expectedSender: {
          kind: "flow",
          id: "run-9",
          label: "approve_invoice",
          runId: "run-9",
          stepName: "approve_invoice",
        },
      },
      {
        name: "harness",
        source: { kind: "harness", contactId: "contact_claude", displayName: "Claude Code" },
        expectedSender: { kind: "harness", id: "contact_claude", label: "Claude Code" },
      },
      {
        name: "contact",
        source: { kind: "contact", contactId: "contact_bob", displayName: "Bob Teammate" },
        expectedSender: { kind: "contact", id: "contact_bob", label: "Bob Teammate" },
      },
      {
        name: "system",
        source: { kind: "system", id: "watcher", label: "System Watcher" },
        expectedSender: { kind: "system", id: "watcher", label: "System Watcher" },
      },
      {
        name: "legacy system agent",
        source: { kind: "agent", agentId: "system" },
        expectedSender: { kind: "system", id: "system", label: "System" },
      },
    ];

    for (const tc of cases) {
      const asked = await askOperator({ question: `From ${tc.name}`, source: tc.source });
      const fetched = getOperatorRequest(asked.requestId);
      expect(fetched?.source).toEqual(tc.source);
      expect(fetched?.sender).toEqual(tc.expectedSender);

      const rpcGet = await callOperatorRpc("operator.getRequest", { requestId: asked.requestId });
      expect(rpcGet.ok).toBe(true);
      expect((rpcGet.payload.request as Record<string, unknown>)?.sender).toEqual(tc.expectedSender);
      expect((rpcGet.payload.request as Record<string, unknown>)?.source).toEqual(tc.source);
    }
  });

  it("filters recipient (mine, others, all, contactId) with pretend isolation on store and operator.listRequests RPC", async () => {
    getOrchestrationDb();
    const op = createContact({
      listId: MAIN_LIST_ID,
      displayName: "Owner Alex",
      kind: "operator",
      isPrimary: true,
    });
    const alice = createContact({ listId: MAIN_LIST_ID, displayName: "Alice", kind: "customer" });
    const bob = createContact({ listId: MAIN_LIST_ID, displayName: "Bob", kind: "team" });

    setOperatorPretendOrigin((source) => source.kind === "agent" && Boolean(source.sessionKey?.includes("pretend")));

    const mineReq = await askOperator({
      question: "For owner",
      source: { kind: "agent", agentId: "main", sessionKey: "agent:main:webchat:real" },
    });
    const aliceReq = await askOperator({
      question: "For Alice",
      source: { kind: "flow", runId: "r1", dispatchId: "d1", stepName: "ask_alice" },
      recipientContactId: alice.id,
    });
    const bobReq = await askOperator({
      question: "For Bob",
      source: { kind: "flow", runId: "r2", dispatchId: "d2", stepName: "ask_bob" },
      recipientContactId: bob.id,
    });
    const pretendMine = await askOperator({
      question: "Pretend for owner",
      source: { kind: "agent", agentId: "main", sessionKey: "agent:main:webchat:pretend-1" },
    });
    const pretendOther = await askOperator({
      question: "Pretend for Alice",
      source: { kind: "agent", agentId: "main", sessionKey: "agent:main:webchat:pretend-2" },
      recipientContactId: alice.id,
    });

    // Store queries: default is "mine", pretend excluded.
    expect(listOperatorRequests().map((r) => r.id)).toEqual([mineReq.requestId]);
    expect(listOperatorRequests({ recipient: "mine" }).map((r) => r.id)).toEqual([mineReq.requestId]);
    expect(listOperatorRequests({ recipient: op.id }).map((r) => r.id)).toEqual([mineReq.requestId]);
    expect(new Set(listOperatorRequests({ recipient: "others" }).map((r) => r.id))).toEqual(
      new Set([aliceReq.requestId, bobReq.requestId]),
    );
    expect(listOperatorRequests({ recipient: alice.id }).map((r) => r.id)).toEqual([aliceReq.requestId]);
    expect(new Set(listOperatorRequests({ recipient: "all" }).map((r) => r.id))).toEqual(
      new Set([mineReq.requestId, aliceReq.requestId, bobReq.requestId]),
    );

    // includePretend opt-in works without leaking into default lists.
    expect(new Set(listOperatorRequests({ recipient: "mine", includePretend: true }).map((r) => r.id))).toEqual(
      new Set([mineReq.requestId, pretendMine.requestId]),
    );
    expect(new Set(listOperatorRequests({ recipient: "others", includePretend: true }).map((r) => r.id))).toEqual(
      new Set([aliceReq.requestId, bobReq.requestId, pretendOther.requestId]),
    );

    // Gateway RPC operator.listRequests honors recipient filter and never leaks pretend items.
    const rpcDefault = await callOperatorRpc("operator.listRequests", {});
    expect(rpcDefault.ok).toBe(true);
    expect((rpcDefault.payload.requests as Array<{ id: string }>).map((r) => r.id)).toEqual([mineReq.requestId]);

    const rpcOthers = await callOperatorRpc("operator.listRequests", { recipient: "others" });
    expect(rpcOthers.ok).toBe(true);
    const othersList = rpcOthers.payload.requests as Array<{
      id: string;
      recipientContactId?: string;
      recipientDisplayName?: string;
      sender?: { kind: string; id: string; label: string };
    }>;
    expect(new Set(othersList.map((r) => r.id))).toEqual(new Set([aliceReq.requestId, bobReq.requestId]));
    const aliceRpcItem = othersList.find((r) => r.id === aliceReq.requestId);
    expect(aliceRpcItem?.recipientContactId).toBe(alice.id);
    expect(aliceRpcItem?.recipientDisplayName).toBe("Alice");
    expect(aliceRpcItem?.sender).toEqual({
      kind: "flow",
      id: "r1",
      label: "ask_alice",
      runId: "r1",
      stepName: "ask_alice",
    });

    const rpcAlice = await callOperatorRpc("operator.listRequests", { recipient: alice.id });
    expect(rpcAlice.ok).toBe(true);
    expect((rpcAlice.payload.requests as Array<{ id: string }>).map((r) => r.id)).toEqual([aliceReq.requestId]);

    const rpcAll = await callOperatorRpc("operator.listRequests", { recipient: "all" });
    expect(rpcAll.ok).toBe(true);
    expect(new Set((rpcAll.payload.requests as Array<{ id: string }>).map((r) => r.id))).toEqual(
      new Set([mineReq.requestId, aliceReq.requestId, bobReq.requestId]),
    );

    // Invalid recipient value is rejected cleanly.
    const rpcBad = await callOperatorRpc("operator.listRequests", { recipient: "   " });
    expect(rpcBad.ok).toBe(false);
    expect(rpcBad.payload.error).toBe("invalid_recipient");
  });

  it("proves zero full-table scans via EXPLAIN QUERY PLAN for mine, others, and specific contactId at mai scale", () => {
    const db = getOrchestrationDb();
    const op = createContact({
      listId: MAIN_LIST_ID,
      displayName: "Owner Alex",
      kind: "operator",
      isPrimary: true,
    });
    const alice = createContact({ listId: MAIN_LIST_ID, displayName: "Alice", kind: "customer" });
    const bob = createContact({ listId: MAIN_LIST_ID, displayName: "Bob", kind: "team" });

    db.exec("BEGIN IMMEDIATE");
    try {
      const insertReq = db.prepare(
        `INSERT INTO operator_requests
          (id, token, question, source, urgency, channels, status, createdAt, expectsReply, tags, recipientContactId, recipientDisplayName)
         VALUES (?, ?, ?, ?, 'normal', '["in-app"]', ?, ?, 1, ?, ?, ?)`,
      );
      const insertTag = db.prepare("INSERT OR IGNORE INTO operator_request_tags (requestId, tag) VALUES (?, ?)");
      const baseMs = Date.UTC(2026, 10, 1, 0, 0, 0);

      for (let i = 0; i < 1600; i++) {
        const id = `op_row_${String(i).padStart(4, "0")}`;
        const status = i >= 1585 ? "pending" : i % 4 === 0 ? "cancelled" : "answered";
        const tags = ["source:agent", "kind:question", "recipient:operator", "channel:in-app"];
        insertReq.run(
          id,
          `tk_op_${i}`,
          `Op question ${i}`,
          JSON.stringify({ kind: "agent", agentId: "main" }),
          status,
          new Date(baseMs + i * 1000).toISOString(),
          JSON.stringify(tags),
          op.id,
          op.displayName,
        );
        for (const tag of tags) {
          insertTag.run(id, tag);
        }
      }

      for (let i = 0; i < 40; i++) {
        const target = i % 2 === 0 ? alice : bob;
        const id = `other_row_${String(i).padStart(3, "0")}`;
        const status = i >= 30 ? "pending" : i % 3 === 0 ? "timed_out" : "answered";
        const tags = [
          "source:flow",
          "kind:question",
          "recipient:other",
          `recipient:contact:${target.id}`,
          "channel:email",
        ];
        insertReq.run(
          id,
          `tk_ot_${i}`,
          `Other question ${i}`,
          JSON.stringify({
            kind: "flow",
            runId: `run_${i}`,
            dispatchId: `d_${i}`,
            stepName: "ask_contact",
          }),
          status,
          new Date(baseMs + (1600 + i) * 1000).toISOString(),
          JSON.stringify(tags),
          target.id,
          target.displayName,
        );
        for (const tag of tags) {
          insertTag.run(id, tag);
        }
      }
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }

    const planCases = [
      { name: "mine default", params: { recipient: "mine", limit: 50 } },
      {
        name: "mine pending",
        params: { recipient: "mine", status: "pending" as const, limit: 50 },
      },
      { name: "others all statuses", params: { recipient: "others", limit: 50 } },
      {
        name: "others pending",
        params: { recipient: "others", status: "pending" as const, limit: 50 },
      },
      {
        name: "others + source:flow tag",
        params: { recipient: "others", tags: { all: ["source:flow"] }, limit: 50 },
      },
      { name: "specific contactId", params: { recipient: alice.id, limit: 50 } },
      {
        name: "specific contactId + pending",
        params: { recipient: alice.id, status: "pending" as const, limit: 50 },
      },
      { name: "all pending", params: { recipient: "all", status: "pending" as const, limit: 50 } },
    ];

    for (const tc of planCases) {
      const built = buildListOperatorRequestsQuery(tc.params);
      const details = explainDetails(db, built.sql, built.params);
      const joined = details.join("\n");
      expect(joined, `Unexpected full table SCAN operator_requests for ${tc.name}:\n${joined}`).not.toMatch(
        /\bSCAN operator_requests\b(?! USING (?:COVERING )?INDEX)/i,
      );
      if (tc.params.recipient === alice.id) {
        expect(joined, `Expected recipient index for ${tc.name}:\n${joined}`).toMatch(
          /idx_operator_requests_recipient_status_(created|updated)/i,
        );
      }
      if (tc.params.recipient === "others") {
        expect(joined, `Expected operator_request_tags index for ${tc.name}:\n${joined}`).toMatch(
          /SEARCH (?:operator_request_tags|rt|t)\b.*USING (?:COVERING )?INDEX/i,
        );
      }
    }

    expect(listOperatorRequests({ recipient: "mine", limit: 20 })).toHaveLength(20);
    expect(listOperatorRequests({ recipient: "mine", limit: 20 }).every((r) => r.recipientContactId === op.id)).toBe(
      true,
    );
    expect(listOperatorRequests({ recipient: "others", limit: 50 })).toHaveLength(40);
    expect(listOperatorRequests({ recipient: alice.id, limit: 50 })).toHaveLength(20);
  });
});
