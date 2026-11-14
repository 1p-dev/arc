import { describe, expect, it } from "vitest";
import {
  defaultOrder,
  describeKindDrop,
  isListedKind,
  LISTED_KINDS,
  resolveKindOrder,
  type KindFacts,
  type KindRow,
} from "./kind-resolver.js";

const row = (key: string, extra: Partial<KindRow> = {}): KindRow => ({
  key,
  provider: key.split("/")[0],
  ...extra,
});
const facts = (overrides: Partial<KindFacts> = {}): KindFacts => ({ providerOrder: [], ...overrides });
const none = { routable: [], notRoutable: [] };
const keys = (states: Array<{ row: KindRow }>) => states.map((state) => state.row.key);

describe("the kind resolver's default order", () => {
  const rows = [row("a/1", { tier: 1 }), row("b/1"), row("c/1"), row("d/1", { tier: 1 })];

  it("keeps the caller's order within a tier and puts a lower tier first", () => {
    expect(defaultOrder(rows, []).map((entry) => entry.key)).toEqual(["b/1", "c/1", "a/1", "d/1"]);
  });

  it("sorts by the operator's provider order inside a tier, never across tiers", () => {
    expect(defaultOrder(rows, ["c", "a"]).map((entry) => entry.key)).toEqual(["c/1", "b/1", "a/1", "d/1"]);
  });

  it("is what an operator who placed nothing gets", () => {
    const order = resolveKindOrder({ rows, stored: none, facts: facts() });
    expect(keys(order.routable)).toEqual(["b/1", "c/1", "a/1", "d/1"]);
    expect(order.candidates.map((candidate) => candidate.key)).toEqual(["b/1", "c/1", "a/1", "d/1"]);
    expect(order.customised).toBe(false);
    expect(order.placedFirst).toBeUndefined();
  });
});

describe("what the operator placed", () => {
  const rows = [row("a/1"), row("b/1"), row("c/1"), row("o/1", { offeredOnly: true })];

  it("goes first in its order, with the rows nobody placed behind it in the default order", () => {
    const order = resolveKindOrder({ rows, stored: { routable: ["c/1"], notRoutable: [] }, facts: facts() });
    expect(keys(order.routable)).toEqual(["c/1", "a/1", "b/1"]);
    expect(order.placedFirst?.key).toBe("c/1");
    expect(order.customised).toBe(true);
    expect(order.routable.map((state) => state.placed)).toEqual([true, false, false]);
  });

  it("keeps a row in the not routable list out of the candidates, and out of the default remainder", () => {
    const order = resolveKindOrder({ rows, stored: { routable: [], notRoutable: ["a/1"] }, facts: facts() });
    expect(keys(order.routable)).toEqual(["b/1", "c/1"]);
    expect(keys(order.notRoutable)).toEqual(["a/1", "o/1"]);
    expect(order.candidates.map((candidate) => candidate.key)).toEqual(["b/1", "c/1"]);
    expect(order.passedOver.map((entry) => [entry.row.key, entry.drop])).toEqual([
      ["a/1", "model_not_routable"],
      ["o/1", "model_not_routable"],
    ]);
  });

  it("offers a row that is reached only on purpose in the lower list until the operator moves it up", () => {
    const base = resolveKindOrder({ rows, stored: none, facts: facts() });
    expect(keys(base.notRoutable)).toEqual(["o/1"]);
    const up = resolveKindOrder({ rows, stored: { routable: ["o/1"], notRoutable: [] }, facts: facts() });
    expect(keys(up.routable)).toEqual(["o/1", "a/1", "b/1", "c/1"]);
    expect(up.notRoutable).toEqual([]);
  });

  it("ignores a placed key that is no longer a row, and a key placed in both lists stays routable", () => {
    const order = resolveKindOrder({
      rows,
      stored: { routable: ["gone/1", "b/1"], notRoutable: ["b/1", "gone/2"] },
      facts: facts(),
    });
    expect(keys(order.routable)).toEqual(["b/1", "a/1", "c/1"]);
    expect(order.placedFirst?.key).toBe("b/1");
    expect(keys(order.notRoutable)).toEqual(["o/1"]);
  });
});

describe("what keeps a row from being picked", () => {
  const rows = [row("a/1"), row("b/1"), row("c/1")];

  it("passes over a provider that cannot serve, in its place, and says why", () => {
    const order = resolveKindOrder({
      rows,
      stored: { routable: ["a/1"], notRoutable: [] },
      facts: facts({ providerBlock: (candidate) => (candidate.provider === "a" ? "switched-off" : undefined) }),
    });
    expect(keys(order.routable)).toEqual(["a/1", "b/1", "c/1"]);
    expect(order.routable[0]?.kept).toEqual({ drop: "provider_unavailable", detail: "switched-off" });
    expect(order.candidates.map((candidate) => candidate.key)).toEqual(["b/1", "c/1"]);
    expect(describeKindDrop(order.passedOver[0] as never)).toContain("switched-off");
  });

  it("passes over an ignored model, whichever list it is in", () => {
    const order = resolveKindOrder({
      rows,
      stored: { routable: [], notRoutable: ["c/1"] },
      facts: facts({ ignored: (candidate) => candidate.key === "a/1" || candidate.key === "c/1" }),
    });
    expect(order.candidates.map((candidate) => candidate.key)).toEqual(["b/1"]);
    expect(order.passedOver.map((entry) => [entry.row.key, entry.drop])).toEqual([
      ["a/1", "model_ignored"],
      ["c/1", "model_ignored"],
    ]);
  });

  it("reports off before not routable: a switched-off provider's row in the lower list says it is off", () => {
    const order = resolveKindOrder({
      rows,
      stored: { routable: [], notRoutable: ["a/1"] },
      facts: facts({ providerBlock: (candidate) => (candidate.provider === "a" ? "not-connected" : undefined) }),
    });
    expect(order.notRoutable[0]?.kept?.drop).toBe("provider_unavailable");
  });

  it("composes the account's place with the model's through the canon's rule, account first", () => {
    const order = resolveKindOrder({
      rows,
      stored: { routable: [], notRoutable: ["a/1"] },
      facts: facts({
        accountReason: (candidate) =>
          candidate.provider === "a" || candidate.provider === "b" ? "placed_not_routable" : undefined,
      }),
    });
    // a/1 is not routable at both levels: the account's reason, the broader one, is given.
    expect(order.passedOver.map((entry) => [entry.row.key, entry.drop])).toEqual([
      ["a/1", "account_not_routable"],
      ["b/1", "account_not_routable"],
    ]);
    // A row whose account is not routable sits in the lower list saying so, and is never a candidate.
    expect(keys(order.routable)).toEqual(["c/1"]);
    expect(keys(order.notRoutable)).toEqual(["a/1", "b/1"]);
    expect(order.candidates.map((candidate) => candidate.key)).toEqual(["c/1"]);
  });

  it("puts a row whose account is not routable in the lower list even when its provider cannot serve, saying it is off", () => {
    const order = resolveKindOrder({
      rows,
      stored: none,
      facts: facts({
        providerBlock: (candidate) => (candidate.provider === "a" ? "switched-off" : undefined),
        accountReason: (candidate) => (candidate.provider === "a" ? "placed_not_routable" : undefined),
      }),
    });
    expect(keys(order.routable)).toEqual(["b/1", "c/1"]);
    expect(order.notRoutable.map((state) => [state.row.key, state.kept?.drop])).toEqual([
      ["a/1", "provider_unavailable"],
    ]);
  });

  it("puts a row whose account is not routable in the lower list when its model is ignored too", () => {
    const order = resolveKindOrder({
      rows,
      stored: none,
      facts: facts({
        ignored: (candidate) => candidate.key === "a/1",
        accountReason: (candidate) => (candidate.provider === "a" ? "placed_not_routable" : undefined),
      }),
    });
    expect(keys(order.routable)).toEqual(["b/1", "c/1"]);
    expect(order.notRoutable.map((state) => [state.row.key, state.kept?.drop])).toEqual([["a/1", "model_ignored"]]);
  });

  it("answers no candidate when nothing can serve, and still lists every row", () => {
    const order = resolveKindOrder({ rows, stored: none, facts: facts({ providerBlock: () => "not-connected" }) });
    expect(order.candidates).toEqual([]);
    expect(keys(order.routable)).toEqual(["a/1", "b/1", "c/1"]);
  });
});

describe("the kinds that have two lists", () => {
  it("are decision models, web search, and from phase 5 image generation, image and video description and transcription, from phase 6 spoken replies, and from phase 7 the bound kinds, embeddings and live voice", () => {
    expect([...LISTED_KINDS].toSorted()).toEqual(
      [
        "embedding",
        "image-description",
        "image-generation",
        "judgement",
        "live-voice",
        "spoken-replies",
        "transcription",
        "video-description",
        "web-search",
      ].toSorted(),
    );
    expect(isListedKind("transcription")).toBe(true);
    expect(isListedKind("spoken-replies")).toBe(true);
    // `speech` is the voice model each provider speaks with, not the list of providers.
    expect(isListedKind("speech")).toBe(false);
    expect(isListedKind("embedding")).toBe(true);
    expect(isListedKind("live-voice")).toBe(true);
  });
});
