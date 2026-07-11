import { afterEach, describe, expect, it, vi } from "vitest";
import { stripEnvelope } from "../shared/chat-envelope.js";
import { __testing, setActiveEmbeddedRun } from "./pi-embedded-runner/runs.js";
import { __testingPendingSteers, notifyMidTurnSteerDrained } from "./steering-pending.js";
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
    steerUser: (text: string) => ({ role: "user", content: [{ type: "text", text }] }),
    isStreaming: () => true,
    isCompacting: () => false,
    abort: () => {},
    ...overrides,
  };
}

describe("mid-turn steering", () => {
  afterEach(() => {
    __testing.resetActiveEmbeddedRuns();
    __testingPendingSteers.reset();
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

  it("user steers are visible user-role injections with drain tracking", () => {
    const steerUser = vi.fn((text: string) => ({ role: "user", text }));
    setActiveEmbeddedRun("session-steer", createRunHandle({ steerUser }));
    const onDrained = vi.fn();

    const steered = steerIntoActiveRun("session-steer", "new instructions", {
      steerId: "run-1",
      onDrained,
    });
    expect(steered).toBe(true);
    expect(steerUser).toHaveBeenCalledWith(`${MID_TURN_USER_HEADER}\n\nnew instructions`);

    // The exact queued object is the drain-identity token.
    const ref = steerUser.mock.results[0]?.value as object;
    expect(notifyMidTurnSteerDrained(ref)).toBe(true);
    expect(onDrained).toHaveBeenCalledTimes(1);
  });

  it("runtime steers stay hidden custom messages without drain tracking", () => {
    const steerCustom = vi.fn();
    setActiveEmbeddedRun("session-runtime", createRunHandle({ steerCustom }));

    const steered = steerIntoActiveRun("session-runtime", "a subagent finished", {
      source: "runtime",
    });
    expect(steered).toBe(true);
    const message = steerCustom.mock.calls[0]?.[0];
    expect(message).toMatchObject({
      customType: "openclaw.mid_turn_message",
      display: false,
      details: { source: "runtime" },
    });
    expect(message.content.startsWith(MID_TURN_RUNTIME_HEADER)).toBe(true);
    expect(__testingPendingSteers.size()).toBe(0);
  });

  it("returns false and registers nothing when there is no active run", () => {
    expect(steerIntoActiveRun("session-missing", "hello", { onDrained: vi.fn() })).toBe(false);
    expect(__testingPendingSteers.size()).toBe(0);
  });

  it("returns false when the run is not streaming", () => {
    setActiveEmbeddedRun("session-idle", createRunHandle({ isStreaming: () => false }));
    expect(steerIntoActiveRun("session-idle", "hello")).toBe(false);
  });

  it("display strip removes the mid-turn marker (and an inner channel envelope)", () => {
    expect(stripEnvelope(formatMidTurnSteerText("also check the logs"))).toBe(
      "also check the logs",
    );
    expect(
      stripEnvelope(`${MID_TURN_USER_HEADER}\n\n[WebChat 2026-07-11 21:30] also check the logs`),
    ).toBe("also check the logs");
    // Several stacked leading envelopes (mid-turn + inbound context + channel)
    // must all strip, not just the first two.
    expect(
      stripEnvelope(
        `${MID_TURN_USER_HEADER}\n\n[2026-07-11T21:30Z]\n[WebChat 2026-07-11 21:30] also check the logs`,
      ),
    ).toBe("also check the logs");
    expect(stripEnvelope(formatMidTurnSteerText("internal event", "runtime"))).toBe(
      "internal event",
    );
  });

  it("prompt section names both markers", () => {
    const section = buildMidTurnSteeringPromptSection().join("\n");
    expect(section).toContain("## Mid-turn messages");
    expect(section).toContain("[Mid-turn message");
    expect(section).toContain("[Mid-turn runtime event");
  });
});
