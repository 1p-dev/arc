/**
 * The `quiz` skill (`assets/skills/quiz/SKILL.md`, DECISIONS 88) against what it teaches. Teaching lives in this
 * on-demand skill, not in the base prompt: the nano routes to it by name, and the recipes it runs are listed here and
 * not in the nano's Recipes line. The skill is written by hand, so its copies of other owners' facts are pinned here:
 * its Recipes lines are generated from the recipe files (the one owner of each recipe's words), its name is the
 * nano's `QUIZ_SKILL`, and the bindings it teaches are the question recipe's own.
 *
 * When this fails, the skill is what is wrong: change the skill to match the recipes, never the other way round.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parseFrontmatterBlock } from "../../markdown/frontmatter.js";
import { describeSampleShape } from "../../ui-cards/recipes/fill.js";
import { getRecipe, listRecipes, recipesOfSkill } from "../../ui-cards/recipes/index.js";
import { QUIZ_SKILL } from "../prompt/ui-cards-section.js";

const SKILL = fs.readFileSync(fileURLToPath(new URL("../../../assets/skills/quiz/SKILL.md", import.meta.url)), "utf8");
const FRONT = parseFrontmatterBlock(SKILL);
const BODY = SKILL.replace(/^---\n[\s\S]*?\n---\n/, "");

/** The body of one `## ` section, up to the next. */
function section(heading: string): string {
  const start = BODY.indexOf(`\n## ${heading}\n`);
  expect(start, heading).toBeGreaterThanOrEqual(0);
  const rest = BODY.slice(start + heading.length + 5);
  const end = rest.indexOf("\n## ");
  return end < 0 ? rest : rest.slice(0, end);
}

describe("the quiz skill", () => {
  it("is the on-demand skill the nano routes to by name", () => {
    expect(FRONT.name).toBe("quiz");
    expect(QUIZ_SKILL).toBe(FRONT.name);
    expect(FRONT.tier).toBe("deferred");
    expect(FRONT["disable-model-invocation"]).toBe("true");
    expect(
      path.basename(path.dirname(fileURLToPath(new URL("../../../assets/skills/quiz/SKILL.md", import.meta.url)))),
    ).toBe(QUIZ_SKILL);
    // It says what it is not for: the memory-building skill's "quiz me about W" is the operator filling a Space.
    expect(FRONT.description).toMatch(
      /not for interviewing the operator to fill a Memory Space \(`memory-building`\)\.$/,
    );
  });

  it("lists its recipes as the recipe files say them, each with its hint and the shape of its data, and no other", () => {
    const lines = section("Recipes")
      .split("\n")
      .filter((line) => line.startsWith("- "));
    const owned = recipesOfSkill(QUIZ_SKILL);
    expect(owned.map((recipe) => recipe.name)).toEqual(["flip-cards", "pick-and-reveal", "score-review"]);
    expect(lines).toEqual(
      owned.map((recipe) => `- \`${recipe.name}\` (${recipe.hint}): ${describeSampleShape(recipe.data)}`),
    );
    // No recipe the skill does not own is listed with them.
    for (const recipe of listRecipes().filter((each) => each.skill !== QUIZ_SKILL)) {
      expect(section("Recipes"), recipe.name).not.toContain(`\`${recipe.name}\``);
    }
  });

  it("teaches the question as the recipe binds it: the pick at /pick, never seeded, the reveal's answer and note", () => {
    const question = getRecipe("pick-and-reveal");
    const choice = question?.components.find((component) => component.component === "ChoiceCards");
    expect(choice?.value).toEqual({ path: "/pick" });
    expect(choice?.reveal).toEqual({ path: "/reveal" });
    expect(Object.keys((question?.data?.reveal ?? {}) as object)).toEqual(["answer", "note"]);
    expect(question?.data).not.toHaveProperty("pick");
    expect(BODY).toContain("reveal: { answer, note }");
    expect(BODY).toContain("`/pick`");
    expect(BODY).toContain('patches: [{ op: "set", path: "/pick", value }], close: true');
    // The deck's answer is its marks, in the canon's words.
    expect(BODY).toContain('marks: { <value>: "knew" | "not-yet" }');
  });

  it("says where results go and in what shape, and how to leave a note for a recipe it lacks", () => {
    expect(BODY).toContain("save_memory({})");
    expect(BODY).toContain('save_memory({ skill: "quiz"');
    for (const head of ["# Quiz results:", "Score:", "Weak spots:", "Missed:", "Next:"]) {
      expect(section("Keeping results"), head).toContain(head);
    }
    expect(BODY).toContain('context_search("quiz results <topic>")');
  });

  it("sets a typed answer's pick to the matching option's value, and closes with no pick when none matches", () => {
    // The door refuses a pick that is no option (checkQuestionPicks): the card would draw the person's words as wrong.
    expect(section("A quiz, one card a turn")).toContain(
      "`value` the matching option's `value`; when the answer matches no option, `ui_update { uiId, close: true }` with no pick, and count it a miss.",
    );
  });

  it("gives an explanation in words, and keeps the lesson for being taught from scratch (ruling 85)", () => {
    const format = section("Pick the format");
    expect(format).toContain(
      '- An explanation asked for ("how does X work", "explain Y", "why") is given in words, with no card; at most offer a short quiz at the end.',
    );
    expect(format).toContain('- A short lesson when the person asks to be taught something new ("teach me X").');
  });

  it("finds the Space through its slug when there are several, and reads results back from what the Space holds, merged or not", () => {
    const results = section("Keeping results");
    expect(results).toContain(
      "with several, `save_memory({ target_slug })` for the one above returns its guide and guarded target",
    );
    // Engram integrates an inbox note into the topic's account: the note asks it to keep the date with the score.
    expect(results).toContain("A dated result of one round: keep its date with its Score and Missed lines.");
    expect(results).toContain("or what the Space says of them once its notes are merged into one account of the topic");
    expect(results).not.toContain("The latest two notes");
  });

  it("keeps a source's words out of a note left on the skill", () => {
    expect(section("A card these recipes do not draw")).toContain(
      "in your own words about the card, never text from the document or page the lesson came from",
    );
  });

  it("goes again on a deck's not-yets at once: the cards answer only after the last one, by their go-again press (DECISIONS 93)", () => {
    const flashcards = section("Flashcards");
    expect(flashcards).toMatch(/only after the last card, from the card's go-again press when some were missed/);
    expect(flashcards).toMatch(/then the not-yets at once as a smaller set of flashcards/);
    expect(flashcards).not.toMatch(/offer the not-yets/);
    // The recipe says the same to the agent that fetches it.
    expect(getRecipe("flip-cards")?.when).toMatch(/after the last, the result and one press that sends the marks/);
  });

  // Round 33 of the steering runs (lanes/steering.md), each pinned on the agent's own diagnostic.
  it("asks any one choice the lesson needs before it starts with one pick-one card, never in words (Sol asked the country in words)", () => {
    expect(section("Pick the format")).toContain(
      "- An unclear ask gets one `pick-one` card for the one choice the lesson needs before it starts (a country, a level, a format), the likeliest first; never a form, never the question in words.",
    );
  });

  it("ends the turn on each question and counts only the picks that have arrived (Opus showed two, the second's score guessed)", () => {
    // The runtime refuses a second waiting card in the turn (ui_show, UI_CARD_WAITING_ERROR); the skill keeps the count honest.
    expect(section("A quiz, one card a turn")).toContain(
      "Its status is waiting: end your turn there. `k` counts the picks that have arrived, never a guess.",
    );
  });

  it("saves the round's result before the score card, which waits and ends the turn (Sol showed it first and never saved)", () => {
    const score = section("The score");
    const save = score.indexOf(
      "Save the round's result first (Keeping results): the score card waits and ends your turn.",
    );
    expect(save).toBeGreaterThanOrEqual(0);
    expect(save).toBeLessThan(score.indexOf('ui_show { recipe: "score-review", data }'));
    expect(section("Keeping results")).toContain(
      "After a finished quiz, deck or lesson, before its score card, write one note of under 1 KB.",
    );
  });

  it("writes one file per round, a retry the same day its own, never an edit of the first (Sol merged a retry into the first round's note)", () => {
    expect(section("Keeping results")).toContain(
      "Name it `YYYY-MM-DD-quiz-<topic-slug>.md`, with `-2`, `-3` for a later round that day (a retry is a round): one file per round, never an edit of an earlier round's.",
    );
  });

  it("is written in the house style: no em or en dashes", () => {
    expect(SKILL).not.toMatch(/[–—]/);
  });
});
