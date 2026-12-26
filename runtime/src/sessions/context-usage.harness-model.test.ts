import { beforeEach, describe, expect, it, vi } from "vitest";

/** A harness chat keeps its model on its ACP record, so its usage names the model its harness runs, not none. */

const state = vi.hoisted(() => ({
  meta: undefined as Record<string, unknown> | undefined,
  harnessTurnModel: vi.fn(),
  row: null as Record<string, unknown> | null,
}));

vi.mock("../chat-catalog/session-index.js", () => ({
  SESSION_USAGE_SCHEMA_VERSION: 1,
  sessionIndexGetUsage: vi.fn(() => state.row),
}));
vi.mock("./session-files.js", () => ({ loadSessionMeta: vi.fn(async () => state.meta) }));
vi.mock("../agents/harness-chat-model/chat-models.js", () => ({ harnessTurnModel: state.harnessTurnModel }));

const { getSessionContextUsage } = await import("./context-usage.js");

const KEY = "agent:claude:acp:usage";

beforeEach(() => {
  state.harnessTurnModel.mockReset().mockResolvedValue({ provider: "anthropic", model: "model-a" });
  state.meta = { sessionId: "s", updatedAt: 1, acp: { agent: "claude" } };
  state.row = null;
});

describe("getSessionContextUsage of a coding-harness chat", () => {
  it("names the model its harness runs, with no context figure it does not have", async () => {
    expect(await getSessionContextUsage(KEY)).toMatchObject({
      modelProvider: "anthropic",
      model: "model-a",
      modelOverride: null,
      pct: null,
      bucket: "unknown",
    });
  });

  it("gives the context figures its harness last reported, with when", async () => {
    state.meta = {
      ...state.meta,
      harnessContextFill: { at: 1_800_000_000_000, turns: 2, used: 250_000, size: 1_000_000 },
    };
    expect(await getSessionContextUsage(KEY)).toMatchObject({
      contextWindow: 1_000_000,
      contextWindowSource: "harness",
      effective: 250_000,
      source: "harness",
      pct: 25,
      bucket: "ok",
      harnessContext: {
        harness: "Claude Code",
        used: 250_000,
        size: 1_000_000,
        reportedAt: "2027-01-15T08:00:00.000Z",
      },
    });
  });

  it("never fills in for the harness from Arc's own counts, and gives no share without a window", async () => {
    state.row = { sessionId: "s", inputTokens: 900_000, lastTurnPromptTokens: 90_000, lastTurnOutputTokens: 10 };
    state.meta = { ...state.meta, contextTokens: 200_000, modelOverride: "model-a", providerOverride: "anthropic" };
    expect(await getSessionContextUsage(KEY)).toMatchObject({
      contextWindow: null,
      effective: 0,
      source: "none",
      pct: null,
      harnessContext: { harness: "Claude Code" },
    });
    state.meta = { ...state.meta, harnessContextFill: { at: 1, turns: 1, used: 40_000 } };
    expect(await getSessionContextUsage(KEY)).toMatchObject({ contextWindow: null, effective: 40_000, pct: null });
  });

  it("still answers when the harness's model cannot be read", async () => {
    state.harnessTurnModel.mockRejectedValue(new Error("no session"));
    expect(await getSessionContextUsage(KEY)).toMatchObject({ modelProvider: null, model: null });
  });

  it("asks no harness about any other chat", async () => {
    state.meta = { sessionId: "s", updatedAt: 1, model: "model-b", modelProvider: "openai" };
    expect(await getSessionContextUsage("agent:main:main")).toMatchObject({ model: "model-b" });
    expect(state.harnessTurnModel).not.toHaveBeenCalled();
  });
});
