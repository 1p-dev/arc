/**
 * The frame rule (DECISIONS 46 and 47) over the templates lane's own
 * expansions (runtime/src/ui-cards/templates/fixtures): a form, a confirm and
 * a selector are framed; a list, a deck and a display card are part of the
 * reply.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { CardRecord } from "../host/cardRecord";
import { cardFrame } from "./frame";

const FIXTURES = path.resolve(__dirname, "../../../../../runtime/src/ui-cards/templates/fixtures");
type Expanded = Pick<CardRecord, "spec" | "finalActions">;
const expanded = (file: string): Expanded => (JSON.parse(fs.readFileSync(path.join(FIXTURES, `${file}.json`), "utf8")) as { expected: Expanded }).expected;

describe("which cards the chat frames", () => {
  it.each([
    ["a form (user-prompt, a FormFlow root)", "user-prompt.maximal"],
    ["a confirm", "confirm.minimal"],
    ["a choice selector with its footer", "choice-cards.minimal"],
    ["a list that waits (items with choose)", "items.rows-choose-multiple"],
    ["a hotel selector", "hotels.maximal"],
    ["a plan to approve", "schedule.maximal"],
  ])("frames %s", (_what, file) => {
    expect(cardFrame(expanded(file))).toBe("frame");
  });

  it.each([
    ["a list of items", "items.minimal"],
    ["a list of restaurants", "restaurants.to-read"],
    ["a list of places", "places.maximal"],
    ["a list of stays to read", "hotels.to-read"],
    ["a list of people", "people.to-read"],
    ["results", "results.maximal"],
    ["findings", "results.findings"],
    ["flights to read", "flights.to-read"],
    ["a deck", "items.deck"],
    ["stats", "stats.maximal"],
    ["a gallery", "gallery.maximal"],
  ])("leaves %s in the reply with no frame", (_what, file) => {
    expect(cardFrame(expanded(file))).toBe("bare");
  });

  it("leaves a deck that picks unframed: the stack is the card's surface", () => {
    const deck = expanded("items.deck");
    expect(cardFrame({ ...deck, finalActions: ["choose"] })).toBe("bare");
  });

  it("frames an agent's own FormFlow even before it declares an action, and reads a malformed spec as a display card", () => {
    expect(cardFrame({ spec: { components: [{ id: "root", component: "FormFlow", children: [] }] } as never, finalActions: [] })).toBe("frame");
    expect(cardFrame({ spec: {} as never, finalActions: undefined as never })).toBe("bare");
  });
});
