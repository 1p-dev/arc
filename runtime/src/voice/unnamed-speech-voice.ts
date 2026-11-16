import { HOUSE_SPEECH_VOICES } from "../canon/voice-speech-models.js";
import type { PlayerOneConfig } from "../config/config.js";

/**
 * The one rule for the voice unnamed speech speaks with: a spoken reply's, a call's and `audio_say`'s alike, so one
 * Speech list speaks one voice ("obvious, centralised, no surprises"; Frank, 2026-11-16). With nothing naming a voice
 * (the request, the agent's own voice), speech speaks with the speech settings' voice for its provider
 * (`messages.tts.<provider>`), else the provider's house voice: Alice on ElevenLabs, which every plan renders, and
 * alloy on OpenAI, the voice service's own default too. xAI has neither: the voice service speaks its own default.
 *
 * Why it is one rule: on the dev host (rolls 95 and 96) a call took Speech's first row, ElevenLabs, with no voice and
 * the voice service refused it, and once fixed the agent page showed Isla for calls and Alice for audio. Spoken replies
 * kept an older default of their own until 4.0.35, which now takes this rule too.
 */

/**
 * The providers whose speech the voice service builds only with a voice named: ElevenLabs alone
 * (services/voice-bot `failures.py`, `voice_provider_voice_missing`; `providers.py` `build_tts_service`).
 */
const NEEDS_A_VOICE: ReadonlySet<string> = new Set(["elevenlabs"]);

/** The speech settings' voice for `provider`, else its house voice; undefined where the voice service has its own. */
export function unnamedSpeechVoice(cfg: PlayerOneConfig | undefined, provider: string): string | undefined {
  const tts = cfg?.messages?.tts;
  const configured =
    provider === "elevenlabs" ? tts?.elevenlabs?.voiceId : provider === "openai" ? tts?.openai?.voice : undefined;
  return configured?.trim() || HOUSE_SPEECH_VOICES[provider];
}

/** The unnamed voice of a provider that always has one (ElevenLabs, OpenAI): the rule above, as a value. */
export function unnamedSpeechVoiceOf(cfg: PlayerOneConfig | undefined, provider: "elevenlabs" | "openai"): string {
  return unnamedSpeechVoice(cfg, provider) ?? HOUSE_SPEECH_VOICES[provider];
}

/** Whether a call can speak on `provider` with nothing naming a voice: it has a default voice, or needs none. */
export function speaksWithoutANamedVoice(cfg: PlayerOneConfig | undefined, provider: string): boolean {
  return !NEEDS_A_VOICE.has(provider) || unnamedSpeechVoice(cfg, provider) !== undefined;
}
