import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const {
  appendSystemEntryInSessionLane,
  beginVoiceRoutingSession,
  endVoiceRoutingSession,
  ensureAppendableSession,
  pinRemoteLiveVoiceSkill,
  sessionIndexOnStart,
} = vi.hoisted(() => ({
  appendSystemEntryInSessionLane: vi.fn(),
  beginVoiceRoutingSession: vi.fn(),
  endVoiceRoutingSession: vi.fn(),
  ensureAppendableSession: vi.fn(),
  pinRemoteLiveVoiceSkill: vi.fn(),
  sessionIndexOnStart: vi.fn(),
}));

// Doubled at the modules `sessions.ts` imports, not at a seam: chunk 12 moved
// this code into the runtime, so a double aimed at `player-one/plugin-sdk/*` would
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

vi.mock("../sessions/chat-append-session.js", () => ({
  ensureAppendableSession,
}));

vi.mock("../chat-catalog/session-index.js", () => ({
  sessionIndexOnStart,
}));

vi.mock("./remote-live-voice.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./remote-live-voice.js")>()),
  pinRemoteLiveVoiceSkill,
}));

import { REMOTE_LIVE_VOICE_SKILL } from "./remote-live-voice.js";
import {
  acknowledgeVoiceSessionPreparation,
  armVoiceSessionPreparationLease,
  buildVoiceCallStartedEntry,
  configureVoicePrimeRuntime,
  endVoiceSession,
  getVoiceSession,
  primeVoiceCall,
  recordVoiceCallEnded,
  recordVoiceCallStartFailed,
  startVoiceSession,
} from "./sessions.js";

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

    expect(
      endVoiceSession({
        sessionKey,
        callId: "old-call",
        instanceId: active.instanceId,
      }),
    ).toBeUndefined();
    expect(
      endVoiceSession({
        sessionKey,
        callId: active.callId,
        instanceId: "old-instance",
      }),
    ).toBeUndefined();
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

    expect(
      endVoiceSession({
        sessionKey,
        callId: active.callId,
      }),
    ).toBeUndefined();
    expect(getVoiceSession({ sessionKey })).toEqual(active);

    expect(
      endVoiceSession({
        sessionKey,
        callId: active.callId,
        instanceId: active.instanceId,
      })?.instanceId,
    ).toBe(active.instanceId);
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
    expect(() =>
      startVoiceSession({
        agentId: "main",
        callId: "restored-call",
        instanceId: "stale-reassertion",
        sessionKey,
      }),
    ).toThrow("Voice session was replaced by a newer call");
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
    expect(appendSystemEntryInSessionLane).toHaveBeenCalledWith(
      expect.objectContaining({
        idempotencyKey: `voice-end:${session.instanceId}`,
        rollupKey: "voice:call-state",
        data: expect.objectContaining({
          instanceId: session.instanceId,
          callId: session.callId,
        }),
      }),
    );
  });

  it("keeps an acknowledged prepared call active", async () => {
    const session = startVoiceSession({
      agentId: "main",
      callId: "acknowledged-prepare",
      sessionKey: "agent:main:aa:acknowledged-prepare",
    });
    armVoiceSessionPreparationLease(session, 1000);

    expect(
      acknowledgeVoiceSessionPreparation({
        sessionKey: session.sessionKey,
        callId: session.callId,
        instanceId: session.instanceId,
      }),
    ).toEqual(session);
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

    expect(
      acknowledgeVoiceSessionPreparation({
        sessionKey: session.sessionKey,
        callId: session.callId,
      }),
    ).toBeUndefined();
    expect(
      acknowledgeVoiceSessionPreparation({
        sessionKey: session.sessionKey,
        callId: session.callId,
        instanceId: session.instanceId,
      }),
    ).toEqual(session);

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
    const hookOnlyRun = vi
      .fn()
      .mockRejectedValue(new Error("Plugin runtime subagent methods are only available during a gateway request."));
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
    expect(run).toHaveBeenCalledWith(
      {
        sessionKey: session.sessionKey,
        message: "Prepare the live voice call from its typed call-start entry.",
        deliver: false,
        idempotencyKey: `voice-prime:${session.instanceId}`,
        routing: { surface: "voice", voiceMode: true },
        inputSystemEntry: entry,
        suppressAssistantDisplay: true,
      },
      { signal: expect.any(AbortSignal) },
    );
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

describe("a remote live voice call's prime (#822)", () => {
  // Fast voice: the provider's voice model is on the call, not the agent.
  const remoteCall = (callId: string) =>
    startVoiceSession({
      agentId: "main",
      callId,
      sessionKey: `agent:main:aa:${callId}`,
      sttProvider: "fixture-voice",
      ttsProvider: "fixture-voice",
      realtimeMode: true,
      realtimeProvider: "fixture-voice",
      realtimeModel: "fixture-voice-model",
    });

  beforeEach(() => {
    appendSystemEntryInSessionLane.mockReset().mockResolvedValue({ ok: true, messageId: "m1" });
    ensureAppendableSession.mockReset().mockResolvedValue({
      agentId: "main",
      sessionId: "fresh-session",
      filePath: "/state/agents/main/sessions/fresh-session.jsonl",
      created: true,
    });
    pinRemoteLiveVoiceSkill.mockReset();
    sessionIndexOnStart.mockReset();
    endVoiceRoutingSession.mockReset();
  });

  it("runs no turn, and writes its start entry into a chat it makes sure exists", async () => {
    const run = vi.fn().mockResolvedValue({ runId: "prime-run" });
    configureVoicePrimeRuntime(run);
    const session = remoteCall("remote-prime");
    try {
      await expect(primeVoiceCall(session)).resolves.toEqual({});

      expect(run).not.toHaveBeenCalled();
      expect(ensureAppendableSession).toHaveBeenCalledWith(session.sessionKey);
      const entry = buildVoiceCallStartedEntry(session);
      expect(entry.data).toMatchObject({ event: "call-started", loadedSkills: [REMOTE_LIVE_VOICE_SKILL] });
      expect(appendSystemEntryInSessionLane).toHaveBeenCalledOnce();
      expect(appendSystemEntryInSessionLane).toHaveBeenCalledWith({ sessionKey: session.sessionKey, ...entry });
      expect(pinRemoteLiveVoiceSkill).toHaveBeenCalledWith("main", session.sessionKey);
      // Its catalogue row names the chat's session id from the start, as a
      // turn's session_start did: trash.move refuses a row without one (#835).
      expect(sessionIndexOnStart).toHaveBeenCalledWith({
        sessionKey: session.sessionKey,
        sessionId: "fresh-session",
        agentId: "main",
        playerOneSessionVersion: undefined,
      });
      // A fresh chat has no entry until something makes one: the pin and every
      // line of the call need it, so it comes first.
      const made = ensureAppendableSession.mock.invocationCallOrder[0];
      expect(made).toBeLessThan(pinRemoteLiveVoiceSkill.mock.invocationCallOrder[0]);
      expect(made).toBeLessThan(appendSystemEntryInSessionLane.mock.invocationCallOrder[0]);
      expect(endVoiceRoutingSession).not.toHaveBeenCalled();
    } finally {
      endVoiceSession({ sessionKey: session.sessionKey });
    }
  });

  it("goes on with the call when its start entry cannot be written", async () => {
    appendSystemEntryInSessionLane.mockResolvedValue({ ok: false, error: "transcript busy" });
    const session = remoteCall("remote-prime-unwritten");
    try {
      await expect(primeVoiceCall(session)).resolves.toEqual({});
      expect(endVoiceRoutingSession).not.toHaveBeenCalled();
    } finally {
      endVoiceSession({ sessionKey: session.sessionKey });
    }
  });

  it("does not start a call whose chat cannot be made, and releases its routing", async () => {
    ensureAppendableSession.mockRejectedValue(new Error("Invalid append session agent id"));
    const session = remoteCall("remote-prime-no-chat");
    try {
      await expect(primeVoiceCall(session)).rejects.toThrow("Invalid append session agent id");
      expect(appendSystemEntryInSessionLane).not.toHaveBeenCalled();
      expect(endVoiceRoutingSession).toHaveBeenCalledWith({
        sessionKey: session.sessionKey,
        instanceId: session.instanceId,
      });
    } finally {
      endVoiceSession({ sessionKey: session.sessionKey });
    }
  });

  it("still primes a call that only could run speech to speech", async () => {
    // A realtime model alone means "available"; only realtimeMode puts the voice model on the call.
    const run = vi.fn().mockResolvedValue({ runId: "chained-prime-run" });
    configureVoicePrimeRuntime(run);
    const session = startVoiceSession({
      agentId: "main",
      callId: "chained-with-realtime-model",
      sessionKey: "agent:main:aa:chained-with-realtime-model",
      sttProvider: "fixture-voice",
      ttsProvider: "fixture-voice",
      realtimeModel: "fixture-voice-model",
    });
    try {
      await expect(primeVoiceCall(session)).resolves.toEqual({ runId: "chained-prime-run" });
      expect(run).toHaveBeenCalledOnce();
      expect(ensureAppendableSession).not.toHaveBeenCalled();
    } finally {
      endVoiceSession({ sessionKey: session.sessionKey });
    }
  });
});

// #903: a call that ended in its first second left its prime running for up
// to 90 s, a model run for a call nobody was on.
describe("a call's end stops its prime", () => {
  /** A runner that holds the turn open until the call's end aborts it, as the gateway's does. */
  function heldRunner() {
    const signals: AbortSignal[] = [];
    const run = vi.fn(
      (_params: unknown, options: { signal: AbortSignal }) =>
        new Promise<{ runId: string }>((_resolve, reject) => {
          signals.push(options.signal);
          options.signal.addEventListener("abort", () =>
            reject(new Error("The voice call ended before it was ready.")),
          );
        }),
    );
    return { run, signals };
  }

  it("aborts the prime of the call that ended, and the prime reports why", async () => {
    const { run, signals } = heldRunner();
    configureVoicePrimeRuntime(run);
    const session = startVoiceSession({
      agentId: "main",
      callId: "prime-abort",
      sessionKey: "agent:main:aa:prime-abort",
    });

    const priming = primeVoiceCall(session);
    await vi.waitFor(() => expect(signals).toHaveLength(1));
    expect(signals[0]?.aborted).toBe(false);

    endVoiceSession({ sessionKey: session.sessionKey, callId: session.callId, instanceId: session.instanceId });

    expect(signals[0]?.aborted).toBe(true);
    await expect(priming).rejects.toThrow("The voice call ended before it was ready.");
  });

  it("leaves a newer call's prime alone when an older instance's end arrives late", async () => {
    const { run, signals } = heldRunner();
    configureVoicePrimeRuntime(run);
    const session = startVoiceSession({
      agentId: "main",
      callId: "prime-newer",
      sessionKey: "agent:main:aa:prime-newer",
    });

    const priming = primeVoiceCall(session);
    await vi.waitFor(() => expect(signals).toHaveLength(1));
    // An end naming another attempt on the same chat matches no call.
    expect(endVoiceSession({ sessionKey: session.sessionKey, instanceId: "attempt-older" })).toBeUndefined();
    expect(signals[0]?.aborted).toBe(false);

    endVoiceSession({ sessionKey: session.sessionKey, instanceId: session.instanceId });
    await expect(priming).rejects.toThrow();
  });

  it("does nothing for a prime that already finished", async () => {
    const run = vi.fn().mockResolvedValue({ runId: "prime-done" });
    configureVoicePrimeRuntime(run);
    const session = startVoiceSession({
      agentId: "main",
      callId: "prime-done",
      sessionKey: "agent:main:aa:prime-done",
    });

    await expect(primeVoiceCall(session)).resolves.toEqual({ runId: "prime-done" });
    const options = (run.mock.calls[0] as unknown[] | undefined)?.[1] as { signal: AbortSignal } | undefined;
    endVoiceSession({ sessionKey: session.sessionKey, instanceId: session.instanceId });
    expect(options?.signal.aborted).toBe(false);
  });
});

// #903: a failed start is recorded in the call's chat as a typed entry the
// agent reads, not as a message in the operator's name.
describe("a failed call start in the chat", () => {
  beforeEach(() => {
    appendSystemEntryInSessionLane.mockReset().mockResolvedValue({ ok: true, messageId: "m1" });
    ensureAppendableSession.mockReset().mockResolvedValue({
      agentId: "main",
      sessionId: "fresh-session",
      filePath: "/state/agents/main/sessions/fresh-session.jsonl",
      created: true,
    });
    sessionIndexOnStart.mockReset();
  });

  it("makes sure the chat exists, then queues a typed error entry with the reason ahead of the ended marker", async () => {
    const session = startVoiceSession({
      agentId: "main",
      callId: "start-failed",
      sessionKey: "agent:main:voice:start-failed",
    });
    const ended = endVoiceSession({ sessionKey: session.sessionKey, instanceId: session.instanceId });
    expect(ended).toBeDefined();

    await recordVoiceCallStartFailed(ended!, "The runtime cannot reach the voice bot (ECONNREFUSED).");
    recordVoiceCallEnded(ended!);

    expect(ensureAppendableSession).toHaveBeenCalledWith(session.sessionKey);
    expect(sessionIndexOnStart).toHaveBeenCalledWith({
      sessionKey: session.sessionKey,
      sessionId: "fresh-session",
      agentId: "main",
      playerOneSessionVersion: undefined,
    });
    expect(appendSystemEntryInSessionLane).toHaveBeenNthCalledWith(1, {
      sessionKey: session.sessionKey,
      type: "system-notice",
      severity: "error",
      text: "Voice call failed to start: The runtime cannot reach the voice bot (ECONNREFUSED).",
      rollupKey: "voice:error",
      data: {
        source: "voice",
        event: "error",
        stage: "start",
        callId: session.callId,
        instanceId: session.instanceId,
        transport: session.transport,
      },
      idempotencyKey: `voice-start-failed:${session.instanceId}`,
    });
    // The call-ended marker comes after it in the same lane.
    expect(appendSystemEntryInSessionLane.mock.calls[1]?.[0]).toMatchObject({
      type: "mode-change",
      data: { event: "call-ended", instanceId: session.instanceId },
    });
  });

  it("writes nothing when the chat cannot be made, and does not throw", async () => {
    ensureAppendableSession.mockRejectedValue(new Error("Invalid append session agent id"));
    const session = startVoiceSession({
      agentId: "main",
      callId: "start-failed-no-chat",
      sessionKey: "agent:main:aa:no-chat",
    });
    const ended = endVoiceSession({ sessionKey: session.sessionKey, instanceId: session.instanceId });

    await expect(recordVoiceCallStartFailed(ended!, "The voice bot did not respond in time.")).resolves.toBeUndefined();
    expect(appendSystemEntryInSessionLane).not.toHaveBeenCalled();
  });
});
