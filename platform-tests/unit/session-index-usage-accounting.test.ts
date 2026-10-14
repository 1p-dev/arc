import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as nodeFs from "node:fs";
import * as nodeOs from "node:os";
import * as nodePath from "node:path";
import {
  closeChatCatalogDbForTests,
  getChatCatalogDb,
  setChatCatalogDbPathForTests,
} from "player-one/plugin-sdk/chat-catalog";

import {
  SESSION_USAGE_SCHEMA_VERSION,
  sessionIndexAddTokens,
  sessionIndexGetUsage,
  sessionIndexOnCompaction,
  sessionIndexOnStart,
} from "../../runtime/src/chat-catalog/session-index.js";

let tmpDir: string;

beforeEach(() => {
  tmpDir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "session-usage-"));
  setChatCatalogDbPathForTests(nodePath.join(tmpDir, "1p.db"));
});

afterEach(() => {
  closeChatCatalogDbForTests();
  setChatCatalogDbPathForTests(null);
  try {
    nodeFs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {}
});

function insertLegacy(sessionKey: string, sessionId: string): void {
  getChatCatalogDb()
    .prepare(
      `INSERT INTO session_index (sessionKey, sessionId, agentId, createdAt, updatedAt)
       VALUES (?, ?, 'main', ?, ?)`,
    )
    .run(sessionKey, sessionId, "2026-07-15T00:00:00.000Z", "2026-07-15T00:00:00.000Z");
}

describe("version-gated session usage accounting", () => {
  it("keeps legacy and unversioned session_start rows unsupported", () => {
    const sessionKey = "agent:main:aa:legacy-usage";
    insertLegacy(sessionKey, "legacy-session");

    expect(
      sessionIndexAddTokens({
        sessionKey,
        sessionId: "legacy-session",
        input: 12,
        output: 3,
        cacheRead: 90,
        cacheWrite: 5,
        lastTurnPromptTokens: 107,
      }),
    ).toBe(true);
    expect(sessionIndexGetUsage(sessionKey)).toMatchObject({
      usageSchemaVersion: 0,
      inputTokens: 12,
      lastTurnPromptTokens: 107,
      lastTurnInputTokens: 0,
      sinceCompactionInputTokens: 0,
      sinceCompactionTurnCount: 0,
    });

    sessionIndexOnStart({
      sessionKey,
      sessionId: "unversioned-new-session",
      agentId: "main",
    });
    expect(sessionIndexGetUsage(sessionKey)?.usageSchemaVersion).toBe(0);

    sessionIndexOnStart({
      sessionKey,
      sessionId: "future-version-session",
      agentId: "main",
      playerOneSessionVersion: 2,
    });
    expect(sessionIndexGetUsage(sessionKey)?.usageSchemaVersion).toBe(0);

    sessionIndexOnStart({
      sessionKey,
      sessionId: "versioned-new-session",
      agentId: "main",
      playerOneSessionVersion: 1,
    });
    expect(sessionIndexGetUsage(sessionKey)).toMatchObject({
      sessionId: "versioned-new-session",
      usageSchemaVersion: SESSION_USAGE_SCHEMA_VERSION,
      lastTurnInputTokens: 0,
      sinceCompactionInputTokens: 0,
      sinceCompactionTurnCount: 0,
    });

    const provisionalKey = "agent:main:aa:provisional-usage";
    insertLegacy(provisionalKey, "same-session");
    sessionIndexOnStart({
      sessionKey: provisionalKey,
      sessionId: "same-session",
      agentId: "main",
      playerOneSessionVersion: 1,
    });
    expect(sessionIndexGetUsage(provisionalKey)?.usageSchemaVersion).toBe(
      SESSION_USAGE_SCHEMA_VERSION,
    );
  });

  it("replaces the last reply, accumulates the compaction segment, and rejects stale sessions", () => {
    const sessionKey = "agent:main:aa:tracked-usage";
    sessionIndexOnStart({
      sessionKey,
      sessionId: "session-1",
      agentId: "main",
      playerOneSessionVersion: 1,
    });

    expect(
      sessionIndexAddTokens({
        sessionKey,
        sessionId: "session-1",
        input: 100,
        output: 20,
        cacheRead: 900,
        cacheWrite: 10,
        lastTurnPromptTokens: 1_010,
      }),
    ).toBe(true);
    expect(
      sessionIndexAddTokens({
        sessionKey,
        sessionId: "session-1",
        input: 200,
        output: 30,
        cacheRead: 800,
        cacheWrite: 5,
        lastTurnPromptTokens: 1_005,
      }),
    ).toBe(true);

    expect(sessionIndexGetUsage(sessionKey)).toMatchObject({
      inputTokens: 300,
      lastTurnPromptTokens: 1_005,
      lastTurnInputTokens: 200,
      lastTurnOutputTokens: 30,
      lastTurnCacheReadTokens: 800,
      lastTurnCacheWriteTokens: 5,
      sinceCompactionInputTokens: 300,
      sinceCompactionOutputTokens: 50,
      sinceCompactionCacheReadTokens: 1_700,
      sinceCompactionCacheWriteTokens: 15,
      sinceCompactionTurnCount: 2,
    });

    sessionIndexOnStart({
      sessionKey,
      sessionId: "session-1",
      agentId: "main",
    });
    expect(sessionIndexGetUsage(sessionKey)).toMatchObject({
      usageSchemaVersion: SESSION_USAGE_SCHEMA_VERSION,
      lastTurnInputTokens: 200,
      sinceCompactionInputTokens: 300,
      sinceCompactionTurnCount: 2,
    });

    expect(
      sessionIndexAddTokens({
        sessionKey,
        sessionId: "stale-session",
        input: 9_999,
        output: 9_999,
        cacheRead: 9_999,
      }),
    ).toBe(false);
    expect(sessionIndexGetUsage(sessionKey)).toMatchObject({
      inputTokens: 300,
      sinceCompactionInputTokens: 300,
      sinceCompactionTurnCount: 2,
    });

    getChatCatalogDb()
      .prepare(
        "UPDATE session_index SET contextProjectionSource = 'transcript-path' WHERE sessionKey = ?",
      )
      .run(sessionKey);

    sessionIndexOnStart({
      sessionKey,
      sessionId: "session-2",
      agentId: "main",
      playerOneSessionVersion: 1,
    });
    expect(sessionIndexGetUsage(sessionKey)).toMatchObject({
      sessionId: "session-2",
      inputTokens: 300,
      lastTurnPromptTokens: 0,
      contextProjectionSource: null,
      lastTurnInputTokens: 0,
      sinceCompactionInputTokens: 0,
      sinceCompactionTurnCount: 0,
    });
  });

  it("resets supported segments with or without a post-compaction prompt size", () => {
    const sessionKey = "agent:main:aa:compacted-usage";
    sessionIndexOnStart({
      sessionKey,
      sessionId: "session-1",
      agentId: "main",
      playerOneSessionVersion: 1,
    });
    sessionIndexAddTokens({
      sessionKey,
      sessionId: "session-1",
      input: 50,
      output: 10,
      cacheRead: 450,
      lastTurnPromptTokens: 500,
    });

    expect(sessionIndexOnCompaction(sessionKey)).toBe(true);
    expect(sessionIndexGetUsage(sessionKey)).toMatchObject({
      lastTurnPromptTokens: 500,
      contextProjectionSource: null,
      lastTurnInputTokens: 0,
      lastTurnCacheReadTokens: 0,
      sinceCompactionInputTokens: 0,
      sinceCompactionCacheReadTokens: 0,
      sinceCompactionTurnCount: 0,
    });

    sessionIndexAddTokens({
      sessionKey,
      sessionId: "session-1",
      input: 7,
      output: 2,
      cacheRead: 93,
      lastTurnPromptTokens: 100,
    });
    expect(sessionIndexOnCompaction(sessionKey, 42)).toBe(true);
    expect(sessionIndexGetUsage(sessionKey)).toMatchObject({
      lastTurnPromptTokens: 42,
      contextProjectionSource: "compaction",
      lastTurnInputTokens: 0,
      sinceCompactionInputTokens: 0,
      sinceCompactionTurnCount: 0,
    });

    sessionIndexAddTokens({
      sessionKey,
      sessionId: "session-1",
      input: 3,
      output: 1,
      cacheRead: 47,
    });
    expect(sessionIndexGetUsage(sessionKey)).toMatchObject({
      lastTurnPromptTokens: 42,
      contextProjectionSource: null,
    });

    const legacyKey = "agent:main:aa:legacy-compaction";
    insertLegacy(legacyKey, "legacy-session");
    sessionIndexAddTokens({
      sessionKey: legacyKey,
      sessionId: "legacy-session",
      input: 9,
      output: 1,
      lastTurnPromptTokens: 9,
    });
    getChatCatalogDb()
      .prepare(
        "UPDATE session_index SET contextProjectionSource = 'transcript-path' WHERE sessionKey = ?",
      )
      .run(legacyKey);
    expect(sessionIndexOnCompaction(legacyKey)).toBe(true);
    expect(sessionIndexGetUsage(legacyKey)?.contextProjectionSource).toBeNull();
    expect(sessionIndexOnCompaction(legacyKey, 4)).toBe(true);
    expect(sessionIndexGetUsage(legacyKey)).toMatchObject({
      usageSchemaVersion: 0,
      lastTurnPromptTokens: 4,
      contextProjectionSource: "compaction",
      lastTurnInputTokens: 0,
      sinceCompactionTurnCount: 0,
    });
  });
});
