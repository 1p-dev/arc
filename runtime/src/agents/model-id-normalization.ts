// A provider's model id spellings are catalogue data: each row lists the other
// ids that name it (`otherIds`), and curatedCanonicalModelId answers the row id
// for any of them. These two keep their names for their importers (the Google
// and xAI extensions, the provider-model normalisers, the pricing cache).
import { curatedCanonicalModelId } from "../catalog/curated-models.js";

/** A Google model id as the catalogue spells it: a row's own id for one of its other ids, else the id unchanged. */
export function normalizeGoogleModelId(id: string): string {
  return curatedCanonicalModelId("google", id);
}

/** An xAI model id as the catalogue spells it: a row's own id for one of its other ids, else the id unchanged. */
export function normalizeXaiModelId(id: string): string {
  return curatedCanonicalModelId("xai", id);
}
