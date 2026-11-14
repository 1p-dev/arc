import { describe, expect, it } from "vitest";
import type { KindStoredLists } from "../agents/routing/kind-resolver.js";
import type { KindSources } from "../agents/routing/kind-sources.js";
import { curatedProviderIds } from "../catalog/curated-models.js";
import { chooseLiveVoiceProvider, liveVoiceKindOrder } from "./live-voice-kind.js";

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
    const expected = ["elevenlabs", "openai"].toSorted((a, b) => ids.indexOf(a) - ids.indexOf(b));
    expect(order.routable.map((state) => state.row.key)).toEqual(expected);
    expect(order.customised).toBe(false);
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
    const lower = sources({ routable: [], notRoutable: ["elevenlabs", "openai"] });
    expect(chooseLiveVoiceProvider(liveVoiceKindOrder({ sources: lower, connected: [] }))).toBeUndefined();
  });
});
