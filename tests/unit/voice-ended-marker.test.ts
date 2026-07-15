import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { recordSurfaceChange } = vi.hoisted(() => ({
  recordSurfaceChange: vi.fn(),
}));

vi.mock("../../plugin/src/surface-presence.js", () => ({
  attachSurface: vi.fn(),
  detachSurface: vi.fn(),
  recordSurfaceChange,
}));

import {
  acknowledgeVoiceSessionPreparation,
  armVoiceSessionPreparationLease,
  endVoiceSession,
  getVoiceSession,
  recordVoiceCallEnded,
  startVoiceSession,
} from "../../plugin/src/voice-sessions.js";

describe("voice call ended marker", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    recordSurfaceChange.mockReset();
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it("retries when a failed call ends before its transcript exists", async () => {
    recordSurfaceChange
      .mockReturnValueOnce({ ok: false, error: "transcript file not found" })
      .mockReturnValue({ ok: true });
    const session = startVoiceSession({
      agentId: "main",
      callId: "ended-marker-retry",
      sessionKey: "agent:main:aa:ended-marker-retry",
    });
    const ended = endVoiceSession({ sessionKey: session.sessionKey });

    recordVoiceCallEnded(ended!);
    expect(recordSurfaceChange).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1000);
    expect(recordSurfaceChange).toHaveBeenCalledTimes(2);
  });

  it("does not write a stale ended marker after a new call becomes active", async () => {
    recordSurfaceChange.mockReturnValue({ ok: false, error: "transcript file not found" });
    const sessionKey = "agent:main:aa:ended-marker-new-call";
    const first = startVoiceSession({ agentId: "main", callId: "ended-marker-new-call", sessionKey });
    const ended = endVoiceSession({ sessionKey });
    recordVoiceCallEnded(ended!);

    startVoiceSession({ agentId: "main", callId: first.callId, sessionKey });
    await vi.advanceTimersByTimeAsync(10_000);

    expect(recordSurfaceChange).toHaveBeenCalledTimes(1);
    endVoiceSession({ sessionKey });
  });

  it("requires every supplied locator to match the active call", () => {
    const sessionKey = "agent:main:aa:stale-cleanup";
    const active = startVoiceSession({
      agentId: "main",
      callId: "new-call",
      sessionKey,
    });

    expect(endVoiceSession({
      sessionKey,
      callId: "old-call",
      instanceId: active.instanceId,
    })).toBeUndefined();
    expect(endVoiceSession({
      sessionKey,
      callId: active.callId,
      instanceId: "old-instance",
    })).toBeUndefined();
    expect(getVoiceSession({ sessionKey })).toEqual(active);

    endVoiceSession({
      sessionKey,
      callId: active.callId,
      instanceId: active.instanceId,
    });
  });

  it("requires the attempt token to end sessions created by capable clients", () => {
    const sessionKey = "agent:main:aa:strict-instance-cleanup";
    const active = startVoiceSession({
      agentId: "main",
      callId: "strict-call",
      sessionKey,
      instanceIdRequired: true,
    });

    expect(endVoiceSession({
      sessionKey,
      callId: active.callId,
    })).toBeUndefined();
    expect(getVoiceSession({ sessionKey })).toEqual(active);

    expect(endVoiceSession({
      sessionKey,
      callId: active.callId,
      instanceId: active.instanceId,
    })?.instanceId).toBe(active.instanceId);
  });

  it("restores a supplied instance only when no newer record exists", () => {
    const sessionKey = "agent:main:aa:restored-instance";
    const restored = startVoiceSession({
      agentId: "main",
      callId: "restored-call",
      instanceId: "restored-instance",
      sessionKey,
    });
    expect(restored.instanceId).toBe("restored-instance");

    const reconnect = startVoiceSession({
      agentId: "main",
      callId: "restored-call",
      instanceId: "restored-instance",
      sessionKey,
    });
    expect(reconnect.instanceId).toBe("restored-instance");
    expect(() => startVoiceSession({
      agentId: "main",
      callId: "restored-call",
      instanceId: "stale-reassertion",
      sessionKey,
    })).toThrow("Voice session was replaced by a newer call");
    expect(getVoiceSession({ sessionKey })?.instanceId).toBe("restored-instance");
    endVoiceSession({ sessionKey });
  });

  it("ends an abandoned prepared call when its lease expires", async () => {
    recordSurfaceChange.mockReturnValue({ ok: true });
    const session = startVoiceSession({
      agentId: "main",
      callId: "abandoned-prepare",
      sessionKey: "agent:main:aa:abandoned-prepare",
    });
    armVoiceSessionPreparationLease(session, 1000);

    await vi.advanceTimersByTimeAsync(1000);

    expect(getVoiceSession({ sessionKey: session.sessionKey })).toBeUndefined();
    expect(recordSurfaceChange).toHaveBeenCalledWith(expect.objectContaining({
      idempotencyKey: `voice-end:${session.instanceId}`,
    }));
  });

  it("keeps an acknowledged prepared call active", async () => {
    const session = startVoiceSession({
      agentId: "main",
      callId: "acknowledged-prepare",
      sessionKey: "agent:main:aa:acknowledged-prepare",
    });
    armVoiceSessionPreparationLease(session, 1000);

    expect(acknowledgeVoiceSessionPreparation({
      sessionKey: session.sessionKey,
      callId: session.callId,
      instanceId: session.instanceId,
    })).toEqual(session);
    await vi.advanceTimersByTimeAsync(1000);

    expect(getVoiceSession({ sessionKey: session.sessionKey })).toEqual(session);
    endVoiceSession({ sessionKey: session.sessionKey });
  });

  it("requires the attempt token to acknowledge sessions from capable clients", () => {
    const session = startVoiceSession({
      agentId: "main",
      callId: "strict-acknowledgement",
      sessionKey: "agent:main:aa:strict-acknowledgement",
      instanceIdRequired: true,
    });
    armVoiceSessionPreparationLease(session, 1000);

    expect(acknowledgeVoiceSessionPreparation({
      sessionKey: session.sessionKey,
      callId: session.callId,
    })).toBeUndefined();
    expect(acknowledgeVoiceSessionPreparation({
      sessionKey: session.sessionKey,
      callId: session.callId,
      instanceId: session.instanceId,
    })).toEqual(session);

    endVoiceSession({
      sessionKey: session.sessionKey,
      callId: session.callId,
      instanceId: session.instanceId,
    });
  });
});
