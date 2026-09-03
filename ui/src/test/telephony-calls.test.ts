/**
 * The telephone call derivation, against the entry shapes Lane A landed in
 * planning/voice/telephony-bridge-log.md (step 2): `mode-change` markers with
 * `data.event` call-started / call-ended and `mode: "live-voice"`, the started
 * one carrying `{ callId, lineId, direction, from, to, provider }`, and one
 * `caller` entry per utterance with `{ callId, from }` and the words as text.
 */
import { describe, expect, it } from "vitest";

import { convertToThreadMessages, mapRawChatMessages } from "@/lib/message-converter";
import {
  CALLER_UNKNOWN_NUMBER,
  EMPTY_TELEPHONY_CALL_INDEX,
  describeCallOutcome,
  describeTelephonyCall,
  formatCallDuration,
  formatCallerLabel,
  indexTelephonyCalls,
  readCallOutcome,
  readCallStateEvent,
  readCallerEntry,
  readTelephonyCallEnd,
  readTelephonyCallStart,
  telephonyRemoteParty,
} from "@/lib/telephony-calls";

const PHONE_START_DATA = {
  source: "conversation-mode",
  surface: "voice",
  instanceId: "inst-1",
  mode: "live-voice",
  enabled: true,
  event: "call-started",
  transport: "telephony",
  callId: "call-1",
  lineId: "line-main",
  direction: "inbound",
  from: "+44 7700 900123",
  to: "+44 20 7946 0000",
  provider: "vapi",
};

const PHONE_END_DATA = {
  source: "conversation-mode",
  surface: "voice",
  instanceId: "inst-1",
  mode: "live-voice",
  enabled: false,
  event: "call-ended",
  transport: "telephony",
  callId: "call-1",
};

/** The shape written before ab1456dc1 added `transport`: the line and provider say it is a phone call. */
const LEGACY_PHONE_START_DATA = (({ transport: _transport, ...rest }) => rest)(PHONE_START_DATA);
const LEGACY_PHONE_END_DATA = (({ transport: _transport, ...rest }) => rest)(PHONE_END_DATA);

const BROWSER_START_DATA = {
  source: "conversation-mode",
  surface: "voice",
  instanceId: "inst-b",
  mode: "live-voice",
  enabled: true,
  event: "call-started",
  transport: "pipecat",
  callId: "browser-call",
};

const T0 = Date.parse("2026-09-03T10:00:00.000Z");

function startedEntry(seq: number, data: Record<string, unknown>, ts = T0) {
  const noun = typeof data.lineId === "string" ? "Telephone call" : "Voice call";
  return {
    role: "user",
    content:
      `${noun} started: replies on this session are now spoken aloud.\n\n` +
      "[e:INSTRUCTIONS]\nLive voice mode is active.\n[/e:INSTRUCTIONS]",
    timestamp: ts,
    openclawSystem: {
      type: "mode-change",
      severity: "info",
      rollupKey: "voice:call-state",
      data,
    },
    __openclaw: { id: `m-${seq}`, seq },
  };
}

function endedEntry(seq: number, data: Record<string, unknown>, ts: number) {
  return {
    role: "user",
    content: "Telephone call ended: replies are written text again. The channel-voice speech rules no longer apply.",
    timestamp: ts,
    openclawSystem: {
      type: "mode-change",
      severity: "info",
      rollupKey: "voice:call-state",
      data,
    },
    __openclaw: { id: `m-${seq}`, seq },
  };
}

function callerEntry(seq: number, text: string, ts: number, from: string | undefined = "+44 7700 900123") {
  return {
    role: "user",
    content: text,
    timestamp: ts,
    openclawSystem: {
      type: "caller",
      severity: "info",
      data: { callId: "call-1", ...(from ? { from } : {}) },
    },
    __openclaw: { id: `m-${seq}`, seq },
  };
}

describe("telephony entry readers", () => {
  it("reads a telephone call's started entry from the line, provider and direction", () => {
    expect(readTelephonyCallStart({ type: "mode-change", data: PHONE_START_DATA })).toEqual({
      callId: "call-1",
      direction: "inbound",
      provider: "vapi",
      lineId: "line-main",
      from: "+44 7700 900123",
      to: "+44 20 7946 0000",
    });
  });

  it("believes data.transport first, without requiring a line id", () => {
    expect(
      readTelephonyCallStart({
        type: "mode-change",
        data: { ...BROWSER_START_DATA, transport: "telephony", direction: "outbound", to: "+1 555 0100" },
      }),
    ).toMatchObject({ callId: "browser-call", direction: "outbound", to: "+1 555 0100" });
    // A transport that is not telephony wins over a line and provider that happen to be there.
    expect(
      readTelephonyCallStart({ type: "mode-change", data: { ...PHONE_START_DATA, transport: "pipecat" } }),
    ).toBeUndefined();
  });

  it("reads a marker written before transport landed from its line and provider", () => {
    expect(readTelephonyCallStart({ type: "mode-change", data: LEGACY_PHONE_START_DATA })).toMatchObject({
      callId: "call-1",
      lineId: "line-main",
      provider: "vapi",
    });
    expect(
      readTelephonyCallStart({ type: "mode-change", data: { ...LEGACY_PHONE_START_DATA, lineId: undefined } }),
    ).toBeUndefined();
  });

  it("reads a telephone call's ended entry only when it names its transport", () => {
    expect(readTelephonyCallEnd({ type: "mode-change", data: { ...PHONE_END_DATA, outcome: "idle" } })).toEqual({
      callId: "call-1",
      outcome: "idle",
    });
    expect(readTelephonyCallEnd({ type: "mode-change", data: PHONE_END_DATA })).toEqual({ callId: "call-1" });
    expect(readTelephonyCallEnd({ type: "mode-change", data: LEGACY_PHONE_END_DATA })).toBeUndefined();
    expect(
      readTelephonyCallEnd({ type: "mode-change", data: { ...PHONE_END_DATA, transport: "pipecat" } }),
    ).toBeUndefined();
  });

  it("does not read a browser call's started entry as a telephone call", () => {
    expect(readTelephonyCallStart({ type: "mode-change", data: BROWSER_START_DATA })).toBeUndefined();
    const legacyBrowser = (({ transport: _t, ...rest }) => rest)(BROWSER_START_DATA);
    expect(readTelephonyCallStart({ type: "mode-change", data: legacyBrowser })).toBeUndefined();
    expect(readCallStateEvent({ type: "mode-change", data: BROWSER_START_DATA })).toEqual({
      event: "call-started",
      callId: "browser-call",
    });
  });

  it("refuses a started entry with an invalid direction, and other mode changes", () => {
    expect(
      readTelephonyCallStart({ type: "mode-change", data: { ...PHONE_START_DATA, direction: "sideways" } }),
    ).toBeUndefined();
    expect(
      readCallStateEvent({
        type: "mode-change",
        data: { source: "conversation-mode", mode: "speak-back", enabled: true },
      }),
    ).toBeUndefined();
    expect(readCallStateEvent({ type: "system-notice", data: PHONE_START_DATA })).toBeUndefined();
  });

  it("reads a caller entry's call id and number, and withholds nothing else", () => {
    expect(readCallerEntry({ type: "caller", data: { callId: "call-1", from: " +44 7700 900123 " } })).toEqual({
      callId: "call-1",
      from: "+44 7700 900123",
    });
    expect(readCallerEntry({ type: "caller", data: { callId: "call-1" } })).toEqual({ callId: "call-1" });
    expect(readCallerEntry({ type: "caller", data: {} })).toBeUndefined();
    expect(readCallerEntry({ type: "mode-change", data: { callId: "call-1" } })).toBeUndefined();
  });

  it.each([
    ["caller-hung-up", "caller-hung-up"],
    ["caller_hung_up", "caller-hung-up"],
    ["Caller hung up", "caller-hung-up"],
    ["agent-hung-up", "agent-hung-up"],
    ["hangup", "agent-hung-up"],
    ["operator-hung-up", "operator-hung-up"],
    ["idle", "idle"],
    ["idle-timeout", "idle"],
    ["stale-at-boot", "stale-at-boot"],
    ["unanswered", "unanswered"],
    ["provider-refused-hangup", "provider-refused-hangup"],
    ["provider_refused_hangup", "provider-refused-hangup"],
  ])("normalises the outcome spelling %s", (raw, expected) => {
    expect(readCallOutcome(raw)).toBe(expected);
  });

  it("leaves an unknown or missing outcome undefined", () => {
    expect(readCallOutcome("exploded")).toBeUndefined();
    expect(readCallOutcome(undefined)).toBeUndefined();
    expect(readCallOutcome(42)).toBeUndefined();
  });
});

describe("indexTelephonyCalls", () => {
  it("returns the shared empty index for a transcript with no telephone call", () => {
    const messages = mapRawChatMessages([
      { role: "user", content: "Hello", __openclaw: { id: "u1", seq: 1 } },
      startedEntry(2, BROWSER_START_DATA),
    ]);
    expect(indexTelephonyCalls(messages)).toBe(EMPTY_TELEPHONY_CALL_INDEX);
  });

  it("marks a started call with no ended entry as live, stamped from the row's time", () => {
    const index = indexTelephonyCalls(
      mapRawChatMessages([startedEntry(1, PHONE_START_DATA), callerEntry(2, "Hello?", T0 + 2_000)]),
    );
    expect(index.live).toMatchObject({ callId: "call-1", direction: "inbound", ended: false, startedAt: T0 });
    expect(index.calls.get("call-1")).toBe(index.live);
  });

  it("pairs the ended entry by call id and records the duration and outcome", () => {
    const index = indexTelephonyCalls(
      mapRawChatMessages([
        startedEntry(1, PHONE_START_DATA),
        endedEntry(2, { ...PHONE_END_DATA, outcome: "caller_hung_up" }, T0 + 272_000),
      ]),
    );
    expect(index.live).toBeNull();
    expect(index.calls.get("call-1")).toMatchObject({
      ended: true,
      startedAt: T0,
      endedAt: T0 + 272_000,
      outcome: "caller-hung-up",
    });
  });

  it("keeps an ended entry that names its transport even when its start is not loaded", () => {
    const index = indexTelephonyCalls(
      mapRawChatMessages([endedEntry(1, { ...PHONE_END_DATA, outcome: "operator-hung-up" }, T0)]),
    );
    expect(index.live).toBeNull();
    expect(index.calls.get("call-1")).toEqual({
      callId: "call-1",
      ended: true,
      endedAt: T0,
      outcome: "operator-hung-up",
    });
  });

  it("drops an ended entry with neither a loaded start nor a transport", () => {
    const index = indexTelephonyCalls(mapRawChatMessages([endedEntry(1, LEGACY_PHONE_END_DATA, T0)]));
    expect(index).toBe(EMPTY_TELEPHONY_CALL_INDEX);
  });

  it("lets a re-opened call replace its ended record, so the chat reads ended then started again", () => {
    const index = indexTelephonyCalls(
      mapRawChatMessages([
        startedEntry(1, PHONE_START_DATA),
        endedEntry(2, { ...PHONE_END_DATA, outcome: "idle" }, T0 + 60_000),
        startedEntry(3, PHONE_START_DATA, T0 + 65_000),
      ]),
    );
    expect(index.calls.size).toBe(1);
    expect(index.live).toMatchObject({ callId: "call-1", ended: false, startedAt: T0 + 65_000 });
    expect(index.live?.outcome).toBeUndefined();
  });

  it("keeps the newest unfinished call live when two are loaded", () => {
    const index = indexTelephonyCalls(
      mapRawChatMessages([
        startedEntry(1, PHONE_START_DATA),
        endedEntry(2, PHONE_END_DATA, T0 + 10_000),
        startedEntry(3, { ...PHONE_START_DATA, callId: "call-2", direction: "outbound" }, T0 + 20_000),
      ]),
    );
    expect(index.calls.size).toBe(2);
    expect(index.live?.callId).toBe("call-2");
    expect(index.calls.get("call-1")?.ended).toBe(true);
  });
});

describe("telephone call labels", () => {
  it("names the remote party by direction", () => {
    expect(telephonyRemoteParty({ direction: "inbound", from: "A", to: "B" })).toBe("A");
    expect(telephonyRemoteParty({ direction: "outbound", from: "A", to: "B" })).toBe("B");
    expect(describeTelephonyCall({ direction: "inbound", from: "+44 7700 900123" })).toBe(
      "Inbound call from +44 7700 900123",
    );
    expect(describeTelephonyCall({ direction: "outbound" })).toBe("Outbound call to an unknown number");
  });

  it("labels the caller the way the model is told, unknown number included", () => {
    expect(formatCallerLabel("+44 7700  900123 ")).toBe("Caller (+44 7700 900123)");
    expect(formatCallerLabel(undefined)).toBe(`Caller (${CALLER_UNKNOWN_NUMBER})`);
    expect(formatCallerLabel("   ")).toBe("Caller (unknown number)");
    const long = "x".repeat(80);
    const label = formatCallerLabel(long);
    expect(label.length).toBeLessThanOrEqual("Caller ()".length + 64);
    expect(label.endsWith("…)")).toBe(true);
  });

  it("formats a call length as a clock reading and never goes negative", () => {
    expect(formatCallDuration(7_000)).toBe("0:07");
    expect(formatCallDuration(272_000)).toBe("4:32");
    expect(formatCallDuration(3_727_000)).toBe("1:02:07");
    expect(formatCallDuration(-5_000)).toBe("0:00");
    expect(formatCallDuration(Number.NaN)).toBe("0:00");
  });

  it("puts the outcome in the operator's words", () => {
    expect(describeCallOutcome("caller-hung-up")).toBe("The caller hung up");
    expect(describeCallOutcome("agent-hung-up")).toBe("The agent hung up");
    expect(describeCallOutcome("operator-hung-up")).toBe("You hung up");
    expect(describeCallOutcome("idle")).toBe("Ended after a silence");
    expect(describeCallOutcome("stale-at-boot")).toBe("Ended when the runtime restarted");
    expect(describeCallOutcome("unanswered")).toBe("Not answered");
    expect(describeCallOutcome("provider-refused-hangup")).toBe("Ended here; the provider refused to hang up");
    expect(describeCallOutcome(undefined)).toBeUndefined();
  });
});

describe("a telephone call through the message converter", () => {
  it("keeps the started marker, the caller lines and the ended marker in transcript order", () => {
    const out = convertToThreadMessages(
      mapRawChatMessages([
        { role: "user", content: "Set up the line please", __openclaw: { id: "u1", seq: 1 } },
        { role: "assistant", content: "Done.", __openclaw: { id: "a1", seq: 2 } },
        startedEntry(3, PHONE_START_DATA, T0),
        callerEntry(4, "Hello, is that the clinic?", T0 + 1_000),
        { role: "assistant", content: "[[e:say]]Yes, how can I help?[[/e:say]]", __openclaw: { id: "a2", seq: 5 } },
        callerEntry(6, "I need to move my appointment.", T0 + 9_000),
        { role: "assistant", content: "[[e:say]]Of course.[[/e:say]]", __openclaw: { id: "a3", seq: 7 } },
        endedEntry(8, { ...PHONE_END_DATA, outcome: "caller-hung-up" }, T0 + 30_000),
      ]),
    );

    // System entries fold onto the previous visible row as `timelineAfter`, so
    // the thread renders them after that row and before the next reply. Each
    // carries its typed meta, which is what SystemNoticeCard dispatches on.
    expect(out.map((m) => m.id)).toEqual(["msg-seq-1", "msg-seq-2", "msg-seq-5", "msg-seq-7"]);
    const afterFirstReply = out[1].metadata?.custom?.timelineAfter as Array<Record<string, unknown>>;
    expect(afterFirstReply.map((e) => (e.custom as { system: { type: string } }).system.type)).toEqual([
      "mode-change",
      "caller",
    ]);
    expect(afterFirstReply[1].content).toBe("Hello, is that the clinic?");
    const afterSecondReply = out[2].metadata?.custom?.timelineAfter as Array<Record<string, unknown>>;
    expect(afterSecondReply.map((e) => (e.custom as { system: { type: string } }).system.type)).toEqual(["caller"]);
    const afterThirdReply = out[3].metadata?.custom?.timelineAfter as Array<Record<string, unknown>>;
    expect(afterThirdReply).toHaveLength(1);
    expect((afterThirdReply[0].custom as { system: { data: Record<string, unknown> } }).system.data.event).toBe(
      "call-ended",
    );
  });

  it("starts a fresh per-call chat with the started marker as its own row", () => {
    const out = convertToThreadMessages(
      mapRawChatMessages([startedEntry(1, PHONE_START_DATA, T0), callerEntry(2, "Hello?", T0 + 500)]),
    );
    expect(out.map((m) => m.role)).toEqual(["system", "system"]);
    expect(out[0].metadata?.custom?.system).toMatchObject({ type: "mode-change", rollupKey: "voice:call-state" });
    expect(out[1].content).toBe("Hello?");
  });
});
