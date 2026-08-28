import { beforeEach, describe, expect, it, vi } from "vitest";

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
  configureVoicePrimeRuntime,
  endVoiceSession,
  primeVoiceCall,
  recordVoiceCallEnded,
  startVoiceSession,
  type VoiceSessionRecord,
} from "../../plugin/src/voice-sessions.js";

const makeSession = (instanceId: string): VoiceSessionRecord => ({
  agentId: "main",
  callId: "call-model-routing",
  instanceId,
  sessionKey: "agent:main:aa:voice-model-routing",
  transport: "pipecat",
  startedAt: "2026-07-15T12:00:00.000Z",
  updatedAt: "2026-07-15T12:00:00.000Z",
});

describe("voice model routing lifecycle wiring", () => {
  beforeEach(() => {
    appendSystemEntryInSessionLane.mockReset().mockResolvedValue({ ok: true });
    beginVoiceRoutingSession.mockReset();
    endVoiceRoutingSession.mockReset();
  });

  it("uses the stable call instance across a genuine start and reconnect, then releases it", async () => {
    const run = vi.fn().mockResolvedValue({ runId: "prime-run" });
    configureVoicePrimeRuntime(run);
    const expected = makeSession("instance-model-routing");
    const started = startVoiceSession(expected);
    const reconnected = startVoiceSession(expected);

    expect(reconnected.instanceId).toBe(started.instanceId);
    await primeVoiceCall(started);
    await primeVoiceCall(reconnected);

    expect(beginVoiceRoutingSession).toHaveBeenNthCalledWith(1, {
      sessionKey: started.sessionKey,
      instanceId: started.instanceId,
    });
    expect(beginVoiceRoutingSession).toHaveBeenNthCalledWith(2, {
      sessionKey: started.sessionKey,
      instanceId: started.instanceId,
    });
    expect(beginVoiceRoutingSession.mock.invocationCallOrder[0]).toBeLessThan(
      run.mock.invocationCallOrder[0],
    );

    const ended = endVoiceSession({
      sessionKey: started.sessionKey,
      callId: started.callId,
      instanceId: started.instanceId,
    });
    expect(ended).toBeDefined();
    expect(endVoiceRoutingSession).toHaveBeenCalledWith({
      sessionKey: started.sessionKey,
      instanceId: started.instanceId,
    });
    recordVoiceCallEnded(ended!);
  });

  it("releases routing state when the prime fails", async () => {
    const session = makeSession("instance-prime-failed");
    configureVoicePrimeRuntime(vi.fn().mockRejectedValue(new Error("prime failed")));

    await expect(primeVoiceCall(session)).rejects.toThrow("prime failed");

    expect(endVoiceRoutingSession).toHaveBeenCalledWith({
      sessionKey: session.sessionKey,
      instanceId: session.instanceId,
    });
  });
});
