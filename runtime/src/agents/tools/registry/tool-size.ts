/**
 * What attaching a tool costs, for the hydrated `context_search` judge and
 * selector (private-repo/1p/plans/hydrated-context-search/, "It sees sizes").
 *
 * An attached tool puts its schema in the tools array: its name, its
 * description and its parameters. The catalogue holds exactly those for a tool
 * the registry has live (`recordPluginTool` captured them from the factory), so
 * the size is their JSON in bytes. A built-in mirror row has the description
 * only (its real schema rides the native tools field), so the description's
 * length is what is known and what is reported.
 *
 * Measured on the rows a search returns, a handful per call, and never held:
 * stringifying one schema is microseconds, and a held size would go stale the
 * moment the tool re-registers.
 */

import { getTool, type ToolEntry } from "./catalog.js";

function byteLength(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

/** The JSON length of the tool's schema in bytes; its description's length when the registry holds no parameters. */
export function toolSchemaBytes(entry: ToolEntry): number {
  if (entry.parameters === undefined) {
    return byteLength(entry.description);
  }
  try {
    return byteLength(
      JSON.stringify({ name: entry.name, description: entry.description, parameters: entry.parameters }),
    );
  } catch {
    // A schema that will not serialize (a cycle) cannot be sent either; the
    // description is the part that is known.
    return byteLength(entry.description);
  }
}

/** What loading a toolset attaches: every member's schema, a member the registry does not hold counting nothing. */
export function toolsetSchemaBytes(toolNames: readonly string[]): number {
  let total = 0;
  for (const name of toolNames) {
    const entry = getTool(name);
    if (entry) {
      total += toolSchemaBytes(entry);
    }
  }
  return total;
}
