import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closeChatCatalogDbForTests, getChatCatalogDb, setChatCatalogDbPathForTests } from "../chat-catalog/store.js";
import { type ChatKind, chatKindSqlCase, deriveChatKind, isTeamExcludedKind } from "./session-kind.js";
import { isTeamExcludedSessionKey } from "./session-lineage.js";

/**
 * Every key shape a tenant actually holds, and what each one is.
 *
 * This table is the specification. The two things asserted against it are the
 * TypeScript derivation and the SQL the backfill runs, because those are two
 * implementations of one rule and a tenant's chats are misclassified silently
 * if they ever disagree.
 */
const CASES: Array<{ key: string; depth: number; kind: ChatKind; why: string; harness?: string | null }> = [
  { key: "agent:main:chat:abc", depth: 0, kind: "chat", why: "a person's chat" },
  { key: "agent:main:main", depth: 0, kind: "chat", why: "the agent's main chat" },
  { key: "agent:codex:sess-12", depth: 0, kind: "chat", why: "a plain session key" },

  { key: "agent:main:subagent:job-1", depth: 1, kind: "helper", why: "a job worker" },
  { key: "agent:main:subagent:a2a-1", depth: 1, kind: "helper", why: "a teammate" },
  { key: "agent:main:acp:child-1", depth: 1, kind: "helper", why: "an ACP child" },
  { key: "agent:claude:acp:one-shot", depth: 1, harness: "oneshot", kind: "helper", why: "a one-shot harness task" },
  {
    key: "agent:claude:acp:typed-into",
    depth: 1,
    harness: "persistent",
    kind: "chat",
    why: "a harness chat the operator can type into",
  },
  { key: "agent:codex:acp:typed-into", depth: 2, harness: "persistent", kind: "chat", why: "at any depth" },
  { key: "acp:bare-key", depth: 1, harness: "persistent", kind: "chat", why: "a bare ACP key" },
  // The mode is read for an ACP key only.
  { key: "agent:main:subagent:x", depth: 1, harness: "persistent", kind: "helper", why: "not a harness chat" },
  { key: "agent:main:cron:nightly:run:x", depth: 1, harness: "persistent", kind: "scheduled", why: "kind wins" },
  { key: "agent:main:subagent:x", depth: 2, kind: "helper", why: "a helper's helper" },
  // Lineage lives on the row, not in the key: the same key at depth 0 is a chat.
  { key: "agent:main:subagent:x", depth: 0, kind: "chat", why: "no lineage known yet" },

  { key: "agent:main:cron:nightly:run:abc", depth: 0, kind: "scheduled", why: "a cron run" },
  { key: "agent:main:cron:nightly", depth: 0, kind: "scheduled", why: "a cron job's own chat" },
  { key: "agent:main:cron:nightly:run:x", depth: 3, kind: "scheduled", why: "depth cannot promote it" },

  { key: "agent:main:flowdown:run-1", depth: 0, kind: "flow", why: "a flow run" },
  { key: "agent:main:flowdown:run-2", depth: 2, kind: "flow", why: "depth cannot promote it" },

  { key: "agent:passthrough:openai:x", depth: 0, kind: "api", why: "Fold file summaries" },
  { key: "agent:passthrough:auto-title:x", depth: 0, kind: "api", why: "the chat auto-titler" },
  { key: "agent:passthrough:test:x", depth: 0, kind: "api", why: "a provider probe" },
  { key: "agent:passthrough:flow-runtime:x", depth: 0, kind: "api", why: "the flow runtime" },
  // The operator's own passthrough chats are ordinary chats, not infrastructure.
  { key: "agent:passthrough:aa:my-chat", depth: 0, kind: "chat", why: "an operator chat" },
  { key: "agent:passthrough:aa:my-chat", depth: 1, kind: "helper", why: "an operator chat's helper" },
];

let directory = "";

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "player-one-session-kind-"));
  setChatCatalogDbPathForTests(join(directory, "1p.db"));
});

afterEach(() => {
  closeChatCatalogDbForTests();
  setChatCatalogDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

describe("deriveChatKind", () => {
  for (const testCase of CASES) {
    it(`reads ${testCase.key} at depth ${testCase.depth} as ${testCase.kind} (${testCase.why})`, () => {
      expect(deriveChatKind(testCase.key, testCase.depth, testCase.harness)).toBe(testCase.kind);
    });
  }

  it("reads a chat-shaped key with no lineage as a chat, not a helper", () => {
    expect(deriveChatKind("agent:main:subagent:x")).toBe("chat");
  });

  it("answers for an empty key rather than throwing", () => {
    expect(deriveChatKind("")).toBe("chat");
    expect(deriveChatKind(null)).toBe("chat");
  });
});

describe("the SQL derivation agrees with the TypeScript one", () => {
  it("classifies every key shape identically", () => {
    // Two implementations of one rule. If this ever fails, a tenant's chats are
    // being misclassified by whichever path was changed without the other.
    const db = getChatCatalogDb();
    const sql = chatKindSqlCase("k", "d", "m");
    const rows = CASES.map((testCase, index) => {
      const row = db
        .prepare(`SELECT ${sql} AS kind FROM (SELECT ? AS k, ? AS d, ? AS m)`)
        .get(testCase.key, testCase.depth, testCase.harness ?? null) as { kind?: string } | undefined;
      return {
        index,
        key: testCase.key,
        depth: testCase.depth,
        sql: row?.kind,
        ts: deriveChatKind(testCase.key, testCase.depth, testCase.harness),
      };
    });
    const disagreements = rows.filter((row) => row.sql !== row.ts);
    expect(disagreements).toEqual([]);
  });
});

describe("team exclusion rides the same derivation", () => {
  it("excludes exactly the three kinds with no spawning chat", () => {
    expect(isTeamExcludedKind("scheduled")).toBe(true);
    expect(isTeamExcludedKind("flow")).toBe(true);
    expect(isTeamExcludedKind("api")).toBe(true);
    expect(isTeamExcludedKind("chat")).toBe(false);
    expect(isTeamExcludedKind("helper")).toBe(false);
  });

  it("agrees with the key-level rule for every shape in the table", () => {
    for (const testCase of CASES) {
      expect(isTeamExcludedSessionKey(testCase.key)).toBe(
        isTeamExcludedKind(deriveChatKind(testCase.key, testCase.depth)),
      );
    }
  });
});
