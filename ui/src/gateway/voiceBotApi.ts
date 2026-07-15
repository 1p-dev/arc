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

async function request<T>(
  baseUrl: string,
  path: string,
  options: RequestInit = {},
  timeoutMs = 15_000,
): Promise<T> {
  let response: Response;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    response = await fetch(`${normaliseUrl(baseUrl)}${path}`, {
      ...options,
      signal: controller.signal,
      headers: {
        "Content-Type": "application/json",
        ...(options.headers ?? {}),
      },
    });
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") {
      throw new Error("The voice bot did not respond in time.");
    }
    const msg = err instanceof Error ? err.message : String(err);
    if (/fetch|network|failed to fetch|load failed/i.test(msg)) {
      throw new Error("Cannot reach the voice bot service. It may not be running, or there is a network issue.");
    }
    throw new Error(`Voice bot connection failed: ${msg}`);
  } finally {
    clearTimeout(timeout);
  }

  if (!response.ok) {
    let detail: string | undefined;
    try {
      const payload = await response.json() as { detail?: string; error?: string; message?: string };
      detail = payload.detail || payload.error || payload.message || undefined;
    } catch {
      // Non-JSON body
    }
    throw new Error(classifyVoiceError(response.status, response.statusText, detail));
  }

  return await response.json() as T;
}

/**
 * Build the WebSocket URL for a voice audio session.
 * Takes the voice-bot's public HTTP URL and the wsUrl path from the /start response.
 */
export function buildVoiceBotWsUrl(voiceBotUrl: string, wsPath: string): string {
  // The voice-bot public URL may have a path prefix (e.g. /voice-bot).
  // The wsPath from /start is relative to the voice-bot root (e.g. /ws/{id}).
  // Build: wss://host + publicUrlPath + wsPath
  const url = new URL(voiceBotUrl);
  const proto = url.protocol === "https:" ? "wss:" : "ws:";
  const basePath = url.pathname.replace(/\/+$/, "");
  return `${proto}//${url.host}${basePath}${wsPath}`;
}

export async function startPreparedVoiceBotSession(
  voiceBotUrl: string,
  requestBody: VoiceBotStartRequest,
): Promise<VoiceStartResponse> {
  return await request<VoiceStartResponse>(voiceBotUrl, "/start", {
    method: "POST",
    body: JSON.stringify(requestBody),
  });
}

export async function endVoiceBotSession(voiceBotUrl: string, requestBody: VoiceEndRequest): Promise<void> {
  await request<{ ok: boolean }>(voiceBotUrl, "/end", {
    method: "POST",
    body: JSON.stringify(requestBody),
  }, 5_000);
}

export async function getVoiceBotCall(voiceBotUrl: string, callId: string): Promise<VoiceCallStatusResponse | null> {
  try {
    const response = await request<VoiceCallStatusResponse>(voiceBotUrl, `/calls/${encodeURIComponent(callId)}`, {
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
