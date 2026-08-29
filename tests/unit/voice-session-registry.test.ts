/**
 * Characterisation pins for the voice call registry (chunk 12-voice).
 *
 * Written against `plugin/src/voice-sessions.ts` BEFORE it moves into the
 * gateway, so the move can be proved behaviour-preserving. What the existing
 * `voice-ended-marker` and `voice-model-routing-lifecycle` suites already pin
 * -- the ended-marker retry, the stale-marker guard, the locator conjunction,
 * the attempt-token rules, the preparation lease, the prime-runtime candidate
 * rule and the routing lifecycle -- is not repeated here. This file pins what
 * nothing covered: the session-key grammar, reconnect versus replacement, the
 * callId index, the surface-presence mirror's exact lines, and the two
 * prompt-visible marker texts byte for byte.
 *
 * Every case mints its own session key: the registry is process-global state,
 * so a shared fixture would let one case read another's leftovers.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const {
  appendSystemEntryInSessionLane,
  attachSurface,
  detachSurface,
  beginVoiceRoutingSession,
  endVoiceRoutingSession,
} = vi.hoisted(() => ({
  appendSystemEntryInSessionLane: vi.fn(async () => ({ ok: true, messageId: "m1" })),
  attachSurface: vi.fn(),
  detachSurface: vi.fn(),
  beginVoiceRoutingSession: vi.fn(),
  endVoiceRoutingSession: vi.fn(),
}));

vi.mock("easy/plugin-sdk/routing", () => ({
  beginVoiceRoutingSession,
  endVoiceRoutingSession,
}));

vi.mock("easy/plugin-sdk/system-entry", () => ({
  appendSystemEntryInSessionLane,
}));

// A bare factory, not importOriginal: the real seam reaches the gateway's
// system-entry writer and through it the channel extensions, which this lane
// cannot resolve. Every export is named with an inert default.
vi.mock("easy/plugin-sdk/easy-sessions", () => ({
  attachSurface,
  refreshSurface: vi.fn(),
  detachSurface,
  getActiveSurfaces: vi.fn(() => []),
  hasDynamicSurface: vi.fn(() => false),
  recordSurfaceChange: vi.fn(),
  buildSurfaceContext: vi.fn(() => undefined),
  RPC_ATTACHABLE_SURFACES: new Set(["webchat", "site-assist", "easy-rider", "forge"]),
}));

import {
  buildVoiceCallStartedEntry,
  buildVoiceSessionKey,
  endVoiceSession,
  getVoiceSession,
  hasActiveVoiceCall,
  isVoiceSessionKey,
  recordVoiceCallEnded,
  startVoiceSession,
  touchVoiceSession,
  VOICE_SKILL,
} from "../../plugin/src/voice-sessions.js";

let seq = 0;
/** Unique per case: the registry is process-global. */
function uniqueCallId(label: string): string {
  seq += 1;
  return `pin-${label}-${seq}-${Math.random().toString(36).slice(2, 8)}`;
}

describe("voice session key grammar", () => {
  it("builds agent:<agentId>:voice:<callId> and defaults the agent to main", () => {
    expect(buildVoiceSessionKey("support", "call-7")).toBe("agent:support:voice:call-7");
    expect(buildVoiceSessionKey("", "call-7")).toBe("agent:main:voice:call-7");
    expect(buildVoiceSessionKey("  ", "call-7")).toBe("agent:main:voice:call-7");
  });

  it("mints a call id when none is supplied", () => {
    const key = buildVoiceSessionKey("main");
    expect(key.startsWith("agent:main:voice:")).toBe(true);
    expect(key.slice("agent:main:voice:".length)).toMatch(/^[0-9a-f-]{36}$/);
    expect(buildVoiceSessionKey("main")).not.toBe(key);
  });

  it("recognises a voice session key only by the :voice: marker", () => {
    expect(isVoiceSessionKey("agent:main:voice:abc")).toBe(true);
    expect(isVoiceSessionKey("agent:main:voice")).toBe(false);
    expect(isVoiceSessionKey("agent:main:web:abc")).toBe(false);
  });

  it("names the force-loaded speech skill", () => {
    expect(VOICE_SKILL).toBe("channel-voice");
  });
});

describe("voice session registration", () => {
  beforeEach(() => {
    attachSurface.mockClear();
    detachSurface.mockClear();
    appendSystemEntryInSessionLane.mockClear();
  });

  it("derives the call id from a :voice: session key when the caller sends none", () => {
    const callId = uniqueCallId("derive");
    const sessionKey = `agent:main:voice:${callId}`;
    const session = startVoiceSession({ sessionKey });
    try {
      expect(session.callId).toBe(callId);
      expect(session.sessionKey).toBe(sessionKey);
      // Defaults, pinned because the RPC relies on them.
      expect(session.agentId).toBe("main");
      expect(session.transport).toBe("pipecat");
      expect(session.instanceId).toMatch(/^[0-9a-f-]{36}$/);
      expect(session.startedAt).toBe(session.updatedAt);
    } finally {
      endVoiceSession({ sessionKey });
    }
  });

  it("mints a session key and a call id when the caller sends neither", () => {
    const session = startVoiceSession({ agentId: "support" });
    try {
      expect(session.sessionKey).toBe(`agent:support:voice:${session.callId}`);
      expect(session.callId).toMatch(/^[0-9a-f-]{36}$/);
    } finally {
      endVoiceSession({ sessionKey: session.sessionKey });
    }
  });

  it("treats a second start on the same chat as a reconnect, keeping the attempt", () => {
    const callId = uniqueCallId("reconnect");
    const sessionKey = `agent:main:chat:${callId}`;
    const first = startVoiceSession({ sessionKey, callId, ttsVoiceId: "alloy" });
    try {
      const again = startVoiceSession({ sessionKey, callId, ttsSpeed: 1.25 });
      expect(again.instanceId).toBe(first.instanceId);
      expect(again.callId).toBe(first.callId);
      expect(again.startedAt).toBe(first.startedAt);
      // A reconnect merges: new values win, absent ones keep the live record's.
      expect(again.ttsVoiceId).toBe("alloy");
      expect(again.ttsSpeed).toBe(1.25);
    } finally {
      endVoiceSession({ sessionKey });
    }
  });

  it("refuses a start that carries a different call id or attempt token", () => {
    const callId = uniqueCallId("replace");
    const sessionKey = `agent:main:chat:${callId}`;
    const live = startVoiceSession({ sessionKey, callId });
    try {
      expect(() => startVoiceSession({ sessionKey, callId: `${callId}-other` })).toThrow(
        "Voice session was replaced by a newer call.",
      );
      expect(() => startVoiceSession({ sessionKey, callId, instanceId: "other-attempt" })).toThrow(
        "Voice session was replaced by a newer call.",
      );
      // Control: the live record survives both refusals unchanged.
      expect(getVoiceSession({ sessionKey })?.instanceId).toBe(live.instanceId);
    } finally {
      endVoiceSession({ sessionKey });
    }
  });

  it("indexes the call id so a lookup by call id alone finds the chat", () => {
    const callId = uniqueCallId("index");
    const sessionKey = `agent:main:chat:${callId}`;
    startVoiceSession({ sessionKey, callId });
    try {
      expect(getVoiceSession({ callId })?.sessionKey).toBe(sessionKey);
      expect(getVoiceSession({ callId: `${callId}-absent` })).toBeUndefined();
      // Neither locator: nothing to resolve.
      expect(getVoiceSession({})).toBeUndefined();
    } finally {
      endVoiceSession({ sessionKey });
    }
  });

  it("answers hasActiveVoiceCall for the live chat only", () => {
    const callId = uniqueCallId("active");
    const sessionKey = `agent:main:chat:${callId}`;
    expect(hasActiveVoiceCall(sessionKey)).toBe(false);
    startVoiceSession({ sessionKey, callId });
    expect(hasActiveVoiceCall(sessionKey)).toBe(true);
    expect(hasActiveVoiceCall("")).toBe(false);
    expect(hasActiveVoiceCall(`${sessionKey}-other`)).toBe(false);
    endVoiceSession({ sessionKey });
    expect(hasActiveVoiceCall(sessionKey)).toBe(false);
  });

  it("touches only a live record", () => {
    vi.useFakeTimers();
    const callId = uniqueCallId("touch");
    const sessionKey = `agent:main:chat:${callId}`;
    const started = startVoiceSession({ sessionKey, callId });
    try {
      expect(touchVoiceSession(`${sessionKey}-absent`)).toBeUndefined();
      vi.setSystemTime(new Date(Date.parse(started.updatedAt) + 5_000));
      const touched = touchVoiceSession(sessionKey);
      expect(touched?.updatedAt).not.toBe(started.updatedAt);
      expect(touched?.instanceId).toBe(started.instanceId);
      expect(getVoiceSession({ callId })?.updatedAt).toBe(touched?.updatedAt);
    } finally {
      endVoiceSession({ sessionKey });
      vi.useRealTimers();
    }
  });
});

describe("voice surface mirror", () => {
  beforeEach(() => {
    attachSurface.mockClear();
    detachSurface.mockClear();
  });

  it("attaches the call with its speech stack and holds it out of the presence sweep", () => {
    const callId = uniqueCallId("surface");
    const sessionKey = `agent:support:chat:${callId}`;
    startVoiceSession({
      sessionKey,
      callId,
      agentId: "support",
      transport: "pipecat",
      sttProvider: "openai",
      sttModel: "gpt-4o-mini-transcribe",
      sttLanguage: "en",
      ttsProvider: "elevenlabs",
      ttsModel: "eleven_flash_v2_5",
      ttsVoiceId: "rachel",
    });
    try {
      expect(attachSurface).toHaveBeenCalledWith(sessionKey, {
        surface: "voice",
        instanceId: callId,
        extraLines: [
          `[Live voice call | Agent: support | Call ID: ${callId} | Transport: pipecat]`,
          "[Speech stack: STT openai/gpt-4o-mini-transcribe (en) | TTS elevenlabs/eleven_flash_v2_5 voice rachel]",
          ],
        firstTurnInstruction:
          "[Your replies are spoken aloud -- follow the voice call speech rules.]",
        persistent: true,
      });
    } finally {
      endVoiceSession({ sessionKey });
    }
  });

  it("omits the speech-stack line when no provider or model is known", () => {
    const callId = uniqueCallId("nostack");
    const sessionKey = `agent:main:chat:${callId}`;
    startVoiceSession({ sessionKey, callId });
    try {
      const [, attachment] = attachSurface.mock.calls.at(-1) as [string, { extraLines: string[] }];
      expect(attachment.extraLines).toHaveLength(1);
      expect(attachment.extraLines[0]).toContain("[Live voice call |");
    } finally {
      endVoiceSession({ sessionKey });
    }
  });

  it("detaches the surface and drops the call-id index when the call ends", () => {
    const callId = uniqueCallId("takeover");
    const sessionKey = `agent:main:chat:${callId}`;
    startVoiceSession({ sessionKey, callId });
    detachSurface.mockClear();
    endVoiceSession({ sessionKey });
    expect(detachSurface).toHaveBeenCalledWith(sessionKey, "voice", callId);
    expect(getVoiceSession({ callId })).toBeUndefined();

    // A restart on the same chat is a genuinely new attempt: fresh instance,
    // fresh startedAt, and the new call id indexed in place of the old.
    const second = startVoiceSession({ sessionKey, callId: `${callId}-b` });
    try {
      expect(second.callId).toBe(`${callId}-b`);
      expect(getVoiceSession({ callId: `${callId}-b` })?.sessionKey).toBe(sessionKey);
      expect(getVoiceSession({ callId })).toBeUndefined();
    } finally {
      endVoiceSession({ sessionKey });
    }
  });
});

describe("voice call marker text", () => {
  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it("pins the call-started entry the model sees", () => {
    const callId = uniqueCallId("startedtext");
    const sessionKey = `agent:main:chat:${callId}`;
    const session = startVoiceSession({ sessionKey, callId });
    try {
      const entry = buildVoiceCallStartedEntry(session);
      expect(entry.text).toBe(
        "Voice call started: replies on this session are now spoken aloud.\n\n" +
          "[e:INSTRUCTIONS]\n" +
          "Live voice mode is active. The channel-voice skill is force-loaded for this turn; " +
          "follow it now. " +
          "The caller has not spoken yet. Prepare for their first utterance without greeting, " +
          "using tools, or producing a user-visible reply.\n" +
          "[/e:INSTRUCTIONS]",
      );
      expect(entry.severity).toBe("info");
      expect(entry.data.source).toBe("conversation-mode");
      expect(entry.data.surface).toBe("voice");
    } finally {
      endVoiceSession({ sessionKey });
    }
  });

  it("pins the call-ended entry the model sees", async () => {
    vi.useFakeTimers();
    const callId = uniqueCallId("endedtext");
    const sessionKey = `agent:main:chat:${callId}`;
    const session = startVoiceSession({ sessionKey, callId });
    endVoiceSession({ sessionKey });
    appendSystemEntryInSessionLane.mockClear();
    appendSystemEntryInSessionLane.mockResolvedValue({ ok: true, messageId: "m1" });

    recordVoiceCallEnded(session);
    await vi.advanceTimersByTimeAsync(0);

    expect(appendSystemEntryInSessionLane).toHaveBeenCalledWith({
      sessionKey,
      text:
        "Voice call ended: replies are written text again. The channel-voice speech rules no longer apply.",
      type: "mode-change",
      severity: "info",
      rollupKey: "voice:call-state",
      modelContextLimit: 1,
      data: {
        source: "conversation-mode",
        surface: "voice",
        instanceId: session.instanceId,
        mode: "live-voice",
        enabled: false,
        event: "call-ended",
        callId,
      },
      idempotencyKey: `voice-end:${session.instanceId}`,
    });
  });

  it("retries the ended marker at 1s, 3s and 10s, then gives up", async () => {
    vi.useFakeTimers();
    const callId = uniqueCallId("retrysched");
    const sessionKey = `agent:main:chat:${callId}`;
    const session = startVoiceSession({ sessionKey, callId });
    endVoiceSession({ sessionKey });
    appendSystemEntryInSessionLane.mockClear();
    appendSystemEntryInSessionLane.mockResolvedValue({ ok: false, error: "no transcript" });

    recordVoiceCallEnded(session);
    await vi.advanceTimersByTimeAsync(0);
    expect(appendSystemEntryInSessionLane).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(999);
    expect(appendSystemEntryInSessionLane).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(appendSystemEntryInSessionLane).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(appendSystemEntryInSessionLane).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(7_000);
    expect(appendSystemEntryInSessionLane).toHaveBeenCalledTimes(4);

    // Nothing further: three retries is the whole schedule.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(appendSystemEntryInSessionLane).toHaveBeenCalledTimes(4);
  });
});
