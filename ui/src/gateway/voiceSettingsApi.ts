/**
 * A voice provider's connection, as `voice.connections` answers: it can serve
 * voice, or the provider access seam's reason and the sentence naming the
 * Providers page. Voice keeps no key of its own: a provider is connected once,
 * on the Providers page, for every kind of model it offers.
 */
export type VoiceConnectionStatus =
  | { provider: string; connected: true }
  | {
      provider: string;
      connected: false;
      reason: "not-connected" | "switched-off" | "unavailable" | "needs-api-key";
      message: string;
    };

export type VoiceProviderVoiceRecord = {
  voiceId: string;
  name: string;
  category?: string;
  previewUrl?: string;
  accent?: string;
  gender?: string;
  age?: string;
  description?: string;
  useCase?: string;
};
