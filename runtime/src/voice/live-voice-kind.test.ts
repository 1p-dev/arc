import { describe, expect, it } from "vitest";
import { servedKindsOfStoredProfile } from "../agents/auth-profiles/routability.js";
import type { AuthProfileStore } from "../agents/auth-profiles/types.js";
import type { KindStoredLists } from "../agents/routing/kind-resolver.js";
import type { KindSources } from "../agents/routing/kind-sources.js";
import { VOICE_CALL_PROVIDERS } from "../canon/voice-speech-models.js";
import { curatedProviderIds } from "../catalog/curated-models.js";
import { chooseLiveVoiceProvider, liveVoiceKindOrder, liveVoiceRowAllowed } from "./live-voice-kind.js";

const none: KindStoredLists = { routable: [], notRoutable: [] };
const sources = (stored: KindStoredLists = none, providerOrder: string[] = []): KindSources => ({
  stored: () => stored,
  providerOrder: () => providerOrder,
  ignored: () => new Set(),
});

describe("the live voice list", () => {
  it("has each voice provider as a row, the catalogue's order by default", () => {
    const order = liveVoiceKindOrder({ sources: sources(), connected: ["openai", "elevenlabs"] });
    const ids = curatedProviderIds();
    const expected = VOICE_CALL_PROVIDERS.toSorted((a, b) => ids.indexOf(a) - ids.indexOf(b));
    expect(order.routable.map((state) => state.row.key)).toEqual(expected);
    expect(order.customised).toBe(false);
  });

  it("has xAI as a row, which a call starts on once it is connected and first", () => {
    const xaiFirst = sources(none, ["xai", "elevenlabs", "openai"]);
    expect(chooseLiveVoiceProvider(liveVoiceKindOrder({ sources: xaiFirst, connected: ["xai", "openai"] }))).toBe("xai");
    // Not connected, it is passed over for the next row that can serve.
    expect(chooseLiveVoiceProvider(liveVoiceKindOrder({ sources: xaiFirst, connected: ["openai"] }))).toBe("openai");
  });

  it("follows the operator's provider order, then what the operator placed", () => {
    expect(
      liveVoiceKindOrder({ sources: sources(none, ["elevenlabs", "openai"]), connected: ["openai", "elevenlabs"] })
        .candidates[0]?.key,
    ).toBe("elevenlabs");
    const placed = liveVoiceKindOrder({
      sources: sources({ routable: ["openai"], notRoutable: ["elevenlabs"] }, ["elevenlabs", "openai"]),
      connected: ["openai", "elevenlabs"],
    });
    expect(placed.candidates.map((row) => row.key)).toEqual(["openai"]);
    // The lower list is not picked by itself.
    expect(placed.notRoutable.map((state) => state.row.key)).toEqual(["elevenlabs"]);
  });

  it("chooses the first row that can serve, else the first row, so a start that cannot be served fails with that provider's reason", () => {
    const placed = sources({ routable: ["elevenlabs", "openai"], notRoutable: [] });
    expect(chooseLiveVoiceProvider(liveVoiceKindOrder({ sources: placed, connected: ["openai"] }))).toBe("openai");
    expect(chooseLiveVoiceProvider(liveVoiceKindOrder({ sources: placed, connected: [] }))).toBe("elevenlabs");
    // Nothing placed in the routable list: the lower list's row is not the choice.
    const lower = sources({ routable: [], notRoutable: [...VOICE_CALL_PROVIDERS] });
    expect(chooseLiveVoiceProvider(liveVoiceKindOrder({ sources: lower, connected: [] }))).toBeUndefined();
  });
});

// Frank, 2026-11-14: no automatic part uses a non-routable model by its own choice.
describe("a key kept out of live calls", () => {
  const store = {
    version: 1,
    profiles: { "openai:default": { type: "api_key", provider: "openai", key: "fixture-key" } }, // secret-scan-ok: inert fixture
    accountKindPlaces: { "openai:default": { places: { "live-voice": "not_routable" } } },
  } as unknown as AuthProfileStore;
  const both = ["openai", "elevenlabs"];

  it("never starts a call by itself: its provider is in the lower list, and the next row is chosen", () => {
    const order = liveVoiceKindOrder({
      sources: sources({ routable: ["openai", "elevenlabs"], notRoutable: [] }),
      connected: both,
      authStore: store,
    });
    expect(order.candidates.map((row) => row.key)).toEqual(["elevenlabs"]);
    expect(chooseLiveVoiceProvider(order)).toBe("elevenlabs");
    expect(order.notRoutable.find((state) => state.row.key === "openai")).toMatchObject({
      kept: { drop: "account_not_routable" },
      decidedBy: "account",
    });
  });

  it("starts a call on it once the operator allows the row, which is then a choice on purpose", () => {
    const order = liveVoiceKindOrder({
      sources: sources({ routable: ["openai"], notRoutable: [], allowed: ["openai"] }),
      connected: both,
      authStore: store,
    });
    expect(chooseLiveVoiceProvider(order)).toBe("openai");
    expect(liveVoiceRowAllowed(order, "openai")).toBe(true);
    expect(liveVoiceRowAllowed(order, "elevenlabs")).toBe(false);
  });
});

// ElevenLabs has no realtime block, so it was never counted as serving live calls: a key it holds had no Live calls
// switch and could not be kept out, and a call the list started on it billed that key by itself.
describe("an ElevenLabs key switched off for live calls", () => {
  const store = {
    version: 1,
    profiles: {
      "elevenlabs:default": { type: "api_key", provider: "elevenlabs", key: "fixture-key" }, // secret-scan-ok: inert fixture
      "openai:default": { type: "api_key", provider: "openai", key: "fixture-key" }, // secret-scan-ok: inert fixture
    },
    accountKindPlaces: { "elevenlabs:default": { places: { "live-voice": "not_routable" } } },
  } as unknown as AuthProfileStore;
  const both = ["elevenlabs", "openai"];

  it("serves live calls as an account, so it has the switch the operator turned off", () => {
    expect(servedKindsOfStoredProfile(store, "elevenlabs:default")).toContain("live-voice");
  });

  it("is never chosen automatically for a call, even first in the operator's order", () => {
    const order = liveVoiceKindOrder({
      sources: sources({ routable: ["elevenlabs", "openai"], notRoutable: [] }, ["elevenlabs"]),
      connected: both,
      authStore: store,
    });
    expect(order.candidates.map((row) => row.key)).toEqual(["openai"]);
    expect(chooseLiveVoiceProvider(order)).toBe("openai");
    expect(order.notRoutable.find((state) => state.row.key === "elevenlabs")).toMatchObject({
      kept: { drop: "account_not_routable" },
      decidedBy: "account",
    });
  });

  it("still serves a call that names it: the operator's choice on purpose", () => {
    // A call that names its provider (an agent with a voice of its own) does not ask the list; allowing the row is the other way in.
    const order = liveVoiceKindOrder({
      sources: sources({ routable: ["elevenlabs"], notRoutable: [], allowed: ["elevenlabs"] }, ["elevenlabs"]),
      connected: both,
      authStore: store,
    });
    expect(chooseLiveVoiceProvider(order)).toBe("elevenlabs");
    expect(liveVoiceRowAllowed(order, "elevenlabs")).toBe(true);
  });
});
