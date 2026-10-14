// The one way a test names a model.
//
// A test never writes a model id. It asks this module, in one of two ways, and
// never both in one test:
//
//   FIXTURE -- fake providers and models (test/fixtures/models/, the catalogue's
//     own schema) for BEHAVIOURAL tests: routing, selection, thinking, dispatch
//     plumbing. They never change when a real model is added or retired, so a
//     prune of the real catalogue cannot break them. `fixtureModel(name)` names
//     one; `useFixtureCatalogue()` makes the fixture the catalogue in hand for a
//     test file, so every catalogue function (isCuratedModel, effortSpecForModel,
//     curatedSuccessor, ...) answers from it.
//
//   REAL -- the catalogue this build ships, for tests that pin what the SHIPPED
//     catalogue promises. `realCatalogue` finds a row by what it IS (the
//     provider's default, a row with a capability, an effort feature, a
//     superseded id), never by id, and the test derives its expectations from
//     the row it got back. A real query refuses to run while the fixture is
//     installed, because the rows it returns would not be in the catalogue in
//     hand.
//
// Values computed at import (CURATED_*_MODELS, DISABLED_MODEL_IDS, and the
// module-level captures listed in the round's lane record) stay on the real
// catalogue even while the fixture is installed.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach } from "vitest";
import {
  buildPublishedCatalogue,
  type CapabilityGrade,
  type CuratedKindModel,
  type CuratedModel,
  type EffortLevel,
  type KindPurpose,
  type ModelKind,
  type ModelRole,
  parseJsonc,
  readIndexSource,
} from "../../src/catalog/catalogue-format.js";
import {
  buildCatalogueSnapshot,
  bundledCatalogue,
  type CatalogueSnapshot,
  currentCatalogue,
  replaceCatalogue,
} from "../../src/catalog/catalogue-holder.js";
import { toModelEntry } from "../../src/catalog/curated-models.js";

/** A model a test may name: its provider, its id, `provider/id`, and the whole row. */
export interface ModelHandle {
  provider: string;
  id: string;
  ref: string;
  row: CuratedModel;
}

/** A speech, transcription, realtime or embedding row a test may name: its provider, its id, `provider/id`, and the row. */
export interface KindHandle<K extends ModelKind = ModelKind> {
  provider: string;
  id: string;
  ref: string;
  row: CuratedKindModel<K>;
}

/** An id the catalogue retired in favour of a current row. */
export interface SupersededHandle {
  provider: string;
  id: string;
  ref: string;
  successor: ModelHandle;
}

function handle(row: CuratedModel): ModelHandle {
  return { provider: row.provider, id: row.id, ref: `${row.provider}/${row.id}`, row };
}

// ── The fixture ─────────────────────────────────────────────────────────────

/** Where the fixture's files live. */
export const FIXTURE_CATALOGUE_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "fixtures",
  "models",
);

/**
 * Loads a fixture directory: the providers `index.jsonc` names first (the base
 * fixture), then every other `<provider>.jsonc` in the directory, sorted by
 * name. A test lane adds its own `player-one-fixture-<lane>.jsonc` and edits nothing
 * shared. Every file passes the same strict schema as the real catalogue.
 */
export function loadFixtureCatalogue(dir: string = FIXTURE_CATALOGUE_DIR): CatalogueSnapshot {
  const indexRead = readIndexSource(parseJsonc(fs.readFileSync(path.join(dir, "index.jsonc"), "utf8")));
  if (!indexRead.ok) {
    throw new Error(`fixture ${dir}/index.jsonc: ${indexRead.errors.join("; ")}`);
  }
  const listed = new Set(indexRead.value.providers);
  const extra = fs
    .readdirSync(dir)
    .filter((name) => name.endsWith(".jsonc") && name !== "index.jsonc")
    .map((name) => name.slice(0, -".jsonc".length))
    .filter((provider) => !listed.has(provider))
    .toSorted();
  const index = { ...indexRead.value, providers: [...indexRead.value.providers, ...extra] };
  const files = new Map<string, unknown>(
    index.providers.map((provider) => [
      provider,
      parseJsonc(fs.readFileSync(path.join(dir, `${provider}.jsonc`), "utf8")),
    ]),
  );
  const published = buildPublishedCatalogue(index, files);
  const snapshot = buildCatalogueSnapshot({
    index: published.index,
    indexBytes: published.indexBytes,
    files: new Map(published.providers.map((provider) => [provider.id, provider.bytes])),
    origin: "bundled",
  });
  if (!snapshot.ok) {
    throw new Error(`fixture ${dir} is not valid:\n${snapshot.errors.join("\n")}`);
  }
  return snapshot.value;
}

let fixture: CatalogueSnapshot | undefined;

/** The fixture catalogue (test/fixtures/models/), loaded once. */
export function fixtureCatalogue(): CatalogueSnapshot {
  fixture ??= loadFixtureCatalogue();
  return fixture;
}

/**
 * A fixture model by name: its id when that is unique across the fixture, or
 * `provider/id`. Usable with or without the fixture installed. The base
 * fixture's models, by the role each plays:
 * - `api-flagship`: a per-token provider's recommended chat model; reasoning, tools, image input, the full effort ladder, a fast tier.
 * - `api-mini`: the same provider's cheap, text-only tier (the lower price, agentic limited).
 * - `api-thinker`: always thinks (adaptive, no off), takes system-role messages, refuses a forced tool choice, and counts tokens in a second family.
 * - `plan-default`: a plan-billed provider's default (cost zero, binary effort, a model-id fast mode, an account-plan switch).
 * - `media-image`: an image-generation specialist (display-only, never chats).
 * - `media-judge`: a judgment specialist (display-only, never chats).
 */
export function fixtureModel(name: string): ModelHandle {
  const rows = fixtureCatalogue().providers.flatMap((provider) => provider.models);
  const slash = name.indexOf("/");
  const matches =
    slash > 0
      ? rows.filter((row) => row.provider === name.slice(0, slash) && row.id === name.slice(slash + 1))
      : rows.filter((row) => row.id === name);
  if (matches.length === 1) {
    return handle(matches[0]);
  }
  if (matches.length > 1) {
    throw new Error(
      `the fixture has ${matches.length} models with the id ${name} (${matches.map((row) => row.provider).join(", ")}); name it as provider/id`,
    );
  }
  const names = rows.map((row) => `${row.provider}/${row.id}`).join(", ");
  throw new Error(`the fixture has no model named ${name}; it has ${names}`);
}

/** The fixture's superseded id (the flagship replaced it). */
export function fixtureSuperseded(): SupersededHandle {
  const flagship = fixtureModel("api-flagship");
  const provider = fixtureCatalogue().providers.find((entry) => entry.id === flagship.provider);
  const id = Object.entries(provider?.superseded ?? {}).find(([, successor]) => successor === flagship.id)?.[0];
  if (!provider || !id) {
    throw new Error("the fixture has no superseded id");
  }
  return { provider: provider.id, id, ref: `${provider.id}/${id}`, successor: flagship };
}

/** The fixture's withdrawn id (a `removed` entry: pins on it are dropped). */
export function fixtureRemoved(): Omit<ModelHandle, "row"> {
  for (const provider of fixtureCatalogue().providers) {
    for (const entry of provider.removed) {
      return { provider: provider.id, id: entry.idPattern, ref: `${provider.id}/${entry.idPattern}` };
    }
  }
  throw new Error("the fixture has no removed id");
}

/** The fixture's disabled (paused) row. */
export function fixtureDisabled(): ModelHandle {
  for (const provider of fixtureCatalogue().providers) {
    for (const row of provider.disabled) {
      return handle(row);
    }
  }
  throw new Error("the fixture has no disabled row");
}

/** Makes the fixture the catalogue in hand; returns the function that puts the previous one back. */
export function installFixtureCatalogue(): () => void {
  const previous = currentCatalogue();
  replaceCatalogue(fixtureCatalogue());
  return () => replaceCatalogue(previous);
}

/** Installs the fixture for every test in the calling file (or describe block), restoring after each. */
export function useFixtureCatalogue(): void {
  let restore: (() => void) | undefined;
  beforeEach(() => {
    restore = installFixtureCatalogue();
  });
  afterEach(() => {
    restore?.();
    restore = undefined;
  });
}

// ── The real catalogue ──────────────────────────────────────────────────────

/**
 * An effort feature a row can have, read from its projected spec:
 * a level it offers (`"off"` means reasoning can be switched off, `"xhigh"`, `"max"`, `"adaptive"`, ...),
 * `"always-on"` (reasons, and offers no off), `"binary"` (an on/off pair), `"fixed"` (one level only),
 * `"verbosity"` (the verbosity toggle) or `"fast"` (a declared fast mode).
 */
export type EffortFeature = EffortLevel | "always-on" | "binary" | "fixed" | "verbosity" | "fast";

function realRows(): CuratedModel[] {
  if (currentCatalogue() === fixture) {
    throw new Error(
      "realCatalogue was queried while the fixture catalogue is installed: the rows it returns would not be in the catalogue in hand. Use one half per test.",
    );
  }
  return bundledCatalogue().providers.flatMap((provider) => provider.models);
}

function realKindRows<K extends ModelKind>(kind: K, provider: string): Array<CuratedKindModel<K>> {
  realRows();
  return bundledCatalogue().providers.find((entry) => entry.id === provider)?.kinds?.[kind]?.models ?? [];
}

function kindHandle<K extends ModelKind>(row: CuratedKindModel<K>): KindHandle<K> {
  return { provider: row.provider, id: row.id, ref: `${row.provider}/${row.id}`, row };
}

/** Chat-capable, dispatchable rows: the ones an effort menu or a chat can reach. */
function chatRows(): CuratedModel[] {
  return realRows().filter((row) => row.api !== undefined && row.capabilities?.chat !== "unsupported");
}

function first(rows: CuratedModel[], description: string): ModelHandle {
  const [row] = rows;
  if (row === undefined) {
    throw new Error(
      `no row in the real catalogue is ${description}; the test's assumption no longer holds -- pick another role, or move the test to the fixture`,
    );
  }
  return handle(row);
}

function hasEffort(row: CuratedModel, feature: EffortFeature): boolean {
  const spec = toModelEntry(row).effort;
  if (!spec) {
    return false;
  }
  switch (feature) {
    case "always-on":
      return row.reasoning && !spec.levels.includes("off");
    case "binary":
      return spec.binary === true;
    case "fixed":
      return spec.levels.length === 1;
    case "verbosity":
      return spec.toggles?.verbosity === true;
    case "fast":
      return row.fast !== undefined;
    default:
      return spec.levels.includes(feature);
  }
}

/** A literal id an id pattern matches, when its first alternative is plain enough to read one off. */
function concreteId(idPattern: string): string | undefined {
  const [first] = idPattern.split("|");
  if (first === undefined || /[()*+?{}^$]/.test(first)) {
    return undefined;
  }
  const id = first.replace(/\[(.)[^\]]*\]/g, "$1").replace(/\\\./g, ".");
  return /^[A-Za-z0-9._:-]+$/.test(id) ? id : undefined;
}

/** Queries over the catalogue this build ships. Every answer is the first matching row in catalogue order. */
export const realCatalogue = {
  /** The catalogue's provider ids, in its order. */
  providers(): string[] {
    realRows();
    return bundledCatalogue().providers.map((provider) => provider.id);
  },

  /**
   * The providers that serve chat rows, in catalogue order. The index's first
   * may carry only a kind block (Player One Provider, which only transcribes), so a
   * test about chat rows takes the first of these, never `providers()[0]`.
   */
  chatProviders(): string[] {
    const serving = new Set(realRows().map((row) => row.provider));
    return realCatalogue.providers().filter((provider) => serving.has(provider));
  },

  /** Every current row. */
  all(): ModelHandle[] {
    return realRows().map(handle);
  },

  /** A provider's recommended row (its default). */
  recommended(provider: string): ModelHandle {
    return first(
      realRows().filter((row) => row.provider === provider && row.recommended === true),
      `the recommended row of ${provider}`,
    );
  },

  /** A row graded `grade` (default "native") for `role`. */
  withCapability(role: ModelRole, grade: CapabilityGrade = "native"): ModelHandle {
    return first(
      realRows().filter((row) => toModelEntry(row).capabilities?.[role] === grade),
      `graded ${grade} for ${role}`,
    );
  },

  /** A chat-capable, dispatchable row with an effort feature. */
  withEffort(feature: EffortFeature): ModelHandle {
    return first(
      chatRows().filter((row) => hasEffort(row, feature)),
      `a chat model with the effort feature "${feature}"`,
    );
  },

  /** The first row matching `predicate`; `description` says what was asked for when none does. */
  where(description: string, predicate: (row: CuratedModel) => boolean): ModelHandle {
    return first(realRows().filter(predicate), description);
  },

  /** A superseded id and the current row that replaced it (optionally on one provider). */
  superseded(provider?: string): SupersededHandle {
    realRows();
    for (const entry of bundledCatalogue().providers) {
      if (provider !== undefined && entry.id !== provider) {
        continue;
      }
      for (const [id, successorId] of Object.entries(entry.superseded)) {
        const successor = entry.models.find((row) => row.id === successorId);
        if (successor) {
          return { provider: entry.id, id, ref: `${entry.id}/${id}`, successor: handle(successor) };
        }
      }
    }
    throw new Error(`no row in the real catalogue is a superseded id${provider ? ` on ${provider}` : ""}`);
  },

  /** The current row that replaces `ref` (`provider/id`), or undefined when `ref` is not superseded. */
  successorOf(ref: string): ModelHandle | undefined {
    realRows();
    const slash = ref.indexOf("/");
    const entry = bundledCatalogue().providers.find((provider) => provider.id === ref.slice(0, slash));
    const successorId = entry?.superseded[ref.slice(slash + 1)];
    const successor = successorId ? entry?.models.find((row) => row.id === successorId) : undefined;
    return successor ? handle(successor) : undefined;
  },

  /**
   * The ONE query that synthesises an id rather than returning a row: removed
   * models have no row, only a pattern. It is a concrete id one of the shipped
   * `removed` entries withdraws, read off the entry's own pattern (its first alternative, with `\\.` unescaped and a
   * character class taken at its first character) and checked against it.
   * `provider` narrows the entry's provider; `anyProvider` narrows to entries
   * that do (true) or do not (false) also match the bare id and other providers.
   */
  removed(
    filter: { provider?: string; anyProvider?: boolean } = {},
  ): Omit<ModelHandle, "row"> & { anyProvider: boolean } {
    realRows();
    for (const entry of bundledCatalogue().providers) {
      if (filter.provider !== undefined && entry.id !== filter.provider) {
        continue;
      }
      for (const [i, removed] of entry.removed.entries()) {
        const anyProvider = removed.anyProvider === true;
        if (filter.anyProvider !== undefined && filter.anyProvider !== anyProvider) {
          continue;
        }
        const id = concreteId(removed.idPattern);
        const ref = `${entry.id}/${id ?? ""}`;
        if (id !== undefined && entry.removedPatterns[i]?.test(ref)) {
          return { provider: entry.id, id, ref, anyProvider };
        }
      }
    }
    throw new Error(`no removed entry in the real catalogue matches ${JSON.stringify(filter)}`);
  },

  /**
   * A provider's default for a purpose of a model kind (speech: `speech`,
   * `narration`; transcription: `transcription`, `realtime-transcription`;
   * realtime: `realtime-voice`; embedding: `embedding`), as the kind row.
   */
  kindDefault<K extends ModelKind>(kind: K, provider: string, purpose: KindPurpose<K>): KindHandle<K> {
    const [row] = realKindRows(kind, provider).filter((candidate) =>
      (candidate.defaultFor as readonly string[] | undefined)?.includes(purpose),
    );
    if (row === undefined) {
      throw new Error(
        `no ${kind} row of ${provider} in the real catalogue is its ${purpose} default; the test's assumption no longer holds`,
      );
    }
    return kindHandle(row);
  },

  /** The current rows of a model kind on a provider, in file order (empty when it has none). */
  kindRows<K extends ModelKind>(kind: K, provider: string): Array<KindHandle<K>> {
    return realKindRows(kind, provider).map(kindHandle);
  },

  /** A disabled (paused) row. */
  disabled(): ModelHandle {
    realRows();
    return first(
      bundledCatalogue().providers.flatMap((provider) => provider.disabled),
      "a disabled row",
    );
  },
};
