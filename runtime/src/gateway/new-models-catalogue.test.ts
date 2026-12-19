/**
 * What the new-models notice reads from the catalogue in hand (T-1207, false arrivals): a model Player One never
 * picks by itself serves no kind, so it is recorded and never named. That covers a `manualOnly` row, and a row this
 * build hides for its `minRuntimeVersion`, which is listed all the same so the upgrade that shows it rings nothing.
 */
import { afterEach, describe, expect, it } from "vitest";
import type { BillingPhrase } from "../canon/billing-phrase.js";
import type { RoutingKind } from "../canon/routing-kinds.js";
import { buildPublishedCatalogue, MANUAL_ONLY_MIN_RUNTIME } from "../catalog/catalogue-format.js";
import {
  buildCatalogueSnapshot,
  bundledCatalogue,
  catalogueSourceDir,
  loadCatalogueSources,
  replaceCatalogue,
  type CatalogueSnapshot,
} from "../catalog/catalogue-holder.js";
import { curatedRowsForProvider } from "../catalog/curated-models.js";
import { catalogueModelsByProvider } from "./new-models-catalogue.js";
import { decideNewModels } from "./new-models-notice.js";

afterEach(() => {
  replaceCatalogue(bundledCatalogue());
});

/** Every provider's accounts used automatically for every kind, paid per use: the widest a notice can be. */
const everyKindAutomatic = (): ReadonlyMap<RoutingKind, BillingPhrase> =>
  new Map<RoutingKind, BillingPhrase>(
    (
      [
        "chat",
        "image-description",
        "pdf-reading",
        "image-generation",
        "judgement",
        "spoken-replies",
        "transcription",
        "live-voice",
        "embedding",
        "web-search",
      ] as RoutingKind[]
    ).map((kind) => [kind, "pay_per_use"]),
  );

function knownOf(catalogue: ReadonlyMap<string, ReadonlyArray<{ id: string }>>): Record<string, string[]> {
  return Object.fromEntries([...catalogue].map(([provider, models]) => [provider, models.map((m) => m.id).toSorted()]));
}

function manualOnlyFixtureCatalogue(manualId: string): CatalogueSnapshot {
  const providerDoc = {
    provider: "acme",
    billing: { perToken: true, plan: false },
    speedSource: { basis: "estimate", note: "fixture" },
    models: [
      {
        id: "acme-flagship",
        name: "Acme Flagship",
        recommended: true,
        api: "openai-completions",
        reasoning: true,
        input: ["text"],
        contextWindow: 128000,
        maxTokens: 16384,
        cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0 },
        grades: { power: 8, speed: 5 },
        tokenizerFamily: "acme",
        capabilities: { agentic: "native", coding: "native", reasoning: "native" },
        effort: { levels: ["low", "medium", "high"], native: "medium", default: "medium" },
      },
      {
        id: manualId,
        name: "Test Manual Only Model",
        manualOnly: true,
        minRuntimeVersion: MANUAL_ONLY_MIN_RUNTIME,
        api: "openai-completions",
        reasoning: true,
        input: ["text", "image"],
        contextWindow: 128000,
        maxTokens: 16384,
        cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 0 },
        grades: { power: 6, speed: 3, speedBasis: "estimate" },
        tokenizerFamily: "acme-old",
        capabilities: { agentic: "native", coding: "native", reasoning: "native" },
        effort: { levels: ["low", "medium", "high"], native: "medium", default: "medium" },
      },
    ],
    superseded: {},
    removed: [],
    disabled: [],
  };
  const published = buildPublishedCatalogue(
    { schemaVersion: 1, revision: 11, news: null, providers: ["acme"] },
    new Map([["acme", providerDoc]]),
  );
  const snapshot = buildCatalogueSnapshot({
    index: published.index,
    indexBytes: published.indexBytes,
    files: new Map(published.providers.map((entry) => [entry.id, entry.bytes])),
    origin: "bundled",
  });
  if (!snapshot.ok) {
    throw new Error(`fixture catalogue is not valid:\n${snapshot.errors.join("\n")}`);
  }
  return snapshot.value;
}

describe("the catalogue the notice reads", () => {
  it("gives a manualOnly row no kind, so a revision that brings it never names it", () => {
    const manualId = "test-manual-only-model";
    replaceCatalogue(manualOnlyFixtureCatalogue(manualId));
    const models = catalogueModelsByProvider();
    const acme = models.get("acme") ?? [];
    expect(acme.find((model) => model.id === manualId)?.kinds).toEqual([]);
    // Another chat row on the same file still serves chat.
    expect(acme.some((model) => model.kinds.includes("chat"))).toBe(true);

    // The revision before did not have it: the next one records it and names nothing.
    const before = knownOf(models);
    before.acme = before.acme.filter((id) => id !== manualId);
    const decision = decideNewModels({
      record: { version: 1, revision: 10, known: before },
      revision: 11,
      catalogue: models,
      automaticKinds: everyKindAutomatic,
    });
    expect(decision.announce).toEqual([]);
    expect(decision.record?.known.acme).toContain(manualId);
  });

  it("lists the rows this build hides for their minRuntimeVersion, so the upgrade that shows them rings nothing", () => {
    // A build below the 4.0.45 floors reads this catalogue: it hides those rows.
    const older = loadCatalogueSources(catalogueSourceDir(), { runtimeVersion: "4.0.44" });
    replaceCatalogue(older);
    const hidden = new Set(curatedRowsForProvider("player-one-provider").map((row) => row.id));
    const asOlder = catalogueModelsByProvider();
    replaceCatalogue(bundledCatalogue());
    const shown = curatedRowsForProvider("player-one-provider").map((row) => row.id);
    const gated = shown.filter((id) => !hidden.has(id));
    expect(gated.length, "rows floored above 4.0.44 on player-one-provider").toBeGreaterThan(0);
    // Listed with no kind on the older build: known, never named.
    for (const id of gated) {
      expect(asOlder.get("player-one-provider")?.find((model) => model.id === id)?.kinds).toEqual([]);
    }

    // The older build records its revision; the upgrade shows the rows at that revision, then the next bump comes.
    const revision = older.revision;
    const recorded = decideNewModels({
      record: undefined,
      revision,
      catalogue: asOlder,
      automaticKinds: everyKindAutomatic,
    }).record;
    const asNewer = catalogueModelsByProvider();
    const upgraded = decideNewModels({
      record: recorded,
      revision,
      catalogue: asNewer,
      automaticKinds: everyKindAutomatic,
    });
    expect(upgraded.announce).toEqual([]);
    const bumped = decideNewModels({
      record: upgraded.record ?? recorded,
      revision: revision + 1,
      catalogue: asNewer,
      automaticKinds: everyKindAutomatic,
    });
    expect(bumped.announce).toEqual([]);
  });
});
