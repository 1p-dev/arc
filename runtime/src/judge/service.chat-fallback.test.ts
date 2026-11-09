import { describe, expect, it, vi } from "vitest";
import type { JudgementQuestions } from "../canon/judgement-contract.js";
import type { JudgeServiceDeps } from "./service.js";

/**
 * The decision service asks a chat model only when the caller opted in and no
 * decision model could answer: never for a pinned call, never for a request
 * the caller got wrong, and never when nobody asked for it.
 */

const chat = vi.hoisted(() =>
  vi.fn(async () => ({ provider: "fast", model: "chat-1", answers: {}, latencyMs: 900, chat: true as const })),
);
vi.mock("./chat-fallback.runtime.js", () => ({ judgeWithChatModel: chat }));

const { judge } = await import("./service.js");
const { JudgementError } = await import("./types.js");

const questions: JudgementQuestions = { refund: { type: "noul", instructions: "Refund asked?" } };
const fallback = { context: { agentId: "main" }, job: { scope: "model-recommend", label: "model recommendations" } };

const noDecisionModel: JudgeServiceDeps = {
  chain: () => [],
  adapters: [],
  isConnected: () => false,
  isSwitchedOff: () => false,
  resolveApiKey: async () => undefined,
  resolveBaseUrl: () => undefined,
  sleep: async () => {},
  now: () => 0,
};

describe("judge's chat fallback", () => {
  it("asks a chat model when the caller opted in and no decision model can answer", async () => {
    chat.mockClear();
    const result = await judge({ state: "text", questions, chatFallback: fallback }, noDecisionModel);
    expect(result).toMatchObject({ provider: "fast", model: "chat-1", chat: true });
    expect(chat).toHaveBeenCalledWith(
      expect.objectContaining({ chatFallback: fallback }),
      expect.objectContaining({ kind: "not_connected" }),
    );
  });

  it("does not ask one when the caller did not opt in", async () => {
    chat.mockClear();
    await expect(judge({ state: "text", questions }, noDecisionModel)).rejects.toMatchObject({ kind: "not_connected" });
    expect(chat).not.toHaveBeenCalled();
  });

  it("does not ask one for a pinned call, nor for a request the caller got wrong", async () => {
    chat.mockClear();
    await expect(
      judge({ state: "text", questions, model: "typesafe/jev-1.13.0", chatFallback: fallback }, noDecisionModel),
    ).rejects.toBeInstanceOf(JudgementError);
    await expect(
      judge({ state: "text", questions: {}, chatFallback: fallback }, noDecisionModel),
    ).rejects.toMatchObject({ kind: "invalid_request" });
    expect(chat).not.toHaveBeenCalled();
  });
});
