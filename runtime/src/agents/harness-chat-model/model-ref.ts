/**
 * A coding harness's name for a model, read as the catalogue ref (`provider/model`) the chat's model picker and a
 * reply's footer speak.
 *
 * A harness names models its own way: Claude Code by its aliases (`opus`, `default`), Codex by bare ids, OpenCode and
 * Pi by qualified ids behind its settings provider (`arc/openai/gpt-6`). Arc's model control and a session's status
 * speak Arc's name for them (`harnessModelIdFor`, `harnessEndpointArcModelName`). This reads any of those back: first
 * among the models the session's endpoint serves, by their ids and their names in the harnesses' vocabularies, then on
 * the catalogue rows of the harness's providers, then as a ref it already is. Pure: the catalogue is read in hand.
 */

import { curatedRowsForProvider, isCuratedProvider } from "../../catalog/curated-models.js";
import type { HarnessEndpointModels } from "../../seat-keys/harness-session-registry.js";

export type HarnessModelRef = { provider: string; model: string };

/** A trailing `[...]` (Claude Code's `opus[1m]`, a legacy `model[effort]`) is a variant of the model, not its name. */
const VARIANT_SUFFIX = /\[[^\]]*\]\s*$/u;

function servedRef(name: string, served: HarnessEndpointModels | undefined): HarnessModelRef | undefined {
  const provider = served?.provider;
  if (!provider) {
    return undefined;
  }
  const model = served.served.find(
    (candidate) =>
      candidate.id === name ||
      Object.values(candidate.names).includes(name) ||
      name === `${provider}/${candidate.id}` ||
      name.endsWith(`/${provider}/${candidate.id}`),
  );
  return model ? { provider, model: model.id } : undefined;
}

/** A ref whose leading segments name a catalogue provider (`anthropic/claude-opus-5-5`, `arc/openai/gpt-6`). */
function qualifiedRef(name: string): HarnessModelRef | undefined {
  const segments = name.split("/");
  for (let at = 0; at < segments.length - 1; at += 1) {
    const provider = segments[at];
    const model = segments.slice(at + 1).join("/");
    if (provider && model && isCuratedProvider(provider)) {
      return { provider, model };
    }
  }
  return undefined;
}

function catalogueRef(name: string, providers: readonly string[]): HarnessModelRef | undefined {
  for (const provider of providers) {
    const row = curatedRowsForProvider(provider).find(
      (candidate) =>
        candidate.id === name ||
        (candidate.otherIds ?? []).includes(name) ||
        Object.values(candidate.harnessNames ?? {}).includes(name),
    );
    if (row) {
      return { provider, model: row.id };
    }
  }
  return undefined;
}

/**
 * The catalogue ref a harness's model name stands for, or undefined for an empty name. A name nothing knows is kept
 * as the harness gave it, on the first of `providers` (or split at its first slash), so a reply still names it.
 */
export function harnessModelRefOf(params: {
  name: string | undefined;
  /** The models the session's endpoint serves it, when it goes through Arc's endpoint. */
  served?: HarnessEndpointModels;
  /** The providers to look a bare name up on, in order: the harness's pool's, else its own. */
  providers: readonly string[];
}): HarnessModelRef | undefined {
  const name = params.name?.trim().replace(VARIANT_SUFFIX, "").trim();
  if (!name) {
    return undefined;
  }
  const served = servedRef(name, params.served);
  if (served) {
    return served;
  }
  const qualified = qualifiedRef(name);
  if (qualified) {
    return qualified;
  }
  const bare = name.slice(name.lastIndexOf("/") + 1);
  const catalogued = catalogueRef(bare, params.providers);
  if (catalogued) {
    return catalogued;
  }
  const slash = name.indexOf("/");
  if (slash > 0 && slash < name.length - 1) {
    return { provider: name.slice(0, slash), model: name.slice(slash + 1) };
  }
  const provider = params.providers[0];
  return provider ? { provider, model: name } : undefined;
}

export function formatHarnessModelRef(ref: HarnessModelRef): string {
  return `${ref.provider}/${ref.model}`;
}
