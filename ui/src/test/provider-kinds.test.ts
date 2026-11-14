import { describe, expect, it } from "vitest";
import { isRoutingKind, parseProviderOfferKinds, providerOffersLine, ROUTING_KIND_PAGES, ROUTING_KINDS } from "@/lib/provider-kinds";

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
});

// Which kinds an account serves is the runtime's answer (providers.usedFor):
// the page names a kind and links its page, and recognises only the canon's ids.
describe("the routing kinds on the page", () => {
  it("recognise the canon's ids only", () => {
    expect(isRoutingKind("pdf-reading")).toBe(true);
    expect(isRoutingKind("speech")).toBe(false);
    expect(isRoutingKind(undefined)).toBe(false);
  });

  it("link every kind to the page that sets its order", () => {
    for (const kind of ROUTING_KINDS) expect(ROUTING_KIND_PAGES[kind]).toMatch(/^\/admin\//);
  });
});
