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
  it("takes a kind, points written or bound, a unit, a highlight, a line's two names and a caption; it is never an input, a choice or a collection", () => {
    expect(COMPONENTS.Chart.children).toBe("none");
    expect(Object.keys(COMPONENTS.Chart.props).toSorted()).toEqual(["accessibility", "caption", "highlight", "kind", "points", "series", "unit", "weight"]);
    expect(COMPONENTS.Chart.props.kind).toMatchObject({ kind: "enum", required: true, enum: ["bar", "line"] });
    expect(COMPONENTS.Chart.props.points).toMatchObject({ kind: "object", required: true, bindable: true, max: CHART_MAX_POINTS.line });
    expect(COMPONENTS.Chart.props.series).toMatchObject({ kind: "object", max: 2 });
    expect(COMPONENTS.Chart.props.series).not.toHaveProperty("bindable");
    expect(COMPONENTS.Chart.props.caption).toMatchObject({ kind: "string", bindable: true, max: LIMITS.maxFieldLabelChars });
    expect(CHART_MAX_POINTS).toEqual({ bar: 12, line: 60 });
    for (const list of [CHOICE_COMPONENT_NAMES, INPUT_COMPONENT_NAMES, COLLECTION_COMPONENT_NAMES]) {
      expect(list).not.toContain("Chart");
    }
    // The skill prints a point's shape from here.
    expect(Object.keys(RECORD_FIELDS["Chart.points"])).toEqual(["label", "value", "compare"]);
    expect(RECORD_FIELDS["Chart.points"].value).toMatchObject({ kind: "number", required: true });
  });
});

describe("Chart: written points", () => {
  it("stores spending by category as bars, a year written as a number stored as its digits", () => {
    const out = stored(chart({ kind: "bar", points: [...SPENDING, { label: 2026, value: 3 }], unit: "£", highlight: "Groceries", caption: "September, by category" }));
    expect(out).toMatchObject({ kind: "bar", unit: "£", highlight: "Groceries", caption: "September, by category" });
    expect((out.points as Array<{ label: string }>).at(-1)).toEqual({ label: "2026", value: 3 });
  });

  it("stores quiz scores over ten sessions as a line, and a second line with its two names", () => {
    const scores = points(10, (i) => ({ value: 50 + i * 4, compare: 55 + i }));
    const out = stored(chart({ kind: "line", points: scores, unit: "%", series: ["You", "Class average"], highlight: "P10" }));
    expect(out.points).toEqual(scores);
    expect(out.series).toEqual(["You", "Class average"]);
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
    expect(at({ label: "  ", value: 3 })).toMatchObject({ path: "/components/0/points/1/label", message: "a point needs a label" });
    expect(at({ label: "x".repeat(41), value: 3 })).toMatchObject({ path: "/components/0/points/1/label", message: "at most 40 characters (got 41)", hint: expect.stringMatching(/caption/) });
    expect(at({ label: "Bills", value: "£158" })).toMatchObject({ path: "/components/0/points/1/value", message: "a point's value is a number", hint: expect.stringMatching(/the unit goes in unit/) });
    expect(at({ label: "Bills" })).toMatchObject({ path: "/components/0/points/1/value", message: "a point's value is a number" });
    expect(at({ label: "Bills", valu: 3 })).toMatchObject({ path: "/components/0/points/1/valu", message: "a point has no valu", hint: "did you mean value?" });
    expect(at({ label: { path: "/name" }, value: 3 })).toMatchObject({ path: "/components/0/points/1/label", message: "a point takes a literal here", hint: expect.stringMatching(/bind the whole points/) });
    expect(at({ label: "Bills", value: 3, compare: 2 })).toMatchObject({ path: "/components/0/points/1/compare", message: "only a line chart draws a second series" });
    expect(at({ label: "Bills", value: 3, compare: "2" }, "line")).toMatchObject({ path: "/components/0/points/1/compare", message: expect.stringMatching(/^compare is a number/) });
    expect(refusal(chart({ kind: "bar", points: [] }))).toMatchObject({ path: "/components/0/points", hint: expect.stringMatching(/"label": "Groceries"/) });
    expect(refusal(chart({ kind: "bar", points: "Rent 1100" }))).toMatchObject({ path: "/components/0/points" });
  });

  it("gives each bar a label of its own; a line may repeat one (Mon of two weeks)", () => {
    expect(refusal(chart({ kind: "bar", points: [SPENDING[0], SPENDING[1], { label: "Rent", value: 9 }] }))).toEqual({
      path: "/components/0/points/2/label",
      message: "two bars are labelled Rent (also point 0)",
      hint: "give each bar a label of its own",
    });
    stored(chart({ kind: "line", points: [{ label: "Mon", value: 1 }, { label: "Tue", value: 2 }, { label: "Mon", value: 3 }] }));
  });

  it("needs a kind, and names the nearest for a misspelt one", () => {
    expect(refusal(chart({ points: SPENDING }))).toMatchObject({ path: "/components/0/kind", message: "Chart needs kind", hint: expect.stringMatching(/"bar" for categories/) });
    expect(refusal(chart({ kind: "bars", points: SPENDING }))).toMatchObject({ path: "/components/0/kind", hint: "did you mean bar?" });
    expect(refusal(chart({ kind: "pie", points: SPENDING }))).toMatchObject({ path: "/components/0/kind", message: "kind must be one of bar, line" });
  });

  it("holds a written highlight to a point's label", () => {
    expect(refusal(chart({ kind: "bar", points: SPENDING, highlight: "Grocerys" }))).toEqual({ path: "/components/0/highlight", message: "no point is labelled Grocerys", hint: "did you mean Groceries?" });
    expect(refusal(chart({ kind: "bar", points: SPENDING, highlight: "Holidays" }))).toMatchObject({ hint: "the label of the point to mark, as written in points" });
    stored(chart({ kind: "bar", points: SPENDING, highlight: { path: "/now" } }, { now: "Rent" }));
  });

  it("names a second line exactly when the points carry it, on a line only", () => {
    const compared = points(4, (i) => ({ compare: i }));
    expect(refusal(chart({ kind: "line", points: compared }))).toMatchObject({ path: "/components/0/series", message: "a second line needs its name for the legend", hint: expect.stringMatching(/"series": \["You", "Class average"\]/) });
    expect(refusal(chart({ kind: "line", points: points(4), series: ["You", "Class"] }))).toMatchObject({ path: "/components/0/series", message: "series names two lines, and no point carries compare" });
    expect(refusal(chart({ kind: "line", points: compared, series: ["You"] }))).toMatchObject({ path: "/components/0/series", message: "series is the two lines' names" });
    expect(refusal(chart({ kind: "line", points: compared, series: ["You", "Class", "School"] }))).toMatchObject({ path: "/components/0/series", message: "at most 2 items" });
    expect(refusal(chart({ kind: "line", points: compared, series: { path: "/names" } }))).toMatchObject({ path: "/components/0/series", message: "series takes a literal value, not a binding" });
    expect(refusal(chart({ kind: "bar", points: SPENDING, series: ["This year", "Last year"] }))).toMatchObject({ path: "/components/0/series", message: "series names a line chart's two lines" });
  });
});

describe("Chart: points bound to the data", () => {
  const bound = (kind: string, more: Record<string, unknown> = {}) => [{ id: "root", component: "Chart", kind, points: { path: "/points" }, ...more }];

  it("takes each kind's cap and refuses one more at a pointer into the data, ui_show's and ui_update's rule", () => {
    expect(checkBoundLists({ components: bound("bar") }, { points: points(CHART_MAX_POINTS.bar) })).toEqual({ ok: true });
    expect(checkBoundLists({ components: bound("bar") }, { points: points(CHART_MAX_POINTS.bar + 1) })).toEqual({
      ok: false,
      errors: [{ path: "/data/points", message: `at most ${CHART_MAX_POINTS.bar} here, the most a bar Chart draws (got ${CHART_MAX_POINTS.bar + 1})`, hint: expect.stringMatching(/in a Table/) }],
    });
    expect(checkBoundLists({ components: bound("line") }, { points: points(CHART_MAX_POINTS.line) })).toEqual({ ok: true });
    expect(checkBoundLists({ components: bound("line") }, { points: points(CHART_MAX_POINTS.line + 1) })).toMatchObject({
      ok: false,
      errors: [{ path: "/data/points", message: `at most ${CHART_MAX_POINTS.line} here, the most a line Chart draws (got ${CHART_MAX_POINTS.line + 1})`, hint: expect.stringMatching(/a coarser step/) }],
    });
    // validateCardStructure runs the same rule when the input carries its data.
    expect(refusal({ components: bound("bar"), data: { points: points(13) } })).toMatchObject({ path: "/data/points" });
  });

  it("holds each bound point to what the chart draws, and lets a point carry more than it shows", () => {
    const check = (list: unknown, kind = "bar", more: Record<string, unknown> = {}) => checkBoundLists({ components: bound(kind, more) }, { points: list });
    expect(check([{ label: "Rent", value: 1100, id: "r1", href: "https://example.com" }])).toEqual({ ok: true });
    expect(check([{ label: "Rent", value: "1100" }])).toEqual({ ok: false, errors: [{ path: "/data/points/0/value", message: "a point's value is a number", hint: expect.any(String) }] });
    expect(check([{ value: 3 }])).toMatchObject({ ok: false, errors: [{ path: "/data/points/0/label" }] });
    expect(check({ Rent: 1100 })).toMatchObject({ ok: false, errors: [{ path: "/data/points", message: expect.stringMatching(/a list of \{ label, value \}/) }] });
    expect(check([{ label: "Rent", value: 1 }, { label: "Rent", value: 2 }])).toMatchObject({ ok: false, errors: [{ path: "/data/points/1/label" }] });
    expect(check([{ label: "Rent", value: 1, compare: 2 }])).toMatchObject({ ok: false, errors: [{ path: "/data/points/0/compare" }] });
    expect(check([{ label: "S1", value: 1, compare: 2 }], "line")).toMatchObject({ ok: false, errors: [{ path: "/data/points", message: expect.stringMatching(/needs its name/) }] });
    expect(check([{ label: "S1", value: 1, compare: 2 }], "line", { series: ["You", "Class"] })).toEqual({ ok: true });
    expect(check([{ label: "S1", value: 1 }], "line", { series: ["You", "Class"] })).toMatchObject({ ok: false, errors: [{ message: expect.stringMatching(/no point carries compare/) }] });
    // An empty list draws nothing and is no slip: a chart may wait for ui_update to fill it.
    expect(check([])).toEqual({ ok: true });
  });

  it("is checked per item under a template: a chart per subject, only the long one refused", () => {
    const components: Component[] = [
      { id: "root", component: "Column", children: { componentId: "subject", path: "/subjects" } },
      { id: "subject", component: "Chart", kind: "bar", points: { path: "scores" } },
    ];
    const subjects = [{ scores: points(4) }, { scores: points(CHART_MAX_POINTS.bar + 2) }];
    expect(checkBoundLists({ components }, { subjects })).toMatchObject({ ok: false, errors: [{ path: "/data/subjects/1/scores" }] });
    expect(checkBoundLists({ components }, { subjects: subjects.slice(0, 1) })).toEqual({ ok: true });
  });

  it("never throws and refuses the prototype's keys written in a point", () => {
    const hostile = JSON.parse('[{ "label": "a", "value": 1, "__proto__": { "polluted": true } }]');
    expect(refusal(chart({ kind: "bar", points: hostile }))).toMatchObject({ path: "/components/0/points/0/__proto__", message: "a point has no __proto__" });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    for (const list of [null, 7, "x", [null], [[1, 2]], [{ label: "a", value: Number.NaN }], [{ label: "a\u0007", value: 1 }]]) {
      expect(() => checkBoundLists({ components: bound("bar") }, { points: list })).not.toThrow();
      expect(() => validateCardStructure(chart({ kind: "bar", points: list }))).not.toThrow();
    }
    expect(refusal(chart({ kind: "bar", points: [{ label: "a\u0007", value: 1 }] }))).toMatchObject({ message: "control characters are not allowed" });
  });
});

describe("Chart: the node count", () => {
  it("counts a node per bar or point, written or bound, up to the kind's cap", () => {
    expect(countRenderedNodes(chart({ kind: "bar", points: SPENDING }), {})).toBe(1 + SPENDING.length);
    const components = [{ id: "root", component: "Chart", kind: "bar", points: { path: "/points" } }];
    expect(countRenderedNodes({ components }, { points: points(5) })).toBe(6);
    expect(countRenderedNodes({ components }, { points: points(40) })).toBe(1 + CHART_MAX_POINTS.bar);
    expect(countRenderedNodes({ components: [{ ...components[0], kind: "line" }] }, { points: points(70) })).toBe(1 + CHART_MAX_POINTS.line);
  });
});

describe("Chart: the one reading the card and the channels share", () => {
  it("reads each point on one line, the highest (the first of a tie), the highlighted one and a line's two names", () => {
    const read = readChart({
      kind: "line",
      points: [{ label: " Week\n1 ", value: 3, compare: 1 }, { label: 2, value: 9, compare: 2 }, { label: "Week 3", value: 9 }],
      highlight: "Week 3",
      series: ["You", "Class"],
    });
    expect(read).toEqual({
      kind: "line",
      points: [{ label: "Week 1", value: 3, compare: 1 }, { label: "2", value: 9, compare: 2 }, { label: "Week 3", value: 9 }],
      top: 1,
      mark: 2,
      names: ["You", "Class"],
    });
  });

  it("drops what it cannot draw: a point with no label or no number, compare on a bar, names with no second line", () => {
    const read = readChart({ kind: "bar", points: [{ label: "a", value: 1, compare: 4 }, { label: "", value: 2 }, { label: "b", value: "3" }, null, "x"], series: ["x", "y"] });
    expect(read).toEqual({ kind: "bar", points: [{ label: "a", value: 1 }], top: 0, mark: -1, names: null });
    expect(readChart(null)).toEqual({ kind: "bar", points: [], top: -1, mark: -1, names: null });
    expect(readChart({ kind: "line", points: [{ label: "a", value: 1, compare: 2 }], series: ["only one"] }).names).toBeNull();
  });

  it("writes a value with its unit: a currency sign before, a percentage straight after, any other unit after a space", () => {
    expect(chartValueText(1204.5, "£", "en-GB")).toBe("£1,204.5");
    expect(chartValueText(-42.125, "€", "en-GB")).toBe("-€42.13");
    expect(chartValueText(62, "%", "en-GB")).toBe("62%");
    expect(chartValueText(12.5, " kg ", "en-GB")).toBe("12.5 kg");
    expect(chartValueText(40, "votes", "en-GB")).toBe("40 votes");
    expect(chartValueText(1234567, undefined, "en-GB")).toBe("1,234,567");
    expect(chartValueText(1234.5, "€", "de-DE")).toBe("€1.234,5");
  });
});
