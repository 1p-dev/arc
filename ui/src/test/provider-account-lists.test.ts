import { describe, expect, it } from "vitest";

import {
  accountServes,
  isAccountRoutable,
  planMove,
  planReorder,
  type AccountListRow,
} from "@/lib/providerAccountLists";

const row = (id: string, extra: Partial<AccountListRow> = {}): AccountListRow => ({
  id,
  provider: id.split(":")[0],
  source: "profile",
  ...extra,
});

// What the page holds: every account in the order the runtime reads them, and
// the two lists cut from it.
const claudeMax = row("anthropic:max");
const claudeKey = row("anthropic:key", { routable: false });
const openaiKey = row("openai:key");
const groqKey = row("groq:key", { routable: false });
const flat = [claudeMax, claudeKey, openaiKey, groqKey];
const lists = {
  routable: flat.filter(isAccountRoutable),
  notRoutable: flat.filter((r) => !isAccountRoutable(r)),
};

describe("which list an account is in", () => {
  it("is the runtime's answer, and a row it says nothing about is routable", () => {
    expect(isAccountRoutable({ routable: false })).toBe(false);
    expect(isAccountRoutable({ routable: true })).toBe(true);
    expect(isAccountRoutable({})).toBe(true);
  });
});

describe("what a row says it serves and is kept from", () => {
  it("serves every kind its provider lists when routable, and is kept from none", () => {
    expect(accountServes({ catalogueKinds: ["chat", "embedding", "web-search"] })).toEqual({
      serves: "chat, embeddings and web search",
    });
    expect(accountServes({ catalogueKinds: ["chat"] })).toEqual({ serves: "chat" });
  });

  it("is kept from chat when not routable, and still serves the kinds that do not read the place", () => {
    expect(accountServes({ routable: false, catalogueKinds: ["chat", "embedding"] })).toEqual({
      serves: "embeddings",
      keptFrom: "chat",
    });
    expect(accountServes({ routable: false, catalogueKinds: ["chat"] })).toEqual({ keptFrom: "chat" });
  });

  it("takes a provider the catalogue lists no kinds for as serving chat, as a custom endpoint does", () => {
    expect(accountServes({})).toEqual({ serves: "chat" });
    expect(accountServes({ routable: false })).toEqual({ keptFrom: "chat" });
  });
});

describe("a move inside a list", () => {
  it("onto another account of the same provider reorders that provider's accounts, the other list's included", () => {
    const flatTwo = [row("anthropic:a"), row("anthropic:b"), row("anthropic:c", { routable: false })];
    expect(planReorder(flatTwo, flatTwo.slice(0, 2), 1, 0)).toEqual({
      kind: "accounts",
      provider: "anthropic",
      order: ["anthropic:b", "anthropic:a", "anthropic:c"],
    });
  });

  it("onto an account of another provider moves the whole provider there", () => {
    const three = [row("a:1"), row("b:1"), row("c:1")];
    expect(planReorder(three, three, 2, 0)).toEqual({ kind: "providers", order: ["c", "a", "b"] });
    expect(planReorder(three, three, 0, 2)).toEqual({ kind: "providers", order: ["b", "c", "a"] });
  });

  it("writes nothing for a move onto itself", () => {
    expect(planReorder(flat, flat, 1, 1)).toBeNull();
  });
});

describe("a move between the lists", () => {
  it("down writes the place alone: the lower list's order decides nothing", () => {
    expect(
      planMove(flat, lists, { list: "routable", index: 1 }, { list: "notRoutable", index: 0 }),
    ).toEqual({ place: { profileId: "openai:key", place: "not_routable" } });
  });

  it("up to the end of the routable list writes the place alone", () => {
    expect(planMove(flat, lists, { list: "notRoutable", index: 1 }, { list: "routable", index: 2 })).toEqual({
      place: { profileId: "groq:key", place: "routable" },
    });
  });

  it("up onto a row writes the place and takes the row's place in the order", () => {
    expect(planMove(flat, lists, { list: "notRoutable", index: 1 }, { list: "routable", index: 0 })).toEqual({
      place: { profileId: "groq:key", place: "routable" },
      order: { kind: "providers", order: ["groq", "anthropic", "openai"] },
    });
    // Onto an account of its own provider, it reorders that provider's accounts instead.
    expect(planMove(flat, lists, { list: "notRoutable", index: 0 }, { list: "routable", index: 0 })).toEqual({
      place: { profileId: "anthropic:key", place: "routable" },
      order: { kind: "accounts", provider: "anthropic", order: ["anthropic:key", "anthropic:max"] },
    });
  });

  it("up to the end lands behind the routable accounts of its own provider, never ahead of the sign-in", () => {
    // The key was stored before the sign-ins in the provider's own order.
    const key = row("anthropic:key", { routable: false });
    const max = row("anthropic:max");
    const openai = row("openai:key");
    const stored = [key, max, openai];
    const split = { routable: [max, openai], notRoutable: [key] };
    expect(planMove(stored, split, { list: "notRoutable", index: 0 }, { list: "routable", index: 2 })).toEqual({
      place: { profileId: "anthropic:key", place: "routable" },
      order: { kind: "accounts", provider: "anthropic", order: ["anthropic:max", "anthropic:key"] },
    });
  });

  it("up to the end, with nothing of its provider routable, puts the provider behind the last routable one", () => {
    const first = row("groq:key", { routable: false });
    const max = row("anthropic:max");
    const openai = row("openai:key");
    const stored = [first, max, openai];
    const split = { routable: [max, openai], notRoutable: [first] };
    expect(planMove(stored, split, { list: "notRoutable", index: 0 }, { list: "routable", index: 2 })).toEqual({
      place: { profileId: "groq:key", place: "routable" },
      order: { kind: "providers", order: ["anthropic", "openai", "groq"] },
    });
  });

  it("up to the end rewrites no order that already puts it last", () => {
    const max = row("anthropic:max");
    const key = row("anthropic:key", { routable: false });
    const stored = [max, key];
    expect(
      planMove(stored, { routable: [max], notRoutable: [key] }, { list: "notRoutable", index: 0 }, { list: "routable", index: 1 }),
    ).toEqual({ place: { profileId: "anthropic:key", place: "routable" } });
  });

  it("in the lower list a row moves among its own provider's accounts only, and a drag onto another provider writes nothing", () => {
    const a1 = row("anthropic:a", { routable: false });
    const a2 = row("anthropic:b", { routable: false });
    const g = row("groq:k", { routable: false });
    const stored = [a1, a2, g];
    const split = { routable: [], notRoutable: stored };
    expect(planMove(stored, split, { list: "notRoutable", index: 1 }, { list: "notRoutable", index: 0 })).toEqual({
      order: { kind: "accounts", provider: "anthropic", order: ["anthropic:b", "anthropic:a"] },
    });
    expect(planMove(stored, split, { list: "notRoutable", index: 2 }, { list: "notRoutable", index: 0 })).toEqual({});
  });

  it("writes nothing for a row that is not there", () => {
    expect(planMove(flat, lists, { list: "routable", index: 9 }, { list: "notRoutable", index: 0 })).toEqual({});
  });
});
