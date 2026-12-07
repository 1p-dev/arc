/**
 * A self-hosted line with no voice account on for callers (T-1207; Mai, D-1206 11:50): the call is refused at its
 * start, before it is answered or dialled, the way the inbound policy refuses one (the carrier gives the caller its own
 * declined-call message). Core decides and rings the operator's notice (`phoneLineVoiceRefusal`); the manager asks it.
 */

import { describe, expect, it, vi } from "vitest";
import { createManagerHarness } from "./manager.test-harness.js";

const NOTICE = "A call to the phone line was refused: no voice account may serve callers.";

describe("CallManager and the voice accounts callers may use", () => {
  it("refuses an inbound call at its start, with the policy's hang-up, when no voice account may serve callers", async () => {
    const { manager, provider } = await createManagerHarness({ inboundPolicy: "open" });
    const check = vi.fn(() => NOTICE);
    manager.setVoiceRefusal(check);

    manager.processEvent({
      id: "evt-voice-refused",
      type: "call.initiated",
      callId: "call-voice-refused",
      providerCallId: "provider-voice-refused",
      timestamp: Date.now(),
      direction: "inbound",
      from: "+15550001234",
      to: "+15550000000",
    });

    expect(check).toHaveBeenCalledTimes(1);
    expect(manager.getCallByProviderCallId("provider-voice-refused")).toBeUndefined();
    expect(provider.hangupCalls).toEqual([expect.objectContaining({ providerCallId: "provider-voice-refused" })]);
  });

  it("takes the call when an account callers may use can serve", async () => {
    const { manager, provider } = await createManagerHarness({ inboundPolicy: "open" });
    manager.setVoiceRefusal(() => undefined);

    manager.processEvent({
      id: "evt-voice-ok",
      type: "call.initiated",
      callId: "call-voice-ok",
      providerCallId: "provider-voice-ok",
      timestamp: Date.now(),
      direction: "inbound",
      from: "+15550001234",
      to: "+15550000000",
    });

    expect(manager.getCallByProviderCallId("provider-voice-ok")).toBeDefined();
    expect(provider.hangupCalls).toEqual([]);
  });

  it("asks the voice check only for a call the policy lets in", async () => {
    const { manager } = await createManagerHarness({ inboundPolicy: "disabled" });
    const check = vi.fn(() => NOTICE);
    manager.setVoiceRefusal(check);

    manager.processEvent({
      id: "evt-policy-first",
      type: "call.initiated",
      callId: "call-policy-first",
      providerCallId: "provider-policy-first",
      timestamp: Date.now(),
      direction: "inbound",
      from: "+15550001234",
      to: "+15550000000",
    });

    expect(check).not.toHaveBeenCalled();
  });

  it("never dials an outbound call that no voice account may serve, and tells the agent why", async () => {
    const { manager, provider } = await createManagerHarness({ inboundPolicy: "open" });
    const dial = vi.spyOn(provider, "initiateCall");
    manager.setVoiceRefusal(() => NOTICE);

    const result = await manager.initiateCall("+15550009999");

    expect(result).toMatchObject({ success: false, error: NOTICE });
    expect(dial).not.toHaveBeenCalled();
  });
});
