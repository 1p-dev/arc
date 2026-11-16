import type { ListedKind } from "../agents/routing/kind-resolver.js";

/**
 * What a row of a voice list on Admin › Voice Models can be used for, by the
 * voice functions of the voice-routing plan: spoken replies, voice notes (and
 * recordings and audio attachments), a chained call's listening and speaking,
 * and Fast voice. Each list holds one capability, and a row names the
 * functions its provider or model serves with it, not only the one the list's
 * order decides: a Speech row's voice model is also what a call speaks with on
 * that provider, and a streaming Transcription row is what a call can listen
 * with on it (both picked on Live calls). So the free Microsoft voice reads
 * Spoken replies alone. A row no function can use is no row of its list (the
 * Transcription list holds only models that take a file, `transcribesFiles`),
 * so every row has at least one use.
 */
export const VOICE_USES = ["spoken-replies", "voice-notes", "calls-listening", "calls-speaking", "fast-voice"] as const;
export type VoiceUse = (typeof VOICE_USES)[number];

/** Which providers a call runs on (the canon's `VOICE_CALL_PROVIDERS`), and Fast voice's (`FAST_VOICE_PROVIDER`). */
export type VoiceCallProviders = {
  calls: readonly string[];
  fastVoice: readonly string[];
};

/**
 * The uses of one row of a voice list, in `VOICE_USES` order; undefined for a
 * list that is not a voice one. `streams` is a Transcription row's: the model
 * streams, so a call can listen with it.
 */
export function voiceListRowUses(
  kind: ListedKind,
  row: { provider: string; streams?: boolean },
  providers: VoiceCallProviders,
): VoiceUse[] | undefined {
  const onCalls = providers.calls.includes(row.provider);
  switch (kind) {
    case "spoken-replies":
      return onCalls ? ["spoken-replies", "calls-speaking"] : ["spoken-replies"];
    case "transcription":
      return onCalls && row.streams ? ["voice-notes", "calls-listening"] : ["voice-notes"];
    case "live-voice":
      return providers.fastVoice.includes(row.provider)
        ? ["calls-listening", "calls-speaking", "fast-voice"]
        : ["calls-listening", "calls-speaking"];
    // A call's own lists: what a chained call listens with, and what a realtime call (Fast voice) runs on.
    case "call-listening":
      return ["calls-listening"];
    case "realtime":
      return ["fast-voice"];
    default:
      return undefined;
  }
}
