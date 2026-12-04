import { describe, expect, it } from "vitest";
import {
  checkBoundLists,
  COMPONENTS,
  countRenderedNodes,
  LIMITS,
  validateCardStructure,
} from "./a2ui-chat-catalogue.mjs";

/**
 * A list is held to the cap of the component that reads it, written in the
 * card or bound to the data (lane cards-choice-cap). Steering round 32: Opus
 * bound a 17-item packing list to a ChoiceCards, the canon checked the cap
 * only on a written list, the view drew twelve, and five items vanished with
 * nothing said. `checkBoundLists` is the one rule: `ui_show`, `ui_update` and
 * a recipe's fill run it, `validateCardStructure` runs it when the input
 * carries data, and `countRenderedNodes` counts a list up to the same cap.
 */

type Component = Record<string, unknown> & { id: string; component: string };
type Spec = { kind: string; bindable?: boolean; max?: number };

const PROPS = COMPONENTS as unknown as Record<string, { props: Record<string, Spec> }>;
const CHOICE_CAP = PROPS.ChoiceCards.props.options.max as number;
const CHOICE_HINT_PARTS = [
  /ChoicePicker with "displayStyle": "checkbox"/,
  /sections \(a heading per group/,
  /a pick split by group/,
];

const items = (count: number) =>
  Array.from({ length: count }, (_, i) => ({ value: `i${i}`, title: `Item ${i}`, label: `Item ${i}` }));

/** The packing card Opus sent in round 32 (`fc640ace`): the checklist recipe's Column, a multi-pick ChoiceCards of rows, a save button. */
const PACKING: Component[] = [
  { id: "root", component: "Column", children: ["list", "save"] },
  {
    id: "list",
    component: "ChoiceCards",
    columns: 1,
    variant: "multipleSelection",
    options: { path: "/items" },
    value: { path: "/done" },
  },
  { id: "save", component: "Button", label: "Save packed items", action: { event: { name: "save" } } },
];

/** Every capped list prop that may be bound: the props the rule covers, read off the catalogue. */
const BOUND_CAPPED = Object.entries(PROPS).flatMap(([name, spec]) =>
  Object.entries(spec.props)
    .filter(([, prop]) => prop.kind === "object" && prop.bindable && typeof prop.max === "number")
    .map(([prop, propSpec]) => ({ name, prop, cap: propSpec.max as number })),
);

/** Every prop a component is repeated through (a template child), with the cap its list takes. */
const TEMPLATED = Object.entries(PROPS).flatMap(([name, spec]) =>
  Object.entries(spec.props)
    .filter(([, prop]) => prop.kind === "children")
    .map(([prop]) => ({ name, prop, cap: name === "ChoiceCards" ? CHOICE_CAP : LIMITS.maxListItems })),
);

describe("a ChoiceCards' options bound to the data (steering round 32)", () => {
  it("refuses 17 packing items at a pointer into the data, with the count, the cap and the three ways to show them", () => {
    const data = { items: items(17), done: ["i0", "i1", "i2"] };
    const result = validateCardStructure({ components: PACKING, data });
    expect(result.ok).toBe(false);
    const errors = result.ok ? [] : result.errors;
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({
      path: "/data/items",
      message: `at most ${CHOICE_CAP} here, the most a ChoiceCards.options takes (got 17)`,
    });
    for (const part of CHOICE_HINT_PARTS) {
      expect(errors[0]?.hint).toMatch(part);
    }
    expect(checkBoundLists({ components: PACKING }, data)).toEqual({ ok: false, errors });
  });

  it("takes the cap itself", () => {
    expect(validateCardStructure({ components: PACKING, data: { items: items(CHOICE_CAP), done: [] } }).ok).toBe(true);
    expect(checkBoundLists({ components: PACKING }, { items: items(CHOICE_CAP) })).toEqual({ ok: true });
  });

  it("says the same for a written list over the cap: one rule however the list came", () => {
    const written = validateCardStructure({
      components: [
        { ...PACKING[1], id: "root", options: items(CHOICE_CAP + 1).map(({ value, title }) => ({ value, title })) },
      ],
    });
    const bound = checkBoundLists({ components: PACKING }, { items: items(CHOICE_CAP + 1) });
    expect(written.ok).toBe(false);
    expect(bound.ok).toBe(false);
    expect(!written.ok && written.errors[0]?.hint).toBe(!bound.ok && bound.errors[0]?.hint);
  });

  it("is checked per group under a template, so a pick split by group passes and only the long group is refused", () => {
    const components: Component[] = [
      { id: "root", component: "Column", children: { componentId: "day", path: "/days" } },
      { id: "day", component: "Column", children: ["day-name", "day-pick"] },
      { id: "day-name", component: "Text", text: { path: "name" } },
      { id: "day-pick", component: "ChoiceCards", variant: "multipleSelection", options: { path: "items" } },
    ];
    const days = [
      { name: "Thu", items: items(5) },
      { name: "Fri", items: items(CHOICE_CAP) },
      { name: "Sat", items: items(CHOICE_CAP + 2) },
    ];
    expect(checkBoundLists({ components }, { days })).toEqual({
      ok: false,
      errors: [
        expect.objectContaining({
          path: "/data/days/2/items",
          message: `at most ${CHOICE_CAP} here, the most a ChoiceCards.options takes (got ${CHOICE_CAP + 2})`,
        }),
      ],
    });
    expect(checkBoundLists({ components }, { days: days.slice(0, 2) })).toEqual({ ok: true });
  });

  it("names a list once, at its first reader, when the options and the row template read the same list", () => {
    const components: Component[] = [
      {
        id: "root",
        component: "ChoiceCards",
        columns: 1,
        options: { path: "/rows" },
        children: { componentId: "row", path: "/rows" },
        detail: { componentId: "more", path: "/rows" },
      },
      { id: "row", component: "Text", text: { path: "title" } },
      { id: "more", component: "Text", text: { path: "value" } },
    ];
    const result = checkBoundLists({ components }, { rows: items(CHOICE_CAP + 1) });
    expect(result.ok ? [] : result.errors.map((error) => [error.path, error.message])).toEqual([
      ["/data/rows", `at most ${CHOICE_CAP} here, the most a ChoiceCards.options takes (got ${CHOICE_CAP + 1})`],
    ]);
  });
});

describe("every capped list a component reads", () => {
  it("covers the catalogue's bound list props, so a new capped prop is seen here", () => {
    expect(BOUND_CAPPED.map(({ name, prop }) => `${name}.${prop}`).toSorted()).toEqual(
      [
        "ChoiceCards.options",
        "ChoiceCards.value",
        "ChoicePicker.options",
        "ChoicePicker.value",
        "FactList.facts",
        "KeyValueField.value",
        "Segmented.options",
        "SortableList.value",
        "Stepper.steps",
        // DECISIONS 86: a Table's rows; their shape against the columns is held in a2ui-chat-catalogue.ruling-86.test.ts.
        "Table.rows",
        // DECISIONS 92: a Chart's points, at the line's cap here (no kind); the bar's and the shape in a2ui-chat-catalogue.ruling-92.test.ts.
        "Chart.points",
        // A line's second series (lanes/chart.md, "Second series"), at the line's cap; its shape in the ruling-92 suite.
        "Chart.compare",
        // T-1204 / D-1204: bindable series labels on Chart, plus Flow and Timeline bound lists.
        "Chart.series",
        "Flow.nodes",
        "Flow.edges",
        "Timeline.rows",
        "Timeline.milestones",
      ].toSorted(),
    );
  });

  for (const { name, prop, cap } of BOUND_CAPPED) {
    it(`holds ${name}.${prop} to ${cap} when bound: the cap passes, one more is refused at the list`, () => {
      const components: Component[] = [
        { id: "root", component: "Column", children: ["it"] },
        { id: "it", component: name, [prop]: { path: "/list" } },
      ];
      // A KeyValueField's value is a map: its entries are its items.
      // Flow and Timeline also run semantic item validation in checkBoundLists, so supply valid items for them.
      const list = (count: number) => {
        if (name === "KeyValueField") {
          return Object.fromEntries(Array.from({ length: count }, (_, i) => [`k${i}`, "v"]));
        }
        if (name === "Flow" && prop === "nodes") {
          return Array.from({ length: count }, (_, i) => ({ id: `n${i}`, label: `Node ${i}` }));
        }
        if (name === "Flow" && prop === "edges") {
          return Array.from({ length: count }, (_, i) => ({ from: `n${i}`, to: `n${i + 1}` }));
        }
        if (name === "Timeline" && prop === "rows") {
          return Array.from({ length: count }, (_, i) => ({ label: `Row ${i}`, start: i, end: i + 1 }));
        }
        if (name === "Timeline" && prop === "milestones") {
          return Array.from({ length: count }, (_, i) => ({ label: `M${i}`, at: i }));
        }
        return items(count);
      };
      expect(checkBoundLists({ components }, { list: list(cap) })).toEqual({ ok: true });
      const over = checkBoundLists({ components }, { list: list(cap + 1) });
      expect(over).toEqual({
        ok: false,
        errors: [
          {
            path: "/data/list",
            message: `at most ${cap} here, the most a ${name}.${prop} takes (got ${cap + 1})`,
            hint: expect.any(String),
          },
        ],
      });
    });
  }

  for (const { name, prop, cap } of TEMPLATED) {
    it(`holds the list ${name} repeats a component over (${prop}) to ${cap}`, () => {
      const components: Component[] = [
        { id: "root", component: name, [prop]: { componentId: "cell", path: "/rows" } },
        { id: "cell", component: "Text", text: { path: "title" } },
      ];
      expect(checkBoundLists({ components }, { rows: items(cap) })).toEqual({ ok: true });
      expect(checkBoundLists({ components }, { rows: items(cap + 1) })).toEqual({
        ok: false,
        errors: [
          {
            path: "/data/rows",
            message: `at most ${cap} here, the most a ${name} repeats a component for (got ${cap + 1})`,
            hint: expect.any(String),
          },
        ],
      });
    });
  }

  it("covers List, Grid, Row, Column, the deck and the sortable list among the templates", () => {
    expect(TEMPLATED.map(({ name, prop }) => `${name}.${prop}`)).toEqual(
      expect.arrayContaining([
        "List.children",
        "Grid.children",
        "Row.children",
        "Column.children",
        "CardStack.children",
        "SortableList.children",
        "ChoiceCards.children",
        "ChoiceCards.detail",
      ]),
    );
  });

  it("reads a relative binding under its template item, and a list a tab's panel reads", () => {
    const components: Component[] = [
      { id: "root", component: "Tabs", tabs: [{ title: "Facts", child: "facts" }] },
      { id: "facts", component: "FactList", facts: { path: "/facts" } },
    ];
    const facts = Array.from({ length: LIMITS.maxListItems + 1 }, (_, i) => ({ label: `F${i}`, value: "x" }));
    expect(checkBoundLists({ components }, { facts })).toMatchObject({ ok: false, errors: [{ path: "/data/facts" }] });
  });

  it("leaves a list nothing reads, a binding that is not a list and a missing list alone", () => {
    const components: Component[] = [{ id: "root", component: "ChoiceCards", options: { path: "/items" } }];
    expect(checkBoundLists({ components }, { other: items(500) })).toEqual({ ok: true });
    expect(checkBoundLists({ components }, { items: "twelve" })).toEqual({ ok: true });
    expect(checkBoundLists({ components }, {})).toEqual({ ok: true });
  });
});

describe("Tabs: the cap holds because the tabs are written, never bound", () => {
  it("refuses a bound tabs list", () => {
    const result = validateCardStructure({
      components: [{ id: "root", component: "Tabs", tabs: { path: "/weeks" } }],
      data: { weeks: [] },
    });
    expect(result).toMatchObject({
      ok: false,
      errors: [{ path: "/components/0/tabs", message: "tabs takes a literal value, not a binding" }],
    });
  });

  it("refuses one tab past the cap, with what to do instead", () => {
    const cap = PROPS.Tabs.props.tabs.max as number;
    const tabs = Array.from({ length: cap + 1 }, (_, i) => ({ title: `Week ${i}`, child: "panel" }));
    const result = validateCardStructure({
      components: [
        { id: "root", component: "Tabs", tabs },
        { id: "panel", component: "Text", text: "x" },
      ],
    });
    expect(result).toMatchObject({
      ok: false,
      errors: [
        {
          path: "/components/0/tabs",
          message: `between 1 and ${cap} items (got ${cap + 1})`,
          hint: expect.stringMatching(/sections/),
        },
      ],
    });
  });
});

describe("countRenderedNodes sees the same cap", () => {
  const components: Component[] = [
    { id: "root", component: "Column", children: ["pick"] },
    {
      id: "pick",
      component: "ChoiceCards",
      columns: 1,
      options: { path: "/rows" },
      children: { componentId: "row", path: "/rows" },
    },
    { id: "row", component: "Text", text: { path: "title" } },
  ];

  it("counts a ChoiceCards' rows up to its options' cap, as a list the gate accepted draws", () => {
    expect(countRenderedNodes({ components }, { rows: items(5) })).toBe(2 + 5);
    expect(countRenderedNodes({ components }, { rows: items(CHOICE_CAP + 5) })).toBe(2 + CHOICE_CAP);
  });

  it("counts any other template up to maxListItems", () => {
    const list: Component[] = [
      { id: "root", component: "List", children: { componentId: "row", path: "/rows" } },
      { id: "row", component: "Text", text: { path: "title" } },
    ];
    expect(countRenderedNodes({ components: list }, { rows: items(150) })).toBe(1 + LIMITS.maxListItems);
  });
});

describe("hostile input", () => {
  it("never throws, and takes a non-card or non-data as nothing to check", () => {
    for (const card of [
      null,
      undefined,
      3,
      "card",
      [],
      { components: "x" },
      { components: [null, 1, { id: 5 }, { id: "root" }] },
    ]) {
      for (const data of [null, undefined, 7, "data", [], { items: items(20) }]) {
        expect(() => checkBoundLists(card, data)).not.toThrow();
      }
    }
  });

  it("ignores a component named for the prototype and a path through it", () => {
    const components = [
      { id: "root", component: "Column", children: ["a", "b"] },
      { id: "a", component: "__proto__", options: { path: "/items" } },
      { id: "b", component: "ChoiceCards", options: { path: "/__proto__/items" } },
    ];
    expect(checkBoundLists({ components }, { items: items(50) })).toEqual({ ok: true });
  });

  it("follows no cycle, and stops a nested-template bomb within its budget", () => {
    const cycle = [
      { id: "root", component: "Column", children: ["a"] },
      { id: "a", component: "Column", children: ["root"] },
    ];
    expect(checkBoundLists({ components: cycle }, {})).toEqual({ ok: true });
    const bomb = [
      { id: "root", component: "List", children: { componentId: "outer", path: "/rows" } },
      { id: "outer", component: "List", children: { componentId: "inner", path: "cells" } },
      { id: "inner", component: "List", children: { componentId: "leaf", path: "cells" } },
      { id: "leaf", component: "Text", text: "x" },
    ];
    const cells = Array.from({ length: 100 }, () => ({ cells: Array.from({ length: 100 }, () => ({ cells: [] })) }));
    const started = Date.now();
    expect(
      checkBoundLists(
        { components: bomb },
        { rows: Array.from({ length: 100 }, () => ({ cells: cells.slice(0, 100) })) },
      ),
    ).toEqual({ ok: true });
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("stops at eight errors", () => {
    const components: Component[] = [
      { id: "root", component: "Column", children: { componentId: "pick", path: "/groups" } },
      { id: "pick", component: "ChoiceCards", options: { path: "items" } },
    ];
    const groups = Array.from({ length: 20 }, () => ({ items: items(CHOICE_CAP + 1) }));
    const result = checkBoundLists({ components }, { groups });
    expect(result.ok ? 0 : result.errors.length).toBe(8);
  });
});
