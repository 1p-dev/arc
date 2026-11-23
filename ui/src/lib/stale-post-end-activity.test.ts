import { describe, expect, it } from "vitest";
import {
  classifyPostEndActivity,
  STALE_POST_END_ACTIVITY_MS,
  type ClearedRun,
} from "@/lib/stale-post-end-activity";

const clearedRun: ClearedRun = { sessionKey: "chat-a", runId: "run-1", at: 10_000 };
const ended = { isRunning: false, runClearedAt: 10_000, clearedRun, sessionKey: "chat-a", now: 11_250 };
const running = (activeRunId: string | null) => ({ active: true, state: "running", activeRunId });

describe("classifyPostEndActivity", () => {
  it("holds a reading that names the run just ended", () => {
    expect(classifyPostEndActivity(running("run-1"), ended)).toBe("ended-run");
  });

  it("applies a reading that names another run at once", () => {
    expect(classifyPostEndActivity(running("run-2"), ended)).toBe("apply");
  });

  it("calls a reading ambiguous when either run id is unknown", () => {
    expect(classifyPostEndActivity(running(null), ended)).toBe("ambiguous");
    expect(classifyPostEndActivity(running("run-2"), { ...ended, clearedRun: { ...clearedRun, runId: null } }))
      .toBe("ambiguous");
  });

  it("does not trust a cleared run from another chat or an older clear", () => {
    expect(classifyPostEndActivity(running("run-2"), { ...ended, sessionKey: "chat-b" })).toBe("ambiguous");
    expect(classifyPostEndActivity(running("run-2"), { ...ended, runClearedAt: 10_500, now: 11_500 }))
      .toBe("ambiguous");
  });

  it("applies a queued turn and a tool continuation, which are the next turn", () => {
    expect(classifyPostEndActivity({ active: true, state: "queued", activeRunId: "run-1" }, ended)).toBe("apply");
    expect(classifyPostEndActivity({ active: true, state: "tool_continuation", activeRunId: "run-1" }, ended))
      .toBe("apply");
  });

  it("applies any reading once the window has passed", () => {
    const later = { ...ended, now: ended.runClearedAt + STALE_POST_END_ACTIVITY_MS };
    expect(classifyPostEndActivity(running("run-1"), later)).toBe("apply");
    expect(classifyPostEndActivity(running(null), later)).toBe("apply");
  });

  it("applies while a run is tracked, and an inactive reading", () => {
    expect(classifyPostEndActivity(running("run-1"), { ...ended, isRunning: true })).toBe("apply");
    expect(classifyPostEndActivity({ active: false, state: "idle" }, ended)).toBe("apply");
  });

  it("applies when no run has ended yet or the clock is unusable", () => {
    expect(classifyPostEndActivity(running(null), { ...ended, runClearedAt: 0, clearedRun: null, now: 1_000_000 }))
      .toBe("apply");
    expect(classifyPostEndActivity(running(null), { ...ended, now: Number.NaN })).toBe("apply");
    expect(classifyPostEndActivity(running(null), { ...ended, now: ended.runClearedAt - 1 })).toBe("apply");
  });
});
