/**
 * A coding harness's name for a model, read as the catalogue ref (`provider/model`) the chat's model picker and a
 * reply's footer speak.
 *
 * How a harness names models is a fact of its definition (`canon/harnesses/<id>.ts`): Arc's model control names them
 * in one vocabulary (`models.control`, as `harnessModelIdFor` sends them), and behind Arc's endpoint the harness may
 * know them by another (`endpoint.models`: the catalogue's `harnessNames` under a key, a qualified id after its
 * settings provider, or the served id). A session's status already speaks Arc's names for a routed session
 * (`harnessEndpointArcModelName`); its harness may still report its own names. This reads either back by what the
 * definition says, and names no harness: first among the models the session's endpoint serves, then on the catalogue
 * rows of the harness's providers, then as the ref it already is. Pure: the catalogue is read in hand.
 */

import { splitTrailingThinkingLevel } from "../../canon/chain-entry.js";
import type { HarnessDefinition } from "../../canon/harnesses/index.js";
import { curatedRowsForProvider, isCuratedProvider } from "../../catalog/curated-models.js";
import type { HarnessEndpointModels } from "../../seat-keys/harness-session-registry.js";
import { splitTrailingAuthProfile } from "../model-ref-profile.js";

export type HarnessModelRef = { provider: string; model: string };

/**
 * A model as a harness agent's settings and its chat's changes write it: `provider/model`, short, of the characters
 * model ids use. The one shape every harness model choice is checked against (`agent-harness/creation.ts`,
 * `chat-models.ts`).
 */
export const HARNESS_MODEL_REF = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}\/[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$/u;

export function isHarnessModelRef(value: string): boolean {
  return HARNESS_MODEL_REF.test(value);
}

/** The model name shown in status lines, notices, and refusals, without any trailing account or effort suffix. */
export function displayHarnessModelRef(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) {
    return undefined;
  }
  const parsed = splitTrailingThinkingLevel(trimmed);
  const withoutBracket =
    parsed.invalidThinking === undefined && parsed.invalidHarness === undefined ? parsed.ref : trimmed;
  let bare = splitTrailingAuthProfile(withoutBracket).model.trim();
  if (bare.includes("@")) {
    const firstSlash = bare.indexOf("/");
    let cursor = firstSlash >= 0 ? firstSlash + 1 : 0;
    while (cursor < bare.length) {
      const at = bare.indexOf("@", cursor);
      if (at < 0) {
        break;
      }
      if (at > 0 && bare[at - 1] === "/") {
        const nextSlash = bare.indexOf("/", at + 1);
        if (nextSlash > at + 1 && !bare.slice(at + 1, nextSlash).includes(":")) {
          cursor = nextSlash + 1;
          continue;
        }
      }
      if (at > 0 && /^\d{8}(?:@|$)/u.test(bare.slice(at + 1))) {
        cursor = at + 9;
        continue;
      }
      bare = bare.slice(0, at).trim();
      break;
    }
  }
  return bare && !bare.startsWith("@") && !bare.endsWith("/") ? bare : undefined;
}

/**
 * A name a harness reports for a model: a model id's characters, its variant brackets (`opus[1m]`), at most 128 long.
 * Anything else (a newline, markup, a long string) is no model name and is never read, stamped on a reply or put in an
 * Arc-authored line: the reply names no model rather than the harness's own words.
 */
const REPORTED_MODEL_NAME = /^[A-Za-z0-9._:@[\]/-]{1,128}$/u;

export function isReportedModelName(name: string): boolean {
  return REPORTED_MODEL_NAME.test(name);
}

type NamingFacts = Pick<HarnessDefinition, "models" | "endpoint">;

/** The catalogue vocabularies its names are in: Arc's model control's, and the one it uses behind the endpoint. */
function vocabularies(definition: NamingFacts): string[] {
  const keys: string[] = [];
  if (definition.models.control.kind === "catalogue-name") {
    keys.push(definition.models.control.key);
  }
  const naming = definition.endpoint?.models;
  if (naming?.kind === "catalogue-names" && !keys.includes(naming.key)) {
    keys.push(naming.key);
  }
  return keys;
}

/** The name as the catalogue spells it: a qualified name's settings-provider prefix off, an old effort suffix off. */
function plainName(definition: NamingFacts, name: string): string {
  let plain = name;
  const naming = definition.endpoint?.models;
  const settingsProvider = definition.endpoint?.settingsProvider;
  const prefixed = naming?.kind === "qualified" && naming.prefixed;
  const [head, ...rest] = plain.split("/");
  if (prefixed && settingsProvider && head === settingsProvider && rest.length > 0) {
    plain = rest.join("/");
  }
  if (definition.models.control.kind === "bare-without-effort") {
    plain = plain.replace(/\[[^\]]+\]\s*$/u, "");
  }
  return plain.trim();
}

function namedIn(names: Partial<Record<string, string>> | undefined, keys: readonly string[], name: string): boolean {
  return Object.entries(names ?? {}).some(([key, value]) => keys.includes(key) && value === name);
}

/** A ref whose first segment is a catalogue provider (`anthropic/claude-x`). */
function catalogueRef(name: string): HarnessModelRef | undefined {
  const slash = name.indexOf("/");
  const provider = slash > 0 ? name.slice(0, slash) : "";
  return provider && slash < name.length - 1 && isCuratedProvider(provider)
    ? { provider, model: name.slice(slash + 1) }
    : undefined;
}

/**
 * The catalogue ref a harness's model name stands for, or undefined for an empty name. A name nothing knows is kept
 * as the harness gave it, on the first of `providers` (or split at its first slash), so a reply still names it.
 */
export function harnessModelRefOf(params: {
  definition: NamingFacts;
  name: string | undefined;
  /** The models the session's endpoint serves it, when it goes through Arc's endpoint. */
  served?: HarnessEndpointModels;
  /** The providers to look a bare name up on, in order: the harness's pool's, else its own. */
  providers: readonly string[];
}): HarnessModelRef | undefined {
  const raw = params.name?.trim();
  if (!raw || !isReportedModelName(raw)) {
    return undefined;
  }
  const name = plainName(params.definition, raw);
  const keys = vocabularies(params.definition);
  const sessionProvider = params.served?.provider;
  // A profile that spans providers gives each served model its own.
  const providerOf = (candidate: { provider?: string }) => candidate.provider ?? sessionProvider;
  // The harness's name for its own main slot (Claude Code's `default`) is the session's model, whatever that is, and
  // never a model of that name: a session record written before Arc read it so may still hold it (A-1125-17). With no
  // model handed over, nothing says which model it is.
  if (name === params.definition.endpoint?.slots?.mainAlias) {
    const main = params.served?.main;
    const mainRow = main ? params.served?.served.find((candidate) => candidate.id === main) : undefined;
    const mainProvider = mainRow ? providerOf(mainRow) : sessionProvider;
    return main && mainProvider ? { provider: mainProvider, model: main } : undefined;
  }
  const served = params.served?.served.find((candidate) => {
    const provider = providerOf(candidate);
    return (
      provider !== undefined &&
      (candidate.id === name || `${provider}/${candidate.id}` === name || namedIn(candidate.names, keys, name))
    );
  });
  const servedProvider = served ? providerOf(served) : undefined;
  if (served && servedProvider) {
    return { provider: servedProvider, model: served.id };
  }
  // On another family's surface (Claude Code on a GPT model, `served.surface`), every name of the harness's own that no
  // served model carries is an alias its settings point at the session's model (`claudeCodeModelEnvironment`), and the
  // endpoint serves any other id it sends as that model too: so it names the session's model, never the harness's own
  // family's model of that alias, which it is not served (live check, 23 Nov 2026: a reply on GPT-6.2 Sol footed as
  // Claude Opus 5.5).
  const main = params.served?.surface ? params.served.main : undefined;
  if (main) {
    const mainRow = params.served?.served.find((candidate) => candidate.id === main);
    const mainProvider = (mainRow && providerOf(mainRow)) ?? sessionProvider;
    if (mainProvider) {
      return { provider: mainProvider, model: main };
    }
  }
  const ref = catalogueRef(name);
  if (ref) {
    return ref;
  }
  for (const candidate of params.providers) {
    const row = curatedRowsForProvider(candidate).find(
      (entry) => entry.id === name || (entry.otherIds ?? []).includes(name) || namedIn(entry.harnessNames, keys, name),
    );
    if (row) {
      return { provider: candidate, model: row.id };
    }
  }
  const slash = name.indexOf("/");
  if (slash > 0 && slash < name.length - 1) {
    return { provider: name.slice(0, slash), model: name.slice(slash + 1) };
  }
  const first = params.providers[0];
  return first ? { provider: first, model: name } : undefined;
}

export function formatHarnessModelRef(ref: HarnessModelRef): string {
  return `${ref.provider}/${ref.model}`;
}
