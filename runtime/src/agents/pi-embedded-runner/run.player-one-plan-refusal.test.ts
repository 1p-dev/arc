import type { AssistantMessage } from "@earendil-works/pi-ai";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { FailoverError } from "../failover-error.js";
import { makeAttemptResult } from "./run.overflow-compaction.fixture.js";
import {
  loadRunOverflowCompactionHarness,
  mockedRunEmbeddedAttempt,
  overflowBaseRunParams,
} from "./run.overflow-compaction.harness.js";

// A3: the run loop's side of a Player One AI plan account's refusal. What a refusal means and the one-check rule are
// pinned in agents/providers/player-one-plan-refusal.test.ts; here the handler is a double, and these cases pin what
// the loop does with each of its answers: one retry after the check, a short retry when busy, the failover it hands
// back (the used-up card, "model not allowed"), and the served call that ends a streak.

const plan = vi.hoisted(() => ({
  read: vi.fn(),
  onRefusal: vi.fn(),
  served: vi.fn(),
  reload: vi.fn(() => true),
}));

vi.mock("../providers/player-one-plan-refusal.js", () => ({
  readPlayerOnePlanRefusal: plan.read,
  createPlayerOnePlanRefusalHandler: () => ({ onRefusal: plan.onRefusal }),
  playerOnePlanRefusalDeps: () => ({}),
  notePlayerOnePlanTurnServed: plan.served,
  reloadPlayerOnePlanAccount: plan.reload,
}));

// The cost of a run that hands its turn over is booked on the way out; the harness's usage double has no reader for it.
vi.mock("../../sessions/run-cost.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../sessions/run-cost.js")>()),
  addHandedOverRunCost: vi.fn(async () => {}),
}));

let runEmbeddedPiAgent: typeof import("./run.js").runEmbeddedPiAgent;

const FORBIDDEN =
  '403: {"message":"API key is not allowed to use model.","type":"permission_error","code":"insufficient_quota"}';

function refusedAttempt(errorMessage = FORBIDDEN) {
  return assistantAttempt("error", errorMessage);
}

function assistantAttempt(stopReason: "error" | "stop", errorMessage?: string) {
  return makeAttemptResult({
    ...(stopReason === "error" ? { assistantTexts: [] } : {}),
    lastAssistant: {
      role: "assistant",
      content: stopReason === "stop" ? [{ type: "text", text: "Hello!" }] : [],
      api: "openai-completions",
      provider: "player-one-provider",
      model: "test-model",
      stopReason,
      ...(errorMessage ? { errorMessage } : {}),
      timestamp: 0,
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    } as AssistantMessage,
  });
}

describe("runEmbeddedPiAgent with a Player One AI plan account's refusal", () => {
  beforeAll(async () => {
    ({ runEmbeddedPiAgent } = await loadRunOverflowCompactionHarness());
  });

  beforeEach(() => {
    mockedRunEmbeddedAttempt.mockReset();
    plan.read.mockReset();
    plan.onRefusal.mockReset();
    plan.served.mockReset();
    plan.reload.mockReset();
    plan.reload.mockReturnValue(true);
  });

  it("asks the handler about the refusal it read, and retries once after the plan check", async () => {
    plan.read.mockReturnValueOnce({ kind: "recheck", cause: "model-refused" });
    plan.onRefusal.mockResolvedValueOnce({ action: "retry-after-check" });
    mockedRunEmbeddedAttempt
      .mockResolvedValueOnce(refusedAttempt())
      .mockResolvedValueOnce(makeAttemptResult({ promptError: null }));

    const result = await runEmbeddedPiAgent(overflowBaseRunParams);

    expect(plan.read).toHaveBeenCalledWith(expect.objectContaining({ errorText: FORBIDDEN }));
    expect(plan.onRefusal).toHaveBeenCalledTimes(1);
    expect(plan.reload).toHaveBeenCalledTimes(1);
    expect(mockedRunEmbeddedAttempt).toHaveBeenCalledTimes(2);
    expect(result.meta.error).toBeUndefined();
  });

  it("does not retry when the check removed the account", async () => {
    plan.read.mockReturnValueOnce({ kind: "recheck", cause: "key-refused" });
    plan.onRefusal.mockResolvedValueOnce({ action: "retry-after-check" });
    plan.reload.mockReturnValueOnce(false);
    mockedRunEmbeddedAttempt.mockResolvedValueOnce(refusedAttempt('401: {"error":"unauthorized"}'));

    await runEmbeddedPiAgent(overflowBaseRunParams);

    expect(mockedRunEmbeddedAttempt).toHaveBeenCalledTimes(1);
  });

  it("retries a busy key on the same account", async () => {
    plan.read.mockReturnValueOnce({ kind: "busy" });
    plan.onRefusal.mockResolvedValueOnce({ action: "retry", delayMs: 0 });
    mockedRunEmbeddedAttempt
      .mockResolvedValueOnce(refusedAttempt("429: {}"))
      .mockResolvedValueOnce(makeAttemptResult({ promptError: null }));

    await runEmbeddedPiAgent(overflowBaseRunParams);

    expect(mockedRunEmbeddedAttempt).toHaveBeenCalledTimes(2);
  });

  it("hands back the failover the handler ends the turn with, without a retry", async () => {
    const ended = new FailoverError("Your free Player One AI is used up.", { reason: "rate_limit", status: 429 });
    plan.read.mockReturnValueOnce({ kind: "used-up", until: Date.now() + 60_000 });
    plan.onRefusal.mockResolvedValueOnce({ action: "fail", error: ended });
    mockedRunEmbeddedAttempt.mockResolvedValueOnce(refusedAttempt("429: {}"));

    await expect(runEmbeddedPiAgent(overflowBaseRunParams)).rejects.toBe(ended);
    expect(mockedRunEmbeddedAttempt).toHaveBeenCalledTimes(1);
  });

  it("leaves a refusal the plan does not read to the usual handling", async () => {
    plan.read.mockReturnValue(undefined);
    mockedRunEmbeddedAttempt.mockResolvedValueOnce(refusedAttempt("500: {}"));

    await runEmbeddedPiAgent(overflowBaseRunParams);

    expect(plan.read).toHaveBeenCalledTimes(1);
    expect(plan.onRefusal).not.toHaveBeenCalled();
    expect(plan.served).not.toHaveBeenCalled();
  });

  it("tells the plan side a turn was served, with the account and the chat, and reads no refusal", async () => {
    mockedRunEmbeddedAttempt.mockResolvedValueOnce(assistantAttempt("stop"));

    await runEmbeddedPiAgent(overflowBaseRunParams);

    expect(plan.read).not.toHaveBeenCalled();
    expect(plan.served).toHaveBeenCalledWith({
      profileId: "test-profile",
      sessionKey: overflowBaseRunParams.sessionKey,
    });
  });
});
