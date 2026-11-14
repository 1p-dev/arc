import type { RoutingKind } from "../canon/routing-kinds.js";
import { currentCatalogue } from "../catalog/catalogue-holder.js";
import type { ModelKind } from "../catalog/catalogue-format.js";
import {
  curatedImageModelIdsForProvider,
  curatedJudgementOfferedModelIdsForProvider,
  curatedKindModels,
  curatedRowsForProvider,
  isCuratedChatUnsupported,
} from "../catalog/curated-models.js";

/**
 * What the catalogue in hand offers, model by model, for the new-models notice
 * (new-models-notice.ts): each provider's models, each with its name and the
 * routing kinds it can serve. A chat row serves chat, describing images when it
 * takes images, and reading PDFs when it takes a document or an image, as
 * `curatedProviderRoutingKinds` (catalog/provider-offers.ts) reads a provider;
 * an image generator, a decision model and the rows of each kind's own block
 * serve that kind. Read at call time, so a refreshed catalogue shows at once.
 */

export type CatalogueModel = { id: string; name: string; kinds: RoutingKind[] };

/** The routing kind each block of other kinds serves. */
const BLOCK_KINDS: Readonly<Record<ModelKind, RoutingKind>> = {
  speech: "spoken-replies",
  transcription: "transcription",
  realtime: "live-voice",
  embedding: "embedding",
  search: "web-search",
};

/** Every provider the catalogue in hand has a file for, with its models and the kinds each serves. */
export function catalogueModelsByProvider(): Map<string, CatalogueModel[]> {
  const out = new Map<string, CatalogueModel[]>();
  for (const entry of currentCatalogue().providers) {
    out.set(entry.id, providerModels(entry.id));
  }
  return out;
}

function providerModels(provider: string): CatalogueModel[] {
  const byId = new Map<string, CatalogueModel>();
  const add = (id: string, name: string | undefined, kind: RoutingKind) => {
    const model = byId.get(id) ?? { id, name: name ?? id, kinds: [] };
    if (!model.kinds.includes(kind)) {
      model.kinds.push(kind);
    }
    byId.set(id, model);
  };
  const names = new Map<string, string>();
  for (const row of curatedRowsForProvider(provider)) {
    names.set(row.id, row.name);
    if (!row.api || isCuratedChatUnsupported(provider, row.id)) {
      continue;
    }
    add(row.id, row.name, "chat");
    if (row.input.includes("image")) {
      add(row.id, row.name, "image-description");
    }
    if (row.input.includes("image") || row.input.includes("document")) {
      add(row.id, row.name, "pdf-reading");
    }
  }
  for (const id of curatedImageModelIdsForProvider(provider)) {
    add(id, names.get(id), "image-generation");
  }
  for (const id of curatedJudgementOfferedModelIdsForProvider(provider)) {
    add(id, names.get(id), "judgement");
  }
  for (const [block, kind] of Object.entries(BLOCK_KINDS) as Array<[ModelKind, RoutingKind]>) {
    for (const row of curatedKindModels(block, provider)) {
      add(row.id, row.name, kind);
    }
  }
  return [...byId.values()];
}
