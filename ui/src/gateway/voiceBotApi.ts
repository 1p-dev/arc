import type { GatewayClient } from "./client";
import type { VoiceCallStatusResponse, VoiceEndRequest, VoiceStartResponse } from "./voiceApi";

/**
 * The voice-bot's side of a live call, reached through the runtime.
 *
 * The browser never sends an HTTP request to the voice-bot. Its public address
 * (`VOICE_BOT_PUBLIC_URL`) is another origin on Kubernetes tenants, and the UI's
 * Content-Security-Policy (`connect-src 'self' ws: wss: blob:`) refuses an https
 * request there, which ended every call there a few hundred milliseconds after
 * it started (#903). The runtime makes the `/start`, `/end` and status requests
 * instead (`voice.bot.*`), and the browser opens only the call's `wss:` audio
 * socket, which the policy allows.
 */

type GatewayResponse<T> = { ok: boolean; payload?: T; error?: { message?: string; code?: string } };

function unwrap<T>(response: GatewayResponse<T>, fallback: string): T {
  if (!response.ok || !response.payload) {
    const error = new Error(response.error?.message || fallback) as Error & { code?: string };
    if (response.error?.code) error.code = response.error.code;
    throw error;
  }
  return response.payload;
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

/**
 * Start a call the runtime has prepared (`voice.session.start`) on the
 * voice-bot. The runtime sends the call itself, with its voice token; the
 * browser names only the call, and whether it resumes a conversation.
 */
export async function startPreparedVoiceBotSession(
  gateway: GatewayClient,
  call: { sessionKey: string; callId?: string; instanceId?: string; resumed?: boolean },
): Promise<VoiceStartResponse> {
  const response = await gateway.request("voice.bot.start", {
    sessionKey: call.sessionKey,
    ...(call.callId ? { callId: call.callId } : {}),
    ...(call.instanceId ? { instanceId: call.instanceId } : {}),
    ...(call.resumed ? { resumed: true } : {}),
  }) as GatewayResponse<VoiceStartResponse>;
  return unwrap(response, "The voice bot did not start the call.");
}

export async function endVoiceBotSession(gateway: GatewayClient, request: VoiceEndRequest): Promise<void> {
  const response = await gateway.request(
    "voice.bot.end",
    request as unknown as Record<string, unknown>,
  ) as GatewayResponse<{ ok?: boolean }>;
  unwrap(response, "The voice bot did not end the call.");
}

export async function getVoiceBotCall(
  gateway: GatewayClient,
  callId: string,
): Promise<VoiceCallStatusResponse | null> {
  const response = await gateway.request("voice.bot.call", { callId }) as GatewayResponse<VoiceCallStatusResponse>;
  if (!response.ok && response.error?.code === "voice_session_not_found") return null;
  return unwrap(response, "Could not read the voice bot's call.");
}
