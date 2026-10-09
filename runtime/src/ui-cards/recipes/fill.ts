/**
 * Using an a2ui recipe as it is (planning/ui-cards DECISIONS 68): `ui_show`
 * with `recipe` and `data` and no `components` shows the recipe's own
 * components over the agent's data. On mai the agent fetched the flights
 * recipe and rewrote its components (a Column of a Route, one caption with the
 * date, airline and price, and a link), so the operator saw none of the
 * layout the recipes were built to match. A fill keeps the layout: the
 * components are the recipe's, verbatim, and only the data is the agent's.
 *
 * What a fill takes, beside the data:
 *
 * - The head: the agent's title, else the recipe's; the agent's summary, else
 *   the recipe's only when the title is the recipe's too. A sample's line
 *   under the agent's own title would be someone else's facts.
 * - The final actions: the recipe's, unless the agent passes its own. An
 *   empty list makes a display card, and a show-me ask drops the pick: a
 *   selector whose action the recipe made final and the agent left out loses
 *   that action (the footer and its button), where the canon lets it go
 *   without one. A Button keeps its action, which the canon requires.
 *
 * The data is checked against the recipe's sample, which is the documented
 * shape: an object where the sample has one, a list where it has a list (any
 * length, unless the recipe draws a fixed number, a tab or a column per
 * item), a text or a number where it has one, and no key the sample does not
 * have, since a key nothing reads draws nothing. A value left out draws
 * nothing, as the views already do, except what a card cannot do without: a
 * pick's value and title, a fact's label, a tab's title, a button's words.
 * Each refusal is at a JSON pointer into `data` with a hint naming the
 * sample's keys. The card is then built by `ui_show`'s own build, so the
 * canon validator, the media checks and the stored record are a components
 * call's.
 *
 * Pure: no store, no clock, no recipe loading. `ui_show`, the transcript
 * rebuild and the fluency harness call it with the recipe in hand.
 */

import { COMPONENTS, LIMITS, RECORD_FIELDS } from "../../canon/a2ui-chat-catalogue.mjs";
import { boundedLevenshteinDistance } from "../../utils/bounded-levenshtein.js";
import type { LocatedError } from "../types.js";
import type { Recipe, RecipeComponent } from "./index.js";

/** What the details of a filled card's `ui_show` result keep, so a rebuild draws the card as it was shown. */
export const FILL_DETAILS_KEY = "fill";

/**
 * The option lists the canon checks field by field but does not table in
 * `RECORD_FIELDS` (its `checkOptionList`): each option needs a value and a
 * label. Pinned to the canon by `fill.test.ts`.
 */
export const OPTION_LIST_FIELDS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  "ChoicePicker.options": Object.freeze(["value", "label"]),
  "Segmented.options": Object.freeze(["value", "label"]),
});

/** A bound value the card cannot draw without: a Button's words (a button with no label is a blank pill). */
const REQUIRED_BOUND_PROPS: ReadonlySet<string> = new Set(["Button.label"]);

/** The selectors whose action a fill may drop: the canon lets them stand without one. */
function actionIsOptional(component: string): boolean {
  const spec = (COMPONENTS as Record<string, { props: Record<string, { kind: string; required?: boolean }> }>)[component];
  return Boolean(spec?.props.action) && spec?.props.action?.kind === "action" && spec.props.action.required !== true;
}

/**
 * Whether `ui_show`'s arguments ask to use a recipe as it is: a recipe and data. Components sent beside them are
 * ignored: an agent that names a recipe and gives its data gets the recipe (it rewrote the recipe's row and lost the
 * design, chat 9bea88c1, 2026-10-10); a custom layout is components without a recipe.
 */
export function isRecipeFill(args: Record<string, unknown>): boolean {
  return typeof args.recipe === "string" && args.data !== undefined;
}

/** The card a fill shows, as `ui_show` builds it from components, and as the details of its result keep it. */
export type FilledCard = {
  title: string;
  summary?: string;
  components: RecipeComponent[];
  finalActions: unknown;
};

export type FillOutcome =
  | {
      ok: true;
      /** The arguments `ui_show`'s build takes: the card plus the agent's data and wait. */
      show: Record<string, unknown>;
      /** What the result's details keep for the rebuild (`FILL_DETAILS_KEY`), the recipe named. */
      details: { recipe: string } & FilledCard;
    }
  | { ok: false; errors: LocatedError[] };

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

const isBinding = (value: unknown): value is { path: string } =>
  isPlainObject(value) && Object.keys(value).length === 1 && typeof value.path === "string";

const own = (value: unknown): string | undefined => (typeof value === "string" && value.trim() ? value : undefined);

/**
 * The recipe's card with the agent's head, final actions and data (see the
 * module note), or the data's refusals. The data is checked first; the build
 * that follows checks everything else.
 */
export function fillRecipe(recipe: Recipe, args: Record<string, unknown>): FillOutcome {
  const errors = checkFillData(recipe, args.data);
  if (errors.length > 0) {
    return { ok: false, errors };
  }
  const title = own(args.title) ?? recipe.title;
  const summary = own(args.summary) ?? (own(args.title) ? undefined : recipe.summary);
  const recipeFinal = recipe.finalActions ?? [];
  const finalActions: unknown = args.finalActions !== undefined ? args.finalActions : recipeFinal;
  const kept = Array.isArray(finalActions) ? new Set(finalActions.filter((name): name is string => typeof name === "string").map((name) => name.trim())) : null;
  // A pick is dropped only for final actions the card declares: a name it does not is refused by the build, which
  // names the declared ones, and those are the recipe's.
  const declared = new Set(recipe.components.map((component) => (component.action as { event?: { name?: unknown } } | undefined)?.event?.name));
  const dropped = kept && [...kept].every((name) => declared.has(name)) ? recipeFinal.filter((name) => !kept.has(name)) : [];
  const components = recipe.components.map((component) => {
    const event = (component.action as { event?: { name?: unknown } } | undefined)?.event;
    if (dropped.length > 0 && typeof event?.name === "string" && dropped.includes(event.name) && actionIsOptional(component.component)) {
      const rest: Record<string, unknown> = { ...component };
      delete rest.action;
      return rest as RecipeComponent;
    }
    return component;
  });
  const card: FilledCard = { title, ...(summary ? { summary } : {}), components, finalActions };
  return {
    ok: true,
    show: { ...card, data: args.data, ...(args.wait !== undefined ? { wait: args.wait } : {}) },
    details: { recipe: recipe.name, ...card },
  };
}

// ── The sample's shape ─────────────────────────────────────────────────────

type Shape =
  | { kind: "object"; keys: Map<string, Shape> }
  | { kind: "list"; item: Shape | null }
  | { kind: "text" }
  | { kind: "boolean" }
  | { kind: "any" };

function shapeOf(value: unknown): Shape {
  if (Array.isArray(value)) {
    return { kind: "list", item: value.reduce<Shape | null>((merged, item) => (merged ? mergeShapes(merged, shapeOf(item)) : shapeOf(item)), null) };
  }
  if (isPlainObject(value)) {
    return { kind: "object", keys: new Map(Object.entries(value).map(([key, inner]) => [key, shapeOf(inner)])) };
  }
  if (typeof value === "string" || typeof value === "number") {
    return { kind: "text" };
  }
  return typeof value === "boolean" ? { kind: "boolean" } : { kind: "any" };
}

/**
 * Two items of one sample list: their keys together (the stays that have a rating and the one that has none), a key
 * only the second has placed after the key it follows there, so the sample's order reads as one record's.
 */
function mergeShapes(left: Shape, right: Shape): Shape {
  if (left.kind === "object" && right.kind === "object") {
    const order = [...left.keys.keys()];
    let previous: string | undefined;
    for (const key of right.keys.keys()) {
      if (!left.keys.has(key)) {
        order.splice(previous === undefined ? 0 : order.indexOf(previous) + 1, 0, key);
      }
      previous = key;
    }
    const keys = new Map<string, Shape>();
    for (const key of order) {
      const [mine, theirs] = [left.keys.get(key), right.keys.get(key)];
      keys.set(key, mine && theirs ? mergeShapes(mine, theirs) : ((mine ?? theirs) as Shape));
    }
    return { kind: "object", keys };
  }
  if (left.kind === "list" && right.kind === "list") {
    return { kind: "list", item: left.item && right.item ? mergeShapes(left.item, right.item) : (left.item ?? right.item) };
  }
  return left.kind === right.kind ? left : { kind: "any" };
}

/** The sample's shape in a line, as the refusals' hint and the vary lines name it: `{ flights: [{ value, title, from: { label }, ... }] }`. */
export function describeSampleShape(sample: Record<string, unknown> | undefined): string {
  const describe = (shape: Shape, depth: number): string => {
    if (shape.kind === "object") {
      const parts = [...shape.keys].map(([key, inner]) => (inner.kind === "object" || inner.kind === "list") && depth < 3 ? `${key}: ${describe(inner, depth + 1)}` : key);
      return `{ ${parts.join(", ")} }`;
    }
    if (shape.kind === "list") {
      return shape.item && (shape.item.kind === "object" || shape.item.kind === "list") ? `[${describe(shape.item, depth + 1)}]` : "[...]";
    }
    return "...";
  };
  return describe(shapeOf(sample ?? {}), 0);
}

/**
 * The sample's keys as a vary line names them: the top-level keys, a list of
 * records with its records' keys after a colon, the groups apart by
 * semicolons: `flights: value, title, from, ...`; `columns: value, title,
 * image, alt, href; rows: label, cells; verdict`.
 */
export function sampleKeysLine(sample: Record<string, unknown> | undefined): string {
  const groups: string[] = [];
  let plain: string[] = [];
  for (const [key, value] of Object.entries(sample ?? {})) {
    const shape = shapeOf(value);
    if (shape.kind === "list" && shape.item?.kind === "object") {
      if (plain.length > 0) {
        groups.push(plain.join(", "));
        plain = [];
      }
      groups.push(`${key}: ${[...shape.item.keys.keys()].join(", ")}`);
    } else {
      plain.push(key);
    }
  }
  if (plain.length > 0) {
    groups.push(plain.join(", "));
  }
  return groups.join("; ");
}

// ── What the components read ───────────────────────────────────────────────

/** A pattern over the data: path segments, `*` for each item of a list a template repeats over, digits for one item. */
type Pattern = string[];

type Reads = {
  /** Lists the card draws a fixed number of (a tab, a column or a row per item): pattern key to the count. */
  fixed: Map<string, number>;
  /** Values the card cannot draw without, by pattern, with what reads them. */
  required: Array<{ pattern: Pattern; reader: string }>;
  /** Record lists bound whole (a pick's options, a fact list): their pattern, reader, required fields and cap. */
  records: Array<{ pattern: Pattern; reader: string; fields: readonly string[]; max?: number; unique?: string }>;
};

const keyOf = (pattern: Pattern): string => `/${pattern.map((segment) => (/^\d+$/.test(segment) ? "*" : segment)).join("/")}`;

function segmentsOf(path: string): string[] {
  return path
    .split("/")
    .filter((segment) => segment !== "")
    .map((segment) => segment.replace(/~1/g, "/").replace(/~0/g, "~"));
}

/** Where a binding reads: an absolute path as it is, a relative one under the template item it sits in. */
function resolvePattern(path: string, scope: Pattern): Pattern {
  return path.startsWith("/") ? segmentsOf(path) : [...scope, ...segmentsOf(path)];
}

const PROP_SPECS = COMPONENTS as Record<string, { props: Record<string, { kind: string; max?: number }> }>;

/** Walk the recipe's components from the root, each under the template item it is drawn for, and note what they read. */
function readsOf(components: readonly RecipeComponent[]): Reads {
  const byId = new Map(components.map((component) => [component.id, component]));
  const reads: Reads = { fixed: new Map(), required: [], records: [] };
  const seen = new Set<string>();
  const note = (pattern: Pattern) => {
    // Each digit names one item of a list the card draws a fixed number of: the most named is the count.
    pattern.forEach((segment, index) => {
      if (/^\d+$/.test(segment)) {
        const list = keyOf(pattern.slice(0, index));
        reads.fixed.set(list, Math.max(reads.fixed.get(list) ?? 0, Number(segment) + 1));
      }
    });
  };
  const visit = (id: unknown, scope: Pattern, depth: number): void => {
    if (typeof id !== "string" || depth > 32) {
      return;
    }
    const component = byId.get(id);
    const at = `${id}@${scope.join("/")}`;
    if (!component || seen.has(at)) {
      return;
    }
    seen.add(at);
    const name = component.component;
    for (const [prop, value] of Object.entries(component)) {
      if (prop === "id" || prop === "component") {
        continue;
      }
      const spec = PROP_SPECS[name]?.props[prop];
      const reader = `${name}.${prop}`;
      if (spec?.kind === "action") {
        continue;
      }
      if (spec?.kind === "children" || spec?.kind === "child") {
        if (Array.isArray(value)) {
          for (const child of value) {
            visit(child, scope, depth + 1);
          }
        } else if (isPlainObject(value) && typeof value.componentId === "string" && typeof value.path === "string") {
          const list = resolvePattern(value.path, scope);
          note(list);
          visit(value.componentId, [...list, "*"], depth + 1);
        } else {
          visit(value, scope, depth + 1);
        }
        continue;
      }
      if (isBinding(value)) {
        const pattern = resolvePattern(value.path, scope);
        note(pattern);
        if (REQUIRED_BOUND_PROPS.has(reader)) {
          reads.required.push({ pattern, reader });
        }
        const recordFields = (RECORD_FIELDS as Record<string, Record<string, { required?: boolean; kind: string }>>)[reader];
        const fields = recordFields
          ? Object.entries(recordFields)
              .filter(([, field]) => field.required && field.kind !== "child")
              .map(([field]) => field)
          : OPTION_LIST_FIELDS[reader];
        if (fields) {
          // A pick's options are told apart by their values; a fact's value is only words.
          reads.records.push({ pattern, reader, fields, ...(spec?.max ? { max: spec.max } : {}), ...(prop === "options" ? { unique: "value" } : {}) });
        }
        continue;
      }
      if (Array.isArray(value)) {
        // A literal record list (Tabs.tabs): its records' bound fields, and the components they name.
        const recordFields = (RECORD_FIELDS as Record<string, Record<string, { required?: boolean; kind: string }>>)[reader] ?? {};
        for (const record of value) {
          if (!isPlainObject(record)) {
            continue;
          }
          for (const [field, inner] of Object.entries(record)) {
            if (recordFields[field]?.kind === "child") {
              visit(inner, scope, depth + 1);
            } else if (isBinding(inner)) {
              const pattern = resolvePattern(inner.path, scope);
              note(pattern);
              if (recordFields[field]?.required) {
                reads.required.push({ pattern, reader: `${reader}.${field}` });
              }
            }
          }
        }
      }
    }
  };
  visit("root", [], 0);
  return reads;
}

/** Every place a pattern reaches in the data, with what is there (undefined where nothing is). */
function expand(pattern: Pattern, data: unknown): Array<{ at: string[]; value: unknown }> {
  let found: Array<{ at: string[]; value: unknown }> = [{ at: [], value: data }];
  for (const segment of pattern) {
    const next: Array<{ at: string[]; value: unknown }> = [];
    for (const { at, value } of found) {
      if (segment === "*") {
        if (Array.isArray(value)) {
          value.forEach((item, index) => next.push({ at: [...at, String(index)], value: item }));
        }
      } else if (Array.isArray(value)) {
        next.push({ at: [...at, segment], value: /^\d+$/.test(segment) ? value[Number(segment)] : undefined });
      } else if (isPlainObject(value)) {
        next.push({ at: [...at, segment], value: Object.prototype.hasOwnProperty.call(value, segment) ? value[segment] : undefined });
      } else {
        next.push({ at: [...at, segment], value: undefined });
      }
    }
    found = next;
  }
  return found;
}

const pointerOf = (at: readonly string[]): string => `/data${at.map((segment) => `/${segment.replace(/~/g, "~0").replace(/\//g, "~1")}`).join("")}`;

const present = (value: unknown): boolean =>
  value !== undefined && value !== null && !(typeof value === "string" && value.trim() === "");

/** The nearest of `names` to `name`, at most two edits (one for a short name), for a refusal's "did you mean". */
function nearest(name: string, names: readonly string[]): string | undefined {
  let best: { name: string; distance: number } | undefined;
  for (const candidate of names) {
    const distance = boundedLevenshteinDistance(name.toLowerCase(), candidate.toLowerCase(), name.length >= 5 ? 2 : 1);
    if (distance !== null && (!best || distance < best.distance)) {
      best = { name: candidate, distance };
    }
  }
  return best?.name;
}

/**
 * What is wrong with `data` as a fill of `recipe`, at JSON pointers into it
 * (`/data/flights/2/price`); empty when it is shaped like the sample. At most
 * eight, as every `ui_show` refusal.
 */
export function checkFillData(recipe: Recipe, data: unknown): LocatedError[] {
  const errors: LocatedError[] = [];
  const shapeHint = `${recipe.name} takes data shaped like its sample: ${describeSampleShape(recipe.data)}`;
  const fail = (at: readonly string[], message: string, lead?: string) => {
    if (errors.length < 8) {
      errors.push({ path: pointerOf(at), message, hint: lead ? `${lead} ${shapeHint}` : shapeHint });
    }
  };
  if (!isPlainObject(data)) {
    fail([], "data must be an object shaped like the recipe's sample");
    return errors;
  }
  if (!recipe.data || Object.keys(recipe.data).length === 0) {
    errors.push({ path: "/data", message: `the ${recipe.name} recipe has no data to fill`, hint: "Send its components adapted, with your own values." });
    return errors;
  }
  if (Object.keys(data).length === 0) {
    fail([], "data is empty: send the values to show");
    return errors;
  }
  const reads = readsOf(recipe.components);
  const walk = (value: unknown, shape: Shape, at: string[]): void => {
    if (errors.length >= 8 || shape.kind === "any") {
      return;
    }
    if (value === null) {
      fail(at, "null: leave out a value you do not have");
      return;
    }
    if (shape.kind === "object") {
      if (!isPlainObject(value)) {
        fail(at, "must be an object, as in the sample");
        return;
      }
      const known = [...shape.keys.keys()];
      for (const [key, inner] of Object.entries(value)) {
        const expected = shape.keys.get(key);
        if (!expected) {
          const guess = nearest(key, known);
          fail([...at, key], `not a key of the ${recipe.name} recipe's data here (${known.join(", ")})`, guess ? `did you mean "${guess}"?` : undefined);
          continue;
        }
        walk(inner, expected, [...at, key]);
      }
      return;
    }
    if (shape.kind === "list") {
      if (!Array.isArray(value)) {
        fail(at, "must be a list, as in the sample");
        return;
      }
      const fixed = reads.fixed.get(keyOf(at));
      if (fixed !== undefined && value.length !== fixed) {
        fail(at, `this recipe draws exactly ${fixed} here (got ${value.length})`, `send ${fixed}, or send the recipe's components adapted for another count.`);
        return;
      }
      if (value.length > LIMITS.maxListItems) {
        fail(at, `at most ${LIMITS.maxListItems} items (got ${value.length})`);
        return;
      }
      if (shape.item) {
        value.forEach((item, index) => walk(item, shape.item as Shape, [...at, String(index)]));
      }
      return;
    }
    if (shape.kind === "boolean") {
      if (typeof value !== "boolean") {
        fail(at, "must be true or false, as in the sample");
      }
      return;
    }
    if (!(typeof value === "string" || (typeof value === "number" && Number.isFinite(value)))) {
      fail(at, "must be a text or a number, as in the sample");
    }
  };
  walk(data, shapeOf(recipe.data ?? {}), []);
  if (errors.length > 0) {
    return errors;
  }
  // What the card cannot draw without, and the lists a component takes whole.
  for (const { pattern, reader } of reads.required) {
    for (const { at, value } of expand(pattern, data)) {
      if (!present(value)) {
        fail(at, `missing: the card's ${reader} reads it`);
      }
    }
  }
  for (const { pattern, reader, fields, max, unique } of reads.records) {
    for (const { at, value } of expand(pattern, data)) {
      if (!Array.isArray(value)) {
        continue;
      }
      if (max !== undefined && value.length > max) {
        fail(at, `at most ${max} here, the most a ${reader} takes (got ${value.length})`);
        continue;
      }
      const values = new Set<unknown>();
      value.forEach((item, index) => {
        for (const field of fields) {
          if (!isPlainObject(item) || !present(item[field])) {
            fail([...at, String(index), field], `missing: each item needs ${fields.join(" and ")}, which the card's ${reader} reads`);
          }
        }
        if (unique && isPlainObject(item) && present(item[unique])) {
          if (values.has(item[unique])) {
            fail([...at, String(index), unique], `${JSON.stringify(item[unique])} repeats: each item needs its own ${unique}`);
          }
          values.add(item[unique]);
        }
      });
    }
  }
  return errors;
}
