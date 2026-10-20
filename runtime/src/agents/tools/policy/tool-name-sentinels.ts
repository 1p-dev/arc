/**
 * Names reserved for allow-list sentinels, which no tool may take.
 *
 * The turn decider answers some turns with an allow list naming no tool at
 * all (a public link whose agent left the jail, a jailed kernel the ceiling
 * emptied, an agent whose jail status cannot be read), because an EMPTY list
 * means "no filter" at the attempt site. Those lists only filter everything out
 * while no tool carries the name in them. Providers refuse such names, but
 * registration did not (review of the jail floor trim, 2026-10-20, note 5), so
 * every sentinel starts with `TOOL_NAME_SENTINEL_PREFIX` and the plugin tool
 * resolver refuses any tool whose name starts with it. Core tools and dynamic
 * tools have fixed or pattern-checked names that cannot.
 */
export const TOOL_NAME_SENTINEL_PREFIX = "@";

/** True for a name only a sentinel may have. */
export function isReservedToolName(name: string): boolean {
  return name.startsWith(TOOL_NAME_SENTINEL_PREFIX);
}
