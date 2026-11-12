import {
  curatedDefaultFor,
  curatedProviderFileId,
  curatedImageModelIdsForProvider,
  curatedJudgementOfferedModelIdsForProvider,
  curatedKindModels,
  curatedRowsForProvider,
  isCuratedChatUnsupported,
} from "./curated-models.js";

/**
 * What a provider offers, by kind of model, read from its catalogue file: the
 * Providers page shows it on each provider's card, so an operator sees that one
 * connection brings every kind it lists (plan one-provider-connection: "if you
 * add a provider it should add whatever models it supports").
 *
 * The ids are the `models` tool's kinds (agents/tools/models-kinds.ts), so the
 * page, the tool and the admin model pages name a kind one way. The UI keeps a
 * copy for its labels (ui/src/lib/provider-kinds.ts), pinned by
 * provider-offers.ui-parity.test.ts. Order is the order the page lists them.
 */
export const PROVIDER_OFFER_KINDS = [
  "chat",
  "image-generation",
  "embedding",
  "judgement",
  "web-search",
  "speech",
  "transcription",
  "realtime-voice",
] as const;
export type ProviderOfferKind = (typeof PROVIDER_OFFER_KINDS)[number];

/** Whether the provider's catalogue file offers models of `kind`, by the readers each kind's own users read. */
function offers(provider: string, kind: ProviderOfferKind): boolean {
  switch (kind) {
    case "chat":
      // A row chat can dispatch: an image generator or a decision model is graded out of chat.
      return curatedRowsForProvider(provider).some((row) => row.api && !isCuratedChatUnsupported(provider, row.id));
    case "image-generation":
      return curatedImageModelIdsForProvider(provider).length > 0;
    case "judgement":
      return curatedJudgementOfferedModelIdsForProvider(provider).length > 0;
    case "web-search":
      // A grounded search by a chat row, or a search product of its own (the `search` block: Brave's, Kimi's).
      return (
        curatedDefaultFor(provider, "web-search") !== undefined || curatedKindModels("search", provider).length > 0
      );
    case "embedding":
      return curatedKindModels("embedding", provider).length > 0;
    case "speech":
      return curatedKindModels("speech", provider).length > 0;
    case "transcription":
      return curatedKindModels("transcription", provider).length > 0;
    case "realtime-voice":
      return curatedKindModels("realtime", provider).length > 0;
  }
}

/**
 * The kinds of model `provider`'s catalogue file offers, in the page's order.
 * The file is found as the account notes find it, so an account stored under
 * an older spelling (`kimi-coding`) lists its provider's kinds. Empty for a
 * provider the catalogue has no file for (a custom endpoint). Read when asked,
 * so a refreshed catalogue shows on the next read.
 */
export function curatedProviderOffers(provider: string): ProviderOfferKind[] {
  const id = provider.trim() ? curatedProviderFileId(provider) : undefined;
  return id ? PROVIDER_OFFER_KINDS.filter((kind) => offers(id, kind)) : [];
}
