export interface VoiceStartRequest {
  agentId: string;
  callId?: string;
  instanceId?: string;
  sessionKey?: string;
  voiceModelProvider?: string;
  voiceModel?: string;
  sttProvider: string;
  sttModel: string;
  sttLanguage: string;
  sttCredentialId?: string;
  ttsProvider: string;
  ttsModel: string;
  ttsVoiceId?: string;
  ttsInstructions?: string;
  ttsSpeed?: number;
  ttsCredentialId?: string;
}

export interface VoiceStartResponse {
  sessionId: string;
  sessionKey: string;
  callId?: string;
  /** Fresh token for this call attempt; prevents stale cleanup ending a restart. */
  instanceId?: string;
  wsUrl?: string;
  session?: Record<string, unknown>;
}

export interface VoiceCallStatusResponse extends VoiceStartResponse {
  status?: string;
  lastPhase?: string;
  createdAt?: string;
  updatedAt?: string;
  events?: Array<{
    timestamp: string;
    phase: string;
    message?: string;
    data?: Record<string, unknown>;
  }>;
}

export interface VoiceEndRequest {
  sessionId?: string;
  sessionKey?: string;
  callId?: string;
  instanceId?: string;
  /** False when discarding only a failed voice-bot reconnect attempt. */
  endGatewaySession?: boolean;
}
