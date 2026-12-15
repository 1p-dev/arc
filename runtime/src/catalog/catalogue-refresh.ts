// The model catalogue's background refresh: the published index is checked at
// boot and then every 30 minutes, and a newer verified catalogue replaces the
// one in hand without a restart.
//
// One check (checkForCatalogueUpdate):
//   1. GET the index with If-None-Match (the ETag stored beside the cached
//      index), sent only while the cached index is the one in hand and its
//      signature verifies. A 304 ends the check.
//   2. GET its signature and verify it against the public key this build
//      ships; read the index with the strict schema; its revision must be
//      higher than the one in hand (the bundled revision included).
//   3. Fetch only the providers whose sha256 differs from the one in hand.
//      Every download is checked against its hash, and every file against the
//      schema. ALL OR NOTHING: if any provider fails, nothing is written, no
//      ETag is kept, and the next check tries again (downloads are held in
//      memory until every one has verified).
//   4. Write each changed provider over `<provider>.json`, then the index and
//      its signature last (catalogue-cache.ts), swap the holder, and emit ONE
//      catalogue-changed event naming the providers whose file changed or went.
//
// No event fires on a 304, on a check where no provider hash changed, on a
// failed or refused check, or at startup (the startup confirm is a load, not a
// change). A failure is logged once, and again only when its reason changes.

import type { KeyObject } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { PLAYER_ONE_PACKAGE_NAME } from "../canon/package-name.js";
import { isVitestRun } from "../canon/test-gateway-mode.js";
import { registerMaintenanceJob } from "../gateway/maintenance-scheduler.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { VERSION } from "../version.js";
import {
  CATALOGUE_INDEX_FILE,
  CATALOGUE_SIGNATURE_FILE,
  catalogueCacheDir,
  cataloguePublicKey,
  readCatalogueCacheEtag,
  reportIgnoredCatalogueParts,
  verifyCatalogue,
  writeCatalogueCacheEtag,
  writeCatalogueCacheSignature,
  verifyCatalogueIndexSignature,
  writeCatalogueCache,
} from "./catalogue-cache.js";
import { readPublishedIndex } from "./catalogue-format.js";
import { bundledCatalogue, type CatalogueSnapshot, currentCatalogue, replaceCatalogue } from "./catalogue-holder.js";

/** Where the published index lives. HTTPS only; the signature is what makes it trusted. */
export const MODEL_CATALOGUE_INDEX_URL = "https://models.1p.dev/models/index.json";

/** Overrides the index URL (tests point it at a local server). */
export const MODEL_CATALOGUE_URL_ENV = "PLAYER_ONE_MODEL_CATALOGUE_URL";

/** `off`, `0`, `false` or `no` turns the refresh off; `on`/`1` turns it on inside a test run. */
export const MODEL_CATALOGUE_REFRESH_ENV = "PLAYER_ONE_MODEL_CATALOGUE_REFRESH";

export const MODEL_CATALOGUE_REFRESH_INTERVAL_MS = 30 * 60 * 1000;

const FETCH_TIMEOUT_MS = 20_000;

/** What a catalogue change names: the new revision and the providers whose file changed, arrived or went. */
export interface ModelCatalogueChange {
  revision: number;
  previousRevision: number;
  providers: string[];
}

type ChangeListener = (change: ModelCatalogueChange) => void;

const listeners = resolveGlobalSingleton<Set<ChangeListener>>(
  Symbol.for("player-one.model-catalogue.change-listeners"),
  () => new Set(),
);

/** Subscribe to catalogue changes. Returns the unsubscribe. */
export function onModelCatalogueChanged(listener: ChangeListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function emitModelCatalogueChanged(change: ModelCatalogueChange, log: RefreshLog): void {
  for (const listener of listeners) {
    try {
      listener(change);
    } catch (err) {
      log.warn(
        `[model-catalogue] a catalogue-changed listener failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}

export interface RefreshLog {
  info: (message: string) => void;
  warn: (message: string) => void;
}

export interface RefreshDeps {
  fetch: typeof fetch;
  indexUrl: string;
  /** The cache directory (catalogue-cache.ts layout). */
  dir: string;
  publicKey: KeyObject;
  /** This build's catalogue: the revision floor, and the one index trusted unsigned. */
  bundled: CatalogueSnapshot;
  runtimeVersion?: string;
  timeoutMs?: number;
}

export type RefreshOutcome =
  | { outcome: "not-modified" }
  | { outcome: "unchanged"; revision: number }
  /** The published catalogue is older than the one in hand (a build ahead of the last publish). */
  | { outcome: "not-newer"; published: number; inHand: number }
  | { outcome: "refused"; reason: string }
  | { outcome: "failed"; reason: string }
  | { outcome: "updated"; change: ModelCatalogueChange; changedProviders: boolean };

/**
 * Sent on every catalogue request. models.1p.dev sits behind Cloudflare, which
 * challenges generic client user agents (Node's default fetch, curl, Python's
 * urllib) from datacenter addresses with a 403, so every cloud-hosted instance
 * failed each refresh and kept the revision it was built with (observed on a host since at
 * least 2026-10-15). A descriptive agent passes.
 */
export const CATALOGUE_USER_AGENT = `${PLAYER_ONE_PACKAGE_NAME}/${VERSION} (+https://1p.dev)`;

async function get(
  deps: RefreshDeps,
  url: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; text: () => Promise<string>; etag?: string }> {
  const response = await deps.fetch(url, {
    headers: { "User-Agent": CATALOGUE_USER_AGENT, ...headers },
    signal: AbortSignal.timeout(deps.timeoutMs ?? FETCH_TIMEOUT_MS),
  });
  return {
    status: response.status,
    text: () => response.text(),
    etag: response.headers.get("etag") ?? undefined,
  };
}

function readCachedIndexBytes(dir: string): string | undefined {
  try {
    return fs.readFileSync(path.join(dir, CATALOGUE_INDEX_FILE), "utf8");
  } catch {
    return undefined;
  }
}

/**
 * Makes sure the cached index carries a signature that verifies: keeps the one
 * already there, or fetches the published one and writes it. False when there
 * is none to keep (the fetch failed or did not verify).
 */
async function keepPublishedSignature(deps: RefreshDeps, indexBytes: string): Promise<boolean> {
  const cached = readCachedSignature(deps.dir);
  if (cached !== undefined && verifyCatalogueIndexSignature(indexBytes, cached, deps.publicKey)) {
    return true;
  }
  const response = await get(deps, `${deps.indexUrl}.sig`);
  if (response.status !== 200) {
    return false;
  }
  const signature = await response.text();
  if (!verifyCatalogueIndexSignature(indexBytes, signature, deps.publicKey)) {
    return false;
  }
  writeCatalogueCacheSignature(deps.dir, signature);
  return true;
}

/**
 * The stored ETag, when the cached index is the catalogue in hand and carries
 * a signature that verifies; otherwise undefined, and the check GETs the
 * index in full.
 */
function etagWorthSending(deps: RefreshDeps, inHandIndexBytes: string): string | undefined {
  if (readCachedIndexBytes(deps.dir) !== inHandIndexBytes) {
    return undefined;
  }
  const signature = readCachedSignature(deps.dir);
  if (signature === undefined || !verifyCatalogueIndexSignature(inHandIndexBytes, signature, deps.publicKey)) {
    return undefined;
  }
  return readCatalogueCacheEtag(deps.dir);
}

function readCachedSignature(dir: string): string | undefined {
  try {
    return fs.readFileSync(path.join(dir, CATALOGUE_SIGNATURE_FILE), "utf8");
  } catch {
    return undefined;
  }
}

/**
 * One check against the published catalogue. Never throws. On "updated" the
 * cache has been written, the holder swapped, and (when a provider's file
 * changed) exactly one catalogue-changed event emitted.
 */
export async function checkForCatalogueUpdate(deps: RefreshDeps, log: RefreshLog): Promise<RefreshOutcome> {
  const inHand = currentCatalogue();
  try {
    // The stored ETag belongs to the cached index. Send it only while that is
    // also the catalogue in hand, or a 304 could hide a newer catalogue, and
    // only while a signature beside it verifies, or a 304 would never let the
    // check below fetch one. (A cache seeded before the check kept the
    // signature has an index and an ETag but no signature.)
    const etag = etagWorthSending(deps, inHand.indexBytes);
    const index = await get(deps, deps.indexUrl, etag ? { "if-none-match": etag } : {});
    if (index.status === 304) {
      return { outcome: "not-modified" };
    }
    if (index.status !== 200) {
      return { outcome: "failed", reason: `the index answered HTTP ${index.status}` };
    }
    const indexBytes = await index.text();
    if (indexBytes === inHand.indexBytes) {
      // The catalogue in hand IS the published one. Keep the published
      // signature beside the cached index (a seed from this build has none), so
      // the cache verifies on its own terms once a later build no longer ships
      // these bytes; then keep the ETag, so the next check is a 304. The ETag
      // waits for the signature: stored first, a 304 would never fetch it.
      if (readCachedIndexBytes(deps.dir) === indexBytes) {
        const signed = await keepPublishedSignature(deps, indexBytes);
        if (signed && index.etag) {
          writeCatalogueCacheEtag(deps.dir, index.etag);
        }
      }
      return { outcome: "unchanged", revision: inHand.revision };
    }
    const signatureResponse = await get(deps, `${deps.indexUrl}.sig`);
    if (signatureResponse.status !== 200) {
      return { outcome: "failed", reason: `the index signature answered HTTP ${signatureResponse.status}` };
    }
    const signature = await signatureResponse.text();
    if (!verifyCatalogueIndexSignature(indexBytes, signature, deps.publicKey)) {
      return { outcome: "refused", reason: "the index signature does not verify" };
    }
    let raw: unknown;
    try {
      raw = JSON.parse(indexBytes);
    } catch {
      return { outcome: "refused", reason: "the index is not valid JSON" };
    }
    // Lenient, as the verify below is: fields this runtime does not know are
    // set aside, never a reason to refuse a newer catalogue.
    const published = readPublishedIndex(raw, { lenient: true });
    if (!published.ok) {
      // An index this runtime cannot read (a schema version it does not know,
      // most likely) is refused whole; the catalogue in hand stays.
      return { outcome: "refused", reason: published.errors.join("; ") };
    }
    if (published.value.revision <= inHand.revision) {
      return { outcome: "not-newer", published: published.value.revision, inHand: inHand.revision };
    }

    // Only the providers whose hash changed are downloaded; the rest are the
    // bytes already in hand. All of them must arrive before anything is written.
    const inHandById = new Map(inHand.providers.map((provider) => [provider.id, provider]));
    const files = new Map<string, string>();
    const changed = new Set<string>();
    for (const entry of published.value.providers) {
      const held = inHandById.get(entry.id);
      if (held && held.sha256 === entry.sha256) {
        files.set(entry.id, held.bytes);
        continue;
      }
      const url = new URL(entry.url, deps.indexUrl).toString();
      const file = await get(deps, url);
      if (file.status !== 200) {
        return { outcome: "failed", reason: `provider ${entry.id} (${entry.url}) answered HTTP ${file.status}` };
      }
      files.set(entry.id, await file.text());
      changed.add(entry.id);
    }
    const verified = verifyCatalogue({
      indexBytes,
      signature,
      files,
      origin: "cache",
      bundled: deps.bundled,
      publicKey: deps.publicKey,
      runtimeVersion: deps.runtimeVersion,
    });
    if (!verified.ok) {
      return { outcome: "refused", reason: verified.errors.join("; ") };
    }
    const kept = new Set(published.value.providers.map((entry) => entry.id));
    const dropped = inHand.providers.map((provider) => provider.id).filter((id) => !kept.has(id));
    try {
      writeCatalogueCache(deps.dir, {
        snapshot: verified.value,
        signature,
        etag: index.etag,
        changedProviders: changed,
        previousProviders: inHand.providers.map((provider) => provider.id),
      });
    } catch (err) {
      return {
        outcome: "failed",
        reason: `the cache could not be written: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    replaceCatalogue(verified.value);
    reportIgnoredCatalogueParts(verified.value, log);
    const change: ModelCatalogueChange = {
      revision: verified.value.revision,
      previousRevision: inHand.revision,
      providers: [...changed, ...dropped],
    };
    if (change.providers.length > 0) {
      emitModelCatalogueChanged(change, log);
    }
    return { outcome: "updated", change, changedProviders: change.providers.length > 0 };
  } catch (err) {
    return { outcome: "failed", reason: err instanceof Error ? err.message : String(err) };
  }
}

export interface CatalogueRefresher {
  /** Runs one check now, or joins the one already running. */
  checkNow: () => Promise<RefreshOutcome>;
  stop: () => void;
}

/**
 * Starts the refresher: a job on the gateway's maintenance scheduler (#13),
 * with a first check at the scheduler's start (never holding up the caller),
 * then one every `intervalMs`, never in the same tick as another maintenance
 * job. Checks never overlap: a scheduled check joins one `checkNow` already
 * has running. `stop` takes the job off the scheduler.
 */
export function startCatalogueRefresher(
  deps: RefreshDeps,
  log: RefreshLog,
  options: { intervalMs?: number } = {},
): CatalogueRefresher {
  let running: Promise<RefreshOutcome> | undefined;
  let lastProblem: string | undefined;
  const report = (result: RefreshOutcome) => {
    if (result.outcome === "failed" || result.outcome === "refused") {
      const problem = `${result.outcome}: ${result.reason}`;
      if (problem !== lastProblem) {
        log.warn(
          `[model-catalogue] refresh ${result.outcome}, keeping revision ${currentCatalogue().revision}: ${result.reason}`,
        );
      }
      lastProblem = problem;
      return;
    }
    if (result.outcome === "not-newer") {
      const note = `not-newer: ${result.published}`;
      if (note !== lastProblem) {
        log.info(
          `[model-catalogue] the published revision ${result.published} is not newer than the ${result.inHand} in hand; keeping it`,
        );
      }
      lastProblem = note;
      return;
    }
    if (lastProblem !== undefined) {
      log.info("[model-catalogue] refresh recovered");
      lastProblem = undefined;
    }
    if (result.outcome === "updated") {
      const { change } = result;
      log.info(
        `[model-catalogue] revision ${change.previousRevision} -> ${change.revision}` +
          (change.providers.length > 0 ? `; changed: ${change.providers.join(", ")}` : "; no provider changed"),
      );
    }
  };
  const checkNow = () => {
    running ??= checkForCatalogueUpdate(deps, log)
      .then((result) => {
        report(result);
        return result;
      })
      .finally(() => {
        running = undefined;
      });
    return running;
  };
  const unregister = registerMaintenanceJob({
    name: "model-catalogue-refresh",
    label: "Model catalogue refresh",
    description: "Checks for a newer published catalogue of models and prices, and switches to it without a restart.",
    intervalMs: options.intervalMs ?? MODEL_CATALOGUE_REFRESH_INTERVAL_MS,
    initialDelayMs: 0,
    // A check never throws; it answers "failed" or "refused" and `report` has
    // already warned. The job throws that on, so Background Tasks (#69) counts
    // the failure rather than showing the run as OK, and onError keeps the
    // scheduler from writing the warning a second time.
    run: async () => {
      const result = await checkNow();
      if (result.outcome === "failed" || result.outcome === "refused") {
        throw new Error(`The catalogue check ${result.outcome}: ${result.reason}`);
      }
    },
    onError: () => {},
  });
  return { checkNow, stop: unregister };
}

const OFF = new Set(["0", "false", "off", "no"]);
const ON = new Set(["1", "true", "on", "yes"]);

/**
 * Whether this process refreshes the catalogue. Off when the switch says so;
 * inside a test run, off unless the switch says on, so no suite reaches the
 * network by accident (the same stance as the model-pricing refresh).
 */
export function isModelCatalogueRefreshEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env[MODEL_CATALOGUE_REFRESH_ENV]?.trim().toLowerCase();
  if (raw && OFF.has(raw)) {
    return false;
  }
  if (isVitestRun(env)) {
    return raw !== undefined && ON.has(raw);
  }
  return true;
}

const started = resolveGlobalSingleton<{ refresher: CatalogueRefresher | null }>(
  Symbol.for("player-one.model-catalogue.refresher"),
  () => ({ refresher: null }),
);

/**
 * The gateway's refresher, once per process (a SIGUSR1 reload re-runs the boot
 * sequence, and the scheduler hands the refresher's job on to the next one).
 * `onChange` is subscribed before the first check.
 */
export function startModelCatalogueRefreshOnce(
  log: RefreshLog,
  onChange: ChangeListener,
): CatalogueRefresher | undefined {
  if (started.refresher) {
    return started.refresher;
  }
  if (!isModelCatalogueRefreshEnabled()) {
    log.info(`[model-catalogue] refresh is off (${MODEL_CATALOGUE_REFRESH_ENV})`);
    return undefined;
  }
  onModelCatalogueChanged(onChange);
  // The boot sequence calls this: a refusal degrades the refresh, never the boot.
  try {
    started.refresher = startCatalogueRefresher(
      {
        fetch: globalThis.fetch,
        indexUrl: process.env[MODEL_CATALOGUE_URL_ENV]?.trim() || MODEL_CATALOGUE_INDEX_URL,
        dir: catalogueCacheDir(),
        publicKey: cataloguePublicKey(),
        bundled: bundledCatalogue(),
      },
      log,
    );
  } catch (err) {
    log.warn(
      `[model-catalogue] refresh not scheduled, keeping revision ${currentCatalogue().revision}: ${err instanceof Error ? err.message : String(err)}`,
    );
    return undefined;
  }
  return started.refresher;
}
