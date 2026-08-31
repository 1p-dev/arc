/**
 * Types for the shared Entry Point rule (#584). The implementation is plain
 * `.mjs` because the artifact runtime is executed by node and cannot import
 * TypeScript; this declaration is what lets the plugin and the UI consume the
 * same file with types, the way `plugin/shared/filesystem-migrations.d.mts` did
 * does for its module.
 */

export type EntryPointCheck =
  | { ok: true; value: Record<string, unknown> }
  | { ok: false; errors: string[] };

/** True when `value` satisfies a declared JSON Schema `type`. An unrecognised
 *  type answers true: the schema may be newer than the rule. */
export function entryPointMatchesType(value: unknown, type: string): boolean;

/** The type name to put in an error message: "null", "array", or `typeof`. */
export function entryPointActualType(value: unknown): string;

/**
 * The one rule. Returns the normalised input with schema defaults applied, or
 * the list of reasons it is not acceptable. Never throws for a validation
 * failure.
 */
export function checkEntryPointInput(input: unknown, schema: unknown): EntryPointCheck;
