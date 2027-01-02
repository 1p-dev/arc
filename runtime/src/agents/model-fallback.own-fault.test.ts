/**
 * A fault in Arc's own code would meet every model the same way: the walk stops at the first, blames none and says so.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isBenchableFailureReason } from "../canon/reason-policy.js";
import { FailoverError } from "./failover-error.js";
import { runWithModelFallback } from "./model-fallback.js";
import {
  makeConnectedModelFallbackCfg,
  resetModelFallbackFixture,
  seedConnectedRoutingDefaultChain,
} from "./test-helpers/model-fallback-config-fixture.js";

const TWO_MODELS = ["openai/gpt-4.1-mini", "anthropic/claude-haiku-3-5"];

type Outcome = {
  result?: { model?: string };
  presentation?: { reason?: string; title?: string; message?: string; provider?: string };
};

async function walk(run: ReturnType<typeof vi.fn>): Promise<Outcome> {
  return await runWithModelFallback({
    cfg: makeConnectedModelFallbackCfg(),
    provider: "openai",
    model: "gpt-4.1-mini",
    runId: "run-own-fault",
    run: run as never,
  }).then(
    (result) => ({ result: result as Outcome["result"] }),
    (error: unknown) => error as Outcome,
  );
}

function fullCallStack(): unknown {
  const deeper = (): number => deeper() + 1;
  try {
    return deeper();
  } catch (error) {
    return error;
  }
}

describe("the model walk on a fault of Arc's own", () => {
  beforeEach(() => {
    seedConnectedRoutingDefaultChain(TWO_MODELS);
  });

  afterEach(() => {
    resetModelFallbackFixture();
  });

  it.each([
    ["the thrown error", fullCallStack()],
    ["its text alone", new Error("Maximum call stack size exceeded")],
  ])("stops at the first model on a full call stack: %s", async (_name, fault) => {
    const run = vi.fn().mockRejectedValue(fault);

    const failure = await walk(run);

    expect(run).toHaveBeenCalledTimes(1);
    expect(failure.presentation?.reason).toBe("own_fault");
    expect(failure.presentation?.title).toBe("Arc couldn't finish this message");
    expect(failure.presentation?.message).toBe(
      "This is a fault in Arc itself, not in your model or account, and neither was paused for it. If it happens again in this chat, start a new one; this chat is kept.",
    );
    expect(failure.presentation?.provider).toBeUndefined();
    expect(isBenchableFailureReason("own_fault")).toBe(false);
  });

  it("names Arc's fault as what ended the turn after another model failed", async () => {
    const run = vi
      .fn()
      .mockRejectedValueOnce(new FailoverError("overloaded", { reason: "overloaded", provider: "openai" }))
      .mockRejectedValue(fullCallStack());

    const failure = await walk(run);

    expect(run).toHaveBeenCalledTimes(2);
    expect(failure.presentation?.reason).toBe("own_fault");
  });

  it("still asks the next model after an error it can't place", async () => {
    const run = vi
      .fn()
      .mockRejectedValueOnce(new TypeError("Cannot read properties of undefined (reading 'choices')"))
      .mockResolvedValue({ payloads: [{ text: "answered" }], meta: {} });

    const outcome = await walk(run);

    expect(run).toHaveBeenCalledTimes(2);
    expect(outcome.result?.model).toBe("claude-haiku-3-5");
  });

  it("doesn't take a provider's longer text for its own fault", async () => {
    const run = vi.fn().mockRejectedValue(new Error('500 {"error":"Maximum call stack size exceeded in worker"}'));

    await walk(run);

    expect(run).toHaveBeenCalledTimes(2);
  });
});
