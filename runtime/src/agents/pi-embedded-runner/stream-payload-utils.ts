import type { StreamFn } from "@earendil-works/pi-agent-core";

/**
 * Arc-only stream option symbol carrying the resolved agent id to provider
 * stream wrappers (for example, Anthropic subscription identity overlay
 * suppression for prompt-isolated agents). Invisible to `Object.keys` and JSON
 * serialization, so it never reaches any provider wire.
 */
export const ARC_STREAM_AGENT_ID = Symbol.for("player-one.streamAgentId");

export function withStreamAgentId<T extends object | undefined>(options: T, agentId: string | undefined | null): T {
  const trimmed = agentId?.trim();
  if (!trimmed) {
    return options;
  }
  return { ...options, [ARC_STREAM_AGENT_ID]: trimmed } as T;
}

export function readStreamAgentId(options: unknown): string | undefined {
  if (!options || typeof options !== "object") {
    return undefined;
  }
  const raw = (options as Record<symbol, unknown>)[ARC_STREAM_AGENT_ID];
  return typeof raw === "string" && raw.trim().length > 0 ? raw.trim() : undefined;
}

export function streamWithPayloadPatch(
  underlying: StreamFn,
  model: Parameters<StreamFn>[0],
  context: Parameters<StreamFn>[1],
  options: Parameters<StreamFn>[2],
  patchPayload: (payload: Record<string, unknown>) => void,
) {
  const originalOnPayload = options?.onPayload;
  return underlying(model, context, {
    ...options,
    onPayload: (payload) => {
      if (payload && typeof payload === "object") {
        patchPayload(payload as Record<string, unknown>);
      }
      return originalOnPayload?.(payload, model);
    },
  });
}
