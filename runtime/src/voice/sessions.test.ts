/**
 * Characterisation pins for the voice call registry.
 *
 * Written against `plugin/src/voice-sessions.ts` before chunk 12 moved it here,
 * so the move could be proved behaviour-preserving. What the tests-lane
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
  appendSystemEntryInSessionLane: vi.fn(
    async (): Promise<{ ok: boolean; messageId?: string; error?: string }> => ({
      ok: true,
      messageId: "m1",
    }),
  ),
  attachSurface: vi.fn(),
  detachSurface: vi.fn(),
  beginVoiceRoutingSession: vi.fn(),
  endVoiceRoutingSession: vi.fn(),
}));

// The three collaborators this module binds, doubled at the modules it imports
// -- not at a seam. A double aimed one level off is inert and the suite then
// passes for the wrong reason.
vi.mock("../agents/routing/voice-session.js", () => ({
  beginVoiceRoutingSession,
  endVoiceRoutingSession,
}));

vi.mock("../gateway/system-entry.js", () => ({
  appendSystemEntryInSessionLane,
}));

vi.mock("../sessions/surface-presence.js", () => ({
  attachSurface,
  detachSurface,
}));

import { readVoiceCallStartedStarter, voiceCallStartedStarterData } from "./call-started-data.js";
import { voiceLanguageTag } from "./language-tag.js";
import {
  browserVoiceSession,
  buildVoiceCallStartedEntry,
  buildVoiceSessionKey,
  callNounForTransport,
  endVoiceSession,
  getVoiceSession,
  hasActiveVoiceCall,
  isVoiceSessionKey,
  onVoiceCallEnded,
  rebindVoiceSessionCall,
  recordVoiceCallEnded,
  startVoiceSession,
  touchVoiceSession,
  updateVoiceSessionMetadata,
  VOICE_SKILL,
} from "./sessions.js";
import { DEFAULT_TURN_END_SILENCE_MS } from "./turn-end.js";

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

  it("keeps the gateway's fast-voice decision when the voice-bot's own start reconnects (#821)", () => {
    const callId = uniqueCallId("realtime");
    const sessionKey = `agent:main:voice:${callId}`;
    const prepared = startVoiceSession({
      sessionKey,
      callId,
      sttProvider: "openai",
      ttsProvider: "openai",
      realtimeMode: true,
      realtimeModel: "gpt-realtime",
      realtimeVoice: "marin",
      realtimeInstructions: "You are Ada.",
      realtimeOpening: "Hi, I'm Fast Chat. I can check things with Ada.",
      connectionCues: ["Hi, I'm Fast Chat. I can check things with Ada.", "I'm listening."],
      realtimeContext: { messages: [{ role: "user", text: "What's on today?" }] },
    });
    try {
      // The voice-bot's control.start carries none of the realtime fields.
      const again = startVoiceSession({ sessionKey, callId, sttProvider: "openai", ttsProvider: "openai" });
      expect(again).toMatchObject({
        realtimeMode: true,
        realtimeModel: "gpt-realtime",
        realtimeVoice: "marin",
        realtimeInstructions: "You are Ada.",
        realtimeOpening: "Hi, I'm Fast Chat. I can check things with Ada.",
        connectionCues: ["Hi, I'm Fast Chat. I can check things with Ada.", "I'm listening."],
        // The same list under the name a voice-bot built between the realtime cues and these reads.
        realtimeCues: ["Hi, I'm Fast Chat. I can check things with Ada.", "I'm listening."],
        realtimeContext: { messages: [{ role: "user", text: "What's on today?" }] },
      });
      // The browser's reconnect says nothing (voice.session.start), and the voice-bot's own start after it keeps that.
      expect(startVoiceSession({ sessionKey, callId, connectionCues: [] })).toMatchObject({
        connectionCues: [],
        realtimeCues: [],
      });
      const reasserted = startVoiceSession({ sessionKey, callId, sttProvider: "openai", ttsProvider: "openai" });
      expect(reasserted).toMatchObject({
        connectionCues: [],
        realtimeCues: [],
        realtimeOpening: "Hi, I'm Fast Chat. I can check things with Ada.",
      });
      // The browser never sees the instructions, which carry the operator's notes, or the chat it was given.
      expect(browserVoiceSession(again)).not.toHaveProperty("realtimeInstructions");
      expect(browserVoiceSession(again)).not.toHaveProperty("realtimeContext");
      expect(browserVoiceSession(again)).toMatchObject({ realtimeMode: true, realtimeVoice: "marin" });
      expect(prepared.instanceId).toBe(again.instanceId);
    } finally {
      endVoiceSession({ sessionKey });
    }
    // An ordinary call carries no realtime fields at all.
    const plain = startVoiceSession({ sessionKey: `agent:main:voice:${uniqueCallId("plain")}` });
    try {
      expect(plain).not.toHaveProperty("realtimeMode");
    } finally {
      endVoiceSession({ sessionKey: plain.sessionKey });
    }
  });

  it("keeps a chained call's connection cues, and a reconnect's none, through the voice-bot's own start", () => {
    const callId = uniqueCallId("chained-cues");
    const sessionKey = `agent:main:voice:${callId}`;
    const french = ["Un instant, connexion en cours.", "Je vous écoute, allez-y !"];
    const prepared = startVoiceSession({
      sessionKey,
      callId,
      sttLanguage: "fr",
      voiceResume: true,
      connectionCues: french,
    });
    try {
      // A chained call carries no Fast voice name for them.
      expect(prepared).toMatchObject({ connectionCues: french, voiceResume: true });
      expect(prepared).not.toHaveProperty("realtimeCues");
      // The voice-bot's control.start names none, so the call keeps its own.
      const control = { sessionKey, callId, sttProvider: "openai", ttsProvider: "openai" };
      expect(startVoiceSession(control).connectionCues).toEqual(french);
      // The browser's reconnect (voice.session.start) gives an empty list, which that start keeps too.
      expect(startVoiceSession({ sessionKey, callId, connectionCues: [] }).connectionCues).toEqual([]);
      const reasserted = startVoiceSession(control);
      expect(reasserted).toMatchObject({ connectionCues: [], voiceResume: true, instanceId: prepared.instanceId });
      expect(browserVoiceSession(reasserted).connectionCues).toEqual([]);
    } finally {
      endVoiceSession({ sessionKey });
    }
    // The record goes when the call ends, and the next call has none until its start gives some.
    try {
      expect(startVoiceSession({ sessionKey, callId })).not.toHaveProperty("connectionCues");
    } finally {
      endVoiceSession({ sessionKey });
    }
  });

  it("keeps the socket the call's replies stream over through the voice-bot's own start, and takes only a known one", () => {
    const callId = uniqueCallId("socket");
    const sessionKey = `agent:main:voice:${callId}`;
    const model = "dialogue-model";
    startVoiceSession({
      sessionKey,
      callId,
      ttsProvider: "elevenlabs",
      ttsModel: model,
      ttsSocket: "text-to-dialogue",
    });
    try {
      // control.start names the model and no socket; the voice-bot then opens Text to Dialogue all the same.
      const again = startVoiceSession({ sessionKey, callId, ttsProvider: "elevenlabs", ttsModel: model });
      expect(again.ttsSocket).toBe("text-to-dialogue");
      expect(browserVoiceSession(again).ttsSocket).toBe("text-to-dialogue");
      const unknown = startVoiceSession({ sessionKey, callId, ttsSocket: "carrier-pigeon" as never });
      expect(unknown.ttsSocket).toBe("text-to-dialogue");
      // Another model with no socket named drops it: the socket was chosen for the old model.
      expect(startVoiceSession({ sessionKey, callId, ttsModel: "other-model" }).ttsSocket).toBeUndefined();
      expect(startVoiceSession({ sessionKey, callId, ttsSocket: "text-to-speech" }).ttsSocket).toBe("text-to-speech");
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
        "A newer call has taken this one's place.",
      );
      expect(() => startVoiceSession({ sessionKey, callId, instanceId: "other-attempt" })).toThrow(
        "A newer call has taken this one's place.",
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

  it("re-keys a prepared call to the provider's id, keeping the attempt and merging what it learned", () => {
    const token = uniqueCallId("token");
    const providerCallId = uniqueCallId("provider");
    const sessionKey = `agent:main:chat:${token}`;
    const prepared = startVoiceSession({
      sessionKey,
      callId: token,
      transport: "telephony",
      metadata: { lineId: "line-1", direction: "outbound", provider: "vapi" },
    });
    try {
      const rebound = rebindVoiceSessionCall({
        sessionKey,
        callId: providerCallId,
        metadata: { to: "+447700900555", controlUrl: "https://c/x" },
      });
      expect(rebound?.callId).toBe(providerCallId);
      expect(rebound?.instanceId).toBe(prepared.instanceId);
      expect(rebound?.metadata).toEqual({
        lineId: "line-1",
        direction: "outbound",
        provider: "vapi",
        to: "+447700900555",
        controlUrl: "https://c/x",
      });
      expect(getVoiceSession({ callId: providerCallId })?.sessionKey).toBe(sessionKey);
      expect(getVoiceSession({ callId: token })).toBeUndefined();
      expect(rebindVoiceSessionCall({ sessionKey: "agent:main:chat:nobody", callId: "x" })).toBeUndefined();
    } finally {
      endVoiceSession({ sessionKey });
    }
  });

  it("merges mid-call facts into the live record and ignores an unknown chat", () => {
    const callId = uniqueCallId("meta");
    const sessionKey = `agent:main:chat:${callId}`;
    startVoiceSession({ sessionKey, callId, metadata: { a: 1 } });
    try {
      expect(updateVoiceSessionMetadata(sessionKey, { lastReplyText: "hi" })?.metadata).toEqual({
        a: 1,
        lastReplyText: "hi",
      });
      expect(getVoiceSession({ sessionKey })?.metadata).toEqual({ a: 1, lastReplyText: "hi" });
      expect(updateVoiceSessionMetadata("agent:main:chat:nobody", { x: 1 })).toBeUndefined();
    } finally {
      endVoiceSession({ sessionKey });
    }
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

describe("a call's language", () => {
  it("keeps a language tag and drops anything else", () => {
    for (const tag of ["en", "pt-BR", "zh-Hant-TW", " fr "]) {
      expect(voiceLanguageTag(tag)).toBe(tag.trim());
    }
    // The value that reached mai's voice-bot from a browser's Language setting (2026-11-15).
    for (const junk of ["zqsudw0xdruwhfol0rvmrpmq", "English", "e", "en_GB", "", "  ", 7, undefined]) {
      expect(voiceLanguageTag(junk)).toBeUndefined();
    }
  });

  it("starts a call without a language that is not a tag, and keeps a good one across a restart", () => {
    const callId = uniqueCallId("language");
    const sessionKey = `agent:main:voice:${callId}`;
    try {
      expect(
        startVoiceSession({ sessionKey, callId, agentId: "main", sttLanguage: "zqsudw0xdruwhfol0rvmrpmq" }).sttLanguage,
      ).toBeUndefined();
      startVoiceSession({ sessionKey, callId, agentId: "main", sttLanguage: "de" });
      expect(startVoiceSession({ sessionKey, callId, agentId: "main", sttLanguage: "not a tag" }).sttLanguage).toBe(
        "de",
      );
    } finally {
      endVoiceSession({ sessionKey });
    }
  });
});

describe("a call's pause before the caller's turn ends", () => {
  it("is the default on a call that names none, kept across the voice-bot's own start, and sent to it", () => {
    const callId = uniqueCallId("turn-end");
    const sessionKey = `agent:main:voice:${callId}`;
    try {
      const fresh = startVoiceSession({ sessionKey, callId, agentId: "main" });
      expect(fresh.turnEndSilenceMs).toBe(DEFAULT_TURN_END_SILENCE_MS);
      expect(startVoiceSession({ sessionKey, callId, turnEndSilenceMs: 2000 }).turnEndSilenceMs).toBe(2000);
      // control.start names none, and a value that is no pause is not one: the call keeps its own.
      expect(startVoiceSession({ sessionKey, callId }).turnEndSilenceMs).toBe(2000);
      for (const junk of [0, -5, Number.NaN, "1500" as never]) {
        expect(startVoiceSession({ sessionKey, callId, turnEndSilenceMs: junk }).turnEndSilenceMs).toBe(2000);
      }
      // The voice-bot reads it from the session the browser's start carries.
      expect(browserVoiceSession(getVoiceSession({ sessionKey })!).turnEndSilenceMs).toBe(2000);
    } finally {
      endVoiceSession({ sessionKey });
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
        firstTurnInstruction: "[Your replies are spoken aloud -- follow the voice call speech rules.]",
        persistent: true,
      });
    } finally {
      endVoiceSession({ sessionKey });
    }
  });

  it("names a telephone call in the standing line, with its line and numbers every turn", () => {
    const callId = uniqueCallId("phone-surface");
    const sessionKey = `agent:main:chat:${callId}`;
    startVoiceSession({
      sessionKey,
      callId,
      transport: "telephony",
      metadata: {
        lineId: "line-1",
        direction: "inbound",
        from: "+44 20 7946 0001",
        to: "+44 20 7946 0000",
        provider: "vapi",
      },
    });
    try {
      expect(attachSurface).toHaveBeenCalledWith(sessionKey, {
        surface: "voice",
        instanceId: callId,
        label: "live telephone call (replies are spoken aloud)",
        extraLines: [
          `[Live voice call | Agent: main | Call ID: ${callId} | Transport: telephony]`,
          "[Phone call: inbound call from +44 20 7946 0001 to +44 20 7946 0000 | Line: line-1 | Provider: vapi]",
        ],
        firstTurnInstruction: "[Your replies are spoken aloud -- follow the telephone call speech rules.]",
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

  it("derives the marker noun from the transport, one row per transport", () => {
    expect(callNounForTransport("pipecat")).toBe("Voice call");
    expect(callNounForTransport("telephony")).toBe("Telephone call");
    expect(callNounForTransport("something-new")).toBe("Voice call");
  });

  it("pins the telephone call-started entry: same head, the line and numbers in the data", () => {
    const callId = uniqueCallId("phone-started");
    const sessionKey = `agent:main:chat:${callId}`;
    const session = startVoiceSession({
      sessionKey,
      callId,
      transport: "telephony",
      metadata: {
        lineId: "line-1",
        direction: "inbound",
        from: "+44 20 7946 0001",
        to: "+44 20 7946 0000",
        provider: "vapi",
      },
    });
    try {
      const entry = buildVoiceCallStartedEntry(session);
      expect(
        entry.text.startsWith(
          "Telephone call started: replies on this session are now spoken aloud.\n\n[e:INSTRUCTIONS]\n",
        ),
      ).toBe(true);
      expect(entry.text.endsWith("\n[/e:INSTRUCTIONS]")).toBe(true);
      expect(entry.text).toContain("Caller (+44 20 7946 0001)");
      expect(entry.text).not.toContain("The caller has not spoken yet");
      expect(entry.type).toBe("mode-change");
      expect(entry.rollupKey).toBe("voice:call-state");
      expect(entry.modelContextLimit).toBe(1);
      expect(entry.idempotencyKey).toBe(`voice-start:${session.instanceId}`);
      expect(entry.data).toEqual({
        source: "conversation-mode",
        surface: "voice",
        instanceId: session.instanceId,
        mode: "live-voice",
        enabled: true,
        event: "call-started",
        callId,
        transport: "telephony",
        startedByOrigin: "phone",
        lineId: "line-1",
        direction: "inbound",
        from: "+44 20 7946 0001",
        to: "+44 20 7946 0000",
        provider: "vapi",
      });
    } finally {
      endVoiceSession({ sessionKey });
    }
  });

  it("pins the telephone call-ended entry: same tail as the browser marker", async () => {
    vi.useFakeTimers();
    const callId = uniqueCallId("phone-ended");
    const sessionKey = `agent:main:chat:${callId}`;
    const session = startVoiceSession({
      sessionKey,
      callId,
      transport: "telephony",
      metadata: {
        lineId: "line-1",
        direction: "outbound",
        from: "+44 20 7946 0000",
        to: "+44 7700 900000",
        provider: "vapi",
      },
    });
    endVoiceSession({ sessionKey });
    appendSystemEntryInSessionLane.mockClear();
    appendSystemEntryInSessionLane.mockResolvedValue({ ok: true, messageId: "m1" });

    recordVoiceCallEnded(session);
    await vi.advanceTimersByTimeAsync(0);

    expect(appendSystemEntryInSessionLane).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionKey,
        text: "Telephone call ended: replies are written text again. The channel-voice speech rules no longer apply.",
        idempotencyKey: `voice-end:${session.instanceId}`,
      }),
    );
  });

  it("tells ended-call listeners once per exit, and a listener's failure does not stop the marker", async () => {
    vi.useFakeTimers();
    const callId = uniqueCallId("listener");
    const sessionKey = `agent:main:chat:${callId}`;
    const session = startVoiceSession({ sessionKey, callId, transport: "telephony" });
    endVoiceSession({ sessionKey });
    appendSystemEntryInSessionLane.mockClear();
    appendSystemEntryInSessionLane.mockResolvedValue({ ok: true, messageId: "m1" });
    const heard: string[] = [];
    const off = onVoiceCallEnded((ended) => heard.push(ended.callId));
    const offThrowing = onVoiceCallEnded(() => {
      throw new Error("listener broke");
    });
    try {
      recordVoiceCallEnded(session);
      await vi.advanceTimersByTimeAsync(0);
      expect(heard).toEqual([callId]);
      expect(appendSystemEntryInSessionLane).toHaveBeenCalledTimes(1);
    } finally {
      off();
      offThrowing();
    }
    recordVoiceCallEnded({ ...session, instanceId: `${session.instanceId}-2` });
    expect(heard).toEqual([callId]);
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
      text: "Voice call ended: replies are written text again. The channel-voice speech rules no longer apply.",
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
        transport: "pipecat",
      },
      idempotencyKey: `voice-end:${session.instanceId}`,
    });
  });

  it("names the outcome on the ended entry when the exit knows it", async () => {
    vi.useFakeTimers();
    const callId = uniqueCallId("outcome");
    const sessionKey = `agent:main:chat:${callId}`;
    const session = startVoiceSession({ sessionKey, callId, transport: "telephony" });
    endVoiceSession({ sessionKey });
    appendSystemEntryInSessionLane.mockClear();
    appendSystemEntryInSessionLane.mockResolvedValue({ ok: true, messageId: "m1" });
    recordVoiceCallEnded(session, { outcome: "caller-hung-up" });
    await vi.advanceTimersByTimeAsync(0);
    expect(appendSystemEntryInSessionLane).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ event: "call-ended", transport: "telephony", outcome: "caller-hung-up" }),
      }),
    );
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

  it("records startedByOrigin and startedByOperatorId in call-started data for standard and remote live voice calls", () => {
    const stdCallId = uniqueCallId("started-std-op");
    const stdSessionKey = `agent:main:voice:${stdCallId}`;
    const stdSession = startVoiceSession({
      sessionKey: stdSessionKey,
      callId: stdCallId,
      transport: "pipecat",
      startedByOrigin: "operator",
      startedByOperatorId: "user-coadmin",
    });
    try {
      const entry = buildVoiceCallStartedEntry(stdSession);
      expect(entry.data.startedByOrigin).toBe("operator");
      expect(entry.data.startedByOperatorId).toBe("user-coadmin");
    } finally {
      endVoiceSession({ sessionKey: stdSessionKey });
    }

    const remoteCallId = uniqueCallId("started-remote-op");
    const remoteSessionKey = `agent:main:voice:${remoteCallId}`;
    const remoteSession = startVoiceSession({
      sessionKey: remoteSessionKey,
      callId: remoteCallId,
      transport: "pipecat",
      realtimeMode: true,
      realtimeProvider: "openai",
      realtimeModel: "gpt-realtime",
      startedByOrigin: "operator",
      startedByOperatorId: "user-coadmin",
    });
    try {
      const entry = buildVoiceCallStartedEntry(remoteSession);
      expect(entry.data.startedByOrigin).toBe("operator");
      expect(entry.data.startedByOperatorId).toBe("user-coadmin");
    } finally {
      endVoiceSession({ sessionKey: remoteSessionKey });
    }
  });

  it("records non-operator startedByOrigin without startedByOperatorId and drops startedByOperatorId on non-operator reconnect", () => {
    const apiCallId = uniqueCallId("started-api");
    const apiSessionKey = `agent:main:voice:${apiCallId}`;
    const apiSession = startVoiceSession({
      sessionKey: apiSessionKey,
      callId: apiCallId,
      transport: "pipecat",
      startedByOrigin: "api",
      startedByOperatorId: "user-spoof",
    });
    try {
      expect(apiSession.startedByOrigin).toBe("api");
      expect(apiSession.startedByOperatorId).toBeUndefined();
      const entry = buildVoiceCallStartedEntry(apiSession);
      expect(entry.data.startedByOrigin).toBe("api");
      expect(entry.data).not.toHaveProperty("startedByOperatorId");
    } finally {
      endVoiceSession({ sessionKey: apiSessionKey });
    }

    const reconnCallId = uniqueCallId("started-reconn");
    const reconnSessionKey = `agent:main:voice:${reconnCallId}`;
    const initial = startVoiceSession({
      sessionKey: reconnSessionKey,
      callId: reconnCallId,
      transport: "pipecat",
      startedByOrigin: "operator",
      startedByOperatorId: "user-owner",
    });
    try {
      // Reconnect by another operator keeps the original starter's operator id.
      const sameOrigin = startVoiceSession({
        sessionKey: reconnSessionKey,
        callId: reconnCallId,
        instanceId: initial.instanceId,
        startedByOrigin: "operator",
        startedByOperatorId: "user-other",
      });
      expect(sameOrigin.startedByOrigin).toBe("operator");
      expect(sameOrigin.startedByOperatorId).toBe("user-owner");

      // Reconnect by an api client narrows origin to api and drops startedByOperatorId.
      const narrowed = startVoiceSession({
        sessionKey: reconnSessionKey,
        callId: reconnCallId,
        instanceId: initial.instanceId,
        startedByOrigin: "api",
      });
      expect(narrowed.startedByOrigin).toBe("api");
      expect(narrowed.startedByOperatorId).toBeUndefined();
    } finally {
      endVoiceSession({ sessionKey: reconnSessionKey });
    }
  });

  it("reads and writes call-started starter fields fail-closed via the shared helper", () => {
    expect(readVoiceCallStartedStarter({})).toEqual({ kind: "absent" });
    expect(readVoiceCallStartedStarter({ startedByOperatorId: "user-no-origin" })).toEqual({ kind: "absent" });
    expect(
      readVoiceCallStartedStarter({ startedByOrigin: "operator", startedByOperatorId: "  user-coadmin  " }),
    ).toEqual({ kind: "operator", operatorId: "user-coadmin" });
    expect(readVoiceCallStartedStarter({ startedByOrigin: "operator" })).toEqual({ kind: "operator" });
    expect(readVoiceCallStartedStarter({ startedByOrigin: "api", startedByOperatorId: "user-spoof" })).toEqual({
      kind: "non-operator",
      origin: "api",
    });
    expect(readVoiceCallStartedStarter({ startedByOrigin: "phone" })).toEqual({
      kind: "non-operator",
      origin: "phone",
    });
    expect(readVoiceCallStartedStarter({ startedByOrigin: "unknown-origin" })).toEqual({ kind: "non-operator" });
    expect(readVoiceCallStartedStarter({ startedByOrigin: null })).toEqual({ kind: "non-operator" });
    expect(readVoiceCallStartedStarter({ startedByOrigin: "" })).toEqual({ kind: "non-operator" });

    // Unset startedByOrigin defaults fail-closed ("api", or "phone" for telephony)
    // so new entries never look like legacy pre-T-1214 transcripts.
    expect(voiceCallStartedStarterData({})).toEqual({ startedByOrigin: "api" });
    expect(voiceCallStartedStarterData({ transport: "pipecat" })).toEqual({ startedByOrigin: "api" });
    expect(voiceCallStartedStarterData({ transport: "telephony" })).toEqual({ startedByOrigin: "phone" });

    // Telephony never emits startedByOrigin "operator" or startedByOperatorId even if mistakenly passed on the record.
    expect(
      voiceCallStartedStarterData({
        transport: "telephony",
        startedByOrigin: "operator",
        startedByOperatorId: "user-owner",
      }),
    ).toEqual({ startedByOrigin: "phone" });
  });

  it("stamps startedByOrigin api when a non-telephony session has no recorded starter (e.g. unbacked tunnel start)", () => {
    const stdCallId = uniqueCallId("no-origin-std");
    const stdSessionKey = `agent:main:voice:${stdCallId}`;
    const stdSession = startVoiceSession({ sessionKey: stdSessionKey, callId: stdCallId, transport: "pipecat" });
    try {
      const entry = buildVoiceCallStartedEntry(stdSession);
      expect(entry.data.startedByOrigin).toBe("api");
      expect(entry.data).not.toHaveProperty("startedByOperatorId");
    } finally {
      endVoiceSession({ sessionKey: stdSessionKey });
    }

    const remoteCallId = uniqueCallId("no-origin-remote");
    const remoteSessionKey = `agent:main:voice:${remoteCallId}`;
    const remoteSession = startVoiceSession({
      sessionKey: remoteSessionKey,
      callId: remoteCallId,
      transport: "pipecat",
      realtimeMode: true,
      realtimeProvider: "openai",
      realtimeModel: "gpt-realtime",
    });
    try {
      const entry = buildVoiceCallStartedEntry(remoteSession);
      expect(entry.data.startedByOrigin).toBe("api");
      expect(entry.data).not.toHaveProperty("startedByOperatorId");
    } finally {
      endVoiceSession({ sessionKey: remoteSessionKey });
    }
  });

  it("records startedByOrigin phone for telephony sessions on start and reconnect", () => {
    const phoneCallId = uniqueCallId("telephony-origin");
    const phoneSessionKey = `agent:main:voice:${phoneCallId}`;
    const started = startVoiceSession({
      sessionKey: phoneSessionKey,
      callId: phoneCallId,
      transport: "telephony",
    });
    try {
      expect(started.startedByOrigin).toBe("phone");
      expect(started.startedByOperatorId).toBeUndefined();
      const reconnected = startVoiceSession({
        sessionKey: phoneSessionKey,
        callId: phoneCallId,
        instanceId: started.instanceId,
        startedByOrigin: "operator",
        startedByOperatorId: "user-owner",
      });
      expect(reconnected.startedByOrigin).toBe("phone");
      expect(reconnected.startedByOperatorId).toBeUndefined();
    } finally {
      endVoiceSession({ sessionKey: phoneSessionKey });
    }
  });
});
