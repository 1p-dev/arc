import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { checkModelsCatalogue } from "../../scripts/check-models-catalogue.js";
import {
  copyCatalogueSources,
  extendsAnotherRow,
  inheritedTargetsInFiles,
} from "../../test/helpers/catalogue-source.js";
import {
  BUNDLED_CATALOGUE_INDEX_BYTES,
  BUNDLED_CATALOGUE_PROVIDER_BYTES,
  BUNDLED_CATALOGUE_PUBLIC_KEY_PEM,
} from "./bundled-catalogue.generated.js";
import {
  bundledCatalogueModulePath,
  bundledCatalogueModuleText,
  buildPublishedCatalogue,
  cataloguePublicKeySourcePath,
  checkBundledCatalogueModule,
  parseJsonc,
} from "./catalogue-format.js";
import {
  buildCatalogueSnapshot,
  bundledCatalogue,
  catalogueSourceDir,
  currentCatalogue,
  loadCatalogueSources,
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
  const { index, files } = readCatalogueSources(catalogueSourceDir());
  const inheritedTargets = inheritedTargetsInFiles(files);
  for (const provider of index.providers) {
    const file = files.get(provider) as {
      models: Array<{ id: string; recommended?: boolean }>;
      superseded: Record<string, string>;
    };
    const successors = new Set(Object.values(file.superseded));
    const dropped = file.models.find(
      (row) =>
        row.recommended !== true &&
        !successors.has(row.id) &&
        !extendsAnotherRow(row.id, file.models) &&
        !inheritedTargets.has(`${provider}/${row.id}`),
    );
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

describe("the compiled-in catalogue", () => {
  it("is byte for byte what the JSONC publishes, with the public key", () => {
    const { index, files } = readCatalogueSources(catalogueSourceDir());
    const published = buildPublishedCatalogue(index, files);
    expect(BUNDLED_CATALOGUE_INDEX_BYTES).toBe(published.indexBytes);
    expect(Object.keys(BUNDLED_CATALOGUE_PROVIDER_BYTES)).toEqual(published.providers.map((provider) => provider.id));
    for (const provider of published.providers) {
      expect(BUNDLED_CATALOGUE_PROVIDER_BYTES[provider.id], provider.id).toBe(provider.bytes);
    }
    expect(BUNDLED_CATALOGUE_PUBLIC_KEY_PEM).toBe(
      fs.readFileSync(cataloguePublicKeySourcePath(catalogueSourceDir()), "utf8"),
    );
    // ... and the file is exactly what `lock.mjs --write` writes, header included.
    expect(fs.readFileSync(bundledCatalogueModulePath(catalogueSourceDir()), "utf8")).toBe(
      bundledCatalogueModuleText(published, BUNDLED_CATALOGUE_PUBLIC_KEY_PEM),
    );
    expect(checkBundledCatalogueModule(catalogueSourceDir())).toEqual([]);
  });

  it("is the catalogue the holder starts on, equal to loading the JSONC", () => {
    const fromSource = loadCatalogueSources(catalogueSourceDir());
    expect(bundledCatalogue().origin).toBe("bundled");
    expect(bundledCatalogue().indexBytes).toBe(fromSource.indexBytes);
    expect(bundledCatalogue().providers.map((provider) => [provider.id, provider.sha256, provider.models])).toEqual(
      fromSource.providers.map((provider) => [provider.id, provider.sha256, provider.models]),
    );
  });

  it("keeps template-literal specials exact", async () => {
    // The module holds the bytes in template literals, so a backslash, a
    // backtick or a `${` in a tagline must come back unchanged.
    const tricky = 'a \\ backslash, a ` backtick, a ${not} substitution and "quotes"';
    const text = bundledCatalogueModuleText(
      {
        index: { schemaVersion: 1, revision: 1, news: tricky, providers: [] },
        indexBytes: tricky,
        providers: [{ id: "a-provider", bytes: tricky, sha256: "", url: "" }],
      },
      tricky,
    );
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "models-module-"));
    try {
      const file = path.join(dir, "bundled-catalogue.generated.ts");
      fs.writeFileSync(file, text);
      const loaded = (await import(/* @vite-ignore */ pathToFileURL(file).href)) as Record<string, unknown>;
      expect({ ...loaded }).toEqual({
        BUNDLED_CATALOGUE_INDEX_BYTES: tricky,
        BUNDLED_CATALOGUE_PROVIDER_BYTES: { "a-provider": tricky },
        BUNDLED_CATALOGUE_PUBLIC_KEY_PEM: tricky,
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the build step that checks the catalogue", () => {
  const temps: string[] = [];
  afterEach(() => {
    for (const dir of temps.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  /** A runtime root holding a copy of the catalogue source layout under src/catalog. */
  function runtimeRootCopy(): { root: string; models: string } {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "models-build-check-"));
    temps.push(root);
    return { root, models: copyCatalogueSources(path.join(root, "src", "catalog")) };
  }

  it("passes the repository's catalogue, and copies nothing", () => {
    const runtimeRoot = path.resolve(catalogueSourceDir(), "..", "..", "..");
    expect(checkModelsCatalogue(runtimeRoot)).toEqual([]);
    const { root } = runtimeRootCopy();
    expect(checkModelsCatalogue(root)).toEqual([]);
    expect(fs.existsSync(path.join(root, "dist"))).toBe(false);
  });

  it("fails loudly on a JSONC edit committed without regenerating the module", () => {
    const { root, models } = runtimeRootCopy();
    const file = path.join(models, "fal.jsonc");
    fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace('"tagline": "', '"tagline": "Edited. '));
    const problems = checkModelsCatalogue(root);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("bundled-catalogue.generated.ts is out of date");
    expect(problems[0]).toContain("node scripts/models-catalogue/lock.mjs src/catalog/models --write");
  });

  it("reads strictly: a field this runtime does not know fails the build, even with the module regenerated", () => {
    const { root, models } = runtimeRootCopy();
    const index = readCatalogueSources(models).index;
    const file = path.join(models, `${index.providers[0]}.jsonc`);
    const doc = parseJsonc(fs.readFileSync(file, "utf8")) as { models: Array<Record<string, unknown>> };
    doc.models[0] = { ...doc.models[0], futureField: true };
    fs.writeFileSync(file, JSON.stringify(doc));
    fs.writeFileSync(
      bundledCatalogueModulePath(models),
      bundledCatalogueModuleText(
        buildPublishedCatalogue(index, readCatalogueSources(models).files),
        BUNDLED_CATALOGUE_PUBLIC_KEY_PEM,
      ),
    );
    expect(checkModelsCatalogue(root)).toEqual([expect.stringContaining('unknown field "futureField"')]);
  });

  it("fails on a missing module and on JSONC that does not validate", () => {
    const { root, models } = runtimeRootCopy();
    fs.rmSync(bundledCatalogueModulePath(models));
    expect(checkModelsCatalogue(root)).toEqual([expect.stringContaining("bundled-catalogue.generated.ts is missing")]);
    fs.writeFileSync(path.join(models, "index.jsonc"), "{}");
    expect(checkModelsCatalogue(root)).toEqual([expect.stringContaining("index")]);
  });
});

describe("one catalogue per process", () => {
  // A second copy of a module: the same file under a distinct query string is
  // a separate module instance, with its own module-level variables, as a
  // bundle carrying its own copy of the catalogue code would be.
  async function secondCopy<T>(specifier: string): Promise<T> {
    return (await import(/* @vite-ignore */ `${specifier}?copy=${Math.random().toString(36).slice(2)}`)) as T;
  }

  it("shares one holder between two copies of the holder module, and a swap through one is seen through the other", async () => {
    const other = await secondCopy<typeof import("./catalogue-holder.js")>("./catalogue-holder.js");
    expect(other.replaceCatalogue).not.toBe(replaceCatalogue);
    expect(other.currentCatalogue()).toBe(currentCatalogue());
    expect(other.bundledCatalogue()).toBe(bundledCatalogue());

    const { snapshot } = catalogueWithoutOneRow();
    other.replaceCatalogue(snapshot);
    expect(currentCatalogue()).toBe(snapshot);
    replaceCatalogue(bundledCatalogue());
    expect(other.currentCatalogue()).toBe(bundledCatalogue());
  });

  it("confirms the cache once per process, whichever copy asks", async () => {
    const confirmedKey = Symbol.for("player-one.model-catalogue.cache-confirmed");
    const scope = globalThis as Record<PropertyKey, unknown>;
    const before = scope[confirmedKey];
    scope[confirmedKey] = true;
    try {
      const cache = await secondCopy<typeof import("./catalogue-cache.js")>("./catalogue-cache.js");
      const log = { info: () => {}, warn: () => {} };
      // The flag another copy set is honoured: no second confirm.
      expect(cache.confirmCatalogueCacheOnce(log)).toBeUndefined();
    } finally {
      if (before === undefined) {
        delete scope[confirmedKey];
      } else {
        scope[confirmedKey] = before;
      }
    }
  });

  it("starts one refresher per process, whichever copy asks", async () => {
    const refresh = await import("./catalogue-refresh.js");
    const other = await secondCopy<typeof import("./catalogue-refresh.js")>("./catalogue-refresh.js");
    // The started guard is process-wide: a refresher one copy started is the
    // one every other copy returns, so none starts a second.
    const slot = (globalThis as Record<PropertyKey, unknown>)[Symbol.for("player-one.model-catalogue.refresher")] as {
      refresher: unknown;
    };
    const running = { stop: () => {}, checkNow: async () => ({ outcome: "not-modified" as const }) };
    const previous = slot.refresher;
    slot.refresher = running;
    try {
      const log = { info: () => {}, warn: () => {} };
      expect(refresh.startModelCatalogueRefreshOnce(log, () => {})).toBe(running);
      expect(other.startModelCatalogueRefreshOnce(log, () => {})).toBe(running);
    } finally {
      slot.refresher = previous;
    }
  });
});
