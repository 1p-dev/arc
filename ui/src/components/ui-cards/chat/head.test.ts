/**
 * The head the chat draws over a card composed from components (chat/head.ts, `cardHead`): the record's title and
 * summary, unless the card heads itself (private-repo/1p/plans/ui-cards/, recipes batches 1 and 2).
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { CardRecord } from "../host/cardRecord";
import { cardHead } from "./head";

type Spec = CardRecord["spec"]["components"];
const card = (components: Spec, title = "Gozo, with room to breathe", summary = "Five stays for a family of three"): Pick<CardRecord, "title" | "summary" | "spec" | "data"> => ({
  title,
  summary,
  spec: { components },
  data: {},
});

describe("cardHead", () => {
  it("draws the record's title and summary over a card that does not head itself", () => {
    expect(cardHead(card([{ id: "root", component: "Card", child: "b" }, { id: "b", component: "Column", children: [] }]))).toEqual({ title: "Gozo, with room to breathe", summary: "Five stays for a family of three" });
  });

  it("draws the same head whatever recipe the wire names: the card heads by its components alone (DECISIONS 76)", () => {
    const components: Spec = [{ id: "root", component: "Card", child: "b" }, { id: "b", component: "Column", children: [] }];
    for (const recipe of [{ name: "progress" }, { name: "linked-rows", filled: true }]) {
      expect(cardHead({ ...card(components), recipe } as Parameters<typeof cardHead>[0])).toEqual(cardHead(card(components)));
    }
    expect(cardHead(card(components))).toEqual({ title: "Gozo, with room to breathe", summary: "Five stays for a family of three" });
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

  it("draws nothing over a card whose root opens with a head row: a column that starts with a heading or the title's words, beside a pill (batch 2, B)", () => {
    const status: Spec = [
      { id: "root", component: "Column", children: ["head", "progress"] },
      { id: "head", component: "Row", children: ["head-text", "state"], justify: "spaceBetween" },
      { id: "head-text", component: "Column", children: ["title", "description"] },
      { id: "title", component: "Text", variant: "h3", text: { path: "/title" } },
      { id: "description", component: "Text", text: { path: "/description" } },
      { id: "state", component: "Badge", label: "Done", tone: "success" },
      { id: "progress", component: "Stepper", steps: [] },
    ];
    expect(cardHead({ ...card(status, "Site move", "Finished at 14:32"), data: { title: "Site move", description: "Finished at 14:32" } })).toBeNull();
    // The title's words in plain text beside a pill head the card too
    const menu: Spec = [
      { id: "root", component: "Column", children: ["head", "sections"] },
      { id: "head", component: "Row", children: ["name", "updated"] },
      { id: "name", component: "Text", text: "Ember & Rye · Dinner" },
      { id: "updated", component: "Badge", label: "Updated today" },
      { id: "sections", component: "Column", children: [] },
    ];
    expect(cardHead(card(menu, "Ember & Rye · Dinner", "Prices include VAT"))).toBeNull();
    // A Row of other things (a picture beside words) is not a head row: the record's head is drawn
    const row: Spec = [
      { id: "root", component: "Column", children: ["r"] },
      { id: "r", component: "Row", children: ["p", "c"] },
      { id: "p", component: "Image", url: "https://example.org/a.jpg" },
      { id: "c", component: "Column", children: ["w"] },
      { id: "w", component: "Text", text: "Words" },
    ];
    expect(cardHead(card(row))).toEqual({ title: "Gozo, with room to breathe", summary: "Five stays for a family of three" });
  });

  it("draws nothing over a deck that names itself, whose line under the stack carries the summary; one with no name keeps its title (batch 2, J)", () => {
    const deck = (label?: string): Spec => [
      { id: "root", component: "Column", children: ["deck"] },
      { id: "deck", component: "CardStack", children: { componentId: "item", path: "/items" }, ...(label ? { label } : {}) },
      { id: "item", component: "Column", children: [] },
    ];
    expect(cardHead(card(deck("5 car sites in Germany"), "5 car sites in Germany", "5 results · Google search"))).toBeNull();
    expect(cardHead(card(deck(), "5 car sites in Germany", "5 results · Google search"))).toEqual({ title: "5 car sites in Germany", summary: null });
  });

  it("draws a quiz question's pace over it (DECISIONS 88): the question is the card's prompt, not its heading", () => {
    // The quiz skill puts the pace in the title and the summary; the filled card is headed by its components.
    const recipe = JSON.parse(fs.readFileSync(path.resolve(__dirname, "../../../../../runtime/assets/ui-cards/recipes/pick-and-reveal.json"), "utf8")) as {
      components: Spec;
      data: Record<string, unknown>;
    };
    const filled = { title: "Question 2 of 5", summary: "Maltese landmarks · 1 right so far", spec: { components: recipe.components }, data: recipe.data };
    expect(cardHead(filled)).toEqual({ title: "Question 2 of 5", summary: "Maltese landmarks · 1 right so far" });
  });

  it("draws no title over a root column with hideTitle, a compose window whose fields say what it is; its summary stays", () => {
    const compose = (hideTitle: unknown): Spec => [
      { id: "root", component: "Column", children: ["to"], ...(hideTitle === undefined ? {} : { hideTitle }) },
      { id: "to", component: "TextField", label: "To", value: { path: "/to" } },
    ];
    expect(cardHead(card(compose(true), "Email to Frank", "Check it, then send"))).toEqual({ title: null, summary: "Check it, then send" });
    expect(cardHead(card(compose(true), "Email to Frank", ""))).toBeNull();
    expect(cardHead(card(compose(false), "Email to Frank", "Check it, then send"))).toEqual({ title: "Email to Frank", summary: "Check it, then send" });
    expect(cardHead(card(compose(undefined), "Email to Frank", "Check it, then send"))).toEqual({ title: "Email to Frank", summary: "Check it, then send" });
    // Only the root's, and only true: a nested column's, or a string, leaves the title in.
    const nested: Spec = [
      { id: "root", component: "Card", child: "inner" },
      { id: "inner", component: "Column", children: [], hideTitle: true },
    ];
    expect(cardHead(card(nested, "Email to Frank", "Check it"))).toEqual({ title: "Email to Frank", summary: "Check it" });
    expect(cardHead(card(compose("true"), "Email to Frank", "Check it"))).toEqual({ title: "Email to Frank", summary: "Check it" });
  });
});
