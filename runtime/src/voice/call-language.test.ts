/**
 * A Fast voice call's language switch is kept for the rest of that call (`call-language.ts`).
 *
 * The voice bot runs set_language itself and reports it (`control.language`). Only the live Fast voice call on its
 * exact attempt, offered set_language, may switch, and only to a language tag; what it switched to is the call's
 * language on every later start of the same call, the voice bot's own included, and a new call starts as before.
 *
 * Against the real registry, with only the collaborators it binds doubled, as `sessions.test.ts` does. Every case
 * mints its own chat: the registry is process-global.
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("../agents/routing/voice-session.js", () => ({
  beginVoiceRoutingSession: vi.fn(),
  endVoiceRoutingSession: vi.fn(),
}));
vi.mock("../gateway/system-entry.js", () => ({
  appendSystemEntryInSessionLane: vi.fn(async () => ({ ok: true, messageId: "m1" })),
}));
vi.mock("../sessions/surface-presence.js", () => ({ attachSurface: vi.fn(), detachSurface: vi.fn() }));

import { keepVoiceCallLanguage } from "./call-language.js";
import { FAST_VOICE_SET_LANGUAGE_TOOL, FAST_VOICE_TOOLS } from "./fast-voice-tool-specs.js";
import {
  browserVoiceSession,
  endVoiceSession,
  getVoiceSession,
  startVoiceSession,
  type VoiceSessionStartInput,
} from "./sessions.js";

let seq = 0;

/** A live Fast voice call, offered set_language unless the case says otherwise, started in English. */
function liveCall(overrides: Partial<VoiceSessionStartInput> = {}) {
  seq += 1;
  const callId = `lang-${seq}-${Math.random().toString(36).slice(2, 8)}`;
  return startVoiceSession({
    sessionKey: `agent:ada:voice:${callId}`,
    callId,
    agentId: "ada",
    sttProvider: "openai",
    ttsProvider: "openai",
    sttLanguage: "en",
    realtimeMode: true,
    realtimeProvider: "openai",
    realtimeModel: "gpt-realtime",
    realtimeTools: [...FAST_VOICE_TOOLS, FAST_VOICE_SET_LANGUAGE_TOOL],
    ...overrides,
  });
}

function reportFor(call: { sessionKey: string; callId: string; instanceId: string }, language: unknown = "fr") {
  return { sessionKey: call.sessionKey, callId: call.callId, instanceId: call.instanceId, language };
}

describe("a Fast voice call's language switch", () => {
  it("is kept on the live call's record and no other", () => {
    const call = liveCall();
    const other = liveCall();
    try {
      expect(keepVoiceCallLanguage(reportFor(call))).toEqual({ status: "kept", language: "fr" });
      expect(getVoiceSession({ sessionKey: call.sessionKey })).toMatchObject({
        sttLanguage: "fr",
        switchedLanguage: "fr",
        instanceId: call.instanceId,
      });
      expect(getVoiceSession({ sessionKey: other.sessionKey })).toMatchObject({ sttLanguage: "en" });
      expect(getVoiceSession({ sessionKey: other.sessionKey })).not.toHaveProperty("switchedLanguage");
      // Safe on retry, and a second switch replaces the first.
      expect(keepVoiceCallLanguage(reportFor(call))).toEqual({ status: "kept", language: "fr" });
      expect(keepVoiceCallLanguage(reportFor(call, "de"))).toEqual({ status: "kept", language: "de" });
      expect(getVoiceSession({ sessionKey: call.sessionKey })).toMatchObject({ switchedLanguage: "de" });
    } finally {
      endVoiceSession({ sessionKey: call.sessionKey });
      endVoiceSession({ sessionKey: other.sessionKey });
    }
  });

  it("is refused for another call, another attempt or an ended call, and changes nothing", () => {
    const call = liveCall();
    const ended = liveCall();
    endVoiceSession({ sessionKey: ended.sessionKey, instanceId: ended.instanceId });
    try {
      const results = [
        keepVoiceCallLanguage({ ...reportFor(call), callId: "another-call" }),
        keepVoiceCallLanguage({ ...reportFor(call), instanceId: "an-earlier-attempt" }),
        keepVoiceCallLanguage(reportFor(ended)),
      ];
      expect(results.map((result) => result.status === "refused" && result.reason)).toEqual([
        "not_realtime_call",
        "not_realtime_call",
        "not_realtime_call",
      ]);
      expect(getVoiceSession({ sessionKey: call.sessionKey })).toMatchObject({ sttLanguage: "en" });
      expect(getVoiceSession({ sessionKey: call.sessionKey })).not.toHaveProperty("switchedLanguage");
      expect(getVoiceSession({ sessionKey: ended.sessionKey })).toBeUndefined();
    } finally {
      endVoiceSession({ sessionKey: call.sessionKey });
    }
  });

  it("is refused on a call that is not Fast voice or was not offered set_language", () => {
    const chained = liveCall({ realtimeMode: undefined, realtimeTools: undefined });
    const notOffered = liveCall({ realtimeTools: [...FAST_VOICE_TOOLS] });
    try {
      expect(keepVoiceCallLanguage(reportFor(chained))).toMatchObject({
        status: "refused",
        reason: "not_realtime_call",
      });
      expect(keepVoiceCallLanguage(reportFor(notOffered))).toMatchObject({
        status: "refused",
        reason: "invalid_report",
      });
      expect(getVoiceSession({ sessionKey: notOffered.sessionKey })).toMatchObject({ sttLanguage: "en" });
    } finally {
      endVoiceSession({ sessionKey: chained.sessionKey });
      endVoiceSession({ sessionKey: notOffered.sessionKey });
    }
  });

  it("is refused for a code that is not a language tag, or a report that leaves out a locator", () => {
    const call = liveCall();
    try {
      for (const language of ["French", "zqsudw0xdruwhfol0rvmrpmq", "fr_FR", "", 7, undefined]) {
        expect(keepVoiceCallLanguage({ ...reportFor(call), language }), String(language)).toMatchObject({
          status: "refused",
          reason: "invalid_report",
        });
      }
      for (const missing of ["sessionKey", "callId", "instanceId"] as const) {
        expect(keepVoiceCallLanguage({ ...reportFor(call), [missing]: " " }), missing).toMatchObject({
          status: "refused",
          reason: "invalid_report",
        });
      }
      expect(getVoiceSession({ sessionKey: call.sessionKey })).toMatchObject({ sttLanguage: "en" });
    } finally {
      endVoiceSession({ sessionKey: call.sessionKey });
    }
  });
});

describe("the language a call was switched to", () => {
  it("wins over every later start of the same call, the voice bot's own included, and dies with the call", () => {
    const call = liveCall();
    const { sessionKey, callId } = call;
    try {
      keepVoiceCallLanguage(reportFor(call));
      // The browser's reconnect brings its saved language, and the voice bot's control.start echoes the first one.
      expect(startVoiceSession({ sessionKey, callId, sttLanguage: "en" }).sttLanguage).toBe("fr");
      expect(startVoiceSession({ sessionKey, callId, sttLanguage: "en", sttProvider: "openai" })).toMatchObject({
        sttLanguage: "fr",
        switchedLanguage: "fr",
        instanceId: call.instanceId,
      });
      // What voice.bot.start sends the voice bot, which builds the call's instructions and transcription from it.
      expect(browserVoiceSession(getVoiceSession({ sessionKey })!)).toMatchObject({ sttLanguage: "fr" });
    } finally {
      endVoiceSession({ sessionKey });
    }
    const next = startVoiceSession({ sessionKey, callId, sttLanguage: "en", realtimeMode: true });
    try {
      expect(next.sttLanguage).toBe("en");
      expect(next).not.toHaveProperty("switchedLanguage");
      expect(next.instanceId).not.toBe(call.instanceId);
    } finally {
      endVoiceSession({ sessionKey });
    }
  });

  it("is reported only on a call the runtime marks for it, one offered set_language, and no peer sets either", () => {
    const offered = liveCall();
    const notOffered = liveCall({ realtimeTools: [...FAST_VOICE_TOOLS] });
    try {
      expect(browserVoiceSession(offered)).toMatchObject({ languageReport: true });
      expect(notOffered).not.toHaveProperty("languageReport");
      // The voice bot's own start carries no tools and cannot set the mark: the call keeps the gateway's.
      const again = startVoiceSession({ sessionKey: offered.sessionKey, callId: offered.callId });
      expect(again.languageReport).toBe(true);
      // As control.start hands the registry the peer's body, with fields the start's type does not name.
      const peer = startVoiceSession({
        sessionKey: notOffered.sessionKey,
        callId: notOffered.callId,
        languageReport: true,
        switchedLanguage: "fr",
      } as VoiceSessionStartInput);
      expect(peer).not.toHaveProperty("languageReport");
      expect(peer).not.toHaveProperty("switchedLanguage");
      expect(peer.sttLanguage).toBe("en");
    } finally {
      endVoiceSession({ sessionKey: offered.sessionKey });
      endVoiceSession({ sessionKey: notOffered.sessionKey });
    }
  });
});
