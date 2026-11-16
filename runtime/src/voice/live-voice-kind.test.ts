import { describe, expect, it } from "vitest";
import { servedKindsOfStoredProfile } from "../agents/auth-profiles/routability.js";
import type { AuthProfileStore } from "../agents/auth-profiles/types.js";
import type { KindStoredLists } from "../agents/routing/kind-resolver.js";
import type { KindSources } from "../agents/routing/kind-sources.js";
import { VOICE_CALL_PROVIDERS } from "../canon/voice-speech-models.js";
import { curatedProviderIds } from "../catalog/curated-models.js";
import {
  chooseLiveVoiceProvider,
  liveVoiceKindOrder,
  liveVoiceOfferedOnly,
  liveVoiceRowAllowed,
} from "./live-voice-kind.js";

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
    const expected = VOICE_CALL_PROVIDERS.filter((provider) => provider !== "xai").toSorted(
      (a, b) => ids.indexOf(a) - ids.indexOf(b),
    );
    expect(order.routable.map((state) => state.row.key)).toEqual(expected);
    expect(order.notRoutable.map((state) => state.row.key)).toEqual(["xai"]);
    expect(order.customised).toBe(false);
  });

  // Frank, 2026-11-16: xAI is a call voice. No installation's calls move to it by themselves.
  it("offers xAI below the line, never chosen by itself even first in the provider order, until the operator moves it up", () => {
    const xaiFirst = sources(none, ["xai", "elevenlabs", "openai"]);
    expect(liveVoiceOfferedOnly("xai")).toBe(true);
    expect(liveVoiceOfferedOnly("openai")).toBe(false);
    expect(chooseLiveVoiceProvider(liveVoiceKindOrder({ sources: xaiFirst, connected: ["xai", "elevenlabs"] }))).toBe(
      "elevenlabs",
    );
    // Only xAI connected: no call starts on it by itself.
    expect(chooseLiveVoiceProvider(liveVoiceKindOrder({ sources: sources(), connected: ["xai"] }))).not.toBe("xai");
    // Moved up, or allowed, it is used by itself; not connected, it is passed over for the next row that can serve.
    const placed = sources({ routable: ["xai", "openai"], notRoutable: [] });
    expect(chooseLiveVoiceProvider(liveVoiceKindOrder({ sources: placed, connected: ["xai", "openai"] }))).toBe("xai");
    expect(chooseLiveVoiceProvider(liveVoiceKindOrder({ sources: placed, connected: ["openai"] }))).toBe("openai");
    const allowed = sources({ routable: [], notRoutable: [], allowed: ["xai"] }, ["xai"]);
    expect(chooseLiveVoiceProvider(liveVoiceKindOrder({ sources: allowed, connected: ["xai", "openai"] }))).toBe("xai");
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
    // The lower list is not picked by itself: the row the operator blocked, then xAI's, offered until it is moved up.
    expect(placed.notRoutable.map((state) => state.row.key)).toEqual(["elevenlabs", "xai"]);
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

  // Frank, 2026-11-16: nothing that can bill is used automatically until the operator said yes for that use.
  it("never starts a call on it when only the row is allowed: the key bills and waits for the operator's OK", () => {
    const order = liveVoiceKindOrder({
      sources: sources({ routable: ["openai"], notRoutable: [], allowed: ["openai"] }),
      connected: both,
      authStore: store,
    });
    expect(chooseLiveVoiceProvider(order)).toBe("elevenlabs");
    expect(liveVoiceRowAllowed(order, "openai")).toBe(false);
    expect(order.notRoutable.find((state) => state.row.key === "openai")).toMatchObject({ needsOk: true });
  });

  it("starts a call on it once the key is allowed for live calls, the allowed row then a choice on purpose", () => {
    const placed = {
      ...store,
      accountKindPlaces: { "openai:default": { places: { "live-voice": "routable" } } },
    } as unknown as AuthProfileStore;
    const order = liveVoiceKindOrder({
      sources: sources({ routable: ["openai"], notRoutable: [], allowed: ["openai"] }),
      connected: both,
      authStore: placed,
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

  it("is not started by allowing the row alone: the key bills and was never allowed for live calls", () => {
    // A call that names its provider (an agent with a voice of its own) does not ask the list. Allowing the row is no
    // way in while the key is off for live calls (Frank, 2026-11-16).
    const order = liveVoiceKindOrder({
      sources: sources({ routable: ["elevenlabs"], notRoutable: [], allowed: ["elevenlabs"] }, ["elevenlabs"]),
      connected: both,
      authStore: store,
    });
    expect(chooseLiveVoiceProvider(order)).toBe("openai");
    expect(liveVoiceRowAllowed(order, "elevenlabs")).toBe(false);
  });
});

// The xAI call voice (4.0.34) goes through the same guard (Frank, 2026-11-16): an allowed xAI row whose key was never
// allowed for live calls waits for the operator's OK, and SuperGrok's sign-in is no answer for a kind only a key serves.
describe("an xAI key never allowed for live calls, with its row allowed", () => {
  const xaiStore = (place: "routable" | "not_routable") =>
    ({
      version: 1,
      profiles: {
        "xai:default": { type: "token", provider: "xai", token: "fixture-token" }, // secret-scan-ok: inert fixture
        "xai:api-key": { type: "api_key", provider: "xai", key: "fixture-key" }, // secret-scan-ok: inert fixture
      },
      accountKindPlaces: { "xai:api-key": { places: { "live-voice": place } } },
    }) as unknown as AuthProfileStore;
  const allowed = sources({ routable: ["xai"], notRoutable: [], allowed: ["xai"] }, ["xai"]);

  it("never starts a call on xAI by itself, and does once the key is allowed for live calls", () => {
    const held = liveVoiceKindOrder({
      sources: allowed,
      connected: ["xai", "openai"],
      authStore: xaiStore("not_routable"),
    });
    expect(chooseLiveVoiceProvider(held)).toBe("openai");
    expect(held.notRoutable.find((state) => state.row.key === "xai")).toMatchObject({
      needsOk: true,
      needsOkAccount: "xai:api-key",
    });
    const placed = liveVoiceKindOrder({
      sources: allowed,
      connected: ["xai", "openai"],
      authStore: xaiStore("routable"),
    });
    expect(chooseLiveVoiceProvider(placed)).toBe("xai");
    expect(liveVoiceRowAllowed(placed, "xai")).toBe(true);
  });
});
