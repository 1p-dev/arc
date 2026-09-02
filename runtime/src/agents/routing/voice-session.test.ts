import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  beginVoiceRoutingSession,
  endVoiceRoutingSession,
  noteVoiceRoutingModelSelection,
  resetVoiceRoutingSessionsForTests,
  shouldVoiceRouteOverrideSessionModel,
} from "./voice-session.js";

const SESSION_KEY = "agent:main:aa:voice-test";

describe("voice routing session lifecycle", () => {
  beforeEach(() => {
    resetVoiceRoutingSessionsForTests();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-15T12:00:00.000Z"));
  });

  afterEach(() => {
    resetVoiceRoutingSessionsForTests();
    vi.useRealTimers();
  });

  it("preserves a model takeover across reconnects of the same call", () => {
    beginVoiceRoutingSession({ sessionKey: SESSION_KEY, instanceId: "call-1" });
    expect(shouldVoiceRouteOverrideSessionModel(SESSION_KEY)).toBe(true);

    expect(noteVoiceRoutingModelSelection(SESSION_KEY)).toBe(true);
    expect(shouldVoiceRouteOverrideSessionModel(SESSION_KEY)).toBe(false);

    beginVoiceRoutingSession({ sessionKey: SESSION_KEY, instanceId: "call-1" });
    expect(shouldVoiceRouteOverrideSessionModel(SESSION_KEY)).toBe(false);
  });

  it("resets to automatic voice routing for a new call instance", () => {
    beginVoiceRoutingSession({ sessionKey: SESSION_KEY, instanceId: "call-1" });
    noteVoiceRoutingModelSelection(SESSION_KEY);

    beginVoiceRoutingSession({ sessionKey: SESSION_KEY, instanceId: "call-2" });

    expect(shouldVoiceRouteOverrideSessionModel(SESSION_KEY)).toBe(true);
  });

  it("only lets the matching call instance clear the state", () => {
    beginVoiceRoutingSession({ sessionKey: SESSION_KEY, instanceId: "call-2" });
    noteVoiceRoutingModelSelection(SESSION_KEY);

    expect(endVoiceRoutingSession({ sessionKey: SESSION_KEY, instanceId: "call-1" })).toBe(false);
    expect(shouldVoiceRouteOverrideSessionModel(SESSION_KEY)).toBe(false);
    expect(endVoiceRoutingSession({ sessionKey: SESSION_KEY, instanceId: "call-2" })).toBe(true);
    expect(noteVoiceRoutingModelSelection(SESSION_KEY)).toBe(false);
  });

  it("expires abandoned state without persistence", () => {
    beginVoiceRoutingSession({ sessionKey: SESSION_KEY, instanceId: "call-1" });
    noteVoiceRoutingModelSelection(SESSION_KEY);

    vi.advanceTimersByTime(24 * 60 * 60 * 1_000 + 1);

    expect(noteVoiceRoutingModelSelection(SESSION_KEY)).toBe(false);
    expect(shouldVoiceRouteOverrideSessionModel(SESSION_KEY)).toBe(true);
  });
});
