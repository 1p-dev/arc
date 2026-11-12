import { describe, expect, it } from "vitest";
import { kindsServedByAccount, parseProviderOfferKinds, providerOffersLine } from "@/lib/provider-kinds";

// What a provider offers arrives on the wire as kind ids; the page names each
// one, in one order, and drops what it cannot name rather than showing an id.
describe("a provider's kinds on the page", () => {
  it("keep the known kinds once each, in the page's order", () => {
    expect(parseProviderOfferKinds(["web-search", "chat", "chat", "embedding", "bogus", 4, null])).toEqual([
      "chat",
      "embedding",
      "web-search",
    ]);
  });

  it("read anything that is not a list as none", () => {
    expect(parseProviderOfferKinds(undefined)).toEqual([]);
    expect(parseProviderOfferKinds("chat")).toEqual([]);
    expect(parseProviderOfferKinds({ chat: true })).toEqual([]);
  });

  it("make one line with the labels the admin pages use, and none for no kinds", () => {
    expect(providerOffersLine(["chat", "judgement", "realtime-voice"])).toBe("Offers: Chat · Decisions · Live voice");
    expect(providerOffersLine([])).toBeUndefined();
  });

  it("are chat alone on a subscription sign-in, and all of them on an API key", () => {
    const kinds = ["chat", "embedding", "web-search"] as const;
    expect(kindsServedByAccount(kinds, "oauth")).toEqual(["chat"]);
    expect(kindsServedByAccount(kinds, "token")).toEqual(["chat"]);
    expect(kindsServedByAccount(["embedding"], "oauth")).toEqual([]);
    expect(kindsServedByAccount(kinds, "api_key")).toEqual([...kinds]);
    expect(kindsServedByAccount(kinds, undefined)).toEqual([...kinds]);
  });
});
