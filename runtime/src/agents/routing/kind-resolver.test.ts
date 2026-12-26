import { describe, expect, it } from "vitest";
import {
  defaultOrder,
  describeKindDrop,
  namedRowOf,
  needsOkRefusal,
  isListedKind,
  isTurnedOff,
  LISTED_KIND_PAGES,
  LISTED_KINDS,
  resolveKindOrder,
  turnedOffRefusal,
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
    const order = resolveKindOrder({ kind: "judgement", rows, stored: none, facts: facts() });
    expect(keys(order.routable)).toEqual(["b/1", "c/1", "a/1", "d/1"]);
    expect(order.candidates.map((candidate) => candidate.key)).toEqual(["b/1", "c/1", "a/1", "d/1"]);
    expect(order.customised).toBe(false);
    expect(order.placedFirst).toBeUndefined();
  });
});

describe("what the operator placed", () => {
  const rows = [row("a/1"), row("b/1"), row("c/1"), row("o/1", { offeredOnly: true })];

  it("goes first in its order, with the rows nobody placed behind it in the default order", () => {
    const order = resolveKindOrder({
      kind: "judgement",
      rows,
      stored: { routable: ["c/1"], notRoutable: [] },
      facts: facts(),
    });
    expect(keys(order.routable)).toEqual(["c/1", "a/1", "b/1"]);
    expect(order.placedFirst?.key).toBe("c/1");
    expect(order.customised).toBe(true);
    expect(order.routable.map((state) => state.placed)).toEqual([true, false, false]);
  });

  it("keeps a row in the not routable list out of the candidates, and out of the default remainder", () => {
    const order = resolveKindOrder({
      kind: "judgement",
      rows,
      stored: { routable: [], notRoutable: ["a/1"] },
      facts: facts(),
    });
    expect(keys(order.routable)).toEqual(["b/1", "c/1"]);
    expect(keys(order.notRoutable)).toEqual(["a/1", "o/1"]);
    expect(order.candidates.map((candidate) => candidate.key)).toEqual(["b/1", "c/1"]);
    expect(order.passedOver.map((entry) => [entry.row.key, entry.drop])).toEqual([
      ["a/1", "model_not_routable"],
      ["o/1", "model_not_routable"],
    ]);
  });

  it("offers a row that is reached only on purpose in the lower list until the operator moves it up", () => {
    const base = resolveKindOrder({ kind: "judgement", rows, stored: none, facts: facts() });
    expect(keys(base.notRoutable)).toEqual(["o/1"]);
    const up = resolveKindOrder({
      kind: "judgement",
      rows,
      stored: { routable: ["o/1"], notRoutable: [] },
      facts: facts(),
    });
    expect(keys(up.routable)).toEqual(["o/1", "a/1", "b/1", "c/1"]);
    expect(up.notRoutable).toEqual([]);
  });

  it("ignores a placed key that is no longer a row, and a key that is ordered and blocked stays blocked", () => {
    // The order and the switches are stored apart, so a block set after a drag finds the key still in the order.
    const order = resolveKindOrder({
      kind: "judgement",
      rows,
      stored: { routable: ["gone/1", "b/1"], notRoutable: ["b/1", "gone/2"] },
      facts: facts(),
    });
    expect(keys(order.routable)).toEqual(["a/1", "c/1"]);
    expect(order.placedFirst).toBeUndefined();
    expect(keys(order.notRoutable)).toEqual(["b/1", "o/1"]);
  });
});

describe("what keeps a row from being picked", () => {
  const rows = [row("a/1"), row("b/1"), row("c/1")];

  it("passes over a provider that cannot serve, in its place, and says why", () => {
    const order = resolveKindOrder({
      kind: "judgement",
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
      kind: "judgement",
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
      kind: "judgement",
      rows,
      stored: { routable: [], notRoutable: ["a/1"] },
      facts: facts({ providerBlock: (candidate) => (candidate.provider === "a" ? "not-connected" : undefined) }),
    });
    expect(order.notRoutable[0]?.kept?.drop).toBe("provider_unavailable");
  });

  it("composes the account's place with the model's through the canon's rule, account first", () => {
    const order = resolveKindOrder({
      kind: "judgement",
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
      kind: "judgement",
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
      kind: "judgement",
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
    const order = resolveKindOrder({
      kind: "judgement",
      rows,
      stored: none,
      facts: facts({ providerBlock: () => "not-connected" }),
    });
    expect(order.candidates).toEqual([]);
    expect(keys(order.routable)).toEqual(["a/1", "b/1", "c/1"]);
  });
});

describe("the kinds that have two lists", () => {
  it("are decision models, web search, and from phase 5 image generation, image and video description and transcription, from phase 6 spoken replies, from phase 7 the bound kinds, embeddings and live voice, from 4.0.29 reading PDFs, and from voice routing phase 3 a call's listening and realtime lists", () => {
    expect([...LISTED_KINDS].toSorted()).toEqual(
      [
        "call-listening",
        "realtime",
        "embedding",
        "image-description",
        "image-generation",
        "judgement",
        "live-voice",
        "pdf-reading",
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
    expect(isListedKind("pdf-reading")).toBe(true);
  });
});

describe("a model's own switch: allowed, the account, blocked (canon order)", () => {
  const rows = [row("a/1"), row("b/1"), row("c/1"), row("o/1", { offeredOnly: true })];
  const accountOut = (keys: string[]) => ({
    accountReason: (candidate: KindRow) =>
      keys.includes(candidate.key) ? ("placed_not_routable" as const) : undefined,
  });

  it("keeps a row of a kept-out account in the lower list, saying the account decided", () => {
    const order = resolveKindOrder({ kind: "judgement", rows, stored: none, facts: facts(accountOut(["b/1"])) });
    expect(keys(order.routable)).toEqual(["a/1", "c/1"]);
    expect(keys(order.notRoutable)).toEqual(["o/1", "b/1"]);
    expect(order.notRoutable.find((state) => state.row.key === "b/1")).toMatchObject({
      decidedBy: "account",
      kept: { drop: "account_not_routable" },
    });
  });

  it("serves an allowed row although its account is kept out, when that account cannot bill", () => {
    const order = resolveKindOrder({
      kind: "judgement",
      rows,
      stored: { routable: [], notRoutable: [], allowed: ["b/1"] },
      facts: facts({ ...accountOut(["b/1"]), accountCanBill: () => false }),
    });
    expect(keys(order.routable)).toEqual(["a/1", "b/1", "c/1"]);
    expect(order.candidates.map((candidate) => candidate.key)).toContain("b/1");
    expect(order.routable.find((state) => state.row.key === "b/1")).toMatchObject({
      decidedBy: "allowed",
      placed: true,
    });
    expect(order.routable.find((state) => state.row.key === "b/1")).not.toHaveProperty("needsOk");
    expect(order.customised).toBe(true);
  });

  // Frank, 2026-11-16: nothing that can bill is used automatically until the operator said yes for that use.
  it("never picks an allowed row whose kept-out account bills: it waits in the lower list for the operator's OK", () => {
    const held: string[] = [];
    const order = resolveKindOrder({
      kind: "image-generation",
      rows,
      stored: { routable: ["b/1"], notRoutable: [], allowed: ["b/1"] },
      facts: facts({
        ...accountOut(["b/1"]),
        accountCanBill: () => true,
        noteNeedsOk: (candidate) => held.push(candidate.key),
      }),
    });
    expect(order.candidates.map((candidate) => candidate.key)).toEqual(["a/1", "c/1"]);
    expect(order.notRoutable.find((state) => state.row.key === "b/1")).toMatchObject({
      decidedBy: "account",
      switch: "always",
      needsOk: true,
      kept: { drop: "account_not_routable" },
    });
    expect(order.passedOver.map((entry) => [entry.row.key, entry.drop])).toContainEqual([
      "b/1",
      "account_not_routable",
    ]);
    expect(held).toEqual(["b/1"]);
  });

  it("holds an allowed row on a kept-out account when the caller cannot say whether it bills", () => {
    const order = resolveKindOrder({
      kind: "transcription",
      rows,
      stored: { routable: [], notRoutable: [], allowed: ["b/1"] },
      facts: facts(accountOut(["b/1"])),
    });
    expect(order.candidates.map((candidate) => candidate.key)).not.toContain("b/1");
    expect(order.notRoutable.find((state) => state.row.key === "b/1")).toMatchObject({ needsOk: true });
  });

  it("serves a row offered only on purpose once it is allowed, and not by ordering alone being a switch", () => {
    const allowed = resolveKindOrder({
      kind: "judgement",
      rows,
      stored: { routable: [], notRoutable: [], allowed: ["o/1"] },
      facts: facts(),
    });
    expect(keys(allowed.routable)).toEqual(["a/1", "b/1", "c/1", "o/1"]);
    expect(keys(allowed.notRoutable)).toEqual([]);
  });

  it("does not let an order lift a kept-out row: only a switch does", () => {
    const order = resolveKindOrder({
      kind: "judgement",
      rows,
      stored: { routable: ["b/1", "a/1"], notRoutable: [] },
      facts: facts(accountOut(["b/1"])),
    });
    expect(keys(order.routable)).toEqual(["a/1", "c/1"]);
    expect(keys(order.notRoutable)).toContain("b/1");
  });

  it("reports a blocked row as blocked, and off before the others", () => {
    const order = resolveKindOrder({
      kind: "judgement",
      rows,
      stored: { routable: [], notRoutable: ["a/1"] },
      facts: facts({ ignored: (candidate) => candidate.key === "c/1" }),
    });
    expect(order.notRoutable.find((state) => state.row.key === "a/1")).toMatchObject({ decidedBy: "blocked" });
    expect(order.routable.find((state) => state.row.key === "c/1")).toMatchObject({
      decidedBy: "off",
      kept: { drop: "model_ignored" },
    });
  });

  // The review of Turn off, 2026-11-15: Undo guessed the switch from decidedBy, and lost a block on a kept-out
  // account and an allow whose provider could not serve. Each row carries its own switch, whatever decided it.
  it("carries each row's own switch, whatever level decided it", () => {
    const order = resolveKindOrder({
      kind: "judgement",
      rows,
      stored: { routable: [], notRoutable: ["b/1"], allowed: ["a/1"], off: ["o/1"], offFrom: { "o/1": "always" } },
      facts: facts({
        ...accountOut(["b/1"]),
        providerBlock: (candidate) => (candidate.key === "a/1" ? "not-connected" : undefined),
      }),
    });
    const of = (key: string) => [...order.routable, ...order.notRoutable, ...order.off].find((s) => s.row.key === key);
    expect(of("a/1")).toMatchObject({ decidedBy: "off", switch: "always" });
    expect(of("b/1")).toMatchObject({ decidedBy: "account", switch: "never" });
    // A row turned off also carries the switch it had before, which Turn back on puts back.
    expect(of("o/1")).toMatchObject({ decidedBy: "off", switch: "off", offFrom: "always" });
    expect(of("c/1")?.switch).toBeUndefined();
    expect(of("a/1")?.offFrom).toBeUndefined();
  });
});

// Frank, 2026-11-15: "we need to have a 'turn off' or something - so you can stop it being in the 'only when you pick
// it' list". A model's third switch for a kind, "off": in neither list, never a candidate, refused when named.
describe("a model turned off for the kind", () => {
  const rows = [row("a/1"), row("b/1"), row("c/1"), row("o/1", { offeredOnly: true })];

  it("is in neither list and never a candidate, and is passed over as turned off", () => {
    const order = resolveKindOrder({
      kind: "image-generation",
      rows,
      stored: { routable: [], notRoutable: ["c/1"], off: ["a/1", "o/1"] },
      facts: facts(),
    });
    expect(keys(order.routable)).toEqual(["b/1"]);
    expect(keys(order.notRoutable)).toEqual(["c/1"]);
    expect(keys(order.off)).toEqual(["a/1", "o/1"]);
    expect(order.off.map((state) => [state.decidedBy, state.placed, state.kept])).toEqual([
      ["off", true, { drop: "model_off" }],
      ["off", true, { drop: "model_off" }],
    ]);
    expect(order.candidates.map((candidate) => candidate.key)).toEqual(["b/1"]);
    expect(order.passedOver.map((entry) => [entry.row.key, entry.drop])).toEqual([
      ["c/1", "model_not_routable"],
      ["a/1", "model_off"],
      ["o/1", "model_off"],
    ]);
    expect(order.customised).toBe(true);
    expect(describeKindDrop({ drop: "model_off" })).toBe("the operator turned it off for this kind");
  });

  it("wins over an order, an allow and a kept-out account: off is the broadest level", () => {
    const order = resolveKindOrder({
      kind: "image-generation",
      rows,
      stored: { routable: ["a/1", "b/1"], notRoutable: [], allowed: ["a/1"], off: ["a/1"] },
      facts: facts({ accountReason: (candidate) => (candidate.key === "a/1" ? "placed_not_routable" : undefined) }),
    });
    expect(keys(order.routable)).toEqual(["b/1", "c/1"]);
    expect(keys(order.notRoutable)).toEqual(["o/1"]);
    expect(keys(order.off)).toEqual(["a/1"]);
  });

  it("is only this kind's: the same rows with nothing turned off are drawn as before", () => {
    const off = resolveKindOrder({ kind: "image-generation", rows, stored: { ...none, off: ["a/1"] }, facts: facts() });
    const other = resolveKindOrder({ kind: "image-description", rows, stored: none, facts: facts() });
    expect(keys(off.routable)).toEqual(["b/1", "c/1"]);
    expect(keys(other.routable)).toEqual(["a/1", "b/1", "c/1"]);
    expect(other.off).toEqual([]);
  });

  it("ignores a key turned off that is no longer a row, as it ignores any other stored key", () => {
    const order = resolveKindOrder({ kind: "judgement", rows, stored: { ...none, off: ["gone/1"] }, facts: facts() });
    expect(order.off).toEqual([]);
    expect(order.candidates.map((candidate) => candidate.key)).toEqual(["a/1", "b/1", "c/1"]);
  });

  it("is refused by name with the way back on, and a key matches whatever its case", () => {
    expect(isTurnedOff({ off: ["OpenAI/GPT-Image-2"] }, "openai/gpt-image-2")).toBe(true);
    expect(isTurnedOff({}, "openai/gpt-image-2")).toBe(false);
    const line = turnedOffRefusal("pdf-reading", "openai/gpt-6");
    expect(line).toContain("openai/gpt-6 is turned off for reading PDFs");
    expect(line).toContain('"Turned off"');
    expect(line).toContain(LISTED_KIND_PAGES["pdf-reading"]);
    expect(Object.keys(LISTED_KIND_PAGES).toSorted()).toEqual([...LISTED_KINDS].toSorted());
  });
});

// The coordinator's ruling under Frank's rule (2026-11-16): an agent naming a model for one call is not the operator's
// yes, so a row held for their OK is refused at the agent's tool, and the refusal shows the way to the yes.
// Widened on the coordinator's ruling (2026-11-16): the guard's held-row lookup is the one lookup an agent's named row
// goes through. A held row is one case of "its account bills and is not allowed for the kind", beside a row never
// allowed on such an account; a row kept out by an account that cannot bill, or blocked, is used only when picked.
describe("a row an agent names that waits for the operator's OK", () => {
  const order = resolveKindOrder({
    kind: "image-generation",
    rows: [row("a/1"), row("b/1"), row("b/2"), row("c/1"), row("a/2")],
    stored: { routable: [], notRoutable: ["a/2"], allowed: ["b/1"] },
    facts: facts({
      accountReason: (candidate) =>
        candidate.provider === "b" || candidate.provider === "c" ? "placed_not_routable" : undefined,
      accountCanBill: (candidate) => candidate.provider === "b",
      needsOkAccount: (candidate) => (candidate.provider === "b" ? "b:key" : undefined),
    }),
  });

  it("marks every row kept out by an account that bills, allowed or not, with the account the yes is for", () => {
    const held = order.notRoutable.find((state) => state.row.key === "b/1");
    const never = order.notRoutable.find((state) => state.row.key === "b/2");
    const keptFree = order.notRoutable.find((state) => state.row.key === "c/1");
    expect(held).toMatchObject({ needsOk: true, needsOkAccount: "b:key", accountBills: true, billingAccount: "b:key" });
    expect(never).toMatchObject({ accountBills: true, billingAccount: "b:key" });
    expect(never?.needsOk).toBeUndefined();
    expect(keptFree?.accountBills).toBeUndefined();
  });

  it("is found in the kind's order by its key, case aside, a held row and a never-allowed one alike", () => {
    expect(namedRowOf(order, " B/1 ")).toMatchObject({
      state: "bills",
      row: { needsOk: true, needsOkAccount: "b:key" },
    });
    expect(namedRowOf(order, "b/2")).toMatchObject({ state: "bills" });
    expect(namedRowOf(order, "c/1")).toMatchObject({ state: "outside" });
    expect(namedRowOf(order, "a/2")).toMatchObject({ state: "outside" });
    expect(namedRowOf(order, "a/1")).toEqual({ state: "routable" });
    expect(namedRowOf(order, "")).toEqual({ state: "unknown" });
  });

  it("is refused with the way to the operator's yes: use_for on the account, or Allow on the page, never ask_pin", () => {
    const refusal = needsOkRefusal("image-generation", "b/1", "b:key");
    expect(refusal).toContain("waits for the operator's OK for making images");
    expect(refusal).toContain('providers(action=use_for, profileId="b:key", kinds=["image-generation"])');
    expect(refusal).toContain("ask_pin does not lift it");
    expect(refusal).toContain("Routing & Models → Other Uses → Images");
    expect(refusal).not.toContain("Image Models > Generation");
    expect(needsOkRefusal("judgement", "b/1")).toContain("providers(action=use_for, the account");
  });

  it("maps every listed kind to the page that draws it: Other Uses, and the Voice page for the voice kinds", () => {
    for (const [kind, page] of Object.entries(LISTED_KIND_PAGES)) {
      expect(page, kind).toMatch(/^(Routing & Models → Other Uses|Voice → Services) → /);
    }
    expect(LISTED_KIND_PAGES["image-generation"]).toBe("Routing & Models → Other Uses → Images");
    expect(LISTED_KIND_PAGES["image-description"]).toBe("Routing & Models → Other Uses → Vision & PDFs → Images");
    expect(LISTED_KIND_PAGES["spoken-replies"]).toBe("Voice → Services → What speaks → Change");
    expect(LISTED_KIND_PAGES.transcription).toBe(
      "Voice → Services → What turns speech into text → Change → Voice notes",
    );
    expect(LISTED_KIND_PAGES.judgement).toBe("Routing & Models → Other Uses → Decisions");
    expect(LISTED_KIND_PAGES["web-search"]).toBe("Routing & Models → Other Uses → Web Search");
    expect(LISTED_KIND_PAGES.embedding).toBe("Routing & Models → Other Uses → Memory search");
  });

  it("says a row never allowed is not allowed for the kind, and names its provider when no account is known", () => {
    const refusal = needsOkRefusal("image-generation", "b/2", undefined, { held: false, provider: "b" });
    expect(refusal).toContain("its account bills and is not allowed for making images");
    expect(refusal).toContain('providers(action=use_for, provider="b", kinds=["image-generation"])');
    expect(refusal).toContain("ask_pin does not lift it");
    expect(refusal).not.toContain("they chose to use it automatically");
  });
});

describe("a default the provider refused for the kind", () => {
  const rows = [row("a/new"), row("b/1"), row("a/dear", { offeredOnly: true }), row("a/before", { offeredOnly: true })];
  const order = (stored: { routable: string[]; notRoutable: string[] }, cheaper: readonly string[]) =>
    keys(
      resolveKindOrder({
        kind: "image-description",
        rows,
        stored,
        facts: facts({
          providerOrder: ["a", "b"],
          modelRefused: (entry) => entry.key === "a/new",
          noDearer: (entry) => cheaper.includes(entry.key),
        }),
      }).routable,
    );

  it("gives way to its provider's next row that costs no more, and stays behind it", () => {
    expect(order(none, ["a/before"])).toEqual(["a/before", "a/new", "b/1"]);
  });

  it("gives way to nothing when every other row of its provider costs more", () => {
    expect(order(none, [])).toEqual(["a/new", "b/1"]);
  });

  it("stays where the operator placed it", () => {
    expect(order({ routable: ["a/new", "b/1"], notRoutable: [] }, ["a/before"])).toEqual(["a/new", "b/1"]);
  });
});
