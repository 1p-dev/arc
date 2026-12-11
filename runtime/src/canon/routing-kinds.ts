import { isProviderExtensionInstalled } from "./provider-extension-installed.js";

/**
 * Canon fact: the kinds of use Player One chooses a model, a provider or an
 * account for by itself, and what the pages call each (routing experience,
 * section 05, 2026-11-14).
 *
 * ONE list. Before it there were four, none complete: the router's chat kind,
 * the kind resolver's `LISTED_KINDS`, the providers' offer kinds and the
 * purposes' twelve. The rule asks it ({@link resolveRowRoutability},
 * {@link resolveAccountRoutability} both take a kind), an account's place is
 * stored for each of them, and a model's switch is stored under one.
 *
 * The ids are the ones the kind resolver and its stores already use:
 *
 *   - `chat` is the one resolver of its own (`resolveRoute`);
 *   - `judgement` is Decisions, `embedding` is Memory search, `live-voice` is
 *     Live calls;
 *   - `spoken-replies` is named for the use, since `speech` is the voice model
 *     each provider speaks with;
 *   - `pdf-reading` is a kind of its own from 4.0.29: the PDF tool chose by its
 *     own chain before.
 *
 * Every kind but chat is chosen by the kind resolver
 * (`agents/routing/kind-resolver.ts`, whose `LISTED_KINDS` is pinned to this
 * list by `routing-kinds.test.ts`). The UI keeps a copy of the ids and the
 * words in `ui/src/lib/` pinned by a parity test of the lane that draws it.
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
  // A call's lists (voice routing plan, section 02; agreed with the sweep lane, 2026-11-16): the streaming
  // transcribers a chained call listens with, and the speech-to-speech models a realtime call runs on. Every step of a
  // call passes its account's Live calls use, so neither is an account use of its own (`accountUseOf`).
  "call-listening",
  "realtime",
  "embedding",
] as const;
export type RoutingKind = (typeof ROUTING_KINDS)[number];

export function isRoutingKind(value: unknown): value is RoutingKind {
  return typeof value === "string" && (ROUTING_KINDS as readonly string[]).includes(value);
}

/** The words the pages, the tools and the cards use for each kind. */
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
  embedding: "Memory search",
};

/**
 * What an outsider loses on an account whose "Other people's use" is off, as one phrase ("chat, decisions or web
 * search"): the kinds given, in the canon's order, each in its own label (`ROUTING_KIND_LABELS`) lowercased at the
 * start, so the caption and the notice say exactly what the Used for rows show. Frank, 7 Dec 2026 08:43, "enforce it
 * fully", and the lead's 11:51 rule: name the kinds the account serves, never a fixed list.
 * A call's listening and realtime are its Live calls use (`accountUseOf`), so they read as Live calls.
 * Unknown kinds are dropped (the list may come from a stored record). Undefined when none is left.
 */
export function outsideLossWords(kinds: readonly string[]): string | undefined {
  const given = new Set(kinds.map((kind) => (isRoutingKind(kind) ? accountUseOf(kind) : kind)));
  const words: string[] = [];
  for (const kind of ROUTING_KINDS) {
    const label = ROUTING_KIND_LABELS[kind];
    const word = label.charAt(0).toLowerCase() + label.slice(1);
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
 * The kind whose use an account keeps for a kind's rows: its own, or, for a call's lists, Live calls. An account has
 * three voice uses, Transcription, Spoken replies and Live calls (voice routing plan, section 02, "Permission stays on
 * the account"), and every step of a call, listening, speaking or conversing, passes the account's Live calls use. So
 * an account's place and the operator's yes are read and written under the use's kind, never under `call-listening`
 * or `realtime`, and no surface offers those two as uses.
 */
const KIND_ACCOUNT_USE: Readonly<Partial<Record<RoutingKind, RoutingKind>>> = {
  "call-listening": "live-voice",
  realtime: "live-voice",
};

export function accountUseOf(kind: RoutingKind): RoutingKind {
  return KIND_ACCOUNT_USE[kind] ?? kind;
}

/** The kinds an account has a use for: every kind whose use is its own, in the list's order. */
export const ACCOUNT_USE_KINDS: readonly RoutingKind[] = ROUTING_KINDS.filter((kind) => accountUseOf(kind) === kind);

/**
 * The kinds a subscription's sign-in serves: it runs what chat runs, so it
 * describes images and reads PDFs, and makes images where an adapter signs in
 * with it (`signInServesImageGeneration`). It serves no decision, search,
 * video, speech, call or embedding kind: those need a key (the provider access
 * seam answers `needs-api-key` for a sign-in).
 */
export const SIGN_IN_KINDS: readonly RoutingKind[] = ["chat", "image-description", "pdf-reading"];

/** The providers whose sign-in makes images (ChatGPT's Codex adapter,
 * `extensions/openai/codex-image-generation-provider.ts`, `auth: "sign-in"`).
 * A sign-in of any other provider does not serve image generation.
 */
export const SIGN_IN_IMAGE_GENERATION_PROVIDERS: readonly string[] = ["openai-codex"];

export function signInServesImageGeneration(provider: string): boolean {
  const normalized = provider.trim().toLowerCase();
  return SIGN_IN_IMAGE_GENERATION_PROVIDERS.includes(normalized) && isProviderExtensionInstalled(normalized, "oauth");
}

/**
 * Built-in providers whose chat models are not curated in `catalog/models/*.jsonc`
 * (`curated: false` in `agents/providers/known-providers.ts`, pinned equal by
 * `known-providers.test.ts`): their chat models come from live `/models` discovery
 * while their catalogue file may still carry curated non-chat blocks (e.g. Groq's
 * transcription block).
 */
export const LIVE_DISCOVERED_CHAT_PROVIDER_IDS: ReadonlySet<string> = new Set(["groq"]);

export function isLiveDiscoveredChatProvider(provider: string): boolean {
  const normalized = provider.trim().toLowerCase();
  return normalized.length > 0 && LIVE_DISCOVERED_CHAT_PROVIDER_IDS.has(normalized);
}
