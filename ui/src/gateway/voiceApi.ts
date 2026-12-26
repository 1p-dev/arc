export interface VoiceStartRequest {
  agentId: string;
  callId?: string;
  instanceId?: string;
  sessionKey?: string;
  deferPrime?: boolean;
  sttProvider: string;
  sttModel: string;
  sttLanguage: string;
  ttsProvider: string;
  ttsModel: string;
  ttsVoiceId?: string;
  ttsInstructions?: string;
  ttsSpeed?: number;
  /** The project a new call's chat is filed in: the sidebar's, when one is chosen (not All projects). */
  projectId?: string;
  /** The account pool picked for the new chat a call opens, so its voice accounts are chosen there. */
  poolId?: string;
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
