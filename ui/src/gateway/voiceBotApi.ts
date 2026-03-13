import type { VoiceCallStatusResponse, VoiceEndRequest, VoiceStartResponse } from "./voiceApi";

type VoiceBotStartRequest = {
  body: Record<string, unknown>;
  preparedSession?: boolean;
};

function normaliseUrl(url: string): string {
  return url.replace(/\/+$/, "");
}

async function request<T>(baseUrl: string, path: string, options: RequestInit = {}): Promise<T> {
  const response = await fetch(`${normaliseUrl(baseUrl)}${path}`, {
    ...options,
    headers: {
      "Content-Type": "application/json",
      ...(options.headers ?? {}),
    },
  });

  if (response.status === 404) {
    throw new Error("Not found");
  }

  if (!response.ok) {
    let message = `Voice bot error: ${response.status} ${response.statusText}`;
    try {
      const payload = await response.json() as { detail?: string; error?: string };
      if (payload.detail || payload.error) {
        message = payload.detail || payload.error || message;
      }
    } catch {
      // Ignore non-JSON failures.
    }
    throw new Error(message);
  }

  return await response.json() as T;
}

export function getVoiceBotBaseUrl(): string {
  return `${window.location.origin}/voice-bot`;
}

export async function startPreparedVoiceBotSession(
  requestBody: VoiceBotStartRequest,
): Promise<VoiceStartResponse> {
  const response = await request<VoiceStartResponse>(getVoiceBotBaseUrl(), "/start", {
    method: "POST",
    body: JSON.stringify(requestBody),
  });

  return {
    ...response,
    webrtcRequestParams: {
      endpoint: `${getVoiceBotBaseUrl()}/sessions/${encodeURIComponent(response.sessionId)}/api/offer`,
    },
  };
}

export async function endVoiceBotSession(requestBody: VoiceEndRequest): Promise<void> {
  await request<{ ok: boolean }>(getVoiceBotBaseUrl(), "/end", {
    method: "POST",
    body: JSON.stringify(requestBody),
  });
}

export async function getVoiceBotCall(callId: string): Promise<VoiceCallStatusResponse | null> {
  try {
    const response = await request<VoiceCallStatusResponse>(getVoiceBotBaseUrl(), `/calls/${encodeURIComponent(callId)}`, {
      method: "GET",
    });
    return {
      ...response,
      webrtcRequestParams: response.sessionId
        ? { endpoint: `${getVoiceBotBaseUrl()}/sessions/${encodeURIComponent(response.sessionId)}/api/offer` }
        : undefined,
    };
  } catch (error) {
    if (error instanceof Error && error.message === "Not found") {
      return null;
    }
    throw error;
  }
}
