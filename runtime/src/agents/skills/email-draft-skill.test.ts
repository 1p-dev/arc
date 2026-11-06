/**
 * The `email-draft` skill (`assets/skill-data/email-draft/SKILL.md`), the child of `email-send` that teaches the
 * email draft card. It sits in skill-data, so search never lists it: an agent reaches it through `email-send`,
 * which sets when the card is shown. The recipe belongs to it (`Recipe.skill`), so the nano's Recipes line does not
 * list it and the base prompt does not grow. Its Recipes lines are pinned to the recipe files, and the fields the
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
import { describeSampleShape, fillRecipe } from "../../ui-cards/recipes/fill.js";
import { getRecipe, listRecipes, recipeHints, recipesOfSkill } from "../../ui-cards/recipes/index.js";

const SKILL_NAME = "email-draft";
const PARENT = "email-send";
const asset = (dir: string, name: string) =>
  fileURLToPath(new URL(`../../../assets/${dir}/${name}/SKILL.md`, import.meta.url));
const SKILL = fs.readFileSync(asset("skill-data", SKILL_NAME), "utf8");
const PARENT_SKILL = fs.readFileSync(asset("skills", PARENT), "utf8");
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

describe("the email-draft skill", () => {
  it("is the skill the recipe names, a child of email-send that search does not list", () => {
    expect(FRONT.name).toBe(SKILL_NAME);
    expect(getRecipe("email-draft")?.skill).toBe(SKILL_NAME);
    expect(FRONT.parent).toBe(PARENT);
    expect(FRONT.tier).toBe("deferred");
    expect(FRONT["disable-model-invocation"]).toBe("true");
    expect(fs.existsSync(asset("skills", SKILL_NAME))).toBe(false);
  });

  it("is reached from email-send, which says when the card is shown and names it", () => {
    expect(PARENT_SKILL).toContain("## Show the draft first");
    expect(PARENT_SKILL).toContain(`Load \`${SKILL_NAME}\``);
    // Every email written or changed in the web chat opens as the card, in a tab, unless the operator says otherwise.
    expect(PARENT_SKILL).toContain(
      "every email you write or change opens as the email draft card in a tab beside the chat",
    );
    expect(PARENT_SKILL).toContain("Do otherwise only when the operator says so");
    // The card's own teaching lives in the child alone.
    expect(PARENT_SKILL).not.toContain("ui_response");
    expect(PARENT_SKILL).not.toContain("## Recipes");
  });

  it("names the card's buttons as the card labels them", () => {
    const labels = (getRecipe("email-draft")?.components ?? [])
      .filter((component) => component.component === "Button")
      .map((component) => (component as { label?: string }).label);
    expect(labels).toEqual(["Ask for changes", "Send"]);
    for (const label of labels) {
      expect(section("Recipes"), label).toContain(`**${label}**`);
    }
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
    expect(bound).toEqual(["/to", "/cc", "/bcc", "/subject", "/body", "/attachments/kept"]);
    const recipes = section("Recipes");
    for (const pointer of bound) {
      expect(recipes, pointer).toContain(`\`${pointer.slice(1)}\``);
    }
    for (const action of recipe?.finalActions ?? []) {
      expect(recipes, action).toMatch(new RegExp(`^- \\*\\*${action}\\*\\*[ :]`, "m"));
    }
  });

  it("sends from the marker's values, because the readable lines flatten the body's line breaks and the address brackets", () => {
    const recipe = getRecipe("email-draft");
    const data = recipe?.data as Record<string, string>;
    // A press carries each bound field by its pointer, the kept files as a list.
    const values = { to: data.to, cc: data.cc, bcc: data.bcc, subject: data.subject, body: data.body };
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

  it("opens the draft in a tab beside the chat, and a changed draft in the same tab", () => {
    expect(section("Recipes")).toContain('placement: "tab"');
    expect(section("Recipes")).toMatch(/^- \*\*revise\*\*.*`tabId`/m);
  });

  it("fills with the files it offers, and with none", () => {
    const recipe = getRecipe("email-draft");
    expect(recipe).toBeDefined();
    const sample = recipe?.data as Record<string, unknown>;
    expect(fillRecipe(recipe!, { recipe: "email-draft", title: "Email to Frank", data: sample }).ok).toBe(true);
    const none = { ...sample, attachments: { offered: [], kept: [] } };
    expect(fillRecipe(recipe!, { recipe: "email-draft", title: "Email to Frank", data: none }).ok).toBe(true);
  });

  it("tells the agent which files the operator removed, and the skill says those do not go", () => {
    const { text } = composeUiResponseText({
      card: { uiId: "ui_aaaaaaaaaaaaaaaaaaaa", title: "Email to Frank" },
      action: "send",
      round: 1,
      revision: 1,
      values: { "attachments/kept": ["outbox/notes.txt"] },
      files: { "attachments/kept": ["outbox/quarterly-numbers.pdf", "outbox/notes.txt"] },
    });
    expect(text).toContain('attachments/kept removed: ["outbox/quarterly-numbers.pdf"]');
    const [marker] = parseUiResponseMarkers(text);
    expect(marker?.body.values).toEqual({ "attachments/kept": ["outbox/notes.txt"] });
    expect(section("Recipes")).toContain("attach exactly the paths in `attachments/kept`");
    expect(section("Recipes")).toContain("name the files the operator removed, which do not go");
  });

  it("names the card's body limit, the per-field cap a press is held to", () => {
    expect(section("Recipes")).toContain(`up to ${LIMITS.maxTextChars.toLocaleString("en-GB")} characters`);
  });
});
