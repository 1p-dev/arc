/**
 * Using an a2ui recipe as it is (private-repo/1p/plans/ui-cards/ DECISIONS 68): `ui_show`
 * with `recipe` and `data` and no `components` shows the recipe's own
 * components over the agent's data. On mai the agent fetched the flights
 * recipe and rewrote its components (a Column of a Route, one caption with the
 * date, airline and price, and a link), so the operator saw none of the
 * layout the recipes were built to match. A fill keeps the layout: the
 * components are the recipe's, and only the data is the agent's.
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
 *   without one; a Button whose action it left out leaves the card, since the
 *   canon gives a Button no way to stand without one, and a row or column it
 *   leaves empty goes with it. The time-slots recipe kept its Approve and
 *   Suggest changes buttons under `finalActions: []` until the fill did this
 *   (lane cards-recipe-fixes, steering round 24). A pick whose list the data
 *   leaves out goes the same way, whoever named its action: a final action
 *   that only selectors answer, none of them with an option to choose in the
 *   data, is taken out, so the card is a display rather than one that waits
 *   for an answer nobody can give (ruling 68's "leave out what you lack",
 *   applied to actions: one-thing filled with no offers, lane
 *   cards-row-details-3).
 * - The count of tabs: a Tabs that draws a tab per item of a list draws one
 *   per item the agent gives, up to the recipe's own number, so a week is one
 *   tab of a three-week recipe rather than a refusal; more than the recipe
 *   draws is still refused, with the way to adapt it.
 *
 * The data is checked against the recipe's sample, which is the documented
 * shape: an object where the sample has one, a list where it has a list (any
 * length up to the cap of the component that draws it, the canon's
 * `checkBoundLists` as `ui_show` holds it, unless the recipe draws a fixed
 * number, a tab or a column per item), a text or a number where it has one,
 * and no key the sample does not have, since a key nothing reads draws
 * nothing. A value left out draws nothing, as the views already do, except
 * what a card cannot do without: a pick's value and title, a fact's label, a
 * tab's title, a button's words. The check reads the card as the fill draws
 * it, so a button the fill took out asks for no words. Each refusal is at a
 * JSON pointer into `data` with a hint naming the sample's keys, or, for a
 * list past its cap, the canon's way to show it instead.
 *
 * What a fill takes out of the data before the check: the person's answer
 * where the sample has none (`withoutAnswers`, which the transcript rebuild
 * calls too). A key the recipe's own components write as the person's value,
 * which its sample leaves out because the card starts with nothing picked
 * (time-slots' pick at `/selection`, a deck's `/marks`), is not the agent's
 * to give: refused, it cost every such fill a round trip (live check
 * 2026-10-12, fault 12); taken unchecked, a seed of the wrong kind (a list
 * where a pick writes a text) locked the card, since the acceptor holds an
 * answer to the seed's type. Dropped, the card starts as the recipe draws it.
 *
 * What a fill adds to the data: neutral words for a label the recipe binds,
 * where the agent gives what the label is about and no words for it
 * (`withNeutralLabels`, which the transcript rebuild calls too). A link to the
 * original page (ruling 62) whose words the recipe binds to a `link` key beside
 * its `href` reads "See the page": a fixed label named the kind the recipe was
 * drawn for ("See the hotel" on restaurants, "See the restaurant" on hotels,
 * steering round 24). A row's disclosure whose words the recipe binds to a
 * `detailsLabel` key reads "Details" when its body has something to open: a
 * fixed "Fare rules" stood on every fare, with nothing behind it on a fare that
 * came with no rules (DECISIONS 79); with nothing to open it gets no words, and
 * draws nothing. The card is then built by `ui_show`'s own build, so the canon
 * validator, the media checks and the stored record are a components call's.
 *
 * Pure: no store, no clock, no recipe loading. `ui_show`, the transcript
 * rebuild and the fluency harness call it with the recipe in hand.
 */

import { checkBoundLists, COMPONENTS, RECORD_FIELDS } from "../../canon/a2ui-chat-catalogue.mjs";
import { boundedLevenshteinDistance } from "../../utils/bounded-levenshtein.js";
import { VALUE_PROPS } from "../spec-fields.js";
import type { LocatedError } from "../types.js";
import type { Recipe, RecipeComponent } from "./index.js";

/** What the details of a filled card's `ui_show` result keep, so a rebuild draws the card as it was shown. */
export const FILL_DETAILS_KEY = "fill";

/** The key a recipe binds a page link's words to, beside the page's `href` (product-tiles, tabbed-detail, sections, ...). */
export const PAGE_LINK_KEY = "link";

/** The words of a link to the original page when the data gives the page and none of its own (ruling 62). */
export const PAGE_LINK_LABEL = "See the page";

/** The key a recipe binds a row disclosure's words to, beside what it opens (route-rows' `rules`), DECISIONS 79. */
export const DETAILS_LABEL_KEY = "detailsLabel";

/** The words of a row's disclosure when the data gives something to open and no words for it (DECISIONS 79). */
export const DETAILS_LABEL = "Details";

/** How a fill shows a list longer than its recipe's component takes, after the canon's own hint: the fill keeps the components. */
export const FILL_LIST_WAY_OUT =
  "a fill keeps the recipe's components, so use another recipe or send these components adapted";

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
  const spec = (COMPONENTS as Record<string, { props: Record<string, { kind: string; required?: boolean }> }>)[
    component
  ];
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

const eventNameOf = (component: RecipeComponent): unknown =>
  (component.action as { event?: { name?: unknown } } | undefined)?.event?.name;

/**
 * The recipe's card with the agent's head, final actions and data (see the
 * module note), or the data's refusals. The card is shaped first (the picks
 * dropped, the tabs counted), then the data is checked against it; the build
 * that follows checks everything else.
 */
export function fillRecipe(recipe: Recipe, args: Record<string, unknown>): FillOutcome {
  const title = own(args.title) ?? recipe.title;
  const summary = own(args.summary) ?? (own(args.title) ? undefined : recipe.summary);
  const recipeFinal = recipe.finalActions ?? [];
  const finalActions: unknown = args.finalActions !== undefined ? args.finalActions : recipeFinal;
  const kept = Array.isArray(finalActions)
    ? new Set(finalActions.filter((name): name is string => typeof name === "string").map((name) => name.trim()))
    : null;
  // A pick is dropped only for final actions the card declares: a name it does not is refused by the build, which
  // names the declared ones, and those are the recipe's.
  const declared = new Set(recipe.components.map(eventNameOf));
  const dropped =
    kept && [...kept].every((name) => declared.has(name)) ? recipeFinal.filter((name) => !kept.has(name)) : [];
  // A final action left with nothing to choose from: the data gives none of its picks an option.
  const unpickable = kept
    ? [...kept].filter((name) => declared.has(name) && nothingToPick(recipe.components, name, args.data))
    : [];
  const components = tabsForData(withoutDroppedPicks(recipe.components, [...dropped, ...unpickable]), args.data);
  const data = withoutAnswers(recipe.data, components, args.data);
  const errors = checkFillData({ ...recipe, components }, data);
  if (errors.length > 0) {
    return { ok: false, errors };
  }
  const shownFinal =
    unpickable.length > 0 && Array.isArray(finalActions)
      ? finalActions.filter((name) => !(typeof name === "string" && unpickable.includes(name.trim())))
      : finalActions;
  const card: FilledCard = { title, ...(summary ? { summary } : {}), components, finalActions: shownFinal };
  return {
    ok: true,
    show: {
      ...card,
      data: withNeutralLabels(components, data),
      ...(args.wait !== undefined ? { wait: args.wait } : {}),
    },
    details: { recipe: recipe.name, ...card },
  };
}

/**
 * Whether the data leaves a final action nothing to choose from: every component that answers with it is a selector
 * whose options are bound, and no place the card draws one of them has an option in the data (a list missing or
 * empty). A Button that answers with it, or a selector with literal options, can still be answered.
 */
function nothingToPick(components: readonly RecipeComponent[], name: string, data: unknown): boolean {
  let carriers = 0;
  let answerable = false;
  walkCard(components, (component, scope) => {
    if (answerable || eventNameOf(component) !== name) {
      return;
    }
    carriers += 1;
    const { options } = component;
    answerable =
      !actionIsOptional(component.component) ||
      !isBinding(options) ||
      expand(resolvePattern(options.path, scope), data).some(({ value }) => Array.isArray(value) && value.length > 0);
  });
  return carriers > 0 && !answerable;
}

/**
 * The components without the picks the agent left out of its final actions: a selector loses its action (the canon
 * lets it stand without one), a Button leaves the card (the canon does not), and what it leaves empty goes with it.
 * The recipe's own array when nothing is dropped.
 */
function withoutDroppedPicks(components: readonly RecipeComponent[], dropped: readonly string[]): RecipeComponent[] {
  if (dropped.length === 0) {
    return components as RecipeComponent[];
  }
  const gone = new Set<string>();
  const kept = components.map((component) => {
    const name = eventNameOf(component);
    if (typeof name !== "string" || !dropped.includes(name)) {
      return component;
    }
    if (actionIsOptional(component.component)) {
      const rest: Record<string, unknown> = { ...component };
      delete rest.action;
      return rest as RecipeComponent;
    }
    if (component.component === "Button" && component.id !== "root") {
      gone.add(component.id);
    }
    return component;
  });
  return gone.size > 0 ? withoutComponents(kept, gone) : kept;
}

/**
 * The components without `gone`: each reference to one taken out, a container whose children were all taken out
 * and a component whose one child was taken out going with them (never the root), and what only they reached
 * dropped as well.
 */
function withoutComponents(components: readonly RecipeComponent[], gone: Set<string>): RecipeComponent[] {
  let grew = true;
  while (grew) {
    grew = false;
    for (const component of components) {
      if (gone.has(component.id) || component.id === "root") {
        continue;
      }
      const { children, child } = component;
      const emptied =
        Array.isArray(children) &&
        children.length > 0 &&
        children.every((id) => typeof id === "string" && gone.has(id));
      if (emptied || (typeof child === "string" && gone.has(child))) {
        gone.add(component.id);
        grew = true;
      }
    }
  }
  const rest = components
    .filter((component) => !gone.has(component.id))
    .map((component) => {
      let next = component;
      if (
        Array.isArray(component.children) &&
        component.children.some((id) => typeof id === "string" && gone.has(id))
      ) {
        next = { ...next, children: component.children.filter((id) => !(typeof id === "string" && gone.has(id))) };
      }
      if (
        Array.isArray(component.tabs) &&
        component.tabs.some((tab) => isPlainObject(tab) && typeof tab.child === "string" && gone.has(tab.child))
      ) {
        next = {
          ...next,
          tabs: component.tabs.filter(
            (tab) => !(isPlainObject(tab) && typeof tab.child === "string" && gone.has(tab.child)),
          ),
        };
      }
      return next;
    });
  return reachableOnly(rest);
}

/** The components the root still reaches; the input's own array when it reaches them all. */
function reachableOnly(components: RecipeComponent[]): RecipeComponent[] {
  const reached = new Set<string>();
  walkCard(components, (component) => {
    reached.add(component.id);
  });
  return reached.size === components.length ? components : components.filter((component) => reached.has(component.id));
}

/** The list and the item a tab draws, read off its own bound title or badge (`/weeks/1/name`): null when it reads none. */
function tabItem(tab: unknown): { list: string[]; index: number } | null {
  if (!isPlainObject(tab)) {
    return null;
  }
  for (const value of Object.values(tab)) {
    if (!isBinding(value) || !value.path.startsWith("/")) {
      continue;
    }
    const segments = segmentsOf(value.path);
    const at = segments.findIndex((segment) => /^\d+$/.test(segment));
    if (at > 0) {
      return { list: segments.slice(0, at), index: Number(segments[at]) };
    }
  }
  return null;
}

/**
 * The components with each Tabs drawing a tab per item the data gives: a tab whose item is past the end of the
 * agent's list leaves (with what only it reached). A list that is missing, empty or not a list leaves the tabs as
 * they are, for the check to refuse; the recipe's own array when nothing changes.
 */
function tabsForData(components: RecipeComponent[], data: unknown): RecipeComponent[] {
  if (!isPlainObject(data)) {
    return components;
  }
  let changed = false;
  const next = components.map((component) => {
    if (component.component !== "Tabs" || !Array.isArray(component.tabs)) {
      return component;
    }
    const tabs = component.tabs.filter((tab) => {
      const item = tabItem(tab);
      const list = item ? valueAt(data, item.list) : undefined;
      return !(item && Array.isArray(list) && list.length > 0 && item.index >= list.length);
    });
    if (tabs.length === component.tabs.length || tabs.length === 0) {
      return component;
    }
    changed = true;
    return { ...component, tabs };
  });
  return changed ? reachableOnly(next) : components;
}

/**
 * Whether a refusal of the canon's `checkBoundLists` is a list past its cap: the one refusal a shorter list clears.
 * The canon owns every cap (`listCap`: a prop's `max`, a template's `maxListItems`, a chart's kind) and says nothing
 * else in a way the fill can read, so the fill asks it again with the refused list cut to its first item (a record
 * to its first key, as a KeyValueField counts them): a cap is at least one, so the same refusal at the same pointer
 * goes away only when the count was the fault. A refusal the cut leaves standing (a column no row carries, a reveal
 * no option answers) is the data's to fix. Run only on a refused fill, at most eight times.
 */
function pastItsCap(
  card: { components: readonly RecipeComponent[] },
  data: unknown,
  error: { path: string; message: string },
): boolean {
  if (!error.path.startsWith("/data/")) {
    return false;
  }
  const segments = segmentsOf(error.path.slice("/data".length));
  const list = valueAt(data, segments);
  const cut = Array.isArray(list)
    ? list.slice(0, 1)
    : isPlainObject(list)
      ? Object.fromEntries(Object.entries(list).slice(0, 1))
      : undefined;
  if (cut === undefined || segments.length === 0) {
    return false;
  }
  const shorter = structuredClone(data) as Record<string, unknown>;
  const holder = valueAt(shorter, segments.slice(0, -1));
  const key = segments.at(-1) as string;
  if (Array.isArray(holder) && /^\d+$/.test(key)) {
    holder[Number(key)] = cut;
  } else if (isPlainObject(holder)) {
    holder[key] = cut;
  } else {
    return false;
  }
  const again = checkBoundLists(card, shorter);
  return again.ok || !again.errors.some((other) => other.path === error.path && other.message === error.message);
}

/** The value at a path of segments in the data, or undefined. */
function valueAt(data: unknown, segments: readonly string[]): unknown {
  let current = data;
  for (const segment of segments) {
    if (Array.isArray(current) && /^\d+$/.test(segment)) {
      current = current[Number(segment)];
    } else if (isPlainObject(current) && Object.prototype.hasOwnProperty.call(current, segment)) {
      current = current[segment];
    } else {
      return undefined;
    }
  }
  return current;
}

/**
 * A label a recipe binds to a key of its own (its last path segment), the neutral words a fill gives it, and what the
 * data must give for those words to stand: the page a link opens, the body a disclosure opens.
 */
const NEUTRAL_LABELS: ReadonlyArray<{
  component: string;
  prop: string;
  key: string;
  words: string;
  about: "href" | "child";
}> = [
  { component: "Link", prop: "label", key: PAGE_LINK_KEY, words: PAGE_LINK_LABEL, about: "href" },
  { component: "Disclosure", prop: "summary", key: DETAILS_LABEL_KEY, words: DETAILS_LABEL, about: "child" },
];

/** A value that draws something: words, a number, a flag, a list or a record with anything in it. */
const something = (value: unknown): boolean =>
  present(value) &&
  !(Array.isArray(value) && value.length === 0) &&
  !(isPlainObject(value) && Object.keys(value).length === 0);

/**
 * Whether the components under `id`, drawn for the item at `at`, have something to show: a bound value the data gives
 * anywhere under it. A body that binds nothing is literal, and always has.
 */
function hasSomethingUnder(components: readonly RecipeComponent[], id: string, at: string[], data: unknown): boolean {
  let bound = false;
  let found = false;
  walkCard(
    components,
    (component, scope) => {
      for (const [prop, value] of Object.entries(component)) {
        const kind = PROP_SPECS[component.component]?.props[prop]?.kind;
        if (found || kind === "action" || kind === "child" || kind === "children" || !isBinding(value)) {
          continue;
        }
        bound = true;
        found = expand(resolvePattern(value.path, scope), data).some((place) => something(place.value));
      }
    },
    { id, scope: at },
  );
  return found || !bound;
}

/**
 * The data with the neutral words (`NEUTRAL_LABELS`) for every recipe label bound to its key that the data gives no
 * words for, wherever the card draws it, when the data gives what the label is about: "See the page"
 * (`PAGE_LINK_LABEL`) on a Link whose `label` is bound to a `link` key and whose bound `href` the data gives (ruling
 * 62); "Details" (`DETAILS_LABEL`) on a Disclosure whose `summary` is bound to a `detailsLabel` key and whose body
 * reads something the data gives (DECISIONS 79). A disclosure with nothing to open gets no words, so it draws nothing.
 * A copy when anything is added, else the data itself; data that is not an object is returned as it is. `fillRecipe`
 * and the transcript rebuild both call it, so a rebuilt card reads as it was shown.
 */
export function withNeutralLabels(components: readonly RecipeComponent[], data: unknown): unknown {
  if (!isPlainObject(data)) {
    return data;
  }
  const places: Array<{ label: string[]; words: string }> = [];
  walkCard(components, (component, scope) => {
    const neutral = NEUTRAL_LABELS.find((entry) => entry.component === component.component);
    const label = neutral ? component[neutral.prop] : undefined;
    if (!neutral || !isBinding(label) || segmentsOf(label.path).at(-1) !== neutral.key) {
      return;
    }
    const about = component[neutral.about];
    for (const { at } of expand(scope, data)) {
      const resolve = (path: string) => (path.startsWith("/") ? segmentsOf(path) : [...at, ...segmentsOf(path)]);
      const page = isBinding(about) ? valueAt(data, resolve(about.path)) : undefined;
      const given =
        neutral.about === "child"
          ? typeof about === "string" && hasSomethingUnder(components, about, at, data)
          : typeof page === "string" && page.trim() !== "";
      if (given) {
        places.push({ label: resolve(label.path), words: neutral.words });
      }
    }
  });
  let out: Record<string, unknown> = data;
  for (const place of places) {
    if (present(valueAt(out, place.label))) {
      continue;
    }
    if (out === data) {
      out = structuredClone(data);
    }
    const holder = valueAt(out, place.label.slice(0, -1));
    if (isPlainObject(holder)) {
      holder[place.label.at(-1) as string] = place.words;
    }
  }
  return out;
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
    return {
      kind: "list",
      item: value.reduce<Shape | null>(
        (merged, item) => (merged ? mergeShapes(merged, shapeOf(item)) : shapeOf(item)),
        null,
      ),
    };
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
    return {
      kind: "list",
      item: left.item && right.item ? mergeShapes(left.item, right.item) : (left.item ?? right.item),
    };
  }
  return left.kind === right.kind ? left : { kind: "any" };
}

/** The sample's shape in a line, as the refusals' hint and the vary lines name it: `{ flights: [{ value, title, from: { label }, ... }] }`. */
export function describeSampleShape(sample: Record<string, unknown> | undefined): string {
  const describe = (shape: Shape, depth: number): string => {
    if (shape.kind === "object") {
      const parts = [...shape.keys].map(([key, inner]) =>
        (inner.kind === "object" || inner.kind === "list") && depth < 3 ? `${key}: ${describe(inner, depth + 1)}` : key,
      );
      return `{ ${parts.join(", ")} }`;
    }
    if (shape.kind === "list") {
      return shape.item && (shape.item.kind === "object" || shape.item.kind === "list")
        ? `[${describe(shape.item, depth + 1)}]`
        : "[...]";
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
  /** The fixed lists a Tabs draws a tab per item of, which a fill draws fewer of (`tabsForData`). */
  tabbed: Set<string>;
  /** Values the card cannot draw without, by pattern, with what reads them. */
  required: Array<{ pattern: Pattern; reader: string }>;
  /** Record lists bound whole (a pick's options, a fact list): their pattern, reader and required fields. */
  records: Array<{ pattern: Pattern; reader: string; fields: readonly string[]; unique?: string }>;
  /** Paths whose recursive or union shapes are owned by the canon's data validators (OrgChart.root, sparkline points). */
  canonOwned: Set<string>;
  /** Patterns where a list item may legitimately be `null` (groupedBar `points/<index>/values/<series>` missing-series gaps). */
  nullableItems: Set<string>;
};

const keyOf = (pattern: Pattern): string =>
  `/${pattern.map((segment) => (/^\d+$/.test(segment) ? "*" : segment)).join("/")}`;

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
const RECORD_SPECS = RECORD_FIELDS as Record<string, Record<string, { required?: boolean; kind: string }>>;

/**
 * Walk the card from the root (or from one component, drawn for one item), each component once for each template item
 * it is drawn under: its children and child props as the canon kinds them, a template child (`{ componentId, path }`)
 * under the list's item, and the components a literal record list names (a tab's child). `visit` gets the component
 * and the pattern of the item.
 */
function walkCard(
  components: readonly RecipeComponent[],
  visit: (component: RecipeComponent, scope: Pattern) => void,
  from: { id: string; scope: Pattern } = { id: "root", scope: [] },
): void {
  const byId = new Map(components.map((component) => [component.id, component]));
  const seen = new Set<string>();
  const enter = (id: unknown, scope: Pattern, depth: number): void => {
    if (typeof id !== "string" || depth > 32) {
      return;
    }
    const component = byId.get(id);
    const at = `${id}@${scope.join("/")}`;
    if (!component || seen.has(at)) {
      return;
    }
    seen.add(at);
    visit(component, scope);
    for (const [prop, value] of Object.entries(component)) {
      const kind = PROP_SPECS[component.component]?.props[prop]?.kind;
      if (kind === "children" || kind === "child") {
        if (Array.isArray(value)) {
          for (const child of value) {
            enter(child, scope, depth + 1);
          }
        } else if (isPlainObject(value) && typeof value.componentId === "string" && typeof value.path === "string") {
          enter(value.componentId, [...resolvePattern(value.path, scope), "*"], depth + 1);
        } else {
          enter(value, scope, depth + 1);
        }
      } else if (Array.isArray(value)) {
        const fields = RECORD_SPECS[`${component.component}.${prop}`] ?? {};
        for (const record of value) {
          for (const [field, inner] of isPlainObject(record) ? Object.entries(record) : []) {
            if (fields[field]?.kind === "child") {
              enter(inner, scope, depth + 1);
            }
          }
        }
      }
    }
  };
  enter(from.id, from.scope, 0);
}

/** Note what the card's components read, each under the template item it is drawn for. */
function readsOf(components: readonly RecipeComponent[]): Reads {
  const reads: Reads = {
    fixed: new Map(),
    tabbed: new Set(),
    required: [],
    records: [],
    canonOwned: new Set(),
    nullableItems: new Set(),
  };
  const note = (pattern: Pattern, tab = false) => {
    // Each digit names one item of a list the card draws a fixed number of: the most named is the count.
    pattern.forEach((segment, index) => {
      if (/^\d+$/.test(segment)) {
        const list = keyOf(pattern.slice(0, index));
        reads.fixed.set(list, Math.max(reads.fixed.get(list) ?? 0, Number(segment) + 1));
        if (tab) {
          reads.tabbed.add(list);
        }
      }
    });
  };
  walkCard(components, (component, scope) => {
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
        if (isPlainObject(value) && typeof value.componentId === "string" && typeof value.path === "string") {
          note(resolvePattern(value.path, scope));
        }
        continue;
      }
      if (isBinding(value)) {
        const pattern = resolvePattern(value.path, scope);
        note(pattern);
        if (REQUIRED_BOUND_PROPS.has(reader)) {
          reads.required.push({ pattern, reader });
        }
        if (reader === "OrgChart.root" || (reader === "Chart.points" && component.kind === "sparkline")) {
          reads.canonOwned.add(keyOf(pattern));
        }
        if (reader === "Chart.points" && component.kind === "groupedBar") {
          reads.nullableItems.add(keyOf([...pattern, "*", "values", "*"]));
        }
        const skipChartPointsRecord =
          reader === "Chart.points" && component.kind !== "bar" && component.kind !== "line";
        const recordFields = skipChartPointsRecord ? undefined : RECORD_SPECS[reader];
        const fields = recordFields
          ? Object.entries(recordFields)
              .filter(([, field]) => field.required && field.kind !== "child")
              .map(([field]) => field)
          : OPTION_LIST_FIELDS[reader];
        if (fields) {
          // A pick's options are told apart by their values; a fact's value is only words.
          reads.records.push({ pattern, reader, fields, ...(prop === "options" ? { unique: "value" } : {}) });
        }
        continue;
      }
      if (Array.isArray(value)) {
        // A literal record list (Tabs.tabs): its records' bound fields; the components they name are walked.
        const recordFields = RECORD_SPECS[reader] ?? {};
        for (const record of value) {
          if (!isPlainObject(record)) {
            continue;
          }
          for (const [field, inner] of Object.entries(record)) {
            if (recordFields[field]?.kind !== "child" && isBinding(inner)) {
              const pattern = resolvePattern(inner.path, scope);
              note(pattern, name === "Tabs");
              if (recordFields[field]?.required) {
                reads.required.push({ pattern, reader: `${reader}.${field}` });
              }
            }
          }
        }
      }
    }
  });
  return reads;
}

/** Whether the sample leaves out the key a pattern ends in, where it has what holds it: an answer it starts without. */
function sampleLeavesOut(shape: Shape, pattern: Pattern): boolean {
  let holder: Shape | null | undefined = shape;
  for (const segment of pattern.slice(0, -1)) {
    holder =
      holder?.kind === "object"
        ? holder.keys.get(segment)
        : holder?.kind === "list" && (segment === "*" || /^\d+$/.test(segment))
          ? holder.item
          : undefined;
  }
  const key = pattern.at(-1);
  return holder?.kind === "object" && key !== undefined && !holder.keys.has(key);
}

/**
 * The data without the person's answers the agent seeded (live check 2026-10-12, fault 12, see the module note): each
 * key the card's components write as the person's value (`value`, `selections`, `selected`) where `sample` has none,
 * at the top or in each item a template draws. A copy when anything is taken out, else the data itself. `fillRecipe`
 * and the transcript rebuild both call it, so a rebuilt card is the one shown.
 */
export function withoutAnswers(
  sample: Record<string, unknown> | undefined,
  components: readonly RecipeComponent[],
  data: unknown,
): unknown {
  if (!isPlainObject(data)) {
    return data;
  }
  const shape = shapeOf(sample);
  const answers: Pattern[] = [];
  walkCard(components, (component, scope) => {
    for (const prop of VALUE_PROPS) {
      const value = component[prop];
      const pattern = isBinding(value) ? resolvePattern(value.path, scope) : null;
      if (pattern && sampleLeavesOut(shape, pattern)) {
        answers.push(pattern);
      }
    }
  });
  const seeded = (root: unknown) =>
    answers.flatMap((pattern) =>
      expand(pattern.slice(0, -1), root)
        .map(({ value }) => ({ holder: value, key: pattern.at(-1) as string }))
        .filter(
          (place): place is { holder: Record<string, unknown>; key: string } =>
            isPlainObject(place.holder) && Object.prototype.hasOwnProperty.call(place.holder, place.key),
        ),
    );
  if (seeded(data).length === 0) {
    return data;
  }
  const out = structuredClone(data);
  for (const { holder, key } of seeded(out)) {
    delete holder[key];
  }
  return out;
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
        next.push({
          at: [...at, segment],
          value: Object.prototype.hasOwnProperty.call(value, segment) ? value[segment] : undefined,
        });
      } else {
        next.push({ at: [...at, segment], value: undefined });
      }
    }
    found = next;
  }
  return found;
}

const pointerOf = (at: readonly string[]): string =>
  `/data${at.map((segment) => `/${segment.replace(/~/g, "~0").replace(/\//g, "~1")}`).join("")}`;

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
 * eight, as every `ui_show` refusal. What the card needs is read off
 * `recipe.components`, a tab per item the data gives (`tabsForData`):
 * `fillRecipe` passes its card without the picks it dropped.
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
    errors.push({
      path: "/data",
      message: `the ${recipe.name} recipe has no data to fill`,
      hint: "Send its components adapted, with your own values.",
    });
    return errors;
  }
  if (Object.keys(data).length === 0) {
    fail([], "data is empty: send the values to show");
    return errors;
  }
  // The card as a fill draws it for this data: a tab per item given, so fewer than the recipe's tabs are not a fault.
  const reads = readsOf(tabsForData(recipe.components, data));
  const walk = (value: unknown, shape: Shape, at: string[]): void => {
    if (errors.length >= 8 || shape.kind === "any" || reads.canonOwned.has(keyOf(at))) {
      return;
    }
    if (value === null) {
      if (reads.nullableItems.has(keyOf(at))) {
        return;
      }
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
          fail(
            [...at, key],
            `not a key of the ${recipe.name} recipe's data here (${known.join(", ")})`,
            guess ? `did you mean "${guess}"?` : undefined,
          );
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
        if (reads.tabbed.has(keyOf(at))) {
          // A tab per item: the fill drew one for each item given, so this is none or more than the recipe's tabs.
          fail(
            at,
            `this recipe draws one to ${fixed} here, a tab each (got ${value.length})`,
            `send one to ${fixed}, or send the recipe's components adapted for more.`,
          );
        } else {
          fail(
            at,
            `this recipe draws exactly ${fixed} here (got ${value.length})`,
            `send ${fixed}, or send the recipe's components adapted for another count.`,
          );
        }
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
  // The lists the card reads from the data, held as ui_show and ui_update hold them, in the canon's words. A list past
  // the cap of the component that draws it cannot be fixed in the data, and a fill cannot change the components, so
  // that refusal alone gains the way out: another recipe or these components adapted. Every other refusal here (a
  // Table's row, a Chart's point, a second series off the first's labels, a quiz's reveal) is a slip the data fixes,
  // and keeps the canon's own hint: adapt a recipe, never abandon it (DECISIONS 66; lane cards-table-recipes).
  const card = { components: recipe.components };
  const lists = checkBoundLists(card, data);
  if (!lists.ok) {
    return lists.errors.map((error) =>
      pastItsCap(card, data, error) ? { ...error, hint: `${error.hint}; ${FILL_LIST_WAY_OUT}` } : error,
    );
  }
  // What the card cannot draw without, and the lists a component takes whole.
  for (const { pattern, reader } of reads.required) {
    for (const { at, value } of expand(pattern, data)) {
      if (!present(value)) {
        fail(at, `missing: the card's ${reader} reads it`);
      }
    }
  }
  for (const { pattern, reader, fields, unique } of reads.records) {
    for (const { at, value } of expand(pattern, data)) {
      if (!Array.isArray(value)) {
        continue;
      }
      const values = new Set<unknown>();
      value.forEach((item, index) => {
        for (const field of fields) {
          if (!isPlainObject(item) || !present(item[field])) {
            fail(
              [...at, String(index), field],
              `missing: each item needs ${fields.join(" and ")}, which the card's ${reader} reads`,
            );
          }
        }
        if (unique && isPlainObject(item) && present(item[unique])) {
          if (values.has(item[unique])) {
            fail(
              [...at, String(index), unique],
              `${JSON.stringify(item[unique])} repeats: each item needs its own ${unique}`,
            );
          }
          values.add(item[unique]);
        }
      });
    }
  }
  return errors;
}
