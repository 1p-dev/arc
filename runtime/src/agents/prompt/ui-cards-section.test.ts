// What an agent that holds `ui_show` is told about cards (private-repo/1p/plans/ui-cards/
// DECISIONS 60 and 75, lanes cards-teach-4, cards-steering and
// cards-recipe-shapes): three lines and the names of the a2ui recipes, each
// with its hint, grouped by the shape of the data, read from the bundled set,
// the same bytes on every turn. Real collaborators: the recipe set as it ships, and a
// scratch directory standing in for a broken one.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearAgentRunContext, registerAgentRunContext } from "../../infra/agent-events.js";
import { createProject } from "../../projects/store.js";
import { resolveTurnSurface } from "../../routing/turn-surface.js";
import {
  listRecipes,
  RECIPE_SHAPE_GROUPS,
  recipeHints,
  recipeNames,
  recipesOfSkill,
  resetRecipes,
  SANDBOX_RECIPES,
} from "../../ui-cards/recipes/index.js";
import { RETIRED_RECIPES } from "../../ui-cards/recipes/renames.js";
import { closeSavedRecipesDb, openSavedRecipesDb, saveFrom } from "../../ui-cards/recipes/saved.test-helpers.js";
import { UI_SHOW_TOOL_NAME, UI_UPDATE_TOOL_NAME } from "../tools/ui-show.js";
import {
  buildUiCardsSection,
  holdsUiShow,
  QUIZ_SKILL,
  renderRecipeList,
  renderUiCardsSection,
  SAVED_LEAD,
  isInboxReplyEntry,
  turnInputSystemEntry,
  turnShowsCards,
  UI_CARDS_LAYOUT_LINE,
  UI_CARDS_NANO,
  UI_CARDS_NANO_SANDBOXED,
  UI_SHOW_TOOL,
  UI_UPDATE_TOOL,
} from "./ui-cards-section.js";

const NANO = [
  "## Cards",
  "You are showing a person things inside the chat. When your answer carries items, numbers, breakdowns, trends, comparisons, plans, timelines or status (places, products, fares, options, steps, a week, what changed), whoever supplied them, the person included, show it with `ui_show` the way the best websites show that kind of thing: people are visual, so use charts, tables and progress where they beat prose, and pictures often from the data or the previews your web tools returned; the deciding facts side by side; a price on its own line with its label, never inside a sentence; a link to the real page; a button for the next step. Your words are for the verdict and what to do next, never a restatement of the card; a verdict or a pick shows the card of the whole set it came from, said first. A later question that needs a set already on a card shows that card again, or updates it to mark the answer; your words add only what the card lacks. A trivial one-liner, yes/no reply or single plain fact needs no card: say it. A card is for what prose or bullets show poorly: visuals, facts side by side, a next step; links alone go in your reply as a list, however the person asks. Data already in the chat you show yourself, even when a teammate owns that work.",
  "Design the card around the decision the person is making. Identify what they need to notice first, what they need to compare, and what action they can take next. Use a presentation familiar to that category, but adapt it to the number of results and the data actually available.\n\nLet the content determine the layout. When appearance or atmosphere affects the choice, give each item a strong, relevant image above its details. When facts matter more, favour a scannable list; past six items, a row each with a medium image. Keep the deciding facts visible and comparable across items; put supporting detail behind a disclosure or in a secondary view rather than cramming everything in.\n\nDesign for the narrow chat pane: readable text, clear hierarchy, no columns of prose inside small cards. Use tabs only when they clarify distinct views, not to hide options people need to compare. Give images useful descriptions, make the next action obvious, and never invent missing facts or use decoration in place of information. A value you do not have is left out, never a placeholder in its slot; say the gap once in the summary.",
  "Start from the closest recipe: `ui_show` with only `recipe` returns it; to use it as it is, call `ui_show` with `recipe` and `data` shaped like its sample (the quickest, and it draws as designed); to change the layout, send its components adapted. When a listed recipe fits the kind, fill it even without its pick (`finalActions: []`) or what you lack; never load the `ui-cards` skill to compose a card a recipe already draws. If none fits, fetch a closer one or load the `ui-cards` skill before composing. To teach, test, practise or revise, load the `quiz` skill. `ui_update` changes a shown card.",
].join("\n");

/** A sandboxed agent's two lines: no ui_update, no ui-cards skill, the recipes that ask. */
const NANO_SANDBOXED = [
  "## Cards",
  "Show choices, confirmations and forms as a card with `ui_show`, not as text.",
  "Start from a recipe: `ui_show` with only `recipe` returns it; to show it as it is, call `ui_show` with `recipe` and `data` shaped like its sample, or adapt it and show your own.",
].join("\n");

/** The names and hints spelled out, grouped by shape: the expectation must not move with the set. */
const RECIPES_LINE =
  "Recipes: picture-tiles (two to six to pick, a picture each), tabbed-detail (a tab each, in depth: hotels, venues), rows-that-open (detail under a picked row), product-tiles (products to look over, a picture each), linked-rows (a row per page: web results, articles); route-rows (route, times, price); spec-table (two to four compared, a row per spec), table-rows (a row per record: standings, a statement, scores); figures (headline metrics, changes), metric-tiles (KPIs with sparklines, targets, quotas), bar-chart (compare values: breakdowns, spending, votes), grouped-bars (2 to 4 series by category), stacked-bars (100% share split by category), line-chart (a trend over time: prices, scores, year on year); progress (status, phases, key figures); org-chart (hierarchy: reporting, teams, ownership), flow-diagram (steps with arrows: pipelines, workflows); checklist (an ordered method), method-card (a dish to cook), sections (rows under headings); time-slots (days of timed entries, to show or pick), timeline-bars (schedule bars, milestones: roadmaps, Gantt); pictures (photos), one-thing (picture, facts, link); pick-one (a few plain choices), one-tap (a single pick, no footer), yes-or-no (before you send, pay or delete), fields (several answers or a secret), plan-to-approve (a plan by week).";
const SANDBOX_LINE =
  "Recipes: pick-one (a few plain choices), one-tap (a single pick, no footer), yes-or-no (before you send, pay or delete), fields (several answers or a secret).";

/** The names in a list line, whatever group they sit in. */
const namesIn = (line: string) => [...line.matchAll(/([a-z][a-z-]*) \(([^)]*)\)/g)].map((match) => match[1]);

const NO_TOOLS = { forceLoaded: [], hinted: [], discoverable: [] };
const HOLDS = { forceLoaded: [{ name: "read" }], hinted: [{ name: "ui_show" }], discoverable: [] };
const WEB_TURN = { promptSource: "webchat", gatewayChannel: "webchat", chatSource: "webchat" } as const;
const build = (overrides: Partial<Parameters<typeof buildUiCardsSection>[0]> = {}) =>
  buildUiCardsSection({
    agentId: "assistant",
    sessionKey: "agent:assistant:aa:cards",
    sandboxed: false,
    tools: HOLDS,
    surface: WEB_TURN,
    ...overrides,
  });

afterEach(() => {
  resetRecipes();
  vi.restoreAllMocks();
});

describe("the nano layer", () => {
  it("is these bytes: a heading and three lines", () => {
    expect(UI_CARDS_NANO).toBe(NANO);
    // The layout block is three paragraphs (the operator's own, 2026-10-09), so the nano is the heading, the show line,
    // the three paragraphs with a blank line between, and the recipe line.
    expect(UI_CARDS_NANO.split("\n")).toHaveLength(8);
    // Ruling 91: no list of the canon's components; the ui-cards skill teaches them.
    expect(UI_CARDS_NANO).not.toMatch(/^Components:/m);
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
    expect(NANO.split("\n")[1]).toMatch(
      /^You are showing a person things inside the chat\. When your answer carries items, numbers, breakdowns, trends, comparisons, plans, timelines or status .*whoever supplied them, the person included, show it with `ui_show` the way the best websites show that kind of thing: /,
    );
    // Round 27 (the operator's rulings 77 and 78): links alone are a list, however the person asks; the later-question
    // sentence is for questions that need the set. Ruling 85 amended (D-1204-cards-base-prompt-more-visuals): trivial
    // one-liners, yes/no replies and single plain facts stay in words, while visuals beat prose or bullets.
    expect(NANO.split("\n")[1]).toContain(
      "a verdict or a pick shows the card of the whole set it came from, said first. A later question that needs a set already on a card shows that card again, or updates it to mark the answer; your words add only what the card lacks. A trivial one-liner, yes/no reply or single plain fact needs no card: say it. A card is for what prose or bullets show poorly: visuals, facts side by side, a next step; links alone go in your reply as a list, however the person asks. Data already in the chat you show yourself, even when a teammate owns that work.",
    );
    // Round 10: a price inside a sentence on a hand-built card (Gozo, round 9).
    expect(NANO.split("\n")[1]).toContain("a price on its own line with its label, never inside a sentence;");
    // Round 12 + D-1204: charts, tables and progress where they beat prose, and pictures from data or web-tool previews.
    expect(NANO.split("\n")[1]).toContain(
      "people are visual, so use charts, tables and progress where they beat prose, and pictures often from the data or the previews your web tools returned",
    );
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
    expect(line).toContain(
      "When a listed recipe fits the kind, fill it even without its pick (`finalActions: []`) or what you lack; never load the `ui-cards` skill to compose a card a recipe already draws.",
    );
    expect(line).not.toMatch(/When none is close, load/);
    // The sandboxed agent fills its recipes the same way.
    expect(NANO_SANDBOXED.split("\n")[2]).toMatch(/call `ui_show` with `recipe` and `data` shaped like its sample/);
  });

  it("routes teaching to the quiz skill in one sentence, the operator's, beside the other skill route, and lists none of its recipes (DECISIONS 88)", () => {
    const sentence = "To teach, test, practise or revise, load the `quiz` skill.";
    expect(UI_CARDS_NANO.split(sentence)).toHaveLength(2);
    expect(UI_CARDS_NANO.split("\n")[7]).toContain(`before composing. ${sentence} \`ui_update\` changes a shown card.`);
    // The skill teaches its recipes; the nano names none of them, nor does a sandboxed agent's section name the skill.
    const quiz = recipesOfSkill(QUIZ_SKILL).map((recipe) => recipe.name);
    expect(quiz).toEqual(["flip-cards", "pick-and-reveal", "score-review"]);
    for (const name of quiz) {
      expect(`${UI_CARDS_NANO}\n${RECIPES_LINE}`, name).not.toContain(name);
    }
    expect(UI_CARDS_NANO_SANDBOXED).not.toContain("quiz");
    // The name is the skill's own.
    const skill = fs.readFileSync(
      path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../assets/skills/quiz/SKILL.md"),
      "utf8",
    );
    expect(skill).toMatch(new RegExp(`^---\\nname: ${QUIZ_SKILL}\\n`));
  });

  it("starts from a recipe and never says the retired word", () => {
    for (const text of [UI_CARDS_NANO, UI_CARDS_NANO_SANDBOXED]) {
      expect(text).not.toMatch(/template|user_prompt|quick list|dataShape|\{/i);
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
  it("names each recipe with its hint, grouped by the shape of its data, and nothing when there are none", () => {
    expect(renderRecipeList(recipeHints())).toBe(RECIPES_LINE);
    expect(renderRecipeList([])).toBe("");
  });

  it("keeps the groups' order and each group's own order whatever order the recipes come in, and leaves out an empty group", () => {
    expect(
      renderRecipeList([
        { name: "fields", hint: "answers" },
        { name: "linked-rows", hint: "a page" },
      ]),
    ).toBe("Recipes: linked-rows (a page); fields (answers).");
    expect(
      renderRecipeList([
        { name: "one-thing", hint: "b" },
        { name: "pictures", hint: "a" },
      ]),
    ).toBe("Recipes: pictures (a), one-thing (b).");
    expect(renderRecipeList([{ name: "picture-tiles", hint: "to pick" }])).toBe("Recipes: picture-tiles (to pick).");
  });

  it("lists a recipe the groups do not name after them all, never among the recipes that ask, so a new recipe still reaches the line", () => {
    expect(
      renderRecipeList([
        { name: "zebra", hint: "new" },
        { name: "route-rows", hint: "fares" },
      ]),
    ).toBe("Recipes: route-rows (fares); zebra (new).");
    expect(
      renderRecipeList([
        { name: "zebra", hint: "new" },
        { name: "fields", hint: "answers" },
      ]),
    ).toBe("Recipes: fields (answers); zebra (new).");
  });

  it("is every recipe the set has that no skill owns, once: a recipe added to the set reaches the line", () => {
    const listed = recipeNames().filter((name) => !listRecipes().find((recipe) => recipe.name === name)?.skill);
    expect(namesIn(RECIPES_LINE).toSorted()).toEqual(listed);
    expect(RECIPE_SHAPE_GROUPS.flat().toSorted()).toEqual(listed);
  });

  it("says each recipe's hint from its own file: the recipe is the one owner of the words", () => {
    for (const recipe of listRecipes().filter((each) => !each.skill)) {
      expect(RECIPES_LINE, recipe.name).toContain(`${recipe.name} (${recipe.hint})`);
    }
  });

  it("puts the things with a picture, facts and a page first and the recipes that ask last, in the groups RECIPE_SHAPE_GROUPS gives", () => {
    // Grouped by pick, read and ask, the names did not say what data a recipe draws: the agents fetched recipes and
    // composed beside them (lane cards-steering, rounds 14 to 21).
    const groups = RECIPES_LINE.slice("Recipes: ".length, -1)
      .split("; ")
      .map((group) => namesIn(`Recipes: ${group}.`));
    expect(groups).toEqual(RECIPE_SHAPE_GROUPS.map((group) => [...group]));
    expect(groups[0]).toEqual(["picture-tiles", "tabbed-detail", "rows-that-open", "product-tiles", "linked-rows"]);
    expect(groups.at(-1)).toEqual(["pick-one", "one-tap", "yes-or-no", "fields", "plan-to-approve"]);
  });

  it("lists no retired recipe: the fan is gone, pictures beside one-thing (DECISIONS 84)", () => {
    for (const name of Object.keys(RETIRED_RECIPES)) {
      expect(namesIn(RECIPES_LINE), name).not.toContain(name);
    }
    expect(RECIPES_LINE).toContain("; pictures (photos), one-thing (picture, facts, link); ");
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
    const groups = RECIPES_LINE.slice("Recipes: ".length, -1)
      .split("; ")
      .map((group) => namesIn(`Recipes: ${group}.`));
    expect(groups.at(-1)).not.toContain("time-slots");
    expect(RECIPES_LINE).not.toMatch(/to pick one:|to read:|to ask:/);
    for (const old of ["stays", "accommodation", "flights", "results", "schedule", "plan-review", "question"]) {
      expect(namesIn(RECIPES_LINE), old).not.toContain(old);
    }
  });

  it("gives the Table, Chart and D-1204 visualisations a recipe beside their kin, each hint naming kinds and never prose", () => {
    // Rulings 86 and 92 added Table and Chart; D-1204 added six visual recipes (metric-tiles, grouped-bars,
    // stacked-bars, org-chart, flow-diagram, timeline-bars) placed directly beside their closest shape neighbours.
    const groups = RECIPES_LINE.slice("Recipes: ".length, -1)
      .split("; ")
      .map((group) => namesIn(`Recipes: ${group}.`));
    expect(groups).toContainEqual(["spec-table", "table-rows"]);
    expect(groups).toContainEqual([
      "figures",
      "metric-tiles",
      "bar-chart",
      "grouped-bars",
      "stacked-bars",
      "line-chart",
    ]);
    expect(groups).toContainEqual(["org-chart", "flow-diagram"]);
    expect(groups).toContainEqual(["time-slots", "timeline-bars"]);
    expect(RECIPES_LINE).toContain("table-rows (a row per record: standings, a statement, scores)");
    expect(RECIPES_LINE).toContain("bar-chart (compare values: breakdowns, spending, votes)");
    expect(RECIPES_LINE).toContain("line-chart (a trend over time: prices, scores, year on year)");
    expect(RECIPES_LINE).toContain("metric-tiles (KPIs with sparklines, targets, quotas)");
    expect(RECIPES_LINE).toContain("grouped-bars (2 to 4 series by category)");
    expect(RECIPES_LINE).toContain("stacked-bars (100% share split by category)");
    expect(RECIPES_LINE).toContain("org-chart (hierarchy: reporting, teams, ownership)");
    expect(RECIPES_LINE).toContain("flow-diagram (steps with arrows: pipelines, workflows)");
    expect(RECIPES_LINE).toContain("timeline-bars (schedule bars, milestones: roadmaps, Gantt)");
    // Not the recipes that ask: none of these wait for an answer.
    for (const name of [
      "table-rows",
      "bar-chart",
      "line-chart",
      "metric-tiles",
      "grouped-bars",
      "stacked-bars",
      "org-chart",
      "flow-diagram",
      "timeline-bars",
    ]) {
      expect(groups.at(-1), name).not.toContain(name);
      expect(SANDBOX_RECIPES, name).not.toContain(name);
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

describe("which turns carry the Cards section: those a card can be seen on", () => {
  const HELPER = "agent:coder:subagent:a2a-0f2b6c1d-8e4a-4f7b-9c3d-5a6e7b8c9d0e";
  const JOB = "agent:general:subagent:job-9d6100cf-a1b2-c3d4";
  // The surface the prompt build resolves for the turn, as the gate receives it.
  const shows = (sessionKey: string, turn: Omit<Parameters<typeof resolveTurnSurface>[0], "sessionKey"> = {}) =>
    turnShowsCards(sessionKey, resolveTurnSurface({ sessionKey, personHasWritten: () => false, ...turn }));

  it("shows on a web chat turn, including a live call or a timer in a web chat", () => {
    expect(shows("agent:main:aa:cards", { messageProvider: "webchat" })).toBe(true);
    expect(shows("agent:main:aa:cards", { messageProvider: "voice-call" })).toBe(true);
    expect(shows("agent:main:aa:cards")).toBe(true);
  });

  it("shows on every turn of the main chat: a web turn, a timer, a Telegram turn and a phone call", () => {
    for (const sessionKey of ["agent:main:main", "agent:assistant:main"]) {
      for (const turn of [{ messageProvider: "webchat" }, {}, { channelId: "telegram" }, { channelId: "voice-call" }]) {
        expect(
          shows(sessionKey, { defaultAgentId: "assistant", ...turn }),
          `${sessionKey} ${JSON.stringify(turn)}`,
        ).toBe(true);
      }
    }
  });

  it("shows on a Telegram turn, where cards are projected, and on a Telegram chat's web turn", () => {
    const telegram = "agent:main:telegram:direct:123456789";
    expect(shows(telegram, { channelId: "telegram" })).toBe(true);
    expect(shows(telegram, { messageProvider: "webchat", inputProvenanceKind: "external_user" })).toBe(true);
  });

  it("is absent from a helper's or a job's relayed turn, and from a channel that cannot draw a card", () => {
    expect(shows(HELPER, { channelId: "webchat", inputProvenanceKind: "inter_session" })).toBe(false);
    expect(shows(JOB, { channelId: "webchat", inputProvenanceKind: "internal_system" })).toBe(false);
    for (const channel of ["email", "slack", "whatsapp", "discord"]) {
      expect(shows(`agent:main:${channel}:direct:x`, { channelId: channel }), channel).toBe(false);
    }
  });

  it("shows on every turn of a helper's chat a person has written in, the relayed ones included", () => {
    const engaged = (inputProvenanceKind: string) =>
      turnShowsCards(
        HELPER,
        resolveTurnSurface({
          sessionKey: HELPER,
          channelId: "webchat",
          inputProvenanceKind,
          personHasWritten: () => true,
        }),
      );
    expect(engaged("external_user")).toBe(true);
    expect(engaged("inter_session")).toBe(true);
    expect(engaged("internal_system")).toBe(true);
  });

  it("keeps it on a chat another instance opened, as before", () => {
    expect(shows("agent:support:a2a:3f9c0d1e2b")).toBe(true);
  });

  it("leaves a helper's relayed turn with no section and a person's web turn in the same chat with it", async () => {
    const HELPER_KEY = "agent:assistant:subagent:a2a-cards";
    expect(await build({ sessionKey: HELPER_KEY, surface: { promptSource: "subagent", chatSource: "subagent" } })).toBe(
      "",
    );
    expect(await build({ sessionKey: HELPER_KEY, surface: WEB_TURN })).not.toBe("");
  });
});

describe("an operator's Inbox reply turn carries the Cards section, whatever chat it runs in", () => {
  const HELPER = "agent:coder:subagent:a2a-0f2b6c1d-8e4a-4f7b-9c3d-5a6e7b8c9d0e";
  // The bridge's own fresh chat for a reply (`buildDashboardSessionKey`).
  const DASHBOARD = "agent:main:dashboard:7c0e2f9a-1b3d-4e5f-8a9b-0c1d2e3f4a5b";
  // The turn's input as the reply bridge delivers a text reply: its own operator-request entry, event "reply".
  const REPLY = {
    type: "operator-request",
    text: "[Inbox Entry op_1]\nOperator reply: show me the figures",
    data: { source: "operator-request", event: "reply", requestId: "op_1", replyText: "show me the figures" },
    idempotencyKey: "inbox-reply:op_1:abc",
  };
  // Another operator-request entry starting a turn: an answer pressed in the app, not a reply read in the entry.
  const ANSWERED = { ...REPLY, data: { source: "operator-request", event: "answered", requestId: "op_1" } };
  const surfaceOf = (sessionKey: string) =>
    resolveTurnSurface({ sessionKey, inputProvenanceKind: "internal_system", personHasWritten: () => false });

  it("shows on a text reply in a helper's chat nobody has written in, and in the bridge's fresh dashboard chat", () => {
    expect(turnShowsCards(HELPER, surfaceOf(HELPER), { inputSystemEntry: REPLY })).toBe(true);
    expect(turnShowsCards(DASHBOARD, surfaceOf(DASHBOARD), { inputSystemEntry: REPLY })).toBe(true);
  });

  it("leaves those chats' other turns as they were: no section without the reply", () => {
    expect(turnShowsCards(HELPER, surfaceOf(HELPER))).toBe(false);
    expect(turnShowsCards(DASHBOARD, surfaceOf(DASHBOARD))).toBe(false);
    expect(turnShowsCards(DASHBOARD, surfaceOf(DASHBOARD), { inputSystemEntry: ANSWERED })).toBe(false);
  });

  it("does not widen to an ordinary channel turn", () => {
    const email = "agent:main:email:direct:x";
    expect(turnShowsCards(email, resolveTurnSurface({ sessionKey: email, channelId: "email" }))).toBe(false);
  });

  it("builds the section for the reply turn, and none for the same chat's relayed turn", async () => {
    const surface = { promptSource: "subagent", chatSource: "subagent" } as const;
    expect(await build({ sessionKey: HELPER, surface, inputSystemEntry: REPLY })).not.toBe("");
    expect(await build({ sessionKey: HELPER, surface })).toBe("");
  });

  it("reads the turn's input from the run's own registered context", () => {
    registerAgentRunContext("run-inbox-reply", { sessionKey: HELPER, inputSystemEntry: REPLY as never });
    try {
      expect(isInboxReplyEntry(turnInputSystemEntry("run-inbox-reply"))).toBe(true);
      expect(turnInputSystemEntry("run-unknown")).toBeUndefined();
      expect(turnInputSystemEntry(undefined)).toBeUndefined();
    } finally {
      clearAgentRunContext("run-inbox-reply");
    }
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
    // Ruling 85 (the operator, after round 32): a single or simple result is said, with no card, so the one-fact
    // clauses go and the words exception becomes the operator's sentence (109 less). The fanned-cards recipe retired
    // (ruling 84, lane cards-retire-fan) takes its 66 bytes out of the list (801). Ruling 91 (lane cards-table) takes
    // the components line out of the nano (321 less). Ruling 88 (lane cards-quiz) adds the operator's routing sentence
    // to the quiz skill (59 with its space); the skill's three recipes are its own, so the list is unchanged. The
    // Table's and the Chart's recipes (lane cards-table-recipes, after rulings 86 and 92 added the components with no
    // recipe to reach them by) add 179 to the list (980): table-rows 63 beside spec-table, bar-chart 54 and line-chart
    // 62 beside figures, the section held under the 4,000 bytes ruling 75 allowed the recipes.
    // D-1204 (T-1204, five new visualisations, Option C approved by Frank): six new recipes add 309 to the list
    // (1,302), raising the section from 3,989 (after PR #975) to 4,298 under the approved 4,350 ceiling.
    const section = await build();
    expect(Buffer.byteLength(RECIPES_LINE)).toBe(1302);
    expect(Buffer.byteLength(section)).toBe(4298);
    expect(Buffer.byteLength(section)).toBeLessThan(4350);
    expect(Buffer.byteLength(UI_CARDS_LAYOUT_LINE)).toBe(1123);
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

// A project's saved recipes (DECISIONS 100, `ui-cards/recipes/saved.ts`), over a real main db made by the real
// migrator: listed after the bundled ones for the chat's project, never for a sandboxed agent, and nothing moves for a
// project that saved none.
describe("a project's saved recipes", () => {
  let saving: string;
  let none: string;

  beforeEach(() => {
    openSavedRecipesDb();
    saving = createProject({ name: "Alpha" }).id;
    none = createProject({ name: "Empty" }).id;
    expect(saveFrom(saving, "team-figures", "team numbers by week")).toEqual({ ok: true, replaced: false });
  });

  afterEach(() => closeSavedRecipesDb());

  it("follows the bundled recipes on the Recipes line, marked as this project's own", async () => {
    expect(await build({ projectId: saving })).toBe(
      `${NANO}\n${RECIPES_LINE} Saved in this project: team-figures (team numbers by week).`,
    );
    expect(renderUiCardsSection({ sandboxed: false, projectId: saving })).toBe(await build({ projectId: saving }));
  });

  // Unmarked, the saved names sat in the bundled line's last group, and an agent asked which recipes the project had
  // saved spent 34 steps searching tools, memory and source for a list (live check on mai, 2026-10-15).
  it("names only the saved recipes after the lead, so an agent can tell them from the bundled ones", async () => {
    const line = (await build({ projectId: saving })).split("\n").at(-1)!;
    const [bundled, saved] = line.split(SAVED_LEAD);
    expect(saved).toBe("team-figures (team numbers by week).");
    expect(bundled).not.toContain("team-figures");
    expect(saveFrom(saving, "week-plan", "meals by day")).toEqual({ ok: true, replaced: false });
    expect((await build({ projectId: saving })).split(SAVED_LEAD)[1]).toBe(
      "team-figures (team numbers by week), week-plan (meals by day).",
    );
  });

  it("leaves a project that saved none byte for byte as before, and a chat with no project the same", async () => {
    expect(await build({ projectId: none })).toBe(`${NANO}\n${RECIPES_LINE}`);
    expect(Buffer.byteLength(await build({ projectId: none }))).toBe(4298);
    expect(await build()).toBe(`${NANO}\n${RECIPES_LINE}`);
  });

  it("gives a sandboxed agent the same bytes whatever its project saved, and never a saved name", async () => {
    const sandboxed = await build({ sandboxed: true, projectId: saving });
    expect(sandboxed).toBe(`${NANO_SANDBOXED}\n${SANDBOX_LINE}`);
    expect(sandboxed).toBe(await build({ sandboxed: true, projectId: none }));
    expect(sandboxed).not.toContain("team-figures");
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
    expect(skill).toContain(
      `when your prompt has a **${heading.replace(/^## /, "")}** section, that section decides what is shown as a card, and its rule wins over this one`,
    );
    expect(skill).toContain(
      "This rule only shapes text you were already going to write. It never decides that a set of items belongs in your text",
    );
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
