import type { SQLInputValue } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sessionIndexSetLineage } from "../chat-catalog/session-index.js";
import { importChats } from "../chat-catalog/store.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { setSessionProjectId } from "../projects/store.js";
import { DEFAULT_PROJECT_ID } from "../projects/types.js";
import { CHAT_TRASH_TYPE } from "../trash/types.js";
import { readAgentCounts, withAgentCounts } from "./agent-count.js";

const OTHER_PROJECT = "cdb9f4d5-13ee-4c6d-8cd1-33676e4bf37f";
const NOW = Date.UTC(2026, 10, 2, 12);
const HOUR = 60 * 60 * 1000;
const LEAD = "agent:main:aa:lead";

type Options = { hoursAgo?: number; under?: string; root?: string; depth?: number; messages?: number };

function chat(sessionKey: string, options: Options = {}): string {
  const at = new Date(NOW - (options.hoursAgo ?? 1) * HOUR).toISOString();
  const agentId = sessionKey.split(":")[1];
  const messageCount = options.messages ?? 2;
  importChats([
    { sessionKey, sessionId: `${sessionKey}-id`, agentId, messageCount, lastTextAt: at, createdAt: at, updatedAt: at },
  ]);
  const leadKey = options.under ?? null;
  const depth = options.depth ?? (leadKey ? 1 : 0);
  sessionIndexSetLineage(sessionKey, { leadKey, rootKey: options.root ?? leadKey ?? sessionKey, depth });
  return sessionKey;
}

const helper = (agentId: string, name: string, options: Options = {}) =>
  chat(`agent:${agentId}:subagent:${name}`, { under: LEAD, ...options });

const count = (atWork: string[] = [], keys = [LEAD]) => readAgentCounts(keys, { atWork, nowMs: NOW });

function setColumn(sessionKey: string, assignment: string): void {
  getPlayerOneDb().prepare(`UPDATE session_index SET ${assignment} WHERE sessionKey = ?`).run(sessionKey);
}

beforeEach(() => {
  setPlayerOneDbPathForTests(":memory:");
  const at = new Date(NOW).toISOString();
  getPlayerOneDb()
    .prepare("INSERT OR IGNORE INTO projects (id, name, created_at, updated_at) VALUES (?, 'Other', ?, ?)")
    .run(OTHER_PROJECT, at, at);
  chat(LEAD);
});

afterEach(() => {
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
});

describe("readAgentCounts", () => {
  it("counts agents and not chats, the chat's own agent among them once", () => {
    helper("coder", "a");
    helper("coder", "b");
    helper("writer", "c");
    expect(count().get(LEAD)).toBe(3);
    helper("main", "d");
    expect(count().get(LEAD)).toBe(3);
  });

  it("says nothing for a chat with its own agent alone", () => {
    expect(count().size).toBe(0);
    helper("main", "own");
    expect(count().size).toBe(0);
  });

  it("counts a helper of the last day, and an older one only while it is at work", () => {
    helper("coder", "recent", { hoursAgo: 23 });
    const old = helper("writer", "old", { hoursAgo: 25 });
    expect(count().get(LEAD)).toBe(2);
    expect(count([old]).get(LEAD)).toBe(3);
  });

  it("counts direct helpers only, and gives each chat of the page its own number", () => {
    const direct = helper("coder", "direct");
    chat("agent:writer:subagent:below", { under: direct, root: LEAD, depth: 2 });
    const alone = chat("agent:main:aa:alone");
    expect(count([], [LEAD, direct, alone, "agent:main:aa:never-was"])).toEqual(
      new Map([
        [LEAD, 2],
        [direct, 2],
      ]),
    );
  });

  it("leaves out helpers the list would not show, also while they are at work", () => {
    const hidden = [
      helper("a1", "archived"),
      helper("a2", "deleted"),
      helper("a3", "trashed"),
      helper("a4", "elsewhere"),
      helper("a5", "empty", { messages: 0 }),
      chat("agent:a6:cron:job", { under: LEAD }),
    ];
    setColumn(hidden[0], "isArchived = 1");
    setColumn(hidden[1], "deletedAt = '2026-11-02T00:00:00.000Z'");
    getPlayerOneDb()
      .prepare(
        `INSERT INTO trash_index (entityType, entityKey, projectId, deletedAt, snapshotVersion, snapshotJson)
         VALUES (?, ?, ?, '2026-11-02T00:00:00.000Z', 1, ?)`,
      )
      .run(CHAT_TRASH_TYPE, hidden[2], DEFAULT_PROJECT_ID, JSON.stringify({ currentSessionId: `${hidden[2]}-id` }));
    setSessionProjectId(hidden[3], OTHER_PROJECT);
    expect(count(hidden).size).toBe(0);
  });

  it.each([false, true])("reads the helpers of the page's chats only (analyze=%s)", (analyze) => {
    for (let index = 0; index < 200; index += 1) {
      chat(`agent:main:aa:other-${index}`);
    }
    helper("coder", "a");
    const real = getPlayerOneDb();
    if (analyze) {
      real.exec("ANALYZE");
    }
    const plans: string[][] = [];
    const recording = new Proxy(real, {
      get: (target, property) =>
        property === "prepare"
          ? (sql: string) => ({
              all: (...values: SQLInputValue[]) => {
                const plan = target.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...values) as Array<{ detail: string }>;
                plans.push(plan.map((row) => row.detail));
                return target.prepare(sql).all(...values);
              },
            })
          : (Reflect.get(target, property, target) as unknown),
    });
    expect(readAgentCounts([LEAD], { atWork: [], nowMs: NOW }, recording).get(LEAD)).toBe(2);
    expect(plans).toHaveLength(1);
    expect(plans[0].filter((detail) => /^(SCAN|SEARCH) (lead|chat)\b/.test(detail))).toEqual([
      expect.stringMatching(/^SEARCH lead .*\(sessionKey=\?\)/),
      expect.stringMatching(/^SEARCH chat USING INDEX idx_session_index_root_lead \(rootKey=\? AND leadKey=\?\)/),
    ]);
  });
});

describe("withAgentCounts", () => {
  it("puts the number on every row, null for a chat with one agent", () => {
    const rows = [{ sessionKey: "a" }, { sessionKey: "b" }];
    const counted = withAgentCounts(rows, new Map([["a", 3]]));
    expect(counted).toEqual([
      { sessionKey: "a", agentCount: 3 },
      { sessionKey: "b", agentCount: null },
    ]);
  });
});
