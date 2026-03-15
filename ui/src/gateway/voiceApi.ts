import type { APIRequest } from "@pipecat-ai/client-js";

export interface VoiceStartRequest {
  agentId: string;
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
  ttsCredentialId?: string;
}

export interface VoiceStartResponse {
  sessionId: string;
  sessionKey: string;
  callId?: string;
  webrtcRequestParams?: APIRequest;
  iceConfig?: {
    iceServers?: RTCIceServer[];
  };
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
}
