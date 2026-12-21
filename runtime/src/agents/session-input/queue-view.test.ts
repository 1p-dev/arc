import { createRequire } from "node:module";
import type { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { migratePlayerOneDb } from "../../player-one-db/schema.js";
import {
  buildHarnessSessionRemoteAuthor,
  buildMcpHarnessRemoteAuthor,
  MCP_HARNESS_CHANNEL,
  MCP_HARNESS_SOURCE_TOOL,
} from "../../sessions/remote-author.js";
import {
  formatQueueSummaryPhrase,
  hasQueuedInputFromSender,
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
const HARNESS_CODER = "agent:agy-pc-d2:acp:cc36245e-1111-4222-8333-444455556666";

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
      expect(detail.origins).toEqual({ agent: 3 });
      expect(detail.truncated).toBe(false);
      expect(detail.items).toHaveLength(3);
      expect(detail.items[0]).toMatchObject({
        deliveryId: "del-1134",
        kind: "user",
        origin: "agent",
        state: "processing",
        fromSessionKey: OPS_LEAD,
      });
      expect(detail.items[2]).toMatchObject({
        deliveryId: "del-1400",
        kind: "user",
        origin: "agent",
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
        origins: { agent: 3 },
      });
      if (!summary) {
        throw new Error("expected summary");
      }
      expect(formatQueueSummaryPhrase(summary)).toBe("3 queued (oldest 2 h 30 min, origins: agent=3)");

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
        origin: "agent",
        fromSessionKey: ARC_LEAD,
      });
      expect(JSON.stringify(senderDetail)).not.toContain(OPS_LEAD);
      expect(JSON.stringify(senderDetail)).not.toContain("BODY");
    } finally {
      db.close();
    }
  });

  it("counts agent team-chat sends carrying inherited operator trust origin as agent, direct operator sends as operator, and system rows as system", () => {
    const db = freshDb();
    try {
      const store = createSessionInputQueueStore(db);
      // Agent-to-agent team-chat send from an inside turn (carries inherited origin: "operator" for trust).
      store.enqueue(
        {
          sessionKey: ROLLER,
          idempotencyKey: "teammate:agent-inside",
          steerMode: "interrupt",
          input: {
            kind: "user",
            text: "Agent order",
            inputProvenance: {
              kind: "inter_session",
              sourceSessionKey: ARC_LEAD,
              sourceTool: "teammate",
              origin: "operator",
            },
          },
        },
        { now: SENT_1134, deliveryId: "del-agent-inside" },
      );
      // Direct human operator send via dashboard/channel.
      store.enqueue(
        {
          sessionKey: ROLLER,
          idempotencyKey: "chat:operator-direct",
          steerMode: "interrupt",
          input: {
            kind: "user",
            text: "Operator message",
            inputProvenance: {
              kind: "external_user",
              sourceChannel: "webchat",
              origin: "operator",
            },
          },
        },
        { now: SENT_1135, deliveryId: "del-operator-direct" },
      );
      // Hosted-chat owner send (A2A_HOSTED_OWNER_PROVENANCE carries localAuthor.kind: "owner").
      store.enqueue(
        {
          sessionKey: ROLLER,
          idempotencyKey: "chat:hosted-owner",
          steerMode: "interrupt",
          input: {
            kind: "user",
            text: "Owner private message",
            inputProvenance: {
              kind: "external_user",
              sourceChannel: "webchat",
              localAuthor: { kind: "owner" },
            },
          },
        },
        { now: SENT_1135 + 1_000, deliveryId: "del-hosted-owner" },
      );
      // External direct contact send.
      store.enqueue(
        {
          sessionKey: ROLLER,
          idempotencyKey: "channel:direct-contact",
          steerMode: "defer",
          input: {
            kind: "user",
            text: "Contact message",
            inputProvenance: {
              kind: "external_user",
              sourceChannel: "telegram",
              origin: "direct",
            },
          },
        },
        { now: SENT_1135 + 2_000, deliveryId: "del-contact" },
      );
      // Remote A2A peer send.
      store.enqueue(
        {
          sessionKey: ROLLER,
          idempotencyKey: "a2a:peer",
          steerMode: "defer",
          input: {
            kind: "user",
            text: "Peer message",
            inputProvenance: {
              kind: "remote_peer",
              origin: "remote",
            },
          },
        },
        { now: SENT_1135 + 3_000, deliveryId: "del-remote" },
      );
      // System timer callback inheriting operator trust origin.
      store.enqueue(
        {
          sessionKey: ROLLER,
          idempotencyKey: "timer:1",
          steerMode: "defer",
          input: {
            kind: "system",
            type: "timer-callback",
            text: "Timer fired",
            origin: "operator",
          },
        },
        { now: SENT_1135 + 4_000, deliveryId: "del-timer" },
      );
      // Scheduled cron system event keeps "cron".
      store.enqueue(
        {
          sessionKey: ROLLER,
          idempotencyKey: "cron:1",
          steerMode: "defer",
          input: {
            kind: "system",
            type: "timer-callback",
            text: "Cron fired",
            origin: "cron",
          },
        },
        { now: SENT_1135 + 5_000, deliveryId: "del-cron" },
      );
      // Unstamped external_user row falls back to "none".
      store.enqueue(
        {
          sessionKey: ROLLER,
          idempotencyKey: "chat:unstamped",
          steerMode: "defer",
          input: {
            kind: "user",
            text: "Unstamped message",
            inputProvenance: {
              kind: "external_user",
              sourceChannel: "webchat",
            },
          },
        },
        { now: SENT_1400, deliveryId: "del-unstamped" },
      );

      const detail = readSessionInputQueue(db, ROLLER, { now: NOW_1404 });
      expect(detail.origins).toEqual({
        agent: 1,
        operator: 2,
        direct: 1,
        remote: 1,
        system: 1,
        cron: 1,
        none: 1,
      });
      expect(detail.items.map((item) => [item.deliveryId, item.origin])).toEqual([
        ["del-agent-inside", "agent"],
        ["del-operator-direct", "operator"],
        ["del-hosted-owner", "operator"],
        ["del-contact", "direct"],
        ["del-remote", "remote"],
        ["del-timer", "system"],
        ["del-cron", "cron"],
        ["del-unstamped", "none"],
      ]);
    } finally {
      db.close();
    }
  });

  it("labels harness session reports as agent with the harness session key, never operator, and keeps external remote peers remote", () => {
    const db = freshDb();
    try {
      const store = createSessionInputQueueStore(db);
      // Harness session report stamped with operator turn origin (`sendHarnessSessionReport`).
      store.enqueue(
        {
          sessionKey: ROLLER,
          idempotencyKey: "mcp:harness-report-op",
          steerMode: "interrupt",
          input: {
            kind: "user",
            text: "SECRET HARNESS REPORT BODY",
            inputProvenance: {
              kind: "remote_peer",
              sourceChannel: MCP_HARNESS_CHANNEL,
              sourceTool: MCP_HARNESS_SOURCE_TOOL,
              remoteAuthor: buildHarnessSessionRemoteAuthor({
                sessionKey: HARNESS_CODER,
                displayName: "Antigravity",
              }),
              origin: "operator",
            },
          },
        },
        { now: SENT_1134, deliveryId: "del-harness-report-op" },
      );
      // Harness session report from a cron turn still displays as agent with its session key.
      store.enqueue(
        {
          sessionKey: ROLLER,
          idempotencyKey: "mcp:harness-report-cron",
          steerMode: "interrupt",
          input: {
            kind: "user",
            text: "SECRET HARNESS CRON REPORT",
            inputProvenance: {
              kind: "remote_peer",
              sourceChannel: MCP_HARNESS_CHANNEL,
              sourceTool: MCP_HARNESS_SOURCE_TOOL,
              remoteAuthor: buildHarnessSessionRemoteAuthor({
                sessionKey: HARNESS_CODER,
                displayName: "Antigravity",
              }),
              origin: "cron",
            },
          },
        },
        { now: SENT_1135, deliveryId: "del-harness-report-cron" },
      );
      // API-key MCP harness displays as agent without turning its API key id into a session key.
      store.enqueue(
        {
          sessionKey: ROLLER,
          idempotencyKey: "mcp:api-key-harness",
          steerMode: "defer",
          input: {
            kind: "user",
            text: "SECRET API KEY HARNESS BODY",
            inputProvenance: {
              kind: "remote_peer",
              sourceChannel: MCP_HARNESS_CHANNEL,
              sourceTool: MCP_HARNESS_SOURCE_TOOL,
              remoteAuthor: buildMcpHarnessRemoteAuthor({
                keyId: "ak_harness_123",
                displayName: "Claude Code",
              }),
            },
          },
        },
        { now: SENT_1135 + 1_000, deliveryId: "del-mcp-api-key" },
      );
      // Remote A2A peer agent stays "remote" (never "operator" even if stamped) with no local session key.
      store.enqueue(
        {
          sessionKey: ROLLER,
          idempotencyKey: "a2a:remote-agent",
          steerMode: "defer",
          input: {
            kind: "user",
            text: "SECRET A2A PEER BODY",
            inputProvenance: {
              kind: "remote_peer",
              sourceChannel: "a2a",
              remoteAuthor: { kind: "agent", displayName: "Remote Bot", peerId: "peer-remote-1" },
              origin: "operator",
            },
          },
        },
        { now: SENT_1400, deliveryId: "del-a2a-remote-agent" },
      );

      const detail = readSessionInputQueue(db, ROLLER, { now: NOW_1404 });
      expect(detail.origins).toEqual({ agent: 3, remote: 1 });
      expect(detail.origins.operator).toBeUndefined();
      expect(detail.items).toEqual([
        expect.objectContaining({
          deliveryId: "del-harness-report-op",
          origin: "agent",
          fromSessionKey: HARNESS_CODER,
        }),
        expect.objectContaining({
          deliveryId: "del-harness-report-cron",
          origin: "agent",
          fromSessionKey: HARNESS_CODER,
        }),
        expect.objectContaining({
          deliveryId: "del-mcp-api-key",
          origin: "agent",
        }),
        expect.objectContaining({
          deliveryId: "del-a2a-remote-agent",
          origin: "remote",
        }),
      ]);
      expect(detail.items[2]?.fromSessionKey).toBeUndefined();
      expect(detail.items[3]?.fromSessionKey).toBeUndefined();
      expect(JSON.stringify(detail)).not.toContain("SECRET");

      expect(hasQueuedInputFromSender(db, ROLLER, HARNESS_CODER)).toBe(true);
      expect(hasQueuedInputFromSender(db, ROLLER, "ak_harness_123")).toBe(false);
      const filtered = readSessionInputQueue(db, ROLLER, { now: NOW_1404, fromSessionKey: HARNESS_CODER });
      expect(filtered.count).toBe(4);
      expect(filtered.otherCount).toBe(2);
      expect(filtered.items.map((item) => item.deliveryId)).toEqual([
        "del-harness-report-op",
        "del-harness-report-cron",
      ]);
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
                  CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.input.inputProvenance.kind') END AS prov_kind,
                  CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.input.inputProvenance.sourceChannel') END AS prov_channel,
                  CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.input.inputProvenance.origin') END AS user_origin,
                  CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.input.inputProvenance.remoteAuthor.kind') END AS remote_author_kind,
                  CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.input.inputProvenance.remoteAuthor.peerId') END AS remote_peer_id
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
                  CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.input.inputProvenance.kind') END AS prov_kind,
                  CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.input.inputProvenance.sourceChannel') END AS prov_channel,
                  CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.input.inputProvenance.origin') END AS user_origin,
                  CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.input.inputProvenance.remoteAuthor.kind') END AS remote_author_kind,
                  CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.input.inputProvenance.remoteAuthor.peerId') END AS remote_peer_id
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
