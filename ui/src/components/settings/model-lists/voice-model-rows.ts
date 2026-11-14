import type { PurposeProvider, PurposeRow } from "@/gateway/modelPurposesApi";

/** The model a provider uses for a voice job: its saved pick, else the catalogue's default. */
export function voiceModelInUse(provider: PurposeProvider): PurposeRow | undefined {
  const id = provider.current?.row ?? provider.default;
  return provider.rows.find((row) => row.id === id) ?? provider.rows[0];
}

/** Whether a live call can speak with a spoken-reply row: the runtime marks one no socket the connected voice-bot speaks serves. */
export function speaksOnLiveCalls(row: PurposeRow): boolean {
  return row.liveCalls !== false;
}

/**
 * The speech model a live call on `provider` speaks with, as the runtime
 * chooses it at the call's start (`liveCallSpeechModel`, voice/voice-models.ts):
 * the voice model in use when a call can speak with it, else the provider's
 * default, else its first row a call can speak with. `replaced` is the voice
 * model in use when a call cannot speak with it, such as ElevenLabs' Eleven v4
 * on a voice-bot that does not speak the Text to Dialogue socket, the only one
 * ElevenLabs serves it on. `row` is undefined when no row of the provider can
 * speak on a call.
 */
export function liveCallSpeech(provider: PurposeProvider): { row?: PurposeRow; replaced?: PurposeRow } {
  const inUse = voiceModelInUse(provider);
  if (!inUse || speaksOnLiveCalls(inUse)) return { row: inUse };
  const byDefault = provider.rows.find((row) => row.id === provider.default);
  const row = [...(byDefault ? [byDefault] : []), ...provider.rows].find(speaksOnLiveCalls);
  return { row, replaced: inUse };
}
