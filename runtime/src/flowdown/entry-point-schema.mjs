// ---------------------------------------------------------------------------
// The one rule for what an Entry Point input must satisfy (#584).
//
// Three places decide whether an input is acceptable, and before this file they
// were three separate hand-written checks:
//
//   - the RPC gate, `validateInputAgainstSchema` in
//     plugin/src/runtime/flowRunsTool.ts, which #582 made the gate on every
//     `flow.runs.start`;
//   - the artifact, `validateEntryPointInput` in ./helpers.mjs, which a
//     compiled flow calls on `rt.input`;
//   - the operator's Run prompt in the UI (#583), which must not build an
//     input the other two will refuse.
//
// They had already drifted: the artifact applied `default` and the RPC did
// not, so a schema with a default was validated differently depending on which
// saw the input first. And all three enforced only `required`, `type` and
// `additionalProperties`, so `enum`, `minimum` and `minLength` were declared by
// the compiler, carried on every build record, and enforced by nobody. An
// `action` enum that selects a flow's branch would accept a typo and run the
// flow on a value it was declared never to receive.
//
// This module is plain `.mjs` on purpose. The artifact runtime is executed by
// node directly and cannot import TypeScript, so JS is the only form all three
// consumers can share. The plugin imports it through the accompanying `.d.mts`,
// the same way `plugin/shared/filesystem-migrations.mjs` was consumed before
// chunk 11 moved it to `runtime/src/migrations/filesystem-migrations.ts`.
//
// ── WHAT AN EDIT HERE DOES AND DOES NOT REACH ──────────────────────────────
// The RPC picks this up immediately: it imports the live module, and it gates
// every start. **The artifact does not.** `vendorRuntimeIntoFlow` copies this
// whole directory into each flow at build time, so a compiled flow carries a
// FROZEN COPY and keeps enforcing whatever rule was current when it was built;
// it adopts a change here only on rebuild. The build record's runtime content
// hash (`flowBuildRegistry`, v6) is what identifies which copy a build holds.
//
// That is version skew rather than drift, and no test can remove it. What makes
// it safe is the ordering: the RPC gate stands in front of every start, so the
// new rule applies to an old artifact from the moment it ships. Do not read a
// change here as having changed every flow on an instance.
//
// ── THE SUBSET, AND WHY IT IS THIS ONE ─────────────────────────────────────
// Measured across mai's accepted builds on 2026-08-22: 38 schemas, 132
// properties. Enforced here because they are declared in practice --
// `type` 128, `default` 31, `minimum` 18, `minLength` 15, `enum` 15,
// `items.type` 12, `minItems` 5, `maximum` 2, `uniqueItems` 2 -- plus
// `maxLength`, which nothing declares and which is in anyway because it is the
// other half of `minLength` and shipping one half of a pair is the asymmetry
// that later reads as a bug.
//
// Deliberately NOT enforced:
//   - `pattern` and `exclusiveMinimum`: declared zero times. Adding a keyword
//     nobody uses is untested surface.
//   - `format` (3 uses, all `"date"`): JSON Schema treats it as an annotation
//     by default, and a half-right date or email check refuses valid input.
//     Refusing an operator's correct value is worse here than accepting a
//     doubtful one.
//   - nested object schemas (1 use): recursion is the point where a small
//     validator becomes a JSON Schema implementation. One property does not
//     buy that, and a partial recursion is worse than none because it looks
//     complete.
// ---------------------------------------------------------------------------

/** @typedef {{ ok: true, value: Record<string, unknown> } | { ok: false, errors: string[] }} EntryPointCheck */

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function entryPointActualType(value) {
  if (value === null) {
    return "null";
  }
  if (Array.isArray(value)) {
    return "array";
  }
  return typeof value;
}

export function entryPointMatchesType(value, type) {
  switch (type) {
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && !Number.isNaN(value);
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "boolean":
      return typeof value === "boolean";
    case "array":
      return Array.isArray(value);
    case "object":
      return isPlainObject(value);
    case "null":
      return value === null;
    // An unknown declared type is not an error: the schema may be newer than
    // this rule, and refusing what we cannot judge would block a valid flow.
    default:
      return true;
  }
}

/**
 * Check one value against one property schema. Returns the errors it found,
 * empty when the value is acceptable.
 */
function checkProperty(name, value, propSchema) {
  const errors = [];
  const expectedType = typeof propSchema.type === "string" ? propSchema.type : null;
  if (expectedType && !entryPointMatchesType(value, expectedType)) {
    // Wrong type first, and alone: every check below assumes the type held, so
    // reporting "must be one of…" about a number that should be a string tells
    // the reader about the wrong problem.
    errors.push(`field "${name}" expected type ${expectedType}, got ${entryPointActualType(value)}`);
    return errors;
  }

  if (Array.isArray(propSchema.enum) && propSchema.enum.length > 0) {
    if (!propSchema.enum.some((allowed) => allowed === value)) {
      errors.push(
        `field "${name}" must be one of ${propSchema.enum.map((v) => JSON.stringify(v)).join(", ")}, got ${JSON.stringify(value)}`,
      );
    }
  }

  if (typeof value === "number") {
    if (typeof propSchema.minimum === "number" && value < propSchema.minimum) {
      errors.push(`field "${name}" must be at least ${propSchema.minimum}, got ${value}`);
    }
    if (typeof propSchema.maximum === "number" && value > propSchema.maximum) {
      errors.push(`field "${name}" must be at most ${propSchema.maximum}, got ${value}`);
    }
  }

  if (typeof value === "string") {
    if (typeof propSchema.minLength === "number" && value.length < propSchema.minLength) {
      errors.push(
        propSchema.minLength === 1
          ? `field "${name}" must not be empty`
          : `field "${name}" must be at least ${propSchema.minLength} characters, got ${value.length}`,
      );
    }
    if (typeof propSchema.maxLength === "number" && value.length > propSchema.maxLength) {
      errors.push(`field "${name}" must be at most ${propSchema.maxLength} characters, got ${value.length}`);
    }
  }

  if (Array.isArray(value)) {
    if (typeof propSchema.minItems === "number" && value.length < propSchema.minItems) {
      errors.push(`field "${name}" must have at least ${propSchema.minItems} item(s), got ${value.length}`);
    }
    if (propSchema.uniqueItems === true) {
      const seen = new Set(value.map((item) => JSON.stringify(item)));
      if (seen.size !== value.length) {
        errors.push(`field "${name}" must not contain duplicates`);
      }
    }
    const itemType =
      isPlainObject(propSchema.items) && typeof propSchema.items.type === "string" ? propSchema.items.type : null;
    if (itemType) {
      for (let i = 0; i < value.length; i += 1) {
        if (!entryPointMatchesType(value[i], itemType)) {
          errors.push(`field "${name}"[${i}] expected type ${itemType}, got ${entryPointActualType(value[i])}`);
        }
      }
    }
  }

  return errors;
}

/**
 * The rule. Returns the normalised input (defaults applied) or the errors, and
 * never throws for a validation failure -- a caller that wants an exception
 * wraps it, and a caller that wants to show the operator a list does not have
 * to catch one.
 *
 * @param {unknown} input
 * @param {unknown} schema
 * @returns {EntryPointCheck}
 */
export function checkEntryPointInput(input, schema) {
  if (!isPlainObject(input)) {
    return {
      ok: false,
      errors: [`Entry point input must be an object, got ${entryPointActualType(input)}`],
    };
  }
  if (!isPlainObject(schema)) {
    return { ok: false, errors: ["Entry point schema is missing or invalid"] };
  }

  const properties = isPlainObject(schema.properties) ? schema.properties : {};
  const required = Array.isArray(schema.required) ? schema.required.filter((name) => typeof name === "string") : [];
  const additionalProps = schema.additionalProperties !== false;
  const errors = [];

  for (const name of required) {
    if (!(name in input)) {
      errors.push(`missing required field "${name}"`);
    }
  }

  // Defaults are applied HERE, once, for every consumer. Before this the
  // artifact applied them and the RPC did not, so the same input was two
  // different inputs depending on which validator saw it (#584).
  const value = { ...input };
  for (const [name, propSchema] of Object.entries(properties)) {
    if (name in value) {
      continue;
    }
    if (isPlainObject(propSchema) && "default" in propSchema) {
      value[name] = propSchema.default;
    }
  }

  for (const [name, fieldValue] of Object.entries(value)) {
    const propSchema = properties[name];
    if (!propSchema) {
      if (!additionalProps) {
        errors.push(`unknown field "${name}" (additionalProperties: false)`);
      }
      continue;
    }
    if (!isPlainObject(propSchema)) {
      continue;
    }
    errors.push(...checkProperty(name, fieldValue, propSchema));
  }

  return errors.length > 0 ? { ok: false, errors } : { ok: true, value };
}
