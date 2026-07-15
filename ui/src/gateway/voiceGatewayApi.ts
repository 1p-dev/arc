import { useEffect, useState } from "react";
import type { GatewayClient } from "./client";
import { useGateway } from "./hooks";
import type { VoiceStartRequest, VoiceStartResponse, VoiceCallStatusResponse } from "./voiceApi";
import type { VoiceCredentialRecord, VoiceCredentialUpsertRequest, VoiceProviderVoiceRecord } from "./voiceSettingsApi";

type GatewayError = { message?: string };
type GatewayResponse<T> = { ok: boolean; payload?: T; error?: GatewayError };

function unwrap<T>(response: GatewayResponse<T>, fallback: string): T {
  if (!response.ok || !response.payload) {
    const raw = response.error?.message || fallback;
    throw new Error(classifyGatewayVoiceError(raw));
  }
  return response.payload;
}

/** Make gateway voice errors more actionable. */
function classifyGatewayVoiceError(message: string): string {
  const lower = message.toLowerCase();

  if (/econnrefused|connection refused/i.test(lower)) {
    return "Cannot connect to the voice bot service (connection refused). Is the voice bot process running?";
  }
  if (/timeout|timed out|etimedout/i.test(lower)) {
    return "Voice session request timed out. The voice bot may not be running or is unresponsive.";
  }
  if (/no voice.*config|voice.*not.*configured/i.test(lower)) {
    return "This agent has no voice configuration. Set up a TTS voice in the agent's voice settings.";
  }
  if (
    /no (openai|elevenlabs) voice api key|rejected this api key|expired secure key reference|permission to use voice/i.test(lower)
  ) {
    return message;
  }
  if (/credential|api.?key|unauthorized|auth/i.test(lower)) {
    return "Voice credentials are invalid or missing. Check that your STT/TTS API keys are configured correctly.";
  }
  if (/voice_id.*does not exist|voice.*not found/i.test(lower)) {
    return message + " Update the agent's voice settings with a valid voice ID from your TTS provider.";
  }

  return message;
}

export async function listVoiceCredentials(gateway: GatewayClient): Promise<VoiceCredentialRecord[]> {
  const response = await gateway.request("voice.credential.list", {}) as GatewayResponse<{
    credentials?: VoiceCredentialRecord[];
  }>;
  return unwrap(response, "Failed to load voice credentials").credentials ?? [];
}

export async function upsertVoiceCredential(
  gateway: GatewayClient,
  request: VoiceCredentialUpsertRequest,
): Promise<VoiceCredentialRecord> {
  const response = await gateway.request("voice.credential.upsert", request) as GatewayResponse<VoiceCredentialRecord>;
  return unwrap(response, "Failed to save voice credential");
}

export async function removeVoiceCredential(gateway: GatewayClient, credentialId: string): Promise<void> {
  const response = await gateway.request("voice.credential.remove", { credentialId }) as GatewayResponse<{ removed?: boolean }>;
  unwrap(response, "Failed to remove voice credential");
}

export async function listProviderVoices(
  gateway: GatewayClient,
  request: { provider: string; credentialId: string },
): Promise<VoiceProviderVoiceRecord[]> {
  const response = await gateway.request("voice.provider.listVoices", request) as GatewayResponse<{
    voices?: VoiceProviderVoiceRecord[];
  }>;
  return unwrap(response, "Failed to load provider voices").voices ?? [];
}

export async function prepareVoiceSession(
  gateway: GatewayClient,
  request: VoiceStartRequest,
): Promise<VoiceStartResponse & { runtime?: Record<string, unknown>; session?: Record<string, unknown>; gatewayId?: string; voiceBotUrl?: string; voiceToken?: string; voiceExpires?: number }> {
  const response = await gateway.request("voice.session.start", request as unknown as Record<string, unknown>) as GatewayResponse<{
    session?: Record<string, unknown>;
    sessionKey?: string;
    callId?: string;
    instanceId?: string;
    runtime?: Record<string, unknown>;
    gatewayId?: string;
    voiceBotUrl?: string;
    voiceToken?: string;
    voiceExpires?: number;
  }>;
  const payload = unwrap(response, "Failed to prepare voice session");
  return {
    sessionId: "",
    sessionKey: payload.sessionKey ?? "",
    callId: payload.callId,
    instanceId: payload.instanceId,
    session: payload.session,
    runtime: payload.runtime,
    gatewayId: payload.gatewayId,
    voiceBotUrl: payload.voiceBotUrl,
    voiceToken: payload.voiceToken,
    voiceExpires: payload.voiceExpires,
  };
}

export async function primeVoiceSession(
  gateway: GatewayClient,
  locator: { sessionKey: string; callId?: string; instanceId?: string },
): Promise<void> {
  const response = await gateway.request(
    "voice.session.prime",
    locator as unknown as Record<string, unknown>,
  ) as GatewayResponse<{
    runId?: string;
    sessionKey?: string;
    callId?: string;
    instanceId?: string;
  }>;
  unwrap(response, "Failed to prime voice session");
}

export type VoiceEventKind = "error" | "no-response" | "reconnected" | "interrupted";

/**
 * Record a voice call event as an in-line system transcript entry on the
 * session (rendered as a SystemNoticeCard, forwarded to the model per the
 * gateway's per-event policy). Fire-and-forget: a failed report must never
 * disturb the call itself.
 */
export function reportVoiceEvent(
  gateway: GatewayClient,
  params: { sessionKey: string; event: VoiceEventKind; text?: string; data?: Record<string, unknown> },
): void {
  void gateway
    .request("voice.event", params as unknown as Record<string, unknown>)
    .catch(() => { /* best-effort */ });
}

export async function getPreparedVoiceSession(
  gateway: GatewayClient,
  locator: { sessionKey?: string; callId?: string; instanceId?: string },
): Promise<VoiceCallStatusResponse | null> {
  try {
    const response = await gateway.request("voice.session.get", locator) as GatewayResponse<{
      session?: Record<string, unknown>;
      sessionKey?: string;
      callId?: string;
      instanceId?: string;
    }>;
    const payload = unwrap(response, "Failed to fetch voice session");
    return {
      sessionId: "",
      sessionKey: payload.sessionKey ?? "",
      callId: payload.callId,
      instanceId: payload.instanceId,
      session: payload.session,
      status: "prepared",
    };
  } catch (error) {
    if (error instanceof Error && /not found/i.test(error.message)) {
      return null;
    }
    throw error;
  }
}

export async function endPreparedVoiceSession(
  gateway: GatewayClient,
  locator: { sessionKey?: string; callId?: string; instanceId?: string },
): Promise<void> {
  const response = await gateway.request("voice.session.end", locator) as GatewayResponse<{
    sessionKey?: string;
    callId?: string;
    instanceId?: string;
  }>;
  unwrap(response, "Failed to end voice session");
}

// Cache the result globally so multiple components don't re-fetch.
let _voiceEnabledCache: boolean | null = null;
let _voiceEnabledPromise: Promise<boolean> | null = null;

async function fetchVoiceEnabled(gateway: GatewayClient): Promise<boolean> {
  const response = await gateway.request("voice.config.get", { agentId: "main" }) as GatewayResponse<{
    voiceEnabled?: boolean;
  }>;
  if (!response.ok || !response.payload) return false;
  return response.payload.voiceEnabled ?? false;
}

/** Returns whether voice mode is available (OPENCLAW_GATEWAY_URL is configured). */
export function useVoiceEnabled(): boolean {
  const gw = useGateway();
  const [enabled, setEnabled] = useState<boolean>(_voiceEnabledCache ?? false);

  useEffect(() => {
    if (_voiceEnabledCache !== null) {
      setEnabled(_voiceEnabledCache);
      return;
    }
    if (!_voiceEnabledPromise) {
      _voiceEnabledPromise = fetchVoiceEnabled(gw).then((v) => {
        _voiceEnabledCache = v;
        return v;
      }).catch(() => {
        _voiceEnabledCache = false;
        return false;
      });
    }
    _voiceEnabledPromise.then((v) => setEnabled(v));
  }, [gw]);

  return enabled;
}
