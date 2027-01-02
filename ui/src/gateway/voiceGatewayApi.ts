import { useEffect, useState, useSyncExternalStore } from "react";
import type { GatewayClient } from "./client";
import { useGateway, useGatewayStatus } from "./hooks";
import { getModelCatalogRevision } from "./modelCatalogRevision";
import type { VoiceStartRequest, VoiceStartResponse, VoiceCallStatusResponse } from "./voiceApi";
import { noVoiceAssignedText, VOICE_START_REFUSED, VoiceRefusalError } from "./voiceRefusal";
import type { VoiceConnectionStatus, VoiceProviderVoiceRecord } from "./voiceSettingsApi";

type GatewayError = { code?: string; message?: string };
type GatewayResponse<T> = { ok: boolean; payload?: T; error?: GatewayError };

function unwrap<T>(response: GatewayResponse<T>, fallback: string): T {
  if (!response.ok || !response.payload) {
    if (!response.ok && response.error?.message) {
      const { code, message } = response.error;
      throw code === VOICE_START_REFUSED ? new VoiceRefusalError(message) : new Error(classifyGatewayVoiceError(message));
    }
    throw new Error(fallback);
  }
  return response.payload;
}

const VOICE_SERVICE_NO_ANSWER =
  "Arc's voice service didn't answer. Try again in a moment. If it goes on, whoever runs this Arc needs to restart the voice service.";

/** Make runtime voice errors more actionable. A refused start keeps its own words and never comes here. */
function classifyGatewayVoiceError(message: string): string {
  const lower = message.toLowerCase();

  if (/econnrefused|connection refused|timeout|timed out|etimedout/i.test(lower)) {
    return VOICE_SERVICE_NO_ANSWER;
  }
  if (/no voice.*config|voice.*not.*configured/i.test(lower)) {
    return noVoiceAssignedText();
  }
  // The runtime's own sentence for a provider whose connection cannot serve names the Accounts page: shown as it is.
  if (/accounts page|rejected this api key|permission to use voice/i.test(lower)) {
    return message;
  }
  if (/credential|api.?key|\b(?:unauthorized|authentication|authorization)\b/i.test(lower)) {
    return "The voice provider refused its key. Check its connection on the Accounts page (Admin → Accounts & Pools).";
  }
  if (/voice_id.*does not exist|voice.*not found/i.test(lower)) {
    return message + " Update the agent's voice settings with a valid voice ID from your TTS provider.";
  }

  return message;
}

/** The chat a call is for: its key, or what a new chat the call opens will be made with. */
export interface VoiceCallChat {
  sessionKey?: string;
  agentId?: string;
  poolId?: string;
  projectId?: string;
}

/**
 * Each voice provider's connection: connected, or why not and where to fix it (the Accounts page). A call button names
 * its chat (`sessionKey`, or a new chat's agent, pool and project), so the answer is read for that chat's account pool,
 * as the call's start reads it.
 */
export async function listVoiceConnections(
  gateway: GatewayClient,
  { sessionKey, agentId, poolId, projectId }: VoiceCallChat = {},
): Promise<VoiceConnectionStatus[]> {
  const params = sessionKey
    ? { sessionKey }
    : agentId
      ? { agentId, ...(poolId ? { poolId } : {}), ...(projectId ? { projectId } : {}) }
      : {};
  const response = await gateway.request("voice.connections", params) as GatewayResponse<{
    providers?: VoiceConnectionStatus[];
  }>;
  return unwrap(response, "Failed to load the voice providers' connections").providers ?? [];
}

export async function listProviderVoices(
  gateway: GatewayClient,
  request: { provider: string },
): Promise<VoiceProviderVoiceRecord[]> {
  const response = await gateway.request("voice.provider.listVoices", request) as GatewayResponse<{
    voices?: VoiceProviderVoiceRecord[];
  }>;
  return unwrap(response, "Failed to load provider voices").voices ?? [];
}

/**
 * Prepare a live call on the runtime. `voiceBotUrl` is the voice-bot's public
 * address, which the browser uses only to open the call's `wss:` audio socket:
 * the runtime starts and ends the call on the voice-bot (`voiceBotApi.ts`).
 */
export async function prepareVoiceSession(
  gateway: GatewayClient,
  request: VoiceStartRequest,
): Promise<VoiceStartResponse & { session?: Record<string, unknown>; voiceBotUrl?: string }> {
  const response = await gateway.request("voice.session.start", request as unknown as Record<string, unknown>) as GatewayResponse<{
    session?: Record<string, unknown>;
    sessionKey?: string;
    callId?: string;
    instanceId?: string;
    voiceBotUrl?: string;
  }>;
  const payload = unwrap(response, "Failed to prepare voice session");
  return {
    sessionId: "",
    sessionKey: payload.sessionKey ?? "",
    callId: payload.callId,
    instanceId: payload.instanceId,
    session: payload.session,
    voiceBotUrl: payload.voiceBotUrl,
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
 * runtime's per-event policy). Fire-and-forget: a failed report must never
 * disturb the call itself.
 */
export function reportVoiceEvent(
  gateway: GatewayClient,
  params: {
    sessionKey: string;
    event: VoiceEventKind;
    text?: string;
    data?: Record<string, unknown>;
    /** On `reconnected`: the voice was cut off mid-reply, so the gateway starts the turn that continues it. */
    resume?: boolean;
    callId?: string;
    instanceId?: string;
  },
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
  locator: {
    sessionKey?: string;
    callId?: string;
    instanceId?: string;
    /** Why the call never started, when that is why it ends; recorded in its chat for the agent. */
    startFailure?: string;
  },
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

/** Returns whether voice mode is available (PLAYER_ONE_GATEWAY_LISTEN_URL is configured). */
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

/** A voice model as `voice.models` lists it: a row of the runtime's model catalogue. */
export type VoiceModelRow = {
  id: string;
  name: string;
  tagline?: string;
  /** Fixed voice ids. Absent when voices come from the account's own library. */
  voices?: string[];
  /** True when a speech model takes speaking instructions. */
  instructions?: true;
  /** Transcription only: true when it streams, as a live call needs. */
  realtime?: boolean;
};

export type VoiceProviderModels = {
  speech: VoiceModelRow[];
  transcription: VoiceModelRow[];
  realtime: VoiceModelRow[];
  /** The catalogue's model for each voice purpose, by id. */
  defaults: Partial<
    Record<"speech" | "narration" | "transcription" | "realtime-transcription" | "realtime-voice", string>
  >;
};

/** The runtime model catalogue's voice models, per voice provider (`elevenlabs`, `openai`). */
export type VoiceModelCatalogue = {
  revision: number;
  providers: Record<string, VoiceProviderModels>;
};

export async function fetchVoiceModels(gateway: GatewayClient): Promise<VoiceModelCatalogue> {
  const response = await gateway.request("voice.models", {}) as GatewayResponse<VoiceModelCatalogue>;
  return unwrap(response, "Failed to load voice models");
}

// The voice models in hand, shared by every reader: the Voice settings form
// fetches them, and the settings context (which sits outside the gateway)
// reads them from here to keep the stored models valid.
let voiceModels: VoiceModelCatalogue | null = null;
let voiceModelsFetched: { gateway: GatewayClient; revision: number } | null = null;
const voiceModelListeners = new Set<() => void>();

function publishVoiceModels(next: VoiceModelCatalogue): void {
  voiceModels = next;
  for (const listener of voiceModelListeners) listener();
}

export function subscribeVoiceModels(listener: () => void): () => void {
  voiceModelListeners.add(listener);
  return () => {
    voiceModelListeners.delete(listener);
  };
}

export function getVoiceModels(): VoiceModelCatalogue | null {
  return voiceModels;
}

/** The voice models in hand, without fetching; null until something has fetched them. */
export function useVoiceModelsSnapshot(): VoiceModelCatalogue | null {
  return useSyncExternalStore(subscribeVoiceModels, getVoiceModels, getVoiceModels);
}

/**
 * The runtime's voice models, fetched once the gateway is connected, once per
 * gateway and model catalogue revision. Null while loading, or when the
 * runtime cannot answer: the page then lists no models and keeps what is stored.
 */
export function useVoiceModels(): VoiceModelCatalogue | null {
  const gateway = useGateway();
  const { status } = useGatewayStatus();
  const models = useVoiceModelsSnapshot();
  useEffect(() => {
    if (status !== "connected") return;
    const revision = getModelCatalogRevision();
    if (voiceModelsFetched?.gateway === gateway && voiceModelsFetched.revision === revision) {
      return;
    }
    voiceModelsFetched = { gateway, revision };
    fetchVoiceModels(gateway)
      .then(publishVoiceModels)
      .catch(() => {
        // Keep what is in hand; the next mount or reconnect asks again.
        voiceModelsFetched = null;
      });
  }, [gateway, status]);
  return models;
}

/** Test hook: put voice models in hand (null forgets them), as a fetch would. */
export function setVoiceModelsForTest(models: VoiceModelCatalogue | null): void {
  voiceModelsFetched = null;
  voiceModels = models;
  for (const listener of voiceModelListeners) listener();
}
