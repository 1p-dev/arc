/**
 * Reading a flow build's declared Entry Point inputs, and turning what someone
 * typed into the `input` the runtime will accept (#583).
 *
 * This no longer mirrors the runtime's rules -- it CALLS them. #584 replaced
 * three hand-written validators with one shared module, so what this form
 * accepts and what `flow.runs.start` accepts are the same code rather than two
 * descriptions of the same intention that have to be kept in step.
 *
 * What stays here is the part that is genuinely the form's job: turning
 * strings out of input boxes into the declared types. Judging the result is
 * the shared rule's.
 *
 * Kept free of React so the coercion can be tested without rendering.
 */

// A RELATIVE path, not an alias. An alias whose key looks like a bare package
// specifier ("@flowdown-runtime/...") is treated as a DEPENDENCY by vite's
// dev-time optimizeDeps scanner, which fails with "imported but could not be
// resolved" even when `resolve.alias` is correct and `vite build` succeeds --
// which is exactly how #584 broke the operator's dev server while the build,
// vitest and tsc were all green. This is the same relative form
// plugin/src/runtime/flowRunsTool.ts uses to reach the flowdown lib types.
import { checkEntryPointInput } from "../../../../runtime/assets/flowdown/runtime/js/entry-point-schema.mjs";

export type EntryPointFieldType = "string" | "number" | "integer" | "boolean";

export type EntryPointField = {
  name: string;
  /** Unrecognised declared types fall back to `string`: a text box the user can
   *  fill is more useful than a field the form refuses to draw. */
  type: EntryPointFieldType;
  required: boolean;
  description?: string;
  /** Declared allowed values. A field with these renders as a select rather
   *  than a text box: an unpickable wrong value beats a validated one, and it
   *  is the case #584 found nothing was enforcing anywhere. */
  options?: unknown[];
};

const KNOWN_TYPES: EntryPointFieldType[] = ["string", "number", "integer", "boolean"];

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/**
 * The declared fields, or null when this build has no Entry Point to prompt
 * for. Null is the "keep the one-click Run" signal, and it must stay distinct
 * from an empty array: a schema declaring no properties is still an Entry
 * Point, and prompting with an empty form would be absurd, so both answer null.
 */
export function readEntryPointFields(schema: unknown): EntryPointField[] | null {
  if (!isPlainObject(schema)) return null;
  const properties = isPlainObject(schema.properties) ? schema.properties : null;
  if (!properties) return null;
  const required = new Set(
    Array.isArray(schema.required) ? schema.required.filter((r): r is string => typeof r === "string") : [],
  );
  const fields: EntryPointField[] = [];
  for (const [name, raw] of Object.entries(properties)) {
    const prop = isPlainObject(raw) ? raw : {};
    const declared = typeof prop.type === "string" ? prop.type : "string";
    fields.push({
      name,
      type: (KNOWN_TYPES as string[]).includes(declared) ? (declared as EntryPointFieldType) : "string",
      required: required.has(name),
      description: typeof prop.description === "string" ? prop.description : undefined,
      options: Array.isArray(prop.enum) && prop.enum.length > 0 ? prop.enum : undefined,
    });
  }
  return fields.length > 0 ? fields : null;
}

export type CoerceResult =
  | { ok: true; input: Record<string, unknown> }
  | { ok: false; errors: string[] };

/**
 * Form values are strings; the schema wants types. An optional field left blank
 * is OMITTED rather than sent as an empty string, because `""` against a
 * `number` is a type error the RPC would refuse and "I did not fill this in"
 * is what the user meant.
 */
export function coerceEntryPointInput(
  fields: EntryPointField[],
  raw: Record<string, string | boolean>,
  /** The build's schema. Passed so the shared rule can judge the coerced
   *  input; omitted only by callers testing the coercion alone. */
  schema?: unknown,
): CoerceResult {
  const input: Record<string, unknown> = {};
  const errors: string[] = [];

  for (const field of fields) {
    const value = raw[field.name];
    if (field.type === "boolean") {
      // A checkbox always has a value, so a boolean is never "missing".
      input[field.name] = value === true || value === "true";
      continue;
    }
    const text = typeof value === "string" ? value.trim() : "";
    if (text === "") {
      if (field.required) errors.push(`"${field.name}" is required`);
      continue;
    }
    if (field.type === "string") {
      input[field.name] = text;
      continue;
    }
    const num = Number(text);
    if (!Number.isFinite(num)) {
      // Not `a ${field.type}`: that renders "a integer" in front of the person
      // who has to act on it.
      errors.push(`"${field.name}" must be a number`);
      continue;
    }
    if (field.type === "integer" && !Number.isInteger(num)) {
      errors.push(`"${field.name}" must be a whole number`);
      continue;
    }
    input[field.name] = num;
  }

  if (errors.length > 0) return { ok: false, errors };
  if (schema === undefined) return { ok: true, input };

  // The same rule the RPC and the artifact run. Anything it refuses -- an enum
  // that is not one of the declared values, a number under `minimum`, a string
  // under `minLength` -- is refused here, in the dialog, rather than after a
  // round trip.
  const checked = checkEntryPointInput(input, schema);
  if (checked.ok === false) return { ok: false, errors: checked.errors };
  return { ok: true, input: checked.value };
}

/**
 * A build compiled BEFORE `flow_builds.entryPointInputSchema` existed
 * (`plugin/src/db.ts:1561`, a plain nullable ADD COLUMN with no backfill).
 * Such a row carries null for ever, until the flow is recompiled.
 *
 * It is not harmless, and it is not what it looks like. `resolveStartInvocation`
 * has nothing to validate, so it starts the run as `reason: "trigger"` — and
 * the artifact branches on `rt.reason === "direct"`, so an Entry Point flow
 * started this way runs the trigger branch and does nothing. That is exactly
 * the green-run-that-did-nothing shape #582 removed, surviving here because
 * the RPC cannot tell the flow has an Entry Point at all.
 *
 * The UI can tell, because the compiler persists the two separately: the
 * manifest's `compileReport.entryPoint` is present while the schema column is
 * null. `flow_describe` reads them from the same pair. So this is the one case
 * where refusing to start is the kinder answer — a message that says what to
 * do beats a run that reports success and did nothing.
 */
export function buildPredatesInputSchema(build: {
  entryPointInputSchema?: unknown;
  compileReport?: unknown;
  sourceDeclaresEntryPoint?: unknown;
}): boolean {
  const schema = build.entryPointInputSchema;
  const hasSchema = schema !== null && schema !== undefined && typeof schema === "object";
  if (hasSchema) return false;
  // #590. The `compileReport.entryPoint` test below only catches builds that
  // recorded one, and builds compiled before 2026-05-22 recorded NEITHER.
  // For those the row is indistinguishable from a
  // trigger-only flow, so the source is the only thing that knows, and
  // `flow.builds.list` now reads it per row. Trust it when it is there.
  if (build.sourceDeclaresEntryPoint === true) return true;
  const report = build.compileReport;
  if (!report || typeof report !== "object" || Array.isArray(report)) return false;
  const entryPoint = (report as Record<string, unknown>).entryPoint;
  return entryPoint !== null && entryPoint !== undefined && typeof entryPoint === "object";
}

/** What to tell the operator about such a build. Named so the test and the
 *  component cannot drift about the wording. */
export const REBUILD_FOR_INPUTS_MESSAGE =
  "This flow was built before input prompting existed, so its declared inputs are not recorded. " +
  "Rebuild it (Edit flow, then ask for a recompile) before running it from here — starting it now " +
  "would run its trigger branch and do nothing.";
