import { describe, expect, it, vi } from "vitest";
import type { JudgementQuestions } from "../canon/judgement-contract.js";

/**
 * The chat fallback takes the model every helper job takes (never a decision
 * model) and walks it with the shared chat route, returning the contract's
 * answers marked `chat`; with no chat model it says why.
 */

const helper = vi.hoisted(() => ({
  choice: { kind: "chat", step: "fast-pick", provider: "fast", model: "chat-1" } as Record<string, unknown> | null,
  job: undefined as Record<string, unknown> | undefined,
}));
vi.mock("../agents/routing/helper-model.runtime.js", () => ({
  createHelperModelChooser: (_ctx: unknown, job: Record<string, unknown>) => {
    helper.job = job;
    return { choose: () => helper.choice, noModelReason: () => "the account's terms rule it out" };
  },
}));
const run = vi.hoisted(() => vi.fn());
vi.mock("../agents/routing/helper-chat.runtime.js", () => ({ runHelperChatChain: run }));

const { judgeWithChatModel } = await import("./chat-fallback.runtime.js");
const { JudgementError } = await import("./types.js");

const questions: JudgementQuestions = { refund: { type: "noul", instructions: "Refund asked?" } };
const chatFallback = {
  context: { agentId: "main" },
  job: { scope: "model-recommend", label: "model recommendations" },
};
const cause = new JudgementError("not_connected", "no decision model provider is connected");

describe("judgeWithChatModel", () => {
  it("asks the helper job's chat model and returns its answers marked chat", async () => {
    run.mockImplementation(async (_ctx: unknown, _choice: unknown, opts: { read: (text: string) => unknown }) => ({
      ok: true,
      provider: "fast",
      model: "chat-1",
      value: opts.read('{"refund": true}'),
      latencyMs: 1200,
      inputTokens: 300,
      outputTokens: 12,
    }));
    const result = await judgeWithChatModel({ state: "I want my money back", questions, chatFallback }, cause);
    expect(helper.job).toMatchObject({ scope: "model-recommend", judgement: false });
    expect(result).toEqual({
      provider: "fast",
      model: "chat-1",
      answers: { refund: { type: "noul", noul: 1 } },
      usage: { inputTokens: 300, outputTokens: 12 },
      latencyMs: 1200,
      chat: true,
    });
  });

  it("says why when no chat model can answer", async () => {
    helper.choice = null;
    await expect(judgeWithChatModel({ state: "x", questions, chatFallback }, cause)).rejects.toMatchObject({
      kind: "not_connected",
      message: expect.stringContaining("the account's terms rule it out"),
    });
    helper.choice = { kind: "chat", step: "fast-pick", provider: "fast", model: "chat-1" };
  });

  it("fails as transient when every chat model in the chain failed", async () => {
    run.mockResolvedValueOnce({ ok: false, reason: "timed out", latencyMs: 30000, attempts: [] });
    await expect(judgeWithChatModel({ state: "x", questions, chatFallback }, cause)).rejects.toMatchObject({
      kind: "transient",
    });
  });
});

describe("chatFallbackDeadlineMs", () => {
  it("is one clock with the decision models before it, never under its floor", async () => {
    const { chatFallbackDeadlineMs } = await import("./chat-fallback.runtime.js");
    expect(chatFallbackDeadlineMs(undefined, 0)).toBe(30_000);
    expect(chatFallbackDeadlineMs(undefined, 5_000)).toBe(25_000);
    expect(chatFallbackDeadlineMs(undefined, 20_000)).toBe(15_000);
    expect(chatFallbackDeadlineMs(60_000, 20_000)).toBe(40_000);
  });
});
