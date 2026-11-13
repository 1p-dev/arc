/**
 * A voice provider's connection, as `voice.connections` answers: it can serve
 * voice, or the provider access seam's reason and the sentence naming the
 * Providers page. Voice keeps no key of its own: a provider is connected once,
 * on the Providers page, for every kind of model it offers. A connected
 * provider also says whether it takes live calls: a connection with an
 * endpoint of its own speaks replies there but takes no live call, and
 * `liveCallsMessage` is the runtime's sentence a call would be refused with.
 */
export type VoiceConnectionStatus =
  | { provider: string; connected: true; liveCalls: true }
  | { provider: string; connected: true; liveCalls: false; liveCallsMessage: string }
  | {
      provider: string;
      connected: false;
      reason: "not-connected" | "switched-off" | "unavailable" | "needs-api-key";
      message: string;
    };

/** A connected voice provider whose connection takes no live call, with the runtime's sentence saying why. */
export type LiveCallRefusedConnection = Extract<VoiceConnectionStatus, { liveCalls: false }>;

export function isLiveCallRefused(connection: VoiceConnectionStatus): connection is LiveCallRefusedConnection {
  return connection.connected && connection.liveCalls === false;
}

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
