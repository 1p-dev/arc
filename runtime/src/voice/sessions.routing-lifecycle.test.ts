import { beforeEach, describe, expect, it, vi } from "vitest";

const { appendSystemEntryInSessionLane, beginVoiceRoutingSession, endVoiceRoutingSession } =
  vi.hoisted(() => ({
    appendSystemEntryInSessionLane: vi.fn(),
    beginVoiceRoutingSession: vi.fn(),
    endVoiceRoutingSession: vi.fn(),
  }));

// Doubled at the modules `sessions.ts` imports, not at a seam: chunk 12 moved
// this code into the gateway, so a double aimed at `easy/plugin-sdk/*` would
// be inert and the suite would pass for the wrong reason.
vi.mock("../agents/routing/voice-session.js", () => ({
  beginVoiceRoutingSession,
  endVoiceRoutingSession,
}));

vi.mock("../gateway/system-entry.js", () => ({
  appendSystemEntryInSessionLane,
}));

vi.mock("../sessions/surface-presence.js", () => ({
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
} from "./sessions.js";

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
