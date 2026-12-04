import { describe, expect, it } from "vitest";
import {
  CHART_MAX_POINTS,
  chartValueText,
  CHOICE_COMPONENT_NAMES,
  checkBoundLists,
  COLLECTION_COMPONENT_NAMES,
  COMPONENTS,
  countRenderedNodes,
  INPUT_COMPONENT_NAMES,
  LIMITS,
  readChart,
  RECORD_FIELDS,
  validateCardStructure,
} from "./a2ui-chat-catalogue.mjs";

/**
 * The Chart (DECISIONS 92): bars for a few values to compare at a glance, a line for a trend over ordered points. Each
 * rule with a card that is stored and a wrong use refused at its JSON pointer with a hint, written in the card and
 * bound to the data alike: a cap held for one and not the other is a list that loses its tail without a word
 * (lanes/choice-cap.md), and a point the chart cannot draw is refused, never drawn as a gap.
 */

type Component = Record<string, unknown> & { id: string; component: string };

const SPENDING = [
  { label: "Rent", value: 1100 },
  { label: "Groceries", value: 412.5 },
  { label: "Eating out", value: 186 },
  { label: "Transport", value: 94 },
  { label: "Bills", value: 158 },
  { label: "Fun", value: 120 },
];

const chart = (props: Record<string, unknown>, data?: Record<string, unknown>) => ({
  components: [{ id: "root", component: "Chart", ...props }],
  ...(data ? { data } : {}),
});

const points = (count: number, more: (i: number) => Record<string, unknown> = () => ({})) =>
  Array.from({ length: count }, (_, i) => ({ label: `P${i + 1}`, value: i * 3, ...more(i) }));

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

describe("Chart: the canon entry", () => {
  it("takes a kind, points written or bound, a second series and its names, a unit, a highlight and a caption; it is never an input, a choice or a collection", () => {
    expect(COMPONENTS.Chart.children).toBe("none");
    expect(Object.keys(COMPONENTS.Chart.props).toSorted()).toEqual([
      "accessibility",
      "caption",
      "compare",
      "highlight",
      "kind",
      "points",
      "series",
      "tone",
      "unit",
      "weight",
    ]);
    expect(COMPONENTS.Chart.props.compare).toMatchObject({
      kind: "object",
      bindable: true,
      max: CHART_MAX_POINTS.line,
    });
    expect(COMPONENTS.Chart.props.compare.required).toBeFalsy();
    expect(COMPONENTS.Chart.props.series).toMatchObject({ kind: "object", bindable: true, max: 5 });
    expect(COMPONENTS.Chart.props.kind).toMatchObject({
      kind: "enum",
      required: true,
      enum: ["bar", "line", "groupedBar", "stackedBar", "sparkline"],
    });
    expect(COMPONENTS.Chart.props.points).toMatchObject({
      kind: "object",
      required: true,
      bindable: true,
      max: CHART_MAX_POINTS.line,
    });
    expect(COMPONENTS.Chart.props.caption).toMatchObject({
      kind: "string",
      bindable: true,
      max: LIMITS.maxFieldLabelChars,
    });
    expect(CHART_MAX_POINTS).toEqual({ bar: 12, line: 60, groupedBar: 8, stackedBar: 12, sparkline: 30 });
    for (const list of [CHOICE_COMPONENT_NAMES, INPUT_COMPONENT_NAMES, COLLECTION_COMPONENT_NAMES]) {
      expect(list).not.toContain("Chart");
    }
    // The skill prints a point's shape from here.
    expect(Object.keys(RECORD_FIELDS["Chart.points"])).toEqual(["label", "value"]);
    expect(RECORD_FIELDS["Chart.points"].value).toMatchObject({ kind: "number", required: true });
    expect(RECORD_FIELDS["Chart.compare"]).toBe(RECORD_FIELDS["Chart.points"]);
  });
});

describe("Chart: written points", () => {
  it("stores spending by category as bars, a year written as a number stored as its digits", () => {
    const out = stored(
      chart({
        kind: "bar",
        points: [...SPENDING, { label: 2026, value: 3 }],
        unit: "£",
        highlight: "Groceries",
        caption: "September, by category",
      }),
    );
    expect(out).toMatchObject({ kind: "bar", unit: "£", highlight: "Groceries", caption: "September, by category" });
    expect((out.points as Array<{ label: string }>).at(-1)).toEqual({ label: "2026", value: 3 });
  });

  it("stores quiz scores over ten sessions as a line", () => {
    const scores = points(10, (i) => ({ value: 50 + i * 4 }));
    const out = stored(chart({ kind: "line", points: scores, unit: "%", highlight: "P10" }));
    expect(out.points).toEqual(scores);
  });

  it("takes each kind's cap and refuses one more at the list, with the kind's way out", () => {
    stored(chart({ kind: "bar", points: points(CHART_MAX_POINTS.bar) }));
    stored(chart({ kind: "line", points: points(CHART_MAX_POINTS.line) }));
    expect(refusal(chart({ kind: "bar", points: points(CHART_MAX_POINTS.bar + 1) }))).toEqual({
      path: "/components/0/points",
      message: `at most ${CHART_MAX_POINTS.bar} points on a bar chart (got ${CHART_MAX_POINTS.bar + 1})`,
      hint: expect.stringMatching(/sum the rest into one, or show every row in a Table/),
    });
    expect(refusal(chart({ kind: "line", points: points(CHART_MAX_POINTS.line + 1) }))).toEqual({
      path: "/components/0/points",
      message: `at most ${CHART_MAX_POINTS.line} points on a line chart (got ${CHART_MAX_POINTS.line + 1})`,
      hint: expect.stringMatching(/a coarser step/),
    });
  });

  it("refuses each point it cannot draw at the point, with what to write", () => {
    const at = (bad: Record<string, unknown>, kind = "bar") => refusal(chart({ kind, points: [SPENDING[0], bad] }));
    expect(at({ value: 3 })).toMatchObject({ path: "/components/0/points/1/label", message: "a point needs a label" });
    expect(at({ label: "  ", value: 3 })).toMatchObject({
      path: "/components/0/points/1/label",
      message: "a point needs a label",
    });
    expect(at({ label: "x".repeat(41), value: 3 })).toMatchObject({
      path: "/components/0/points/1/label",
      message: "at most 40 characters (got 41)",
      hint: expect.stringMatching(/caption/),
    });
    expect(at({ label: "Bills", value: "£158" })).toMatchObject({
      path: "/components/0/points/1/value",
      message: "a point's value is a number",
      hint: expect.stringMatching(/the unit goes in unit/),
    });
    expect(at({ label: "Bills" })).toMatchObject({
      path: "/components/0/points/1/value",
      message: "a point's value is a number",
    });
    expect(at({ label: "Bills", valu: 3 })).toMatchObject({
      path: "/components/0/points/1/valu",
      message: "a point has no valu",
      hint: "did you mean value?",
    });
    expect(at({ label: { path: "/name" }, value: 3 })).toMatchObject({
      path: "/components/0/points/1/label",
      message: "a point takes a literal here",
      hint: expect.stringMatching(/bind the whole points/),
    });
    // A second value in a point (the second line's first shape) is a key a point does not take, with the way to compare.
    expect(at({ label: "Bills", value: 3, compare: 2 }, "line")).toMatchObject({
      path: "/components/0/points/1/compare",
      message: "a point has no compare",
      hint: expect.stringMatching(
        /the Chart's own compare, a list of \{ label, value \} under these labels, with series/,
      ),
    });
    expect(refusal(chart({ kind: "bar", points: [] }))).toMatchObject({
      path: "/components/0/points",
      hint: expect.stringMatching(/"label": "Groceries"/),
    });
    expect(refusal(chart({ kind: "bar", points: "Rent 1100" }))).toMatchObject({ path: "/components/0/points" });
  });

  it("gives each bar a label of its own; a line may repeat one (Mon of two weeks)", () => {
    expect(refusal(chart({ kind: "bar", points: [SPENDING[0], SPENDING[1], { label: "Rent", value: 9 }] }))).toEqual({
      path: "/components/0/points/2/label",
      message: "two bars are labelled Rent (also point 0)",
      hint: "give each bar a label of its own",
    });
    stored(
      chart({
        kind: "line",
        points: [
          { label: "Mon", value: 1 },
          { label: "Tue", value: 2 },
          { label: "Mon", value: 3 },
        ],
      }),
    );
  });

  it("needs a kind, and names the nearest for a misspelt one", () => {
    expect(refusal(chart({ points: SPENDING }))).toMatchObject({
      path: "/components/0/kind",
      message: "Chart needs kind",
      hint: expect.stringMatching(/"bar" for categories/),
    });
    expect(refusal(chart({ kind: "bars", points: SPENDING }))).toMatchObject({
      path: "/components/0/kind",
      hint: "did you mean bar?",
    });
    expect(refusal(chart({ kind: "pie", points: SPENDING }))).toMatchObject({
      path: "/components/0/kind",
      message: "kind must be one of bar, line, groupedBar, stackedBar, sparkline",
    });
  });

  it("holds a written highlight to a point's label", () => {
    expect(refusal(chart({ kind: "bar", points: SPENDING, highlight: "Grocerys" }))).toEqual({
      path: "/components/0/highlight",
      message: "no point is labelled Grocerys",
      hint: "did you mean Groceries?",
    });
    expect(refusal(chart({ kind: "bar", points: SPENDING, highlight: "Holidays" }))).toMatchObject({
      hint: "the label of the point to mark, as written in points",
    });
    stored(chart({ kind: "bar", points: SPENDING, highlight: { path: "/now" } }, { now: "Rent" }));
  });
});

/**
 * A line's second series (lanes/chart.md, "Second series"): this year against last, two people's scores. Its own
 * points under the first's labels in their order, at the line's cap, written or bound; its own name in `series`; only
 * on a line. Each rule written and bound, as the first series' are.
 */
describe("Chart: a second series on a line", () => {
  const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep"];
  const year = (labels: string[], at: (i: number) => number) => labels.map((label, i) => ({ label, value: at(i) }));
  const NOW = year(MONTHS, (i) => 1100 + i * 20);
  const THEN = year(MONTHS, (i) => 1000 + i * 25);
  const two = (more: Record<string, unknown> = {}) =>
    chart({ kind: "line", points: NOW, compare: THEN, series: ["This year", "Last year"], unit: "£", ...more });

  it("stores this year's spending against last year's, written, and leaves a label the second line has no value for as a gap", () => {
    const out = stored(two());
    expect(out).toMatchObject({ compare: THEN, series: ["This year", "Last year"] });
    const gaps = stored(two({ compare: [THEN[0], THEN[2], THEN[8]] }));
    expect(gaps.compare).toEqual([THEN[0], THEN[2], THEN[8]]);
    // A line may repeat a label (Mon of two weeks): the second line takes them in order.
    const week = [
      { label: "Mon", value: 1 },
      { label: "Tue", value: 2 },
      { label: "Mon", value: 3 },
    ];
    stored(
      chart({
        kind: "line",
        points: week,
        compare: [
          { label: "Mon", value: 4 },
          { label: "Mon", value: 5 },
        ],
        series: ["Ana", "Ben"],
      }),
    );
  });

  it("holds each written compare point to a label of points, after the one before it", () => {
    expect(refusal(two({ compare: [THEN[0], { label: "Mrr", value: 3 }] }))).toEqual({
      path: "/components/0/compare/1/label",
      message: "points has no point labelled Mrr",
      hint: "did you mean Mar?",
    });
    expect(refusal(two({ compare: [THEN[2], THEN[1]] }))).toEqual({
      path: "/components/0/compare/1/label",
      message: "Feb is out of points' order, or taken twice",
      hint: "compare takes points' labels in points' order, each once; leave out a label the second line has no value for",
    });
    expect(refusal(two({ compare: [THEN[1], THEN[1]] }))).toMatchObject({
      path: "/components/0/compare/1/label",
      message: "Feb is out of points' order, or taken twice",
    });
    expect(refusal(two({ compare: [THEN[0], { label: "Feb", value: "£1,020" }] }))).toMatchObject({
      path: "/components/0/compare/1/value",
      message: "a point's value is a number",
    });
    expect(refusal(two({ compare: [{ label: { path: "/m" }, value: 1 }] }))).toMatchObject({
      path: "/components/0/compare/0/label",
      hint: expect.stringMatching(/bind the whole compare instead/),
    });
    expect(refusal(two({ compare: [] }))).toMatchObject({
      path: "/components/0/compare",
      message: "compare is the second line's points, a list of { label, value }",
    });
  });

  it("takes the line's cap for the second series and refuses one more, written, never cutting it", () => {
    const long = points(CHART_MAX_POINTS.line);
    stored(chart({ kind: "line", points: long, compare: long, series: ["A", "B"] }));
    expect(
      refusal(chart({ kind: "line", points: long, compare: points(CHART_MAX_POINTS.line + 1), series: ["A", "B"] })),
    ).toEqual({
      path: "/components/0/compare",
      message: `at most ${CHART_MAX_POINTS.line} points on a line chart (got ${CHART_MAX_POINTS.line + 1})`,
      hint: expect.stringMatching(/a coarser step/),
    });
  });

  it("draws a second series only on a line: on bars it is refused with the Table and the line as the ways out", () => {
    expect(
      refusal(chart({ kind: "bar", points: SPENDING, compare: SPENDING, series: ["September", "August"] })),
    ).toEqual({
      path: "/components/0/compare",
      message: "only a line chart draws a second series",
      hint: "two sets of figures by category are a Table with a column each; over ordered points (months, sessions) they are a line",
    });
    expect(
      refusal(
        chart(
          { kind: "bar", points: SPENDING, compare: { path: "/august" }, series: ["September", "August"] },
          { august: SPENDING },
        ),
      ),
    ).toMatchObject({ path: "/components/0/compare" });
  });

  it("names the two lines in series exactly when there is a second, each its own and short", () => {
    expect(refusal(chart({ kind: "line", points: NOW, compare: THEN }))).toEqual({
      path: "/components/0/series",
      message: "a second line needs series, the two lines' names for the legend",
      hint: expect.stringMatching(/"series": \["This year", "Last year"\]/),
    });
    expect(refusal(chart({ kind: "line", points: NOW, series: ["This year", "Last year"] }))).toMatchObject({
      path: "/components/0/series",
      message: "series names two lines, and there is no compare",
    });
    expect(refusal(two({ series: ["This year"] }))).toMatchObject({
      path: "/components/0/series",
      message: "series is the two lines' names, each its own",
    });
    expect(refusal(two({ series: ["This year", "Last year", "2024"] }))).toMatchObject({
      path: "/components/0/series",
      message: "at most 2 items",
    });
    expect(refusal(two({ series: ["Ana", " Ana "] }))).toMatchObject({
      path: "/components/0/series",
      message: "series is the two lines' names, each its own",
    });
    expect(refusal(two({ series: ["Ana", "  "] }))).toMatchObject({ path: "/components/0/series" });
    expect(refusal(two({ series: ["This year", "x".repeat(21)] }))).toMatchObject({
      path: "/components/0/series/1",
      message: "at most 20 characters (got 21)",
    });
    // `series` is bindable under D-1204; a bound two-line legend validates against `data`.
    expect(stored(two({ series: { path: "/names" } })).series).toEqual({ path: "/names" });
    expect(refusal({ ...two({ series: { path: "/names" } }), data: { names: ["Only one"] } })).toMatchObject({
      path: "/data/names",
      message: "series is the two lines' names, each its own",
    });
  });

  // Live check 2026-10-12, R46: a call with two faults (a series written as objects, a second series on bars) was refused
  // for the first only, and the agent learnt of the second on its next call. One refusal names them all.
  it("names everything wrong with a Chart in one refusal, a prop's own fault with the chart's rules", () => {
    const errors = (input: unknown) => {
      const result = validateCardStructure(input);
      expect(result.ok).toBe(false);
      return result.ok ? [] : result.errors.map(({ path, message }) => [path, message]);
    };
    expect(
      errors(
        chart({
          kind: "bar",
          points: SPENDING,
          compare: SPENDING,
          series: [{ name: "September" }, { name: "August" }],
          highlight: "Rnet",
        }),
      ),
    ).toEqual([
      ["/components/0/series/0", "expected a string"],
      ["/components/0/highlight", "no point is labelled Rnet"],
      ["/components/0/compare", "only a line chart draws a second series"],
    ]);
    // On a line: the names written as objects are their own fault, never also "needs series"; a misspelt highlight and
    // a second series under no label of points come with them.
    expect(
      errors(
        two({
          series: [{ name: "This year" }, { name: "Last year" }],
          highlight: "Sept",
          compare: [{ label: "Dec", value: 1 }],
        }),
      ),
    ).toEqual([
      ["/components/0/series/0", "expected a string"],
      ["/components/0/highlight", "no point is labelled Sept"],
      ["/components/0/compare/0/label", "points has no point labelled Dec"],
    ]);
    // A point refused with the names left out, and the names with no second series: each said in the same refusal.
    expect(errors(chart({ kind: "line", points: [{ label: "Jan", value: "£1,100" }], compare: NOW }))).toEqual([
      ["/components/0/points/0/value", "a point's value is a number"],
      ["/components/0/series", "a second line needs series, the two lines' names for the legend"],
    ]);
    expect(errors(chart({ kind: "line", points: NOW, highlight: "Dec", series: ["This year", "Last year"] }))).toEqual([
      ["/components/0/highlight", "no point is labelled Dec"],
      ["/components/0/series", "series names two lines, and there is no compare"],
    ]);
    // A call with nothing wrong but one is refused for that one alone, as before.
    expect(errors(two({ highlight: "Sept" }))).toEqual([["/components/0/highlight", "no point is labelled Sept"]]);
  });

  describe("bound to the data", () => {
    const bound = (data: Record<string, unknown>, more: Record<string, unknown> = {}) =>
      checkBoundLists(
        {
          components: [
            {
              id: "root",
              component: "Chart",
              kind: "line",
              points: { path: "/thisYear" },
              compare: { path: "/lastYear" },
              series: ["This year", "Last year"],
              ...more,
            },
          ],
        },
        data,
      );

    it("stores both series bound, a gap in the second, and waits for points not yet in the data", () => {
      expect(bound({ thisYear: NOW, lastYear: THEN })).toEqual({ ok: true });
      expect(bound({ thisYear: NOW, lastYear: [THEN[3], THEN[8]] })).toEqual({ ok: true });
      expect(bound({ thisYear: [], lastYear: THEN })).toEqual({ ok: true });
      expect(bound({ thisYear: NOW })).toEqual({ ok: true });
      stored({
        components: [
          {
            id: "root",
            component: "Chart",
            kind: "line",
            points: { path: "/thisYear" },
            compare: { path: "/lastYear" },
            series: ["A", "B"],
          },
        ],
        data: { thisYear: NOW, lastYear: THEN },
      });
    });

    it("refuses the second series past the line's cap at a pointer into the data", () => {
      const long = points(CHART_MAX_POINTS.line);
      expect(bound({ thisYear: long, lastYear: long })).toEqual({ ok: true });
      expect(bound({ thisYear: long, lastYear: points(CHART_MAX_POINTS.line + 1) })).toEqual({
        ok: false,
        errors: [
          {
            path: "/data/lastYear",
            message: `at most ${CHART_MAX_POINTS.line} here, the most a line Chart draws (got ${CHART_MAX_POINTS.line + 1})`,
            hint: expect.stringMatching(/a coarser step/),
          },
        ],
      });
    });

    it("holds each bound compare point to what the line draws and to points' labels in order, written or bound on either side", () => {
      expect(bound({ thisYear: NOW, lastYear: [{ label: "Jan", value: "1000" }] })).toMatchObject({
        ok: false,
        errors: [{ path: "/data/lastYear/0/value", message: "a point's value is a number" }],
      });
      expect(bound({ thisYear: NOW, lastYear: { Jan: 1000 } })).toMatchObject({
        ok: false,
        errors: [
          {
            path: "/data/lastYear",
            message: expect.stringMatching(/the second line's points under the labels of points/),
          },
        ],
      });
      expect(bound({ thisYear: NOW, lastYear: [THEN[1], THEN[0]] })).toEqual({
        ok: false,
        errors: [
          {
            path: "/data/lastYear/1/label",
            message: "Jan is out of points' order, or taken twice",
            hint: expect.any(String),
          },
        ],
      });
      expect(bound({ thisYear: NOW, lastYear: [{ label: "Dec", value: 9 }] })).toMatchObject({
        ok: false,
        errors: [{ path: "/data/lastYear/0/label", message: "points has no point labelled Dec" }],
      });
      // Points written in the card, the second series bound; and the other way round, reported at the written list.
      expect(bound({ lastYear: [THEN[0], { label: "Oct", value: 1 }] }, { points: NOW })).toMatchObject({
        ok: false,
        errors: [{ path: "/data/lastYear/1/label" }],
      });
      expect(bound({ thisYear: NOW.slice(1) }, { compare: [THEN[0]] })).toMatchObject({
        ok: false,
        errors: [{ path: "/components/0/compare/0/label", message: "points has no point labelled Jan" }],
      });
      // A point in the data may carry more than the line draws (an id, a date).
      expect(bound({ thisYear: NOW, lastYear: THEN.map((point) => ({ ...point, id: point.label })) })).toEqual({
        ok: true,
      });
    });

    it("is checked per item under a template: two people's scores per subject, only the misaligned one refused", () => {
      const components: Component[] = [
        { id: "root", component: "Column", children: { componentId: "subject", path: "/subjects" } },
        {
          id: "subject",
          component: "Chart",
          kind: "line",
          points: { path: "ana" },
          compare: { path: "ben" },
          series: ["Ana", "Ben"],
        },
      ];
      const scores = points(10);
      const subjects = [
        { ana: scores, ben: scores },
        { ana: scores, ben: [scores[4], scores[2]] },
      ];
      expect(checkBoundLists({ components }, { subjects })).toMatchObject({
        ok: false,
        errors: [{ path: "/data/subjects/1/ben/1/label" }],
      });
      expect(checkBoundLists({ components }, { subjects: subjects.slice(0, 1) })).toEqual({ ok: true });
    });

    it("never throws on hostile data", () => {
      for (const lastYear of [
        null,
        7,
        "x",
        [null],
        [[1, 2]],
        [{ label: "Jan", value: Number.NaN }],
        JSON.parse('[{ "label": "Jan", "value": 1, "__proto__": { "polluted": true } }]'),
      ]) {
        expect(() => bound({ thisYear: NOW, lastYear })).not.toThrow();
      }
      expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    });
  });
});

describe("Chart: points bound to the data", () => {
  const bound = (kind: string, more: Record<string, unknown> = {}) => [
    { id: "root", component: "Chart", kind, points: { path: "/points" }, ...more },
  ];

  it("takes each kind's cap and refuses one more at a pointer into the data, ui_show's and ui_update's rule", () => {
    expect(checkBoundLists({ components: bound("bar") }, { points: points(CHART_MAX_POINTS.bar) })).toEqual({
      ok: true,
    });
    expect(checkBoundLists({ components: bound("bar") }, { points: points(CHART_MAX_POINTS.bar + 1) })).toEqual({
      ok: false,
      errors: [
        {
          path: "/data/points",
          message: `at most ${CHART_MAX_POINTS.bar} here, the most a bar Chart draws (got ${CHART_MAX_POINTS.bar + 1})`,
          hint: expect.stringMatching(/in a Table/),
        },
      ],
    });
    expect(checkBoundLists({ components: bound("line") }, { points: points(CHART_MAX_POINTS.line) })).toEqual({
      ok: true,
    });
    expect(checkBoundLists({ components: bound("line") }, { points: points(CHART_MAX_POINTS.line + 1) })).toMatchObject(
      {
        ok: false,
        errors: [
          {
            path: "/data/points",
            message: `at most ${CHART_MAX_POINTS.line} here, the most a line Chart draws (got ${CHART_MAX_POINTS.line + 1})`,
            hint: expect.stringMatching(/a coarser step/),
          },
        ],
      },
    );
    // validateCardStructure runs the same rule when the input carries its data.
    expect(refusal({ components: bound("bar"), data: { points: points(13) } })).toMatchObject({ path: "/data/points" });
  });

  it("holds each bound point to what the chart draws, and lets a point carry more than it shows", () => {
    const check = (list: unknown, kind = "bar", more: Record<string, unknown> = {}) =>
      checkBoundLists({ components: bound(kind, more) }, { points: list });
    expect(check([{ label: "Rent", value: 1100, id: "r1", href: "https://example.com" }])).toEqual({ ok: true });
    expect(check([{ label: "Rent", value: "1100" }])).toEqual({
      ok: false,
      errors: [{ path: "/data/points/0/value", message: "a point's value is a number", hint: expect.any(String) }],
    });
    expect(check([{ value: 3 }])).toMatchObject({ ok: false, errors: [{ path: "/data/points/0/label" }] });
    expect(check({ Rent: 1100 })).toMatchObject({
      ok: false,
      errors: [{ path: "/data/points", message: expect.stringMatching(/a list of \{ label, value \}/) }],
    });
    expect(
      check([
        { label: "Rent", value: 1 },
        { label: "Rent", value: 2 },
      ]),
    ).toMatchObject({ ok: false, errors: [{ path: "/data/points/1/label" }] });

    // An empty list draws nothing and is no slip: a chart may wait for ui_update to fill it.
    expect(check([])).toEqual({ ok: true });
  });

  it("is checked per item under a template: a chart per subject, only the long one refused", () => {
    const components: Component[] = [
      { id: "root", component: "Column", children: { componentId: "subject", path: "/subjects" } },
      { id: "subject", component: "Chart", kind: "bar", points: { path: "scores" } },
    ];
    const subjects = [{ scores: points(4) }, { scores: points(CHART_MAX_POINTS.bar + 2) }];
    expect(checkBoundLists({ components }, { subjects })).toMatchObject({
      ok: false,
      errors: [{ path: "/data/subjects/1/scores" }],
    });
    expect(checkBoundLists({ components }, { subjects: subjects.slice(0, 1) })).toEqual({ ok: true });
  });

  it("never throws and refuses the prototype's keys written in a point", () => {
    const hostile = JSON.parse('[{ "label": "a", "value": 1, "__proto__": { "polluted": true } }]');
    expect(refusal(chart({ kind: "bar", points: hostile }))).toMatchObject({
      path: "/components/0/points/0/__proto__",
      message: "a point has no __proto__",
    });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    for (const list of [
      null,
      7,
      "x",
      [null],
      [[1, 2]],
      [{ label: "a", value: Number.NaN }],
      [{ label: "a\u0007", value: 1 }],
    ]) {
      expect(() => checkBoundLists({ components: bound("bar") }, { points: list })).not.toThrow();
      expect(() => validateCardStructure(chart({ kind: "bar", points: list }))).not.toThrow();
    }
    expect(refusal(chart({ kind: "bar", points: [{ label: "a\u0007", value: 1 }] }))).toMatchObject({
      message: "control characters are not allowed",
    });
  });
});

describe("Chart: the node count", () => {
  it("counts a node per bar or point, written or bound, up to the kind's cap", () => {
    expect(countRenderedNodes(chart({ kind: "bar", points: SPENDING }), {})).toBe(1 + SPENDING.length);
    const components = [{ id: "root", component: "Chart", kind: "bar", points: { path: "/points" } }];
    expect(countRenderedNodes({ components }, { points: points(5) })).toBe(6);
    expect(countRenderedNodes({ components }, { points: points(40) })).toBe(1 + CHART_MAX_POINTS.bar);
    expect(countRenderedNodes({ components: [{ ...components[0], kind: "line" }] }, { points: points(70) })).toBe(
      1 + CHART_MAX_POINTS.line,
    );
  });

  it("counts a line's second series too, written or bound", () => {
    const line = {
      id: "root",
      component: "Chart",
      kind: "line",
      points: points(10),
      compare: points(4),
      series: ["A", "B"],
    };
    expect(countRenderedNodes({ components: [line] }, {})).toBe(1 + 10 + 4);
    expect(
      countRenderedNodes({ components: [{ ...line, compare: { path: "/lastYear" } }] }, { lastYear: points(7) }),
    ).toBe(1 + 10 + 7);
  });
});

describe("Chart: the one reading the card and the channels share", () => {
  it("reads each point on one line and the highlighted one", () => {
    const read = readChart({
      kind: "line",
      points: [
        { label: " Week\n1 ", value: 3 },
        { label: 2, value: 9, id: "w2" },
        { label: "Week 3", value: 9 },
      ],
      highlight: "Week 3",
    });
    expect(read).toEqual({
      kind: "line",
      points: [
        { label: "Week 1", value: 3 },
        { label: "2", value: 9 },
        { label: "Week 3", value: 9 },
      ],
      mark: 2,
      names: null,
    });
  });

  it("drops what it cannot draw: a point with no label or no number", () => {
    const read = readChart({
      kind: "bar",
      points: [
        { label: "a", value: 1 },
        { label: "", value: 2 },
        { label: "b", value: "3" },
        { label: "c", value: Number.POSITIVE_INFINITY },
        null,
        "x",
      ],
    });
    expect(read).toEqual({ kind: "bar", points: [{ label: "a", value: 1 }], mark: -1, names: null });
    expect(readChart(null)).toEqual({ kind: "bar", points: [], mark: -1, names: null });
  });

  it("lays a line's second series on the first's points by label, in order, a missing label a gap, and names both lines", () => {
    const points = [
      { label: "Mon", value: 1 },
      { label: "Tue", value: 2 },
      { label: "Wed", value: 3 },
      { label: "Mon", value: 4 },
    ];
    const read = readChart({
      kind: "line",
      points,
      compare: [
        { label: " Mon ", value: 10 },
        { label: "Wed", value: 30 },
        { label: "Mon", value: 40 },
      ],
      series: ["Ana", " Ben\n"],
    });
    expect(read.points).toEqual([
      { label: "Mon", value: 1, compare: 10 },
      { label: "Tue", value: 2 },
      { label: "Wed", value: 3, compare: 30 },
      { label: "Mon", value: 4, compare: 40 },
    ]);
    expect(read.names).toEqual(["Ana", "Ben"]);
  });

  it("reads no second series on bars, without two names, or with no point it can lay", () => {
    const points = [
      { label: "a", value: 1 },
      { label: "b", value: 2 },
    ];
    const compare = [{ label: "b", value: 5 }];
    expect(readChart({ kind: "bar", points, compare, series: ["A", "B"] })).toEqual({
      kind: "bar",
      points,
      mark: -1,
      names: null,
    });
    expect(readChart({ kind: "line", points, compare, series: ["A"] }).names).toBeNull();
    expect(readChart({ kind: "line", points, compare, series: ["A", ""] }).points).toEqual(points);
    expect(
      readChart({
        kind: "line",
        points,
        compare: [
          { label: "z", value: 5 },
          { label: "b", value: "6" },
        ],
        series: ["A", "B"],
      }),
    ).toEqual({ kind: "line", points, mark: -1, names: null });
  });

  it("writes a value with its unit: a currency sign before with its pence written out, a percentage straight after, any other unit after a space", () => {
    expect(chartValueText(1204.5, "£", "en-GB")).toBe("£1,204.50");
    expect(chartValueText(1204, "£", "en-GB")).toBe("£1,204");
    expect(chartValueText(12.5, "%", "en-GB")).toBe("12.5%");
    expect(chartValueText(-42.125, "€", "en-GB")).toBe("-€42.13");
    expect(chartValueText(62, "%", "en-GB")).toBe("62%");
    expect(chartValueText(12.5, " kg ", "en-GB")).toBe("12.5 kg");
    expect(chartValueText(40, "votes", "en-GB")).toBe("40 votes");
    expect(chartValueText(1234567, undefined, "en-GB")).toBe("1,234,567");
    expect(chartValueText(1234.5, "€", "de-DE")).toBe("€1.234,50");
  });
});
