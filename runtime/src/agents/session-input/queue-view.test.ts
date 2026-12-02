import { createRequire } from "node:module";
import type { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { migratePlayerOneDb } from "../../player-one-db/schema.js";
import {
  formatQueueSummaryPhrase,
  readSessionInputQueue,
  readSessionInputQueueSummaries,
  readSessionInputQueueSummary,
} from "./queue-view.js";
import { createSessionInputQueueStore } from "./store.js";

const require = createRequire(import.meta.url);
const { DatabaseSync: SqliteDatabaseSync } = require("node:sqlite") as {
  DatabaseSync: new (filePath: string) => DatabaseSync;
};

const ROLLER = "agent:daedalus:subagent:a2a-d92f021b-78d5-4116-b0fe-cba0a6d05934";
const OPS_LEAD = "agent:ops-manager:subagent:a2a-f4b40d95-8b98-4e10-b26d-cc39f65dc59f";
const ARC_LEAD = "agent:arc-manager:subagent:a2a-c43eb3df-9336-42fe-a2a1-3f20d7cf560e";

const SENT_1134 = Date.parse("2026-12-02T10:34:11.520Z");
const SENT_1135 = Date.parse("2026-12-02T10:35:00.800Z");
const SENT_1400 = Date.parse("2026-12-02T13:00:00.000Z");
const NOW_1404 = Date.parse("2026-12-02T13:04:11.520Z");

function freshDb(): DatabaseSync {
  const db = new SqliteDatabaseSync(":memory:");
  migratePlayerOneDb(db);
  return db;
}

describe("session input queue view", () => {
  it("returns count 0 and undefined summary for an empty queue", () => {
    const db = freshDb();
    try {
      expect(readSessionInputQueueSummary(db, ROLLER, { now: NOW_1404 })).toBeUndefined();
      expect(readSessionInputQueue(db, ROLLER, { now: NOW_1404 })).toEqual({
        sessionKey: ROLLER,
        count: 0,
        waitingCount: 0,
        origins: {},
        items: [],
        truncated: false,
      });
    } finally {
      db.close();
    }
  });

  it("summarises count, oldest age, origins, and per-row metadata without ever exposing message text", () => {
    const db = freshDb();
    try {
      const store = createSessionInputQueueStore(db);
      store.enqueue(
        {
          sessionKey: ROLLER,
          idempotencyKey: "teammate:1134",
          steerMode: "interrupt",
          input: {
            kind: "user",
            text: "SECRET BODY MUST NOT LEAK 1134",
            inputProvenance: {
              kind: "inter_session",
              sourceSessionKey: OPS_LEAD,
              sourceTool: "teammate",
            },
          },
        },
        { now: SENT_1134, deliveryId: "del-1134" },
      );
      store.enqueue(
        {
          sessionKey: ROLLER,
          idempotencyKey: "teammate:1135",
          steerMode: "interrupt",
          input: {
            kind: "user",
            text: "SECRET BODY MUST NOT LEAK 1135",
            inputProvenance: {
              kind: "inter_session",
              sourceSessionKey: OPS_LEAD,
              sourceTool: "teammate",
            },
          },
        },
        { now: SENT_1135, deliveryId: "del-1135" },
      );
      store.enqueue(
        {
          sessionKey: ROLLER,
          idempotencyKey: "teammate:1400",
          steerMode: "interrupt",
          input: {
            kind: "user",
            text: "SECRET BODY MUST NOT LEAK 1400",
            inputProvenance: {
              kind: "inter_session",
              sourceSessionKey: ARC_LEAD,
              sourceTool: "teammate",
              origin: "operator",
            },
          },
        },
        { now: SENT_1400, deliveryId: "del-1400" },
      );
      // Claim the head row so one is actively processing and two are waiting.
      store.claimReadyHeads({ owner: "worker-1", now: NOW_1404 - 5_000, leaseMs: 30_000, limit: 1 });

      const detail = readSessionInputQueue(db, ROLLER, { now: NOW_1404 });
      expect(detail.count).toBe(3);
      expect(detail.waitingCount).toBe(2);
      expect(detail.oldestSentAt).toBe("2026-12-02T10:34:11.520Z");
      expect(detail.oldestAgeMs).toBe(NOW_1404 - SENT_1134);
      expect(detail.oldestAge).toBe("2 h 30 min");
      expect(detail.origins).toEqual({ none: 2, operator: 1 });
      expect(detail.truncated).toBe(false);
      expect(detail.items).toHaveLength(3);
      expect(detail.items[0]).toMatchObject({
        deliveryId: "del-1134",
        kind: "user",
        origin: "none",
        state: "processing",
        fromSessionKey: OPS_LEAD,
      });
      expect(detail.items[2]).toMatchObject({
        deliveryId: "del-1400",
        kind: "user",
        origin: "operator",
        state: "waiting",
        fromSessionKey: ARC_LEAD,
      });
      expect(JSON.stringify(detail)).not.toContain("SECRET BODY");

      const summary = readSessionInputQueueSummary(db, ROLLER, { now: NOW_1404 });
      expect(summary).toEqual({
        count: 3,
        waitingCount: 2,
        oldestAgeMs: NOW_1404 - SENT_1134,
        oldestAge: "2 h 30 min",
        oldestSentAt: "2026-12-02T10:34:11.520Z",
        origins: { none: 2, operator: 1 },
      });
      if (!summary) {
        throw new Error("expected summary");
      }
      expect(formatQueueSummaryPhrase(summary)).toBe("3 queued (oldest 2 h 30 min, origins: none=2, operator=1)");

      const batch = readSessionInputQueueSummaries(db, [ROLLER, ARC_LEAD], { now: NOW_1404 });
      expect(batch.size).toBe(1);
      expect(batch.get(ROLLER)).toEqual(summary);
      expect(batch.has(ARC_LEAD)).toBe(false);
    } finally {
      db.close();
    }
  });

  it("filters fromSessionKey before windowing so a sender's row past 50 other rows is still returned", () => {
    const db = freshDb();
    try {
      const store = createSessionInputQueueStore(db);
      for (let i = 0; i < 55; i += 1) {
        store.enqueue(
          {
            sessionKey: ROLLER,
            idempotencyKey: `teammate:ops-${i}`,
            steerMode: "interrupt",
            input: {
              kind: "user",
              text: `OPS BODY ${i}`,
              inputProvenance: { kind: "inter_session", sourceSessionKey: OPS_LEAD, sourceTool: "teammate" },
            },
          },
          { now: SENT_1134 + i * 1_000, deliveryId: `del-ops-${i}` },
        );
      }
      store.enqueue(
        {
          sessionKey: ROLLER,
          idempotencyKey: "teammate:arc-56",
          steerMode: "interrupt",
          input: {
            kind: "user",
            text: "ARC BODY 56",
            inputProvenance: {
              kind: "inter_session",
              sourceSessionKey: ARC_LEAD,
              sourceTool: "teammate",
              origin: "operator",
            },
          },
        },
        { now: SENT_1400, deliveryId: "del-arc-56" },
      );

      const senderDetail = readSessionInputQueue(db, ROLLER, { now: NOW_1404, fromSessionKey: ARC_LEAD });
      expect(senderDetail.count).toBe(56);
      expect(senderDetail.otherCount).toBe(55);
      expect(senderDetail.truncated).toBe(false);
      expect(senderDetail.items).toHaveLength(1);
      expect(senderDetail.items[0]).toMatchObject({
        deliveryId: "del-arc-56",
        origin: "operator",
        fromSessionKey: ARC_LEAD,
      });
      expect(JSON.stringify(senderDetail)).not.toContain(OPS_LEAD);
      expect(JSON.stringify(senderDetail)).not.toContain("BODY");
    } finally {
      db.close();
    }
  });

  it("uses the session_key index with json_extract and no table scan for both single-session and batch reads", () => {
    const db = freshDb();
    try {
      const singlePlan = db
        .prepare(
          `EXPLAIN QUERY PLAN
           SELECT delivery_id, input_kind, created_at, lease_owner, lease_expires_at,
                  CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.input.inputProvenance.origin') END AS user_origin
             FROM session_input_queue
            WHERE session_key = ?
            ORDER BY created_at ASC, delivery_id ASC`,
        )
        .all(ROLLER) as Array<{ detail?: string }>;
      const singleDetail = singlePlan.map((row) => row.detail ?? "").join(" ");
      expect(singleDetail).toContain("USING INDEX idx_session_input_queue_session_order");
      expect(singleDetail).not.toContain("SCAN");

      const batchPlan = db
        .prepare(
          `EXPLAIN QUERY PLAN
           SELECT session_key, delivery_id, input_kind, created_at, lease_owner, lease_expires_at,
                  CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.input.inputProvenance.origin') END AS user_origin
             FROM session_input_queue
            WHERE session_key IN (?, ?)
            ORDER BY session_key ASC, created_at ASC, delivery_id ASC`,
        )
        .all(ROLLER, ARC_LEAD) as Array<{ detail?: string }>;
      const batchDetail = batchPlan.map((row) => row.detail ?? "").join(" ");
      expect(batchDetail).toContain("USING INDEX idx_session_input_queue_session_order");
      expect(batchDetail).not.toContain("SCAN");
    } finally {
      db.close();
    }
  });
});
