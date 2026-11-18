import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { describe, expect, it } from "vitest";
import type { EffortLevel } from "../catalog/catalogue-format.js";
import {
  describeOutputSpentOnThinking,
  isOutputSpentOnThinking,
  lowerEffortAfterThinkingSpent,
} from "./output-spent-on-thinking.js";
import { dropFailedAssistantTurns, isFailedAssistantMessage } from "./session-transcript-repair.js";

/**
 * #87: one model call at effort max thought through its whole output allowance
 * (128,000 tokens on Claude Opus 5.5) and ended `length` with thinking only.
 */

const thinking = { type: "thinking", thinking: "weighing the options" };
const spent = { role: "assistant", stopReason: "length", content: [thinking] };

describe("a call that spent its whole output on thinking", () => {
  it.each([
    ["thinking only", spent, true],
    ["nothing at all", { ...spent, content: [] }, true],
    ["thinking and blank text", { ...spent, content: [thinking, { type: "text", text: "  \n" }] }, true],
    ["a reply cut short", { ...spent, content: [thinking, { type: "text", text: "Here is" }] }, false],
    [
      "a tool call",
      { ...spent, content: [thinking, { type: "toolCall", id: "t1", name: "exec", arguments: {} }] },
      false,
    ],
    ["a finished turn of thinking only", { ...spent, stopReason: "stop" }, false],
    ["a user message", { role: "user", stopReason: "length", content: [] }, false],
  ])("is recognised from %s: %s", (_name, message, expected) => {
    expect(isOutputSpentOnThinking(message)).toBe(expected);
  });

  it("is a failed turn: kept out of the request like an error or an abort", () => {
    expect(isFailedAssistantMessage(spent)).toBe(true);
    const history = [
      { role: "user", content: [{ type: "text", text: "build it" }] },
      spent,
      { role: "user", content: [{ type: "text", text: "go on" }] },
    ] as unknown as AgentMessage[];
    expect(dropFailedAssistantTurns(history)).toEqual([history[0], history[2]]);
  });
});

describe("the effort the run continues at", () => {
  it.each<[EffortLevel | undefined, EffortLevel | undefined]>([
    ["max", "high"],
    ["xhigh", "high"],
    ["high", "medium"],
    ["medium", "low"],
    ["low", undefined],
    ["minimal", undefined],
    ["off", undefined],
    [undefined, undefined],
    ["adaptive", "medium"],
  ])("from %s is %s", (level, expected) => {
    expect(lowerEffortAfterThinkingSpent(level)).toBe(expected);
  });

  // A level the row does not offer would be clamped back to the one that ran,
  // and the same call, up to its whole allowance, repeated (#87 review).
  it.each<[string, EffortLevel, EffortLevel[], EffortLevel | undefined]>([
    ["Opus 5.5 at max", "max", ["low", "medium", "high", "xhigh", "max", "adaptive"], "high"],
    ["a row of low and high, at high", "high", ["low", "high"], "low"],
    ["a row of off and high, at high", "high", ["off", "high"], undefined],
    ["a row of max alone", "max", ["max"], undefined],
    ["an adaptive-only row", "adaptive", ["adaptive"], undefined],
    ["a row of low, high and max, at max", "max", ["low", "high", "max"], "high"],
  ])("only to a level the row offers: %s", (_row, level, offered, expected) => {
    expect(lowerEffortAfterThinkingSpent(level, offered)).toBe(expected);
  });
});

describe("the run's error line", () => {
  it("names the allowance and both efforts", () => {
    const text = describeOutputSpentOnThinking({ efforts: ["max", "high"], outputTokens: 128_000 });
    expect(text).toContain("128,000 tokens");
    expect(text).toContain("at effort max, then high");
  });
});
