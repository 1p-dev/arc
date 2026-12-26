/**
 * A self-hosted line with no voice account on for callers (T-1207; Mai, D-1206 11:50). The call is never dialled, and an
 * inbound one is hung up before it is answered, unless the carrier can say the closing sentence: then it is taken, and
 * told as it connects. Core decides and tells the operator (`phoneLineVoiceRefusal`); the manager asks it.
 */

import { describe, expect, it, vi } from "vitest";
import { createManagerHarness, FakeProvider } from "./manager.test-harness.js";
import type { AccountPoolRefusal } from "./types.js";

const REFUSAL = { line: "+15550000000", pool: "reception", reason: "No voice account may serve callers." };

describe("CallManager and the voice accounts callers may use", () => {
  it("refuses an inbound call at its start, with the policy's hang-up, when no voice account may serve callers", async () => {
    const { manager, provider } = await createManagerHarness({ inboundPolicy: "open" });
    const check = vi.fn((_from: string | undefined) => REFUSAL);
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

    // The caller's number says whose chat it is, and so which project's pool pays.
    expect(check.mock.calls).toEqual([["+15550001234"]]);
    expect(manager.getCallByProviderCallId("provider-voice-refused")).toBeUndefined();
    expect(provider.hangupCalls).toEqual([expect.objectContaining({ providerCallId: "provider-voice-refused" })]);
    await vi.waitFor(async () =>
      expect(await manager.getCallHistory()).toEqual([
        expect.objectContaining({
          providerCallId: "provider-voice-refused",
          state: "hangup-bot",
          metadata: { accountPoolRefusal: { at: expect.any(Number), ...REFUSAL } },
        }),
      ]),
    );
  });

  it("takes the call when the carrier can say why itself, so the caller is told as it connects", async () => {
    const provider = Object.assign(new FakeProvider("twilio"), { playClosingSentence: vi.fn(async () => {}) });
    const { manager } = await createManagerHarness({ provider: "twilio", inboundPolicy: "open" }, provider);
    manager.setVoiceRefusal(() => REFUSAL);

    manager.processEvent({
      id: "evt-voice-told",
      type: "call.initiated",
      callId: "call-voice-told",
      providerCallId: "provider-voice-told",
      timestamp: Date.now(),
      direction: "inbound",
      from: "+15550001234",
      to: "+15550000000",
    });

    expect(manager.getCallByProviderCallId("provider-voice-told")).toBeDefined();
    expect(provider.hangupCalls).toEqual([]);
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
    const check = vi.fn(() => REFUSAL);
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

  it("dials a conversation only when the line's pool can hold it, and tells the agent why it didn't", async () => {
    const provider = new FakeProvider("twilio");
    const dial = vi.spyOn(provider, "initiateCall");
    const { manager } = await createManagerHarness(
      { provider: "twilio", streaming: { enabled: true }, maxConcurrentCalls: 3 },
      provider,
    );
    const check = vi.fn(async (): Promise<AccountPoolRefusal | undefined> => REFUSAL);
    manager.setConversationRefusal(check);
    const call = (mode: "conversation" | "notify") =>
      manager.initiateCall("+15550009999", undefined, { message: "Your order is ready.", mode });

    const refused = await call("conversation");
    expect(refused).toMatchObject({ callId: "", success: false });
    expect(refused.error).toContain('"reception"');
    expect(refused.error).toContain(REFUSAL.reason);
    expect(dial).not.toHaveBeenCalled();
    expect(manager.getActiveCalls()).toEqual([]);

    // The project that names the pool can't be read, so there is no pool to name.
    check.mockResolvedValueOnce({ line: REFUSAL.line, reason: "The project's account pools couldn't be read." });
    expect((await call("conversation")).error).toContain("can't tell which account pool pays for its calls");

    // A one-way message is said in the carrier's own voice, on no account: the pool is not asked.
    check.mockClear();
    expect((await call("notify")).success).toBe(true);
    expect(check).not.toHaveBeenCalled();

    check.mockResolvedValueOnce(undefined);
    expect((await call("conversation")).success).toBe(true);
    expect(dial).toHaveBeenCalledTimes(2);
  });

  it("never dials an outbound call that no voice account may serve, and tells the agent why", async () => {
    const { manager, provider } = await createManagerHarness({ inboundPolicy: "open" });
    const dial = vi.spyOn(provider, "initiateCall");
    manager.setVoiceRefusal(() => REFUSAL);

    const result = await manager.initiateCall("+15550009999");

    expect(result.success).toBe(false);
    expect(result.error).toContain('"reception"');
    // The reason names accounts: the operator reads it, not the agent.
    expect(result.error).not.toContain(REFUSAL.reason);
    expect(dial).not.toHaveBeenCalled();
  });
});
