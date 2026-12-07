/**
 * What a provider offers, by kind of model: the kinds its catalogue file
 * lists, sent by the runtime on each `providers.available` row (`kinds`) and
 * each `onboard.status` row (`catalogueKinds`). The Accounts page shows them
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
 * The kinds Player One chooses a model, a provider or an account for by itself,
 * in the canon's order, and what the pages call each (routing experience,
 * section 05, "The words"). A copy of the runtime's ROUTING_KINDS and
 * ROUTING_KIND_LABELS (runtime/src/canon/routing-kinds.ts), pinned by its
 * ui-parity test. An account's Used for panel and the last step of adding it
 * name each kind with these words; which kinds an account serves is the
 * runtime's answer (`providers.usedFor`), never worked out here.
 */
export const ROUTING_KINDS = [
  "chat",
  "judgement",
  "web-search",
  "image-generation",
  "image-description",
  "video-description",
  "pdf-reading",
  "transcription",
  "spoken-replies",
  "live-voice",
  "call-listening",
  "realtime",
  "embedding",
] as const;
export type RoutingKind = (typeof ROUTING_KINDS)[number];

export function isRoutingKind(value: unknown): value is RoutingKind {
  return typeof value === "string" && (ROUTING_KINDS as readonly string[]).includes(value);
}

export const ROUTING_KIND_LABELS: Readonly<Record<RoutingKind, string>> = {
  chat: "Chat",
  judgement: "Decisions",
  "web-search": "Web search",
  "image-generation": "Making images",
  "image-description": "Describing images",
  "video-description": "Describing video",
  "pdf-reading": "Reading PDFs",
  transcription: "Transcription",
  "spoken-replies": "Spoken replies",
  "live-voice": "Live calls",
  "call-listening": "Listening on calls",
  realtime: "Realtime",
  embedding: "Embeddings",
};

/**
 * What an outsider loses on an account whose "Other people's use" is off, one phrase per kind, in a sentence's own
 * case ("no chat replies, decisions or web search"): A copy of the runtime's (runtime/src/canon/routing-kinds.ts), pinned by
 * account-routability.ui-parity.test.ts. Frank, 7 Dec 2026 08:43, "enforce it fully", and the lead's
 * 11:51 rule that the words name exactly the kinds the account serves, never a fixed sentence. A call's listening
 * and its realtime conversation are its Live calls use, so all three read "live calls". Memory lookup is the
 * embedding kind's work.
 */
export const ROUTING_KIND_OUTSIDE_WORDS: Readonly<Record<RoutingKind, string>> = {
  chat: "chat replies",
  judgement: "decisions",
  "web-search": "web search",
  "image-generation": "image making",
  "image-description": "describing images",
  "video-description": "describing video",
  "pdf-reading": "reading PDFs",
  transcription: "transcription",
  "spoken-replies": "spoken replies",
  "live-voice": "live calls",
  "call-listening": "live calls",
  realtime: "live calls",
  embedding: "memory lookup",
};

/**
 * "chat replies, decisions or web search": the kinds given, in the canon's order, each phrase once, joined with "or"
 * for a sentence that reads "no …". Unknown kinds are dropped (the list may come from a stored record). Undefined when
 * none is left, so the caller says the sentence without a list.
 */
export function outsideLossWords(kinds: readonly string[]): string | undefined {
  const given = new Set(kinds);
  const words: string[] = [];
  for (const kind of ROUTING_KINDS) {
    const word = ROUTING_KIND_OUTSIDE_WORDS[kind];
    if (given.has(kind) && !words.includes(word)) {
      words.push(word);
    }
  }
  if (words.length <= 1) {
    return words[0];
  }
  return `${words.slice(0, -1).join(", ")} or ${words[words.length - 1]}`;
}

/**
 * Where each kind's order is set: its page (the site map of section 05). The
 * Accounts page links a kind's row there; it edits neither the order nor a
 * single model itself.
 */
export const ROUTING_KIND_PAGES: Readonly<Record<RoutingKind, string>> = {
  chat: "/admin/models",
  judgement: "/admin/decision-models",
  "web-search": "/admin/models/web-search",
  "image-generation": "/admin/images",
  "image-description": "/admin/images/vision",
  "video-description": "/admin/images/vision",
  "pdf-reading": "/admin/images/vision",
  transcription: "/admin/voice/transcription",
  "spoken-replies": "/admin/voice",
  "live-voice": "/admin/voice/calls",
  // A call's lists are no account use (the runtime's `accountUseOf`), so no account row links them; their pages.
  "call-listening": "/admin/voice/transcription",
  realtime: "/admin/voice/calls",
  embedding: "/admin/embedding-models",
};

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

/** The line a card shows, "Offers: Chat · Embeddings · Web search", or undefined when the provider lists none. */
export function providerOffersLine(kinds: readonly ProviderOfferKind[]): string | undefined {
  return kinds.length > 0 ? `Offers: ${kinds.map((kind) => PROVIDER_OFFER_KIND_LABELS[kind]).join(" · ")}` : undefined;
}
