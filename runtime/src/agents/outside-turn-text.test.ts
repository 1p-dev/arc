import { describe, expect, it } from "vitest";
import { failureHadCliTurnRefusal, OUTSIDE_TURN_NO_ANSWER_MESSAGE } from "./outside-turn-text.js";

const REFUSAL = `All models failed (1): claude-cli/opus: ${OUTSIDE_TURN_NO_ANSWER_MESSAGE}`;

describe("failureHadCliTurnRefusal", () => {
  it("finds the sentence in a plain string", () => {
    expect(failureHadCliTurnRefusal(REFUSAL)).toBe(true);
    expect(failureHadCliTurnRefusal("All models failed (1): anthropic/x: rate limited")).toBe(false);
  });

  it("finds the sentence in an error's message", () => {
    expect(failureHadCliTurnRefusal(new Error(REFUSAL))).toBe(true);
    expect(failureHadCliTurnRefusal({ message: OUTSIDE_TURN_NO_ANSWER_MESSAGE })).toBe(true);
  });

  it("finds the sentence in a walk attempt's error when the message lacks it", () => {
    const failure = Object.assign(new Error("All models failed (2)"), {
      attempts: [
        { provider: "anthropic", model: "x", error: "rate limited" },
        { provider: "claude-cli", model: "opus", error: OUTSIDE_TURN_NO_ANSWER_MESSAGE },
      ],
    });
    expect(failureHadCliTurnRefusal(failure)).toBe(true);
  });

  it("ignores attempts whose error is not a string or does not hold the sentence", () => {
    const failure = Object.assign(new Error("All models failed (3)"), {
      attempts: [null, { error: { message: OUTSIDE_TURN_NO_ANSWER_MESSAGE } }, { error: "rate limited" }],
    });
    expect(failureHadCliTurnRefusal(failure)).toBe(false);
  });

  it("finds the sentence in a nested cause", () => {
    const inner = new Error(REFUSAL);
    const middle = new Error("walk ended", { cause: inner });
    const outer = new Error("turn failed", { cause: middle });
    expect(failureHadCliTurnRefusal(outer)).toBe(true);
    expect(failureHadCliTurnRefusal(new Error("turn failed", { cause: REFUSAL }))).toBe(true);
    expect(
      failureHadCliTurnRefusal(
        new Error("turn failed", { cause: { attempts: [{ error: OUTSIDE_TURN_NO_ANSWER_MESSAGE }] } }),
      ),
    ).toBe(true);
  });

  it("ends on a cyclic cause without finding the sentence", () => {
    const first = new Error("first") as Error & { cause?: unknown };
    const second = new Error("second", { cause: first });
    first.cause = second;
    expect(failureHadCliTurnRefusal(first)).toBe(false);
  });

  it("finds the sentence behind a cycle's first error before the cycle closes", () => {
    const first = new Error("first") as Error & { cause?: unknown };
    const second = new Error(REFUSAL, { cause: first });
    first.cause = second;
    expect(failureHadCliTurnRefusal(first)).toBe(true);
  });

  it("is false for an unrelated error", () => {
    expect(failureHadCliTurnRefusal(new Error("boom"))).toBe(false);
    expect(failureHadCliTurnRefusal({ message: 42, attempts: "none" })).toBe(false);
  });

  it.each([
    ["null", null],
    ["undefined", undefined],
    ["a number", 7],
    ["a boolean", true],
  ])("is false for %s", (_, value) => {
    expect(failureHadCliTurnRefusal(value)).toBe(false);
  });
});
