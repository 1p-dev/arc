import { describe, expect, it } from "vitest";
import { CHOICE_LABEL_CHARS, questionChoices, shownChoices } from "./question-choices";

// Frank, 26 Nov 2026: the recommended answer as a button, and "make sure the buttons are simple and properly organized".
describe("a question's buttons, in the one order every surface draws them", () => {
  const answers = (choices: ReturnType<typeof questionChoices>) => choices.map((choice) => [choice.answer, choice.recommended]);

  it("puts the recommended option first, once, and the others in the asker's order", () => {
    expect(answers(questionChoices(["Ship", "Hold", "Wait"], "Wait"))).toEqual([
      ["Wait", true],
      ["Ship", false],
      ["Hold", false],
    ]);
  });

  it("matches a recommendation to an option in any case, and answers with the option's own text", () => {
    expect(answers(questionChoices(["Ship it", "Hold"], " ship IT "))).toEqual([
      ["Ship it", true],
      ["Hold", false],
    ]);
  });

  it("makes a recommendation that is none of the options a choice of its own, first", () => {
    expect(answers(questionChoices(["Ship", "Hold"], "Ship after the standup"))).toEqual([
      ["Ship after the standup", true],
      ["Ship", false],
      ["Hold", false],
    ]);
    expect(answers(questionChoices([], "Ship"))).toEqual([["Ship", true]]);
  });

  it("keeps the options as they are with no recommendation, and drops blanks, repeats and what is not text", () => {
    expect(answers(questionChoices(["Ship", "", "Ship", 3, "  ", "Hold"], null))).toEqual([
      ["Ship", false],
      ["Hold", false],
    ]);
    expect(questionChoices(undefined, undefined)).toEqual([]);
  });

  it("cuts a long label with an ellipsis and says so, and still answers with the whole text", () => {
    const long = "Merge it, then tell the UI manager to start on the next task";
    const [choice] = questionChoices([long]);
    expect(Array.from(choice.label).length).toBe(CHOICE_LABEL_CHARS);
    expect(choice.label.endsWith("…")).toBe(true);
    expect([choice.cut, choice.answer]).toEqual([true, long]);
    expect(questionChoices(["Ship"])[0]).toMatchObject({ label: "Ship", cut: false });
  });

  it("shows up to four, else three and a count of the rest, with the recommended one always shown", () => {
    const four = questionChoices(["a", "b", "c", "d"]);
    expect(shownChoices(four, false)).toMatchObject({ folded: 0 });
    expect(shownChoices(four, false).shown).toHaveLength(4);
    const seven = questionChoices(["a", "b", "c", "d", "e", "f", "g"], "g");
    const folded = shownChoices(seven, false);
    expect([folded.shown.map((choice) => choice.answer), folded.folded]).toEqual([["g", "a", "b"], 4]);
    expect(shownChoices(seven, true)).toMatchObject({ folded: 0 });
    expect(shownChoices(seven, true).shown).toHaveLength(7);
  });
});
