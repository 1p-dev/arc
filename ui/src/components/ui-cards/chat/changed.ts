/**
 * Whether a press changed the card it answered: any of the card's input fields in the press holding something other
 * than what the card drew. The answer row reads it, so a press on a button with a `changedLabel` ("Review changes")
 * is named by the words the person pressed (chat/answerSummary.ts). It is the canon's own rule, as the open card reads
 * it (host/live-sync.ts): the fields are `readEditableFieldPaths`'s and a value holds what it held by `sameFieldValue`.
 * This file exists because importing the canon here would move the whole catalogue into every chat's first load, and
 * the chat page's eager graph carries nothing of ui-cards but chat/ (host/eager-graph.test.ts), as quiz.ts says;
 * changed.test.ts holds both readings to the canon's own over the same inputs.
 */
import { FRAME_COMPONENT_LISTS } from "./frame";
import { VAULT_VALUE_PREFIX } from "./vaultCapture";

type Spec = { components?: unknown };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value) && [null, Object.prototype].includes(Object.getPrototypeOf(value));

/** What the person edits in place: an input (frame.ts's list, held to the canon's), a choice or a segmented control; never a vault field. */
const EDITABLE = new Set<string>(FRAME_COMPONENT_LISTS.inputs);
EDITABLE.add("ChoiceCards");
EDITABLE.add("Segmented");
EDITABLE.delete("VaultField");

/** The card's editable fields' paths, in card order, each once (the canon's `readEditableFieldPaths`). */
export function editablePaths(spec: Spec | null | undefined): string[] {
  const paths: string[] = [];
  for (const component of Array.isArray(spec?.components) ? spec.components : []) {
    if (!isRecord(component) || typeof component.component !== "string" || !EDITABLE.has(component.component)) continue;
    const value = component.value;
    const path = isRecord(value) && Object.keys(value).length === 1 && typeof value.path === "string" ? value.path : undefined;
    if (path?.startsWith("/") && !path.slice(1).toLowerCase().startsWith(VAULT_VALUE_PREFIX) && !paths.includes(path)) paths.push(path);
  }
  return paths;
}

/** Whether a field holds what it held: equal values, or two empty ones (the canon's `sameFieldValue`). */
export function sameValue(a: unknown, b: unknown): boolean {
  const empty = (value: unknown) => value === undefined || value === null || value === "" || (Array.isArray(value) && value.length === 0);
  if (empty(a) || empty(b)) return empty(a) && empty(b);
  if (!a || !b || typeof a !== "object" || typeof b !== "object" || Array.isArray(a) !== Array.isArray(b)) return a === b;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => Object.prototype.hasOwnProperty.call(b, key) && sameValue((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]));
}

function at(data: unknown, path: string): unknown {
  let current = data;
  for (const segment of path.split("/").slice(1)) {
    if (Array.isArray(current)) current = Number.isInteger(Number(segment)) && Number(segment) >= 0 ? current[Number(segment)] : undefined;
    else if (isRecord(current) && Object.prototype.hasOwnProperty.call(current, segment)) current = current[segment];
    else return undefined;
  }
  return current;
}

/**
 * Whether the press's values differ from what the card drew in any input field it carries but the press's notes. `values` is the press's,
 * keyed by the field's path without its leading slash; a field the press leaves out is not counted.
 */
export function pressChangedCard(spec: Spec | null | undefined, data: unknown, values: Record<string, unknown>, notesPath?: string): boolean {
  // The press's own notes (`Button.notes`) are no change of the card's.
  return editablePaths(spec).some((path) => {
    if (path === notesPath) return false;
    const key = path.slice(1);
    return Object.prototype.hasOwnProperty.call(values, key) && !sameValue(values[key], at(data, path));
  });
}
