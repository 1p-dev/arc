import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  sessionIndexCount,
  sessionIndexGet,
  sessionIndexList,
  sessionIndexOnMessage,
  sessionIndexOnStart,
} from "../chat-catalog/session-index.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { indexTranscriptMessage } from "./session-index-message.js";

const silentLogger = { warn: () => {} };

beforeEach(() => {
  setPlayerOneDbPathForTests(":memory:");
});

afterEach(() => {
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
});

describe("T-1214 part 1b: worker and non-chat replies never become unread", () => {
  it("marks a top-level operator chat reply unread while leaving worker and automation replies read", () => {
    const operatorChat = "agent:main:aa:op-chat-1";
    const acpChat = "agent:arc-coder:acp:worker-1";
    const subagentAttached = "agent:main:subagent:helper-1";
    const subagentDetached = "agent:main:subagent:helper-2";
    const a2aChat = "agent:main:a2a:peer-1";
    const childWithLead = "agent:main:aa:spawned-child";
    const cronChat = "agent:main:cron:nightly:run:1";
    const apiChat = "agent:passthrough:ext:client-1";
    const flowChat = "agent:main:flowdown:run-1";

    sessionIndexOnStart({ sessionKey: operatorChat, sessionId: "s-op", agentId: "main" });
    sessionIndexOnStart({
      sessionKey: acpChat,
      sessionId: "s-acp",
      agentId: "arc-coder",
      harnessMode: "persistent",
    });
    sessionIndexOnStart({
      sessionKey: subagentAttached,
      sessionId: "s-sub1",
      agentId: "main",
      lineage: { leadKey: operatorChat, rootKey: operatorChat, depth: 1 },
    });
    sessionIndexOnStart({
      sessionKey: subagentDetached,
      sessionId: "s-sub2",
      agentId: "main",
      lineage: { leadKey: null, rootKey: subagentDetached, depth: 0 },
    });
    sessionIndexOnStart({ sessionKey: a2aChat, sessionId: "s-a2a", agentId: "main" });
    sessionIndexOnStart({
      sessionKey: childWithLead,
      sessionId: "s-child",
      agentId: "main",
      lineage: { leadKey: operatorChat, rootKey: operatorChat, depth: 0 },
    });
    // Explicitly stamp leadKey on a plain chat row to verify lineage guard independent of key shape.
    getPlayerOneDb()
      .prepare("UPDATE session_index SET leadKey = ? WHERE sessionKey = ?")
      .run(operatorChat, childWithLead);
    sessionIndexOnStart({ sessionKey: cronChat, sessionId: "s-cron", agentId: "main" });
    sessionIndexOnStart({ sessionKey: apiChat, sessionId: "s-api", agentId: "passthrough" });
    sessionIndexOnStart({ sessionKey: flowChat, sessionId: "s-flow", agentId: "main" });

    // Deliver assistant replies through the real transcript indexer.
    for (const key of [
      operatorChat,
      acpChat,
      subagentAttached,
      subagentDetached,
      a2aChat,
      childWithLead,
      cronChat,
      apiChat,
      flowChat,
    ]) {
      indexTranscriptMessage({
        sessionKey: key,
        message: { role: "assistant", content: "Reply text" },
        logger: silentLogger,
        source: "test",
      });
    }

    // Also exercise sessionIndexOnMessage directly with unread: true (the append path's target).
    sessionIndexOnMessage({ sessionKey: operatorChat, text: "Second reply", role: "assistant", unread: true });
    sessionIndexOnMessage({ sessionKey: acpChat, text: "Second ACP reply", role: "assistant", unread: true });
    sessionIndexOnMessage({ sessionKey: childWithLead, text: "Second child reply", role: "assistant", unread: true });
    sessionIndexOnMessage({ sessionKey: cronChat, text: "Second cron reply", role: "assistant", unread: true });
    sessionIndexOnMessage({ sessionKey: apiChat, text: "Second API reply", role: "assistant", unread: true });

    // Top-level operator chat becomes unread and increments cleanly.
    expect(sessionIndexGet(operatorChat)).toMatchObject({
      unread: true,
      unreadAgentCount: 2,
    });

    // Every worker / non-chat session stays read (0 unread), while still recording its messages.
    for (const key of [
      acpChat,
      subagentAttached,
      subagentDetached,
      a2aChat,
      childWithLead,
      cronChat,
      apiChat,
      flowChat,
    ]) {
      expect(sessionIndexGet(key), `expected ${key} to stay read`).toMatchObject({
        unread: false,
        unreadAgentCount: 0,
      });
    }

    // Unfiltered session_index.list({ unread: true, isArchived: false }) — what Sidekick Mobile reads —
    // sees only the top-level operator chat.
    expect(sessionIndexCount({ unread: true, isArchived: false })).toBe(1);
    expect(sessionIndexList({ unread: true, isArchived: false }).map((row) => row.sessionKey)).toEqual([operatorChat]);
  });
});
