import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { migratePlayerOneDb } from "../player-one-db/schema.js";
import {
  isUnreadEligibleSession,
  type UnreadEligibilityInput,
  unreadEligibleSessionSql,
} from "./unread-eligibility.js";

type Case = {
  label: string;
  row: UnreadEligibilityInput;
  expected: boolean;
};

const CASES: readonly Case[] = [
  {
    label: "operator dashboard chat",
    row: { sessionKey: "agent:main:aa:c1", depth: 0, leadKey: null, chatKind: "chat" },
    expected: true,
  },
  {
    label: "operator webchat",
    row: { sessionKey: "agent:main:webchat:c2", depth: 0, leadKey: null, chatKind: "chat" },
    expected: true,
  },
  {
    label: "imported agent chat",
    row: { sessionKey: "agent:imported:aa:c3", depth: 0, leadKey: null, chatKind: "chat" },
    expected: true,
  },
  {
    label: "telegram direct chat",
    row: { sessionKey: "agent:main:telegram:direct:123", depth: 0, leadKey: null, chatKind: "chat" },
    expected: true,
  },
  {
    label: "operator passthrough chat",
    row: { sessionKey: "agent:passthrough:operator:c4", depth: 0, leadKey: null, chatKind: "chat" },
    expected: true,
  },
  {
    label: "persistent ACP harness chat",
    row: { sessionKey: "agent:arc-coder:acp:u1", depth: 0, leadKey: null, chatKind: "chat" },
    expected: false,
  },
  { label: "bare ACP key", row: { sessionKey: "acp:u2", depth: 0, leadKey: null, chatKind: "chat" }, expected: false },
  {
    label: "nested ACP fragment",
    row: { sessionKey: "agent:main:foo:acp:u3", depth: 0, leadKey: null, chatKind: "chat" },
    expected: false,
  },
  {
    label: "attached subagent",
    row: { sessionKey: "agent:main:subagent:u4", depth: 1, leadKey: "agent:main:aa:c1", chatKind: "helper" },
    expected: false,
  },
  {
    label: "detached subagent",
    row: { sessionKey: "agent:main:subagent:u5", depth: 0, leadKey: null, chatKind: "chat" },
    expected: false,
  },
  {
    label: "bare subagent key",
    row: { sessionKey: "subagent:u6", depth: 0, leadKey: null, chatKind: "chat" },
    expected: false,
  },
  {
    label: "A2A agent key",
    row: { sessionKey: "agent:main:a2a:digest1", depth: 0, leadKey: null, chatKind: "chat" },
    expected: false,
  },
  {
    label: "bare A2A key",
    row: { sessionKey: "a2a:digest2", depth: 0, leadKey: null, chatKind: "chat" },
    expected: false,
  },
  {
    label: "depth > 0 on plain chat key",
    row: { sessionKey: "agent:main:aa:child1", depth: 1, leadKey: null, chatKind: "chat" },
    expected: false,
  },
  {
    label: "leadKey set on plain chat key",
    row: { sessionKey: "agent:main:aa:child2", depth: 0, leadKey: "agent:main:aa:c1", chatKind: "chat" },
    expected: false,
  },
  {
    label: "scheduled cron key",
    row: { sessionKey: "agent:main:cron:nightly:run:1", depth: 0, leadKey: null, chatKind: "scheduled" },
    expected: false,
  },
  {
    label: "scheduled cron key before chatKind update",
    row: { sessionKey: "agent:main:cron:nightly:run:2", depth: 0, leadKey: null, chatKind: "chat" },
    expected: false,
  },
  {
    label: "bare cron key",
    row: { sessionKey: "cron:nightly", depth: 0, leadKey: null, chatKind: "chat" },
    expected: false,
  },
  {
    label: "flowdown run key",
    row: { sessionKey: "agent:main:flowdown:run-1", depth: 0, leadKey: null, chatKind: "flow" },
    expected: false,
  },
  {
    label: "bare flowdown key",
    row: { sessionKey: "flowdown:run-2", depth: 0, leadKey: null, chatKind: "chat" },
    expected: false,
  },
  {
    label: "API passthrough key",
    row: { sessionKey: "agent:passthrough:ext:client-1", depth: 0, leadKey: null, chatKind: "api" },
    expected: false,
  },
  {
    label: "API passthrough key before chatKind update",
    row: { sessionKey: "agent:passthrough:ext:client-2", depth: 0, leadKey: null, chatKind: "chat" },
    expected: false,
  },
  {
    label: "explicit api chatKind on plain key",
    row: { sessionKey: "agent:main:aa:api-row", depth: 0, leadKey: null, chatKind: "api" },
    expected: false,
  },
  {
    label: "explicit scheduled chatKind on plain key",
    row: { sessionKey: "agent:main:aa:sched-row", depth: 0, leadKey: null, chatKind: "scheduled" },
    expected: false,
  },
  {
    label: "explicit helper chatKind on plain key",
    row: { sessionKey: "agent:main:aa:helper-row", depth: 0, leadKey: null, chatKind: "helper" },
    expected: false,
  },
];

describe("unread-eligibility shared TS and SQL predicate", () => {
  it("rejects empty or blank keys", () => {
    expect(isUnreadEligibleSession({ sessionKey: "" })).toBe(false);
    expect(isUnreadEligibleSession({ sessionKey: "   " })).toBe(false);
    expect(isUnreadEligibleSession({ sessionKey: null })).toBe(false);
    expect(isUnreadEligibleSession({ sessionKey: undefined })).toBe(false);
  });

  it("matches between TS isUnreadEligibleSession and SQL unreadEligibleSessionSql across every session shape", () => {
    const db = new DatabaseSync(":memory:");
    migratePlayerOneDb(db);
    const insert = db.prepare(
      `INSERT INTO session_index (sessionKey, sessionId, agentId, depth, leadKey, chatKind, createdAt, updatedAt)
       VALUES (?, ?, 'main', ?, ?, ?, '2026-12-14T00:00:00.000Z', '2026-12-14T00:00:00.000Z')`,
    );
    const check = db.prepare(
      `SELECT COUNT(*) AS cnt FROM session_index WHERE sessionKey = ? AND ${unreadEligibleSessionSql("session_index")}`,
    );

    for (const [idx, testCase] of CASES.entries()) {
      const { sessionKey, depth = 0, leadKey = null, chatKind = "chat" } = testCase.row;
      expect(isUnreadEligibleSession(testCase.row), `TS mismatch for ${testCase.label}`).toBe(testCase.expected);
      insert.run(sessionKey!, `sid-${idx}`, depth ?? 0, leadKey ?? null, chatKind ?? "chat");
      const sqlRow = check.get(sessionKey!) as { cnt: number };
      expect(sqlRow.cnt === 1, `SQL mismatch for ${testCase.label}`).toBe(testCase.expected);
    }
    db.close();
  });
});
