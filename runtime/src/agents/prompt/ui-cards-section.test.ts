// What an agent that holds `ui_show` is told about cards (planning/ui-cards
// DECISIONS 60, lane cards-teach-4): three lines and the names of the a2ui
// recipes grouped by what the card is for, read from the bundled set, the same
// bytes on every turn. Real collaborators: the recipe set as it ships, and a
// scratch directory standing in for a broken one.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { listRecipes, recipeNames, recipeUse, recipeUses, resetRecipes, SANDBOX_RECIPES } from "../../ui-cards/recipes/index.js";
import { RETIRED_CARD_KEY } from "../../ui-cards/types.js";
import { UI_SHOW_TOOL_NAME, UI_UPDATE_TOOL_NAME } from "../tools/ui-show.js";
import {
  buildUiCardsSection,
  holdsUiShow,
  renderRecipeList,
  UI_CARDS_LAYOUT_LINE,
  UI_CARDS_NANO,
  UI_CARDS_NANO_SANDBOXED,
  UI_SHOW_TOOL,
  UI_UPDATE_TOOL,
} from "./ui-cards-section.js";

const NANO = [
  "## Cards",
  "You are showing a person things inside the chat. When your answer is a set of things to look at, compare or choose from (places, products, fares, options, steps, figures, a plan), whoever supplied them, show it with `ui_show` the way the best websites show that kind of thing: people are visual, so use pictures often, from the data or the previews your web tools returned; the deciding facts side by side; a price on its own line with its label, never inside a sentence; a link to the real page; a button for the next step. Your words are for the verdict and what to do next, never a restatement of the card; a verdict, a pick or one fact still shows the card of the whole set it came from, said first. A single fact, a yes or no, or a long plain list of names is better said in words; a set whose items carry fields, steps or figures is not, even when the question asks for one thing from it. Data already in the chat is shown, not handed to a helper.",
  "Design the card around the decision the person is making. Identify what they need to notice first, what they need to compare, and what action they can take next. Use a presentation familiar to that category, but adapt it to the number of results and the data actually available.\n\nLet the content determine the layout. When appearance or atmosphere affects the choice, give each item a strong, relevant image above its details. When facts matter more, favour a scannable list; past six items, a row each with a medium image. Keep the deciding facts visible and comparable across items; put supporting detail behind a disclosure or in a secondary view rather than cramming everything in.\n\nDesign for the narrow chat pane: readable text, clear hierarchy, no columns of prose inside small cards. Use tabs only when they clarify distinct views, not to hide options people need to compare. Give images useful descriptions, make the next action obvious, and never invent missing facts or use decoration in place of information.",
  "Start from the closest recipe: `ui_show` with only `recipe` returns it; to use it as it is, call `ui_show` with `recipe` and `data` shaped like its sample (the quickest, and it draws as designed); to change the layout, send its components adapted. When a listed recipe fits the kind, fill it; never load the `ui-cards` skill to compose a card a recipe already draws. If none fits, fetch a closer one or load the `ui-cards` skill before composing. `ui_update` changes a shown card.",
  "Components: AudioPlayer, Badge, Button, Card, CardStack, CheckBox, ChoiceCards, ChoicePicker, Column, ConfirmField, DateTimeInput, Disclosure, Divider, FactList, FormFlow, Grid, Icon, Image, KeyValueField, Link, List, Mark, Rating, Route, Row, Segmented, Slider, SortableList, Stepper, Tabs, Text, TextField, VaultField.",
].join("\n");

/** A sandboxed agent's two lines: no ui_update, no ui-cards skill, the recipes that ask. */
const NANO_SANDBOXED = [
  "## Cards",
  "Show choices, confirmations and forms as a card with `ui_show`, not as text.",
  "Start from a recipe: `ui_show` with only `recipe` returns it; to show it as it is, call `ui_show` with `recipe` and `data` shaped like its sample, or adapt it and show your own.",
].join("\n");

/** The names spelled out, grouped: the expectation must not move with the set. */
const RECIPES_LINE =
  "Recipes, to pick one: compare, detail, flights, options, places, question, stays; to read: accommodation, cooking, deck, gallery, menu, products, results, stats, status; to ask: confirm, form, plan-review, schedule, steps.";
const SANDBOX_LINE = "Recipes, to pick one: options, question; to ask: confirm, form.";

/** The names in a list line, whatever group they sit in. */
const namesIn = (line: string) =>
  line
    .slice("Recipes, ".length, -1)
    .split("; ")
    .flatMap((group) => group.slice(group.indexOf(": ") + 2).split(", "));

const NO_TOOLS = { forceLoaded: [], hinted: [], discoverable: [] };
const HOLDS = { forceLoaded: [{ name: "read" }], hinted: [{ name: "ui_show" }], discoverable: [] };
const build = (overrides: Partial<Parameters<typeof buildUiCardsSection>[0]> = {}) =>
  buildUiCardsSection({ agentId: "assistant", sessionKey: "agent:assistant:aa:cards", sandboxed: false, tools: HOLDS, ...overrides });

afterEach(() => {
  resetRecipes();
  vi.restoreAllMocks();
});

describe("the nano layer", () => {
  it("is these bytes: a heading and three lines", () => {
    expect(UI_CARDS_NANO).toBe(NANO);
    // The layout block is three paragraphs (the operator's own, 2026-10-09), so the nano is the heading, the show line,
    // the three paragraphs with a blank line between, and the recipe line.
    expect(UI_CARDS_NANO.split("\n")).toHaveLength(9);
  });

  it("asks for the data and the layout to be thought through in one line, in the operator's words (DECISIONS 57, edited by hand 2026-10-09)", () => {
    expect(UI_CARDS_NANO.split("\n").slice(2, 7).join("\n")).toBe(UI_CARDS_LAYOUT_LINE);
    expect(UI_CARDS_LAYOUT_LINE).toMatch(
      /Design the card around the decision[\s\S]*Let the content determine the layout[\s\S]*Design for the narrow chat pane[\s\S]*never invent missing facts/,
    );
    // The operator's words name no component.
    expect(UI_CARDS_LAYOUT_LINE).not.toMatch(/\b(Grid|List|Row|Column|CardStack|two-up|thumbnails?|showcase)\b/);
  });

  it("keys on the tools' own names", () => {
    expect(UI_SHOW_TOOL).toBe(UI_SHOW_TOOL_NAME);
    expect(UI_UPDATE_TOOL).toBe(UI_UPDATE_TOOL_NAME);
  });

  it("shows as a card whatever the reply would set out, whoever supplied it, and keeps the words for the verdict", () => {
    // Chat 6edd3bed on mai: Wanda reported three priced flights and the wake turn answered in one paragraph. Lane
    // cards-steering round 1: data the person pasted and then asked about got text on both models; round 2: a pick
    // ("which should I book?") and one structured thing (a method, a week, an import's progress) still got words.
    // Round 4: question-phrased asks still got a markdown list on Opus, so the line says what never to do.
    // Round 13 (the operator): a preference with an exception for long plain data, not a prohibition.
    // Rounds 14 to 16 (the operator): the agents did not know the intent, so the line opens with it: show things the
    // way the best websites show that kind of thing; the card is for seeing, comparing and acting; words for the verdict.
    expect(NANO.split("\n")[1]).toMatch(/^You are showing a person things inside the chat\. When your answer is a set of things to look at, compare or choose from .*whoever supplied them, show it with `ui_show` the way the best websites show that kind of thing: /);
    expect(NANO.split("\n")[1]).toContain("a verdict, a pick or one fact still shows the card of the whole set it came from, said first. A single fact, a yes or no, or a long plain list of names is better said in words; a set whose items carry fields, steps or figures is not, even when the question asks for one thing from it. Data already in the chat is shown, not handed to a helper.");
    // Round 10: a price inside a sentence on a hand-built card (Gozo, round 9).
    expect(NANO.split("\n")[1]).toContain("a price on its own line with its label, never inside a sentence;");
    // Round 12: research cards came without the pictures the fetched pages offered.
    expect(NANO.split("\n")[1]).toContain("people are visual, so use pictures often, from the data or the previews your web tools returned");
  });

  it("uses a fetched recipe as it is first, adapts it to change the layout, with no skill, and keeps the skill for composing with no recipe", () => {
    // On mai at 478cef247 all three hotel asks fetched a recipe and then loaded the skill anyway; on gpt-6-sol the
    // agent fetched the flights recipe and rewrote its components, losing the layout (DECISIONS 68).
    const line = NANO.split("\n")[7];
    expect(line).toMatch(
      /^Start from the closest recipe: `ui_show` with only `recipe` returns it; to use it as it is, call `ui_show` with `recipe` and `data` shaped like its sample \(the quickest, and it draws as designed\); to change the layout, send its components adapted\./,
    );
    expect(line).toMatch(/If none fits, fetch a closer one or load the `ui-cards` skill before composing\./);
    // Round 10: Sol loaded the skill to compose a card beside a recipe that fitted (offers, Valletta in round 9).
    expect(line).toContain("When a listed recipe fits the kind, fill it; never load the `ui-cards` skill to compose a card a recipe already draws.");
    expect(line).not.toMatch(/When none is close, load/);
    // The sandboxed agent fills its recipes the same way.
    expect(NANO_SANDBOXED.split("\n")[2]).toMatch(/call `ui_show` with `recipe` and `data` shaped like its sample/);
  });

  it("starts from a recipe and never says the retired word", () => {
    for (const text of [UI_CARDS_NANO, UI_CARDS_NANO_SANDBOXED]) {
      expect(text).not.toMatch(new RegExp(`${RETIRED_CARD_KEY}|user_prompt|quick list|dataShape|\\{`, "i"));
    }
    // A recipe when one is close, components otherwise, and nothing calls components the slow or second choice.
    expect(NANO).not.toMatch(/a lot to show|quick, simple ask|only when no recipe/);
  });

  it("is two other lines for a sandboxed agent: no ui_update, no ui-cards skill, no components", () => {
    expect(UI_CARDS_NANO_SANDBOXED).toBe(NANO_SANDBOXED);
    expect(UI_CARDS_NANO_SANDBOXED.split("\n")).toHaveLength(3);
    expect(UI_CARDS_NANO_SANDBOXED).not.toMatch(/ui_update|ui-cards|components/);
  });
});

describe("the recipe list", () => {
  it("names the recipes grouped by what the card is for, in name order within a group, and nothing when there are none", () => {
    expect(renderRecipeList(recipeUses())).toBe(RECIPES_LINE);
    expect(renderRecipeList([])).toBe("");
  });

  it("leaves out an empty group and keeps the groups' order whatever order the recipes come in", () => {
    expect(renderRecipeList([{ name: "form", use: "ask" }, { name: "results", use: "read" }])).toBe("Recipes, to read: results; to ask: form.");
    expect(renderRecipeList([{ name: "stays", use: "pick" }])).toBe("Recipes, to pick one: stays.");
  });

  it("is every recipe the set has, once: a recipe added to the set reaches the line", () => {
    expect(namesIn(RECIPES_LINE).toSorted()).toEqual(recipeNames());
  });

  it("groups each recipe by its own final actions: choose is a pick, any other answer asks, none is read", () => {
    for (const recipe of listRecipes()) {
      const actions = recipe.finalActions ?? [];
      const group = actions.length === 0 ? "to read" : actions.includes("choose") ? "to pick one" : "to ask";
      expect(RECIPES_LINE, recipe.name).toMatch(new RegExp(`${group}: [a-z, -]*\\b${recipe.name}\\b`));
    }
    expect(recipeUse({})).toBe("read");
    expect(recipeUse({ finalActions: ["choose"] })).toBe("pick");
    expect(recipeUse({ finalActions: ["approve", "revise"] })).toBe("ask");
  });

  it("tells the stays to pick from the accommodation to read, and the places to pick from the results to read", () => {
    // The names alone did not: every hotel ask fetched stays, the Gozo ask stays and places.
    const group = (name: string) => RECIPES_LINE.split("; ").find((g) => g.includes(` ${name}`))?.split(":")[0];
    expect(group("stays")).toBe("Recipes, to pick one");
    expect(group("accommodation")).toBe("to read");
    expect(group("places")).toBe("Recipes, to pick one");
    expect(group("results")).toBe("to read");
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
    // its own adds 32 (after round 13).
    const section = await build();
    expect(Buffer.byteLength(RECIPES_LINE)).toBe(222);
    expect(Buffer.byteLength(section)).toBe(3008);
    expect(Buffer.byteLength(UI_CARDS_LAYOUT_LINE)).toBe(1020);
  });

  it("gives a sandboxed agent its own two lines and the recipes that ask", async () => {
    expect(await build({ sandboxed: true })).toBe(`${NANO_SANDBOXED}\n${SANDBOX_LINE}`);
    expect(namesIn(SANDBOX_LINE).toSorted()).toEqual([...SANDBOX_RECIPES]);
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
