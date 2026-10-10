/**
 * The a2ui recipes' old names (planning/ui-cards DECISIONS 75). The recipes
 * were named by the kind of thing they showed (stays, flights, results); a
 * kind name pigeonholes, so they are named by the shape of the card now
 * (picture-tiles, route-rows, linked-rows). The names are identifiers on
 * stored cards and in transcripts, so the old ones are read wherever a name
 * written before can arrive:
 *
 * - migration `2026-10-10-ui-cards-recipe-shapes` renames every stored card's
 *   recipe by this table;
 * - `ui_show` takes an old name for one release and answers with the new
 *   one, saying so in its result, so an agent's memory or a chat in flight
 *   does not break (the alias a rename leaves for one release, migrations
 *   README);
 * - the transcript rebuild and the store read an old name as its new one, so
 *   a card shown before (or written by the previous image after a rollback)
 *   reaches the chat under the name it has now.
 *
 * The table is JSON (`renames.json`) so the chat's tests read the same one
 * (`ui/src/components/ui-cards/chat/frame.test.ts`). Zero imports but that
 * file: the migration reads it without the recipe set.
 */

import RENAMES_FILE from "./renames.json" with { type: "json" };

/** Old name to new, as `renames.json` holds it. */
export const RECIPE_RENAMES: Readonly<Record<string, string>> = Object.freeze({ ...RENAMES_FILE.renames });

/** The new name of a recipe's old name; undefined for any other value, a current name included. */
export function renamedRecipe(name: unknown): string | undefined {
  const key = typeof name === "string" ? name.trim() : "";
  return key && Object.hasOwn(RECIPE_RENAMES, key) ? RECIPE_RENAMES[key] : undefined;
}

/** A recipe name as it is now: an old name's new one, any other name as given (trimmed). */
export function currentRecipeName(name: string): string {
  return renamedRecipe(name) ?? name.trim();
}
