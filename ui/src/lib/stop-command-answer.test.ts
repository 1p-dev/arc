import { describe, expect, it } from "vitest";
import { isStopCommandAnswer } from "./stop-command-answer";

describe("the runtime's answer to a stop typed as a message", () => {
  it("is the runs it stopped, with no run of its own", () => {
    expect(isStopCommandAnswer({ ok: true, aborted: true, runIds: ["run-1"] })).toBe(true);
    expect(isStopCommandAnswer({ ok: true, aborted: false, runIds: [] })).toBe(true);
  });

  it("is not an ordinary send's answer, or nothing", () => {
    expect(isStopCommandAnswer({ runId: "run-2", status: "started" })).toBe(false);
    expect(isStopCommandAnswer({ runId: "run-3", aborted: true, runIds: [] })).toBe(false);
    expect(isStopCommandAnswer(undefined)).toBe(false);
    expect(isStopCommandAnswer({ ok: true })).toBe(false);
    expect(isStopCommandAnswer({ ok: false, aborted: false, runIds: [] })).toBe(false);
  });
});
