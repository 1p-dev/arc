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
  embedding: "Memory search",
};

/**
 * The kinds a subscription's sign-in serves: it runs what chat runs, so it
 * describes images and reads PDFs, and makes images where an adapter signs in
 * with it (`signInServesImageGeneration`). It serves no decision, search,
 * video, speech, call or memory kind: those need a key (the provider access
 * seam answers `needs-api-key` for a sign-in).
 */
export const SIGN_IN_KINDS: readonly RoutingKind[] = ["chat", "image-description", "pdf-reading"];

/**
 * The providers whose sign-in makes images (ChatGPT's Codex adapter,
 * `extensions/openai/codex-image-generation-provider.ts`, `auth: "sign-in"`).
 * A sign-in of any other provider does not serve image generation.
 */
export const SIGN_IN_IMAGE_GENERATION_PROVIDERS: readonly string[] = ["openai-codex"];

export function signInServesImageGeneration(provider: string): boolean {
  return SIGN_IN_IMAGE_GENERATION_PROVIDERS.includes(provider.trim().toLowerCase());
}
