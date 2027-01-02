import { describe, expect, it } from "vitest";
import { kindOffIn } from "@/components/settings/model-lists/kind-pool";
import { allowedOnCalls, fastCallsNow, speaksSentence, textNow, whyNothingServes } from "@/components/voice-page/services/service-words";
import { kindLists, listRow } from "@/test/helpers/model-purposes";

const eleven = (over = {}) => listRow({ key: "elevenlabs", provider: "elevenlabs", name: "ElevenLabs", label: "ElevenLabs", ...over });
const openai = (over = {}) => listRow({ key: "openai", provider: "openai", name: "OpenAI", label: "OpenAI", ...over });

// A closed row on Services names what is really in the way, never "connect a service" when one is connected.
describe("why nothing serves", () => {
  it("names the pool a use is switched off for, whatever the services could do", () => {
    const use = { lists: kindLists([eleven()]), offIn: "Studio" };
    expect(whyNothingServes(use)).toBe("It is switched off for Studio, in Accounts & Pools.");
    expect(speaksSentence(use, undefined)).toBe("Replies are not spoken. It is switched off for Studio, in Accounts & Pools.");
    expect(fastCallsNow(use).help).toContain("It is switched off for Studio");
    expect(fastCallsNow(use).lead).toBeUndefined();
  });

  it("says no call can start where Live calls are off, and that calls are standard where only the live models are", () => {
    const fastOn = (disabledKinds: Record<string, boolean>) => {
      const pool = { name: "Studio", disabledKinds };
      return fastCallsNow({ lists: kindLists([openai()]), offIn: kindOffIn(pool, "realtime"), callsOffIn: kindOffIn(pool, "live-voice") });
    };
    const callsOff = fastOn({ "live-voice": true });
    expect(callsOff.help).toBe("No call can start on Studio, fast or standard. Live calls are switched off for it, in Accounts & Pools.");
    expect(callsOff.lead).toBeUndefined();
    expect(fastOn({ realtime: true }).help).toBe(
      "No live model can serve now, so every call is a standard one. It is switched off for Studio, in Accounts & Pools.",
    );
  });

  it("gives each connected service's own reason when none can serve now", () => {
    const lists = kindLists([
      eleven({ usable: false, reason: "unavailable" }),
      openai({ usable: false, reason: "switched-off" }),
      listRow({ key: "never", provider: "never", name: "Never", usable: false, reason: "not-connected" }),
    ]);
    expect(whyNothingServes({ lists })).toBe("ElevenLabs: Its accounts can't be used right now. OpenAI: Switched off.");
  });

  it("says a connected service is not used automatically, and asks to connect one only when none is", () => {
    expect(whyNothingServes({ lists: kindLists([], [eleven()]) })).toMatch(/^No connected service is used automatically/);
    expect(whyNothingServes({ lists: kindLists([]) })).toBe("Connect a service in Accounts & Pools.");
  });

  it("keeps the two uses' reasons apart when they differ", () => {
    expect(textNow({ lists: kindLists([]), offIn: "Studio" }, { lists: kindLists([]) }).help).toBe(
      "Voice notes: It is switched off for Studio, in Accounts & Pools. Dictation and calls: Connect a service in Accounts & Pools.",
    );
    expect(textNow({ lists: kindLists([eleven()]) }, { lists: kindLists([openai({ usable: false, reason: "unavailable" })]) }).help).toContain(
      "Nothing can listen on calls now. OpenAI: Its accounts can't be used right now.",
    );
  });

  it("says no call can start when no voice account can serve, and keeps today's words when one is connected", () => {
    expect(fastCallsNow({ lists: kindLists([]), noAccount: "unconnected" }).help).toBe(
      "No call can start, fast or standard: no voice account is connected. Connect a service in Accounts & Pools.",
    );
    expect(
      fastCallsNow({ lists: kindLists([openai({ usable: false, reason: "switched-off" })]), noAccount: "unusable" }).help,
    ).toBe("No call can start, fast or standard: no voice account can be used right now. OpenAI: Switched off.");
    // Twin with an account connected (e.g. ElevenLabs for standard calls, no live model): keeps today's words.
    expect(fastCallsNow({ lists: kindLists([]) }).help).toBe(
      "No live model can serve now, so every call is a standard one. Connect a service in Accounts & Pools.",
    );

    expect(allowedOnCalls(kindLists([]), "unconnected")).toBe("No voice account is connected.");
    expect(allowedOnCalls(kindLists([]), "unusable")).toBe("No service is allowed on calls.");
    expect(allowedOnCalls(kindLists([]))).toBe("No service is allowed on calls.");
    expect(allowedOnCalls(kindLists([openai()]), "unconnected")).toBe("OpenAI.");
  });
});

describe("a use switched off for a pool", () => {
  it("switches off what a call listens with and its live models with Live calls", () => {
    const pool = { name: "Studio", disabledKinds: { "live-voice": true } };
    expect(kindOffIn(pool, "live-voice")).toBe("Studio");
    expect(kindOffIn(pool, "call-listening")).toBe("Studio");
    expect(kindOffIn(pool, "realtime")).toBe("Studio");
    expect(kindOffIn(pool, "spoken-replies")).toBeUndefined();
    expect(kindOffIn(undefined, "realtime")).toBeUndefined();
  });
});
