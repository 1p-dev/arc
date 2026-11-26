/**
 * Canon fact: how a harness on its own sign-in (`models.own`, Antigravity CLI) names a model to Arc and back. Its
 * models are its own session's, by the values of its model option; each reads as the catalogue ref its definition
 * matches it to, else as `<harness id>/<value>`, a ref under the harness's own name that no catalogue row has, so a
 * model the definition does not know (one its maker rolls out later) still has a ref the picker and `sessions.patch`
 * take, and shows by the harness's own name. Pure; reads only the definition.
 */

import type { HarnessDefinition, HarnessOwnModel } from "./types.js";

type OwnFacts = Pick<HarnessDefinition, "id" | "models">;

/** The known model whose option value is `value`. */
export function harnessOwnModelOf(definition: OwnFacts, value: string): HarnessOwnModel | undefined {
  return definition.models.own?.known.find((model) => model.value === value);
}

/** The ref a value of the harness's model option reads as: its catalogue row's, else one under the harness's id. */
export function harnessOwnModelRef(definition: OwnFacts, value: string): string {
  return harnessOwnModelOf(definition, value)?.ref ?? `${definition.id}/${value}`;
}

/**
 * The value of the harness's model option a ref stands for: a known model's, by its catalogue ref, or the part after
 * `<harness id>/`. Undefined for any other ref, which names no model of the harness.
 */
export function harnessOwnModelValue(definition: OwnFacts, ref: string): string | undefined {
  const own = definition.models.own;
  if (!own) {
    return undefined;
  }
  const trimmed = ref.trim();
  const known = own.known.find((model) => model.ref === trimmed);
  if (known) {
    return known.value;
  }
  const prefix = `${definition.id}/`;
  return trimmed.startsWith(prefix) && trimmed.length > prefix.length ? trimmed.slice(prefix.length) : undefined;
}
