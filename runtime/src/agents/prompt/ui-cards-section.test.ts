// What an agent that holds `ui_show` is told about cards (planning/ui-cards
// DECISIONS 60 and 75, lanes cards-teach-4, cards-steering and
// cards-recipe-shapes): three lines and the names of the a2ui recipes, each
// with its hint, grouped by the shape of the data, read from the bundled set,
// the same bytes on every turn. Real collaborators: the recipe set as it ships, and a
// scratch directory standing in for a broken one.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { listRecipes, RECIPE_SHAPE_GROUPS, recipeHints, recipeNames, resetRecipes, SANDBOX_RECIPES } from "../../ui-cards/recipes/index.js";
import { RETIRED_CARD_KEY } from "../../ui-cards/types.js";
import { UI_SHOW_TOOL_NAME, UI_UPDATE_TOOL_NAME } from "../tools/ui-show.js";
import {
  buildUiCardsSection,
  holdsUiShow,
  renderRecipeList,
  UI_CARDS_NANO,
  UI_CARDS_NANO_SANDBOXED,
  UI_SHOW_TOOL,
  UI_UPDATE_TOOL,
} from "./ui-cards-section.js";

const NANO = [
  "## Cards",
  "When your answer is a set of things with fields, to look at, compare or choose from, whoever supplied them, you included, show it as a card with `ui_show`, as the best websites would: pictures where the data or your web tools have them; the deciding facts side by side; a price on its own line; a link to the real page; a button for the next step. Say the verdict or the pick first, then the card; never restate a card in words. A later question that needs a set already on a card shows that card again or updates it to mark the answer, and you say only what the card lacks; one fact from it is just said. Words alone are for a yes or no, a fact with no set behind it, or links alone, which go in your reply as a list. Fill the closest recipe with data shaped like its sample (`finalActions: []` when there is nothing to pick; leave out what you lack, never a placeholder); adapt its components only to change the layout; load the `ui-cards` skill only when no recipe is close. `ui_update` changes a shown card.",
].join("\n");

/** A sandboxed agent's two lines: no ui_update, no ui-cards skill, the recipes that ask. */
const NANO_SANDBOXED = [
  "## Cards",
  "Show choices, confirmations and forms as a card with `ui_show`, not as text.",
  "Start from a recipe: `ui_show` with only `recipe` returns it; to show it as it is, call `ui_show` with `recipe` and `data` shaped like its sample, or adapt it and show your own.",
].join("\n");

/** The names and hints spelled out, grouped by shape: the expectation must not move with the set. */
const RECIPES_LINE =
  "Recipes: picture-tiles (two to six to pick, a picture each), tabbed-detail (a tab each, in depth: hotels, venues), rows-that-open (detail under a picked row), product-tiles (products to look over, a picture each), linked-rows (a row per page: web results, articles); route-rows (route, times, price); spec-table (two to four compared, a row per spec); figures (numbers by category); progress (phases, states, figures); checklist (an ordered method), method-card (a dish to cook), sections (rows under headings); time-slots (days of timed entries, to show or pick); pictures (photos), fanned-cards (picture-led, one at a time: photos, art, profiles), one-thing (picture, facts, link); pick-one (a few plain choices), one-tap (a single pick, no footer), yes-or-no (before you send, pay or delete), fields (several answers or a secret), plan-to-approve (a plan by week).";
const SANDBOX_LINE =
  "Recipes: pick-one (a few plain choices), one-tap (a single pick, no footer), yes-or-no (before you send, pay or delete), fields (several answers or a secret).";

/** The names in a list line, whatever group they sit in. */
const namesIn = (line: string) => [...line.matchAll(/([a-z][a-z-]*) \(([^)]*)\)/g)].map((match) => match[1]);

const NO_TOOLS = { forceLoaded: [], hinted: [], discoverable: [] };
const HOLDS = { forceLoaded: [{ name: "read" }], hinted: [{ name: "ui_show" }], discoverable: [] };
const build = (overrides: Partial<Parameters<typeof buildUiCardsSection>[0]> = {}) =>
  buildUiCardsSection({ agentId: "assistant", sessionKey: "agent:assistant:aa:cards", sandboxed: false, tools: HOLDS, ...overrides });

afterEach(() => {
  resetRecipes();
  vi.restoreAllMocks();
});

describe("the nano layer", () => {
  it("is these bytes: a heading and one paragraph", () => {
    expect(UI_CARDS_NANO).toBe(NANO);
    // The small prompt of the comparison rounds (ruling 82): the heading and one paragraph; the recipes line follows.
    expect(UI_CARDS_NANO.split("\n")).toHaveLength(2);
  });

  it("leaves the layout paragraphs to the ui-cards skill and names no component (ruling 82)", () => {
    // The layout block was never cited for a right choice in 27 rounds and the skill carries it word for word; the
    // components line was never cited at all (ruling 63, amended by the operator 2026-10-11).
    expect(UI_CARDS_NANO).not.toMatch(/Design the card around the decision|Let the content determine the layout|Components: /);
  });

  it("keys on the tools' own names", () => {
    expect(UI_SHOW_TOOL).toBe(UI_SHOW_TOOL_NAME);
    expect(UI_UPDATE_TOOL).toBe(UI_UPDATE_TOOL_NAME);
  });

  it("shows as a card whatever the reply would set out, whoever supplied it, and keeps the words for the verdict", () => {
    // Chat 6edd3bed on mai and lane cards-steering rounds 1 to 27: data the person pasted, a pick, one structured thing
    // and a teammate's report each got words until the line said, for every source, to show the set as the best
    // websites would. The small prompt (ruling 82) keeps every rule a model cited.
    const line = NANO.split("\n")[1];
    expect(line).toMatch(/^When your answer is a set of things with fields, to look at, compare or choose from, whoever supplied them, you included, show it as a card with `ui_show`, as the best websites would: /);
    expect(line).toContain("Say the verdict or the pick first, then the card; never restate a card in words.");
    // Rulings 77 and 78 (round 27): one fact from a set already on a card is said; links alone go in the reply as a list.
    expect(line).toContain("A later question that needs a set already on a card shows that card again or updates it to mark the answer, and you say only what the card lacks; one fact from it is just said.");
    expect(line).toContain("Words alone are for a yes or no, a fact with no set behind it, or links alone, which go in your reply as a list.");
    // Round 10: a price inside a sentence on a hand-built card. Round 12: research cards without their pages' pictures.
    expect(line).toContain("a price on its own line;");
    expect(line).toContain("pictures where the data or your web tools have them;");
  });

  it("uses a fetched recipe as it is first, adapts it to change the layout, with no skill, and keeps the skill for composing with no recipe", () => {
    // On mai at 478cef247 all three hotel asks fetched a recipe and then loaded the skill anyway; on gpt-6-sol the
    // agent fetched the flights recipe and rewrote its components, losing the layout (DECISIONS 68). Round 10: Sol
    // loaded the skill to compose beside a recipe that fitted.
    expect(NANO.split("\n")[1]).toContain("Fill the closest recipe with data shaped like its sample (`finalActions: []` when there is nothing to pick; leave out what you lack, never a placeholder); adapt its components only to change the layout; load the `ui-cards` skill only when no recipe is close. `ui_update` changes a shown card.");
    // The sandboxed agent fills its recipes the same way.
    expect(NANO_SANDBOXED.split("\n")[2]).toMatch(/call `ui_show` with `recipe` and `data` shaped like its sample/);
  });

  it("starts from a recipe and never says the retired word", () => {
    for (const text of [UI_CARDS_NANO, UI_CARDS_NANO_SANDBOXED]) {
      expect(text).not.toMatch(new RegExp(`${RETIRED_CARD_KEY}|user_prompt|quick list|dataShape|\\{`, "i"));
    }
    // A recipe when one is close, components otherwise, and nothing calls components the slow or second choice. The
    // small prompt keeps the skill for when no recipe is close, which is the rule, not a slight on components.
    expect(NANO).not.toMatch(/a lot to show|quick, simple ask|components only when no recipe/);
  });

  it("is two other lines for a sandboxed agent: no ui_update, no ui-cards skill, no components", () => {
    expect(UI_CARDS_NANO_SANDBOXED).toBe(NANO_SANDBOXED);
    expect(UI_CARDS_NANO_SANDBOXED.split("\n")).toHaveLength(3);
    expect(UI_CARDS_NANO_SANDBOXED).not.toMatch(/ui_update|ui-cards|components/);
  });
});

describe("the recipe list", () => {
  it("names each recipe with its hint, grouped by the shape of its data, and nothing when there are none", () => {
    expect(renderRecipeList(recipeHints())).toBe(RECIPES_LINE);
    expect(renderRecipeList([])).toBe("");
  });

  it("keeps the groups' order and each group's own order whatever order the recipes come in, and leaves out an empty group", () => {
    expect(renderRecipeList([{ name: "fields", hint: "answers" }, { name: "linked-rows", hint: "a page" }])).toBe("Recipes: linked-rows (a page); fields (answers).");
    expect(renderRecipeList([{ name: "one-thing", hint: "b" }, { name: "pictures", hint: "a" }])).toBe("Recipes: pictures (a), one-thing (b).");
    expect(renderRecipeList([{ name: "picture-tiles", hint: "to pick" }])).toBe("Recipes: picture-tiles (to pick).");
  });

  it("lists a recipe the groups do not name after them all, never among the recipes that ask, so a new recipe still reaches the line", () => {
    expect(renderRecipeList([{ name: "zebra", hint: "new" }, { name: "route-rows", hint: "fares" }])).toBe("Recipes: route-rows (fares); zebra (new).");
    expect(renderRecipeList([{ name: "zebra", hint: "new" }, { name: "fields", hint: "answers" }])).toBe("Recipes: fields (answers); zebra (new).");
  });

  it("is every recipe the set has, once: a recipe added to the set reaches the line", () => {
    expect(namesIn(RECIPES_LINE).toSorted()).toEqual(recipeNames());
    expect(RECIPE_SHAPE_GROUPS.flat().toSorted()).toEqual(recipeNames());
  });

  it("says each recipe's hint from its own file: the recipe is the one owner of the words", () => {
    for (const recipe of listRecipes()) {
      expect(RECIPES_LINE, recipe.name).toContain(`${recipe.name} (${recipe.hint})`);
    }
  });

  it("puts the things with a picture, facts and a page first and the recipes that ask last, in the groups RECIPE_SHAPE_GROUPS gives", () => {
    // Grouped by pick, read and ask, the names did not say what data a recipe draws: the agents fetched recipes and
    // composed beside them (lane cards-steering, rounds 14 to 21).
    const groups = RECIPES_LINE.slice("Recipes: ".length, -1).split("; ").map((group) => namesIn(`Recipes: ${group}.`));
    expect(groups).toEqual(RECIPE_SHAPE_GROUPS.map((group) => [...group]));
    expect(groups[0]).toEqual(["picture-tiles", "tabbed-detail", "rows-that-open", "product-tiles", "linked-rows"]);
    expect(groups.at(-1)).toEqual(["pick-one", "one-tap", "yes-or-no", "fields", "plan-to-approve"]);
  });

  it("names the shape of the card and the kinds it shows, never the kind alone: a timetable has a shape to reach for outside the asking group", () => {
    // Lane cards-steering: "nothing under to read sounds like a timetable", "schedule sits under to ask, so it read as
    // a form" (DECISIONS 75). A kind name pigeonholes; a shape name with its hint generalises.
    expect(RECIPES_LINE).toContain("time-slots (days of timed entries, to show or pick)");
    // A hint names the kinds a recipe draws well, never a case it does not suit: "chats" in linked-rows' made nine
    // chat links a card where a plain list was wanted, and "a release" in tabbed-detail's put a three-release
    // changelog behind tabs, hiding two (steering round 24).
    expect(RECIPES_LINE).toContain("linked-rows (a row per page: web results, articles)");
    expect(RECIPES_LINE).not.toMatch(/\bchats\b|a release/);
    // Sol put "compare the three best mid-range laptops" into product-tiles for its picture and price: the comparing is
    // spec-table's, and product-tiles' hint reads as things to look over.
    expect(RECIPES_LINE).toContain("spec-table (two to four compared, a row per spec)");
    expect(RECIPES_LINE).toContain("product-tiles (products to look over, a picture each)");
    expect(RECIPES_LINE).toContain("tabbed-detail (a tab each, in depth: hotels, venues)");
    const groups = RECIPES_LINE.slice("Recipes: ".length, -1).split("; ").map((group) => namesIn(`Recipes: ${group}.`));
    expect(groups.at(-1)).not.toContain("time-slots");
    expect(RECIPES_LINE).not.toMatch(/to pick one:|to read:|to ask:/);
    for (const old of ["stays", "accommodation", "flights", "results", "schedule", "plan-review", "question"]) {
      expect(namesIn(RECIPES_LINE), old).not.toContain(old);
    }
  });
});

describe("who holds ui_show", () => {
  it("counts the tool in any tier the agent may call or load", () => {
    for (const tier of ["forceLoaded", "hinted", "discoverable"] as const) {
      expect(holdsUiShow({ ...NO_TOOLS, [tier]: [{ name: "ui_show" }] }), tier).toBe(true);
    }
    expect(holdsUiShow({ ...NO_TOOLS, hinted: [{ name: "ui_update" }] })).toBe(false);
  });
});

describe("buildUiCardsSection", () => {
  it("is the nano layer and the recipe names for an agent that holds ui_show, the same bytes every turn", async () => {
    const first = await build();
    expect(first).toBe(`${NANO}\n${RECIPES_LINE}`);
    expect(await build({ sessionKey: "agent:assistant:aa:other" })).toBe(first);
    expect(await build()).toBe(first);
  });

  it("stays inside its byte budget: the grouped names and the three lines, a little over a kilobyte", async () => {
    // 1,066 bytes before lane cards-teach-4 (the list 182); 1,133 after (the list 212); 1,400 after the operator's
    // own layout line (497 to 764 bytes, 2026-10-09); 2,204 with ruling 63's facts sentence and component names; the
    // products recipe adds 10 to the list (lane cards-products); the fill first in the recipe line adds 37 (lane
    // cards-recipe-fill, DECISIONS 68); the Mark adds 6 to the component names (DECISIONS 67); the first line's trigger
    // naming whatever the answer holds, from any source, adds 102 (lane cards-steering, round 2); naming what the
    // reply would set out and keeping the words for the verdict adds 45 (round 3); saying it as what never to do
    // adds 13 (round 5); a verdict or a single pick shown with the card it was made from adds 103 (round 7); the hand-off clause adds 84;
    // round 10's three rules add 177: one fact folded into the verdict clause 20, the price sentence 38, filling a
    // fitting recipe rather than composing with the skill 119; "of the whole set" adds 17 (round 11); where pictures come from adds 70 (round 12); the first sentence as a preference with the plain-data exception adds 63 (round 13); the one-fact clause standing on
    // its own adds 32 (after round 13). Rounds 22 and 23 grow the lines and the list with the shape of each recipe's
    // data (lane cards-steering, 3,597). The recipes named by the shape of the card, each with a hint of the kinds it
    // shows, take the list from 516 to 902 bytes (lane cards-recipe-shapes, DECISIONS 75: the nano may grow to about
    // 4 KB for it, and the hints were tightened to keep it under). Taking "chats" out of linked-rows' hint and "a
    // release" out of tabbed-detail's, which pulled nine chat links and a changelog into them, and saying spec-table
    // compares where product-tiles is to look over, which drew a comparison of three laptops, add 11 (lane
    // cards-recipe-fixes, steering round 24 and its verification). The operator's rulings 77 and 78 (steering round
    // 27: links alone are a list; one fact from a set already on a card in the chat is said in words, one from a set
    // not yet shown shows the card) add 209, the words exception drops the list of names the new sentence covers
    // (24 less), and six hints are shortened (80 less, the list 833) to stay under the round's ceiling of 4,100.
    // The big prompt of the comparison rounds (ruling 82, steering rounds 29 and 31): links alone "go in your reply as a
    // list" adds 16, and fanned-cards' hint for picture-led things one at a time (ruling 81) adds 34 (the list 867).
    // The small prompt (ruling 82, steering rounds 28 and 30) is one paragraph of 1,011 bytes and the same list.
    const section = await build();
    expect(Buffer.byteLength(RECIPES_LINE)).toBe(867);
    expect(Buffer.byteLength(section)).toBe(1888);
    expect(Buffer.byteLength(section)).toBeLessThanOrEqual(2048);
  });

  it("gives a sandboxed agent its own two lines and the recipes that ask, with their hints", async () => {
    expect(await build({ sandboxed: true })).toBe(`${NANO_SANDBOXED}\n${SANDBOX_LINE}`);
    expect(namesIn(SANDBOX_LINE).toSorted()).toEqual([...SANDBOX_RECIPES]);
    expect(Buffer.byteLength(`${NANO_SANDBOXED}\n${SANDBOX_LINE}`)).toBe(422);
  });

  it("is empty for an agent without ui_show, sandboxed or not", async () => {
    expect(await build({ tools: NO_TOOLS })).toBe("");
    expect(await build({ tools: NO_TOOLS, sandboxed: true })).toBe("");
  });

  it("is the nano layer alone when the recipes cannot be read, and says so", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ui-cards-section-"));
    try {
      fs.writeFileSync(path.join(dir, "broken.json"), "{not json");
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      resetRecipes(dir);
      expect(await build()).toBe(NANO);
      expect(await build({ sandboxed: true })).toBe(NANO_SANDBOXED);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("broken.json"));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

// The channel skill's table rule was the instruction Opus named, rounds 12 to 19 of lane cards-steering, for setting
// a set out again as a markdown list beside the card it had shown ("render a list of rows ... When unsure, pick the
// list"). One owner: the Cards section decides what is a card, and the skill's rule says it only shapes text and
// defers to that section by the heading the section carries.
describe("the webchat skill defers to the Cards section", () => {
  const skill = fs.readFileSync(
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../assets/skills/channel-webchat/SKILL.md"),
    "utf8",
  );
  const heading = UI_CARDS_NANO.split("\n")[0];

  it("names the section by the heading the prompt gives it, and lets it win", () => {
    expect(heading).toBe("## Cards");
    expect(skill).toContain(`when your prompt has a **${heading.replace(/^## /, "")}** section, that section decides what is shown as a card, and its rule wins over this one`);
    expect(skill).toContain("This rule only shapes text you were already going to write. It never decides that a set of items belongs in your text");
  });

  it("no longer reads as an instruction to list data in words", () => {
    expect(skill).not.toMatch(/list of rows/i);
    expect(skill).not.toContain("When unsure, pick the list");
  });

  it("restates none of the Cards section's rule", () => {
    for (const clause of ["never a restatement of the card", "whoever supplied them", "the card of the whole set"]) {
      expect(skill).not.toContain(clause);
    }
  });
});
