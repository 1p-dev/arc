import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * #752: a voice note reaches the agent as a machine transcript, transcribed in
 * the language on the operator's card, which only an agent sets. The two skills
 * that say so are what the agent acts on, so their wording is pinned here.
 */
const attachment = readFileSync(join(__dirname, "../../runtime/assets/skills/attachment/SKILL.md"), "utf-8");
const operatorNotes = readFileSync(
  join(__dirname, "../../runtime/assets/skills/operator-notes/SKILL.md"),
  "utf-8",
);

describe("the attachment skill on a voice recording", () => {
  it("says the text is a machine transcript that can be wrong, and to ask when it sounds off", () => {
    expect(attachment).not.toContain("Treat the transcript as the user's request.");
    expect(attachment).toContain("is a machine transcript of the user's request");
    expect(attachment).toContain('drop a "not"');
    expect(attachment).toContain("when a word or instruction sounds off");
    expect(attachment).toContain("ask before you act on it");
  });
});

describe("the operator-notes skill on the operator's language", () => {
  it("offers set_language with the code form it takes", () => {
    expect(operatorNotes).toContain("- `set_language`: `language`, a two-letter ISO 639-1 code such as `en` or `mt`.");
    expect(operatorNotes).toMatch(/^description: ".*their language.*"$/m);
  });

  it("sets it from the language actually spoken together, and never from one message in another", () => {
    expect(operatorNotes).toContain("## The language");
    expect(operatorNotes).toContain("Set it from the language you and the operator actually speak together");
    expect(operatorNotes).toContain("change it only when they have switched to another language for good");
    expect(operatorNotes).toContain("never because of one message, a quote or a name in another language");
  });
});
