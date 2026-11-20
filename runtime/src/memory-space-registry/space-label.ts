/**
 * A memory space as a list names it (Frank, 2026-11-20, from a live check on
 * an instance with 73 spaces, where every Searched, Not searched and Skipped
 * line and every hit's label named a space by `arc://<host>/<uuid>` alone, so
 * neither a person nor an agent could tell one from another): its title, short,
 * beside the name a call takes back, its ref (else its slug), which stays the
 * thing to copy into `sources` or `target_slug`.
 */

import { clipDescription } from "./describe.js";

/** How many characters of a title stand beside a ref. */
export const SPACE_LABEL_TITLE_MAX_CHARS = 40;

/**
 * The title, short, where it adds something to the names beside it; null where
 * it is empty, one of them (an instance space named by its slug), or the id a
 * ref ends in (a connected space titled by its id).
 */
export function titleBeside(
  title: string | null | undefined,
  ...names: ReadonlyArray<string | undefined>
): string | null {
  const shown = clipDescription(title ?? "", SPACE_LABEL_TITLE_MAX_CHARS);
  const same = (other: string) => shown.toLowerCase() === other.toLowerCase();
  const said = names.flatMap((name) => (name ? [name, name.split(/[/:]/).pop() ?? ""] : []));
  return shown && !said.some(same) ? shown : null;
}

/** `Ops notes (arc://…)`, or the name alone where the title adds nothing to it. */
export function spaceLabel(name: string, title: string | null | undefined): string {
  const shown = titleBeside(title, name);
  return shown ? `${shown} (${name})` : name;
}

/** A name as a list shows it: its label where `labels` has one, else the name itself. */
export function labelledName(name: string, labels: ReadonlyMap<string, string> | undefined): string {
  return labels?.get(name) ?? name;
}
