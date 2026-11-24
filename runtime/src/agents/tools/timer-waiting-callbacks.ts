import type { callGatewayTool } from "./gateway.js";

/** A callback that has fired and waits in this chat's queue (`gateway/server-methods/cron-callbacks.ts`). */
export type QueuedTimerCallback = {
  timerId?: string;
  occurrence?: number;
  repeatCount?: number;
  uiMessage?: string;
  scheduledAtMs?: number;
  firedAtMs?: number;
  queuedAtMs?: number;
};

/**
 * This chat's timer callbacks that have fired and wait for the chat to take
 * them. A one-shot's job is deleted once its callback is queued, so a chat in
 * a long turn would otherwise see its timer in no list until the turn ends
 * (T-aadc9215833d). Undefined when the queue could not be read.
 */
export async function listWaitingCallbacks(params: {
  callGateway: typeof callGatewayTool;
  sessionKey: string;
}): Promise<QueuedTimerCallback[] | undefined> {
  try {
    const res = await params.callGateway<{ callbacks?: QueuedTimerCallback[] }>(
      "cron.callbacks",
      { timeoutMs: 30_000 },
      { sessionKey: params.sessionKey },
    );
    return Array.isArray(res?.callbacks)
      ? res.callbacks.filter((callback) => typeof callback?.timerId === "string")
      : [];
  } catch {
    return undefined;
  }
}

function isoOrUndefined(ms: number | undefined): string | undefined {
  return typeof ms === "number" && Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
}

export function describeWaitingCallback(callback: QueuedTimerCallback, nowMs: number) {
  const dueAtMs = callback.scheduledAtMs;
  return {
    // Fired, and queued for this chat: it arrives when the chat's current turn ends.
    status: "waiting-for-chat" as const,
    dueAt: isoOrUndefined(dueAtMs),
    firedAt: isoOrUndefined(callback.firedAtMs),
    ...(typeof dueAtMs === "number" ? { lateSeconds: Math.max(0, Math.round((nowMs - dueAtMs) / 1_000)) } : {}),
  };
}
