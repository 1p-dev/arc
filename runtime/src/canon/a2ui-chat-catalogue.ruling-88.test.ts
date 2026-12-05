import { describe, expect, it } from "vitest";
import {
  checkBoundLists,
  checkQuestionPicks,
  checkRenderedNodes,
  checkUnpickedQuestions,
  choiceRevealed,
  COMPONENT_NAMES,
  COMPONENTS,
  countRenderedNodes,
  DECK_MARKS,
  LIMITS,
  readChoiceReveal,
  readDeckMarks,
  validateCardStructure,
} from "./a2ui-chat-catalogue.mjs";

/**
 * Teaching in a quiz skill (DECISIONS 88, lane cards-quiz): the two canon additions a lesson needs, and nothing else.
 * A choice carries a reveal (the right option's value and a note), drawn once the person picks; a deck face carries a
 * back, turned over by a press, and a deck that turns over is marked card by card, knew it or not yet. Each rule with a
 * card that is stored and a wrong use refused at its JSON pointer with a hint, written in the card and bound to the
 * data alike.
 */

type Component = Record<string, unknown> & { id: string; component: string };

const OPTIONS = [
  { value: "dubrovnik", title: "Dubrovnik" },
  { value: "kotor", title: "Kotor" },
  { value: "valletta", title: "Valletta" },
];
const VALUES = "one of: dubrovnik, kotor, valletta";
const ANSWER = { event: { name: "answer" } };

/** A one-tap question with a literal reveal over literal options, the pick bound to /pick. */
const question = (props: Record<string, unknown> = {}, data?: Record<string, unknown>) => ({
  components: [
    {
      id: "root",
      component: "ChoiceCards",
      options: OPTIONS,
      value: { path: "/pick" },
      reveal: { answer: "valletta", note: "The Grand Harbour." },
      variant: "mutuallyExclusive",
      columns: 1,
      autoSubmit: true,
      action: ANSWER,
      ...props,
    },
  ],
  ...(data ? { data } : {}),
});

/** The flip-cards deck: a face and a back per card over /cards, marked into /marks, Done raising the action. */
const deck = (props: Record<string, unknown> = {}, more: Component[] = []) => ({
  components: [
    {
      id: "root",
      component: "CardStack",
      children: { componentId: "front", path: "/cards" },
      back: { componentId: "back", path: "/cards" },
      value: { path: "/marks" },
      action: { event: { name: "done" } },
      ...props,
    },
    { id: "front", component: "Text", text: { path: "front" } },
    { id: "back", component: "Text", text: { path: "back" } },
    ...more,
  ],
});

function stored(input: unknown): Component {
  const result = validateCardStructure(input);
  expect(result.ok, JSON.stringify(result, null, 1)).toBe(true);
  if (!result.ok) {
    throw new Error("unreachable");
  }
  return result.card.components[0] as Component;
}

function refusal(input: unknown) {
  const result = validateCardStructure(input);
  expect(result.ok, JSON.stringify(result)).toBe(false);
  if (result.ok) {
    throw new Error("unreachable");
  }
  return result.errors[0];
}

const reveal = (value: unknown) => refusal(question({ reveal: value }));

describe("the canon entries", () => {
  it("adds a reveal to a choice, a back to a deck and a record of marks to a deck's value, and no component", () => {
    expect(COMPONENTS.ChoiceCards.props.reveal).toEqual({ kind: "object", bindable: true });
    expect(COMPONENTS.CardStack.props.back).toEqual({ kind: "children" });
    expect(COMPONENTS.CardStack.props.value).toEqual({ kind: "object", bindable: true });
    expect(COMPONENTS.CardStack.props.value).not.toHaveProperty("max");
    // 34 after the quiz lane, Chart after it (DECISIONS 92), and OrgChart/Flow/Timeline/Meter under D-1204.
    expect(COMPONENT_NAMES).toHaveLength(39);
    expect(DECK_MARKS).toEqual(["knew", "not-yet"]);
    expect(Object.isFrozen(DECK_MARKS)).toBe(true);
  });
});

describe("ChoiceCards.reveal: written in the card", () => {
  it("stores a question with its reveal as written", () => {
    const input = question();
    expect(stored(input)).toEqual(input.components[0]);
    expect(stored(question({ reveal: { answer: "kotor" } })).reveal).toEqual({ answer: "kotor" });
  });

  it("fixes the two slips silently (ruling 16): a one-item list on one pick, a lone answer on a multi-pick", () => {
    expect(stored(question({ reveal: { answer: ["valletta"], note: "n" } })).reveal).toEqual({
      answer: "valletta",
      note: "n",
    });
    expect(stored(question({ variant: undefined, reveal: { answer: ["kotor"] } })).reveal).toEqual({ answer: "kotor" });
    const multi = stored(
      question({ variant: "multipleSelection", autoSubmit: undefined, reveal: { answer: "kotor" } }),
    );
    expect(multi.reveal).toEqual({ answer: ["kotor"] });
    expect(
      stored(
        question({ variant: "multipleSelection", autoSubmit: undefined, reveal: { answer: ["kotor", "valletta"] } }),
      ).reveal,
    ).toEqual({
      answer: ["kotor", "valletta"],
    });
    // Stored once, it validates the same again.
    expect(stored({ components: [multi] })).toEqual(multi);
  });

  it("refuses an answer that is no option's value, at the answer, with the values as the hint", () => {
    expect(reveal({ answer: "rhodes" })).toMatchObject({
      path: "/components/0/reveal/answer",
      message: '"rhodes" is not one of the options',
      hint: VALUES,
    });
    expect(
      refusal(
        question({ variant: "multipleSelection", autoSubmit: undefined, reveal: { answer: ["kotor", "rhodes"] } }),
      ),
    ).toMatchObject({
      path: "/components/0/reveal/answer/1",
      hint: VALUES,
    });
  });

  it("refuses an answer it cannot read: empty, past the caps, twice, an object", () => {
    expect(reveal({ answer: [] })).toMatchObject({
      path: "/components/0/reveal/answer",
      message: "between 1 and 12 answers (got 0)",
    });
    expect(reveal({ answer: "" })).toMatchObject({
      path: "/components/0/reveal/answer",
      message: "an answer is the right option's value, never empty",
    });
    expect(reveal({ answer: "x".repeat(LIMITS.maxLabelChars + 1) })).toMatchObject({
      path: "/components/0/reveal/answer",
      message: `at most ${LIMITS.maxLabelChars} characters (got ${LIMITS.maxLabelChars + 1})`,
    });
    expect(reveal({ answer: Array.from({ length: 13 }, (_, i) => `a${i}`) })).toMatchObject({
      message: "between 1 and 12 answers (got 13)",
    });
    expect(
      refusal(
        question({ variant: "multipleSelection", autoSubmit: undefined, reveal: { answer: ["kotor", "kotor"] } }),
      ),
    ).toMatchObject({
      path: "/components/0/reveal/answer/1",
      message: '"kotor" is given twice',
    });
    expect(reveal({ answer: { value: "kotor" } })).toMatchObject({
      path: "/components/0/reveal/answer",
      message: "an answer is the right option's value, or a list of them with multipleSelection",
    });
    expect(reveal({ answer: 3 })).toMatchObject({ path: "/components/0/reveal/answer" });
    expect(reveal({ note: "no answer" })).toMatchObject({
      path: "/components/0/reveal/answer",
      message: "a reveal needs answer: the right option's value",
    });
  });

  it("refuses a note over 400 characters or with control characters", () => {
    expect(reveal({ answer: "kotor", note: "x".repeat(LIMITS.maxFieldLabelChars + 1) })).toMatchObject({
      path: "/components/0/reveal/note",
      message: `at most ${LIMITS.maxFieldLabelChars} characters (got ${LIMITS.maxFieldLabelChars + 1})`,
    });
    expect(
      stored(question({ reveal: { answer: "kotor", note: "x".repeat(LIMITS.maxFieldLabelChars) } })).reveal,
    ).toMatchObject({ answer: "kotor" });
    expect(reveal({ answer: "kotor", note: "bell\u0007" })).toMatchObject({
      path: "/components/0/reveal/note",
      message: "control characters are not allowed",
    });
    expect(reveal({ answer: "kotor", note: 7 })).toMatchObject({
      path: "/components/0/reveal/note",
      message: "expected a string",
    });
  });

  it("refuses a key a reveal does not have, with the nearest, and the prototype's keys", () => {
    expect(reveal({ answer: "kotor", nots: "n" })).toMatchObject({
      path: "/components/0/reveal/nots",
      message: "a reveal has no nots",
      hint: "did you mean note?",
    });
    expect(reveal({ answer: "kotor", why: "n" })).toMatchObject({
      path: "/components/0/reveal/why",
      hint: "a reveal is { answer, note? }",
    });
    for (const key of ["__proto__", "constructor", "prototype"]) {
      const value = JSON.parse(`{ "answer": "kotor", "${key}": { "polluted": true } }`);
      expect(reveal(value), key).toMatchObject({
        path: `/components/0/reveal/${key}`,
        message: `${key} is not a reveal field`,
      });
    }
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it("refuses a binding or a call inside a reveal: the whole reveal binds", () => {
    expect(reveal({ answer: { path: "/answer" } })).toMatchObject({
      path: "/components/0/reveal/answer",
      message: "bind the whole reveal",
      hint: '"reveal": { "path": "/reveal" }',
    });
    expect(reveal({ answer: "kotor", note: { call: "formatString", args: { value: "x" } } })).toMatchObject({
      path: "/components/0/reveal/note",
      message: "bind the whole reveal",
    });
    expect(reveal("valletta")).toMatchObject({
      path: "/components/0/reveal",
      message: "a reveal is { answer, note? }: the right option's value and one line on why",
    });
  });

  it("refuses a reveal on a choice that answers nothing, under a table's columns, with a detail, or with its pick written", () => {
    expect(refusal(question({ action: undefined, autoSubmit: undefined }))).toMatchObject({
      path: "/components/0/reveal",
      message: "a reveal follows an answer: give the choice an action",
    });
    expect(refusal(question({ layout: "columns", columns: 4, autoSubmit: undefined }))).toMatchObject({
      path: "/components/0/layout",
    });
    expect(
      refusal({
        components: [
          { ...question({ autoSubmit: undefined, detail: { componentId: "more", path: "/rows" } }).components[0] },
          { id: "more", component: "Text", text: { path: "note" } },
        ],
      }),
    ).toMatchObject({ path: "/components/0/detail" });
    for (const value of ["valletta", undefined]) {
      expect(refusal(question({ value })), String(value)).toMatchObject({
        path: "/components/0/value",
        message: "the pick a reveal is measured against is the person's: bind value",
        hint: '"value": { "path": "/pick" }',
      });
    }
  });

  it("refuses two answers on one pick", () => {
    expect(reveal({ answer: ["kotor", "valletta"] })).toMatchObject({
      path: "/components/0/reveal/answer",
      message: "one pick has one right answer; several right need variant multipleSelection",
    });
  });

  it("refuses a question whose pick the data already holds, and takes one unpicked or empty", () => {
    expect(refusal(question({}, { pick: "kotor" }))).toMatchObject({
      path: "/data/pick",
      message: "a question starts unpicked: leave /pick out of the data",
    });
    expect(refusal(question({}, { pick: ["kotor"] }))).toMatchObject({ path: "/data/pick" });
    for (const pick of [undefined, "", []]) {
      expect(
        stored(question({}, pick === undefined ? { other: 1 } : { pick })).reveal,
        JSON.stringify(pick),
      ).toBeDefined();
    }
    // The same rule for the door, which validates the structure and the data apart.
    const card = stored(question());
    expect(checkUnpickedQuestions({ components: [card] }, { pick: "kotor" })).toMatchObject({
      ok: false,
      errors: [{ path: "/data/pick" }],
    });
    expect(checkUnpickedQuestions({ components: [card] }, {})).toEqual({ ok: true });
    // A choice with no reveal starts as the agent seeds it.
    expect(checkUnpickedQuestions({ components: [{ ...card, reveal: undefined }] }, { pick: "kotor" })).toEqual({
      ok: true,
    });
    // ui_update may still set the pick: the lists check knows nothing of it.
    expect(checkBoundLists({ components: [card] }, { pick: "kotor" })).toEqual({ ok: true });
  });
});

describe("ChoiceCards.reveal: bound to the data", () => {
  const bound = (props: Record<string, unknown> = {}) => [
    { ...question().components[0], options: { path: "/options" }, reveal: { path: "/reveal" }, ...props } as Component,
  ];

  it("stores a bound reveal over bound options, and the lists check takes its data", () => {
    const components = bound();
    expect(
      stored({ components, data: { options: OPTIONS, reveal: { answer: "valletta", note: "n" } } }).reveal,
    ).toEqual({ path: "/reveal" });
    expect(checkBoundLists({ components }, { options: OPTIONS, reveal: { answer: "kotor" } })).toEqual({ ok: true });
    // Not there yet: nothing to check.
    expect(checkBoundLists({ components }, { options: OPTIONS })).toEqual({ ok: true });
  });

  it("refuses an answer no option has, at the answer in the data, with the values", () => {
    expect(checkBoundLists({ components: bound() }, { options: OPTIONS, reveal: { answer: "rhodes" } })).toEqual({
      ok: false,
      errors: [{ path: "/data/reveal/answer", message: '"rhodes" is not one of the options', hint: VALUES }],
    });
    // At ui_show the data is held the same way.
    expect(refusal({ components: bound(), data: { options: OPTIONS, reveal: { answer: "rhodes" } } })).toMatchObject({
      path: "/data/reveal/answer",
    });
  });

  it("refuses a reveal in the data it cannot read, at its pointer", () => {
    const at = (value: unknown) => checkBoundLists({ components: bound() }, { options: OPTIONS, reveal: value });
    expect(at({ answer: "kotor", why: "x" })).toMatchObject({
      ok: false,
      errors: [{ path: "/data/reveal/why", message: "a reveal has no why" }],
    });
    expect(at("kotor")).toMatchObject({ ok: false, errors: [{ path: "/data/reveal" }] });
    expect(at({ answer: [] })).toMatchObject({ ok: false, errors: [{ path: "/data/reveal/answer" }] });
    expect(at({ answer: ["kotor", "valletta"] })).toMatchObject({
      ok: false,
      errors: [
        {
          path: "/data/reveal/answer",
          message: "one pick has one right answer; several right need variant multipleSelection",
        },
      ],
    });
    expect(
      checkBoundLists(
        { components: bound({ variant: "multipleSelection", autoSubmit: undefined }) },
        { options: OPTIONS, reveal: { answer: ["kotor", "valletta"] } },
      ),
    ).toEqual({
      ok: true,
    });
  });

  it("holds a literal reveal to bound options, and a bound reveal to literal ones", () => {
    const literalReveal = bound({ reveal: { answer: "valletta" } });
    expect(checkBoundLists({ components: literalReveal }, { options: OPTIONS })).toEqual({ ok: true });
    expect(checkBoundLists({ components: literalReveal }, { options: OPTIONS.slice(0, 2) })).toEqual({
      ok: false,
      errors: [
        {
          path: "/data/options",
          message: 'no option has the value "valletta", the reveal\'s answer',
          hint: "one of: dubrovnik, kotor",
        },
      ],
    });
    const boundReveal = bound({ options: OPTIONS });
    expect(checkBoundLists({ components: boundReveal }, { reveal: { answer: "kotor" } })).toEqual({ ok: true });
    expect(checkBoundLists({ components: boundReveal }, { reveal: { answer: "split" } })).toMatchObject({
      ok: false,
      errors: [{ path: "/data/reveal/answer", hint: VALUES }],
    });
  });

  it("reads a question under a template item in its own scope", () => {
    const components: Component[] = [
      { id: "root", component: "Column", children: { componentId: "q", path: "/questions" } },
      {
        id: "q",
        component: "ChoiceCards",
        options: { path: "options" },
        reveal: { path: "reveal" },
        value: { path: "pick" },
        action: ANSWER,
      },
    ];
    const questions = [
      { options: OPTIONS, reveal: { answer: "kotor" } },
      { options: OPTIONS, reveal: { answer: "zadar" } },
    ];
    expect(checkBoundLists({ components }, { questions })).toEqual({
      ok: false,
      errors: [{ path: "/data/questions/1/reveal/answer", message: '"zadar" is not one of the options', hint: VALUES }],
    });
  });
});

describe("reading a reveal", () => {
  it("reads right, wrong and nothing picked, from a string (the web) or a list (a channel)", () => {
    const literal = { answer: "valletta", note: "The Grand Harbour." };
    expect(readChoiceReveal(literal, "valletta")).toEqual({
      answer: ["valletta"],
      note: "The Grand Harbour.",
      picked: ["valletta"],
      verdict: "right",
    });
    expect(readChoiceReveal(literal, ["kotor"])).toEqual({
      answer: ["valletta"],
      note: "The Grand Harbour.",
      picked: ["kotor"],
      verdict: "wrong",
    });
    expect(readChoiceReveal({ answer: "valletta" }, undefined)).toEqual({
      answer: ["valletta"],
      picked: [],
      verdict: "none",
    });
    expect(readChoiceReveal({ answer: "valletta" }, "")).toMatchObject({ verdict: "none" });
    expect(readChoiceReveal({ answer: "valletta" }, [])).toMatchObject({ verdict: "none" });
  });

  it("reads several right as a set: the same picks in any order are right, one short or one more is wrong", () => {
    const multi = { answer: ["kotor", "valletta"] };
    expect(readChoiceReveal(multi, ["valletta", "kotor"])).toMatchObject({ verdict: "right" });
    expect(readChoiceReveal(multi, ["kotor"])).toMatchObject({ verdict: "wrong" });
    expect(readChoiceReveal(multi, ["kotor", "valletta", "rhodes"])).toMatchObject({ verdict: "wrong" });
  });

  it("is null for a reveal it cannot read", () => {
    for (const value of [
      undefined,
      null,
      "valletta",
      [],
      {},
      { answer: "" },
      { answer: [] },
      { answer: [1] },
      { answer: 3 },
      { path: "/reveal" },
    ]) {
      expect(readChoiceReveal(value, "valletta"), JSON.stringify(value)).toBeNull();
    }
  });

  it("knows a revealed question: an action, a reveal that reads, and a pick", () => {
    const card = { components: [stored(question())] };
    expect(choiceRevealed(card, { pick: "kotor" })).toBe(true);
    expect(choiceRevealed(card, { pick: ["kotor"] })).toBe(true);
    expect(choiceRevealed(card, {})).toBe(false);
    expect(choiceRevealed(card, { pick: "" })).toBe(false);
    const boundCard = { components: [{ ...card.components[0], reveal: { path: "/reveal" } }] };
    expect(choiceRevealed(boundCard, { pick: "kotor", reveal: { answer: "valletta" } })).toBe(true);
    expect(choiceRevealed(boundCard, { pick: "kotor" })).toBe(false);
    const noAction = { components: [{ ...card.components[0], action: undefined }] };
    expect(choiceRevealed(noAction, { pick: "kotor" })).toBe(false);
    expect(choiceRevealed({ components: [{ ...card.components[0], reveal: undefined }] }, { pick: "kotor" })).toBe(
      false,
    );
    for (const odd of [null, undefined, {}, { components: "x" }]) {
      expect(choiceRevealed(odd, { pick: "kotor" })).toBe(false);
    }
  });
});

describe("CardStack.back: a deck that turns over", () => {
  it("stores a back drawn over the faces' own list", () => {
    const input = deck();
    expect(stored(input)).toEqual(input.components[0]);
    // A read-only flip deck: no action, no marks.
    expect(stored(deck({ action: undefined, value: undefined })).back).toEqual({ componentId: "back", path: "/cards" });
  });

  it("refuses a back that is a list of ids, faces written as ids, faces over another list, and a pick beside it", () => {
    expect(refusal(deck({ back: ["back"] }))).toMatchObject({
      path: "/components/0/back",
      message: "a card's back is one component repeated per card, over the same list as its children",
      hint: '{ "componentId": "back", "path": "/cards" }',
    });
    expect(refusal(deck({ children: ["front"] }))).toMatchObject({
      path: "/components/0/children",
      message: "a deck that turns over draws its faces from a list, one component per card, as its backs",
      hint: '"children": { "componentId": "front", "path": "/cards" }',
    });
    expect(refusal(deck({ back: { componentId: "back", path: "/backs" } }))).toMatchObject({
      path: "/components/0/back/path",
      message: "a card's back reads the same list as its face",
      hint: '"path": "/cards"',
    });
    for (const choose of [true, { path: "/choose" }]) {
      expect(refusal(deck({ choose })), JSON.stringify(choose)).toMatchObject({
        path: "/components/0/choose",
        message: "a deck that turns over marks each card; it picks none",
      });
    }
    expect(stored(deck({ choose: false })).choose).toBe(false);
  });

  it("refuses a back with no component, or one that is not in the card, or a back that contains the deck", () => {
    expect(refusal(deck({ back: { path: "/cards" } }))).toMatchObject({ path: "/components/0/back/componentId" });
    expect(refusal(deck({ back: { componentId: "nope", path: "/cards" } }))).toMatchObject({
      path: "/components/0/back/componentId",
      message: 'no component has the id "nope"',
    });
    expect(
      refusal(
        deck({ back: { componentId: "loop", path: "/cards" } }, [
          { id: "loop", component: "Column", children: ["root"] },
        ]),
      ),
    ).toMatchObject({
      message: expect.stringMatching(/contains itself/),
    });
  });

  it("counts a face and a back per card: 20 cards of the flip-cards shape are 141 nodes, 58 pass the cap", () => {
    // flip-cards: the deck, then per card a face of four parts and a back of three.
    const components = [
      {
        id: "root",
        component: "CardStack",
        children: { componentId: "front", path: "/cards" },
        back: { componentId: "back", path: "/cards" },
        value: { path: "/marks" },
      },
      { id: "front", component: "Column", children: ["picture", "word", "hint"] },
      { id: "picture", component: "Image", url: { path: "image" } },
      { id: "word", component: "Text", text: { path: "front" } },
      { id: "hint", component: "Text", text: { path: "hint" } },
      { id: "back", component: "Column", children: ["meaning", "example"] },
      { id: "meaning", component: "Text", text: { path: "back" } },
      { id: "example", component: "Text", text: { path: "example" } },
    ];
    const cards = (n: number) => ({ cards: Array.from({ length: n }, (_, i) => ({ value: `c${i}` })) });
    expect(countRenderedNodes({ components }, cards(20))).toBe(141);
    expect(countRenderedNodes({ components }, cards(57))).toBe(LIMITS.maxRenderedNodes);
    expect(countRenderedNodes({ components }, cards(58))).toBeGreaterThan(LIMITS.maxRenderedNodes);
  });

  it("holds the backs' list to the cap of a list a component repeats over", () => {
    const cards = (n: number) => Array.from({ length: n }, (_, i) => ({ value: `c${i}` }));
    const backOnly = [
      { id: "root", component: "CardStack", children: ["only"], back: { componentId: "back", path: "/cards" } },
      { id: "only", component: "Text", text: "x" },
      { id: "back", component: "Text", text: { path: "back" } },
    ];
    expect(checkBoundLists({ components: backOnly }, { cards: cards(LIMITS.maxListItems) })).toEqual({ ok: true });
    expect(checkBoundLists({ components: backOnly }, { cards: cards(LIMITS.maxListItems + 1) })).toMatchObject({
      ok: false,
      errors: [
        {
          path: "/data/cards",
          message: `at most ${LIMITS.maxListItems} here, the most a CardStack repeats a component for (got ${LIMITS.maxListItems + 1})`,
        },
      ],
    });
  });

  it("needs a value of its own on each card of a deck that is marked, the key its mark is written under", () => {
    const { components } = deck();
    const check = (cards: unknown[]) => checkBoundLists({ components }, { cards });
    expect(check([{ value: "manzana" }, { id: "pan" }, { value: "queso", id: "q" }])).toEqual({ ok: true });
    expect(check([{ value: "manzana" }, { front: "el pan" }])).toEqual({
      ok: false,
      errors: [
        {
          path: "/data/cards/1/value",
          message: "each card needs a value, the key its mark is written under",
          hint: expect.stringMatching(/unique to the card/),
        },
      ],
    });
    for (const value of ["", "x".repeat(LIMITS.maxLabelChars + 1), "__proto__", "constructor", 7]) {
      expect(check([{ value }]), JSON.stringify(value)).toMatchObject({
        ok: false,
        errors: [{ path: "/data/cards/0/value" }],
      });
    }
    expect(check([{ value: "pan" }, { value: "pan" }])).toMatchObject({
      ok: false,
      errors: [
        {
          path: "/data/cards/1/value",
          message: '"pan" is card 0\'s value too: each card needs its own, the key its mark is written under',
        },
      ],
    });
    // A deck that is not marked (no bound value) needs none.
    expect(
      checkBoundLists(
        { components: deck({ value: undefined, action: undefined }).components },
        { cards: [{ front: "a" }, { front: "b" }] },
      ),
    ).toEqual({ ok: true });
    // At ui_show the data is held the same way.
    expect(refusal({ ...deck(), data: { cards: [{ front: "a" }] } })).toMatchObject({ path: "/data/cards/0/value" });
  });

  it("refuses a page on a card of a deck that turns over: a press turns it", () => {
    const faces = (props: Record<string, unknown>) => ({
      components: [
        deck(props).components[0],
        { id: "front", component: "Card", child: "word", href: "https://example.com" },
        { id: "word", component: "Text", text: { path: "front" } },
        { id: "back", component: "Text", text: { path: "back" } },
      ],
    });
    expect(refusal(faces({}))).toMatchObject({
      path: "/components/1/href",
      message: "a card on a deck that turns over is turned by a press, so it opens no page",
      hint: "leave href out and put a Link on the card's back",
    });
    // A read-only flip deck turns too.
    expect(refusal(faces({ value: undefined, action: undefined }))).toMatchObject({ path: "/components/1/href" });
    // A deck with no back keeps its pages (DECISIONS 74).
    expect(validateCardStructure(faces({ back: undefined, value: undefined, action: undefined })).ok).toBe(true);
  });

  it("counts a deck that is marked as an input: a one-tap choice beside it keeps its footer", () => {
    const card = (props: Record<string, unknown>) => {
      const [stack, front, back] = deck(props).components;
      return {
        components: [
          { id: "root", component: "Column", children: ["stack", "tap"] },
          { ...stack, id: "stack" },
          front,
          back,
          {
            id: "tap",
            component: "ChoiceCards",
            options: OPTIONS,
            value: { path: "/pick" },
            autoSubmit: true,
            action: ANSWER,
          },
        ],
      };
    };
    expect(refusal(card({}))).toMatchObject({
      path: "/components/4/autoSubmit",
      message: expect.stringMatching(
        /a card with another input keeps the footer: a tap would answer before "stack" is set/,
      ),
    });
    // A read-only flip deck is not an input.
    expect(validateCardStructure(card({ value: undefined, action: undefined })).ok).toBe(true);
  });
});

describe("CardStack.value: a pick, or the person's marks", () => {
  it("stores a chosen card's value as it was: decks stored before validate the same", () => {
    const chooser = {
      components: [
        { id: "root", component: "CardStack", children: ["a"], choose: true, value: "a" },
        { id: "a", component: "Text", text: "A" },
      ],
    };
    expect(stored(chooser)).toEqual(chooser.components[0]);
    expect(
      stored({ components: [{ ...chooser.components[0], value: { path: "/chosen" } }, chooser.components[1]] }).value,
    ).toEqual({ path: "/chosen" });
  });

  it("refuses marks written in the card: they are the person's", () => {
    expect(refusal(deck({ value: { manzana: "knew" } }))).toMatchObject({
      path: "/components/0/value",
      message: "the marks are the person's: bind value",
      hint: '"value": { "path": "/marks" }',
    });
    expect(refusal(deck({ value: "x".repeat(LIMITS.maxLabelChars + 1) }))).toMatchObject({
      path: "/components/0/value",
    });
    expect(refusal(deck({ value: 4 }))).toMatchObject({ path: "/components/0/value", message: "expected a string" });
  });

  it("reads marks: a record of knew or not-yet by card, nothing else", () => {
    expect(readDeckMarks({ manzana: "knew", pan: "not-yet" })).toEqual({ manzana: "knew", pan: "not-yet" });
    for (const value of [
      undefined,
      null,
      "knew",
      ["knew"],
      {},
      { manzana: "maybe" },
      { manzana: 1 },
      JSON.parse('{ "__proto__": "knew" }'),
      { constructor: "knew" },
    ]) {
      expect(readDeckMarks(value), JSON.stringify(value)).toBeNull();
    }
  });
});

describe("a question's pick is one of its options (the typed answer's door)", () => {
  const card = (props: Record<string, unknown> = {}) => ({ components: question(props).components });
  const HINT = `${VALUES}; when the answer matches no option, close the question with no pick`;

  it("takes no pick, an option's value, or a channel's list of one", () => {
    for (const pick of [undefined, null, "", [], "valletta", ["kotor"]]) {
      expect(checkQuestionPicks(card(), pick === undefined ? {} : { pick }), JSON.stringify(pick)).toEqual({
        ok: true,
      });
    }
  });

  it("refuses the person's own words, at the pick, with the values: they would be drawn as wrong", () => {
    expect(checkQuestionPicks(card(), { pick: "Valletta" })).toEqual({
      ok: false,
      errors: [
        {
          path: "/data/pick",
          message: '"Valletta" is not one of the options: a pick is an option\'s value',
          hint: HINT,
        },
      ],
    });
    expect(checkQuestionPicks(card(), { pick: 3 })).toMatchObject({
      ok: false,
      errors: [{ path: "/data/pick", message: "a pick is an option's value" }],
    });
    expect(checkQuestionPicks(card(), { pick: ["Kotor"] })).toMatchObject({
      ok: false,
      errors: [{ path: "/data/pick/0", hint: HINT }],
    });
  });

  it("takes one pick on a question that takes one, and several from the options on one that takes several", () => {
    expect(checkQuestionPicks(card(), { pick: ["kotor", "valletta"] })).toMatchObject({
      ok: false,
      errors: [{ path: "/data/pick", message: "this question takes one pick: one option's value" }],
    });
    const several = card({
      variant: "multipleSelection",
      autoSubmit: undefined,
      reveal: { answer: ["kotor", "valletta"] },
    });
    expect(checkQuestionPicks(several, { pick: ["kotor", "valletta"] })).toEqual({ ok: true });
    expect(checkQuestionPicks(several, { pick: ["kotor", "Valletta"] })).toMatchObject({
      ok: false,
      errors: [{ path: "/data/pick/1" }],
    });
  });

  it("reads options bound to the data, and leaves a choice with no reveal alone", () => {
    const bound = card({ options: { path: "/options" } });
    expect(checkQuestionPicks(bound, { options: OPTIONS, pick: "kotor" })).toEqual({ ok: true });
    expect(checkQuestionPicks(bound, { options: OPTIONS, pick: "zadar" })).toMatchObject({
      ok: false,
      errors: [{ path: "/data/pick", hint: HINT }],
    });
    expect(checkQuestionPicks(card({ reveal: undefined }), { pick: "anything" })).toEqual({ ok: true });
  });
});

describe("the drawn-node cap, held at the door", () => {
  // flip-cards with a picture on the back: per card a face of four parts and a back of three, as the reviewer's deck.
  const components = [
    {
      id: "root",
      component: "CardStack",
      children: { componentId: "front", path: "/cards" },
      back: { componentId: "back", path: "/cards" },
      value: { path: "/marks" },
    },
    { id: "front", component: "Column", children: ["picture", "word", "hint"] },
    { id: "picture", component: "Image", url: { path: "image" } },
    { id: "word", component: "Text", text: { path: "front" } },
    { id: "hint", component: "Text", text: { path: "hint" } },
    { id: "back", component: "Column", children: ["meaning", "back-picture"] },
    { id: "meaning", component: "Text", text: { path: "back" } },
    { id: "back-picture", component: "Image", url: { path: "backImage" } },
  ];
  const cards = (n: number) => ({
    cards: Array.from({ length: n }, (_, i) => ({ value: `c${i}`, front: `f${i}`, back: `b${i}` })),
  });

  it("takes 57 cards of the flip-cards shape and refuses 58 and 100 at the list, naming how many fit", () => {
    expect(checkRenderedNodes({ components }, cards(57))).toEqual({ ok: true });
    for (const n of [58, LIMITS.maxListItems]) {
      expect(checkRenderedNodes({ components }, cards(n)), String(n)).toEqual({
        ok: false,
        errors: [
          {
            path: "/data/cards",
            message: `the card would draw more than ${LIMITS.maxRenderedNodes} parts: at most 57 of these ${n} fit`,
            hint: "show at most 57 here, the ones that matter, and say how many more there are; or split them across cards",
          },
        ],
      });
    }
  });

  it("refuses the same card through the structure check when it is given its data", () => {
    expect(validateCardStructure({ components, data: cards(57) }).ok).toBe(true);
    expect(refusal({ components, data: cards(100) })).toMatchObject({
      path: "/data/cards",
      message: expect.stringMatching(/at most 57 of these 100 fit/),
    });
  });

  it("finds what fits of a list under another: 20 groups of 30 rows draw at most 12 groups", () => {
    const nested = [
      { id: "root", component: "Column", children: { componentId: "group", path: "/groups" } },
      { id: "group", component: "Column", children: { componentId: "row", path: "rows" } },
      { id: "row", component: "Text", text: { path: "t" } },
    ];
    const groups = (n: number) => ({
      groups: Array.from({ length: n }, () => ({ rows: Array.from({ length: 30 }, () => ({ t: "x" })) })),
    });
    // 1 + 31 a group: 12 groups are 373 nodes, 13 are 404.
    expect(countRenderedNodes({ components: nested }, groups(12))).toBe(373);
    expect(checkRenderedNodes({ components: nested }, groups(12))).toEqual({ ok: true });
    expect(checkRenderedNodes({ components: nested }, groups(20))).toMatchObject({
      ok: false,
      errors: [{ path: "/data/groups", message: expect.stringMatching(/at most 12 of these 20 fit/) }],
    });
  });
});
