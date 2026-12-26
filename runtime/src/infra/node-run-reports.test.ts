import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { awaitNodeRunAnswer, holdNodeRunReport, resetNodeRunReportsForTests } from "./node-run-reports.js";

const RUN = { nodeId: "computer-a", sessionKey: "agent:main:one", runId: "run-1" };

beforeEach(() => {
  vi.useFakeTimers();
  resetNodeRunReportsForTests();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("the report of a run whose answer is waited for", () => {
  it("is held, and dropped once the answer came", () => {
    const deliver = vi.fn();
    const ended = awaitNodeRunAnswer(RUN);
    expect(holdNodeRunReport(RUN, deliver)).toBe(true);
    ended("answered");
    expect(deliver).not.toHaveBeenCalled();
  });

  it("is delivered once when the answer is lost", () => {
    const deliver = vi.fn();
    const ended = awaitNodeRunAnswer(RUN);
    holdNodeRunReport(RUN, deliver);
    ended("lost");
    expect(deliver).toHaveBeenCalledOnce();
    expect(holdNodeRunReport(RUN, deliver)).toBe(false);
  });

  it.each([
    ["another computer", { ...RUN, nodeId: "computer-b" }],
    ["another chat", { ...RUN, sessionKey: "agent:main:two" }],
    ["another run", { ...RUN, runId: "run-2" }],
  ])("leaves the report of %s alone, while it waits and after", (_name, other) => {
    const ended = awaitNodeRunAnswer(RUN);
    expect(holdNodeRunReport(other, vi.fn())).toBe(false);
    ended("answered");
    expect(holdNodeRunReport(other, vi.fn())).toBe(false);
  });

  it("is recognized for a minute after the answer, and then forgotten", () => {
    awaitNodeRunAnswer(RUN)("answered");
    vi.advanceTimersByTime(59_000);
    expect(holdNodeRunReport(RUN, vi.fn())).toBe(true);
    vi.advanceTimersByTime(2_000);
    expect(holdNodeRunReport(RUN, vi.fn())).toBe(false);
  });

  it("is not lost to the cleanup of an earlier wait for the same run", () => {
    awaitNodeRunAnswer(RUN)("answered");
    vi.advanceTimersByTime(30_000);
    awaitNodeRunAnswer(RUN);
    vi.advanceTimersByTime(40_000);
    expect(holdNodeRunReport(RUN, vi.fn())).toBe(true);
  });
});
