import { canonicalModelKey } from "../agents/model-key.js";
import { isTurnedOffForKind } from "../agents/routing/kind-sources.js";
import { readOperatorIgnoredModelKeys } from "../agents/routing/store.js";
import { embeddingAdapter, embeddingCatalogueProvider, embeddingModelToSend } from "./catalogue.js";

/**
 * Whether the operator took an embedding model out of use: turned off for Memory search ("Turn off for memory search"
 * on its row), or ignored, which holds for every use. Either is the last word: the model embeds nothing, for the list,
 * a call or an index that is built on it. Both can hold at once, and undoing one leaves the other.
 */

/** What keeps a model from embedding: its switch for Memory search, the operator's ignore, or both. */
export type EmbeddingModelOff = "turned-off" | "ignored" | "turned-off-and-ignored";

/** A model as a binding names it: its provider in the adapter's spelling or the catalogue's. */
type NamedModel = { provider: string; model: string };

/** Every key the model's row can have: either spelling of its provider, with its own id and the id it is sent as. */
export function embeddingRowKeys({ provider, model }: NamedModel): string[] {
  const providers = [provider, embeddingAdapter(provider)?.id ?? provider, embeddingCatalogueProvider(provider)];
  const models = [model, embeddingModelToSend(provider, model)];
  return [...new Set(providers.flatMap((id) => models.map((name) => canonicalModelKey(`${id}/${name}`))))];
}

/** Which of the two keeps the model from embedding, or undefined when neither does. */
export function embeddingModelOff(model: NamedModel): EmbeddingModelOff | undefined {
  const keys = embeddingRowKeys(model);
  const turnedOff = keys.some((key) => isTurnedOffForKind("embedding", key));
  const ignoredKeys = new Set([...readOperatorIgnoredModelKeys()].map((key) => key.toLowerCase()));
  const ignored = keys.some((key) => ignoredKeys.has(key.toLowerCase()));
  return turnedOff ? (ignored ? "turned-off-and-ignored" : "turned-off") : ignored ? "ignored" : undefined;
}
