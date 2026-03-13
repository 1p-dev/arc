import type { GatewayClient } from "./client";
import type { VoiceStartRequest, VoiceStartResponse, VoiceCallStatusResponse } from "./voiceApi";
import type { VoiceCredentialRecord, VoiceCredentialUpsertRequest, VoiceProviderVoiceRecord } from "./voiceSettingsApi";

type GatewayError = { message?: string };
type GatewayResponse<T> = { ok: boolean; payload?: T; error?: GatewayError };

function unwrap<T>(response: GatewayResponse<T>, fallback: string): T {
  if (!response.ok || !response.payload) {
    throw new Error(response.error?.message || fallback);
  }
  return response.payload;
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
): Promise<VoiceStartResponse & { runtime?: Record<string, unknown>; session?: Record<string, unknown> }> {
  const response = await gateway.request("voice.session.start", request) as GatewayResponse<{
    session?: Record<string, unknown>;
    sessionKey?: string;
    callId?: string;
    runtime?: Record<string, unknown>;
  }>;
  const payload = unwrap(response, "Failed to prepare voice session");
  return {
    sessionId: "",
    sessionKey: payload.sessionKey ?? "",
    callId: payload.callId,
    session: payload.session,
    runtime: payload.runtime,
  };
}

export async function getPreparedVoiceSession(
  gateway: GatewayClient,
  locator: { sessionKey?: string; callId?: string },
): Promise<VoiceCallStatusResponse | null> {
  try {
    const response = await gateway.request("voice.session.get", locator) as GatewayResponse<{
      session?: Record<string, unknown>;
      sessionKey?: string;
      callId?: string;
    }>;
    const payload = unwrap(response, "Failed to fetch voice session");
    return {
      sessionId: "",
      sessionKey: payload.sessionKey ?? "",
      callId: payload.callId,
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
  locator: { sessionKey?: string; callId?: string },
): Promise<void> {
  const response = await gateway.request("voice.session.end", locator) as GatewayResponse<{
    sessionKey?: string;
    callId?: string;
  }>;
  unwrap(response, "Failed to end voice session");
}
