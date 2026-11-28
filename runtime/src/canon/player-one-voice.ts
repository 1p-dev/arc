/**
 * Canon fact: Player One Voice, the platform's own voice-only provider.
 *
 * An installation given `GROQ_API_KEY` carries the platform's key for voice.
 * It used to sit in the operator's auth-profile store as a `groq` account
 * (`groq:easy-infrastructure`), where every chat reader had to remember to skip
 * it, and `auth-profiles/order.ts` kept it as a last-resort account for Groq
 * chat: an explicit `groq/<model>` pick, and the raw protocol proxy, ran
 * customer chat on the platform's key (#764's "mechanism still owed").
 *
 * Now the key belongs to a provider of its own, `player-one-voice`, shown as "Player One
 * Voice" with the label "Included" (renamed from "Player One Provider", 2026-11-28). It serves the
 * voice purposes below and nothing else: no chat model, no pick, no fallback,
 * no router selection, no proxy, no models-tool set. It is not `groq`, so no
 * Groq reader meets it; the chat surfaces that could still be handed its id
 * refuse it through `isVoiceOnlyProvider`:
 *   - the chat model resolver (`pi-embedded-runner/model.ts`),
 *   - a model an operator or agent picks (`resolveAllowedModelRef`: session
 *     patches, the models tool, cron),
 *   - a routing chain entry or the provider order at the zod write boundary
 *     (`zod-schema.model-routing.ts`, which also covers `modelPicks`),
 *   - the raw protocol proxy (`protocol-proxy-inference.ts`).
 * The platform key itself is never a provider API key taken from the process
 * environment either (`isPlatformCredentialEnvironmentKey`, read by both env
 * lookups), which is what closes the `groq/<model>` hole once the key has left
 * the `groq` provider.
 *
 * Its transcription model is the model catalogue's (`player-one-voice`'s
 * `transcription` default, read when a clip is transcribed); the upstream it
 * calls is Groq's OpenAI-compatible speech-to-text endpoint.
 *
 * The UI holds no copy of the name or the label: `models.purposes` sends both
 * with the provider (`gateway/server-methods/model-purposes.ts`).
 *
 * The Accounts page never offers it: `providers.available` leaves it out and
 * `providers.set` / `providers.connect` refuse it, because the platform links
 * it at boot (`vault/managed-infrastructure-credentials.ts`).
 */

/** The provider id: the auth profile's provider, the media provider's id and the vault integration's. */
export const PLAYER_ONE_VOICE_PROVIDER_ID = "player-one-voice";

/** The one auth profile the platform key is linked as. */
export const PLAYER_ONE_VOICE_PROFILE_ID = `${PLAYER_ONE_VOICE_PROVIDER_ID}:platform`;

/** What the operator sees it called. */
export const PLAYER_ONE_VOICE_DISPLAY_NAME = "Player One Voice";

/** The small label beside the name: the platform supplies it, the operator connects nothing. */
export const PLAYER_ONE_VOICE_LABEL = "Included";

/** The only purposes it serves. */
export const PLAYER_ONE_VOICE_PURPOSES = ["transcription"] as const;

/** Groq's OpenAI-compatible speech-to-text endpoint, which the platform key is for. */
export const PLAYER_ONE_VOICE_UPSTREAM_BASE_URL = "https://api.groq.com/openai/v1";

/** Is this provider id a voice-only provider, which no chat surface may use? */
export function isVoiceOnlyProvider(provider: string | undefined | null): boolean {
  return (
    typeof provider === "string" &&
    provider
      .trim()
      .toLowerCase()
      .replace(/[\s_]+/g, "-") === PLAYER_ONE_VOICE_PROVIDER_ID
  );
}

/** The provider of a `provider/model` ref or chain entry, or undefined for a bare id. */
export function providerOfModelRef(ref: string): string | undefined {
  const slash = ref.indexOf("/");
  return slash > 0 ? ref.slice(0, slash).trim() : undefined;
}

/** The refusal a chat surface gives for a voice-only provider. */
export function voiceOnlyProviderRefusal(provider: string): string {
  return `${provider} is ${PLAYER_ONE_VOICE_DISPLAY_NAME}, which only transcribes voice; it cannot serve chat, a pick, a fallback or the proxy.`;
}
