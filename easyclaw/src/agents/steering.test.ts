import { afterEach, describe, expect, it, vi } from "vitest";
import { __testing, setActiveEmbeddedRun } from "./pi-embedded-runner/runs.js";
import {
  buildMidTurnSteeringPromptSection,
  formatMidTurnSteerText,
  MID_TURN_RUNTIME_HEADER,
  MID_TURN_USER_HEADER,
  steerIntoActiveRun,
} from "./steering.js";

type RunHandle = Parameters<typeof setActiveEmbeddedRun>[1];

function createRunHandle(overrides: Partial<RunHandle> = {}): RunHandle {
  return {
    queueMessage: async () => {},
    steerCustom: () => {},
    isStreaming: () => true,
    isCompacting: () => false,
    abort: () => {},
    ...overrides,
  };
}

describe("mid-turn steering", () => {
  afterEach(() => {
    __testing.resetActiveEmbeddedRuns();
    vi.restoreAllMocks();
  });

  it("wraps user text with the user header", () => {
    const wrapped = formatMidTurnSteerText("please also check the logs");
    expect(wrapped).toBe(`${MID_TURN_USER_HEADER}\n\nplease also check the logs`);
  });

  it("wraps runtime text with the runtime header", () => {
    const wrapped = formatMidTurnSteerText("task finished", "runtime");
    expect(wrapped).toBe(`${MID_TURN_RUNTIME_HEADER}\n\ntask finished`);
  });

  it("injects a hidden custom message carrying the enveloped text", () => {
    const steerCustom = vi.fn();
    setActiveEmbeddedRun("session-steer", createRunHandle({ steerCustom }));

    const steered = steerIntoActiveRun("session-steer", "new instructions");
    expect(steered).toBe(true);
    // Hidden from the transcript: delivered as a custom_message, not a plain
    // user-role steer (which would render as a duplicate/enveloped bubble).
    expect(steerCustom).toHaveBeenCalledTimes(1);
    const message = steerCustom.mock.calls[0]?.[0];
    expect(message).toMatchObject({
      customType: "openclaw.mid_turn_message",
      display: false,
      details: { source: "user" },
    });
    expect(message.content).toBe(`${MID_TURN_USER_HEADER}\n\nnew instructions`);
  });

  it("tags runtime-sourced injections with the runtime source", () => {
    const steerCustom = vi.fn();
    setActiveEmbeddedRun("session-runtime", createRunHandle({ steerCustom }));

    steerIntoActiveRun("session-runtime", "a subagent finished", { source: "runtime" });
    const message = steerCustom.mock.calls[0]?.[0];
    expect(message.details).toEqual({ source: "runtime" });
    expect(message.content.startsWith(MID_TURN_RUNTIME_HEADER)).toBe(true);
  });

  it("returns false when there is no active run", () => {
    expect(steerIntoActiveRun("session-missing", "hello")).toBe(false);
  });

  it("returns false when the run is not streaming", () => {
    setActiveEmbeddedRun("session-idle", createRunHandle({ isStreaming: () => false }));
    expect(steerIntoActiveRun("session-idle", "hello")).toBe(false);
  });

  it("prompt section names both markers and notes they are hidden", () => {
    const section = buildMidTurnSteeringPromptSection().join("\n");
    expect(section).toContain("## Mid-turn messages");
    expect(section).toContain("[Mid-turn message");
    expect(section).toContain("[Mid-turn runtime event");
    expect(section).toContain("not shown in the human transcript");
  });
});
