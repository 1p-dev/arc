/**
 * The `gmail-send` skill (`assets/skills/gmail-send/SKILL.md`) against the email draft card it teaches. The recipe
 * belongs to the skill (`Recipe.skill`), so the nano's Recipes line does not list it and the base prompt does not
 * grow; the skill lists it in its own text. Its Recipes lines are pinned to the recipe files, and the fields the
 * answer carries to the recipe's own bindings.
 *
 * When this fails, the skill is what is wrong: change the skill to match the recipe, never the other way round.
 */
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { LIMITS } from "../../canon/a2ui-chat-catalogue.mjs";
import { parseFrontmatterBlock } from "../../markdown/frontmatter.js";
import { composeUiResponseText, parseUiResponseMarkers } from "../../ui-cards/compose.js";
import { describeSampleShape } from "../../ui-cards/recipes/fill.js";
import { getRecipe, listRecipes, recipeHints, recipesOfSkill } from "../../ui-cards/recipes/index.js";

const SKILL_NAME = "gmail-send";
const SKILL = fs.readFileSync(
  fileURLToPath(new URL(`../../../assets/skills/${SKILL_NAME}/SKILL.md`, import.meta.url)),
  "utf8",
);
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

describe("the gmail-send skill's email draft", () => {
  it("is the skill the recipe names", () => {
    expect(FRONT.name).toBe(SKILL_NAME);
    expect(getRecipe("email-draft")?.skill).toBe(SKILL_NAME);
  });

  it("lists its recipes as the recipe files say them, each with its hint and the shape of its data, and no other", () => {
    const lines = section("Recipes")
      .split("\n")
      .filter((line) => line.startsWith("- `"));
    const owned = recipesOfSkill(SKILL_NAME);
    expect(owned.map((recipe) => recipe.name)).toEqual(["email-draft"]);
    expect(lines).toEqual(
      owned.map((recipe) => `- \`${recipe.name}\` (${recipe.hint}): ${describeSampleShape(recipe.data)}`),
    );
    for (const recipe of listRecipes().filter((each) => each.skill !== SKILL_NAME)) {
      expect(section("Recipes"), recipe.name).not.toContain(`\`${recipe.name}\``);
    }
  });

  it("is not in the nano's Recipes line, so the base prompt does not grow", () => {
    expect(recipeHints().map((recipe) => recipe.name)).not.toContain("email-draft");
  });

  it("names the answer's fields as the recipe binds them, and its two answers", () => {
    const recipe = getRecipe("email-draft");
    expect(recipe?.finalActions).toEqual(["send", "revise"]);
    const bound = (recipe?.components ?? [])
      .map((component) => (component as { value?: { path?: string } }).value?.path)
      .filter((value): value is string => typeof value === "string");
    expect(bound).toEqual(["/to", "/cc", "/bcc", "/subject", "/body"]);
    const recipes = section("Recipes");
    for (const pointer of bound) {
      expect(recipes, pointer).toContain(`\`${pointer.slice(1)}\``);
    }
    for (const action of recipe?.finalActions ?? []) {
      expect(recipes, action).toContain(`- **${action}**:`);
    }
  });

  it("sends from the marker's values, because the readable lines flatten the body's line breaks and the address brackets", () => {
    const recipe = getRecipe("email-draft");
    const values = recipe?.data as Record<string, string>;
    expect(values.body).toContain("\n");
    expect(values.to).toMatch(/<[^>]+>/);
    const { text } = composeUiResponseText({
      card: { uiId: "ui_aaaaaaaaaaaaaaaaaaaa", title: recipe?.title ?? "" },
      action: "send",
      round: 1,
      revision: 1,
      values,
    });
    // What the answer's key: value lines say is not what was typed.
    const lines = text.split("\n\n<!--")[0]?.split("\n") ?? [];
    expect(lines).not.toContain(`to: ${values.to}`);
    expect(lines.some((line) => line.startsWith("body: ") && line.length > 6)).toBe(true);
    expect(lines.filter((line) => line.startsWith("body: "))).toHaveLength(1);
    // The marker carries it exactly, and the skill says to read it there.
    const [marker] = parseUiResponseMarkers(text);
    expect(marker?.body.values).toEqual(values);
    expect(section("Recipes")).toContain("`ui_response` marker");
    expect(section("Recipes")).toContain("marker's `values`");
  });

  it("names the card's body limit, the per-field cap a press is held to", () => {
    expect(section("Recipes")).toContain(`up to ${LIMITS.maxTextChars.toLocaleString("en-GB")} characters`);
  });
});
