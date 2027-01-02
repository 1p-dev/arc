import { INPUT_COMPONENT_NAMES, resolveBindingPath, VAULT_PATH_PATTERN } from "../canon/a2ui-chat-catalogue.mjs";
import type { CardSpec } from "./types.js";

/**
 * What a card declares, read off its normalised spec: the data paths its
 * components bind (the fields a press may carry values for), the option sets
 * those fields choose from, and the action names its buttons raise. The
 * acceptor checks a press against exactly this, so a press can never write a
 * value the card never asked for or raise an action the card never showed.
 *
 * Read from the A2UI v0.9.1 shape itself, not from a component table of our
 * own: a component is flat (`{ id, component: "Name", ...props }`), a value
 * binding is `{ path: "/x" }`, a template child is `{ componentId, path }`
 * and binds a list rather than a field, an action is `{ event: { name } }`
 * under an `action` prop, options are an `options` or `items` prop of strings or of
 * objects with a `value`. The catalogue (seam S1) is the one owner of which
 * components exist; this module owns nothing about them.
 */

export type DeclaredField = {
  /** The data path as the renderer binds it, without the leading slash. */
  key: string;
  /** The values the field may take, when the component lists them; for marks, the cards a mark may be written under. */
  options?: string[];
  /**
   * A deck that turns over (DECISIONS 88): the field takes the person's marks, a record of a card's value (one of
   * `options`) to a mark in the canon's `DECK_MARKS`.
   */
  marks?: true;
  /**
   * A list of files' kept list (a ChoicePicker with `displayStyle: "files"`, `file-chips.ts`): the offered paths the
   * person kept, each once, so the door takes a list of distinct strings only.
   */
  files?: true;
  /** True when the component allows several picks (`variant: "multipleSelection"`). */
  multiple?: true;
};

/**
 * Props that bind the data but are never a field a press writes: a question's reveal (DECISIONS 88) is the agent's
 * answer key, so a press that carries it is refused as not a field of the card.
 */
const NOT_FIELDS: ReadonlySet<string> = new Set(["reveal"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function readBinding(value: unknown): string | undefined {
  if (!isPlainObject(value) || typeof value.componentId === "string") {
    return undefined;
  }
  const path = value.path;
  return typeof path === "string" && path.startsWith("/") ? path : undefined;
}

function pathKey(path: string): string {
  return path.replace(/^\//, "");
}

/**
 * The value at a binding path in the data model, or undefined: the canon's one reading (`resolveBindingPath`), so the
 * door reads a field's options and seed where the canon checked them and the browser draws them.
 */
export function readDataPath(data: Record<string, unknown>, path: string): unknown {
  return resolveBindingPath(path.startsWith("/") ? path : `/${path}`, data, "");
}

function optionValues(raw: unknown, data: Record<string, unknown>, nonEmpty = false): string[] | undefined {
  const bound = readBinding(raw);
  const list = bound ? readDataPath(data, bound) : raw;
  if (!Array.isArray(list)) {
    return undefined;
  }
  const values: string[] = [];
  for (const item of list) {
    if (typeof item === "string") {
      values.push(item);
    } else if (isPlainObject(item) && typeof item.value === "string" && (!nonEmpty || item.value !== "")) {
      values.push(item.value);
    } else if (isPlainObject(item) && typeof item.id === "string") {
      values.push(item.id);
    }
  }
  return values;
}

/**
 * The cards of a deck that turns over and is marked (DECISIONS 88): a CardStack with a `back` and its `value` bound
 * reports each card by its item's `value`, else its `id` (the UI's `deckPicks`, the canon's check of the data), so
 * these are the keys its marks may carry. Undefined for any other component.
 */
function deckCardValues(component: Record<string, unknown>, data: Record<string, unknown>): string[] | undefined {
  const faces = component.children;
  if (
    component.component !== "CardStack" ||
    component.back === undefined ||
    !readBinding(component.value) ||
    !isPlainObject(faces) ||
    typeof faces.path !== "string" ||
    !faces.path.startsWith("/")
  ) {
    return undefined;
  }
  return optionValues({ path: faces.path }, data, true) ?? [];
}

/**
 * The props through which an input writes its value back to the data model.
 * The UI reads a press's values through the same three
 * (`ui/src/components/ui-cards/host/fieldValues.ts`).
 */
export const VALUE_PROPS: ReadonlySet<string> = new Set(["value", "selections", "selected"]);

/**
 * The keys a press writes: a component's value prop bound to the model, a
 * vault capture never. A narrower set than {@link collectDeclaredFields},
 * which also lists display bindings such as a Text's `text`.
 */
export function collectValueFieldKeys(spec: CardSpec): Set<string> {
  const keys = new Set<string>();
  for (const component of spec.components ?? []) {
    if (!isPlainObject(component)) {
      continue;
    }
    for (const prop of VALUE_PROPS) {
      const path = readBinding(component[prop]);
      const key = path && !VAULT_PATH_PATTERN.test(path) ? pathKey(path) : "";
      if (key) {
        keys.add(key);
      }
    }
  }
  return keys;
}

export function collectDeclaredFields(spec: CardSpec, data: Record<string, unknown>): Map<string, DeclaredField> {
  const fields = new Map<string, DeclaredField>();
  for (const component of spec.components ?? []) {
    if (!isPlainObject(component)) {
      continue;
    }
    const cards = deckCardValues(component, data);
    const options = cards ?? optionValues(component.options ?? component.items, data);
    for (const [prop, value] of Object.entries(component)) {
      // `options` and `items` bound to the model are the choices a field
      // offers, not a field the press writes; a reveal is the agent's.
      if (prop === "id" || prop === "component" || prop === "options" || prop === "items" || NOT_FIELDS.has(prop)) {
        continue;
      }
      const path = readBinding(value);
      // A vault path is a capture, never a value a press carries (the canon owns the pattern).
      if (!path || VAULT_PATH_PATTERN.test(path)) {
        continue;
      }
      const key = pathKey(path);
      if (!key) {
        continue;
      }
      const existing = fields.get(key) ?? { key };
      // Options belong to the field the component writes, which is its
      // `value`-like prop; a Text bound to the same path lists none.
      if (options && VALUE_PROPS.has(prop)) {
        existing.options = options;
        if (cards) {
          existing.marks = true;
        }
        if (component.component === "ChoicePicker" && component.displayStyle === "files") {
          existing.files = true;
        }
        if (component.variant === "multipleSelection") {
          existing.multiple = true;
        }
      }
      fields.set(key, existing);
    }
  }
  return fields;
}

/**
 * The press value a FormFlow skip carries. A skip (`allowSkip`) is not an
 * action of its own: it raises the form's own action with `skipped: true`
 * among the values, so the card's final actions stay the ones it declares.
 */
export const FORM_SKIPPED_KEY = "skipped";

/** Whether a FormFlow in the spec offers a skip. */
export function formAllowsSkip(spec: CardSpec): boolean {
  return (spec.components ?? []).some(
    (component) => isPlainObject(component) && component.component === "FormFlow" && component.allowSkip === true,
  );
}

function readActionName(actionProp: unknown): string | undefined {
  if (!isPlainObject(actionProp)) {
    return undefined;
  }
  const event = isPlainObject(actionProp.event) ? actionProp.event : actionProp;
  return typeof event.name === "string" && event.name.trim() ? event.name.trim() : undefined;
}

/** Whether a FormFlow whose submit action is `action` offers a skip. */
export function formActionAllowsSkip(spec: Pick<CardSpec, "components">, action: string): boolean {
  return (spec.components ?? []).some(
    (component) =>
      isPlainObject(component) &&
      component.component === "FormFlow" &&
      component.allowSkip === true &&
      readActionName(component.action) === action,
  );
}

const INTERACTIVE_INPUT_COMPONENTS: ReadonlySet<string> = new Set<string>([...INPUT_COMPONENT_NAMES, "Segmented"]);

/**
 * True when an open card holds any form, secret field, interactive input
 * (required or optional), interactive ChoiceCards/CardStack, or (for `action`)
 * a non-Button final action or a Button requiring `notes`. Such cards carry
 * user-entered values that a plain Inbox choice button cannot submit.
 */
export function cardHasInteractiveInputs(
  spec: Pick<CardSpec, "components">,
  data: Record<string, unknown>,
  action?: string,
): boolean {
  for (const component of spec.components ?? []) {
    if (!isPlainObject(component)) {
      continue;
    }
    const kind = typeof component.component === "string" ? component.component : "";
    if (kind === "FormFlow" || kind === "VaultField") {
      return true;
    }
    for (const value of Object.values(component)) {
      const path = readBinding(value);
      if (path && VAULT_PATH_PATTERN.test(path)) {
        return true;
      }
    }
    if (kind === "ChoicePicker" && component.displayStyle === "files") {
      if ((optionValues(component.options ?? component.items, data)?.length ?? 0) > 0) {
        return true;
      }
    } else if (kind === "SortableList") {
      if (component.readOnly !== true) {
        return true;
      }
    } else if (INTERACTIVE_INPUT_COMPONENTS.has(kind)) {
      return true;
    } else if (kind === "ChoiceCards") {
      if (component.readOnly !== true) {
        return true;
      }
    } else if (kind === "CardStack") {
      if (
        component.action !== undefined ||
        (component.choose !== undefined && component.choose !== false) ||
        component.back !== undefined ||
        component.value !== undefined
      ) {
        return true;
      }
    }
    if (action !== undefined && readActionName(component.action) === action) {
      if (kind !== "Button") {
        return true;
      }
      if (typeof component.notes === "string" && component.notes.trim().length > 0) {
        return true;
      }
    }
  }
  return false;
}

export type RequiredField = {
  /** Press key without leading slash (e.g. `answers/name` or `__vault/api_key`). */
  key: string;
  component: string;
  /** Public label from the card spec (never user input or secret material). */
  label: string;
  vault: boolean;
  minSelections?: number;
  files?: boolean;
  hasOfferedFiles?: boolean;
};

/**
 * Input components inside a FormFlow whose `required: true` blocks submit in the UI.
 * `Slider` is omitted because it always defaults to `min` in the UI and sends
 * nothing when unseeded and untouched (`Slider.tsx`).
 */
const REQUIRED_NON_VAULT_COMPONENTS: ReadonlySet<string> = new Set([
  "TextField",
  "DateTimeInput",
  "CheckBox",
  "ConfirmField",
  "KeyValueField",
]);

function directChildIds(component: Record<string, unknown>): string[] {
  const ids: string[] = [];
  if (typeof component.child === "string" && component.child) {
    ids.push(component.child);
  }
  if (Array.isArray(component.children)) {
    for (const item of component.children) {
      if (typeof item === "string" && item) {
        ids.push(item);
      }
    }
  } else if (isPlainObject(component.children) && typeof component.children.componentId === "string") {
    ids.push(component.children.componentId);
  }
  if (Array.isArray(component.tabs)) {
    for (const tab of component.tabs) {
      if (isPlainObject(tab) && typeof tab.child === "string" && tab.child) {
        ids.push(tab.child);
      }
    }
  }
  if (isPlainObject(component.detail) && typeof component.detail.componentId === "string") {
    ids.push(component.detail.componentId);
  }
  if (isPlainObject(component.back) && typeof component.back.componentId === "string") {
    ids.push(component.back.componentId);
  }
  return ids;
}

function collectDescendants(byId: ReadonlyMap<string, Record<string, unknown>>, startId: string): Set<string> {
  const visited = new Set<string>();
  const stack: Array<{ id: string; depth: number }> = [{ id: startId, depth: 0 }];
  while (stack.length > 0) {
    const next = stack.pop();
    if (!next || next.depth > 20 || visited.has(next.id)) {
      continue;
    }
    visited.add(next.id);
    const comp = byId.get(next.id);
    if (!comp) {
      continue;
    }
    for (const childId of directChildIds(comp)) {
      if (!visited.has(childId)) {
        stack.push({ id: childId, depth: next.depth + 1 });
      }
    }
  }
  visited.delete(startId);
  return visited;
}

/**
 * Required fields that must be satisfied when `action` submits a `FormFlow`.
 * Only `FormFlow` binds `required: true` to a submit action (`useFormField`);
 * non-`FormFlow` final actions (such as `email-draft`'s `revise` or any
 * cancel/decline button) are never blocked here.
 */
export function collectRequiredFieldsForAction(
  spec: Pick<CardSpec, "components">,
  data: Record<string, unknown>,
  action: string,
): RequiredField[] {
  const components = (spec.components ?? []).filter(isPlainObject);
  const byId = new Map<string, Record<string, unknown>>();
  for (const component of components) {
    if (typeof component.id === "string" && component.id) {
      byId.set(component.id, component);
    }
  }

  const matchingFormMembers = new Set<string>();
  for (const component of components) {
    if (component.component !== "FormFlow" || typeof component.id !== "string" || !component.id) {
      continue;
    }
    if (readActionName(component.action) !== action) {
      continue;
    }
    for (const id of collectDescendants(byId, component.id)) {
      matchingFormMembers.add(id);
    }
  }
  if (matchingFormMembers.size === 0) {
    return [];
  }

  const seenKeys = new Set<string>();
  const required: RequiredField[] = [];
  for (const component of components) {
    const compId = typeof component.id === "string" ? component.id : "";
    if (!compId || !matchingFormMembers.has(compId)) {
      continue;
    }
    const kind = typeof component.component === "string" ? component.component : "";
    if (kind === "VaultField") {
      if (component.required !== true) {
        continue;
      }
      const path = readBinding(component.value);
      if (!path || !VAULT_PATH_PATTERN.test(path)) {
        continue;
      }
      const key = pathKey(path);
      if (!key || seenKeys.has(key)) {
        continue;
      }
      seenKeys.add(key);
      const label = typeof component.label === "string" && component.label.trim() ? component.label.trim() : key;
      required.push({ key, component: kind, label, vault: true });
      continue;
    }
    if (kind === "ChoicePicker") {
      const minNum =
        typeof component.min === "number" && Number.isFinite(component.min) ? Math.floor(component.min) : 0;
      const minSelections = Math.max(component.required === true ? 1 : 0, minNum);
      if (minSelections < 1) {
        continue;
      }
      const path = readBinding(component.value);
      if (!path || VAULT_PATH_PATTERN.test(path)) {
        continue;
      }
      const key = pathKey(path);
      if (!key || seenKeys.has(key)) {
        continue;
      }
      seenKeys.add(key);
      const files = component.displayStyle === "files";
      const hasOfferedFiles = files
        ? (optionValues(component.options ?? component.items, data)?.length ?? 0) > 0
        : false;
      const label = typeof component.label === "string" && component.label.trim() ? component.label.trim() : key;
      required.push({
        key,
        component: kind,
        label,
        vault: false,
        minSelections,
        ...(files ? { files: true, hasOfferedFiles } : {}),
      });
      continue;
    }
    if (REQUIRED_NON_VAULT_COMPONENTS.has(kind) && component.required === true) {
      const path = readBinding(component.value);
      if (!path || VAULT_PATH_PATTERN.test(path)) {
        continue;
      }
      const key = pathKey(path);
      if (!key || seenKeys.has(key)) {
        continue;
      }
      seenKeys.add(key);
      const label = typeof component.label === "string" && component.label.trim() ? component.label.trim() : key;
      required.push({ key, component: kind, label, vault: false });
    }
  }
  return required;
}

function walkActions(value: unknown, into: Set<string>, depth: number): void {
  if (depth > 12) {
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      walkActions(item, into, depth + 1);
    }
    return;
  }
  if (!isPlainObject(value)) {
    return;
  }
  for (const [key, inner] of Object.entries(value)) {
    if (key === "action" && isPlainObject(inner)) {
      // The catalogue normalises an action to `{ event: { name, context? } }`
      // (the official shape); the bare `{ name }` is read as well.
      const event = isPlainObject(inner.event) ? inner.event : inner;
      if (typeof event.name === "string" && event.name.trim()) {
        into.add(event.name.trim());
      }
    }
    walkActions(inner, into, depth + 1);
  }
}

/** Every action name a component in the spec can raise. */
export function collectDeclaredActions(spec: CardSpec): Set<string> {
  const actions = new Set<string>();
  for (const component of spec.components ?? []) {
    walkActions(component, actions, 0);
  }
  return actions;
}

/**
 * What one key of an action's declared context may carry: anything plain when the surface works it out (bound, or a
 * function call), else what the card wrote.
 */
export type DeclaredContextKey = { bound: boolean; literals: unknown[] };

/** Whether the surface works the value out: a binding (`{ path }`) or a function call (`{ call }`), at any depth. */
function holdsBinding(value: unknown, depth = 0): boolean {
  if (depth > 8 || !value || typeof value !== "object") {
    return false;
  }
  if (Array.isArray(value)) {
    return value.some((item) => holdsBinding(item, depth + 1));
  }
  const { path, call } = value as { path?: unknown; call?: unknown };
  return (
    (typeof path === "string" && Object.keys(value).length === 1) ||
    typeof call === "string" ||
    Object.values(value).some((inner) => holdsBinding(inner, depth + 1))
  );
}

/**
 * The context each action declares (`event.context`), by action name and then key, over every component that raises
 * it: what a press's context may carry (seam S5; live check 2026-10-12, fault 2). A key bound to the data (`{ path }`,
 * relative inside a template's row) takes what the surface resolved for the row pressed; a literal key takes what the
 * card wrote.
 */
export function collectActionContexts(spec: CardSpec): Map<string, Map<string, DeclaredContextKey>> {
  const contexts = new Map<string, Map<string, DeclaredContextKey>>();
  const walk = (value: unknown, depth: number): void => {
    if (depth > 12 || !value || typeof value !== "object") {
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) {
        walk(item, depth + 1);
      }
      return;
    }
    for (const [key, inner] of Object.entries(value)) {
      if (key === "action" && isPlainObject(inner)) {
        const event = isPlainObject(inner.event) ? inner.event : inner;
        const name = typeof event.name === "string" ? event.name.trim() : "";
        if (name) {
          const declared = contexts.get(name) ?? new Map<string, DeclaredContextKey>();
          contexts.set(name, declared);
          for (const [contextKey, contextValue] of isPlainObject(event.context) ? Object.entries(event.context) : []) {
            const entry = declared.get(contextKey) ?? { bound: false, literals: [] };
            if (holdsBinding(contextValue)) {
              entry.bound = true;
            } else {
              entry.literals.push(contextValue);
            }
            declared.set(contextKey, entry);
          }
        }
      }
      walk(inner, depth + 1);
    }
  };
  for (const component of spec.components ?? []) {
    walk(component, 0);
  }
  return contexts;
}
