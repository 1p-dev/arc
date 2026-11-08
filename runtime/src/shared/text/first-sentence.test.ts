/**
 * Where a sentence ends, for every one-line listing that shows one: a search
 * row's label, a hinted skill's row in the base prompt, an agent's roster line.
 */
import { describe, expect, it } from "vitest";
import { firstSentence, firstSentenceWithin } from "./first-sentence.js";

describe("firstSentence", () => {
  it("ends at the first full stop, question or exclamation mark followed by a space or the end", () => {
    expect(firstSentence("Connect a bot. Load when asked.")).toBe("Connect a bot.");
    expect(firstSentence("Is it down? Check the status.")).toBe("Is it down?");
    expect(firstSentence("Reads SKILL.md files and v1.2 notes")).toBe("Reads SKILL.md files and v1.2 notes");
  });

  it("does not end at an abbreviation or an initial", () => {
    expect(firstSentence("When to use a job vs. a flow, e.g. a report. Then more.")).toBe(
      "When to use a job vs. a flow, e.g. a report.",
    );
    expect(firstSentence("Handles U.S. tax filings. Then more.")).toBe("Handles U.S. tax filings.");
  });

  it("collapses whitespace, and is empty for empty text", () => {
    expect(firstSentence("  One\n  line.\n\nTwo.")).toBe("One line.");
    expect(firstSentence("")).toBe("");
  });
});

describe("firstSentenceWithin", () => {
  it("returns a first sentence that fits whole", () => {
    expect(firstSentenceWithin("Short. Longer second sentence.", 20)).toBe("Short.");
  });

  it("caps a longer one at a word, the ellipsis counted in the limit", () => {
    const capped = firstSentenceWithin(`${"word ".repeat(60)}end.`, 50);
    expect(capped.length).toBeLessThanOrEqual(50);
    expect(capped).toMatch(/^word( word)*\.\.\.$/);
  });

  it("never splits a surrogate pair", () => {
    const capped = firstSentenceWithin(`${"x".repeat(8)}🔨${"y".repeat(20)}`, 12);
    expect(capped).toBe(`${"x".repeat(8)}...`);
  });
});
