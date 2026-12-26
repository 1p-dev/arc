import { buildPublishedCatalogue } from "../../src/catalog/catalogue-format.js";
import {
  buildCatalogueSnapshot,
  catalogueSourceDir,
  readCatalogueSources,
  replaceCatalogue,
} from "../../src/catalog/catalogue-holder.js";
import { DEFAULT_MODEL_MOVE } from "../../src/gateway/default-model-move.js";

type Row = Record<string, unknown> & { id: string; effort: Record<string, unknown> };

/**
 * This build's catalogue with the newer model of the move recommended in place of the older one and starting at
 * `effort`, whichever of the two the shipped rows recommend.
 */
export function recommendMovedModel(opts: { recommended?: string; effort?: string; description?: string } = {}): void {
  const { maker, from, to } = DEFAULT_MODEL_MOVE;
  const { index, files } = readCatalogueSources(catalogueSourceDir());
  const file = structuredClone(files.get(maker)) as { models: Row[] };
  for (const row of file.models) {
    delete row.recommended;
    delete row.defaultFrom;
    if (row.id === (opts.recommended ?? to)) {
      row.recommended = true;
    }
    if (row.id === from) {
      row.effort = { ...row.effort, default: "high" };
    }
    if (row.id === to) {
      row.effort = { ...row.effort, default: opts.effort ?? "medium" };
      if (opts.description !== undefined) {
        row.description = opts.description;
      }
    }
  }
  const published = buildPublishedCatalogue(index, new Map([...files, [maker, file as never]]));
  const snapshot = buildCatalogueSnapshot({
    index: published.index,
    indexBytes: published.indexBytes,
    files: new Map(published.providers.map((provider) => [provider.id, provider.bytes])),
    origin: "bundled",
  });
  if (!snapshot.ok) {
    throw new Error(snapshot.errors.join("\n"));
  }
  replaceCatalogue(snapshot.value);
}
