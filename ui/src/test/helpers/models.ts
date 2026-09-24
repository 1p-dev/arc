// The one way a UI test names a model.
//
// A UI test never writes a real model id. It names a FIXTURE model: the fake
// providers and models in runtime/test/fixtures/models/, the same files the
// runtime's own tests read through runtime/test/helpers/models.ts. This module
// reads those files and shapes each row as the entry `models.list` sends the
// UI (a ModelChoice), so both packages share one fixture. A fixture row never
// changes when a real model is added, superseded or retired, so a catalogue
// update cannot break a UI test.
//
// The base fixture's models, by the role each plays (runtime/test/helpers/models.ts
// carries the full list):
// - `api-flagship`: a per-token provider's recommended chat model.
// - `api-mini`: the same provider's cheap, text-only tier, released earlier.
// - `api-thinker`: always thinks, counts tokens in a second family; its provider's newest release.
// - `plan-default`: a plan-billed provider's recommended model.
// - `media-image`, `media-judge`: specialists that never chat.
//
// Only the fields UI tests read are projected. Add one here when a test needs
// it, copied from the row as the runtime's `toModelEntry` sends it.
//
// Voice models are not chat rows: `fixtureVoiceModels` shapes a fixture
// provider's speech, transcription and realtime blocks as `voice.models`
// sends them.

import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { VoiceModelRow, VoiceProviderModels } from "@/gateway/voiceGatewayApi";
import type { ModelChoice } from "@/monitors/hooks";

/** Where the fixture's files live, resolved from this file, not the cwd. */
export const FIXTURE_CATALOGUE_DIR = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../../../runtime/test/fixtures/models",
);

/** The index of the quote that closes the string opening at `start`. */
function stringEnd(text: string, start: number): number {
  for (let i = start + 1; i < text.length; i++) {
    if (text[i] === "\\") i++;
    else if (text[i] === '"') return i;
  }
  throw new Error("unterminated string");
}

/** Drop `//` and block comments. Strings are copied whole, so a `//` in one is data. */
function stripComments(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"') {
      const end = stringEnd(text, i);
      out += text.slice(i, end + 1);
      i = end;
    } else if (ch === "/" && text[i + 1] === "/") {
      const newline = text.indexOf("\n", i);
      i = newline < 0 ? text.length : newline - 1;
    } else if (ch === "/" && text[i + 1] === "*") {
      const close = text.indexOf("*/", i + 2);
      if (close < 0) throw new Error("unterminated comment");
      i = close + 1;
    } else {
      out += ch;
    }
  }
  return out;
}

/** Drop a comma whose next non-space character closes its array or object. */
function dropTrailingCommas(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"') {
      const end = stringEnd(text, i);
      out += text.slice(i, end + 1);
      i = end;
      continue;
    }
    if (ch === ",") {
      let j = i + 1;
      while (j < text.length && /\s/.test(text[j])) j++;
      if (text[j] === "]" || text[j] === "}") continue;
    }
    out += ch;
  }
  return out;
}

/** Parse JSONC, the catalogue's source format: JSON with comments and trailing commas. */
export function parseJsonc(text: string): unknown {
  return JSON.parse(dropTrailingCommas(stripComments(text)));
}

type FixtureRow = Omit<ModelChoice, "provider"> & Record<string, unknown>;
type FixtureFile = {
  provider: string;
  models: FixtureRow[];
  account?: Record<string, unknown>;
  links?: Record<string, unknown>;
};

function readFixtureFile(provider: string): FixtureFile {
  const file = parseJsonc(readFileSync(join(FIXTURE_CATALOGUE_DIR, `${provider}.jsonc`), "utf8")) as FixtureFile;
  if (file.provider !== provider || !Array.isArray(file.models)) {
    throw new Error(`fixture ${provider}.jsonc is not a provider file for ${provider}`);
  }
  return file;
}

/**
 * The providers in load order: those `index.jsonc` names first, then every
 * other `<provider>.jsonc` in the directory, sorted by name. The same order
 * the runtime's fixture loader uses, so a lane's own fixture file is read here
 * with no index edit.
 */
export function fixtureProviders(): string[] {
  const index = parseJsonc(readFileSync(join(FIXTURE_CATALOGUE_DIR, "index.jsonc"), "utf8")) as {
    providers: string[];
  };
  const listed = new Set(index.providers);
  const extra = readdirSync(FIXTURE_CATALOGUE_DIR)
    .filter((name) => name.endsWith(".jsonc") && name !== "index.jsonc")
    .map((name) => name.slice(0, -".jsonc".length))
    .filter((provider) => !listed.has(provider))
    .sort();
  return [...index.providers, ...extra];
}

function toModelChoice(provider: string, row: FixtureRow): ModelChoice {
  return {
    id: row.id,
    name: row.name,
    provider,
    contextWindow: row.contextWindow,
    reasoning: row.reasoning,
    input: row.input,
    releasedAt: row.releasedAt,
    capabilities: row.capabilities,
    tagline: row.tagline,
    description: row.description,
    recommended: row.recommended,
    tokenUsage: row.tokenUsage,
    tokenizerFamily: row.tokenizerFamily,
  };
}

let cache: ModelChoice[] | undefined;

/**
 * Every current fixture row as a `models.list` entry, in the fixture's own
 * order (providers in load order, rows as each file lists them). Pass a
 * provider to keep only its rows. Each call returns fresh objects, so a test
 * may change one without reaching another test.
 */
export function fixtureModels(provider?: string): ModelChoice[] {
  cache ??= fixtureProviders().flatMap((id) =>
    readFixtureFile(id).models.map((row) => toModelChoice(id, row)),
  );
  return cache
    .filter((m) => provider === undefined || m.provider === provider)
    .map((m) => ({ ...m }));
}

/**
 * A fixture model by name: its id when that is unique across the fixture, or
 * `provider/id`. Throws, naming what the fixture does have, when it is missing
 * or ambiguous.
 */
export function fixtureModel(name: string): ModelChoice {
  const rows = fixtureModels();
  const slash = name.indexOf("/");
  const matches =
    slash > 0
      ? rows.filter((m) => m.provider === name.slice(0, slash) && m.id === name.slice(slash + 1))
      : rows.filter((m) => m.id === name);
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) {
    throw new Error(
      `the fixture has ${matches.length} models with the id ${name} (${matches.map((m) => m.provider).join(", ")}); name it as provider/id`,
    );
  }
  throw new Error(
    `the fixture has no model named ${name}; it has ${rows.map((m) => `${m.provider}/${m.id}`).join(", ")}`,
  );
}

/**
 * A fixture provider's account block (terms and billing notes, and whether an
 * account can be on a plan), as its file declares it and as the gateway sends
 * it on `providers.available` and `onboard.status`; undefined when it has none.
 */
export function fixtureProviderAccount(provider: string): Record<string, unknown> | undefined {
  const account = readFixtureFile(provider).account;
  return account ? { ...account } : undefined;
}

/**
 * A fixture provider's page links (its `links` block without the models
 * endpoint), as the gateway sends them on `providers.available` (`links`) and
 * `onboard.status` (`catalogueLinks`); undefined when it has none.
 */
export function fixtureProviderLinks(provider: string): Record<string, unknown> | undefined {
  const links = readFixtureFile(provider).links;
  if (!links) return undefined;
  const { modelsEndpoint: _endpoint, ...pages } = links;
  return pages;
}

/** `provider/id` for a fixture model, the form a model ref takes on the wire. */
export function fixtureRef(name: string): string {
  const m = fixtureModel(name);
  return `${m.provider}/${m.id}`;
}

type FixtureKindRow = {
  id: string;
  name: string;
  tagline?: string;
  voices?: string[];
  instructions?: boolean;
  realtime?: boolean;
  defaultFor?: string[];
};
type FixtureKindFile = Partial<Record<"speech" | "transcription" | "realtime", { models: FixtureKindRow[] }>>;

const VOICE_PURPOSES = ["speech", "narration", "transcription", "realtime-transcription", "realtime-voice"] as const;

function toVoiceModelRow(row: FixtureKindRow): VoiceModelRow {
  return {
    id: row.id,
    name: row.name,
    ...(row.tagline ? { tagline: row.tagline } : {}),
    ...(row.voices ? { voices: [...row.voices] } : {}),
    ...(row.instructions ? { instructions: true as const } : {}),
    ...(row.realtime === undefined ? {} : { realtime: row.realtime }),
  };
}

/**
 * A fixture provider's voice models (by default the kind-block fixture,
 * `easy-fixture-l6`) as `voice.models` sends them for one voice provider: its
 * speech, transcription and realtime rows and its default for each voice
 * purpose. The voice providers are real names (`elevenlabs`, `openai`), so a
 * test puts this under one: `{ revision: 1, providers: { openai: fixtureVoiceModels() } }`.
 */
export function fixtureVoiceModels(provider = "easy-fixture-l6"): VoiceProviderModels {
  const file = readFixtureFile(provider) as unknown as FixtureKindFile;
  const rows = (kind: keyof FixtureKindFile) => file[kind]?.models ?? [];
  const all = [...rows("speech"), ...rows("transcription"), ...rows("realtime")];
  return {
    speech: rows("speech").map(toVoiceModelRow),
    transcription: rows("transcription").map(toVoiceModelRow),
    realtime: rows("realtime").map(toVoiceModelRow),
    defaults: Object.fromEntries(
      VOICE_PURPOSES.flatMap((purpose) => {
        const row = all.find((candidate) => candidate.defaultFor?.includes(purpose));
        return row ? [[purpose, row.id]] : [];
      }),
    ),
  };
}
