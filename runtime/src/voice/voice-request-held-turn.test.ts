import { describe, expect, it, vi } from "vitest";
import type { TurnOrigin } from "../sessions/message-origin.js";
import type { VoiceSessionRecord } from "./sessions.js";
import { voiceRequestHeldTurn, type VoiceRequestHeldTurnDeps } from "./voice-request-held-turn.js";

const SESSION_KEY = "agent:main:aa:test-voice-chat";

function liveCall(overrides: Partial<VoiceSessionRecord> = {}): VoiceSessionRecord {
  return {
    agentId: "main",
    callId: "call-1",
    instanceId: "inst-1",
    sessionKey: SESSION_KEY,
    transport: "pipecat",
    startedAt: "2026-12-14T21:00:00.000Z",
    updatedAt: "2026-12-14T21:00:00.000Z",
    realtimeMode: true,
    realtimeProvider: "xai",
    realtimeModel: "grok-voice-think-fast-2.0",
    startedByOrigin: "operator",
    ...overrides,
  };
}

function voiceRequestEntry(callId = "call-1", instanceId = "inst-1") {
  return {
    type: "voice-request",
    severity: "info",
    text: "request",
    data: { callId, instanceId, requestId: `voice-request:${callId}:${instanceId}:tc-1`, request: "check" },
  };
}

function makeDeps(call: VoiceSessionRecord | undefined, sessionTurn?: VoiceRequestHeldTurnDeps["sessionTurn"]) {
  return {
    getVoiceSession: vi.fn(() => call) as unknown as VoiceRequestHeldTurnDeps["getVoiceSession"],
    sessionTurn: sessionTurn ?? vi.fn((_sessionKey, origin) => ({ origin, passedOn: true })),
  };
}

describe("voiceRequestHeldTurn", () => {
  it("resolves live operator Fast voice call origin via sessionTurn when report is empty", () => {
    const deps = makeDeps(liveCall());
    const held = voiceRequestHeldTurn(
      { passedOn: true },
      { sessionKey: SESSION_KEY, inputSystemEntry: voiceRequestEntry() },
      deps,
    );
    expect(held).toEqual({ origin: "operator", passedOn: true });
    expect(deps.sessionTurn).toHaveBeenCalledWith(SESSION_KEY, "operator");
  });

  it("passes phone origin for telephony calls even if startedByOrigin is operator", () => {
    const deps = makeDeps(liveCall({ transport: "telephony", startedByOrigin: "operator" }));
    const held = voiceRequestHeldTurn(
      { passedOn: true },
      { sessionKey: SESSION_KEY, inputSystemEntry: voiceRequestEntry() },
      deps,
    );
    expect(held).toEqual({ origin: "phone", passedOn: true });
    expect(deps.sessionTurn).toHaveBeenCalledWith(SESSION_KEY, "phone");
  });

  it("passes api origin when call starter is api or absent", () => {
    const depsApi = makeDeps(liveCall({ startedByOrigin: "api" }));
    expect(
      voiceRequestHeldTurn(
        { passedOn: true },
        { sessionKey: SESSION_KEY, inputSystemEntry: voiceRequestEntry() },
        depsApi,
      ),
    ).toEqual({ origin: "api", passedOn: true });

    const depsMissing = makeDeps(liveCall({ startedByOrigin: undefined }));
    expect(
      voiceRequestHeldTurn(
        { passedOn: true },
        { sessionKey: SESSION_KEY, inputSystemEntry: voiceRequestEntry() },
        depsMissing,
      ),
    ).toEqual({ origin: "api", passedOn: true });
  });

  it("returns report unchanged for non-voice entries, non-realtime calls, loaded plugins, or unreadable reports", () => {
    const report: TurnOrigin = { passedOn: true };
    const deps = makeDeps(liveCall());

    expect(
      voiceRequestHeldTurn(
        report,
        { sessionKey: SESSION_KEY, inputSystemEntry: { type: "system-notice", data: {} } },
        deps,
      ),
    ).toBe(report);
    expect(
      voiceRequestHeldTurn(
        report,
        { sessionKey: SESSION_KEY, inputSystemEntry: voiceRequestEntry(), pluginId: "ext" },
        deps,
      ),
    ).toBe(report);

    const unreadableReport: TurnOrigin = { passedOn: true, unreadable: true };
    expect(
      voiceRequestHeldTurn(unreadableReport, { sessionKey: SESSION_KEY, inputSystemEntry: voiceRequestEntry() }, deps),
    ).toBe(unreadableReport);

    const chainedDeps = makeDeps(liveCall({ realtimeMode: false }));
    expect(
      voiceRequestHeldTurn(report, { sessionKey: SESSION_KEY, inputSystemEntry: voiceRequestEntry() }, chainedDeps),
    ).toBe(report);
    expect(chainedDeps.sessionTurn).not.toHaveBeenCalled();
  });

  it("returns report unchanged when live session locators do not match exactly", () => {
    const report: TurnOrigin = { passedOn: true };
    const wrongCall = makeDeps(liveCall({ callId: "other-call" }));
    expect(
      voiceRequestHeldTurn(
        report,
        { sessionKey: SESSION_KEY, inputSystemEntry: voiceRequestEntry("call-1", "inst-1") },
        wrongCall,
      ),
    ).toBe(report);

    const wrongSession = makeDeps(liveCall({ sessionKey: "agent:main:aa:other-chat" }));
    expect(
      voiceRequestHeldTurn(
        report,
        { sessionKey: SESSION_KEY, inputSystemEntry: voiceRequestEntry("call-1", "inst-1") },
        wrongSession,
      ),
    ).toBe(report);
  });
});
