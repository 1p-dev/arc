import { describe, expect, it } from "vitest";
import {
  CHOICE_COMPONENT_NAMES,
  COLLECTION_COMPONENT_NAMES,
  COMPONENTS,
  ICONS,
  INPUT_COMPONENT_NAMES,
  LIMITS,
  RATING_DEFAULT_SCALE,
  RATING_MAX_SCALE,
  readRouteStops,
  validateCardStructure,
} from "./a2ui-chat-catalogue.mjs";

/**
 * The components added under DECISIONS 61, because a recipe could not be
 * composed from what the catalogue had: each prop with a case that is stored
 * (normalised where the canon fixes a small slip) and a wrong use refused at
 * its JSON pointer with a hint that says what to write instead.
 */

type Component = Record<string, unknown> & { id: string; component: string };

const one = (component: string, props: Record<string, unknown>) => ({
  components: [{ id: "root", component, ...props }],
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
  expect(result.ok).toBe(false);
  if (result.ok) {
    throw new Error("unreachable");
  }
  return result.errors[0];
}

describe("Route: a journey line", () => {
  const route = (props: Record<string, unknown>) => one("Route", { from: "LHR", to: "MUC", ...props });

  it("is a display component with no children, taken by no choice, input or collection list", () => {
    expect(COMPONENTS.Route.children).toBe("none");
    expect(Object.keys(COMPONENTS.Route.props).toSorted()).toEqual([
      "accessibility",
      "duration",
      "from",
      "icon",
      "stops",
      "to",
      "weight",
    ]);
    expect(COMPONENTS.Route.props.from).toMatchObject({ kind: "object", required: true, bindable: true });
    expect(COMPONENTS.Route.props.to).toMatchObject({ kind: "object", required: true, bindable: true });
    expect(COMPONENTS.Route.props.duration).toMatchObject({
      kind: "string",
      bindable: true,
      max: LIMITS.maxLabelChars,
    });
    expect(COMPONENTS.Route.props.stops).toMatchObject({ kind: "string", bindable: true, max: LIMITS.maxLabelChars });
    expect(COMPONENTS.Route.props.icon).toMatchObject({ kind: "enum", enum: ICONS });
    for (const list of [CHOICE_COMPONENT_NAMES, INPUT_COMPONENT_NAMES, COLLECTION_COMPONENT_NAMES]) {
      expect(list).not.toContain("Route");
    }
  });

  it("stores the demo's flight row: both ends with a time and an airport, the duration, the stops and the icon", () => {
    const input = route({
      from: { label: "07:15", sublabel: "LHR" },
      to: { label: "10:05", sublabel: "MUC" },
      duration: "1h 50m",
      stops: "Direct",
      icon: "plane",
    });
    expect(stored(input)).toEqual(input.components[0]);
  });

  it("reads a bare string end as its label, and stores a count of stops as its digits", () => {
    const component = stored(route({ from: "07:15", to: { label: "10:05" }, stops: 0 }));
    expect(component.from).toEqual({ label: "07:15" });
    expect(component.to).toEqual({ label: "10:05" });
    expect(component.stops).toBe("0");
    expect(stored(route({ stops: 2 })).stops).toBe("2");
  });

  it("binds per item: each end whole, the duration and the stops, by relative or absolute path", () => {
    const component = stored(
      route({
        from: { path: "from" },
        to: { path: "/legs/0/to" },
        duration: { path: "duration" },
        stops: { path: "stops" },
      }),
    );
    expect(component).toMatchObject({
      from: { path: "from" },
      to: { path: "/legs/0/to" },
      duration: { path: "duration" },
      stops: { path: "stops" },
    });
  });

  it("refuses a binding on a field inside an end, and says to bind the whole end", () => {
    expect(refusal(route({ from: { label: { path: "depart" }, sublabel: "LHR" } }))).toEqual({
      path: "/components/0/from/label",
      message: "label takes a literal string here",
      hint: 'bind the whole end instead: "from": { "path": "from" }, with { label, sublabel } in the data',
    });
  });

  it("refuses an end that is not a label or { label, sublabel }, with the shape written out", () => {
    expect(refusal(route({ to: 1005 }))).toEqual({
      path: "/components/0/to",
      message: "a route's to is { label, sublabel? }",
      hint: '{ "label": "10:05", "sublabel": "MUC" }',
    });
    expect(refusal(route({ from: { time: "07:15" } }))).toEqual({
      path: "/components/0/from/time",
      message: "a route's from has no time",
      hint: "one of label, sublabel",
    });
    expect(refusal(route({ from: { sublable: "LHR", label: "07:15" } }))).toMatchObject({
      path: "/components/0/from/sublable",
      hint: "did you mean sublabel?",
    });
    expect(refusal(route({ from: { sublabel: "LHR" } }))).toMatchObject({
      path: "/components/0/from/label",
      message: "a route's from needs label",
    });
  });

  it("refuses a route with no end, naming the shape", () => {
    expect(refusal(one("Route", { to: "MUC" }))).toEqual({
      path: "/components/0/from",
      message: "Route needs from",
      hint: '{ "label": "07:15", "sublabel": "LHR" }: where the journey starts',
    });
    expect(refusal(one("Route", { from: "LHR" }))).toMatchObject({
      path: "/components/0/to",
      hint: expect.stringContaining("where it ends"),
    });
  });

  it("refuses a count of stops that is not a whole number, and stops that are neither a count nor a label", () => {
    for (const stops of [-1, 1.5, 1000]) {
      expect(refusal(route({ stops }))).toEqual({
        path: "/components/0/stops",
        message: "a count of stops is a whole number, 0 or more",
        hint: 'or a short label such as "Direct"',
      });
    }
    expect(refusal(route({ stops: true }))).toEqual({
      path: "/components/0/stops",
      message: "expected a string",
      hint: 'a count such as 1, or a short label such as "Direct"',
    });
    expect(refusal(route({ duration: 110 }))).toEqual({
      path: "/components/0/duration",
      message: "expected a string",
      hint: 'a short label such as "1h 50m"',
    });
  });

  it("draws an icon from the catalogue's list only, never a reserved one", () => {
    expect(stored(route({ icon: "plane" })).icon).toBe("plane");
    expect(refusal(route({ icon: "train" }))).toMatchObject({
      path: "/components/0/icon",
      message: 'unknown icon "train"',
    });
    expect(refusal(route({ icon: "planes" }))).toMatchObject({
      path: "/components/0/icon",
      hint: "did you mean plane?",
    });
    expect(refusal(route({ icon: "credit-card" }))).toMatchObject({
      path: "/components/0/icon",
      message: 'icon "credit-card" is reserved',
    });
    expect(refusal(route({ icon: { path: "icon" } }))).toMatchObject({ path: "/components/0/icon" });
  });

  it("holds every label, the duration and the stops to the label cap", () => {
    const long = "x".repeat(LIMITS.maxLabelChars + 1);
    expect(refusal(route({ from: long }))).toMatchObject({
      path: "/components/0/from",
      message: `at most ${LIMITS.maxLabelChars} characters (got ${long.length})`,
    });
    expect(refusal(route({ to: { label: "MUC", sublabel: long } }))).toMatchObject({
      path: "/components/0/to/sublabel",
    });
    expect(refusal(route({ duration: long }))).toMatchObject({ path: "/components/0/duration" });
    expect(refusal(route({ stops: long }))).toMatchObject({ path: "/components/0/stops" });
  });

  it("refuses hostile ends with a located error and never throws", () => {
    expect(refusal(route({ from: { path: "/__vault/stripe" } }))).toMatchObject({
      path: "/components/0/from/path",
      message: "only a VaultField may bind under /__vault",
    });
    expect(refusal(route({ from: JSON.parse('{"label":"LHR","__proto__":{"polluted":true}}') }))).toMatchObject({
      path: "/components/0/from/__proto__",
    });
    expect(refusal(route({ to: { label: "MUC\u0000" } }))).toMatchObject({
      path: "/components/0/to/label",
      message: "control characters are not allowed",
    });
    expect(refusal(route({ stops: { call: "regex", args: {} } }))).toMatchObject({ path: "/components/0/stops/call" });
    let bomb: unknown = "deep";
    for (let i = 0; i < 5000; i += 1) {
      bomb = { label: bomb };
    }
    expect(() => validateCardStructure(route({ from: bomb }))).not.toThrow();
    expect(validateCardStructure(route({ from: bomb })).ok).toBe(false);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
});

describe("readRouteStops: what a route's stops say, for the card and the channels alike", () => {
  it.each([
    [0, { count: 0 }],
    [2, { count: 2 }],
    ["0", { count: 0 }],
    ["1", { count: 1 }],
    ["1 stop", { count: 1, label: "1 stop" }],
    ["2 escales", { count: 2, label: "2 escales" }],
    ["  1 stop in AMS ", { count: 1, label: "1 stop in AMS" }],
    ["Direct", { label: "Direct" }],
    ["Direkt", { label: "Direkt" }],
    ["Nonstop 2", { label: "Nonstop 2" }],
  ])("reads %j as %j", (value, read) => {
    expect(readRouteStops(value)).toEqual(read);
  });

  it.each([[""], ["   "], [-1], [1.5], [null], [undefined], [true], [{ count: 1 }]])(
    "reads %j as nothing to count or say",
    (value) => {
      expect(readRouteStops(value)).toBeNull();
    },
  );

  it("reads a run of more than three digits as a label, never a count", () => {
    expect(readRouteStops("1234")).toEqual({ label: "1234" });
  });
});

describe("Rating: stars", () => {
  const rating = (props: Record<string, unknown>) => one("Rating", { value: 4.6, ...props });

  it("is a display component with no children, taken by no choice, input or collection list", () => {
    expect(COMPONENTS.Rating.children).toBe("none");
    expect(Object.keys(COMPONENTS.Rating.props).toSorted()).toEqual([
      "accessibility",
      "count",
      "label",
      "scale",
      "value",
      "weight",
    ]);
    expect(COMPONENTS.Rating.props.value).toMatchObject({ kind: "number", required: true, bindable: true });
    expect(COMPONENTS.Rating.props.count).toMatchObject({ kind: "number", bindable: true });
    expect(COMPONENTS.Rating.props.label).toMatchObject({ kind: "string", bindable: true, max: LIMITS.maxLabelChars });
    expect(COMPONENTS.Rating.props.scale).toEqual({ kind: "number" });
    expect([RATING_DEFAULT_SCALE, RATING_MAX_SCALE]).toEqual([5, 10]);
    for (const list of [CHOICE_COMPONENT_NAMES, INPUT_COMPONENT_NAMES, COLLECTION_COMPONENT_NAMES]) {
      expect(list).not.toContain("Rating");
    }
  });

  it("stores a value on five stars with its count and its word, halves and tenths alike, and a score out of ten", () => {
    expect(stored(rating({ count: 1204, label: "Excellent" }))).toEqual({
      id: "root",
      component: "Rating",
      value: 4.6,
      count: 1204,
      label: "Excellent",
    });
    for (const value of [0, 0.5, 4.5, 4.75, RATING_DEFAULT_SCALE]) {
      expect(stored(rating({ value })).value).toBe(value);
    }
    expect(stored(rating({ value: 8.6, scale: 10, count: 0 }))).toMatchObject({ value: 8.6, scale: 10, count: 0 });
  });

  it("binds the value, the count and the word per item, never the scale", () => {
    expect(
      stored(rating({ value: { path: "rating" }, count: { path: "/stays/0/reviews" }, label: { path: "verdict" } })),
    ).toMatchObject({
      value: { path: "rating" },
      count: { path: "/stays/0/reviews" },
      label: { path: "verdict" },
    });
    expect(refusal(rating({ scale: { path: "scale" } }))).toEqual({
      path: "/components/0/scale",
      message: "scale takes a literal number, not a binding",
    });
  });

  it("refuses words for the value and the count, saying where the words go (ruling 52)", () => {
    for (const value of ["Excellent", "4.6", "4.6/5"]) {
      expect(refusal(rating({ value }))).toEqual({
        path: "/components/0/value",
        message: "expected a number",
        hint: 'a number such as 4.6; words such as "Excellent" go in label',
      });
    }
    expect(refusal(rating({ count: "1,204 reviews" }))).toEqual({
      path: "/components/0/count",
      message: "expected a number",
      hint: "the number of reviews, such as 1204; the card formats it",
    });
    expect(refusal(one("Rating", { count: 3 }))).toEqual({
      path: "/components/0/value",
      message: "Rating needs value",
      hint: 'a number such as 4.6; words such as "Excellent" go in label',
    });
  });

  it("refuses a value off its scale, with the scale it needs", () => {
    expect(refusal(rating({ value: 8.6 }))).toEqual({
      path: "/components/0/value",
      message: "value is from 0 to 5 (got 8.6)",
      hint: 'a score out of 10 sets "scale": 10',
    });
    expect(refusal(rating({ value: 86 }))).toEqual({
      path: "/components/0/value",
      message: "value is from 0 to 5 (got 86)",
      hint: "a score out of more than 10, or a percentage, is a Text",
    });
    expect(refusal(rating({ value: 6, scale: 5 }))).toEqual({
      path: "/components/0/value",
      message: "value is from 0 to 5 (got 6)",
      hint: "set scale to the top of the score's own scale",
    });
    expect(refusal(rating({ value: -0.5 }))).toEqual({
      path: "/components/0/value",
      message: "value is from 0 to 5 (got -0.5)",
      hint: "a rating is 0 or more",
    });
  });

  it("refuses a scale that is not a whole number from 1 to 10, and a count that is not a whole number", () => {
    for (const scale of [0, 4.5, 11, 100, -5]) {
      expect(refusal(rating({ value: 1, scale }))).toEqual({
        path: "/components/0/scale",
        message: `scale is a whole number from 1 to 10 (got ${scale})`,
        hint: "leave it out for 5 stars; 10 for a score out of 10",
      });
    }
    for (const count of [1.2, -1]) {
      expect(refusal(rating({ count }))).toEqual({
        path: "/components/0/count",
        message: `count is a whole number of reviews, 0 or more (got ${count})`,
        hint: "1204, not 1.2k; the card formats it",
      });
    }
  });

  it("refuses hostile values with a located error and never throws", () => {
    expect(refusal(rating({ value: Number.POSITIVE_INFINITY }))).toMatchObject({
      path: "/components/0/value",
      message: "expected a number",
    });
    expect(refusal(rating({ value: { path: "/__vault/x" } }))).toMatchObject({
      path: "/components/0/value/path",
      message: "only a VaultField may bind under /__vault",
    });
    expect(refusal(rating({ label: "x".repeat(LIMITS.maxLabelChars + 1) }))).toMatchObject({
      path: "/components/0/label",
    });
    expect(refusal(rating({ label: "Good\u0007" }))).toMatchObject({
      path: "/components/0/label",
      message: "control characters are not allowed",
    });
    expect(() =>
      validateCardStructure(rating({ value: { call: "formatNumber", args: { value: { path: "x" } } } })),
    ).not.toThrow();
  });
});
