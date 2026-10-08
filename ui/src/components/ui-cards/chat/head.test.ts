/**
 * The head the chat draws over a card composed from components (chat/head.ts, `cardHead`): the record's title and
 * summary, unless the card heads itself (planning/ui-cards/lanes/polish.md, recipes batches 1 and 2).
 */
import { describe, expect, it } from "vitest";
import type { CardRecord } from "../host/cardRecord";
import { cardHead } from "./head";

type Spec = CardRecord["spec"]["components"];
const card = (components: Spec, title = "Gozo, with room to breathe", summary = "Five stays for a family of three"): Pick<CardRecord, "title" | "summary" | "template" | "spec" | "data"> => ({
  title,
  summary,
  spec: { components },
  data: {},
});

describe("cardHead", () => {
  it("draws the record's title and summary over a card that does not head itself", () => {
    expect(cardHead(card([{ id: "root", component: "Card", child: "b" }, { id: "b", component: "Column", children: [] }]))).toEqual({ title: "Gozo, with room to breathe", summary: "Five stays for a family of three" });
  });

  it("draws nothing over a card whose root column opens with a heading", () => {
    expect(cardHead(card([{ id: "root", component: "Column", children: ["h"] }, { id: "h", component: "Text", variant: "h2", text: "Somewhere else" }]))).toBeNull();
  });

  it("draws nothing over a card whose root column opens with an overline over an h1 to h3, whatever its words (batch 1, item 7)", () => {
    for (const variant of ["h1", "h2", "h3"]) {
      const components: Spec = [
        { id: "root", component: "Column", children: ["eyebrow", "title", "intro"] },
        { id: "eyebrow", component: "Text", variant: "overline", text: "The Gozo edit · family of three" },
        { id: "title", component: "Text", variant, text: "Gozo for three" },
        { id: "intro", component: "Text", variant: "body", text: "Five different ways to stay." },
      ];
      expect(cardHead(card(components)), variant).toBeNull();
    }
    // An overline over plain words is not a heading: the record's head is drawn.
    const plain: Spec = [
      { id: "root", component: "Column", children: ["eyebrow", "words"] },
      { id: "eyebrow", component: "Text", variant: "overline", text: "Note" },
      { id: "words", component: "Text", variant: "body", text: "Something to read." },
    ];
    expect(cardHead(card(plain))).toEqual({ title: "Gozo, with room to breathe", summary: "Five stays for a family of three" });
  });
});
