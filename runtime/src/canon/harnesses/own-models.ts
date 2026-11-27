/**
 * Canon fact: how a harness on its own sign-in (`models.own`, Antigravity CLI) names a model to Arc and back. Its
 * models are its own session's, by the values of its model option; each reads as `<harness id>/<value>`, a ref under
 * the harness's own name that no provider of Arc's serves. So a model it runs is never routed to its maker on an
 * account of Arc's (an API key that bills), even where the definition matches it to a catalogue row for display
 * (`catalogue`), and a model the definition does not know (one its maker rolls out later) still has a ref the picker
 * and `sessions.patch` take. Pure; reads only the definition.
 */

import type { HarnessDefinition, HarnessOwnModel } from "./types.js";

type OwnFacts = Pick<HarnessDefinition, "id" | "models">;

/** The known model whose option value is `value`. */
export function harnessOwnModelOf(definition: OwnFacts, value: string): HarnessOwnModel | undefined {
  return definition.models.own?.known.find((model) => model.value === value);
}

/** The ref a value of the harness's model option reads as: always one under the harness's id. */
export function harnessOwnModelRef(definition: Pick<HarnessDefinition, "id">, value: string): string {
  return `${definition.id}/${value}`;
}

/** The catalogue row a ref of the harness's is shown as, where its definition matches the model to one. */
export function harnessOwnModelCatalogue(definition: OwnFacts, ref: string): string | undefined {
  const value = harnessOwnModelValue(definition, ref);
  return value === undefined ? undefined : harnessOwnModelOf(definition, value)?.catalogue;
}

/**
 * The value of the harness's model option a ref stands for: the part after `<harness id>/`. Undefined for any other
 * ref, which names no model of the harness.
 */
export function harnessOwnModelValue(definition: OwnFacts, ref: string): string | undefined {
  const own = definition.models.own;
  if (!own) {
    return undefined;
  }
  const trimmed = ref.trim();
  const prefix = `${definition.id}/`;
  return trimmed.startsWith(prefix) && trimmed.length > prefix.length ? trimmed.slice(prefix.length) : undefined;
}

/**
 * The model a new session of the harness runs when nothing names one: the first of its definition's `defaults` that
 * `offered` (the values its session's own model option lists) holds. Read from the live list, never assumed, since each
 * sign-in offers its own models. Undefined when the list offers none of them, or is empty.
 */
export function harnessOwnDefaultModel(definition: OwnFacts, offered: readonly string[]): string | undefined {
  const listed = new Set(offered.map((value) => value.trim()));
  return definition.models.own?.defaults?.find((value) => listed.has(value));
}

/**
 * The line its chats' picker shows for a model the harness's maker may stop serving to Arc (`models.own.outside`), or
 * undefined for any other model.
 */
export function harnessOwnModelNote(definition: OwnFacts, value: string): string | undefined {
  const outside = definition.models.own?.outside;
  return outside && !outside.keep.some((prefix) => value.startsWith(prefix)) ? outside.note : undefined;
}

/**
 * The effort a model of the harness starts on when nothing names one, in the harness's words: the default of the
 * catalogue row the model is shown as (`catalogueDefault`, read by the caller), where the model takes that level; else
 * the harness's own default (`effort.default`), where the model takes it. A model the definition does not know runs at
 * the harness's own default, as its session does. Undefined for a harness that takes no effort, or a model that takes
 * no level.
 */
export function harnessOwnModelDefaultEffort(
  definition: Pick<HarnessDefinition, "models" | "effort">,
  value: string,
  catalogueDefault: (catalogueRef: string) => string | undefined,
): string | undefined {
  const effort = definition.effort;
  if (effort.via !== "acp-option" || !definition.models.own) {
    return undefined;
  }
  const own = definition.models.own.known.find((model) => model.value === value);
  if (!own) {
    return effort.default;
  }
  const fromRow = own.catalogue ? catalogueDefault(own.catalogue) : undefined;
  if (fromRow && own.levels.includes(fromRow)) {
    return fromRow;
  }
  return effort.default && own.levels.includes(effort.default) ? effort.default : undefined;
}
