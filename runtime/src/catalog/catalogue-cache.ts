// The model catalogue's local cache: the last verified catalogue, kept under the
// state directory. It is what the runtime reads once the gateway has confirmed
// it at startup, and it is never waited on: a missing or bad cache is re-seeded
// from the catalogue bundled with this build, and boot carries on.
//
// Layout, mirroring the published `models/` directory except that each provider
// file is named by its provider rather than by its hash, so an update is an
// overwrite and nothing is ever pruned:
//
//   <state>/catalog/models/index.json       the verified index; it records each provider's sha256
//   <state>/catalog/models/index.json.sig   its Ed25519 signature, exactly as published
//                                            (absent when the cache was seeded from this build)
//   <state>/catalog/models/index.etag       the ETag the index was served with (the refresher's If-None-Match)
//   <state>/catalog/models/<provider>.json  the provider file's exact published bytes
//
// Trust. The index is trusted when its signature verifies against the public
// key this build ships, or when it is byte-identical to this build's own
// bundled index, the compiled-in bytes of bundled-catalogue.generated.ts (the
// seed, which a build cannot sign: the signing key never leaves CI). Each provider file is trusted only when its sha256 matches the
// trusted index. Anything else is refused whole.

import { createPublicKey, type KeyObject, verify } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { resolvePlayerOneStateDir } from "../canon/paths.js";
import { uniqueTempPath } from "../infra/atomic-write.js";
import { BUNDLED_CATALOGUE_PUBLIC_KEY_PEM } from "./bundled-catalogue.generated.js";
import { type FormatResult, readPublishedIndex } from "./catalogue-format.js";
import {
  buildCatalogueSnapshot,
  bundledCatalogue,
  type CatalogueSnapshot,
  currentCatalogue,
  replaceCatalogue,
} from "./catalogue-holder.js";

export const CATALOGUE_INDEX_FILE = "index.json";
export const CATALOGUE_SIGNATURE_FILE = "index.json.sig";
export const CATALOGUE_ETAG_FILE = "index.etag";

/** A provider's file in the cache: named by provider, overwritten in place. */
export function catalogueCacheProviderFile(provider: string): string {
  return `${provider}.json`;
}

/** Where the cache lives: `<state dir>/catalog/models`. */
export function catalogueCacheDir(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(resolvePlayerOneStateDir(env), "catalog", "models");
}

let publicKey: KeyObject | undefined;

/**
 * The Ed25519 public key this build ships, compiled in from
 * src/catalog/public-key.pem (the key sign.mjs refuses to publish without).
 */
export function cataloguePublicKey(): KeyObject {
  publicKey ??= createPublicKey(BUNDLED_CATALOGUE_PUBLIC_KEY_PEM);
  return publicKey;
}

/** True when `signature` (base64, as published) is a valid Ed25519 signature over `indexBytes`. */
export function verifyCatalogueIndexSignature(indexBytes: string, signature: string, key: KeyObject): boolean {
  try {
    return verify(null, Buffer.from(indexBytes, "utf8"), key, Buffer.from(signature.trim(), "base64"));
  } catch {
    return false;
  }
}

function readIfPresent(file: string): string | undefined {
  try {
    return fs.readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return undefined;
    }
    throw err;
  }
}

export interface TrustContext {
  /** This build's catalogue: an unsigned index is trusted only when it is byte-identical to this one's. */
  bundled: CatalogueSnapshot;
  publicKey: KeyObject;
  runtimeVersion?: string;
}

/**
 * Builds a snapshot from an index, its signature and the provider files, and
 * trusts it only as the header says: a verified signature or the bundled
 * index's exact bytes, then every provider file against its hash, then the
 * schema. The schema is read leniently: this catalogue was published, perhaps
 * by a newer runtime, so what this one does not understand is set aside and
 * named in the snapshot's `ignored`, never a reason to refuse it.
 */
export function verifyCatalogue(
  params: {
    indexBytes: string;
    signature: string | undefined;
    files: ReadonlyMap<string, string>;
    origin: CatalogueSnapshot["origin"];
  } & TrustContext,
): FormatResult<CatalogueSnapshot> {
  const signed =
    params.signature !== undefined &&
    verifyCatalogueIndexSignature(params.indexBytes, params.signature, params.publicKey);
  if (!signed && params.indexBytes !== params.bundled.indexBytes) {
    return {
      ok: false,
      errors: [
        params.signature === undefined
          ? "the index is unsigned and is not this build's bundled index"
          : "the index signature does not verify",
      ],
    };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(params.indexBytes);
  } catch (err) {
    return { ok: false, errors: [`the index is not valid JSON: ${err instanceof Error ? err.message : String(err)}`] };
  }
  const index = readPublishedIndex(raw, { lenient: true });
  if (!index.ok) {
    return index;
  }
  const snapshot = buildCatalogueSnapshot({
    index: index.value,
    indexBytes: params.indexBytes,
    files: params.files,
    origin: params.origin,
    runtimeVersion: params.runtimeVersion,
    lenient: true,
  });
  if (!snapshot.ok || index.ignored.length === 0) {
    return snapshot;
  }
  return { ok: true, value: { ...snapshot.value, ignored: [...index.ignored, ...(snapshot.value.ignored ?? [])] } };
}

const REPORTED_KEY = Symbol.for("player-one.model-catalogue.ignored-reported");

/**
 * Logs, once per revision per process, what this runtime set aside from the
 * catalogue in hand because it does not understand it. True when it logged.
 * The confirm and the refresher call it; a check that finds the same revision
 * again says nothing.
 */
export function reportIgnoredCatalogueParts(
  snapshot: CatalogueSnapshot,
  log: { info: (message: string) => void },
): boolean {
  if (!snapshot.ignored || snapshot.ignored.length === 0) {
    return false;
  }
  const scope = globalThis as typeof globalThis & { [REPORTED_KEY]?: Set<number> };
  scope[REPORTED_KEY] ??= new Set<number>();
  if (scope[REPORTED_KEY].has(snapshot.revision)) {
    return false;
  }
  scope[REPORTED_KEY].add(snapshot.revision);
  log.info(
    `[model-catalogue] revision ${snapshot.revision}: this runtime set aside what it does not understand, and uses the rest: ${snapshot.ignored.join("; ")}`,
  );
  return true;
}

export type CacheRead =
  | { ok: true; snapshot: CatalogueSnapshot; signature: string | undefined }
  | { ok: false; missing: boolean; errors: string[] };

/** Reads and verifies the cache in `dir`. Never throws: an unreadable cache is a refused one. */
export function readCatalogueCache(dir: string, trust: TrustContext): CacheRead {
  try {
    const indexBytes = readIfPresent(path.join(dir, CATALOGUE_INDEX_FILE));
    if (indexBytes === undefined) {
      return { ok: false, missing: true, errors: ["there is no cached catalogue"] };
    }
    const signature = readIfPresent(path.join(dir, CATALOGUE_SIGNATURE_FILE));
    // Read every provider the index names; verifyCatalogue refuses a missing
    // or mismatched one. A file the index does not name is never read.
    const files = new Map<string, string>();
    try {
      const listed = (JSON.parse(indexBytes) as { providers?: Array<{ id?: unknown }> }).providers ?? [];
      for (const entry of listed) {
        if (typeof entry?.id === "string" && /^[a-z0-9][a-z0-9-]*$/.test(entry.id)) {
          const bytes = readIfPresent(path.join(dir, catalogueCacheProviderFile(entry.id)));
          if (bytes !== undefined) {
            files.set(entry.id, bytes);
          }
        }
      }
    } catch {
      // verifyCatalogue reports the unparseable index.
    }
    const signed = signature !== undefined && verifyCatalogueIndexSignature(indexBytes, signature, trust.publicKey);
    const verified = verifyCatalogue({
      ...trust,
      indexBytes,
      signature,
      files,
      origin: signed ? "cache" : "bundled",
    });
    return verified.ok
      ? { ok: true, snapshot: verified.value, signature: signed ? signature : undefined }
      : { ok: false, missing: false, errors: verified.errors };
  } catch (err) {
    return { ok: false, missing: false, errors: [err instanceof Error ? err.message : String(err)] };
  }
}

function writeFileAtomicSync(target: string, data: string): void {
  const tmp = uniqueTempPath(target);
  try {
    fs.writeFileSync(tmp, data, "utf8");
    fs.renameSync(tmp, target);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

/**
 * Writes a verified catalogue into the cache. Each provider file lands by an
 * atomic rename; the index and its signature are written LAST, so a crash part
 * way leaves files that disagree with the index, which the next startup
 * refuses and re-seeds. A provider the new index no longer names loses its
 * file; nothing else is ever deleted. `signature` undefined writes an unsigned
 * index (the bundled seed) and removes any old signature and ETag.
 */
export function writeCatalogueCache(
  dir: string,
  catalogue: {
    snapshot: CatalogueSnapshot;
    signature: string | undefined;
    etag?: string;
    /** Only these providers' files are rewritten; the rest are already the bytes the index names. */
    changedProviders?: ReadonlySet<string>;
    /** Providers the previous index named, so a dropped one's file is removed. */
    previousProviders?: readonly string[];
  },
): void {
  fs.mkdirSync(dir, { recursive: true });
  const { snapshot } = catalogue;
  for (const provider of snapshot.providers) {
    if (!catalogue.changedProviders || catalogue.changedProviders.has(provider.id)) {
      writeFileAtomicSync(path.join(dir, catalogueCacheProviderFile(provider.id)), provider.bytes);
    }
  }
  const kept = new Set(snapshot.providers.map((provider) => provider.id));
  for (const provider of catalogue.previousProviders ?? []) {
    if (!kept.has(provider)) {
      fs.rmSync(path.join(dir, catalogueCacheProviderFile(provider)), { force: true });
    }
  }
  const etagFile = path.join(dir, CATALOGUE_ETAG_FILE);
  const signatureFile = path.join(dir, CATALOGUE_SIGNATURE_FILE);
  if (catalogue.signature === undefined) {
    fs.rmSync(etagFile, { force: true });
    fs.rmSync(signatureFile, { force: true });
  } else {
    writeFileAtomicSync(
      signatureFile,
      catalogue.signature.endsWith("\n") ? catalogue.signature : `${catalogue.signature}\n`,
    );
  }
  writeFileAtomicSync(path.join(dir, CATALOGUE_INDEX_FILE), snapshot.indexBytes);
  if (catalogue.etag !== undefined) {
    writeFileAtomicSync(etagFile, catalogue.etag);
  }
}

/** Records the published signature of the cached index (the index itself is unchanged). */
export function writeCatalogueCacheSignature(dir: string, signature: string): void {
  writeFileAtomicSync(
    path.join(dir, CATALOGUE_SIGNATURE_FILE),
    signature.endsWith("\n") ? signature : `${signature}\n`,
  );
}

/** Records the ETag the cached index was served with (the index itself is unchanged). */
export function writeCatalogueCacheEtag(dir: string, etag: string): void {
  writeFileAtomicSync(path.join(dir, CATALOGUE_ETAG_FILE), etag);
}

/** The ETag the cached index was served with, when there is one. */
export function readCatalogueCacheEtag(dir: string): string | undefined {
  try {
    return readIfPresent(path.join(dir, CATALOGUE_ETAG_FILE))?.trim() || undefined;
  } catch {
    return undefined;
  }
}

export type CatalogueConfirmResult =
  | { outcome: "cache"; revision: number }
  | { outcome: "seeded"; revision: number; reason: string }
  | { outcome: "bundled"; revision: number; reason: string };

/**
 * The startup confirm: read the cache once, before anything serves a model.
 *
 * A cache that verifies and is at least as new as this build's catalogue
 * becomes the catalogue in hand. Anything else -- no cache, a bad signature, a
 * file that does not match its hash, a schema this runtime cannot read, or a
 * revision older than the one this build ships -- is replaced by the bundled
 * catalogue, which is also written to the cache so the next start (and the
 * refresher) begin from it. Never throws: at worst the bundled catalogue is
 * kept and the reason is returned for the caller to log.
 */
export function confirmCatalogueCache(options: Partial<TrustContext> & { dir?: string } = {}): CatalogueConfirmResult {
  const bundled = options.bundled ?? bundledCatalogue();
  let reason: string;
  try {
    const dir = options.dir ?? catalogueCacheDir();
    const trust: TrustContext = {
      bundled,
      publicKey: options.publicKey ?? cataloguePublicKey(),
      runtimeVersion: options.runtimeVersion,
    };
    const cached = readCatalogueCache(dir, trust);
    if (cached.ok && cached.snapshot.revision >= bundled.revision) {
      replaceCatalogue(cached.snapshot);
      return { outcome: "cache", revision: cached.snapshot.revision };
    }
    reason = cached.ok
      ? `the cached revision ${cached.snapshot.revision} is older than this build's ${bundled.revision}`
      : cached.errors.join("; ");
    replaceCatalogue(bundled);
    try {
      writeCatalogueCache(dir, {
        snapshot: bundled,
        signature: undefined,
        previousProviders: listCachedProviders(dir),
      });
      return { outcome: "seeded", revision: bundled.revision, reason };
    } catch (err) {
      reason = `${reason}; the cache could not be written: ${err instanceof Error ? err.message : String(err)}`;
    }
  } catch (err) {
    reason = err instanceof Error ? err.message : String(err);
  }
  replaceCatalogue(bundled);
  return { outcome: "bundled", revision: bundled.revision, reason };
}

/** The providers whose files are in the cache directory, so a re-seed can remove one the bundled index lacks. */
function listCachedProviders(dir: string): string[] {
  try {
    return fs
      .readdirSync(dir)
      .filter((name) => name.endsWith(".json") && name !== CATALOGUE_INDEX_FILE)
      .map((name) => name.slice(0, -".json".length));
  } catch {
    return [];
  }
}

const CONFIRMED_KEY = Symbol.for("player-one.model-catalogue.cache-confirmed");

/**
 * The gateway's startup confirm, once per process: a SIGUSR1 reload re-runs
 * the boot sequence in the same process, and by then the catalogue in hand may
 * already be a newer one the refresher accepted. Logs one line either way.
 */
export function confirmCatalogueCacheOnce(log: {
  info: (message: string) => void;
  warn: (message: string) => void;
}): CatalogueConfirmResult | undefined {
  const scope = globalThis as typeof globalThis & { [CONFIRMED_KEY]?: boolean };
  if (scope[CONFIRMED_KEY]) {
    return undefined;
  }
  scope[CONFIRMED_KEY] = true;
  const result = confirmCatalogueCache();
  if (result.outcome === "cache") {
    reportIgnoredCatalogueParts(currentCatalogue(), log);
  }
  if (result.outcome === "cache") {
    log.info(`[model-catalogue] using the cached catalogue, revision ${result.revision}`);
  } else if (result.outcome === "seeded") {
    log.info(
      `[model-catalogue] using this build's catalogue, revision ${result.revision}, and seeded the cache with it (${result.reason})`,
    );
  } else {
    log.warn(`[model-catalogue] using this build's catalogue, revision ${result.revision} (${result.reason})`);
  }
  return result;
}
