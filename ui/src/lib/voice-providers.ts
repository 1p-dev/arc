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

/**
 * How a voice key is got, as the credential dialog says it: the text before
 * the link, the link, the text after it, and the key field's placeholder.
 */
export type VoiceKeyHelp = {
  lead: string;
  link?: { href: string; text: string };
  tail: string;
  placeholder: string;
};

type VoiceProviderFacts = {
  label: string;
  keyHelp: VoiceKeyHelp;
  /** The voice a call uses when none is set, where the UI has always filled one in. */
  defaultVoice?: string;
};

// The UI's own facts about each voice provider: its name, where its key is
// made, and the voice filled in when none is set.
// Follow-up (C6, 2026-09-24): the label and key page move to `voice.models`
// once {L8}'s R1 adds a per-provider `label` (the canon's voiceProviderLabel)
// and `keysUrl` (the catalogue's `links.keys`); the pages then prefer those,
// and this map keeps only what the catalogue does not state.
const VOICE_PROVIDER_FACTS: Record<string, VoiceProviderFacts> = {
  elevenlabs: {
    label: "ElevenLabs",
    keyHelp: {
      lead: "Create a free ",
      link: { href: "https://elevenlabs.io", text: "ElevenLabs" },
      tail: " account, copy your API key from the dashboard, and paste it below.",
      placeholder: "sk_...",
    },
    // Alice, a premade voice a free plan renders: the runtime's house voice
    // (HOUSE_SPEECH_VOICES), pinned by voice-speech-models.test.ts.
    defaultVoice: "Xb7hH8MSUJpSbSDYk0k2",
  },
  openai: {
    label: "OpenAI",
    keyHelp: {
      lead: "Copy your API key from the ",
      link: { href: "https://platform.openai.com/api-keys", text: "OpenAI dashboard" },
      tail: " and paste it below.",
      placeholder: "sk-...",
    },
    defaultVoice: "alloy",
  },
  // docs.x.ai, read 2026-09-24: the key is made on the API Keys page, no key
  // prefix is documented, and xAI's voice docs name only API keys.
  xai: {
    label: "xAI",
    keyHelp: {
      lead: "Create an API key on xAI's ",
      link: { href: "https://console.x.ai/team/default/api-keys", text: "API Keys page" },
      tail: " and paste it below. It must be an xAI API key: a SuperGrok sign-in does not work here, because voice keeps its own keys.",
      placeholder: "Paste your xAI API key",
    },
  },
};

/** A voice provider's name, as people know it: the model families' name where the map has none. */
export function voiceProviderLabel(provider: string): string {
  return VOICE_PROVIDER_FACTS[provider]?.label ?? resolveProviderFamily(provider).label;
}

/** How the credential dialog says to get a provider's key; a provider the UI knows nothing about gets a plain line. */
export function voiceKeyHelp(provider: string): VoiceKeyHelp {
  const known = VOICE_PROVIDER_FACTS[provider]?.keyHelp;
  if (known) return known;
  const label = voiceProviderLabel(provider);
  return { lead: `Copy your ${label} API key and paste it below.`, tail: "", placeholder: `Paste your ${label} API key` };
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
