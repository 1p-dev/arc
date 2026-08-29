import { beforeEach, describe, expect, it, vi } from "vitest";

const { loadSessionMetaMock, sessionIndexGetUsageMock } = vi.hoisted(() => ({
  loadSessionMetaMock: vi.fn(),
  sessionIndexGetUsageMock: vi.fn(),
}));

vi.mock("../../easyclaw/src/chat-catalog/session-index.js", () => ({
  SESSION_USAGE_SCHEMA_VERSION: 1,
  sessionIndexGetUsage: sessionIndexGetUsageMock,
}));
vi.mock("../../easyclaw/src/sessions/session-files.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  loadSessionMeta: loadSessionMetaMock,
}));

import { getSessionContextUsage, recordSessionCompactionPolicy } from "../../easyclaw/src/sessions/context-usage.js";

/**
 * Operator's confirmed bug on ai.host.example.com (session eecaa2c6, 2026-08-21): the
 * context-usage dialog showed 621k / 372k = 100%. The count (637,601) was
 * measured on anthropic/claude-opus-5 (`usageModel`, contextTokens 1,000,000
 * recorded with it) but the denominator was the OVERRIDE model's window
 * (openai-codex/gpt-5.6-luna, 372k). Fix direction, verbatim: "the usage
 * indicator must resolve its window from the SAME model that produced the
 * count (usageModel), or refuse to render a ratio when usageModel and the
 * effective dispatch model disagree."
 *
 * Producer half: the denominator is the measured model's window, and the
 * payload carries the provenance plus a disagreement flag the UI gates the
 * gauge on ({025}'s consumer test asserts the ratio is ABSENT when the flag
 * is false; this test asserts the flag FIRES).
 */

const SESSION_KEY = "agent:main:direct:eecaa2c6";
const SESSION_ID = "sess-eecaa2c6";

const usageRow = (overrides?: Partial<Record<string, number | string | null>>) => ({
  sessionId: SESSION_ID,
  inputTokens: 9_000_000,
  lastTurnPromptTokens: 621_000,
  contextProjectionSource: "llm-output",
  usageSchemaVersion: 1,
  lastTurnInputTokens: 21_000,
  lastTurnOutputTokens: 16_601,
  lastTurnCacheReadTokens: 600_000,
  lastTurnCacheWriteTokens: 0,
  sinceCompactionInputTokens: 0,
  sinceCompactionOutputTokens: 0,
  sinceCompactionCacheReadTokens: 0,
  sinceCompactionCacheWriteTokens: 0,
  sinceCompactionTurnCount: 0,
  ...overrides,
});

const operatorMeta = () => ({
  sessionId: SESSION_ID,
  updatedAt: 1,
  model: "claude-opus-5",
  modelProvider: "anthropic",
  modelOverride: "gpt-5.6-luna",
  providerOverride: "openai-codex",
  usageModel: "claude-opus-5",
  usageModelProvider: "anthropic",
  contextTokens: 1_000_000,
});

beforeEach(() => {
  loadSessionMetaMock.mockReset();
  sessionIndexGetUsageMock.mockReset();
  // Leave no policy from a previous case behind.
  recordSessionCompactionPolicy({ sessionKey: SESSION_KEY, sessionId: "" });
});

describe("getSessionContextUsage: the denominator is the window of the model that produced the count", () => {
  it("operator's store shape: measured on Opus 5, override luna -> 637,601 / 1,000,000, flag fires, not 100%", async () => {
    loadSessionMetaMock.mockResolvedValue(operatorMeta());
    sessionIndexGetUsageMock.mockReturnValue(usageRow());
    // The runner's policy for the OVERRIDE model (the 372k that became the
    // denominator on the live dialog).
    recordSessionCompactionPolicy({
      sessionKey: SESSION_KEY,
      sessionId: SESSION_ID,
      provider: "openai-codex",
      model: "gpt-5.6-luna",
      contextWindowTokens: 372_000,
      warningBoundaryTokens: 300_000,
      compactionTriggerTokens: 350_000,
    });

    const usage = await getSessionContextUsage(SESSION_KEY);
    expect(usage).not.toBeNull();
    expect(usage).toMatchObject({
      usageModel: "claude-opus-5",
      usageModelProvider: "anthropic",
      measuredOnEffective: false,
      contextWindow: 1_000_000,
      contextWindowSource: "usage-model-recorded",
      effective: 637_601,
      pct: 63.8,
      bucket: "filling",
      // The dispatch model's policy still owns the boundaries.
      warningBoundaryTokens: 300_000,
      compactionTriggerTokens: 350_000,
    });
    expect(usage?.pct).not.toBe(100);
  });

  it("measured on the effective model with its policy recorded: the policy window, flag true", async () => {
    loadSessionMetaMock.mockResolvedValue({
      ...operatorMeta(),
      modelOverride: "claude-opus-5",
      providerOverride: "anthropic",
    });
    sessionIndexGetUsageMock.mockReturnValue(usageRow());
    recordSessionCompactionPolicy({
      sessionKey: SESSION_KEY,
      sessionId: SESSION_ID,
      provider: "anthropic",
      model: "claude-opus-5",
      contextWindowTokens: 1_000_000,
      warningBoundaryTokens: 900_000,
      compactionTriggerTokens: 950_000,
    });

    const usage = await getSessionContextUsage(SESSION_KEY);
    expect(usage).toMatchObject({
      measuredOnEffective: true,
      contextWindow: 1_000_000,
      contextWindowSource: "usage-model-policy",
      pct: 63.8,
    });
  });

  it("measured elsewhere and no window for the measured model: no ratio at all", async () => {
    loadSessionMetaMock.mockResolvedValue({ ...operatorMeta(), contextTokens: undefined });
    sessionIndexGetUsageMock.mockReturnValue(usageRow());
    recordSessionCompactionPolicy({
      sessionKey: SESSION_KEY,
      sessionId: SESSION_ID,
      provider: "openai-codex",
      model: "gpt-5.6-luna",
      contextWindowTokens: 372_000,
      warningBoundaryTokens: 300_000,
      compactionTriggerTokens: 350_000,
    });

    const usage = await getSessionContextUsage(SESSION_KEY);
    expect(usage).toMatchObject({
      measuredOnEffective: false,
      contextWindow: null,
      contextWindowSource: "none",
      pct: null,
      bucket: "unknown",
      effective: 637_601,
    });
  });

  it("an entry without provenance keeps today's behaviour: the dispatch model's window, flag null", async () => {
    loadSessionMetaMock.mockResolvedValue({
      ...operatorMeta(),
      usageModel: undefined,
      usageModelProvider: undefined,
    });
    sessionIndexGetUsageMock.mockReturnValue(usageRow({ lastTurnPromptTokens: 100_000 }));
    recordSessionCompactionPolicy({
      sessionKey: SESSION_KEY,
      sessionId: SESSION_ID,
      provider: "openai-codex",
      model: "gpt-5.6-luna",
      contextWindowTokens: 372_000,
      warningBoundaryTokens: 300_000,
      compactionTriggerTokens: 350_000,
    });

    const usage = await getSessionContextUsage(SESSION_KEY);
    expect(usage).toMatchObject({
      usageModel: null,
      usageModelProvider: null,
      measuredOnEffective: null,
      contextWindow: 372_000,
      contextWindowSource: "dispatch-model-policy",
    });
  });
});
