/**
 * The alias that attaches a vault item to a dynamic-tool secret slot,
 * `player-one:dynamic-tool-secret:<slot>`. The secret store writes it and the
 * vault's reference view reads it back; both go through here.
 *
 * Aliases live inside the item's encrypted metadata, where nothing renames
 * them, so an item an older build attached keeps its alias under the old
 * prefix (`LEGACY_DYNAMIC_TOOL_SECRET_ALIAS_PREFIX`) and is read under either
 * (operator ruling 45). New aliases are written under the new prefix only.
 */

import { LEGACY_DYNAMIC_TOOL_SECRET_ALIAS_PREFIX } from "../../../canon/legacy-names.js";

/** The prefix a slot alias is written under. */
export const DYNAMIC_TOOL_SECRET_ALIAS_PREFIX = "player-one:dynamic-tool-secret:";

/** The alias a slot is attached under. */
export function dynamicToolSecretAlias(slot: string): string {
  return `${DYNAMIC_TOOL_SECRET_ALIAS_PREFIX}${slot}`;
}

/** The slot an alias names, under either prefix, or undefined for any other alias. */
export function dynamicToolSecretSlotOf(alias: string): string | undefined {
  const prefix = [DYNAMIC_TOOL_SECRET_ALIAS_PREFIX, LEGACY_DYNAMIC_TOOL_SECRET_ALIAS_PREFIX].find((candidate) =>
    alias.startsWith(candidate),
  );
  return prefix === undefined ? undefined : alias.slice(prefix.length);
}
