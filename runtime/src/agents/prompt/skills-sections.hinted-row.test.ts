/**
 * A hinted skill's row in the base prompt shows its description's first
 * sentence, capped. The description is the skill's one text, written whole for
 * the search's judge (up to `SKILL_DESCRIPTION_MAX_CHARS`), and the hinted
 * table is paid for on every turn, so the row must not grow with it.
 */
import { describe, expect, it } from "vitest";
import { SKILL_DESCRIPTION_MAX_CHARS } from "../skills/skill-description-limit.js";
import { HINTED_SKILL_ROW_MAX_CHARS, buildHintedSection } from "./skills-sections.js";

const row = (description: string) =>
  buildHintedSection([{ name: "demo", description, path: "/skills/demo/SKILL.md" }])
    .split("\n")
    .at(-1);

describe("a hinted skill's row", () => {
  it("shows the description's first sentence only", () => {
    expect(row("Connect a Telegram bot. For a brief about Telegram setup; not for email.")).toBe(
      "| demo | Connect a Telegram bot. |",
    );
  });

  it("keeps an abbreviation inside the sentence", () => {
    expect(row("When to use a job vs. a flow. Then the rest.")).toBe("| demo | When to use a job vs. a flow. |");
  });

  it("caps a long first sentence, so a description at the judge's limit stays a short row", () => {
    const text = row(`${"word ".repeat(SKILL_DESCRIPTION_MAX_CHARS / 5 - 1)}end.`)!;
    expect(text.length).toBeLessThanOrEqual("| demo |  |".length + HINTED_SKILL_ROW_MAX_CHARS);
    expect(text).toMatch(/\.\.\. \|$/);
  });

  it("shows a dash for a skill with no description", () => {
    expect(row("")).toBe("| demo | — |");
  });
});
