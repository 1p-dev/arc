/**
 * The card as a channel message (slice 6), pure: the projection's bytes, the
 * 64-byte check on every button value, the mapping from a button back to the
 * card's own answer, and the three shapes (buttons, display, link).
 *
 * The cards are the recipes and the cards shown before recipes as the store
 * keeps them, so a change to either that would change what a channel shows
 * fails here.
 */

import { describe, expect, it } from "vitest";
import { validateCardStructure } from "../../canon/a2ui-chat-catalogue.mjs";
import RETIRED_FAN from "../fixtures/retired-fanned-cards.json" with { type: "json" };
import { getRecipe } from "../recipes/index.js";
import type { CardSpec } from "../types.js";
import {
  CARD_BUTTON_LABEL_MAX_CHARS,
  CARD_MARKS,
  CARD_SETTLE_RESERVE_CHARS,
  type CardProjectionInput,
  cardAnswerLabel,
  cardPressAt,
  projectCard,
  revealLine,
  settledCardText,
} from "./projection.js";
import MIGRATED_CARDS from "./projection.migrated-cards.json" with { type: "json" };
import { CARD_CHOICE_VALUE_MAX_BYTES, cardChoiceValue, parseCardChoiceValue } from "./values.js";

const UI_ID = "ui_abcdefghijklmnopqrst";

/**
 * A card shown before recipes, as the store keeps it: the components the retired expander drew for that name and
 * data (`projection.migrated-cards.json`), frozen. The projection reads it like any card.
 */
function frozenCard(
  name: string,
  data: Record<string, unknown>,
  extra: Partial<CardProjectionInput> = {},
): CardProjectionInput {
  const result = (
    MIGRATED_CARDS.cards as Record<
      string,
      { title: string; spec: CardSpec; data: Record<string, unknown>; finalActions: string[]; wait: boolean }
    >
  )[JSON.stringify([name, data])];
  if (!result) {
    throw new Error(`no stored migrated card for ${name}`);
  }
  // The card as `ui_show` stores it: normalised by the canon (a Button's
  // label shorthand becomes a Text child, and so on).
  const stored = validateCardStructure({ ...result.spec, data: result.data });
  if (!stored.ok) {
    throw new Error(JSON.stringify(stored.errors));
  }
  return {
    uiId: UI_ID,
    title: result.title,
    spec: stored.card as CardSpec,
    data: result.data,
    finalActions: result.finalActions,
    wait: result.wait,
    revision: 1,
    ...extra,
  };
}

describe("the crd value", () => {
  it("names the card, the revision and the button, in ASCII within 64 bytes", () => {
    expect(cardChoiceValue(UI_ID, 1, 0)).toBe("crd:ui_abcdefghijklmnopqrst:1:0");
    // The longest value the format allows still fits Telegram's callback_data.
    const longest = cardChoiceValue(UI_ID, 999_999_999, 99);
    expect(longest).toBe("crd:ui_abcdefghijklmnopqrst:999999999:99");
    expect(Buffer.byteLength(longest ?? "", "utf8")).toBeLessThanOrEqual(CARD_CHOICE_VALUE_MAX_BYTES);
    expect(longest).toMatch(/^[\x20-\x7e]+$/);
  });

  it("refuses to make a value it could not answer", () => {
    expect(cardChoiceValue("ui_SHOUTING", 1, 0)).toBeNull();
    expect(cardChoiceValue(UI_ID, 0, 0)).toBeNull();
    expect(cardChoiceValue(UI_ID, 1_000_000_000, 0)).toBeNull();
    expect(cardChoiceValue(UI_ID, 1, 100)).toBeNull();
    expect(cardChoiceValue(UI_ID, 1.5, 0)).toBeNull();
  });

  it("reads back exactly what it wrote, and nothing else", () => {
    expect(parseCardChoiceValue(" crd:ui_abcdefghijklmnopqrst:7:2 ")).toEqual({ uiId: UI_ID, revision: 7, index: 2 });
    for (const other of [
      "crd:ui_abcdefghijklmnopqrst:7:Yes please",
      "crd:ui_abcdefghijklmnopqrst:0:1",
      "crd:ui_abcdefghijklmnopqrst:07:1",
      "crd:ui_abcdefghijklmnopqrst:7:123",
      "opr:op_abc_123:0",
      "crd:ui_abcdefghijklmnopqrstu:7:2",
      "crd:ui_abcdéfghijklmnopqrs:7:2",
      `crd:${UI_ID}:7:2${" ".repeat(70)}x`,
      undefined,
    ]) {
      expect(parseCardChoiceValue(other), String(other)).toBeNull();
    }
  });
});

describe("a confirm", () => {
  it("is its title and body as text, and Cancel and Confirm as buttons", () => {
    const card = frozenCard("confirm", { title: "Delete the draft?", body: "It has **3** unsent replies." });
    expect(projectCard(card)).toEqual({
      kind: "buttons",
      text: "**Delete the draft?**\n\nIt has **3** unsent replies.",
      buttons: [
        { label: "Cancel", value: "crd:ui_abcdefghijklmnopqrst:1:0" },
        { label: "Confirm", value: "crd:ui_abcdefghijklmnopqrst:1:1", style: "primary" },
      ],
      presses: [
        { action: "cancel", values: {}, label: "Cancel" },
        { action: "confirm", values: {}, label: "Confirm" },
      ],
    });
  });

  it("shows a message preview and answers with it as it was written", () => {
    const card = frozenCard("confirm", {
      title: "Send this reply?",
      message: "Thanks, see you Tuesday.",
      confirmLabel: "Send",
    });
    const projection = projectCard(card);
    expect(projection.kind).toBe("buttons");
    expect(projection.text).toBe("**Send this reply?**\n\nMessage:\nThanks, see you Tuesday.");
    expect(cardPressAt(card, 1)).toEqual({
      action: "confirm",
      values: { message: "Thanks, see you Tuesday." },
      label: "Send",
    });
  });

  it("goes to the web card when the message to send is left empty", () => {
    const card = frozenCard("confirm", { title: "Send a reply?", message: "" });
    expect(projectCard(card)).toMatchObject({ kind: "link", reason: "form" });
  });
});

describe("a choice", () => {
  const options = [
    { value: "harbour", title: "Harbour view" },
    { value: "garden", title: "Garden room" },
    { value: "loft", title: "The loft" },
    { value: "suite", title: "Suite" },
  ];

  it("is one button per option, answering with the card's own action and that option's value", () => {
    const card = frozenCard("choice-cards", { title: "Which room?", prompt: "Two nights.", options });
    const projection = projectCard(card);
    expect(projection).toMatchObject({ kind: "buttons", text: "**Which room?**\n\nTwo nights." });
    if (projection.kind !== "buttons") {
      throw new Error("not buttons");
    }
    expect(projection.buttons.map((button) => [button.label, button.value])).toEqual([
      ["Harbour view", "crd:ui_abcdefghijklmnopqrst:1:0"],
      ["Garden room", "crd:ui_abcdefghijklmnopqrst:1:1"],
      ["The loft", "crd:ui_abcdefghijklmnopqrst:1:2"],
      ["Suite", "crd:ui_abcdefghijklmnopqrst:1:3"],
    ]);
    expect(cardPressAt(card, 2)).toEqual({ action: "choose", values: { selection: ["loft"] }, label: "The loft" });
    expect(cardPressAt(card, 4)).toBeNull();
  });

  it("lists the options in the text only when they say more than their title", () => {
    const card = frozenCard("choice-cards", {
      title: "Plan",
      options: [
        { value: "basic", title: "Basic", price: "€5" },
        { value: "pro", title: "Pro", description: "For teams", price: "€20" },
      ],
    });
    expect(projectCard(card).text).toBe("**Plan**\n\n1. Basic · €5\n2. Pro · For teams · €20");
  });

  it("carries the revision the presser saw", () => {
    const card = frozenCard("choice-cards", { title: "Which room?", options }, { revision: 4 });
    const projection = projectCard(card);
    expect(projection.kind === "buttons" && projection.buttons[0]?.value).toBe("crd:ui_abcdefghijklmnopqrst:4:0");
  });

  it("goes to the web card when several may be picked", () => {
    const card = frozenCard("choice-cards", { title: "Which rooms?", options, multiple: true });
    const projection = projectCard(card, { link: "https://player-one.example/chat/agent/main/main" });
    expect(projection).toEqual({
      kind: "link",
      reason: "form",
      text: "**Which rooms?**\n\n• Harbour view\n• Garden room\n• The loft\n• Suite\n\n✍️ → https://player-one.example/chat/agent/main/main",
    });
  });

  it("bounds a long option title on its button", () => {
    const long = "A room with a very long name that goes on and on past any button";
    const card = frozenCard("choice-cards", {
      title: "Which room?",
      options: [{ value: "a", title: long }, options[1]],
    });
    const projection = projectCard(card);
    const label = projection.kind === "buttons" ? projection.buttons[0]?.label : "";
    expect(label?.length).toBe(CARD_BUTTON_LABEL_MAX_CHARS);
    expect(label?.endsWith("…")).toBe(true);
  });
});

describe("what a channel cannot answer", () => {
  it("never puts a secret on the channel: a pointer to the web card, no buttons", () => {
    const card: CardProjectionInput = {
      uiId: UI_ID,
      title: "Connect Stripe",
      spec: {
        components: [
          { id: "root", component: "Column", children: ["intro", "key", "go"] },
          { id: "intro", component: "Text", text: "Paste the secret key." },
          { id: "key", component: "VaultField", label: "Secret key", value: { path: "/__vault/stripe" } },
          { id: "go", component: "Button", label: "Save", action: { event: { name: "save" } } },
        ],
      },
      data: {},
      finalActions: ["save"],
      wait: true,
      revision: 1,
    };
    expect(projectCard(card)).toEqual({
      kind: "link",
      reason: "secret",
      text: "**Connect Stripe**\n\nPaste the secret key.\n\n🔐 → Arc",
    });
    expect(cardPressAt(card, 0)).toBeNull();
  });

  // A secret of several lines is a vault field all the same: the channel, which has no vault capture, gets the pointer
  // to the web card and never a field to type a key into (operator, 2026-10-20).
  it("sends a long vault field (a key, a certificate) to the web card, never as a field to fill", () => {
    const stored = validateCardStructure({
      components: [
        { id: "root", component: "FormFlow", action: { event: { name: "save" } }, children: ["intro", "key"] },
        { id: "intro", component: "Text", text: "Add the deploy key." },
        {
          id: "key",
          component: "VaultField",
          variant: "longText",
          kind: "private-key",
          label: "Private key",
          placeholder: "Paste the whole .pem file",
          value: { path: "/__vault/deploy-key" },
        },
      ],
    });
    expect(stored.ok).toBe(true);
    const card: CardProjectionInput = {
      uiId: UI_ID,
      title: "Deploy key",
      spec: (stored as { card: CardSpec }).card,
      data: {},
      finalActions: ["save"],
      wait: true,
      revision: 1,
    };
    expect(projectCard(card)).toEqual({
      kind: "link",
      reason: "secret",
      text: "**Deploy key**\n\nAdd the deploy key.\n\n🔐 → Arc",
    });
    expect(cardPressAt(card, 0)).toBeNull();
  });

  it("sends a form to the web card", () => {
    const card = frozenCard("form", {
      title: "Your details",
      fields: [
        { type: "text", id: "name", label: "Name" },
        { type: "text", id: "city", label: "City" },
      ],
    });
    expect(projectCard(card)).toMatchObject({ kind: "link", reason: "form" });
  });
});

describe("a display card", () => {
  it("is its text alone, lists and all, with no buttons", () => {
    const card = frozenCard("status", {
      title: "Import",
      state: { label: "Running", busy: true },
      stats: [
        { name: "Rows", value: 1200 },
        { name: "Errors", value: 2 },
      ],
      note: "About a minute left.",
    });
    expect(projectCard(card)).toEqual({
      kind: "display",
      // The title is said once though the heading row repeats it; each figure is a tile (a Card in a Grid) and reads as a line.
      text: "**Import**\n\nRunning\n• Rows · **1,200**\n• Errors · **2**\nAbout a minute left.",
    });
  });

  it("is bounded to the channel's message with room left for the settled mark", () => {
    // The frozen card was stored with a note of 4,000 characters, the text limit then (it is 100,000 now): far longer
    // than the message either way, which is what this bounds.
    const card = frozenCard("status", {
      title: "Log",
      state: { label: "Done" },
      note: "x".repeat(4000),
    });
    const text = projectCard(card, { limit: 1000 }).text;
    expect(text.length).toBe(1000 - CARD_SETTLE_RESERVE_CHARS);
    expect(text.endsWith("…")).toBe(true);
  });
});

/** A card composed from components, as `ui_show` stores it: through the canon, which normalises it. */
function composed(title: string, components: unknown[], data: Record<string, unknown> = {}): CardProjectionInput {
  const stored = validateCardStructure({ components, data });
  if (!stored.ok) {
    throw new Error(JSON.stringify(stored.errors));
  }
  return { uiId: UI_ID, title, spec: stored.card as CardSpec, data, finalActions: [], wait: false, revision: 1 };
}

describe("a Route (DECISIONS 61)", () => {
  const FLIGHTS = {
    flights: [
      {
        from: { label: "07:15", sublabel: "LHR" },
        to: { label: "10:05", sublabel: "MUC" },
        duration: "1h 50m",
        stops: "Direct",
        price: "£142",
      },
      {
        from: { label: "09:40", sublabel: "LGW" },
        to: { label: "14:55", sublabel: "MUC" },
        duration: "4h 15m",
        stops: "1 stop",
        price: "£98",
      },
      {
        from: { label: "18:20", sublabel: "LHR" },
        to: { label: "21:10", sublabel: "MUC" },
        duration: "1h 50m",
        stops: 2,
        price: "£176",
      },
    ],
  };
  const flights = () =>
    composed(
      "London → Munich",
      [
        { id: "root", component: "List", children: { componentId: "flight", path: "/flights" } },
        { id: "flight", component: "Row", children: ["route", "price"] },
        {
          id: "route",
          component: "Route",
          from: { path: "from" },
          to: { path: "to" },
          duration: { path: "duration" },
          stops: { path: "stops" },
          icon: "plane",
        },
        { id: "price", component: "Text", text: { path: "price" } },
      ],
      FLIGHTS,
    );

  it("reads as from → to · duration · stops, each end its label and what sits under it, per bound item", () => {
    expect(projectCard(flights())).toEqual({
      kind: "display",
      text: [
        "**London → Munich**",
        "",
        "• 07:15 LHR → 10:05 MUC · 1h 50m · Direct · £142",
        "• 09:40 LGW → 14:55 MUC · 4h 15m · 1 stop · £98",
        // A count with no label is the card's dots as marks, never words the card did not write.
        "• 18:20 LHR → 21:10 MUC · 1h 50m · ●● · £176",
      ].join("\n"),
    });
  });

  it("reads literal ends, leaves out what the route does not say, and says no stops for a count of none", () => {
    const route = (props: Record<string, unknown>) =>
      projectCard(composed("Leg", [{ id: "root", component: "Route", ...props }])).text;
    expect(
      route({ from: "Dover", to: { label: "Calais", sublabel: "Port" }, duration: "1h 30m", stops: 0, icon: "globe" }),
    ).toBe("**Leg**\n\nDover → Calais Port · 1h 30m");
    expect(route({ from: "Depot", to: "Your door" })).toBe("**Leg**\n\nDepot → Your door");
    expect(route({ from: "A", to: "B", stops: 7 })).toBe("**Leg**\n\nA → B · ●●●");
  });

  it("draws nothing for a route whose bound ends are missing, and never throws on odd data", () => {
    const card = composed(
      "Leg",
      [{ id: "root", component: "Route", from: { path: "/a" }, to: { path: "/b" }, stops: { path: "/s" } }],
      { a: 7, b: { label: ["x"] }, s: "1 stop" },
    );
    expect(projectCard(card).text).toBe("**Leg**\n\n7 → … · 1 stop");
    const empty = composed("Leg", [{ id: "root", component: "Route", from: { path: "/a" }, to: { path: "/b" } }], {});
    expect(projectCard(empty).text).toBe("**Leg**");
  });
});

describe("a call (a tel: link, DECISIONS 67)", () => {
  it("says the number after the link's label, which the channel's own app makes a link of", () => {
    const card = composed("Ember & Rye", [
      { id: "root", component: "Row", children: ["call", "named", "site"] },
      { id: "call", component: "Link", href: "tel:+44 20 7946 0000", label: "Call", icon: "phone" },
      { id: "named", component: "Link", href: "tel:+44 20 7946 0000", label: "Call +44 20 7946 0000" },
      { id: "site", component: "Link", href: "https://www.emberandrye.co.uk/", label: "Site" },
    ]);
    expect(projectCard(card).text).toBe(
      "**Ember & Rye**\n\nCall +44 20 7946 0000 · Call +44 20 7946 0000 · [Site](https://www.emberandrye.co.uk/)",
    );
  });

  it("projects a workspace:// Link as its plain label on channels", () => {
    const card = composed("Skill review", [
      { id: "root", component: "Row", children: ["file", "pr"] },
      {
        id: "file",
        component: "Link",
        href: "workspace://82b15f74-0491-4c60-b2b7-d8593d3bc6f9/arc/coding-setup.md",
        label: "coding-setup.md",
      },
      { id: "pr", component: "Link", href: "https://github.com/1p-dev/arc/pull/1", label: "PR #1" },
    ]);
    expect(projectCard(card).text).toBe(
      "**Skill review**\n\ncoding-setup.md · [PR #1](https://github.com/1p-dev/arc/pull/1)",
    );
  });
});

describe("a Mark (DECISIONS 67)", () => {
  it("reads as its code, per bound item, before what its row shows; its logo is a picture a channel leaves out", () => {
    const card = composed(
      "Carriers",
      [
        { id: "root", component: "List", children: { componentId: "row", path: "/rows" } },
        { id: "row", component: "Row", children: ["mark", "name"] },
        { id: "mark", component: "Mark", code: { path: "code" }, tone: { path: "tone" }, image: { path: "logo" } },
        { id: "name", component: "Text", text: { path: "name" } },
      ],
      {
        rows: [
          { code: "LH", tone: "brand", logo: "https://logos.example.com/lh.png", name: "Lufthansa" },
          { code: "Northwind", name: "Northwind Air" },
          { name: "No code" },
        ],
      },
    );
    expect(projectCard(card).text).toBe("**Carriers**\n\n• LH · Lufthansa\n• Nor · Northwind Air\n• No code");
  });

  it("reads a literal mark alone, and nothing for a code of spaces", () => {
    expect(projectCard(composed("Brand", [{ id: "root", component: "Mark", code: "JdV" }])).text).toBe(
      "**Brand**\n\nJdV",
    );
    expect(
      projectCard(composed("Brand", [{ id: "root", component: "Mark", code: { path: "/c" } }], { c: "   " })).text,
    ).toBe("**Brand**");
  });
});

describe("a Rating (DECISIONS 61)", () => {
  it("reads as 4.6 ★ (1,204), the word before the count, per bound item, beside what its row shows", () => {
    const card = composed(
      "Three nights in Munich",
      [
        { id: "root", component: "List", children: { componentId: "stay", path: "/stays" } },
        { id: "stay", component: "Row", children: ["name", "rating"] },
        { id: "name", component: "Text", text: { path: "name" } },
        {
          id: "rating",
          component: "Rating",
          value: { path: "rating" },
          count: { path: "reviews" },
          label: { path: "verdict" },
        },
      ],
      {
        stays: [
          { name: "The Lindenhof", rating: 4.6, reviews: 1204 },
          { name: "Hotel Isarblick", rating: 4.4, reviews: 538, verdict: "Very good" },
          { name: "Pension Rosa", rating: "4" },
        ],
      },
    );
    expect(projectCard(card).text).toBe(
      "**Three nights in Munich**\n\n• The Lindenhof · 4.6 ★ (1,204)\n• Hotel Isarblick · 4.4 ★ Very good (538)\n• Pension Rosa · 4.0 ★",
    );
  });

  it("says a scale other than five stars, holds a value to its scale, and draws nothing without a number", () => {
    const rating = (props: Record<string, unknown>, data: Record<string, unknown> = {}) =>
      projectCard(composed("Score", [{ id: "root", component: "Rating", ...props }], data)).text;
    expect(rating({ value: 8.6, scale: 10, count: 2310, label: "Fabulous" })).toBe(
      "**Score**\n\n8.6/10 ★ Fabulous (2,310)",
    );
    expect(rating({ value: { path: "/r" } }, { r: 9 })).toBe("**Score**\n\n5.0 ★");
    expect(rating({ value: { path: "/r" } }, { r: "Excellent" })).toBe("**Score**");
  });
});

describe("the answer's words on a settled message", () => {
  it("names the option or the button that gives the answer, wherever it was made", () => {
    const choice = frozenCard("choice-cards", {
      title: "Which room?",
      options: [
        { value: "harbour", title: "Harbour view" },
        { value: "garden", title: "Garden room" },
      ],
    });
    expect(cardAnswerLabel(choice, { action: "choose", values: { selection: ["garden"] } })).toBe("Garden room");
    const confirm = frozenCard("confirm", { title: "Go?", confirmLabel: "Go" });
    expect(cardAnswerLabel(confirm, { action: "confirm", values: {} })).toBe("Go");
    expect(cardAnswerLabel(confirm, { action: "cancel", values: {} })).toBe("Cancel");
    expect(settledCardText("**Go?**", CARD_MARKS.answered, "Go")).toBe("**Go?**\n\n✅ Go");
    expect(settledCardText("**Go?**", CARD_MARKS.closed)).toBe("**Go?**\n\n⌛");
  });
});

/** A recipe as an agent sends it once adapted, stored as ui_show stores it. */
function fromRecipe(name: string): CardProjectionInput {
  const recipe = getRecipe(name)!;
  const data = recipe.data ?? {};
  const stored = validateCardStructure({ components: recipe.components, data });
  if (!stored.ok) {
    throw new Error(JSON.stringify(stored.errors));
  }
  const finalActions = recipe.finalActions ?? [];
  return {
    uiId: UI_ID,
    title: recipe.title,
    ...(recipe.summary ? { summary: recipe.summary } : {}),
    spec: stored.card as CardSpec,
    data,
    finalActions,
    wait: finalActions.length > 0,
    revision: 1,
  };
}

describe("a card started from a recipe (DECISIONS 60)", () => {
  it("reads every tab's content, a fact list as label and value, and a pill over a heading on the heading's line", () => {
    const text = projectCard(fromRecipe("tabbed-detail")).text;
    expect(text.startsWith("**Gozo, with room to breathe**\n\nTHE GOZO EDIT · FAMILY OF THREE\n")).toBe(true);
    for (const stay of [
      "**Dar ta’ Betta · Għarb** · BEST FIT FOR THREE",
      "**The Duke Boutique Hotel · Victoria** · EASIEST WITHOUT A CAR",
      "**Sinjura · Xagħra**",
    ]) {
      expect(text).toContain(stay);
    }
    expect(text).toContain("\nBeds: 1 double + 1 twin, en-suite\nPool: Private\n");
    expect(text).toContain("[See rooms and property](https://gozoescape.com/properties/dar-ta-betta/)");
    // One blank line between the stays, none doubled, none at the end.
    expect(text).not.toMatch(/\n\n\n/);
    expect(text.endsWith("\n")).toBe(false);
  });

  it("names a tab whose content does not say its title", () => {
    const tabs = composed("Plan", [
      {
        id: "root",
        component: "Tabs",
        tabs: [
          { title: "Week one", child: "a" },
          { title: "Week two", child: "b" },
        ],
      },
      { id: "a", component: "Text", text: "Bakes" },
      { id: "b", component: "Text", text: "Week two: posts" },
    ]);
    expect(projectCard(tabs).text).toBe("**Plan**\n\n**Week one**\nBakes\n\nWeek two: posts");
  });

  it("reads a choice drawn from a row child as each row's words and its own site's link, numbered beside its buttons, its folded rules left to the web card", () => {
    const places = projectCard(fromRecipe("rows-that-open"));
    expect(places.kind).toBe("buttons");
    // Each row's detail (DECISIONS 67) reads on the line under it: a channel cannot unfold it, so it shows them all.
    expect(places.text).toBe(
      "**Dinner near Borough**\nTonight · 4 people · walking distance\n\n" +
        "1. **Ember & Rye** · Modern British · ££ · 4.7 ★ (812) · Open until 23:00 · 0.4 mi · [See the restaurant](https://www.emberandrye.co.uk/)\n" +
        "Mon to Sat 12:00 to 23:00, Sun 12:00 to 21:00 · [Menu](https://www.emberandrye.co.uk/menu) · [Map](https://www.google.com/maps/search/?api=1&query=Ember+%26+Rye+Borough+London) · Call +44 20 7946 0123\n" +
        "2. **Little Saffron** · Persian · ££ · 4.6 ★ (1,264) · Open until 22:30 · 0.7 mi · [See the restaurant](https://www.littlesaffron.co.uk/menus)\n" +
        "Every day 17:00 to 22:30 · [Menu](https://www.littlesaffron.co.uk/menus) · [Map](https://www.google.com/maps/search/?api=1&query=Little+Saffron+Borough+London) · Call +44 20 7946 0456\n" +
        "3. **Harbour Noodle Bar** · Japanese · £ · 4.4 ★ (538) · Closes soon · 1.1 mi · [See the restaurant](https://www.harbournoodlebar.com/borough)\n" +
        "Mon to Fri 11:30 to 21:30 · [Menu](https://www.harbournoodlebar.com/borough/menu) · [Map](https://www.google.com/maps/search/?api=1&query=Harbour+Noodle+Bar+Borough+London) · Call +44 20 7946 0789",
    );
    const flights = projectCard(fromRecipe("route-rows"));
    expect(flights.text).toContain(
      "1. LH · 07:15 → 10:05 · 1h 50m · Direct · LHR → MUC · Light · cabin bag only · no refunds · **£142** · return £263 · [View fare](https://www.lufthansa.com/gb/en/flights-from-london-to-munich)",
    );
    expect(flights.text).not.toContain("Not permitted");
    expect(flights.kind === "buttons" && flights.buttons.map((button) => button.label)).toEqual([
      "07:15 LHR → MUC · £142",
      "09:40 LGW → MUC · £98",
      "18:20 LHR → MUC · £176",
    ]);
  });

  it("reads a card drawn once per item from the data as the same card listed by id: an item with a fact list keeps its lines, any other is a bullet", () => {
    // The product-tiles recipe draws a Card per product from its data (DECISIONS 68); a fact list reads a fact to a line.
    const tile = (id: string, path: string) => [
      { id, component: "Card", child: `${id}-body` },
      { id: `${id}-body`, component: "Column", children: [`${id}-name`, `${id}-facts`] },
      { id: `${id}-name`, component: "Text", text: { path: `${path}name` }, variant: "h2" },
      { id: `${id}-facts`, component: "FactList", facts: { path: `${path}facts` } },
    ];
    const products = [
      {
        name: "Studio",
        facts: [
          { label: "Memory", value: "96GB" },
          { label: "Storage", value: "1TB" },
        ],
      },
      { name: "Legion", facts: [{ label: "Memory", value: "64GB" }] },
    ];
    const listed = composed(
      "Desktops",
      [
        { id: "root", component: "Grid", children: ["a", "b"] },
        ...tile("a", "/products/0/"),
        ...tile("b", "/products/1/"),
      ],
      { products },
    );
    const drawn = composed(
      "Desktops",
      [{ id: "root", component: "Grid", children: { componentId: "p", path: "/products" } }, ...tile("p", "")],
      { products },
    );
    expect(projectCard(drawn).text).toBe(
      "**Desktops**\n\n**Studio**\nMemory: 96GB\nStorage: 1TB\n**Legion**\nMemory: 64GB",
    );
    expect(projectCard(drawn).text).toBe(projectCard(listed).text);
    // Control: an item with no fact list is still one bullet.
    const rows = composed(
      "Sites",
      [
        { id: "root", component: "List", children: { componentId: "r", path: "/rows" } },
        { id: "r", component: "Text", text: { path: "name" } },
      ],
      { rows: products },
    );
    expect(projectCard(rows).text).toBe("**Sites**\n\n• Studio\n• Legion");
  });

  it("reads a detail under its option when the options draw their own fields, and leaves out a detail that says nothing", () => {
    const card = composed(
      "Rooms",
      [
        {
          id: "root",
          component: "ChoiceCards",
          options: [
            { value: "a", title: "Harbour" },
            { value: "b", title: "Garden" },
          ],
          columns: 1,
          detail: { componentId: "more", path: "/rows" },
        },
        { id: "more", component: "Text", text: { path: "note" } },
      ],
      { rows: [{ note: "Sea view, breakfast included" }, {}] },
    );
    expect(projectCard(card).text).toBe("**Rooms**\n\n• Harbour\nSea view, breakfast included\n• Garden");
  });

  it("keeps a one-tap question's buttons, one per option, each answering as the tap does (DECISIONS 67)", () => {
    const card = fromRecipe("one-tap");
    expect(card.spec.components.find((component) => component.id === "plans")).toMatchObject({ autoSubmit: true });
    const projection = projectCard(card);
    if (projection.kind !== "buttons") {
      throw new Error(`not buttons: ${projection.kind}`);
    }
    expect(projection.buttons.map((button) => button.label)).toEqual(["Starter", "Pro", "Business"]);
    expect(projection.text).toBe(
      "**Pick a hosting plan**\nMonthly, cancel any time.\n\n" +
        "1. Starter · 1 website, daily backups, email support. · £5 a month · For one site\n" +
        "2. Pro · Up to 10 websites, staging, priority support. · £15 a month · Most picked\n" +
        "3. Business · Unlimited websites, SSO, 99.9% uptime. · £40 a month · For teams",
    );
    expect(cardPressAt(card, 1)).toEqual({ action: "choose", values: { selection: ["pro"] }, label: "Pro" });
  });

  it("keeps the compare's buttons under its columns as one button per product, the table read row by row (DECISIONS 67)", () => {
    const card = fromRecipe("spec-table");
    expect(card.spec.components.find((component) => component.id === "pick")).toMatchObject({
      layout: "columns",
      columns: 4,
    });
    const projection = projectCard(card);
    if (projection.kind !== "buttons") {
      throw new Error(`not buttons: ${projection.kind}`);
    }
    expect(projection.buttons.map((button) => button.label)).toEqual([
      "Fenwick Air 13",
      "Corvo Book 14",
      "Larch Laptop 13",
    ]);
    // Its rows come from the data (lane cards-compare-rows): a line per spec, its label first, every one of the eight.
    expect(projection.text).toContain(
      "\nPrice: £1,099 · £1,449 · £1,299\nProcessor: 8 cores · 12 cores · 10 cores\nMemory: 16 GB · 32 GB · 16 GB\nStorage: 512 GB · 1 TB · 512 GB\n" +
        "Screen: 13.6″ LCD · 14″ OLED · 13.8″ LCD\nWeight: 1.24 kg · 1.09 kg · 1.34 kg\nBattery: 18 h · 15 h · 16 h\nPorts: 2 USB-C · 2 USB-C, 2 USB-A, HDMI · 2 USB-C, USB-A\n**Verdict:** the Corvo Book 14",
    );
    expect(cardPressAt(card, 2)).toEqual({
      action: "choose",
      values: { selection: ["larch"] },
      label: "Larch Laptop 13",
    });
  });

  it("reads the compare's rows as many as the data has: three specs three lines, none none (lane cards-compare-rows)", () => {
    const card = fromRecipe("spec-table");
    const rows = (card.data.rows as Array<{ label: string }>).filter((row) =>
      ["Price", "Weight", "Battery"].includes(row.label),
    );
    const lines = (data: Record<string, unknown>) =>
      projectCard({ ...card, data })
        .text.split("\n")
        .filter((line) => /^[A-Z][a-z]+: /.test(line));
    expect(lines({ ...card.data, rows })).toEqual([
      "Price: £1,099 · £1,449 · £1,299",
      "Weight: 1.24 kg · 1.09 kg · 1.34 kg",
      "Battery: 18 h · 15 h · 16 h",
    ]);
    expect(lines({ ...card.data, rows: [] })).toEqual([]);
  });

  it("reads a row child's choice as bullets when it gives no buttons, and an option's title when its row says nothing", () => {
    const card = composed(
      "Rooms",
      [
        {
          id: "root",
          component: "ChoiceCards",
          options: [
            { value: "a", title: "Harbour" },
            { value: "b", title: "Garden" },
          ],
          children: { componentId: "row", path: "/rows" },
        },
        { id: "row", component: "Text", text: { path: "line" } },
      ],
      { rows: [{ line: "Sea view · £90" }, {}] },
    );
    expect(projectCard(card).text).toBe("**Rooms**\n\n• Sea view · £90\n• Garden");
  });
});

describe("a table's row: a Row of Texts led by a caption, its label (lane cards-compare-rows)", () => {
  const cell = (id: string, text: unknown, extra: Record<string, unknown> = {}) => ({
    id,
    component: "Text",
    text,
    ...extra,
  });
  const ROW = [
    { id: "row", component: "Row", children: ["label", "a", "a-best", "b", "b-best"] },
    cell("label", { path: "label" }, { variant: "caption" }),
    cell("a", { path: "cells/0/value" }),
    cell("a-best", { path: "cells/0/best" }, { variant: "h5", tone: "success" }),
    cell("b", { path: "cells/1/value" }),
    cell("b-best", { path: "cells/1/best" }, { variant: "h5", tone: "success" }),
  ];
  const SPECS = [
    { label: "Battery", cells: [{ best: "30 h" }, { value: "28 h" }] },
    { label: "Weight", cells: [{ value: "250 g" }, { best: "240 g" }] },
  ];

  it("reads as its label and its cells, a best cell as any other, from the data with no bullet", () => {
    const card = composed(
      "Headphones",
      [{ id: "root", component: "List", children: { componentId: "row", path: "/rows" } }, ...ROW],
      { rows: SPECS },
    );
    expect(projectCard(card).text).toBe("**Headphones**\n\nBattery: 30 h · 28 h\nWeight: 250 g · 240 g");
  });

  it("reads the same when the rows are written as components", () => {
    const card = composed(
      "Headphones",
      [
        { id: "root", component: "List", children: ["battery"] },
        { id: "battery", component: "Row", children: ["battery-label", "battery-a", "battery-b"] },
        cell("battery-label", "Battery", { variant: "caption" }),
        cell("battery-a", "30 h"),
        cell("battery-b", "28 h"),
      ],
      {},
    );
    expect(projectCard(card).text).toBe("**Headphones**\n\nBattery: 30 h · 28 h");
  });

  it("skips a cell that draws nothing, and keeps a row with no label, or no cells, a plain line", () => {
    const card = composed(
      "Headphones",
      [{ id: "root", component: "List", children: { componentId: "row", path: "/rows" } }, ...ROW],
      {
        rows: [
          { label: "Battery", cells: [{ best: "30 h" }, {}] },
          { cells: [{ value: "250 g" }, { best: "240 g" }] },
          { label: "Colour", cells: [{}, {}] },
        ],
      },
    );
    expect(projectCard(card).text).toBe("**Headphones**\n\nBattery: 30 h\n250 g · 240 g\nColour");
  });

  it("is only a Row of Texts led by a caption: a row led by a heading, or holding a link, keeps its joined line", () => {
    const heading = composed(
      "Prices",
      [
        { id: "root", component: "Row", children: ["name", "price"] },
        cell("name", "Pro", { variant: "h4" }),
        cell("price", "£15"),
      ],
      {},
    );
    expect(projectCard(heading).text).toBe("**Prices**\n\n**Pro** · £15");
    const linked = composed(
      "Prices",
      [
        { id: "root", component: "Row", children: ["note", "link"] },
        cell("note", "Updated today", { variant: "caption" }),
        { id: "link", component: "Link", href: "https://www.example-shop.co.uk/pro", label: "See it" },
      ],
      {},
    );
    expect(projectCard(linked).text).toBe("**Prices**\n\nUpdated today · [See it](https://www.example-shop.co.uk/pro)");
  });
});

describe("a Stepper down the card (DECISIONS 67)", () => {
  const PHASES = [
    { label: "Read the old site" },
    { label: "Copy 1,240 product photos" },
    { label: "Rebuild the menu pages" },
    { label: "Check every link", state: "error" },
  ];
  const status = (props: Record<string, unknown>, data: Record<string, unknown> = {}) =>
    composed(
      "Site move",
      [{ id: "root", component: "Stepper", steps: { path: "/steps" }, current: { path: "/current" }, ...props }],
      { steps: PHASES, ...data },
    );

  it("reads as its checklist under its bar: the share in cells and whole percent, then a mark and a step a line", () => {
    expect(
      projectCard(status({ direction: "vertical", progress: { path: "/progress" } }, { current: 2, progress: 0.62 }))
        .text,
    ).toBe(
      "**Site move**\n\n▰▰▰▰▰▰▱▱▱▱ 62%\n✓ Read the old site\n✓ Copy 1,240 product photos\n▸ Rebuild the menu pages\n⚠ Check every link",
    );
  });

  it("reads a step to come as an open mark, holds the bar to 0 to 1, and draws no bar without a number", () => {
    expect(
      projectCard(status({ direction: "vertical", progress: { path: "/progress" } }, { current: 0, progress: 7 })).text,
    ).toBe(
      "**Site move**\n\n▰▰▰▰▰▰▰▰▰▰ 100%\n▸ Read the old site\n○ Copy 1,240 product photos\n○ Rebuild the menu pages\n⚠ Check every link",
    );
    expect(
      projectCard(status({ direction: "vertical", progress: { path: "/progress" } }, { progress: "half" })).text,
    ).toBe(
      "**Site move**\n\n○ Read the old site\n○ Copy 1,240 product photos\n○ Rebuild the menu pages\n⚠ Check every link",
    );
  });

  it("stays silent across the card, where it is a card's chrome", () => {
    expect(projectCard(status({ progress: 0.5 }, { current: 1 })).text).toBe("**Site move**");
  });

  it("reads the progress recipe as its head, its checklist ticked off and its figures", () => {
    // The recipe's sample is a snapshot part way through (lane cards-recipe-fixes): its time beside the pill.
    const text = projectCard(fromRecipe("progress")).text;
    expect(text).toContain("\nCopying the shop's product photos · Copying photos · As of 14:32\n");
    expect(text).toContain(
      "\n▰▰▰▰▱▱▱▱▱▱ 35%\n✓ Read the old site\n▸ Copy 1,240 product photos\n○ Rebuild the menu pages\n○ Check every link\n",
    );
  });
});

describe("a badge per tab (DECISIONS 67)", () => {
  it("reads a tab's pill after its title, even when the tab's content says the title again; literal, bare or bound", () => {
    const card = composed(
      "Autopilot",
      [
        {
          id: "root",
          component: "Tabs",
          tabs: [
            { title: "This week", child: "a", badge: { label: "Scheduled", tone: "success" } },
            { title: "Next week", child: "b", badge: { path: "/weeks/1/badge" } },
            { title: "Week after", child: "c", badge: "Planning" },
            { title: "Later", child: "d" },
          ],
        },
        { id: "a", component: "Text", text: "Bakes" },
        { id: "b", component: "Text", text: "Next week: autumn" },
        { id: "c", component: "Text", text: "Not planned yet" },
        { id: "d", component: "Text", text: "Nothing yet" },
      ],
      { weeks: [{}, { badge: { label: "Ready for you", tone: "info" } }] },
    );
    expect(projectCard(card).text).toBe(
      "**Autopilot**\n\n**This week** · Scheduled\nBakes\n\n**Next week** · Ready for you\nNext week: autumn\n\n**Week after** · Planning\nNot planned yet\n\n**Later**\nNothing yet",
    );
  });

  it("reads a bound pill with nothing in the data as no pill, and the tab as before", () => {
    const card = composed("Plan", [
      { id: "root", component: "Tabs", tabs: [{ title: "Week one", child: "a", badge: { path: "/missing" } }] },
      { id: "a", component: "Text", text: "Week one: bakes" },
    ]);
    expect(projectCard(card).text).toBe("**Plan**\n\nWeek one: bakes");
  });

  it("reads the time-slots recipe's weeks with their pills", () => {
    const text = projectCard(fromRecipe("time-slots")).text;
    for (const line of [
      "**This week · Oct 13 to 19** · 2 left",
      "**Next week · Oct 20 to 26** · Open",
      "**Half term · Oct 27 to 31** · Crash course",
    ]) {
      expect(text).toContain(`\n${line}\n`);
    }
  });
});

describe("a title per form step (DECISIONS 67)", () => {
  const form = (steps?: unknown) =>
    composed(
      "Connect Stripe",
      [
        {
          id: "root",
          component: "FormFlow",
          action: { event: { name: "submit" } },
          children: ["account-step", "keys-step"],
          ...(steps ? { steps } : {}),
        },
        { id: "account-step", component: "Column", children: ["account"] },
        { id: "account", component: "TextField", label: "Account name", value: { path: "/answers/account" } },
        { id: "keys-step", component: "Column", children: ["api-key"] },
        { id: "api-key", component: "VaultField", label: "Secret API key", value: { path: "/__vault/api_key" } },
      ],
      { answers: { account: "Crumb & Kettle" } },
    );

  it("reads step by step, each step's title leading its block, a step whose fields show nothing still named", () => {
    const projection = projectCard(form([{ title: "Account" }, { title: "Keys" }]));
    expect(projection.kind).toBe("link");
    expect(
      projection.text.startsWith("**Connect Stripe**\n\n**Account**\nAccount name:\nCrumb & Kettle\n\n**Keys**"),
    ).toBe(true);
  });

  it("reads a form with no titles as before", () => {
    expect(projectCard(form()).text.startsWith("**Connect Stripe**\n\nAccount name:\nCrumb & Kettle")).toBe(true);
  });

  it("reads the fields recipe with its steps named", () => {
    expect(projectCard(fromRecipe("fields")).text).toContain(
      "**Account**\nAccount name:\nCrumb & Kettle\nStart with Test; you can switch later.\n\n**Keys**",
    );
  });
});

describe("a card about one thing with a page (DECISIONS 74, lane cards-clickable)", () => {
  /** The same recipe with its cards' pages taken off: what a channel showed before ruling 74. */
  function withoutPages(card: CardProjectionInput): CardProjectionInput {
    const components = card.spec.components.map((component) => {
      if (component.component !== "Card" || !("href" in component)) {
        return component;
      }
      const { href: _href, ...rest } = component as Record<string, unknown>;
      return rest as typeof component;
    });
    return { ...card, spec: { ...card.spec, components } };
  }

  it.each(["product-tiles", "tabbed-detail"])(
    "projects %s exactly as before: each item's own link already says where its page is",
    (name) => {
      const card = fromRecipe(name);
      expect(card.spec.components.some((component) => component.component === "Card" && "href" in component)).toBe(
        true,
      );
      const projected = projectCard(card);
      expect(projected).toEqual(projectCard(withoutPages(card)));
      const items = (getRecipe(name)?.data?.[name === "tabbed-detail" ? "stays" : "products"] ?? []) as Array<{
        href: string;
      }>;
      for (const item of items) {
        expect(projected.text).toContain(`](${item.href})`);
      }
    },
  );

  it("projects a card stored from the retired fanned-cards recipe from its own spec, each item's link saying where its page is (DECISIONS 84)", () => {
    // The recipe is gone; the stored card is its components and data, and the projection never reads a recipe.
    const card = RETIRED_FAN.record as unknown as CardProjectionInput;
    expect(card.spec.components.some((component) => component.component === "CardStack")).toBe(true);
    expect(card.spec.components.some((component) => component.component === "Card" && "href" in component)).toBe(true);
    const projected = projectCard(card);
    expect(projected).toEqual(projectCard(withoutPages(card)));
    expect(projected.text.startsWith(`**${RETIRED_FAN.record.title}**`)).toBe(true);
    for (const item of RETIRED_FAN.call.data.items) {
      expect(projected.text).toContain(`](${item.href})`);
    }
  });
});

describe("a Table (DECISIONS 86)", () => {
  const LEAGUE_COLUMNS = [
    { label: "Pos", key: "pos" },
    { label: "Team", key: "team" },
    { label: "P", key: "played" },
    { label: "GD", key: "gd", align: "end" },
    { label: "Pts", key: "pts" },
  ];
  const LEAGUE = [
    { pos: 1, team: { value: "Arsenal", mark: "ARS" }, played: 30, gd: "+45", pts: 72 },
    { pos: 2, team: "Liverpool", played: 30, gd: "+38", pts: 70 },
    { pos: 3, team: { value: "Aston Villa", tone: "success" }, played: 30, gd: "+19", pts: 61 },
  ];

  it("reads a table that fits a phone's 40 characters as aligned columns in a code block, figures to the end", () => {
    const card = composed(
      "Premier League",
      [
        {
          id: "root",
          component: "Table",
          columns: LEAGUE_COLUMNS,
          rows: { path: "/standings" },
          caption: "After 30 games",
        },
      ],
      {
        standings: LEAGUE,
      },
    );
    expect(projectCard(card).text).toBe(
      [
        "**Premier League**",
        "",
        "```",
        "Pos  Team          P   GD  Pts",
        "──────────────────────────────",
        "  1  ARS Arsenal  30  +45   72",
        "  2  Liverpool    30  +38   70",
        "  3  Aston Villa  30  +19   61",
        "```",
        "After 30 games",
      ].join("\n"),
    );
    // Every line of the block fits the width it was drawn for.
    for (const line of projectCard(card).text.split("```")[1].trim().split("\n")) {
      expect(Array.from(line).length).toBeLessThanOrEqual(40);
    }
  });

  it("reads a table too wide for 40 characters a row at a time: the row's name in bold, each other cell after its heading", () => {
    const columns = [
      { label: "Date", key: "date" },
      { label: "Description", key: "desc", width: "fill" },
      { label: "Amount", key: "amount", align: "end" },
      { label: "Balance", key: "balance", align: "end" },
    ];
    const rows = [
      { date: "3 Oct", desc: "Tesco Stores Sliema", amount: "−£42.10", balance: "£1,204.55" },
      { date: "2 Oct", desc: { value: "Salary", tone: "success" }, amount: "+£2,850.00", balance: "£1,246.65" },
      { date: "1 Oct", desc: "Rent", amount: null, balance: "£1,000.00" },
    ];
    const card = composed("October so far", [{ id: "root", component: "Table", columns, rows }]);
    expect(projectCard(card).text).toBe(
      [
        "**October so far**",
        "",
        "**3 Oct**",
        "Description: Tesco Stores Sliema · Amount: −£42.10 · Balance: £1,204.55",
        "**2 Oct**",
        "Description: Salary · Amount: +£2,850.00 · Balance: £1,246.65",
        "**1 Oct**",
        "Description: Rent · Balance: £1,000.00",
      ].join("\n"),
    );
  });

  it("keeps a row to one line when every row fits, and leaves the block for characters a monospace font cannot line up", () => {
    const card = composed("Weather", [
      {
        id: "root",
        component: "Table",
        columns: [
          { label: "City", key: "city" },
          { label: "Temp", key: "t" },
        ],
        rows: [
          { city: "東京", t: 18 },
          { city: "Osaka", t: 20 },
        ],
      },
    ]);
    expect(projectCard(card).text).toBe("**Weather**\n\n**東京** · Temp: 18\n**Osaka** · Temp: 20");
  });

  it("names a row by its figures before the first text column, as the card heads a stacked row", () => {
    const columns = [...LEAGUE_COLUMNS, { label: "Next", key: "next" }, { label: "Form", key: "form" }];
    const rows = LEAGUE.map((row, i) => ({
      ...row,
      next: ["Chelsea (h)", "Everton (a)", "Fulham (h)"][i],
      form: "WWDLW",
    }));
    const lines = projectCard(composed("League", [{ id: "root", component: "Table", columns, rows }])).text.split("\n");
    expect(lines.slice(2, 4)).toEqual([
      "**1 ARS Arsenal**",
      "P: 30 · GD: +45 · Pts: 72 · Next: Chelsea (h) · Form: WWDLW",
    ]);
  });

  it("reads twenty rows and says the rest are on the card, as a list does", () => {
    const rows = Array.from({ length: 25 }, (_, i) => ({ n: i + 1 }));
    const text = projectCard(
      composed("Count", [{ id: "root", component: "Table", columns: [{ label: "N", key: "n" }], rows }]),
    ).text;
    const lines = text.split("\n");
    expect(lines.slice(2, 5)).toEqual(["```", " N", "──"]);
    expect(lines.filter((line) => /^\s*\d+$/.test(line))).toHaveLength(20);
    expect(lines.slice(-2)).toEqual(["```", "…"]);
  });

  it("keeps a table's lines whole inside a row, a template's items and a tab, and reads nothing for no rows", () => {
    const division = composed(
      "Two divisions",
      [
        { id: "root", component: "List", children: { componentId: "division", path: "/divisions" } },
        { id: "division", component: "Row", children: ["name", "standings"] },
        { id: "name", component: "Text", text: { path: "name" }, variant: "h3" },
        {
          id: "standings",
          component: "Table",
          columns: [
            { label: "Team", key: "team" },
            { label: "Pts", key: "pts" },
          ],
          rows: { path: "rows" },
        },
      ],
      {
        divisions: [
          { name: "North", rows: [{ team: "Ayr", pts: 30 }] },
          { name: "South", rows: [] },
        ],
      },
    );
    expect(projectCard(division).text).toBe(
      ["**Two divisions**", "", "**North**", "```", "Team  Pts", "─────────", "Ayr    30", "```", "**South**"].join(
        "\n",
      ),
    );
    const empty = composed(
      "Nothing yet",
      [{ id: "root", component: "Table", columns: LEAGUE_COLUMNS, rows: { path: "/rows" } }],
      { rows: [] },
    );
    expect(projectCard(empty).text).toBe("**Nothing yet**");
  });
});

describe("the quiz skill's cards on a channel (DECISIONS 88)", () => {
  const NOTE = "The Grand Harbour, with Valletta on one side and the Three Cities on the other.";
  const question = (data: Record<string, unknown> = {}): CardProjectionInput => {
    const card = fromRecipe("pick-and-reveal");
    return { ...card, data: { ...card.data, ...data } };
  };

  it("asks a question as native buttons, the answer nowhere in the message before the pick", () => {
    const projection = projectCard(question());
    expect(projection).toMatchObject({
      kind: "buttons",
      text: "**Question 1 of 5**\nMaltese landmarks\n\n**Which city's harbour is this?**",
    });
    if (projection.kind !== "buttons") {
      return;
    }
    expect(projection.buttons.map((button) => button.label)).toEqual(["Dubrovnik", "Kotor", "Valletta", "Rhodes"]);
    expect(projection.text).not.toMatch(/Valletta|Grand Harbour|✓|✗/);
    for (const button of projection.buttons) {
      expect(button.value).toMatch(/^crd:ui_[a-z2-7]{20}:1:\d$/);
    }
    // Each button answers with the pick as a channel sends it, a list of one.
    expect(projection.presses[1]).toEqual({ action: "answer", values: { pick: ["kotor"] }, label: "Kotor" });
    expect(revealLine(question())).toBe(`✓ Valletta\n${NOTE}`);
  });

  it("reads the reveal against the pick: right, wrong, nothing picked, several right, as the web card marks it", () => {
    expect(revealLine(question({ pick: ["valletta"] }))).toBe(`✓ Valletta\n${NOTE}`);
    expect(revealLine(question({ pick: "kotor" }))).toBe(`✗ Kotor · ✓ Valletta\n${NOTE}`);
    expect(revealLine(question({ pick: [], reveal: { answer: "valletta" } }))).toBe("✓ Valletta");
    const multi = question({
      reveal: { answer: ["kotor", "valletta"], note: "Both walled ports." },
      pick: ["valletta", "rhodes"],
    });
    expect(revealLine(multi)).toBe("✗ Valletta, Rhodes · ✓ Kotor, Valletta\nBoth walled ports.");
    expect(revealLine({ ...multi, data: { ...multi.data, pick: ["valletta", "kotor"] } })).toBe(
      "✓ Kotor, Valletta\nBoth walled ports.",
    );
    // A title is one bounded line, and a pick that is no option reads as itself.
    const long = question({
      options: [
        { value: "a", title: `Line one\n${"x".repeat(90)}` },
        { value: "valletta", title: "Valletta" },
      ],
      pick: "zz",
    });
    expect(revealLine(long)?.split("\n")[0]).toMatch(/^✗ zz · ✓ Valletta$/);
    expect(
      revealLine(question({ options: [{ value: "valletta", title: `Long\n${"x".repeat(90)}` }] }))?.split("\n")[0]
        ?.length,
    ).toBeLessThanOrEqual(CARD_BUTTON_LABEL_MAX_CHARS + 2);
  });

  it("has no line for a card without a reveal, a reveal that does not read, or a choice that answers nothing", () => {
    expect(revealLine(fromRecipe("one-tap"))).toBeUndefined();
    expect(revealLine(question({ reveal: { answer: "" } }))).toBeUndefined();
    const card = question({ pick: "kotor" });
    const silent = {
      ...card,
      spec: {
        ...card.spec,
        components: card.spec.components.map((component) =>
          component.component === "ChoiceCards" ? { ...component, action: undefined } : component,
        ),
      },
    };
    expect(revealLine(silent)).toBeUndefined();
  });

  it("sends flashcards as a link with their fronts, no back's word anywhere: the marks are the web card's", () => {
    const projection = projectCard(fromRecipe("flip-cards"));
    expect(projection).toMatchObject({ kind: "link", reason: "form" });
    for (const front of ["la manzana", "el pan", "la naranja"]) {
      expect(projection.text).toContain(front);
    }
    for (const back of ["the apple", "the bread", "Me como una manzana.", "the orange"]) {
      expect(projection.text, back).not.toContain(back);
    }
  });

  it("sends the score as its figures, each miss's facts, and its two buttons", () => {
    const projection = projectCard(fromRecipe("score-review"));
    expect(projection).toMatchObject({ kind: "buttons" });
    if (projection.kind !== "buttons") {
      return;
    }
    expect(projection.buttons.map((button) => button.label)).toEqual(["Retry the one I missed", "Five more"]);
    for (const line of [
      "Answer: Valletta",
      "You said: Kotor",
      "The Grand Harbour, between Valletta and the Three Cities.",
      "4 of 5",
    ]) {
      expect(projection.text).toContain(line);
    }
  });
});

describe("a Chart (DECISIONS 92)", () => {
  const SPENDING = [
    { label: "Rent", value: 1100 },
    { label: "Groceries", value: 412.5 },
    { label: "Eating out", value: 186 },
    { label: "Transport", value: 94 },
  ];

  it("reads bars as a short list, a value each with its unit, the highest in bold, then the caption", () => {
    const card = composed(
      "September's spending",
      [
        {
          id: "root",
          component: "Chart",
          kind: "bar",
          points: { path: "/spending" },
          unit: "£",
          highlight: "Groceries",
          caption: "From the current account",
        },
      ],
      { spending: SPENDING },
    );
    expect(projectCard(card)).toMatchObject({ kind: "display" });
    expect(projectCard(card).text).toBe(
      [
        "**September's spending**",
        "",
        "**Rent: £1,100**",
        "Groceries: £412.50",
        "Eating out: £186",
        "Transport: £94",
        "From the current account",
      ].join("\n"),
    );
  });

  it("writes a percentage straight after its figures and any other unit after a space; a tie marks the first", () => {
    const poll = composed("Where for lunch", [
      {
        id: "root",
        component: "Chart",
        kind: "bar",
        unit: "votes",
        points: [
          { label: "Thai", value: 4 },
          { label: "Pizza", value: 6 },
          { label: "Sushi", value: 6 },
        ],
      },
    ]);
    expect(projectCard(poll).text.split("\n").slice(2)).toEqual([
      "Thai: 4 votes",
      "**Pizza: 6 votes**",
      "Sushi: 6 votes",
    ]);
    const scores = composed("Scores", [
      {
        id: "root",
        component: "Chart",
        kind: "line",
        unit: "%",
        points: [
          { label: "S1", value: 55 },
          { label: "S2", value: 71.25 },
        ],
      },
    ]);
    expect(projectCard(scores).text.split("\n").slice(2)).toEqual(["S1: 55%", "**S2: 71.25%**"]);
  });

  it("names both lines of a two-line chart on each point, the second's value where it has one, the first's highest in bold", () => {
    const months = ["Jan", "Feb", "Mar", "Apr"];
    const card = composed(
      "Spending this year",
      [
        {
          id: "root",
          component: "Chart",
          kind: "line",
          unit: "£",
          points: { path: "/thisYear" },
          compare: { path: "/lastYear" },
          series: ["This year", "Last year"],
          caption: "By month",
        },
      ],
      {
        thisYear: months.map((label, i) => ({ label, value: [1180, 1240.5, 1105, 990][i] })),
        // No figure for February last year: a gap, and nothing said for it.
        lastYear: [
          { label: "Jan", value: 1010 },
          { label: "Mar", value: 1160 },
          { label: "Apr", value: 1045 },
        ],
      },
    );
    expect(projectCard(card).text).toBe(
      [
        "**Spending this year**",
        "",
        "Jan: This year £1,180, Last year £1,010",
        "**Feb: This year £1,240.50**",
        "Mar: This year £1,105, Last year £1,160",
        "Apr: This year £990, Last year £1,045",
        "By month",
      ].join("\n"),
    );
  });

  it("carries the second line's values through a long line's twenty points", () => {
    const sessions = Array.from({ length: 40 }, (_, i) => ({ label: `S${i + 1}`, value: 50 + (i % 10) }));
    const card = composed("Scores", [
      {
        id: "root",
        component: "Chart",
        kind: "line",
        unit: "%",
        points: sessions,
        compare: sessions.map((point) => ({ ...point, value: point.value - 5 })),
        series: ["Ana", "Ben"],
      },
    ]);
    const lines = projectCard(card).text.split("\n").slice(2);
    // Nineteen spread along it plus the highest, which here is one of them.
    expect(lines).toHaveLength(19);
    expect(lines[0]).toBe("S1: Ana 50%, Ben 45%");
    expect(lines).toContain("**S10: Ana 59%, Ben 54%**");
    expect(lines.at(-1)).toBe("S40: Ana 59%, Ben 54%");
    expect(lines.every((line) => /^\**S\d+: Ana \d+%, Ben \d+%\**$/.test(line))).toBe(true);
  });

  it("reads a long line as twenty points spread along it, the first, the last and the highest among them", () => {
    const days = Array.from({ length: 60 }, (_, i) => ({ label: `Day ${i + 1}`, value: i === 37 ? 999 : i }));
    const lines = projectCard(composed("Visits", [{ id: "root", component: "Chart", kind: "line", points: days }]))
      .text.split("\n")
      .slice(2);
    expect(lines).toHaveLength(20);
    expect(lines[0]).toBe("Day 1: 0");
    expect(lines.at(-1)).toBe("Day 60: 59");
    expect(lines).toContain("**Day 38: 999**");
    const order = lines.map((line) => Number(/Day (\d+)/.exec(line)?.[1]));
    expect(order).toEqual([...order].toSorted((a, b) => a - b));
  });

  it("keeps a chart's lines whole inside a row and a template's items, and reads nothing for no points", () => {
    const subjects = composed(
      "By subject",
      [
        { id: "root", component: "List", children: { componentId: "subject", path: "/subjects" } },
        { id: "subject", component: "Row", children: ["name", "scores"] },
        { id: "name", component: "Text", text: { path: "name" }, variant: "h3" },
        { id: "scores", component: "Chart", kind: "bar", points: { path: "scores" } },
      ],
      {
        subjects: [
          {
            name: "Maths",
            scores: [
              { label: "Algebra", value: 8 },
              { label: "Geometry", value: 6 },
            ],
          },
          { name: "History", scores: [] },
        ],
      },
    );
    expect(projectCard(subjects).text).toBe(
      ["**By subject**", "", "**Maths**", "**Algebra: 8**", "Geometry: 6", "**History**"].join("\n"),
    );
  });
});

describe("a compose window (hideTitle, labelStyle, collapsed)", () => {
  const email = (compose: boolean) => {
    const style = (more: Record<string, unknown>) => (compose ? more : {});
    const card = composed(
      "Email to Frank",
      [
        {
          id: "root",
          component: "Column",
          children: ["to", "cc", "bcc", "subject", "body", "send"],
          ...style({ hideTitle: true }),
        },
        { id: "to", component: "TextField", label: "To", value: { path: "/to" }, ...style({ labelStyle: "inline" }) },
        {
          id: "cc",
          component: "TextField",
          label: "Cc",
          value: { path: "/cc" },
          ...style({ labelStyle: "inline", collapsed: true }),
        },
        {
          id: "bcc",
          component: "TextField",
          label: "Bcc",
          value: { path: "/bcc" },
          ...style({ labelStyle: "inline", collapsed: true }),
        },
        {
          id: "subject",
          component: "TextField",
          label: "Subject",
          value: { path: "/subject" },
          ...style({ labelStyle: "inline" }),
        },
        {
          id: "body",
          component: "TextField",
          label: "Message",
          variant: "longText",
          value: { path: "/body" },
          ...style({ labelStyle: "hidden" }),
        },
        { id: "send", component: "Button", label: "Send", action: { event: { name: "send" } } },
      ],
      { to: "frank@example.com", cc: "", bcc: "audit@example.com", subject: "Quarterly numbers", body: "Hi Frank" },
    );
    return { ...card, finalActions: ["send"], wait: true };
  };

  it("projects exactly as the same card drawn plainly: its title, and each field with text under its label", () => {
    const projected = projectCard(email(true));
    expect(projected).toEqual(projectCard(email(false)));
    expect(
      projected.text.startsWith(
        "**Email to Frank**\n\nTo:\nfrank@example.com\nBcc:\naudit@example.com\nSubject:\nQuarterly numbers\nMessage:\nHi Frank",
      ),
    ).toBe(true);
  });
});

describe("the five new visualisations end-to-end (T-1204 / D-1204)", () => {
  it("projects OrgChart via org-chart recipe with tree connectors and caption", () => {
    const projected = projectCard(fromRecipe("org-chart"));
    expect(projected.kind).toBe("display");
    expect(projected.text).toContain("**Elena Vance** (24) — VP Engineering");
    expect(projected.text).toContain("├─ Platform — Marcus Cole");
    expect(projected.text).toContain("│  ├─ Runtime — 4 engineers · Gateway & tools");
    expect(projected.text).toContain("Direct reporting lines effective January 2027.");
  });

  it("projects Flow via flow-diagram recipe with status marks, branch arrows and return edge", () => {
    const projected = projectCard(fromRecipe("flow-diagram"));
    expect(projected.kind).toBe("display");
    expect(projected.text).toContain("✓ **Submit claim** · Receipt & category");
    expect(projected.text).toContain("▸ **Manager review** · Budget owner");
    expect(projected.text).toContain("↩ Resubmit: Submit claim");
    expect(projected.text).toContain("Standard operating expenses; travel claims use a separate cap.");
  });

  it("projects groupedBar and stackedBar charts with bound series and highlight", () => {
    const grouped = projectCard(fromRecipe("grouped-bars"));
    expect(grouped.kind).toBe("display");
    expect(grouped.text).toContain("Q1: Direct £42, Partner £28, Self-serve £19");
    expect(grouped.text).toContain("**Q3: Direct £61, Partner £36, Self-serve £33**");
    expect(grouped.text).toContain("Finance close, FY2026 (figures in thousands)");

    const stacked = projectCard(fromRecipe("stacked-bars"));
    expect(stacked.kind).toBe("display");
    expect(stacked.text).toContain("**Q3: Web");
    expect(stacked.text).toContain("890 tickets)");
    expect(stacked.text).toContain("Support queue export, 2026 (normalised to 100% per quarter)");
  });

  it("projects Timeline via timeline-bars recipe with today line, milestones and grouped rows", () => {
    const projected = projectCard(fromRecipe("timeline-bars"));
    expect(projected.kind).toBe("display");
    expect(projected.text).toContain("Today: 11 May");
    expect(projected.text).toContain("◆ Design lock (10 May)");
    expect(projected.text).toContain("**Discovery & design**");
    expect(projected.text).toContain("**Wireframes & user interviews** · 4 May–9 May · 100% · Design team");
    expect(projected.text).toContain("◆ **Production launch** · 22 May · Release crew");
  });

  it("projects sparkline Chart and Meter inside metric-tiles recipe", () => {
    const projected = projectCard(fromRecipe("metric-tiles"));
    expect(projected.kind).toBe("display");
    expect(projected.text).toContain("Monthly quota");
    expect(projected.text).toContain("▰▰▰▰▰▰▰▰▱▱ 84% · £8,420 / £10,000 (Plan £8k)");
    expect(projected.text).toContain("£9,800 → £12,480");
    expect(projected.text).toContain("▰▰▰▰▰▰▰▰▰▰ 118% · 11.8 / 10 GB (118%)");
    expect(projected.text).toContain("0.9% → 1.8% (0.8%–1.9%)");
  });
});
