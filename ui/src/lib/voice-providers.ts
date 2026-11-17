import { resolveProviderFamily } from "@/components/modelProviders";
import type { VoiceModelCatalogue } from "@/gateway/voiceGatewayApi";

/**
 * The voice providers a page offers: the ones `voice.models` lists (the
 * runtime's voice call providers, in its order), so a provider the runtime
 * gains appears with no UI change. A stored choice the list does not name is
 * kept after them, so a select still shows what is saved.
 */
export function voiceProviderIds(models: VoiceModelCatalogue | null, ...stored: Array<string | undefined>): string[] {
  const listed = Object.keys(models?.providers ?? {});
  const extra = stored.filter((id): id is string => Boolean(id?.trim()) && !listed.includes(id as string));
  return [...listed, ...new Set(extra)];
}

type VoiceProviderFacts = {
  label: string;
  /** The voice a call uses when none is set, where the UI has always filled one in. */
  defaultVoice?: string;
};

// The UI's own facts about each voice provider: its name and the voice filled
// in when none is set. Voice keeps no key of its own: a provider is connected
// once, on the Accounts page (its card says where its key is made).
const VOICE_PROVIDER_FACTS: Record<string, VoiceProviderFacts> = {
  elevenlabs: {
    label: "ElevenLabs",
    // Alice, a premade voice a free plan renders: the runtime's house voice
    // (HOUSE_SPEECH_VOICES), pinned by voice-speech-models.test.ts.
    defaultVoice: "Xb7hH8MSUJpSbSDYk0k2",
  },
  openai: {
    label: "OpenAI",
    defaultVoice: "alloy",
  },
  xai: {
    // Frank calls it Grok: the voice pages name it as the model picker does (ARC, 2026-11-17).
    label: "Grok (xAI)",
  },
};

/** A voice provider's name, as people know it: the model families' name where the map has none. */
export function voiceProviderLabel(provider: string): string {
  return VOICE_PROVIDER_FACTS[provider]?.label ?? resolveProviderFamily(provider).label;
}

/** The voice filled in when none is set, or undefined to leave the choice to the runtime. */
export function defaultVoiceFor(provider: string): string | undefined {
  return VOICE_PROVIDER_FACTS[provider]?.defaultVoice;
}

/**
 * True when a provider's voices come from the account's own library (a
 * speech row with no fixed voice list), so a call needs a voice id picked
 * from that library; the runtime reads the same fact.
 */
export function takesAccountVoices(models: VoiceModelCatalogue | null, provider: string): boolean {
  return (models?.providers[provider]?.speech ?? []).some((row) => row.voices === undefined);
}

/**
 * The voices a call on this provider may use: the voices of its Realtime
 * model (the catalogue's realtime-voice default), since an agent with fast
 * voice on answers in its own voice. Undefined when the provider has no
 * Realtime model or its voice models are not in hand: then any voice stands.
 */
export function callVoicesFor(models: VoiceModelCatalogue | null, provider: string): Set<string> | undefined {
  const entry = models?.providers[provider];
  if (!entry) return undefined;
  const model = entry.defaults["realtime-voice"];
  const voices = entry.realtime.find((row) => row.id === model)?.voices;
  return voices ? new Set(voices.map((voice) => voice.toLowerCase())) : undefined;
}
