import type { RoutingKind } from "../canon/routing-kinds.js";
import type { ModelKind } from "../catalog/catalogue-format.js";
import { currentCatalogue } from "../catalog/catalogue-holder.js";
import {
  curatedImageModelIdsForProvider,
  curatedJudgementOfferedModelIdsForProvider,
  curatedKindModels,
  curatedRowsForProvider,
  isCuratedChatUnsupported,
  isCuratedManualOnly,
} from "../catalog/curated-models.js";

/**
 * What the catalogue in hand offers, model by model, for the new-models notice
 * (new-models-notice.ts): each provider's models, each with its name and the
 * routing kinds it can serve. A chat row serves chat, describing images when it
 * takes images, and reading PDFs when it takes a document or an image, as
 * `curatedProviderRoutingKinds` (catalog/provider-offers.ts) reads a provider;
 * an image generator, a decision model and the rows of each kind's own block
 * serve that kind. Read at call time, so a refreshed catalogue shows at once.
 *
 * A model Player One never picks by itself serves no kind here, so the notice
 * records it and never names it: a `manualOnly` row (picked only by name, the
 * same test routing makes), and a row in the provider's file that this build
 * does not show (its `minRuntimeVersion` is above the running version). The
 * gated row is listed all the same, so it is known from the revision that
 * brings it, and the upgrade that later shows it brings no notice.
 */

/** A model in the catalogue in hand; no kinds when Player One never picks it by itself. */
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
    out.set(entry.id, providerModels(entry.id, entry.bytes));
  }
  return out;
}

function providerModels(provider: string, bytes: string): CatalogueModel[] {
  const byId = new Map<string, CatalogueModel>();
  const add = (id: string, name: string | undefined, kind: RoutingKind) => {
    const model = byId.get(id) ?? { id, name: name ?? id, kinds: [] };
    if (!isCuratedManualOnly(provider, id) && !model.kinds.includes(kind)) {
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
  for (const row of fileRows(bytes)) {
    if (!byId.has(row.id)) {
      byId.set(row.id, { id: row.id, name: row.name ?? row.id, kinds: [] });
    }
  }
  return [...byId.values()];
}

/**
 * Every row a provider file lists, its chat rows and each kind block's, read from the file's own bytes: rows this
 * build drops for their `minRuntimeVersion` included. A file that does not parse lists none.
 */
function fileRows(bytes: string): Array<{ id: string; name?: string }> {
  let file: unknown;
  try {
    file = JSON.parse(bytes);
  } catch {
    return [];
  }
  const out: Array<{ id: string; name?: string }> = [];
  const take = (list: unknown) => {
    for (const row of Array.isArray(list) ? (list as unknown[]) : []) {
      const fields = row && typeof row === "object" ? (row as Record<string, unknown>) : undefined;
      if (typeof fields?.id === "string") {
        out.push({ id: fields.id, ...(typeof fields.name === "string" ? { name: fields.name } : {}) });
      }
    }
  };
  const fields = file && typeof file === "object" ? (file as Record<string, unknown>) : {};
  take(fields.models);
  for (const block of Object.keys(BLOCK_KINDS)) {
    const value = fields[block];
    take(value && typeof value === "object" ? (value as Record<string, unknown>).models : undefined);
  }
  return out;
}
