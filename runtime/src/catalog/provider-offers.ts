import { isMachineSignInProvider } from "../canon/machine-sign-in.js";
import {
  ACCOUNT_USE_KINDS,
  isLiveDiscoveredChatProvider,
  type RoutingKind,
  SIGN_IN_KINDS,
  signInServesImageGeneration,
} from "../canon/routing-kinds.js";
import { VOICE_CALL_PROVIDERS } from "../canon/voice-speech-models.js";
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
 * Accounts page shows it on each provider's card, so an operator sees that one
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
      // Built-in providers with `curated: false` (e.g. Groq) discover chat models live from
      // `/models` even though their catalogue file keeps `models: []` alongside non-chat blocks.
      return (
        isLiveDiscoveredChatProvider(provider) ||
        curatedRowsForProvider(provider).some((row) => row.api && !isCuratedChatUnsupported(provider, row.id))
      );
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

/**
 * The routing kinds (canon `routing-kinds.ts`) a provider's catalogue file
 * serves, in the canon's order: the provider offers above, named as the kind
 * resolver names them, and the three kinds that run on a chat model, which no
 * offer lists: describing an image (a chat row that takes images), describing
 * a video (the file's marked default) and reading a PDF (a chat row that takes
 * a document or an image, the PDF tool's extraction). Empty for a provider the
 * catalogue has no file for.
 */
export function curatedProviderRoutingKinds(provider: string): RoutingKind[] {
  const id = provider.trim() ? curatedProviderFileId(provider) : undefined;
  if (!id) {
    return [];
  }
  const offered = new Set<ProviderOfferKind>(PROVIDER_OFFER_KINDS.filter((kind) => offers(id, kind)));
  const dispatchable = curatedRowsForProvider(id).filter((row) => row.api && !isCuratedChatUnsupported(id, row.id));
  const served = new Set<RoutingKind>();
  if (offered.has("chat")) {
    served.add("chat");
  }
  if (offered.has("judgement")) {
    served.add("judgement");
  }
  if (offered.has("web-search")) {
    served.add("web-search");
  }
  if (offered.has("image-generation")) {
    served.add("image-generation");
  }
  if (offered.has("transcription")) {
    served.add("transcription");
  }
  if (offered.has("speech")) {
    served.add("spoken-replies");
  }
  // A live call is a pipeline: the voice-bot listens, thinks and speaks on providers' connections, so a provider the call
  // can be built on serves live calls when it serves ANY part of one, whether or not its catalogue file has a
  // `realtime` block (ElevenLabs speaks and listens in a call, and has none). Otherwise a key it holds has no place for
  // live calls, can never be kept out of them, and a call the list starts on it bills it by itself.
  if (offered.has("realtime-voice") || VOICE_CALL_PROVIDERS.includes(id)) {
    served.add("live-voice");
  }
  if (offered.has("embedding")) {
    served.add("embedding");
  }
  if (dispatchable.some((row) => row.input.includes("image"))) {
    served.add("image-description");
  }
  if (curatedDefaultFor(id, "video-description") !== undefined) {
    served.add("video-description");
  }
  if (dispatchable.some((row) => row.input.includes("document") || row.input.includes("image"))) {
    served.add("pdf-reading");
  }
  // An account's uses only: a call's lists are its Live calls use (canon `accountUseOf`), never a use of their own.
  return ACCOUNT_USE_KINDS.filter((kind) => served.has(kind));
}

/**
 * The kinds a key on a provider the catalogue has no file for (a custom
 * endpoint) serves: chat, and making images, since a custom connection that
 * speaks the OpenAI Images API gets an image adapter of its own
 * (image-generation/openai-compatible-provider.ts), as a plugin's provider may.
 * Its key is placed for the kind when it is added, so it is kept out where a
 * plan makes images, as every other key is.
 */
const CUSTOM_ENDPOINT_KEY_KINDS: readonly RoutingKind[] = ["chat", "image-generation"];

/**
 * The kinds Arc can dispatch through a router connection (chat, chat-backed
 * vision and PDF reading, and image generation where the upstream offers it).
 * Non-chat dedicated endpoints (embeddings, voice, search, decisions) are not
 * dispatched through a router's chat/images surface.
 */
const ROUTER_DISPATCHABLE_KINDS: ReadonlySet<RoutingKind> = new Set([
  "chat",
  "image-generation",
  "image-description",
  "pdf-reading",
]);

/**
 * Map a router-derived account's credential type (`claude`, `antigravity`,
 * `codex`, `gemini`, `xai`, `kimi`, ...) to its curated catalogue provider id,
 * or undefined for generic OpenAI-compatible/unmapped accounts.
 */
export function routerAccountCatalogueProviderId(type: string | undefined): string | undefined {
  const kind = type?.trim().toLowerCase();
  if (!kind) {
    return undefined;
  }
  if (kind === "claude" || kind.startsWith("claude-") || kind === "anthropic" || kind.startsWith("anthropic-")) {
    return "anthropic";
  }
  if (kind === "codex" || kind.startsWith("codex-") || kind === "openai-codex") {
    return "openai-codex";
  }
  if (kind === "openai") {
    return "openai";
  }
  if (
    kind === "antigravity" ||
    kind === "gemini" ||
    kind.startsWith("gemini-") ||
    kind === "vertex" ||
    kind.startsWith("vertex-") ||
    kind === "google" ||
    kind.startsWith("google-")
  ) {
    return "google";
  }
  if (kind === "xai" || kind.startsWith("xai-") || kind === "grok" || kind.startsWith("grok-")) {
    return "xai";
  }
  if (kind === "kimi" || kind.startsWith("kimi-") || kind.startsWith("kimi_")) {
    return "kimi-coding";
  }
  return undefined;
}

/**
 * The kinds ONE account behind a router serves, determined from its upstream
 * service and credential type rather than the custom-endpoint fallback:
 * Claude and Antigravity sign-ins serve chat, describing images and reading
 * PDFs (never Making images); Codex sign-ins also serve Making images.
 */
export function kindsServedByRouterAccount(params: { type: string | undefined; signIn: boolean }): RoutingKind[] {
  const upstream = routerAccountCatalogueProviderId(params.type);
  if (!upstream) {
    return params.signIn ? ["chat"] : [...CUSTOM_ENDPOINT_KEY_KINDS];
  }
  return kindsServedByAccount({ provider: upstream, signIn: params.signIn }).filter((kind) =>
    ROUTER_DISPATCHABLE_KINDS.has(kind),
  );
}

/**
 * The kinds ONE account serves: a key serves every kind its provider offers; a
 * sign-in (an OAuth or token credential) serves chat and what runs as chat
 * does, describing images and reading PDFs, and making images where an adapter
 * signs in with it (ChatGPT's). The one answer the placement at add time, the
 * Used for panel and the tools read; the Accounts page restated it and was
 * wrong for making and describing images.
 */
export function kindsServedByAccount(params: { provider: string; signIn: boolean }): RoutingKind[] {
  // A sign-in held on a computer (canon `machine-sign-in.ts`) serves no kind: an unknown provider would read as a
  // custom endpoint that serves chat, so it is named here before that rule.
  if (isMachineSignInProvider(params.provider.trim().toLowerCase())) {
    return [];
  }
  const offered = curatedProviderRoutingKinds(params.provider);
  if (!params.signIn) {
    return offered.length > 0 ? offered : [...CUSTOM_ENDPOINT_KEY_KINDS];
  }
  const kinds = new Set<RoutingKind>(
    offered.length > 0 ? offered.filter((kind) => SIGN_IN_KINDS.includes(kind)) : ["chat"],
  );
  if (signInServesImageGeneration(params.provider)) {
    kinds.add("image-generation");
  }
  return ACCOUNT_USE_KINDS.filter((kind) => kinds.has(kind));
}
