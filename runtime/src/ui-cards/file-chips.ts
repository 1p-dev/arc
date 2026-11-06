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
 * The key of a list of files that offers files but whose kept list the press does not carry, or undefined. The chat
 * leaves a kept list out of a press until its list has drawn (the chips load in a chunk of their own), and every file
 * starts kept, so the door refuses a final press without it rather than send files the person never saw.
 */
export function unsentFileList(
  card: Pick<CardRecord, "spec" | "data">,
  values: Record<string, unknown>,
): string | undefined {
  const fields = collectDeclaredFields(card.spec, card.data);
  for (const list of fileChipComponents(card.spec)) {
    const key = list.keptPath?.slice(1);
    if (key && (fields.get(key)?.options?.length ?? 0) > 0 && !Object.hasOwn(values, key)) {
      return key;
    }
  }
  return undefined;
}

/**
 * The paths each list of files a press carries offered, in their order, by the kept list's key. A list the press does
 * not carry is not named, so a reopen or a dismiss names none. The composer reads them beside the kept list
 * (`compose.ts`): it names the paths taken off, and says nothing of a list that offered none.
 */
export function offeredFiles(
  card: Pick<CardRecord, "spec" | "data">,
  values: Record<string, unknown>,
): Record<string, string[]> {
  const keys = fileChipComponents(card.spec).flatMap((list) => (list.keptPath ? [list.keptPath.slice(1)] : []));
  if (keys.length === 0) {
    return {};
  }
  const fields = collectDeclaredFields(card.spec, card.data);
  const offered: Record<string, string[]> = {};
  for (const key of keys) {
    if (Array.isArray(values[key])) {
      offered[key] = fields.get(key)?.options ?? [];
    }
  }
  return offered;
}
