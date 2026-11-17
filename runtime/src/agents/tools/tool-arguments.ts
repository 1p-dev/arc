/**
 * The model's tool-call arguments, checked once for every tool before the tool
 * runs.
 *
 * Two defects shared a root here (v0.3.280 shakedown on the Kubernetes dev
 * tenant).
 *
 * UNKNOWN PARAMETERS WERE SILENTLY DROPPED. JSON Schema allows any key an
 * object schema does not name, and almost no tool schema says otherwise, so a
 * call with a misspelt parameter ran as if the parameter had been left out:
 * `workspace_id` for `workspaceId` wrote into the project's default Workspace,
 * and a nested `settings` object on `memory_system_settings_set` answered
 * "Updated" and changed nothing. Now the other spelling of a declared name
 * (case and separators only, `workspace_id` for `workspaceId`) is read as that
 * name, which is what the `common.ts` helpers already did for the tools that
 * read through them; and any other parameter the tool does not take is
 * refused, by name, with the parameter it most likely meant. That is the
 * convention the model already knows from other agent harnesses ("an
 * unexpected parameter was provided"), and the schema stays exactly what the
 * provider is sent: the check reads it, it does not rewrite it.
 *
 * A schema that takes free-form keys says so and is left alone:
 * `additionalProperties` set to `true` or to a schema, `patternProperties`, no
 * `properties` at all, or a union branch that is any of those. Only the top
 * level is checked. A nested object without `additionalProperties: false`
 * keeps JSON Schema's default, and one with it is already refused by the
 * schema validator below.
 *
 * AN ARGUMENT ERROR READ AS A FAULT. The model runner validates arguments
 * before `execute` and turns a failure into a bare sentence ("Validation failed
 * for tool ..."), so the save_memory nudge treated the agent's own malformed
 * call as a lesson to distil, and main went off to write a memory about a
 * mistyped `context_search` argument. The runner keeps only `error.message`
 * from whatever it catches, so a class or a field on the error cannot reach a
 * reader. The refusal therefore travels as the coded envelope every other
 * refusal uses, `{status:"error", tool, error:"invalid_argument", message}`,
 * serialised into that message: `tool-refusal.ts` reads the code from a text
 * block, and `invalid_argument` is in its refusal set. The verdict is the code,
 * never the sentence.
 *
 * The schema check is the runner's own (`validateToolArguments`), run here
 * first so its answer is coded too. When it passes here it passes again in the
 * runner, on the same arguments.
 *
 * A NUMBER, A SWITCH OR AN OBJECT SENT AS TEXT WAS REFUSED. Models often send
 * `"50"`, `"true"` or `"{\"percent\": 50}"` where the schema wants 50, true or
 * an object, and the runner's own conversion skips @sinclair/typebox schemas,
 * which all of ours are. The values are read as the types their fields declare
 * just before the check (`tool-argument-coercion.ts`, which says exactly what
 * is read and what is left for the check to refuse).
 *
 * A REF WRITTEN BEFORE THE RENAME WAS REFUSED. Task text, skills and notes
 * written before Player One carry vault and connection refs under the old
 * provider (`{ source: "connection", provider: "easy", adapter, id }`), and an
 * agent copies them into a call as written. Every schema and parser now wants
 * `player-one`, so a scheduled job that had run for months failed at its
 * first exec on mai (2026-10-16, the morning briefing's calendar call). The
 * stored text is the user's and is never rewritten; the call is read through
 * `normalizeLegacyRefsDeep` (operator ruling 45: read old spellings, write
 * new ones) before anything else sees it, so every tool takes the old
 * spelling, and an unknown provider is still refused by the tool's own check.
 */

import { validateToolArguments } from "@earendil-works/pi-ai";
import { normalizeLegacyRefsDeep } from "../../canon/legacy-names.js";
import { logDebug, logWarn } from "../../logger.js";
import { boundedLevenshteinDistance } from "../../utils/bounded-levenshtein.js";
import { readToolArgumentsAsSchemaTypes } from "./tool-argument-coercion.js";
import { describeEnumMismatches } from "./tool-argument-enums.js";
import { PlatformRefusalError } from "./tool-refusal.js";

/** The refusal code an argument the tool cannot take is answered with. In
 *  `PLATFORM_REFUSAL_CODES`, so it never arms the save_memory nudge. */
export const TOOL_ARGUMENT_REFUSAL_CODE = "invalid_argument";

/** The longest parameter list a refusal spells out; a larger tool is named
 *  by count so the refusal stays short. */
const MAX_LISTED_PARAMETERS = 24;

/** The validator's message ends with the whole call echoed back; the model
 *  already has its call, and a long `content` would make the envelope too big
 *  for the refusal reader to parse. */
const MAX_VALIDATOR_MESSAGE_CHARS = 2_000;

type SchemaRecord = Record<string, unknown>;

function asSchema(value: unknown): SchemaRecord | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as SchemaRecord) : undefined;
}

/** Does this object schema take keys it does not name? */
function takesFreeFormKeys(schema: SchemaRecord): boolean {
  const additional = schema.additionalProperties;
  if (additional === true || (additional && typeof additional === "object")) {
    return true;
  }
  return asSchema(schema.patternProperties) !== undefined;
}

/**
 * Every parameter name the schema declares at its top level, or `null` when
 * the schema takes free-form keys and an unknown name is not an error.
 *
 * Union and intersection branches (`anyOf`, `oneOf`, `allOf`) add their names,
 * and one free-form branch makes the whole schema free-form. A branch that
 * names nothing (`{ required: ["query"] }`) is a constraint, not a shape, and
 * adds nothing. A schema that names no parameter anywhere is free-form.
 */
export function declaredParameterNames(schema: unknown): string[] | null {
  const root = asSchema(schema);
  if (!root) {
    return null;
  }
  const names = new Set<string>();
  let sawProperties = false;
  const visit = (node: SchemaRecord): boolean => {
    if (takesFreeFormKeys(node)) {
      return false;
    }
    const properties = asSchema(node.properties);
    if (properties) {
      sawProperties = true;
      for (const name of Object.keys(properties)) {
        names.add(name);
      }
    }
    for (const key of ["anyOf", "oneOf", "allOf"] as const) {
      const branches = node[key];
      if (!Array.isArray(branches)) {
        continue;
      }
      for (const branch of branches) {
        const branchSchema = asSchema(branch);
        if (branchSchema && !visit(branchSchema)) {
          return false;
        }
      }
    }
    return true;
  };
  if (!visit(root) || !sawProperties) {
    return null;
  }
  return [...names];
}

/** Lower case with separators dropped: `workspace_id`, `workspaceId` and
 *  `workspace-id` all read `workspaceid`. */
function foldName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, "");
}

/** The declared parameter an unknown name most likely meant, if one is close. */
export function nearestParameterName(unknown: string, declared: readonly string[]): string | undefined {
  const folded = foldName(unknown);
  if (!folded) {
    return undefined;
  }
  const sameWhenFolded = declared.find((name) => foldName(name) === folded);
  if (sameWhenFolded) {
    return sameWhenFolded;
  }
  const maxDistance = folded.length >= 5 ? 2 : 1;
  let best: { name: string; distance: number } | undefined;
  for (const name of declared) {
    const distance = boundedLevenshteinDistance(folded, foldName(name), maxDistance);
    if (distance !== null && (!best || distance < best.distance)) {
      best = { name, distance };
    }
  }
  return best?.name;
}

export interface UnknownParameter {
  name: string;
  /** The declared parameter it most likely meant. */
  suggestion?: string;
}

/**
 * The call with each parameter the tool takes under another spelling renamed
 * to the spelling the schema declares: `workspace_id` for `workspaceId`,
 * `thresholdFiles` for `threshold_files`. The tool helpers in `common.ts`
 * already read a camelCase parameter's snake_case spelling
 * (`readSnakeCaseParamRaw`), but only for tools that read through them; this
 * makes the spelling mean the same thing for every tool. A spelling whose
 * declared name is also present is left for the refusal below, which names
 * both.
 */
export function canonicaliseParameterSpellings(schema: unknown, args: unknown): unknown {
  const record = asSchema(args);
  if (!record) {
    return args;
  }
  const declared = declaredParameterNames(schema);
  if (!declared) {
    return args;
  }
  const known = new Set(declared);
  const byFoldedName = new Map<string, string>();
  for (const name of declared) {
    const folded = foldName(name);
    // Two declared names that fold alike leave the spelling ambiguous.
    byFoldedName.set(folded, byFoldedName.has(folded) ? "" : name);
  }
  let next: Record<string, unknown> | undefined;
  for (const name of Object.keys(record)) {
    if (known.has(name)) {
      continue;
    }
    const target = byFoldedName.get(foldName(name));
    if (!target || Object.hasOwn(record, target) || (next && Object.hasOwn(next, target))) {
      continue;
    }
    next ??= { ...record };
    next[target] = next[name];
    delete next[name];
  }
  return next ?? args;
}

/** The top-level arguments the schema does not declare, in call order. */
export function findUnknownParameters(schema: unknown, args: unknown): UnknownParameter[] {
  const record = asSchema(args);
  if (!record) {
    return [];
  }
  const declared = declaredParameterNames(schema);
  if (!declared) {
    return [];
  }
  const known = new Set(declared);
  return Object.keys(record)
    .filter((name) => !known.has(name))
    .map((name) => {
      const suggestion = nearestParameterName(name, declared);
      return suggestion ? { name, suggestion } : { name };
    });
}

function quote(name: string): string {
  return `\`${name}\``;
}

/** The sentence a call with unknown parameters is refused with. */
export function describeUnknownParameters(
  toolName: string,
  unknown: readonly UnknownParameter[],
  declared: readonly string[],
): string {
  const lines = unknown.map((entry) =>
    entry.suggestion
      ? `${quote(entry.name)} is not a parameter of ${toolName}; did you mean ${quote(entry.suggestion)}?`
      : `${quote(entry.name)} is not a parameter of ${toolName}.`,
  );
  if (unknown.some((entry) => !entry.suggestion)) {
    lines.push(
      declared.length === 0
        ? `${toolName} takes no parameters.`
        : declared.length <= MAX_LISTED_PARAMETERS
          ? `${toolName} takes: ${declared.join(", ")}.`
          : `${toolName} takes ${declared.length} parameters; its schema lists them.`,
    );
  }
  lines.push("The call did not run. Call it again with only the parameters it takes.");
  return lines.join("\n");
}

function validatorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  // Drop the echoed call (see MAX_VALIDATOR_MESSAGE_CHARS). Display only: the
  // verdict was taken when the validator threw.
  const echo = raw.indexOf("\n\nReceived arguments:");
  const kept = (echo >= 0 ? raw.slice(0, echo) : raw).trim();
  return kept.length > MAX_VALIDATOR_MESSAGE_CHARS ? `${kept.slice(0, MAX_VALIDATOR_MESSAGE_CHARS)}...` : kept;
}

export type ToolArgumentRefusalEnvelope = {
  status: "error";
  tool: string;
  error: typeof TOOL_ARGUMENT_REFUSAL_CODE;
  message: string;
};

/**
 * The thrown form of an argument refusal. Its message is the coded envelope,
 * serialised, because the model runner keeps nothing but the message; the
 * envelope also rides on the error itself, so a caller that catches it
 * (`tools_load`'s transparent autoload) answers with the envelope rather than
 * a sentence wrapped in another one.
 */
export class ToolArgumentRefusalError extends PlatformRefusalError {
  readonly envelope: ToolArgumentRefusalEnvelope;

  constructor(toolName: string, message: string) {
    const envelope: ToolArgumentRefusalEnvelope = {
      status: "error",
      tool: toolName,
      error: TOOL_ARGUMENT_REFUSAL_CODE,
      message,
    };
    super(JSON.stringify(envelope, null, 2));
    this.name = "ToolArgumentRefusalError";
    this.envelope = envelope;
  }
}

export function toolArgumentRefusalError(toolName: string, message: string): ToolArgumentRefusalError {
  return new ToolArgumentRefusalError(toolName, message);
}

export interface CheckableTool {
  name: string;
  description?: string;
  parameters?: unknown;
}

/**
 * Refuse a call the tool cannot take; return nothing when it can.
 *
 * Throws `toolArgumentRefusalError`. Unknown parameters are named first; the
 * schema check then runs on the call without them, so a call with both
 * problems hears about both at once.
 */
export function assertToolArguments(tool: CheckableTool, args: unknown): void {
  const schema = asSchema(tool.parameters);
  if (!schema) {
    return;
  }
  const unknown = findUnknownParameters(schema, args);
  const record = asSchema(args);
  const checked =
    unknown.length > 0 && record
      ? Object.fromEntries(Object.entries(record).filter(([name]) => !unknown.some((entry) => entry.name === name)))
      : args;
  let schemaProblem: string | undefined;
  try {
    validateToolArguments(
      { name: tool.name, description: tool.description ?? "", parameters: tool.parameters as never },
      { type: "toolCall", id: "", name: tool.name, arguments: (checked ?? {}) as Record<string, unknown> },
    );
  } catch (error) {
    // The runner says a value is not one of the allowed ones without saying which they are.
    schemaProblem = [validatorMessage(error), ...describeEnumMismatches(schema, checked)].join("\n");
  }
  if (unknown.length === 0 && !schemaProblem) {
    return;
  }
  const parts: string[] = [];
  if (unknown.length > 0) {
    parts.push(describeUnknownParameters(tool.name, unknown, declaredParameterNames(schema) ?? []));
  }
  if (schemaProblem) {
    parts.push(
      unknown.length > 0
        ? `Also: ${schemaProblem}`
        : `${schemaProblem}\nThe call did not run. Correct the arguments and call it again.`,
    );
  }
  throw toolArgumentRefusalError(tool.name, parts.join("\n"));
}

/**
 * The call with every native vault and connection ref in it, at any depth,
 * read as this build writes it: a ref under an old provider (`easy`,
 * `openclaw`) comes back under `player-one`. The same value comes back when
 * there was nothing to read, and a ref under any other provider is left for
 * the tool to refuse.
 */
export function readLegacyRefsInToolArguments(toolName: string, args: unknown): unknown {
  const read = normalizeLegacyRefsDeep(args);
  if (read !== args) {
    logDebug(
      `tools: ${toolName} was called with a vault or connection ref under a pre-rename provider; read as player-one`,
    );
  }
  return read;
}

/**
 * The call with each value a model sent as text (a number, a switch, JSON text
 * of an object or an array) read as the type its field declares
 * (`tool-argument-coercion.ts`). The same value comes back when there was
 * nothing to read, and when the reading failed: it is a convenience, so a
 * failure in it leaves the call to the schema check as sent rather than
 * failing a call that would have passed.
 */
function readToolArgumentText(toolName: string, schema: unknown, args: unknown): unknown {
  let read: unknown;
  try {
    read = readToolArgumentsAsSchemaTypes(schema, args, { afterJsonText: normalizeLegacyRefsDeep });
  } catch (error) {
    logWarn(
      `tools: ${toolName} arguments could not be read as their schema's types (${error instanceof Error ? error.name : "unknown"}); checked as sent`,
    );
    return args;
  }
  if (read !== args) {
    logDebug(`tools: ${toolName} was called with values sent as text; read as the types its schema declares`);
  }
  return read;
}

/**
 * The `prepareArguments` every tool is given: refs under a pre-rename
 * provider read as current ones, the tool's own preparation (aliases, legacy
 * shapes), then the declared spelling of each parameter, then values sent as
 * text read as their fields' types (refs inside that JSON text read as
 * current ones too), then the check. The check sees what the tool would see,
 * so an alias the tool maps is never refused.
 */
export function prepareCheckedToolArguments(
  tool: CheckableTool & { prepareArguments?: (args: unknown) => unknown },
  args: unknown,
): unknown {
  const current = readLegacyRefsInToolArguments(tool.name, args);
  const prepared = tool.prepareArguments ? tool.prepareArguments(current) : current;
  const canonical = canonicaliseParameterSpellings(tool.parameters, prepared);
  const typed = readToolArgumentText(tool.name, tool.parameters, canonical);
  assertToolArguments(tool, typed);
  return typed;
}
