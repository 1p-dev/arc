/**
 * Which cards the chat draws in a frame (DECISIONS 46, 47 and 50, the demo's
 * v3: planning/ui-cards/demo/easy-cards-v2.html and DEMO-LOG "v3").
 *
 * A card is part of the agent's reply. A frame, the card's own surface
 * around it, is kept for the question, the confirm, the form
 * (a FormFlow root, `fields`) and an input with a submit (the
 * reorder, a checklist, an option list). Everything else sits directly in
 * the reply with no outer surface, its rows or faces carrying their own: a
 * list of items or results, a deck, a compare, a plan, a status, and a list
 * that waits for a pick (places, stays, flights), whose selection footer is
 * a line under its rows.
 *
 * Decided from the card itself (its recipe, its spec and its final
 * actions), so the same card is framed or not on every page, reload and tab.
 * A card an agent composed follows the same shapes: an
 * input with a submit, a question (a choice drawn as cards, with no pictures
 * and no other collection beside it; a quiz's question, a choice with a
 * reveal, however its options are drawn, DECISIONS 88), or a card of buttons
 * alone is framed; a
 * list, a grid, a deck, tabs, a Table, a choice drawn as rows, picture cards
 * to pick (stays) and a pick under a table or tabs (a compare, a plan review)
 * are not.
 */
import type { CardRecord } from "../host/cardRecord";

export type CardFrame = "frame" | "bare";

/**
 * Cards shown before recipes that are one object with a footer or a submit, by the recipe name the migration kept
 * (DECISIONS 60; only such a card carries one): the question (under its template's name, `choice-cards`), the
 * confirm and the form, under the names those recipes have now (`yes-or-no` and `fields`, DECISIONS 75, migration
 * `2026-10-10-ui-cards-recipe-shapes`). `frame.test.ts` pins the two to the runtime's rename table.
 */
const FRAMED_RECIPES: ReadonlySet<string> = new Set(["choice-cards", "yes-or-no", "fields"]);
/**
 * The canon owns these two lists (`INPUT_COMPONENT_NAMES`, `COLLECTION_COMPONENT_NAMES`). This module is in the
 * chat page's eager graph, which carries no catalogue (`host/eager-graph.test.ts`), so it restates them and
 * `frame.test.ts` pins the copies equal to the canon's.
 */
/** Components a person fills in, which a card with a submit asks for. */
const INPUTS: ReadonlySet<string> = new Set([
  "TextField",
  "CheckBox",
  "ChoicePicker",
  "Slider",
  "DateTimeInput",
  "SortableList",
  "KeyValueField",
  "VaultField",
  "ConfirmField",
]);
/** Components that make a card a set of things to read or pick from. */
const COLLECTIONS: ReadonlySet<string> = new Set(["List", "Grid", "CardStack", "Tabs", "ChoiceCards", "Table"]);
export const FRAME_COMPONENT_LISTS = Object.freeze({ inputs: [...INPUTS], collections: [...COLLECTIONS] });

type Component = { id?: unknown; component?: unknown; columns?: unknown; action?: unknown; options?: unknown; children?: unknown; child?: unknown; reveal?: unknown };

/** Whether a component's subtree (its child, its children, a template child's componentId) holds a picture. */
function holdsPicture(id: unknown, byId: Map<unknown, Component>, seen = new Set<unknown>()): boolean {
  const component = byId.get(id);
  if (!component || seen.has(id)) return false;
  seen.add(id);
  if (component.component === "Image") return true;
  const children = component.children;
  const ids = Array.isArray(children) ? children : children && typeof children === "object" ? [(children as { componentId?: unknown }).componentId] : [];
  return [...ids, component.child].some((child) => child !== undefined && holdsPicture(child, byId, seen));
}

/** The other collections a card can hold beside a choice: a card with one of them is a display with a pick in it (a pick under a Table, DECISIONS 86, as under the compare's rows). */
const OTHER_COLLECTIONS: ReadonlySet<string> = new Set(["List", "Grid", "CardStack", "Tabs", "Table"]);

/** A choice's options, literal or bound to the card's data (`{ path: "/stays" }`). */
function optionsOf(component: Component, data: unknown): unknown[] {
  if (Array.isArray(component.options)) return component.options;
  const path = (component.options as { path?: unknown } | null)?.path;
  if (typeof path !== "string" || !path.startsWith("/")) return [];
  let node = data;
  for (const key of path.slice(1).split("/")) node = node && typeof node === "object" ? (node as Record<string, unknown>)[key.replace(/~1/g, "/").replace(/~0/g, "~")] : undefined;
  return Array.isArray(node) ? node : [];
}

/** ChoiceCards drawn as rows with no action of its own: a checklist, an input of the card's own submit. */
function checklist(component: Component): boolean {
  return component.component === "ChoiceCards" && component.columns === 1 && component.action === undefined;
}

/**
 * Whether a card waited for input: it has final actions, was shown to wait, or has fields to fill. Only such a
 * card wears the answered or closed tag; a card that only shows something (tiles, a list, a status) never does,
 * whatever its state says (the runtime leaves such a card open on a close: `ui-cards/build.ts`, `waitsForAnswer`).
 */
export function asksForInput(card: Pick<CardRecord, "spec" | "finalActions" | "wait">): boolean {
  if (card.wait === true || (Array.isArray(card.finalActions) && card.finalActions.length > 0)) return true;
  const components = (Array.isArray(card.spec?.components) ? card.spec.components : []) as Component[];
  return components.some((component) => typeof component.component === "string" && INPUTS.has(component.component));
}

export function cardFrame(card: Pick<CardRecord, "spec" | "finalActions" | "recipe"> & { data?: unknown }): CardFrame {
  const components = (Array.isArray(card.spec?.components) ? card.spec.components : []) as Component[];
  const root = components.find((component) => component.id === "root");
  if (root?.component === "FormFlow") return "frame";
  const recipe = typeof card.recipe?.name === "string" ? card.recipe.name : null;
  if (recipe && FRAMED_RECIPES.has(recipe)) return "frame";
  const waits = Array.isArray(card.finalActions) && card.finalActions.length > 0;
  if (!waits) return "bare";
  const types = components.map((component) => component.component);
  const hasInput = types.some((type) => typeof type === "string" && INPUTS.has(type)) || components.some(checklist);
  if (recipe) return hasInput ? "frame" : "bare";
  // A choice drawn as cards is the question, and framed, only when it is the card's one collection and no option has a
  // picture: picture cards are stays to pick (the demo's two-up stays), and a choice beside a table, tabs or a list is
  // the pick under a display (a compare, a plan review); those sit in the reply as the demo draws them. A choice with a
  // reveal is a quiz's question (DECISIONS 88) and framed as the question it is, rows or pictures alike.
  const others = types.some((type) => typeof type === "string" && OTHER_COLLECTIONS.has(type));
  const byId = new Map(components.map((component) => [component.id, component]));
  const pictured = (component: Component) =>
    optionsOf(component, card.data).some((option) => Boolean(option && typeof option === "object" && (option as { image?: unknown }).image)) ||
    holdsPicture(component.id, byId);
  const choiceQuestion =
    !others &&
    components.some((component) => component.component === "ChoiceCards" && (component.reveal !== undefined || (component.columns !== 1 && !pictured(component))));
  const collection = types.some((type) => typeof type === "string" && COLLECTIONS.has(type));
  return hasInput || choiceQuestion || !collection ? "frame" : "bare";
}
