import type { ErrorObject } from "ajv";
import { formatValidationErrors } from "../protocol/index.js";

/**
 * Why this module exists.
 *
 * `cron.update`, `cron.remove` and `cron.run` all validate against an anyOf of
 * two branches that differ only in the selector key -- `{ id, ... }` or
 * `{ jobId, ... }`. ajv reports every branch's failure side by side, so a call
 * that names `id` and forgets the `patch` wrapper comes back as
 *
 *   must have required property 'patch'; at root: unexpected property 'payload';
 *   must have required property 'jobId'; at root: unexpected property 'id';
 *   must match a schema in anyOf
 *
 * which reads as "`id` is rejected and `jobId` is required" when both selectors
 * are accepted and the only real fault is the missing `patch`. That is exactly
 * what the 0.3.194 shakedown read off the wire and wrote up as N3.
 *
 * So the message leads with the shape the method accepts -- derived from the
 * schema itself, so it cannot drift from what the validator does -- reports the
 * selector alternation once and honestly, and keeps every other ajv complaint
 * unchanged. No accepted shape moves.
 */

/** The two interchangeable ways every cron method names a job. */
export const CRON_SELECTOR_KEYS = ["id", "jobId"] as const;

const SELECTOR_KEY_SET = new Set<string>(CRON_SELECTOR_KEYS);

type ObjectSchemaLike = {
  properties?: Record<string, unknown>;
  required?: unknown;
  anyOf?: unknown;
};

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/**
 * The object branches of a params schema: one for a plain object, two for the
 * id-or-jobId union.
 */
function schemaBranches(schema: unknown): ObjectSchemaLike[] {
  const root = asRecord(schema);
  if (!root) {
    return [];
  }
  if (Array.isArray(root.anyOf)) {
    return root.anyOf.map((branch) => asRecord(branch)).filter((branch): branch is ObjectSchemaLike => Boolean(branch));
  }
  return [root as ObjectSchemaLike];
}

function quote(key: string): string {
  return `'${key}'`;
}

/**
 * One sentence naming the root keys a cron params schema accepts, with the
 * interchangeable selectors collapsed into a single alternation. Read from the
 * schema, never from a hand-written copy of it.
 */
export function describeCronParamsShape(schema: unknown): string {
  const selectors: string[] = [];
  const required: string[] = [];
  const optional: string[] = [];
  const seen = new Set<string>();

  for (const branch of schemaBranches(schema)) {
    const properties = asRecord(branch.properties);
    if (!properties) {
      continue;
    }
    const requiredKeys = new Set(Array.isArray(branch.required) ? branch.required.filter(isString) : []);
    for (const key of Object.keys(properties)) {
      if (SELECTOR_KEY_SET.has(key)) {
        if (!selectors.includes(key)) {
          selectors.push(key);
        }
        continue;
      }
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      (requiredKeys.has(key) ? required : optional).push(key);
    }
  }

  const parts: string[] = [];
  if (selectors.length) {
    parts.push(selectors.map(quote).join(" or "));
  }
  parts.push(...required.map(quote));
  if (optional.length) {
    parts.push(`optional: ${optional.map(quote).join(", ")}`);
  }
  return `{ ${parts.join(", ")} }`;
}

function isString(value: unknown): value is string {
  return typeof value === "string";
}

/** How many of `id` / `jobId` the caller actually supplied. */
function suppliedSelectors(params: unknown): string[] {
  const record = asRecord(params);
  if (!record) {
    return [];
  }
  return CRON_SELECTOR_KEYS.filter((key) => key in record);
}

/**
 * Drop the errors that only exist because the union has two branches: a
 * required-selector complaint from the branch the caller did not use, and the
 * matching additionalProperties complaint about the selector they did use.
 * The anyOf summary goes too -- "must match a schema in anyOf" tells a caller
 * nothing the shape sentence has not already said.
 */
function withoutSelectorNoise(errors: ErrorObject[] | null | undefined): ErrorObject[] {
  if (!errors?.length) {
    return [];
  }
  return errors.filter((error) => {
    if (error.keyword === "anyOf") {
      return false;
    }
    if (error.instancePath) {
      return true;
    }
    if (error.keyword === "required") {
      const missing = (error.params as { missingProperty?: unknown } | undefined)?.missingProperty;
      return !(isString(missing) && SELECTOR_KEY_SET.has(missing));
    }
    if (error.keyword === "additionalProperties") {
      const extra = (error.params as { additionalProperty?: unknown } | undefined)?.additionalProperty;
      return !(isString(extra) && SELECTOR_KEY_SET.has(extra));
    }
    return true;
  });
}

/**
 * The invalid_request sentence for a refused cron params object: the accepted
 * shape first, then what is actually wrong with this call.
 */
export function cronParamsErrorMessage(params: {
  method: string;
  schema: unknown;
  params: unknown;
  errors: ErrorObject[] | null | undefined;
}): string {
  const shape = describeCronParamsShape(params.schema);
  const problems: string[] = [];

  const hasSelectors = schemaBranches(params.schema).some((branch) =>
    Object.keys(asRecord(branch.properties) ?? {}).some((key) => SELECTOR_KEY_SET.has(key)),
  );
  if (hasSelectors) {
    const supplied = suppliedSelectors(params.params);
    if (supplied.length === 0) {
      problems.push(`must have required property ${CRON_SELECTOR_KEYS.map(quote).join(" or ")}`);
    } else if (supplied.length > 1) {
      problems.push(`supply exactly one of ${CRON_SELECTOR_KEYS.map(quote).join(" or ")}, not both`);
    }
  }

  const remaining = hasSelectors ? withoutSelectorNoise(params.errors) : (params.errors ?? []);
  if (remaining.length) {
    problems.push(formatValidationErrors(remaining));
  }

  const detail = problems.length ? problems.join("; ") : formatValidationErrors(params.errors);
  return `invalid ${params.method} params: expected ${shape}; ${detail}`;
}

/**
 * `cron.update` with a patch that applies nothing.
 *
 * The normaliser strips the legacy top-level agent-turn fields (`model`,
 * `thinking`, `message`, `text`, `deliver`, `channel`, `to`, ...) once it has
 * copied them into an `agentTurn` payload -- and a patch that carries no
 * payload has nothing to copy them into, so `{ patch: { model: "x" } }`
 * normalises to `{}`, passes the schema, and used to answer ok with the job
 * untouched. `easy cron edit <id>` with no flags landed in the same place.
 * A caller that asked for a change and got ok is owed a refusal, not silence.
 */
export function cronEmptyPatchMessage(input: { method: string; schema: unknown; rawPatch: unknown }): string {
  const shape = describeCronParamsShape(input.schema);
  const raw = asRecord(input.rawPatch);
  const rawKeys = raw ? Object.keys(raw) : [];
  if (!rawKeys.length) {
    return `invalid ${input.method} params: patch is empty and would change nothing; expected ${shape} with at least one job field in patch`;
  }
  return (
    `invalid ${input.method} params: patch would change nothing -- ` +
    `${rawKeys.map(quote).join(", ")} ${rawKeys.length === 1 ? "is not a job field" : "are not job fields"} at the patch root ` +
    `(agent-turn fields such as model, thinking, message, channel and to belong under patch.payload); expected ${shape}`
  );
}
