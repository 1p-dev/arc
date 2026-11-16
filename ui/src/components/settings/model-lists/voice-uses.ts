/**
 * The words for what a row of a voice list on Admin › Voice Models (Speech,
 * Transcription, Live calls) is used for: the runtime's ids (`uses`, from
 * `voice/voice-list-uses.ts`) in the voice-routing plan's words.
 */
const VOICE_USE_LABELS: Readonly<Record<string, string>> = {
  "spoken-replies": "Spoken replies",
  "voice-notes": "Voice notes",
  "calls-listening": "Calls (listening)",
  "calls-speaking": "Calls (speaking)",
  "realtime-calls": "Realtime calls",
};

/** The words for the runtime's uses, in its order, leaving out any id this build does not know. */
export function voiceUseLabels(uses: readonly string[] | undefined): string[] {
  return (uses ?? []).flatMap((use) => (VOICE_USE_LABELS[use] ? [VOICE_USE_LABELS[use]] : []));
}

/** One use's words, for a read-out that names one use at a time (the agent's "What this agent uses now"). */
export function voiceUseLabel(use: string): string {
  return VOICE_USE_LABELS[use] ?? use;
}
