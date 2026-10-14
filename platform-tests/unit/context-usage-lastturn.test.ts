import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as nodeFs from "node:fs";
import * as nodeOs from "node:os";
import * as nodePath from "node:path";
import {
  closeChatCatalogDbForTests,
  getChatCatalogDb,
  setChatCatalogDbPathForTests,
} from "player-one/plugin-sdk/chat-catalog";

// getSessionContextUsage pulls the model/window from loadSessionMeta (which
// reads the session store). Stub it so the test only exercises the index-row
// token maths + the over-window guard, with a fixed 1M window.
vi.mock("../../runtime/src/sessions/session-files.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  loadSessionMeta: vi.fn(async () => ({
    model: "claude-opus-4-8",
    modelProvider: "anthropic",
    contextTokens: 1_000_000,
  })),
}));

import { closeOrchestrationDb as closeDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../runtime/src/player-one-db/orchestration-store.js";
import {
  getSessionContextUsage,
  recordSessionCompactionPolicy,
} from "../../runtime/src/sessions/context-usage.js";
import { derivePromptTokensFromRawUsage } from "../../runtime/src/sessions/last-call-usage.js";
import { loadSessionMeta } from "../../runtime/src/sessions/session-files.js";

let tmpDir: string;

beforeEach(() => {
  tmpDir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "ctx-usage-"));
  setDbPathForTests(nodePath.join(tmpDir, "orchestration.db"));
  setChatCatalogDbPathForTests(nodePath.join(tmpDir, "1p.db"));
  vi.mocked(loadSessionMeta).mockResolvedValue({
    sessionId: "sid",
    updatedAt: 1_787_000_000_000,
    model: "claude-opus-4-8",
    modelProvider: "anthropic",
    contextTokens: 1_000_000,
  });
});

afterEach(() => {
  closeChatCatalogDbForTests();
  setChatCatalogDbPathForTests(null);
  closeDb();
  setDbPathForTests(null);
  try {
    nodeFs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {}
});

function insertRow(params: {
  sessionKey: string;
  inputTokens: number;
  lastTurnPromptTokens: number;
  contextProjectionSource?: "transcript-path" | "compaction";
  tracked?: {
    lastTurn: { input: number; output: number; cacheRead: number; cacheWrite: number };
    sinceCompaction: {
      input: number;
      output: number;
      cacheRead: number;
      cacheWrite: number;
      turnCount: number;
    };
  };
}) {
  getChatCatalogDb()
    .prepare(
      `INSERT INTO session_index
         (sessionKey, sessionId, agentId, messageCount, createdAt, updatedAt, inputTokens,
          lastTurnPromptTokens, contextProjectionSource)
       VALUES (?, 'sid', 'main', 10, ?, ?, ?, ?, ?)`,
    )
    .run(
      params.sessionKey,
      "2026-06-22T00:00:00.000Z",
      "2026-06-22T00:00:00.000Z",
      params.inputTokens,
      params.lastTurnPromptTokens,
      params.contextProjectionSource ?? null,
    );
  if (params.tracked) {
    getChatCatalogDb()
      .prepare(
        `UPDATE session_index SET
           usageSchemaVersion = 1,
           lastTurnInputTokens = ?,
           lastTurnOutputTokens = ?,
           lastTurnCacheReadTokens = ?,
           lastTurnCacheWriteTokens = ?,
           sinceCompactionInputTokens = ?,
           sinceCompactionOutputTokens = ?,
           sinceCompactionCacheReadTokens = ?,
           sinceCompactionCacheWriteTokens = ?,
           sinceCompactionTurnCount = ?
         WHERE sessionKey = ?`,
      )
      .run(
        params.tracked.lastTurn.input,
        params.tracked.lastTurn.output,
        params.tracked.lastTurn.cacheRead,
        params.tracked.lastTurn.cacheWrite,
        params.tracked.sinceCompaction.input,
        params.tracked.sinceCompaction.output,
        params.tracked.sinceCompaction.cacheRead,
        params.tracked.sinceCompaction.cacheWrite,
        params.tracked.sinceCompaction.turnCount,
        params.sessionKey,
      );
  }
}

describe("getSessionContextUsage over-window guard", () => {
  // The live tenant-1a2b3c4e bug: a multi-call turn stored a cache-summed
  // lastTurnPromptTokens (1,068,381) that exceeds the 1M window. The gauge must
  // NOT fall back to min(cumulative, window) = 100% ("1M/1M"); it must report
  // "unknown" and let the next turn self-heal the row.
  it("returns unknown (not a false 100%) when lastTurn exceeds the window", async () => {
    insertRow({
      sessionKey: "agent:main:aa:over-window",
      inputTokens: 2_243_210,
      lastTurnPromptTokens: 1_068_381,
    });

    const usage = await getSessionContextUsage("agent:main:aa:over-window");
    expect(usage).not.toBeNull();
    expect(usage!.source).toBe("none");
    expect(usage!.effective).toBe(0);
    expect(usage!.pct).toBeNull();
    expect(usage!.bucket).toBe("unknown");
    // It must NOT have substituted the cumulative figure capped at the window.
    expect(usage!.pct).not.toBe(100);
  });

  it("reports the true ~36% when lastTurn is the real last-call size", async () => {
    insertRow({
      sessionKey: "agent:main:aa:healthy",
      inputTokens: 2_243_210,
      lastTurnPromptTokens: 357_075, // final sub-call only
    });

    const usage = await getSessionContextUsage("agent:main:aa:healthy");
    expect(usage!.source).toBe("last-turn");
    expect(usage!.effective).toBe(357_075);
    expect(usage!.pct).toBeCloseTo(35.7, 1);
    expect(usage!.bucket).toBe("ok");
  });

  it("trusts an explicit transcript-path projection above the selected model window", async () => {
    insertRow({
      sessionKey: "agent:main:aa:rewound-over-window",
      inputTokens: 2_243_210,
      lastTurnPromptTokens: 1_068_381,
      contextProjectionSource: "transcript-path",
    });

    const usage = await getSessionContextUsage("agent:main:aa:rewound-over-window");
    expect(usage).toMatchObject({
      source: "last-turn",
      effective: 1_068_381,
      pct: 100,
      bucket: "very-full",
    });
  });

  it("treats an explicit zero projection as a known empty context", async () => {
    insertRow({
      sessionKey: "agent:main:aa:rewound-empty",
      inputTokens: 2_243_210,
      lastTurnPromptTokens: 0,
      contextProjectionSource: "transcript-path",
    });

    const usage = await getSessionContextUsage("agent:main:aa:rewound-empty");
    expect(usage).toMatchObject({
      source: "last-turn",
      effective: 0,
      pct: 0,
      bucket: "ok",
    });
  });

  it("still uses cumulative-capped when there is NO per-turn figure at all", async () => {
    // Pre-#82 row (no per-turn tracking). The cumulative fallback is preserved
    // for this genuine "no last-turn data" case only.
    insertRow({
      sessionKey: "agent:main:aa:legacy",
      inputTokens: 2_243_210,
      lastTurnPromptTokens: 0,
    });

    const usage = await getSessionContextUsage("agent:main:aa:legacy");
    expect(usage!.source).toBe("cumulative-capped");
    expect(usage!.effective).toBe(1_000_000);
    expect(usage!.pct).toBe(100);
    expect(usage!.tokenUsage).toEqual({ supported: false, schemaVersion: 0 });
  });
});

describe("getSessionContextUsage detailed token accounting", () => {
  it("returns derived last-reply and since-compaction totals for v1 sessions", async () => {
    insertRow({
      sessionKey: "agent:main:aa:tracked",
      inputTokens: 400,
      lastTurnPromptTokens: 357_075,
      tracked: {
        lastTurn: { input: 2, output: 331, cacheRead: 356_323, cacheWrite: 750 },
        sinceCompaction: {
          input: 102,
          output: 531,
          cacheRead: 456_323,
          cacheWrite: 950,
          turnCount: 3,
        },
      },
    });

    const usage = await getSessionContextUsage("agent:main:aa:tracked");
    expect(usage?.tokenUsage).toEqual({
      supported: true,
      schemaVersion: 1,
      lastTurn: {
        input: 2,
        output: 331,
        cacheRead: 356_323,
        cacheWrite: 750,
        prompt: 357_075,
        total: 357_406,
      },
      sinceCompaction: {
        input: 102,
        output: 531,
        cacheRead: 456_323,
        cacheWrite: 950,
        prompt: 457_375,
        total: 457_906,
        turnCount: 3,
      },
    });
    expect(usage?.lastTurnPromptTokens).toBe(357_075);
  });
});

describe("getSessionContextUsage resolved compaction policy", () => {
  it("keeps a fake model's real 32k window separate from its lower boundaries", async () => {
    insertRow({
      sessionKey: "agent:main:aa:fake-32k",
      inputTokens: 20_000,
      lastTurnPromptTokens: 20_000,
    });
    vi.mocked(loadSessionMeta).mockResolvedValueOnce({
      updatedAt: 1_787_000_000_000,
      sessionId: "sid",
      model: "fake-32k",
      modelProvider: "dev",
      contextTokens: 32_000,
    });
    recordSessionCompactionPolicy({
      sessionKey: "agent:main:aa:fake-32k",
      sessionId: "sid",
      provider: "dev",
      model: "fake-32k",
      contextWindowTokens: 32_000,
      warningBoundaryTokens: 24_000,
      compactionTriggerTokens: 28_000,
      suppression: "openai_server",
    });

    const usage = await getSessionContextUsage("agent:main:aa:fake-32k");

    expect(usage).toMatchObject({
      contextWindow: 32_000,
      effective: 20_000,
      warningBoundaryTokens: 24_000,
      compactionTriggerTokens: 28_000,
      suppression: "openai_server",
    });
  });

  it("uses the runner's real 200k window when session metadata holds a 128k cap", async () => {
    insertRow({
      sessionKey: "agent:main:aa:capped-policy",
      inputTokens: 100_000,
      lastTurnPromptTokens: 100_000,
    });
    vi.mocked(loadSessionMeta).mockResolvedValueOnce({
      updatedAt: 1_787_000_000_000,
      sessionId: "sid",
      model: "wide-model",
      modelProvider: "dev",
      contextTokens: 128_000,
    });
    recordSessionCompactionPolicy({
      sessionKey: "agent:main:aa:capped-policy",
      sessionId: "sid",
      provider: "dev",
      model: "wide-model",
      contextWindowTokens: 200_000,
      warningBoundaryTokens: 98_000,
      compactionTriggerTokens: 108_000,
    });

    const usage = await getSessionContextUsage("agent:main:aa:capped-policy");

    expect(usage).toMatchObject({
      contextWindow: 200_000,
      effective: 100_000,
      pct: 50,
      bucket: "filling",
      warningBoundaryTokens: 98_000,
      compactionTriggerTokens: 108_000,
    });
  });

  it("keeps the legacy response shape when no resolved policy was recorded", async () => {
    insertRow({
      sessionKey: "agent:main:aa:legacy-policy",
      inputTokens: 20_000,
      lastTurnPromptTokens: 20_000,
    });

    const usage = await getSessionContextUsage("agent:main:aa:legacy-policy");

    expect(usage).not.toHaveProperty("warningBoundaryTokens");
    expect(usage).not.toHaveProperty("compactionTriggerTokens");
    expect(usage).not.toHaveProperty("suppression");
  });

  it("does not expose policy recorded for a replaced session generation", async () => {
    insertRow({
      sessionKey: "agent:main:aa:replaced-policy",
      inputTokens: 20_000,
      lastTurnPromptTokens: 20_000,
    });
    vi.mocked(loadSessionMeta).mockResolvedValueOnce({
      updatedAt: 1_787_000_000_000,
      sessionId: "sid",
      model: "claude-opus-4-8",
      modelProvider: "anthropic",
      contextTokens: 128_000,
    });
    recordSessionCompactionPolicy({
      sessionKey: "agent:main:aa:replaced-policy",
      sessionId: "old-sid",
      provider: "anthropic",
      model: "claude-opus-4-8",
      contextWindowTokens: 200_000,
      warningBoundaryTokens: 98_000,
      compactionTriggerTokens: 108_000,
    });

    const usage = await getSessionContextUsage("agent:main:aa:replaced-policy");

    expect(usage?.contextWindow).toBe(128_000);
    expect(usage).not.toHaveProperty("warningBoundaryTokens");
    expect(usage).not.toHaveProperty("compactionTriggerTokens");
  });

  it("does not reuse a previous model's policy or window after its identity is cleared", async () => {
    insertRow({
      sessionKey: "agent:main:aa:restored-route",
      inputTokens: 195_342,
      lastTurnPromptTokens: 150_711,
    });
    vi.mocked(loadSessionMeta).mockResolvedValueOnce({
      updatedAt: 1_787_000_000_000,
      sessionId: "sid",
      contextTokens: 200_000,
    });
    recordSessionCompactionPolicy({
      sessionKey: "agent:main:aa:restored-route",
      sessionId: "sid",
      provider: "anthropic",
      model: "claude-haiku-4-5-20251001",
      contextWindowTokens: 200_000,
      warningBoundaryTokens: 173_616,
      compactionTriggerTokens: 183_616,
    });

    const usage = await getSessionContextUsage("agent:main:aa:restored-route");

    expect(usage).toMatchObject({
      contextWindow: null,
      effective: 150_711,
      pct: null,
      bucket: "unknown",
      source: "last-turn",
    });
    expect(usage).not.toHaveProperty("warningBoundaryTokens");
    expect(usage).not.toHaveProperty("compactionTriggerTokens");
  });
});

describe("derivePromptTokensFromRawUsage (gateway-predating fallback)", () => {
  it("sums input + cacheRead + cacheWrite of a single camelCase usage", () => {
    expect(
      derivePromptTokensFromRawUsage({
        input: 2,
        output: 331,
        cacheRead: 356_323,
        cacheWrite: 750,
      }),
    ).toBe(357_075);
  });

  it("tolerates raw snake_case provider usage", () => {
    expect(
      derivePromptTokensFromRawUsage({
        input_tokens: 2,
        cache_read_input_tokens: 356_323,
        cache_creation_input_tokens: 750,
      }),
    ).toBe(357_075);
  });

  it("handles the prompt_tokens_details.cached_tokens variant", () => {
    expect(
      derivePromptTokensFromRawUsage({
        prompt_tokens: 1_000,
        prompt_tokens_details: { cached_tokens: 5_000 },
      }),
    ).toBe(6_000);
  });

  it("returns 0 for missing / non-object usage", () => {
    expect(derivePromptTokensFromRawUsage(undefined)).toBe(0);
    expect(derivePromptTokensFromRawUsage(null)).toBe(0);
    expect(derivePromptTokensFromRawUsage({})).toBe(0);
  });
});
