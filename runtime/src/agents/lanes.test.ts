import { describe, expect, it } from "vitest";
import {
  AGENT_LANE_NESTED,
  isAgentRunTimeoutUnbounded,
  resolveAgentLaneDefaultTimeoutSeconds,
  resolveEmbeddedAgentRunTimeoutMs,
  resolveNestedAgentLane,
} from "./lanes.js";

describe("resolveNestedAgentLane", () => {
  it("defaults to the nested lane when no lane is provided", () => {
    expect(resolveNestedAgentLane()).toBe(AGENT_LANE_NESTED);
  });

  it("moves cron lane callers onto the nested lane", () => {
    expect(resolveNestedAgentLane("cron")).toBe(AGENT_LANE_NESTED);
    expect(resolveNestedAgentLane("  cron  ")).toBe(AGENT_LANE_NESTED);
  });

  it("preserves non-cron lanes", () => {
    expect(resolveNestedAgentLane("subagent")).toBe("subagent");
    expect(resolveNestedAgentLane(" custom-lane ")).toBe("custom-lane");
  });
});

describe("resolveAgentLaneDefaultTimeoutSeconds", () => {
  it("does not let a caller-selected Engram lane remove the ordinary timeout", () => {
    expect(resolveAgentLaneDefaultTimeoutSeconds("engram")).toBeUndefined();
    expect(resolveAgentLaneDefaultTimeoutSeconds("subagent")).toBe(0);
    expect(resolveAgentLaneDefaultTimeoutSeconds("main")).toBeUndefined();
  });

  it("represents only reserved Engram agent runs on the Engram lane as unbounded", () => {
    const timeout = resolveEmbeddedAgentRunTimeoutMs("engram", 60_000, "engram");
    expect(isAgentRunTimeoutUnbounded(timeout)).toBe(true);
    expect(resolveEmbeddedAgentRunTimeoutMs("engram", 60_000, "main")).toBe(60_000);
    expect(resolveEmbeddedAgentRunTimeoutMs("main", 60_000, "engram")).toBe(60_000);
    expect(isAgentRunTimeoutUnbounded(2_147_000_000)).toBe(false);
  });
});
