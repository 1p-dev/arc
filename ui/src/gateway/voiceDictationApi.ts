/**
 * Typed browser API for live composer dictation (`voice.dictation.*` RPCs and
 * `voice.dictation.event` server pushes over the existing gateway WebSocket).
 */

import type { GatewayClient } from "./client";

export const VOICE_DICTATION_EVENT = "voice.dictation.event" as const;

export interface DictationContext {
  prompt?: string;
  keyterms?: readonly string[];
}

export interface DictationStartResult {
  dictationId: string;
  mode: "live" | "chunked";
  provider: string;
  providerName: string;
  model: string;
  language?: string;
  chunkMs?: number;
  maxDurationMs: number;
}

export type DictationServerEvent =
  | { dictationId: string; kind: "interim"; text: string }
  | { dictationId: string; kind: "final"; text: string }
  | { dictationId: string; kind: "error"; code: string; message: string; fatal: boolean }
  /** The take moved to another live transcriber (the first one's account failed); `message` says why. */
  | {
      dictationId: string;
      kind: "provider_changed";
      provider: string;
      providerName: string;
      model: string;
      message: string;
    }
  | {
      dictationId: string;
      kind: "closed";
      reason: "stopped" | "cancelled" | "idle_timeout" | "max_duration" | "upstream_closed";
    };

type GatewayResponse<T> = { ok: boolean; payload?: T; error?: { message?: string } };

function unwrap<T>(res: GatewayResponse<T>, fallback: string): T {
  if (!res.ok || !res.payload) {
    throw new Error(res.error?.message || fallback);
  }
  return res.payload;
}

export async function startVoiceDictation(
  gateway: GatewayClient,
  params: {
    sessionKey?: string;
    agentId?: string;
    sampleRate?: number;
    context?: DictationContext;
    /** The pool picked for a chat that has not started; the runtime reads it only while no chat is stored. */
    poolId?: string;
    /** The project that chat will be filed under, read under the same rule. */
    projectId?: string;
  },
): Promise<DictationStartResult> {
  const res = (await gateway.request(
    "voice.dictation.start",
    params as Record<string, unknown>,
  )) as GatewayResponse<DictationStartResult>;
  return unwrap(res, "Could not start live dictation.");
}

export async function sendVoiceDictationAudio(
  gateway: GatewayClient,
  params: {
    dictationId: string;
    audioBase64: string;
    mimeType?: string;
    resetBuffer?: boolean;
  },
): Promise<void> {
  const res = (await gateway.request(
    "voice.dictation.audio",
    params as Record<string, unknown>,
  )) as GatewayResponse<{ ok: boolean }>;
  unwrap(res, "Could not send dictation audio.");
}

export async function stopVoiceDictation(
  gateway: GatewayClient,
  dictationId: string,
): Promise<void> {
  await gateway.request("voice.dictation.stop", { dictationId });
}

export async function cancelVoiceDictation(
  gateway: GatewayClient,
  dictationId: string,
): Promise<void> {
  await gateway.request("voice.dictation.cancel", { dictationId });
}

export function subscribeVoiceDictationEvents(
  gateway: GatewayClient,
  listener: (event: DictationServerEvent) => void,
): () => void {
  return gateway.on(VOICE_DICTATION_EVENT, (raw: unknown) => {
    if (!raw || typeof raw !== "object") return;
    const obj = raw as { dictationId?: unknown; kind?: unknown };
    if (typeof obj.dictationId !== "string" || typeof obj.kind !== "string") return;
    listener(raw as DictationServerEvent);
  });
}
