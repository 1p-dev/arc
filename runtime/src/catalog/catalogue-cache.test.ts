import { execFileSync } from "node:child_process";
import { generateKeyPairSync, type KeyObject, sign } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { extendsAnotherRow, inheritedTargetsInFiles } from "../../test/helpers/catalogue-source.js";
import {
  CATALOGUE_ETAG_FILE,
  CATALOGUE_INDEX_FILE,
  CATALOGUE_SIGNATURE_FILE,
  catalogueCacheProviderFile,
  confirmCatalogueCache,
  readCatalogueCache,
  verifyCatalogue,
  writeCatalogueCache,
} from "./catalogue-cache.js";
import { buildPublishedCatalogue, canonicalJson, type IndexSource } from "./catalogue-format.js";
import {
  buildCatalogueSnapshot,
  bundledCatalogue,
  catalogueSourceDir,
  currentCatalogue,
  readCatalogueSources,
  replaceCatalogue,
} from "./catalogue-holder.js";
import { isCuratedModel } from "./curated-models.js";

const temps: string[] = [];
function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

afterEach(() => {
  replaceCatalogue(bundledCatalogue());
  for (const dir of temps.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/** A signing key pair standing in for CI's, so nothing here needs the real secret. */
function keyPair(): { privateKey: KeyObject; publicKey: KeyObject } {
  return generateKeyPairSync("ed25519");
}

type Sources = { index: IndexSource; files: Map<string, unknown> };

function bundledSources(): Sources {
  return readCatalogueSources(catalogueSourceDir());
}

/** A copy of the bundled sources at another revision, optionally with a row taken out. */
function sourcesAt(revision: number, options: { dropRow?: boolean } = {}): Sources & { dropped?: string[] } {
  const sources = bundledSources();
  // A catalogue at an older revision cannot carry news published at or after it:
  // the index check reads a history item at its own revision as that revision's news.
  const newsHistory = sources.index.newsHistory?.filter((item) => item.revision < revision);
  sources.index = { ...sources.index, revision, ...(newsHistory ? { newsHistory } : {}) };
  if (!options.dropRow) {
    return sources;
  }
  const inheritedTargets = inheritedTargetsInFiles(sources.files);
  for (const provider of sources.index.providers) {
    const file = sources.files.get(provider) as {
      models: Array<{ id: string; recommended?: boolean }>;
      superseded: Record<string, string>;
    };
    const successors = new Set(Object.values(file.superseded));
    const row = file.models.find(
      (candidate) =>
        candidate.recommended !== true &&
        !successors.has(candidate.id) &&
        !extendsAnotherRow(candidate.id, file.models) &&
        !inheritedTargets.has(`${provider}/${candidate.id}`),
    );
    if (row) {
      sources.files.set(provider, { ...file, models: file.models.filter((candidate) => candidate !== row) });
      return { ...sources, dropped: [provider, row.id] };
    }
  }
  throw new Error("no droppable row");
}

/** Publishes `sources` the way CI does, signed with `privateKey`. */
function publish(sources: Sources, privateKey: KeyObject) {
  const published = buildPublishedCatalogue(sources.index, sources.files);
  const signature = `${sign(null, Buffer.from(published.indexBytes, "utf8"), privateKey).toString("base64")}\n`;
  return { ...published, signature };
}

/** Writes a published catalogue into a cache directory as a verified download would land. */
function writeDownloaded(dir: string, published: ReturnType<typeof publish>): void {
  fs.mkdirSync(dir, { recursive: true });
  for (const provider of published.providers) {
    fs.writeFileSync(path.join(dir, catalogueCacheProviderFile(provider.id)), provider.bytes);
  }
  fs.writeFileSync(path.join(dir, CATALOGUE_INDEX_FILE), published.indexBytes);
  fs.writeFileSync(path.join(dir, CATALOGUE_SIGNATURE_FILE), published.signature);
}

/** Asserts `dir` holds exactly this build's catalogue as an unsigned seed. */
function expectBundledSeed(dir: string): void {
  const bundled = bundledCatalogue();
  expect(fs.readFileSync(path.join(dir, CATALOGUE_INDEX_FILE), "utf8")).toBe(bundled.indexBytes);
  expect(fs.existsSync(path.join(dir, CATALOGUE_SIGNATURE_FILE))).toBe(false);
  expect(fs.existsSync(path.join(dir, CATALOGUE_ETAG_FILE))).toBe(false);
  for (const provider of bundled.providers) {
    expect(fs.readFileSync(path.join(dir, catalogueCacheProviderFile(provider.id)), "utf8"), provider.id).toBe(
      provider.bytes,
    );
  }
}

describe("the startup confirm", () => {
  it("makes a signed cache newer than this build the catalogue in hand", () => {
    const keys = keyPair();
    const dir = tempDir("catalogue-cache-");
    const newer = sourcesAt(bundledCatalogue().revision + 1, { dropRow: true });
    writeDownloaded(dir, publish(newer, keys.privateKey));
    const [provider, id] = newer.dropped!;

    const result = confirmCatalogueCache({ dir, publicKey: keys.publicKey });

    expect(result).toEqual({ outcome: "cache", revision: bundledCatalogue().revision + 1 });
    expect(currentCatalogue().origin).toBe("cache");
    expect(isCuratedModel(provider, id)).toBe(false);
  });

  it("refuses a cache one revision behind the build and accepts one ahead", () => {
    // The in-hand revision is this build's (100 when the baseline moved,
    // 2026-09-24): one below is refused and re-seeded, one above is taken.
    const keys = keyPair();
    const revision = bundledCatalogue().revision;
    expect(revision).toBeGreaterThanOrEqual(100);

    const behind = tempDir("catalogue-cache-");
    writeDownloaded(behind, publish(sourcesAt(revision - 1), keys.privateKey));
    const refused = confirmCatalogueCache({ dir: behind, publicKey: keys.publicKey });
    expect(refused.outcome).toBe("seeded");
    expect(refused.outcome !== "cache" && refused.reason).toContain(`older than this build's ${revision}`);
    expect(currentCatalogue()).toBe(bundledCatalogue());
    expectBundledSeed(behind);

    const ahead = tempDir("catalogue-cache-");
    writeDownloaded(ahead, publish(sourcesAt(revision + 1), keys.privateKey));
    expect(confirmCatalogueCache({ dir: ahead, publicKey: keys.publicKey })).toEqual({
      outcome: "cache",
      revision: revision + 1,
    });
  });

  it("refuses a provider file that does not match its hash, and re-seeds the cache from this build", () => {
    const keys = keyPair();
    const dir = tempDir("catalogue-cache-");
    const published = publish(sourcesAt(bundledCatalogue().revision + 1), keys.privateKey);
    writeDownloaded(dir, published);
    const victim = path.join(dir, catalogueCacheProviderFile(published.providers[0].id));
    fs.writeFileSync(victim, fs.readFileSync(victim, "utf8").replace('"name"', '"name" '));

    const result = confirmCatalogueCache({ dir, publicKey: keys.publicKey });

    expect(result.outcome).toBe("seeded");
    expect(result.outcome !== "cache" && result.reason).toContain("does not match the index's sha256");
    expect(currentCatalogue()).toBe(bundledCatalogue());
    expectBundledSeed(dir);
  });

  it("refuses an index signed by any other key", () => {
    const dir = tempDir("catalogue-cache-");
    writeDownloaded(dir, publish(sourcesAt(bundledCatalogue().revision + 1), keyPair().privateKey));

    const result = confirmCatalogueCache({ dir, publicKey: keyPair().publicKey });

    expect(result.outcome).toBe("seeded");
    expect(result.outcome !== "cache" && result.reason).toContain("signature does not verify");
  });

  it("trusts an unsigned index only when it is this build's own", () => {
    const keys = keyPair();
    const dir = tempDir("catalogue-cache-");
    // No cache yet: seeded, and the seed then confirms as the cache.
    expect(confirmCatalogueCache({ dir, publicKey: keys.publicKey })).toMatchObject({
      outcome: "seeded",
      reason: "there is no cached catalogue",
    });
    expectBundledSeed(dir);
    expect(confirmCatalogueCache({ dir, publicKey: keys.publicKey })).toEqual({
      outcome: "cache",
      revision: bundledCatalogue().revision,
    });
    expect(currentCatalogue().origin).toBe("bundled");

    // The same layout, unsigned, at a revision this build did not ship.
    const forged = publish(sourcesAt(bundledCatalogue().revision + 1), keys.privateKey);
    writeDownloaded(dir, forged);
    fs.rmSync(path.join(dir, CATALOGUE_SIGNATURE_FILE));
    const result = confirmCatalogueCache({ dir, publicKey: keys.publicKey });
    expect(result.outcome).toBe("seeded");
    expect(result.outcome !== "cache" && result.reason).toContain("unsigned and is not this build's bundled index");
  });

  it("refuses a signed index whose schema version this runtime does not read", () => {
    const keys = keyPair();
    const dir = tempDir("catalogue-cache-");
    const published = publish(sourcesAt(bundledCatalogue().revision + 1), keys.privateKey);
    const indexBytes = canonicalJson({ ...published.index, schemaVersion: 2 });
    writeDownloaded(dir, {
      ...published,
      indexBytes,
      signature: `${sign(null, Buffer.from(indexBytes, "utf8"), keys.privateKey).toString("base64")}\n`,
    });

    const result = confirmCatalogueCache({ dir, publicKey: keys.publicKey });

    expect(result.outcome).toBe("seeded");
    expect(result.outcome !== "cache" && result.reason).toContain("schemaVersion 2");
    expect(currentCatalogue()).toBe(bundledCatalogue());
  });

  it("keeps the rows an older runtime understands from a newer signed cache", () => {
    const keys = keyPair();
    const newer = sourcesAt(bundledCatalogue().revision + 1);
    // The first provider with chat rows: the index's first may carry only a kind block.
    const provider = newer.index.providers.find(
      (id) => ((newer.files.get(id) as { models?: unknown[] } | undefined)?.models ?? []).length > 0,
    )!;
    const file = newer.files.get(provider) as { models: Array<Record<string, unknown>> };
    const future = {
      ...file.models.find((row) => row.recommended !== true && row.defaultFrom === undefined)!,
      id: "future-row",
    };
    newer.files.set(provider, {
      ...file,
      models: [...file.models, { ...future, minRuntimeVersion: "99.0.0", futureField: true }],
    });
    const published = publish(newer, keys.privateKey);

    const older = tempDir("catalogue-cache-");
    writeDownloaded(older, published);
    expect(confirmCatalogueCache({ dir: older, publicKey: keys.publicKey, runtimeVersion: "0.3.1" }).outcome).toBe(
      "cache",
    );
    expect(isCuratedModel(provider, "future-row")).toBe(false);

    // A runtime new enough to be sent the row keeps it, and sets aside the
    // field it does not know instead of refusing the catalogue over it.
    const newest = tempDir("catalogue-cache-");
    writeDownloaded(newest, published);
    const kept = confirmCatalogueCache({ dir: newest, publicKey: keys.publicKey, runtimeVersion: "99.1.0" });
    expect(kept.outcome).toBe("cache");
    expect(isCuratedModel(provider, "future-row")).toBe(true);
    expect(currentCatalogue().ignored).toEqual([`${provider}/future-row: unknown field futureField`]);
  });

  it("re-seeding removes the file of a provider this build does not name", () => {
    const dir = tempDir("catalogue-cache-");
    fs.writeFileSync(path.join(dir, catalogueCacheProviderFile("retired-provider")), "{}");
    confirmCatalogueCache({ dir, publicKey: keyPair().publicKey });
    expect(fs.existsSync(path.join(dir, catalogueCacheProviderFile("retired-provider")))).toBe(false);
    expectBundledSeed(dir);
  });

  it("keeps bundled origin across restarts after re-seeding over an older signed cache", () => {
    const keys = keyPair();
    const revision = bundledCatalogue().revision;

    const upgraded = tempDir("catalogue-cache-");
    writeDownloaded(upgraded, publish(sourcesAt(revision - 1), keys.privateKey));
    expect(confirmCatalogueCache({ dir: upgraded, publicKey: keys.publicKey }).outcome).toBe("seeded");
    expect(currentCatalogue().origin).toBe("bundled");
    expect(fs.existsSync(path.join(upgraded, CATALOGUE_SIGNATURE_FILE))).toBe(false);

    // Restarting on the re-seeded bundled copy keeps origin bundled.
    expect(confirmCatalogueCache({ dir: upgraded, publicKey: keys.publicKey })).toEqual({
      outcome: "cache",
      revision,
    });
    expect(currentCatalogue().origin).toBe("bundled");
  });

  it("never throws: an unwritable cache keeps this build's catalogue", () => {
    const parent = tempDir("catalogue-cache-");
    const dir = path.join(parent, "not-a-directory");
    fs.writeFileSync(dir, "a file where the cache directory should be");

    const result = confirmCatalogueCache({ dir, publicKey: keyPair().publicKey });

    expect(result.outcome).toBe("bundled");
    expect(currentCatalogue()).toBe(bundledCatalogue());
  });
});

describe("the cache writer", () => {
  it("rewrites only the providers named as changed, drops a provider the index lost, and writes the index last", () => {
    const keys = keyPair();
    const dir = tempDir("catalogue-cache-");
    const first = publish(sourcesAt(bundledCatalogue().revision + 1), keys.privateKey);
    writeDownloaded(dir, first);

    const next = sourcesAt(bundledCatalogue().revision + 2, { dropRow: true });
    const [changedProvider] = next.dropped!;
    const lostProvider = next.index.providers.at(-1)!;
    next.index = { ...next.index, providers: next.index.providers.filter((id) => id !== lostProvider) };
    const published = publish(next, keys.privateKey);
    const snapshot = buildCatalogueSnapshot({
      index: published.index,
      indexBytes: published.indexBytes,
      files: new Map(published.providers.map((entry) => [entry.id, entry.bytes])),
      origin: "cache",
    });
    if (!snapshot.ok) {
      throw new Error(snapshot.errors.join("\n"));
    }
    const untouched = published.providers.find((entry) => entry.id !== changedProvider)!;
    const untouchedFile = path.join(dir, catalogueCacheProviderFile(untouched.id));
    const before = fs.statSync(untouchedFile).mtimeMs;

    writeCatalogueCache(dir, {
      snapshot: snapshot.value,
      signature: published.signature,
      etag: '"etag-2"',
      changedProviders: new Set([changedProvider]),
      previousProviders: first.providers.map((entry) => entry.id),
    });

    expect(fs.statSync(untouchedFile).mtimeMs).toBe(before);
    expect(fs.existsSync(path.join(dir, catalogueCacheProviderFile(lostProvider)))).toBe(false);
    expect(fs.readFileSync(path.join(dir, CATALOGUE_ETAG_FILE), "utf8")).toBe('"etag-2"');
    const reread = readCatalogueCache(dir, { bundled: bundledCatalogue(), publicKey: keys.publicKey });
    expect(reread.ok && reread.snapshot.revision).toBe(bundledCatalogue().revision + 2);
    expect(fs.readdirSync(dir).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });
});

describe("what sign.mjs publishes", () => {
  it("is what the runtime verifies, byte for byte the index this build carries", () => {
    const keys = keyPair();
    const work = tempDir("catalogue-sign-");
    const publicKeyFile = path.join(work, "public-key.pem");
    fs.writeFileSync(publicKeyFile, keys.publicKey.export({ type: "spki", format: "pem" }));
    const site = path.join(work, "site");
    const runtimeRoot = path.resolve(catalogueSourceDir(), "..", "..", "..");

    execFileSync(
      process.execPath,
      [path.join(runtimeRoot, "scripts", "models-catalogue", "sign.mjs"), catalogueSourceDir(), site],
      {
        env: {
          ...process.env,
          MODELS_CATALOGUE_SIGNING_KEY: keys.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
          MODELS_CATALOGUE_PUBLIC_KEY: publicKeyFile,
        },
        stdio: "pipe",
      },
    );

    const modelsDir = path.join(site, "models");
    const indexBytes = fs.readFileSync(path.join(modelsDir, "index.json"), "utf8");
    // Same content, same serialisation: the published index IS this build's bundled index.
    expect(indexBytes).toBe(bundledCatalogue().indexBytes);
    const index = JSON.parse(indexBytes) as { providers: Array<{ id: string; url: string }> };
    const files = new Map(
      index.providers.map((entry) => [entry.id, fs.readFileSync(path.join(modelsDir, entry.url), "utf8")]),
    );
    const verified = verifyCatalogue({
      indexBytes,
      signature: fs.readFileSync(path.join(modelsDir, "index.json.sig"), "utf8"),
      files,
      origin: "cache",
      bundled: bundledCatalogue(),
      publicKey: keys.publicKey,
    });
    expect(verified.ok ? [] : verified.errors).toEqual([]);
    // And an unsigned copy of it would be trusted only because it is identical to the bundled index.
    expect(fs.existsSync(path.join(site, "models.json"))).toBe(true);
    expect(fs.existsSync(path.join(site, "models.json.sig"))).toBe(true);
  });
});
