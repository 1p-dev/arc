// THE one holder of the model catalogue in hand.
//
// Every model fact the runtime reads comes from the snapshot held here:
// curated-models.ts projects it, and nothing keeps its own copy. The holder
// starts on the catalogue bundled with this build (models/*.jsonc, shipped to
// dist/catalog/models by scripts/copy-models-catalogue.ts) and is swapped whole
// when a newer verified catalogue is accepted. A swap is one assignment, so a
// reader sees either the old catalogue or the new one, never a mixture.
//
// The holder lives on globalThis rather than in a module variable, so that a
// second copy of this module (the plugin SDK is reachable under two package
// names) still reads and swaps the same catalogue.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveEasyPackageRootSync } from "../infra/easy-root.js";
import { VERSION } from "../version.js";
import {
  buildPublishedCatalogue,
  checkCatalogueRules,
  compileRemovedPattern,
  type CuratedModel,
  type CatalogueRow,
  type FormatResult,
  type IndexSource,
  parseJsonc,
  type ProviderAccount,
  type ProviderFile,
  type PublishedIndex,
  readIndexSource,
  readProviderFile,
  type RemovedEntry,
  sha256Hex,
} from "./catalogue-format.js";

/** One provider's part of the catalogue in hand. */
export interface LoadedProvider {
  id: string;
  /** The provider-level account notes and switches, when the file declares any. */
  account?: ProviderAccount;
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
}): FormatResult<CatalogueSnapshot> {
  const errors: string[] = [];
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
    });
    if (!read.ok) {
      errors.push(...read.errors);
      continue;
    }
    const file = read.value;
    files.push(file);
    providers.push({
      id: entry.id,
      ...(file.account ? { account: file.account } : {}),
      sha256: entry.sha256,
      bytes,
      models: withProvider(entry.id, file.models),
      disabled: withProvider(entry.id, file.disabled),
      superseded: file.superseded,
      removed: file.removed,
      removedPatterns: file.removed.map((removed) => compileRemovedPattern(entry.id, removed)),
    });
  }
  if (errors.length === 0) {
    errors.push(...checkCatalogueRules(files));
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
    },
  };
}

// ── The bundled catalogue ───────────────────────────────────────────────────

const MODULE_PATH = path.normalize(fileURLToPath(import.meta.url));
const RUNNING_FROM_SOURCE = MODULE_PATH.includes(`${path.sep}src${path.sep}catalog${path.sep}`);

/** Where a built runtime keeps what this directory ships (scripts/copy-models-catalogue.ts writes it there). */
export function catalogueDistRoot(packageRoot: string): string {
  return path.join(packageRoot, "dist", "catalog");
}

/** Where a built runtime keeps its catalogue files. */
export function catalogueDistDir(packageRoot: string): string {
  return path.join(catalogueDistRoot(packageRoot), "models");
}

/** A file this build ships beside the catalogue code: in src/catalog from source, dist/catalog when built. */
function bundledCataloguePath(name: string): string {
  if (RUNNING_FROM_SOURCE) {
    return path.join(path.dirname(MODULE_PATH), name);
  }
  const root = resolveEasyPackageRootSync({ moduleUrl: import.meta.url, argv1: process.argv[1], cwd: process.cwd() });
  if (!root) {
    throw new Error(
      "model catalogue: the runtime package root cannot be found, so the bundled catalogue cannot be read",
    );
  }
  return path.join(catalogueDistRoot(root), name);
}

/** Where this build's catalogue files are: beside this module from source, `dist/catalog/models` when built. */
export function bundledCatalogueDir(): string {
  return bundledCataloguePath("models");
}

/**
 * The Ed25519 public key a downloaded catalogue index must be signed with.
 * scripts/models-catalogue/sign.mjs refuses to publish with a key that does
 * not match it.
 */
export function bundledCataloguePublicKeyPath(): string {
  return bundledCataloguePath("public-key.pem");
}

/** Reads and parses a catalogue source directory: `index.jsonc` and the provider files it names. */
export function readCatalogueSources(dir: string): { index: IndexSource; files: Map<string, unknown> } {
  const index = readIndexSource(parseJsonc(fs.readFileSync(path.join(dir, "index.jsonc"), "utf8")));
  if (!index.ok) {
    throw new Error(`model catalogue ${dir}: ${index.errors.join("; ")}`);
  }
  const files = new Map<string, unknown>();
  for (const provider of index.value.providers) {
    files.set(provider, parseJsonc(fs.readFileSync(path.join(dir, `${provider}.jsonc`), "utf8")));
  }
  return { index: index.value, files };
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

let bundled: CatalogueSnapshot | undefined;

/** This build's own catalogue. A bundled catalogue that does not validate is a build defect, so it throws. */
export function bundledCatalogue(): CatalogueSnapshot {
  bundled ??= loadCatalogueSources(bundledCatalogueDir(), { origin: "bundled" });
  return bundled;
}

// ── The holder ──────────────────────────────────────────────────────────────

const HOLDER_KEY = Symbol.for("easy.model-catalogue.holder");

type Holder = { snapshot: CatalogueSnapshot | undefined };

function holder(): Holder {
  const scope = globalThis as typeof globalThis & { [HOLDER_KEY]?: Holder };
  scope[HOLDER_KEY] ??= { snapshot: undefined };
  return scope[HOLDER_KEY];
}

/** The catalogue in hand. The first read loads the bundled catalogue. */
export function currentCatalogue(): CatalogueSnapshot {
  const h = holder();
  h.snapshot ??= bundledCatalogue();
  return h.snapshot;
}

/**
 * Swaps the catalogue in hand. The caller has verified `next` (signature,
 * hashes, schema); this only makes it the one every reader sees.
 */
export function replaceCatalogue(next: CatalogueSnapshot): void {
  holder().snapshot = next;
}
