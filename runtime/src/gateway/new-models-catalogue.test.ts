/**
 * What the new-models notice reads from the catalogue in hand (T-1207, false arrivals): a model Player One never
 * picks by itself serves no kind, so it is recorded and never named. That covers a `manualOnly` row, and a row this
 * build hides for its `minRuntimeVersion`, which is listed all the same so the upgrade that shows it rings nothing.
 */
import { afterEach, describe, expect, it } from "vitest";
import type { BillingPhrase } from "../canon/billing-phrase.js";
import type { RoutingKind } from "../canon/routing-kinds.js";
import {
  bundledCatalogue,
  catalogueSourceDir,
  loadCatalogueSources,
  replaceCatalogue,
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

describe("the catalogue the notice reads", () => {
  it("gives a manualOnly row no kind, so a revision that brings it never names it", () => {
    replaceCatalogue(bundledCatalogue());
    const manual = curatedRowsForProvider("anthropic").find((row) => row.manualOnly === true);
    expect(manual, "the bundled catalogue has a manualOnly row on anthropic").toBeDefined();
    const manualId = manual?.id ?? "";
    const models = catalogueModelsByProvider();
    const anthropic = models.get("anthropic") ?? [];
    expect(anthropic.find((model) => model.id === manualId)?.kinds).toEqual([]);
    // Another chat row on the same file still serves chat.
    expect(anthropic.some((model) => model.kinds.includes("chat"))).toBe(true);

    // The revision before did not have it: the next one records it and names nothing.
    const before = knownOf(models);
    before.anthropic = before.anthropic.filter((id) => id !== manualId);
    const decision = decideNewModels({
      record: { version: 1, revision: 10, known: before },
      revision: 11,
      catalogue: models,
      automaticKinds: everyKindAutomatic,
    });
    expect(decision.announce).toEqual([]);
    expect(decision.record?.known.anthropic).toContain(manualId);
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
