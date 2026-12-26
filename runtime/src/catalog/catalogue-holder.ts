// THE one holder of the model catalogue in hand.
//
// Every model fact the runtime reads comes from the snapshot held here:
// curated-models.ts projects it, and nothing keeps its own copy. The holder
// starts on the catalogue bundled with this build and is swapped whole when a
// newer verified catalogue is accepted. A swap is one assignment, so a reader
// sees either the old catalogue or the new one, never a mixture.
//
// The bundled catalogue is compiled in: bundled-catalogue.generated.ts holds
// the published bytes of models/*.jsonc (lock.mjs --write generates it), so a
// build carries it however it was made, with no file to find at run time.
//
// The holder, the bundled snapshot included, lives on globalThis rather than
// in a module variable, so every copy of this module in a process (the plugin
// SDK is reachable under two package names; a bundle can carry its own copy)
// reads and swaps the same catalogue. The first copy to read it builds the
// bundled snapshot; every later copy, and every swap, is shared.

import path from "node:path";
import { fileURLToPath } from "node:url";
import { VERSION } from "../version.js";
import { BUNDLED_CATALOGUE_INDEX_BYTES, BUNDLED_CATALOGUE_PROVIDER_BYTES } from "./bundled-catalogue.generated.js";
import {
  buildPublishedCatalogue,
  checkCatalogueRules,
  compileRemovedPattern,
  type CuratedKindModel,
  type CuratedModel,
  type CatalogueRow,
  type FormatResult,
  type IndexSource,
  type JudgementApi,
  type KindBlock,
  type ModelKind,
  type ProviderAccount,
  type ProviderBilling,
  type ProviderFile,
  type ProviderLinks,
  type ProviderSignIn,
  type PublishedIndex,
  readCatalogueSourceDir,
  readProviderFile,
  readPublishedIndex,
  resolveCatalogueInheritance,
  type RemovedEntry,
  sha256Hex,
  type SpeedSource,
} from "./catalogue-format.js";
import { RUNTIME_CATALOGUE_CAPABILITIES } from "./runtime-capabilities.js";

/** One provider's part of the catalogue in hand. */
export interface LoadedProvider {
  id: string;
  /** The provider comes with Player One, with no account to connect (the file's `included`). */
  included?: true;
  /** The provider's own pages and its models endpoint, when the file declares any. */
  links?: ProviderLinks;
  /** The provider-level account notes and switches, when the file declares any. */
  account?: ProviderAccount;
  /** How the provider bills (per token, by plan, or both), when the file declares it. */
  billing?: ProviderBilling;
  /** Where its rows' speeds come from, when the file declares it. */
  speedSource?: SpeedSource;
  /** What its sign-in route claims about the client, when the file declares it. */
  signIn?: ProviderSignIn;
  /** The wire its decision rows speak, when it has any (the judge's adapter for it, judge/wires.ts). */
  judgementApi?: JudgementApi;
  /** Where its decisions endpoint is against the connection's base, when not where the wire puts it. */
  judgementPath?: string;
  /** SHA-256 of `bytes`. */
  sha256: string;
  /** The provider file's exact published bytes (see catalogue-format.ts canonicalJson), kept so the cache can be written. */
  bytes: string;
  /** Current rows, in file order, each carrying its provider. */
  models: CuratedModel[];
  /** Paused rows: not current, kept whole so they can return unchanged. */
  disabled: CuratedModel[];
  /** Dropped id -> the current row that replaces it. */
  superseded: Readonly<Record<string, string>>;
  removed: readonly RemovedEntry[];
  /** `removed`, compiled against `<provider>/<id>` refs (and bare ids where the entry says so). */
  removedPatterns: readonly RegExp[];
  /**
   * The provider's models that are not chat models, by kind (speech,
   * transcription, realtime, embedding), for the kinds its file declares.
   * Nothing that reads `models` sees them.
   */
  kinds?: LoadedKindBlocks;
}

/** One kind block of a provider, as held: its rows stamped with the provider. */
export interface LoadedKindBlock<K extends ModelKind = ModelKind> {
  models: Array<CuratedKindModel<K>>;
  disabled: Array<CuratedKindModel<K>>;
  superseded: Readonly<Record<string, string>>;
  removed: readonly RemovedEntry[];
  removedPatterns: readonly RegExp[];
}
export type LoadedKindBlocks = { [K in ModelKind]?: LoadedKindBlock<K> };

function loadKindBlock<K extends ModelKind>(provider: string, block: KindBlock<K>): LoadedKindBlock<K> {
  return {
    models: block.models.map((row) => ({ ...row, provider })),
    disabled: block.disabled.map((row) => ({ ...row, provider })),
    superseded: block.superseded,
    removed: block.removed,
    removedPatterns: block.removed.map((removed) => compileRemovedPattern(provider, removed)),
  };
}

/** The kind blocks a provider file declares, loaded. */
function loadKindBlocks(file: ProviderFile): LoadedKindBlocks {
  return {
    ...(file.speech ? { speech: loadKindBlock(file.provider, file.speech) } : {}),
    ...(file.transcription ? { transcription: loadKindBlock(file.provider, file.transcription) } : {}),
    ...(file.realtime ? { realtime: loadKindBlock(file.provider, file.realtime) } : {}),
    ...(file.embedding ? { embedding: loadKindBlock(file.provider, file.embedding) } : {}),
    ...(file.search ? { search: loadKindBlock(file.provider, file.search) } : {}),
  };
}

/** The whole catalogue in hand, immutable once built. */
export interface CatalogueSnapshot {
  schemaVersion: number;
  revision: number;
  news: string | null;
  /** Where it came from: this build's bundled files, or a verified download in the cache. */
  origin: "bundled" | "cache";
  /** The published index this catalogue answers to (for bundled: the one CI would publish). */
  index: PublishedIndex;
  indexBytes: string;
  /** In index order, which is the catalogue's provider order. */
  providers: readonly LoadedProvider[];
  /**
   * What a lenient read set aside because this runtime does not understand it
   * (unknown fields and list members, rows dropped for an unknown value), each
   * naming where. Empty or absent when nothing was.
   */
  ignored?: readonly string[];
}

/** The running version the per-row `minRuntimeVersion` is compared against. */
export const CATALOGUE_RUNTIME_VERSION = VERSION;

function withProvider(provider: string, rows: readonly CatalogueRow[]): CuratedModel[] {
  return rows.map((row) => ({ ...row, provider }));
}

/**
 * Builds a snapshot from an index and the parsed provider files it names.
 * Every file is validated strictly (after dropping rows this runtime is too
 * old for); any failure fails the whole catalogue, so a snapshot is always
 * complete.
 */
export function buildCatalogueSnapshot(params: {
  index: PublishedIndex;
  indexBytes: string;
  /** Each provider file's exact bytes, keyed by provider id; each must hash to its index entry. */
  files: ReadonlyMap<string, string>;
  origin: CatalogueSnapshot["origin"];
  runtimeVersion?: string;
  /** Read a hosted or cached catalogue: set aside what this runtime does not know instead of refusing it. */
  lenient?: boolean;
  /** The catalogue capabilities to read `defaultFrom` blocks with; this build's own when left out. */
  capabilities?: ReadonlySet<string>;
}): FormatResult<CatalogueSnapshot> {
  const errors: string[] = [];
  const ignored: string[] = [];
  const providers: LoadedProvider[] = [];
  const files: ProviderFile[] = [];
  for (const entry of params.index.providers) {
    const bytes = params.files.get(entry.id);
    if (bytes === undefined) {
      errors.push(`${entry.id}: the index names it, but there is no file`);
      continue;
    }
    if (sha256Hex(bytes) !== entry.sha256) {
      errors.push(`${entry.id}: the file does not match the index's sha256`);
      continue;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(bytes);
    } catch (err) {
      errors.push(`${entry.id}: not valid JSON: ${err instanceof Error ? err.message : String(err)}`);
      continue;
    }
    const read = readProviderFile(raw, {
      provider: entry.id,
      runtimeVersion: params.runtimeVersion ?? CATALOGUE_RUNTIME_VERSION,
      lenient: params.lenient,
      capabilities: params.capabilities ?? RUNTIME_CATALOGUE_CAPABILITIES,
    });
    if (!read.ok) {
      errors.push(...read.errors);
      continue;
    }
    ignored.push(...read.ignored);
    const file = read.value;
    files.push(file);
    providers.push({
      id: entry.id,
      ...(file.included ? { included: true as const } : {}),
      ...(file.links ? { links: file.links } : {}),
      ...(file.account ? { account: file.account } : {}),
      ...(file.billing ? { billing: file.billing } : {}),
      ...(file.speedSource ? { speedSource: file.speedSource } : {}),
      ...(file.signIn ? { signIn: file.signIn } : {}),
      ...(file.judgementApi ? { judgementApi: file.judgementApi } : {}),
      ...(file.judgementPath ? { judgementPath: file.judgementPath } : {}),
      sha256: entry.sha256,
      bytes,
      models: withProvider(entry.id, file.models),
      disabled: withProvider(entry.id, file.disabled),
      superseded: file.superseded,
      removed: file.removed,
      removedPatterns: file.removed.map((removed) => compileRemovedPattern(entry.id, removed)),
      kinds: loadKindBlocks(file),
    });
  }
  if (errors.length === 0) {
    const inherited = resolveCatalogueInheritance(files);
    if (!inherited.ok) {
      errors.push(...inherited.errors);
    } else {
      for (let i = 0; i < inherited.value.length; i += 1) {
        const resolvedFile = inherited.value[i];
        const targetProvider = providers[i];
        if (resolvedFile && targetProvider) {
          targetProvider.models = withProvider(targetProvider.id, resolvedFile.models);
          targetProvider.disabled = withProvider(targetProvider.id, resolvedFile.disabled);
        }
      }
      // No set-aside here, unlike a block that fails its own provider's rules: a cross-provider clash after this
      // build's blocks apply refuses the snapshot. The publish gate checks every block applied together
      // (checkCatalogueRules), and any clash a partial set could make needs a block claiming the same name, which
      // that all-applied pass already refuses.
      errors.push(...checkCatalogueRules(inherited.value));
    }
  }
  if (errors.length > 0) {
    return { ok: false, errors };
  }
  return {
    ok: true,
    value: {
      schemaVersion: params.index.schemaVersion,
      revision: params.index.revision,
      news: params.index.news,
      origin: params.origin,
      index: params.index,
      indexBytes: params.indexBytes,
      providers,
      ...(ignored.length > 0 ? { ignored } : {}),
    },
  };
}

// ── The bundled catalogue ───────────────────────────────────────────────────

const MODULE_PATH = path.normalize(fileURLToPath(import.meta.url));
const RUNNING_FROM_SOURCE = MODULE_PATH.includes(`${path.sep}src${path.sep}catalog${path.sep}`);

/**
 * The JSONC source directory, src/catalog/models, for tests and scripts in a
 * source checkout. A built runtime never reads it: its catalogue is compiled
 * in (bundledCatalogue).
 */
export function catalogueSourceDir(): string {
  if (!RUNNING_FROM_SOURCE) {
    throw new Error(
      "model catalogue: the JSONC source directory exists only in a source checkout; a built runtime reads the compiled-in catalogue",
    );
  }
  return path.join(path.dirname(MODULE_PATH), "models");
}

/** Reads and parses a catalogue source directory: `index.jsonc` and the provider files it names. */
export function readCatalogueSources(dir: string): { index: IndexSource; files: Map<string, unknown> } {
  const sources = readCatalogueSourceDir(dir);
  if (!sources.ok) {
    throw new Error(`model catalogue ${dir}: ${sources.errors.join("; ")}`);
  }
  return sources.value;
}

/** Loads a catalogue source directory into a snapshot. Throws when it is not valid. */
export function loadCatalogueSources(
  dir: string,
  options: { origin?: CatalogueSnapshot["origin"]; runtimeVersion?: string } = {},
): CatalogueSnapshot {
  const { index, files } = readCatalogueSources(dir);
  const published = buildPublishedCatalogue(index, files);
  const snapshot = buildCatalogueSnapshot({
    index: published.index,
    indexBytes: published.indexBytes,
    files: new Map(published.providers.map((provider) => [provider.id, provider.bytes])),
    origin: options.origin ?? "bundled",
    runtimeVersion: options.runtimeVersion,
  });
  if (!snapshot.ok) {
    throw new Error(`model catalogue ${dir} is not valid:\n${snapshot.errors.join("\n")}`);
  }
  return snapshot.value;
}

/** Builds the compiled-in catalogue. It is this build's own, so one that does not validate is a build defect: it throws. */
function loadBundledCatalogue(): CatalogueSnapshot {
  let raw: unknown;
  try {
    raw = JSON.parse(BUNDLED_CATALOGUE_INDEX_BYTES);
  } catch (err) {
    throw new Error(`model catalogue: the bundled index is not valid JSON: ${String(err)}`, { cause: err });
  }
  const index = readPublishedIndex(raw);
  if (!index.ok) {
    throw new Error(`model catalogue: the bundled index is not valid: ${index.errors.join("; ")}`);
  }
  const snapshot = buildCatalogueSnapshot({
    index: index.value,
    indexBytes: BUNDLED_CATALOGUE_INDEX_BYTES,
    files: new Map(Object.entries(BUNDLED_CATALOGUE_PROVIDER_BYTES)),
    origin: "bundled",
  });
  if (!snapshot.ok) {
    throw new Error(`model catalogue: the bundled catalogue is not valid:\n${snapshot.errors.join("\n")}`);
  }
  return snapshot.value;
}

// ── The holder ──────────────────────────────────────────────────────────────

const HOLDER_KEY = Symbol.for("player-one.model-catalogue.holder");

/** The process-wide holder: the catalogue in hand, and the bundled one it starts on. */
type Holder = { snapshot: CatalogueSnapshot | undefined; bundled?: CatalogueSnapshot };

function holder(): Holder {
  const scope = globalThis as typeof globalThis & { [HOLDER_KEY]?: Holder };
  scope[HOLDER_KEY] ??= { snapshot: undefined };
  return scope[HOLDER_KEY];
}

/**
 * This build's own catalogue, built once per process from the compiled-in
 * bytes. Every copy of this module shares it, so the revision floor and the
 * "byte-identical to this build's index" trust are the same for all of them.
 */
export function bundledCatalogue(): CatalogueSnapshot {
  const h = holder();
  h.bundled ??= loadBundledCatalogue();
  return h.bundled;
}

/**
 * This install's own change to the catalogue in hand, applied on read over
 * whichever catalogue is held, so a refresh that swaps the catalogue keeps it.
 * It must be pure and return a whole snapshot (or `base` itself for no change).
 * There is one: the Player One AI plan row (agents/providers/player-one-plan-models.ts),
 * which stands in for Player One Provider's rows while a plan holds a model.
 */
export type CatalogueOverlay = (base: CatalogueSnapshot) => CatalogueSnapshot;

type OverlayState = {
  overlay: CatalogueOverlay | undefined;
  /** The last overlaid read, so every reader of one catalogue and one overlay gets the same object. */
  applied?: { base: CatalogueSnapshot; overlay: CatalogueOverlay; result: CatalogueSnapshot };
  /** An overlaid snapshot -> the catalogue it was made from, so handing one back to `replaceCatalogue` never stacks. */
  bases: WeakMap<CatalogueSnapshot, CatalogueSnapshot>;
};

const OVERLAY_KEY = Symbol.for("player-one.model-catalogue.overlay");

function overlayState(): OverlayState {
  const scope = globalThis as typeof globalThis & { [OVERLAY_KEY]?: OverlayState };
  scope[OVERLAY_KEY] ??= { overlay: undefined, bases: new WeakMap() };
  return scope[OVERLAY_KEY];
}

/**
 * Sets (or with undefined clears) the install's overlay. A new function is a new overlay: every cache keyed on the
 * snapshot in hand (the row index, the need rankings) rebuilds on its next read.
 */
export function setCatalogueOverlay(overlay: CatalogueOverlay | undefined): void {
  const state = overlayState();
  state.overlay = overlay;
  state.applied = undefined;
}

/** The catalogue in hand as it was loaded, without the install's overlay: what an overlay is built from. */
export function heldCatalogue(): CatalogueSnapshot {
  const h = holder();
  h.snapshot ??= bundledCatalogue();
  return h.snapshot;
}

/** The catalogue in hand. The first read loads the bundled catalogue. */
export function currentCatalogue(): CatalogueSnapshot {
  const h = holder();
  h.snapshot ??= bundledCatalogue();
  const state = overlayState();
  const overlay = state.overlay;
  if (!overlay) {
    return h.snapshot;
  }
  const applied = state.applied;
  if (applied?.base === h.snapshot && applied.overlay === overlay) {
    return applied.result;
  }
  let result: CatalogueSnapshot;
  try {
    result = overlay(h.snapshot);
  } catch {
    // An overlay that fails leaves the catalogue as it is: a model read never breaks on it.
    result = h.snapshot;
  }
  if (result !== h.snapshot) {
    state.bases.set(result, h.snapshot);
  }
  state.applied = { base: h.snapshot, overlay, result };
  return result;
}

/**
 * Swaps the catalogue in hand. The caller has verified `next` (signature,
 * hashes, schema); this only makes it the one every reader sees.
 */
export function replaceCatalogue(next: CatalogueSnapshot): void {
  holder().snapshot = overlayState().bases.get(next) ?? next;
}
