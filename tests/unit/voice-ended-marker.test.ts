import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { appendSystemEntryInSessionLane, beginVoiceRoutingSession, endVoiceRoutingSession } =
  vi.hoisted(() => ({
    appendSystemEntryInSessionLane: vi.fn(),
    beginVoiceRoutingSession: vi.fn(),
    endVoiceRoutingSession: vi.fn(),
  }));

vi.mock("openclaw/plugin-sdk/routing", () => ({
  beginVoiceRoutingSession,
  endVoiceRoutingSession,
}));

vi.mock("openclaw/plugin-sdk/system-entry", () => ({
  appendSystemEntryInSessionLane,
}));

vi.mock("openclaw/plugin-sdk/easy-sessions", () => ({
  // A bare factory, not importOriginal: this seam's real module reaches the
  // gateway's system-entry writer and, through it, the channel extensions,
  // which the plugin test lane cannot resolve. So every export is named here
  // with an inert default and the cases below override what they need.
  attachSurface: vi.fn(),
  refreshSurface: vi.fn(),
  detachSurface: vi.fn(),
  getActiveSurfaces: vi.fn(() => []),
  hasDynamicSurface: vi.fn(() => false),
  recordSurfaceChange: vi.fn(),
  buildSurfaceContext: vi.fn(() => undefined),
  RPC_ATTACHABLE_SURFACES: new Set(["webchat", "site-assist", "easy-rider", "forge"]),
  attachSurface: vi.fn(),
  detachSurface: vi.fn(),
}));

import {
  acknowledgeVoiceSessionPreparation,
  armVoiceSessionPreparationLease,
  buildVoiceCallStartedEntry,
  configureVoicePrimeRuntime,
  endVoiceSession,
  getVoiceSession,
  primeVoiceCall,
  recordVoiceCallEnded,
  startVoiceSession,
} from "../../plugin/src/voice-sessions.js";

describe("voice call ended marker", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    appendSystemEntryInSessionLane.mockReset();
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it("retries when a failed call ends before its transcript exists", async () => {
    appendSystemEntryInSessionLane
      .mockResolvedValueOnce({ ok: false, error: "transcript file not found" })
      .mockResolvedValue({ ok: true });
    const session = startVoiceSession({
      agentId: "main",
      callId: "ended-marker-retry",
      sessionKey: "agent:main:aa:ended-marker-retry",
    });
    const ended = endVoiceSession({ sessionKey: session.sessionKey });

    recordVoiceCallEnded(ended!);
    expect(appendSystemEntryInSessionLane).toHaveBeenCalledTimes(1);

    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(1000);
    expect(appendSystemEntryInSessionLane).toHaveBeenCalledTimes(2);
  });

  it("does not write a stale ended marker after a new call becomes active", async () => {
    appendSystemEntryInSessionLane.mockResolvedValue({
      ok: false,
      error: "transcript file not found",
    });
    const sessionKey = "agent:main:aa:ended-marker-new-call";
    const first = startVoiceSession({ agentId: "main", callId: "ended-marker-new-call", sessionKey });
    const ended = endVoiceSession({ sessionKey });
    recordVoiceCallEnded(ended!);

    startVoiceSession({ agentId: "main", callId: first.callId, sessionKey });
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(10_000);

    expect(appendSystemEntryInSessionLane).toHaveBeenCalledTimes(1);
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
    appendSystemEntryInSessionLane.mockResolvedValue({ ok: true });
    const session = startVoiceSession({
      agentId: "main",
      callId: "abandoned-prepare",
      sessionKey: "agent:main:aa:abandoned-prepare",
    });
    armVoiceSessionPreparationLease(session, 1000);

    await vi.advanceTimersByTimeAsync(1000);

    expect(getVoiceSession({ sessionKey: session.sessionKey })).toBeUndefined();
    expect(appendSystemEntryInSessionLane).toHaveBeenCalledWith(expect.objectContaining({
      idempotencyKey: `voice-end:${session.instanceId}`,
      rollupKey: "voice:call-state",
      data: expect.objectContaining({
        instanceId: session.instanceId,
        callId: session.callId,
      }),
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

describe("voice call prime", () => {
  it("keeps the gateway runner when a hook-only plugin context registers later", async () => {
    const gatewayRun = vi.fn().mockResolvedValue({ runId: "gateway-prime-run" });
    const hookOnlyRun = vi.fn().mockRejectedValue(
      new Error("Plugin runtime subagent methods are only available during a gateway request."),
    );
    configureVoicePrimeRuntime(gatewayRun);
    configureVoicePrimeRuntime(hookOnlyRun);
    const session = startVoiceSession({
      agentId: "main",
      callId: "multi-context-prime",
      sessionKey: "agent:main:aa:multi-context-prime",
    });

    await expect(primeVoiceCall(session)).resolves.toEqual({ runId: "gateway-prime-run" });

    expect(hookOnlyRun).toHaveBeenCalledOnce();
    expect(gatewayRun).toHaveBeenCalledOnce();
  });

  it("uses the typed start entry as one invisible per-instance turn", async () => {
    const run = vi.fn().mockResolvedValue({ runId: "prime-run" });
    configureVoicePrimeRuntime(run);
    const session = startVoiceSession({
      agentId: "main",
      callId: "typed-prime",
      sessionKey: "agent:main:aa:typed-prime",
    });

    await expect(primeVoiceCall(session)).resolves.toEqual({ runId: "prime-run" });

    const entry = buildVoiceCallStartedEntry(session);
    expect(run).toHaveBeenCalledWith({
      sessionKey: session.sessionKey,
      message: "Prepare the live voice call from its typed call-start entry.",
      deliver: false,
      idempotencyKey: `voice-prime:${session.instanceId}`,
      routing: { surface: "voice", voiceMode: true },
      inputSystemEntry: entry,
      suppressAssistantDisplay: true,
    });
    expect(entry).toMatchObject({
      type: "mode-change",
      rollupKey: "voice:call-state",
      modelContextLimit: 1,
      idempotencyKey: `voice-start:${session.instanceId}`,
      data: {
        instanceId: session.instanceId,
        callId: session.callId,
        mode: "live-voice",
        enabled: true,
        event: "call-started",
      },
    });
    expect(entry.text).toContain("channel-voice skill is force-loaded for this turn");
    expect(entry.text).toContain("follow it now");
    expect(entry.text).not.toContain("skills_load");
    endVoiceSession({ sessionKey: session.sessionKey });
  });
});
