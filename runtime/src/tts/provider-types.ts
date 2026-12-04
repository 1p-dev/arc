import type { PlayerOneConfig } from "../config/config.js";
import type { ResolvedTtsConfig, TtsDirectiveOverrides } from "./tts.js";

export type SpeechProviderId = string;

export type SpeechSynthesisTarget = "audio-file" | "voice-note";

/**
 * The key and endpoint a speech provider speaks with: the connection
 * (Admin → Accounts) of the provider it names in `connection`, handed over
 * by the provider access seam just before the call. Never a key from the
 * environment or the speech settings (plan one-provider-connection, phase 6).
 */
export type SpeechConnection = {
  apiKey: string;
  baseUrl?: string;
  wireModelId?: string;
  fetch?: typeof fetch;
};

export type SpeechProviderConfiguredContext = {
  cfg?: PlayerOneConfig;
  config: ResolvedTtsConfig;
};

export type SpeechSynthesisRequest = {
  text: string;
  cfg: PlayerOneConfig;
  config: ResolvedTtsConfig;
  target: SpeechSynthesisTarget;
  overrides?: TtsDirectiveOverrides;
  /** The connection, for a provider that names one; absent for one that needs none. */
  connection?: SpeechConnection;
};

export type SpeechSynthesisResult = {
  audioBuffer: Buffer;
  outputFormat: string;
  fileExtension: string;
  voiceCompatible: boolean;
};

export type SpeechTelephonySynthesisRequest = {
  text: string;
  cfg: PlayerOneConfig;
  config: ResolvedTtsConfig;
  /** The connection, for a provider that names one; absent for one that needs none. */
  connection?: SpeechConnection;
};

export type SpeechTelephonySynthesisResult = {
  audioBuffer: Buffer;
  outputFormat: string;
  sampleRate: number;
};

export type SpeechVoiceOption = {
  id: string;
  name?: string;
  category?: string;
  description?: string;
  locale?: string;
  gender?: string;
  personalities?: string[];
};

export type SpeechListVoicesRequest = {
  cfg?: PlayerOneConfig;
  config?: ResolvedTtsConfig;
  /** The connection, for a provider that names one; absent for one that needs none. */
  connection?: SpeechConnection;
};
