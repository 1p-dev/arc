/**
 * The chat's eager copies of two canon readings (DECISIONS 88, chat/quiz.ts), held to the canon's own over the same
 * inputs: a question whose answer has been shown, which the answered tag offers no change of mind for, and a deck's
 * marks, which the answer chip counts. A copy exists because the canon is not in the chat's first load
 * (host/eager-graph.test.ts); a change to either reading fails here until the other follows.
 */
import { describe, expect, it } from "vitest";
import { choiceRevealed, readDeckMarks } from "../host/canon";
import { deckMarkCounts, questionRevealed } from "./quiz";

const choice = (props: Record<string, unknown>) => ({
  components: [{ id: "root", component: "ChoiceCards", options: [{ value: "a", title: "A" }], value: { path: "/pick" }, action: { event: { name: "answer" } }, ...props }],
});

describe("the chat's reading of a question whose answer has been shown", () => {
  const cards = [
    choice({ reveal: { answer: "a" } }),
    choice({ reveal: { answer: ["a", "b"], note: "n" } }),
    choice({ reveal: { path: "/reveal" } }),
    choice({ reveal: { path: "reveal" } }),
    choice({ reveal: { answer: "" } }),
    choice({ reveal: { answer: [] } }),
    choice({ reveal: { answer: [1] } }),
    choice({ reveal: "a" }),
    choice({ reveal: undefined }),
    choice({ reveal: { answer: "a" }, action: undefined }),
    choice({ reveal: { answer: "a" }, value: { path: "pick" } }),
    choice({ reveal: { answer: "a" }, value: "a" }),
    { components: [{ id: "root", component: "ChoicePicker", reveal: { answer: "a" }, value: { path: "/pick" }, action: { event: { name: "go" } } }] },
    { components: [] },
    {},
    null,
  ];
  const data = [{}, { pick: "a" }, { pick: "" }, { pick: ["a"] }, { pick: [] }, { pick: [""] }, { pick: 3 }, { pick: "a", reveal: { answer: "a" } }, { pick: ["b"], reveal: { answer: [] } }, { reveal: { answer: "a" } }];

  it("agrees with the canon's choiceRevealed on every card and data model", () => {
    for (const card of cards) {
      for (const model of data) {
        expect(questionRevealed(card as never, model), JSON.stringify([card, model])).toBe(choiceRevealed(card, model));
      }
    }
    // The matrix holds both answers.
    expect(cards.some((card) => data.some((model) => choiceRevealed(card, model)))).toBe(true);
  });
});

describe("the chat's count of a deck's marks", () => {
  it("counts exactly what the canon's readDeckMarks reads, and nothing else", () => {
    const values = [
      { a: "knew", b: "not-yet", c: "knew" },
      { a: "knew" },
      {},
      { a: "maybe" },
      { a: 1 },
      JSON.parse('{ "__proto__": "knew" }'),
      { constructor: "knew" },
      ["knew"],
      "knew",
      null,
      undefined,
      { source: "vault", ref: "x" },
    ];
    for (const value of values) {
      const marks = readDeckMarks(value);
      const expected = marks ? { knew: Object.values(marks).filter((mark) => mark === "knew").length, notYet: Object.values(marks).filter((mark) => mark === "not-yet").length } : null;
      expect(deckMarkCounts(value), JSON.stringify(value)).toEqual(expected);
    }
  });
});
