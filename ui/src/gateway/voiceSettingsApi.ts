/**
 * A voice provider's connection, as `voice.connections` answers: it can serve
 * voice, or the provider access seam's reason and the sentence naming the
 * Accounts page. Voice keeps no key of its own: a provider is connected once,
 * on the Accounts page, for every kind of model it offers. A connected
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
      reason: "not-connected" | "switched-off" | "unavailable" | "needs-api-key" | "not-in-pool";
      message: string;
      /** `not-in-pool` only: the chat's pool name, which the runtime sends to the chat's own person only. */
      poolName?: string;
      /** `not-in-pool` only: true when the pool has this kind switched off rather than lacking an account. */
      lacksKind?: true;
    };

/** A connected voice provider whose connection takes no live call, with the runtime's sentence saying why. */
export type LiveCallRefusedConnection = Extract<VoiceConnectionStatus, { liveCalls: false }>;

export function isLiveCallRefused(connection: VoiceConnectionStatus): connection is LiveCallRefusedConnection {
  return connection.connected && connection.liveCalls === false;
}

/** A voice provider that cannot serve now, with the runtime's reason. */
export type UnavailableVoiceConnection = Extract<VoiceConnectionStatus, { connected: false }>;

export function isUnavailableVoiceConnection(connection: VoiceConnectionStatus): connection is UnavailableVoiceConnection {
  return !connection.connected;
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
