import { afterEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  usageRow: null as Record<string, unknown> | null,
  sessionMeta: null as Record<string, unknown> | null,
}));

vi.mock("../chat-catalog/session-index.js", () => ({
  SESSION_USAGE_SCHEMA_VERSION: 1,
  sessionIndexGetUsage: vi.fn(() => state.usageRow),
}));

vi.mock("./session-files.js", () => ({
  loadSessionMeta: vi.fn(async () => state.sessionMeta),
}));

import { getSessionContextUsage, recordSessionCompactionPolicy } from "./context-usage.js";

describe("getSessionContextUsage agreement with compaction policy", () => {
  afterEach(() => {
    state.usageRow = null;
    state.sessionMeta = null;
    recordSessionCompactionPolicy({
      sessionKey: "agent:main:aa:test-custom-1m",
      sessionId: "",
    });
  });

  it("reads the active model's compaction policy window and whole-prompt tokens right after compaction", async () => {
    const sessionKey = "agent:main:aa:test-custom-1m";
    const sessionId = "sess-custom-1m";
    state.usageRow = {
      sessionKey,
      sessionId,
      lastTurnPromptTokens: 118_531,
      lastTurnOutputTokens: 0,
      inputTokens: 500_000,
      contextProjectionSource: "compaction",
      usageSchemaVersion: 1,
      lastTurnInputTokens: 0,
      lastTurnCacheReadTokens: 0,
      lastTurnCacheWriteTokens: 0,
      sinceCompactionInputTokens: 0,
      sinceCompactionOutputTokens: 0,
      sinceCompactionCacheReadTokens: 0,
      sinceCompactionCacheWriteTokens: 0,
      sinceCompactionTurnCount: 0,
    };
    // Session switched from 1p-provider/claude-sonnet-5-5 to custom 1p-provider-openai/gemini-4-neon-xhigh
    // and compacted before any turn completed on the new model.
    state.sessionMeta = {
      sessionId,
      model: "claude-sonnet-5-5",
      modelProvider: "1p-provider",
      modelOverride: "gemini-4-neon-xhigh",
      providerOverride: "1p-provider-openai",
      usageModel: "claude-sonnet-5-5",
      usageModelProvider: "1p-provider",
      contextTokens: 200_000,
    };
    recordSessionCompactionPolicy({
      sessionKey,
      sessionId,
      provider: "1p-provider-openai",
      model: "gemini-4-neon-xhigh",
      contextWindowTokens: 1_048_576,
      warningBoundaryTokens: 966_000,
      compactionTriggerTokens: 996_000,
    });

    const usage = await getSessionContextUsage(sessionKey);
    expect(usage).toMatchObject({
      contextWindow: 1_048_576,
      contextWindowSource: "dispatch-model-policy",
      effective: 118_531,
      pct: 11.3,
      compactionTriggerTokens: 996_000,
    });
    expect(usage?.contextWindowEstimated).toBeUndefined();
  });

  it("propagates contextWindowEstimated when the active custom model uses an estimated default window", async () => {
    const sessionKey = "agent:main:aa:test-custom-1m";
    const sessionId = "sess-custom-est";
    state.usageRow = {
      sessionKey,
      sessionId,
      lastTurnPromptTokens: 100_000,
      lastTurnOutputTokens: 600,
      inputTokens: 100_000,
      contextProjectionSource: null,
      usageSchemaVersion: 1,
      lastTurnInputTokens: 100_000,
      lastTurnCacheReadTokens: 0,
      lastTurnCacheWriteTokens: 0,
      sinceCompactionInputTokens: 100_000,
      sinceCompactionOutputTokens: 500,
      sinceCompactionCacheReadTokens: 0,
      sinceCompactionCacheWriteTokens: 0,
      sinceCompactionTurnCount: 1,
    };
    state.sessionMeta = {
      sessionId,
      model: "mystery-private-llm",
      modelProvider: "custom-local",
      usageModel: "mystery-private-llm",
      usageModelProvider: "custom-local",
      contextTokens: 200_000,
    };
    recordSessionCompactionPolicy({
      sessionKey,
      sessionId,
      provider: "custom-local",
      model: "mystery-private-llm",
      contextWindowTokens: 200_000,
      contextWindowEstimated: true,
      warningBoundaryTokens: 180_000,
      compactionTriggerTokens: 190_000,
    });

    const usage = await getSessionContextUsage(sessionKey);
    expect(usage).toMatchObject({
      contextWindow: 200_000,
      contextWindowEstimated: true,
      contextWindowSource: "usage-model-policy",
      effective: 100_600,
      pct: 50.3,
    });
  });
});
