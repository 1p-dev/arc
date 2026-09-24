import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { copyModelsCatalogue, getModelsCatalogueAssetPaths } from "../../scripts/copy-models-catalogue.js";
import { buildPublishedCatalogue } from "./catalogue-format.js";
import {
  buildCatalogueSnapshot,
  bundledCatalogue,
  bundledCatalogueDir,
  bundledCataloguePublicKeyPath,
  catalogueDistDir,
  catalogueDistRoot,
  currentCatalogue,
  readCatalogueSources,
  replaceCatalogue,
} from "./catalogue-holder.js";
import {
  CURATED,
  CURATED_ANTHROPIC_MODELS,
  curatedCatalogueRevision,
  curatedRowsForProvider,
  isCuratedModel,
  recommendedModelForProvider,
} from "./curated-models.js";

/**
 * A copy of the bundled catalogue with one row dropped: the first row, in
 * catalogue order, that is neither a default nor a successor (so the copy stays
 * valid).
 */
function catalogueWithoutOneRow() {
  const { index, files } = readCatalogueSources(bundledCatalogueDir());
  for (const provider of index.providers) {
    const file = files.get(provider) as {
      models: Array<{ id: string; recommended?: boolean }>;
      superseded: Record<string, string>;
    };
    const successors = new Set(Object.values(file.superseded));
    const dropped = file.models.find((row) => row.recommended !== true && !successors.has(row.id));
    if (!dropped) {
      continue;
    }
    files.set(provider, { ...file, models: file.models.filter((row) => row !== dropped) });
    const published = buildPublishedCatalogue({ ...index, revision: index.revision + 1 }, files);
    const snapshot = buildCatalogueSnapshot({
      index: published.index,
      indexBytes: published.indexBytes,
      files: new Map(published.providers.map((entry) => [entry.id, entry.bytes])),
      origin: "cache",
    });
    if (!snapshot.ok) {
      throw new Error(snapshot.errors.join("\n"));
    }
    return { snapshot: snapshot.value, provider, droppedId: dropped.id };
  }
  throw new Error("no provider has a non-default row to drop");
}

afterEach(() => {
  replaceCatalogue(bundledCatalogue());
});

describe("the catalogue holder", () => {
  it("starts on this build's bundled catalogue", () => {
    expect(currentCatalogue()).toBe(bundledCatalogue());
    expect(currentCatalogue().origin).toBe("bundled");
    expect(curatedCatalogueRevision()).toBe(bundledCatalogue().revision);
  });

  it("swaps whole, and every live reader answers from the new catalogue at once", () => {
    const { snapshot, provider, droppedId } = catalogueWithoutOneRow();
    expect(isCuratedModel(provider, droppedId)).toBe(true);

    replaceCatalogue(snapshot);

    expect(isCuratedModel(provider, droppedId)).toBe(false);
    expect(curatedRowsForProvider(provider).map((row) => row.id)).not.toContain(droppedId);
    expect(
      Object.values(CURATED)
        .flat()
        .some((row) => row.provider === provider && row.id === droppedId),
    ).toBe(false);
    expect(curatedCatalogueRevision()).toBe(bundledCatalogue().revision + 1);

    replaceCatalogue(bundledCatalogue());
    expect(isCuratedModel(provider, droppedId)).toBe(true);
  });

  it("keeps the values captured at import on the catalogue they were read from", () => {
    // CURATED_*_MODELS are read once at import: listed for removal (they go
    // stale after a swap), pinned here so the staleness is known, not silent.
    const before = [...CURATED_ANTHROPIC_MODELS];
    replaceCatalogue(catalogueWithoutOneRow().snapshot);
    expect([...CURATED_ANTHROPIC_MODELS]).toEqual(before);
  });

  it("exposes CURATED as a read-only view in catalogue provider order", () => {
    const providersInOrder = Object.values(CURATED)
      .map((rows) => rows[0]?.provider)
      .filter(Boolean);
    const indexOrder = bundledCatalogue().providers.map((provider) => provider.id);
    expect(providersInOrder).toEqual(indexOrder.filter((id) => curatedRowsForProvider(id).length > 0));
    expect(() => {
      (CURATED as unknown as Record<string, unknown>).anthropic = [];
    }).toThrow(TypeError);
    expect(recommendedModelForProvider("anthropic")).toBe(CURATED.anthropic.find((row) => row.recommended)?.id);
  });
});

describe("the build step that ships the catalogue", () => {
  const runtimeRoot = path.resolve(bundledCatalogueDir(), "..", "..", "..");

  it("ships the index, every provider file it names and the public key, to the dist paths the loader reads", () => {
    const paths = getModelsCatalogueAssetPaths(runtimeRoot);
    const catalogueFiles = paths.filter((entry) => entry.source.endsWith(".jsonc"));
    expect(catalogueFiles.map((entry) => path.basename(entry.source, ".jsonc"))).toEqual([
      "index",
      ...bundledCatalogue().providers.map((provider) => provider.id),
    ]);
    for (const entry of catalogueFiles) {
      expect(path.dirname(entry.destination)).toBe(catalogueDistDir(runtimeRoot));
    }
    expect(paths.filter((entry) => !entry.source.endsWith(".jsonc"))).toEqual([
      {
        source: bundledCataloguePublicKeyPath(),
        destination: path.join(catalogueDistRoot(runtimeRoot), "public-key.pem"),
      },
    ]);
    for (const entry of paths) {
      expect(fs.existsSync(entry.source), entry.source).toBe(true);
    }
  });

  it("copies into dist, clearing a provider file the source no longer has", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "models-copy-"));
    try {
      const source = path.join(root, "src", "catalog", "models");
      fs.mkdirSync(source, { recursive: true });
      for (const name of fs.readdirSync(bundledCatalogueDir())) {
        fs.copyFileSync(path.join(bundledCatalogueDir(), name), path.join(source, name));
      }
      fs.copyFileSync(bundledCataloguePublicKeyPath(), path.join(root, "src", "catalog", "public-key.pem"));
      fs.mkdirSync(catalogueDistDir(root), { recursive: true });
      fs.writeFileSync(path.join(catalogueDistDir(root), "retired-provider.jsonc"), "{}");

      const copied = await copyModelsCatalogue(root);

      expect(copied).toBe(bundledCatalogue().providers.length + 2);
      // The index and the provider files ship; the revision lock is a source-side check and does not.
      expect(fs.readdirSync(catalogueDistDir(root)).toSorted()).toEqual(
        ["index", ...bundledCatalogue().providers.map((provider) => provider.id)]
          .map((name) => `${name}.jsonc`)
          .toSorted(),
      );
      expect(fs.readFileSync(path.join(catalogueDistRoot(root), "public-key.pem"), "utf8")).toBe(
        fs.readFileSync(bundledCataloguePublicKeyPath(), "utf8"),
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
