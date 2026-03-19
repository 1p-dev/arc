import type { VoiceCallStatusResponse, VoiceEndRequest, VoiceStartResponse } from "./voiceApi";

type VoiceBotStartRequest = {
  body: Record<string, unknown>;
  preparedSession?: boolean;
};

function normaliseUrl(url: string): string {
  return url.replace(/\/+$/, "");
}

/** Classify HTTP and network errors into human-readable messages. */
function classifyVoiceError(status: number, statusText: string, detail?: string): string {
  // If the server gave a meaningful detail, use it directly.
  if (detail) return detail;

  switch (status) {
    case 500:
      return "The voice bot service encountered an internal error. It may not be running or may have crashed — check that the voice bot process is up.";
    case 502:
      return "The voice bot is unreachable (bad gateway). The voice bot process is likely not running.";
    case 503:
      return "The voice bot service is unavailable. It may be starting up or overloaded — try again in a moment.";
    case 504:
      return "The voice bot did not respond in time (gateway timeout). It may be stuck or not running.";
    case 401:
    case 403:
      return "Voice bot authentication failed. Check that API keys and credentials are configured correctly.";
    case 404:
      return "Voice bot endpoint not found. The voice bot service may not be deployed or the URL is misconfigured.";
    case 422:
      return `Voice bot rejected the request: ${statusText}. Check that voice settings (STT/TTS provider, model, voice ID) are valid.`;
    default:
      return `Voice bot error (${status} ${statusText}). The voice bot service may not be running correctly.`;
  }
}

async function request<T>(baseUrl: string, path: string, options: RequestInit = {}): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`${normaliseUrl(baseUrl)}${path}`, {
      ...options,
      headers: {
        "Content-Type": "application/json",
        ...(options.headers ?? {}),
      },
    });
  } catch (err) {
    // Network-level failure: fetch itself threw (DNS, connection refused, offline, etc.)
    const msg = err instanceof Error ? err.message : String(err);
    if (/fetch|network|failed to fetch|load failed/i.test(msg)) {
      throw new Error("Cannot reach the voice bot service. It may not be running, or there is a network issue.");
    }
    throw new Error(`Voice bot connection failed: ${msg}`);
  }

  if (!response.ok) {
    let detail: string | undefined;
    try {
      const payload = await response.json() as { detail?: string; error?: string; message?: string };
      detail = payload.detail || payload.error || payload.message || undefined;
    } catch {
      // Non-JSON body — that's fine, we'll use the status code.
    }
    throw new Error(classifyVoiceError(response.status, response.statusText, detail));
  }

  return await response.json() as T;
}

export function getVoiceBotBaseUrl(): string {
  return `${window.location.origin}/voice-bot`;
}

export async function startPreparedVoiceBotSession(
  requestBody: VoiceBotStartRequest,
): Promise<VoiceStartResponse> {
  return await request<VoiceStartResponse>(getVoiceBotBaseUrl(), "/start", {
    method: "POST",
    body: JSON.stringify(requestBody),
  });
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
    return response;
  } catch (error) {
    if (error instanceof Error && error.message === "Not found") {
      return null;
    }
    throw error;
  }
}
