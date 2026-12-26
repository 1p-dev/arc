import { afterEach, describe, expect, it, vi } from "vitest";
import { createManagerHarness, FakeProvider } from "../manager.test-harness.js";
import { CLOSING_SENTENCE_MS } from "./closing-sentence.js";

const REFUSAL = { line: "+15550000000", pool: "reception", reason: "The account pools couldn't be read." };
const SENTENCE = "Please try again later.";

async function liveCall(provider: FakeProvider) {
  const { manager } = await createManagerHarness({ provider: "twilio", inboundPolicy: "open" }, provider);
  manager.processEvent({
    id: "evt-1",
    type: "call.answered",
    callId: "CA-1",
    providerCallId: "CA-1",
    timestamp: Date.now(),
    direction: "inbound",
    from: "+15550001111",
    to: "+15550000000",
  });
  const call = manager.getCallByProviderCallId("CA-1");
  if (!call) {
    throw new Error("the call was not taken");
  }
  return { manager, call };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("a call the line's account pool refused", () => {
  it("hears one sentence in the carrier's voice, then ends, and its record keeps line, pool and why", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const closing = vi.fn(async (_input: { text: string }) => {});
    const provider = Object.assign(new FakeProvider("twilio"), { playClosingSentence: closing });
    const { manager, call } = await liveCall(provider);
    await manager.endRefusedByPool(call, REFUSAL, SENTENCE);
    await manager.endRefusedByPool(call, REFUSAL, SENTENCE);

    expect(closing).toHaveBeenCalledTimes(1);
    expect(closing.mock.calls[0]?.[0].text).toBe(SENTENCE);
    expect(provider.hangupCalls).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(CLOSING_SENTENCE_MS);
    expect(provider.hangupCalls).toHaveLength(1);
    vi.useRealTimers();
    await vi.waitFor(async () => {
      const stored = (await manager.getCallHistory()).find((entry) => entry.state === "hangup-bot");
      expect(stored?.metadata?.accountPoolRefusal).toEqual({ at: expect.any(Number), ...REFUSAL });
    });
  });

  it("lets no later reply speak over the sentence", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const provider = Object.assign(new FakeProvider("twilio"), { playClosingSentence: vi.fn(async () => {}) });
    const { manager, call } = await liveCall(provider);
    await manager.endRefusedByPool(call, REFUSAL, SENTENCE);
    const spoken = provider.playTtsCalls.length;
    expect(await manager.speak(call.callId, "An older reply.")).toMatchObject({ success: false });
    expect(provider.playTtsCalls).toHaveLength(spoken);
    expect(await manager.continueCall(call.callId, "Are you there?")).toMatchObject({ success: false });
    expect(provider.startListeningCalls).toHaveLength(0);
  });

  it("ends at once when the sentence can't be said", async () => {
    const provider = Object.assign(new FakeProvider("twilio"), {
      playClosingSentence: async () => {
        throw new Error("carrier refused");
      },
    });
    const { manager, call } = await liveCall(provider);
    await manager.endRefusedByPool(call, REFUSAL, SENTENCE);
    expect(provider.hangupCalls).toHaveLength(1);
  });
});
