import { collectDeclaredFields } from "./spec-fields.js";
import type { CardRecord, CardSpec } from "./types.js";

/**
 * Lists of files on a card: a ChoicePicker with `displayStyle: "files"` (the canon's `checkFileChips`), the files an
 * agent prepared for the person to open beside the chat or take off before they go, as Gmail's compose shows an
 * email's attachments. The person can only take files off: the press carries the kept list, which the acceptor holds
 * to the offered paths as it holds any choice to its options, so a press can never add a path.
 *
 * Read off the normalised spec the way the acceptor reads a field: the kept list's key is its bound path without the
 * slash, and the offered paths are its options' values, written or bound (`collectDeclaredFields`).
 */

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** A list of files in the spec: its place, and the kept list's bound path when it binds one. */
export type FileChipComponent = { index: number; component: Record<string, unknown>; keptPath: string | null };

/** Every list of files in the spec, in spec order. */
export function fileChipComponents(spec: CardSpec): FileChipComponent[] {
  const found: FileChipComponent[] = [];
  (spec.components ?? []).forEach((component, index) => {
    if (!isPlainObject(component) || component.component !== "ChoicePicker" || component.displayStyle !== "files") {
      return;
    }
    const value = component.value;
    const keptPath =
      isPlainObject(value) && typeof value.path === "string" && value.path.startsWith("/") ? value.path : null;
    found.push({ index, component, keptPath });
  });
  return found;
}

/** Whether a card offers files: what decides that a read of it names the workspace they are in. */
export function cardOffersFiles(spec: CardSpec): boolean {
  return fileChipComponents(spec).length > 0;
}

/**
 * The paths a press took off each list of files it carries, by the kept list's key: the offered paths, in their
 * order, that the kept list leaves out. A list the press does not carry is not named, so a reopen or a dismiss names
 * none. The composer writes them beside the kept list (`compose.ts`), so the agent reads both.
 */
export function removedFiles(
  card: Pick<CardRecord, "spec" | "data">,
  values: Record<string, unknown>,
): Record<string, string[]> {
  const keys = fileChipComponents(card.spec).flatMap((list) => (list.keptPath ? [list.keptPath.slice(1)] : []));
  if (keys.length === 0) {
    return {};
  }
  const fields = collectDeclaredFields(card.spec, card.data);
  const removed: Record<string, string[]> = {};
  for (const key of keys) {
    const kept = values[key];
    if (!Array.isArray(kept)) {
      continue;
    }
    const offered = fields.get(key)?.options ?? [];
    removed[key] = offered.filter((path) => !kept.includes(path));
  }
  return removed;
}
