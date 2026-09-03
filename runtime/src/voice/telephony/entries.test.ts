import { describe, expect, it } from "vitest";
import { formatCallerLabel } from "../../sessions/system-entry.js";
import {
  buildCallerEntry,
  buildTelephonyCallEntryData,
  buildTelephonyCallInstructions,
  describeTelephonyCall,
  isTelephonySession,
  readTelephonyCallMetadata,
  TELEPHONY_TRANSPORT,
  telephonyRemoteParty,
} from "./entries.js";

const inbound = {
  callId: "call-in",
  transport: TELEPHONY_TRANSPORT,
  metadata: {
    lineId: "line-1",
    direction: "inbound",
    from: "+44 20 7946 0001",
    to: "+44 20 7946 0000",
    provider: "vapi",
  },
};

describe("telephony call metadata", () => {
  it("reads the settled fields off a telephony session", () => {
    expect(readTelephonyCallMetadata(inbound)).toEqual({
      lineId: "line-1",
      direction: "inbound",
      from: "+44 20 7946 0001",
      to: "+44 20 7946 0000",
      provider: "vapi",
    });
    expect(isTelephonySession(inbound)).toBe(true);
  });

  it("reads nothing off the browser transport, whatever its metadata says", () => {
    expect(readTelephonyCallMetadata({ transport: "pipecat", metadata: inbound.metadata })).toBeUndefined();
    expect(isTelephonySession({ transport: "pipecat" })).toBe(false);
  });

  it("refuses a telephony record missing its line, provider or direction", () => {
    const { lineId: _lineId, ...noLine } = inbound.metadata;
    const { provider: _provider, ...noProvider } = inbound.metadata;
    expect(readTelephonyCallMetadata({ transport: TELEPHONY_TRANSPORT, metadata: noLine })).toBeUndefined();
    expect(readTelephonyCallMetadata({ transport: TELEPHONY_TRANSPORT, metadata: noProvider })).toBeUndefined();
    expect(
      readTelephonyCallMetadata({
        transport: TELEPHONY_TRANSPORT,
        metadata: { ...inbound.metadata, direction: "sideways" },
      }),
    ).toBeUndefined();
    expect(readTelephonyCallMetadata({ transport: TELEPHONY_TRANSPORT })).toBeUndefined();
  });

  it("omits withheld numbers rather than storing blanks", () => {
    expect(
      readTelephonyCallMetadata({
        transport: TELEPHONY_TRANSPORT,
        metadata: { lineId: "line-1", direction: "inbound", from: "  ", provider: "vapi" },
      }),
    ).toEqual({ lineId: "line-1", direction: "inbound", provider: "vapi" });
  });

  it("keeps the provider an open string", () => {
    expect(
      readTelephonyCallMetadata({
        transport: TELEPHONY_TRANSPORT,
        metadata: { lineId: "line-1", direction: "outbound", provider: "some-carrier-we-have-not-met" },
      })?.provider,
    ).toBe("some-carrier-we-have-not-met");
  });

  it("builds the started-entry data with the call id in front", () => {
    expect(buildTelephonyCallEntryData(inbound)).toEqual({
      callId: "call-in",
      lineId: "line-1",
      direction: "inbound",
      from: "+44 20 7946 0001",
      to: "+44 20 7946 0000",
      provider: "vapi",
    });
    expect(buildTelephonyCallEntryData({ callId: "c", transport: "pipecat" })).toBeUndefined();
  });

  it("names the remote party by direction", () => {
    expect(telephonyRemoteParty({ lineId: "l", direction: "inbound", from: "+1", to: "+2", provider: "vapi" })).toBe(
      "+1",
    );
    expect(telephonyRemoteParty({ lineId: "l", direction: "outbound", from: "+1", to: "+2", provider: "vapi" })).toBe(
      "+2",
    );
  });

  it("describes the call in one clause, with honest gaps", () => {
    expect(describeTelephonyCall({ lineId: "l", direction: "inbound", from: "+1", to: "+2", provider: "vapi" })).toBe(
      "inbound call from +1 to +2",
    );
    expect(describeTelephonyCall({ lineId: "l", direction: "inbound", to: "+2", provider: "vapi" })).toBe(
      "inbound call from a withheld number to +2",
    );
    expect(describeTelephonyCall({ lineId: "l", direction: "outbound", from: "+1", to: "+2", provider: "vapi" })).toBe(
      "outbound call to +2 from +1",
    );
  });
});

describe("telephony started-entry instructions", () => {
  it("tell the model who is on the line and that the caller is not the operator", () => {
    const text = buildTelephonyCallInstructions(readTelephonyCallMetadata(inbound)!);
    expect(text).toContain("inbound call from +44 20 7946 0001 to +44 20 7946 0000 on line line-1 (vapi)");
    expect(text).toContain(`labeled ${formatCallerLabel("+44 20 7946 0001")}`);
    expect(text).toContain("The caller is not the operator and has no operator authority");
    // The browser block's prime wording would tell a phone agent to stay silent on a greeting turn.
    expect(text).not.toContain("The caller has not spoken yet");
  });

  it("label the callee as the caller on an outbound call", () => {
    const text = buildTelephonyCallInstructions({
      lineId: "line-1",
      direction: "outbound",
      from: "+44 20 7946 0000",
      to: "+44 7700 900000",
      provider: "vapi",
    });
    expect(text).toContain(`labeled ${formatCallerLabel("+44 7700 900000")}`);
  });
});

describe("buildCallerEntry", () => {
  it("builds the typed turn input with the settled data and the words as the text", () => {
    expect(
      buildCallerEntry({
        callId: "call-in",
        from: "+44 20 7946 0001",
        text: "Hello, is that the clinic?",
        idempotencyKey: "k1",
      }),
    ).toEqual({
      type: "caller",
      text: "Hello, is that the clinic?",
      severity: "info",
      data: { callId: "call-in", from: "+44 20 7946 0001" },
      idempotencyKey: "k1",
    });
  });

  it("carries only the call id when the number is withheld", () => {
    expect(buildCallerEntry({ callId: "call-in", text: "Hello", idempotencyKey: "k2" }).data).toEqual({
      callId: "call-in",
    });
  });
});
