/**
 * What a provider offers, by kind of model: the kinds its catalogue file
 * lists, sent by the runtime on each `providers.available` row (`kinds`) and
 * each `onboard.status` row (`catalogueKinds`). The Providers page shows them
 * on each card, so an operator sees that connecting the provider once brings
 * every kind it lists.
 *
 * A copy of the runtime's PROVIDER_OFFER_KINDS
 * (runtime/src/catalog/provider-offers.ts), pinned by its ui-parity test. This
 * module imports nothing, so that test can load it.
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

/**
 * The kinds whose automatic choice reads an account's place (routable or not).
 * A copy of the runtime's ROUTABLE_KINDS (runtime/src/canon/account-routability.ts),
 * pinned by its ui-parity test. A kind joins it with its phase of the routable
 * model lists plan; chat is the first.
 */
export const ROUTABLE_KINDS = ["chat"] as const;

/** Each kind as the card names it, in the words the admin model pages use. */
export const PROVIDER_OFFER_KIND_LABELS: Record<ProviderOfferKind, string> = {
  chat: "Chat",
  "image-generation": "Images",
  embedding: "Embeddings",
  judgement: "Decisions",
  "web-search": "Web search",
  speech: "Speech",
  transcription: "Transcription",
  "realtime-voice": "Live voice",
};

function isProviderOfferKind(value: unknown): value is ProviderOfferKind {
  return typeof value === "string" && (PROVIDER_OFFER_KINDS as readonly string[]).includes(value);
}

/** The kinds a wire row names, in the page's order, once each; a kind this build has no label for is left out. */
export function parseProviderOfferKinds(value: unknown): ProviderOfferKind[] {
  if (!Array.isArray(value)) return [];
  const named = new Set(value.filter(isProviderOfferKind));
  return PROVIDER_OFFER_KINDS.filter((kind) => named.has(kind));
}

/**
 * The kinds one account serves: a subscription sign-in (an OAuth or token
 * credential) serves chat on its plan, and every other kind is reached through
 * the provider's API key (the runtime's provider access seam answers
 * `needs-api-key` for a sign-in), so a sign-in lists chat alone.
 */
export function kindsServedByAccount(
  kinds: readonly ProviderOfferKind[],
  credential: string | undefined,
): ProviderOfferKind[] {
  return credential === "oauth" || credential === "token" ? kinds.filter((kind) => kind === "chat") : [...kinds];
}

/** The line a card shows, "Offers: Chat · Embeddings · Web search", or undefined when the provider lists none. */
export function providerOffersLine(kinds: readonly ProviderOfferKind[]): string | undefined {
  return kinds.length > 0 ? `Offers: ${kinds.map((kind) => PROVIDER_OFFER_KIND_LABELS[kind]).join(" · ")}` : undefined;
}
