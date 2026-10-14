import type { AgentMessage } from "@earendil-works/pi-agent-core";

export const INTERNAL_SYSTEM_TURN_DISPLAY_REASON = "internal-system-entry-turn";

export type PlayerOneDisplayMetadata = {
  hidden?: boolean;
  reason?: string;
};

function readDisplayMetadata(message: unknown): PlayerOneDisplayMetadata | undefined {
  if (!message || typeof message !== "object" || Array.isArray(message)) {
    return undefined;
  }
  const value = (message as Record<string, unknown>).playerOneDisplay;
  return value && typeof value === "object" && !Array.isArray(value) ? (value as PlayerOneDisplayMetadata) : undefined;
}

/** Mark an assistant record as model-visible but hidden from user surfaces. */
export function hideAssistantMessageForInternalTurn(message: AgentMessage): AgentMessage {
  const raw = message as unknown as Record<string, unknown>;
  if (raw.role !== "assistant") {
    return message;
  }
  return {
    ...raw,
    playerOneDisplay: {
      ...readDisplayMetadata(message),
      hidden: true,
      reason: INTERNAL_SYSTEM_TURN_DISPLAY_REASON,
    },
  } as unknown as AgentMessage;
}

export function isAssistantMessageHidden(message: unknown): boolean {
  if (!message || typeof message !== "object" || Array.isArray(message)) {
    return false;
  }
  const raw = message as Record<string, unknown>;
  return raw.role === "assistant" && readDisplayMetadata(message)?.hidden === true;
}

export function isHiddenInternalSystemTurnAssistant(message: unknown): boolean {
  if (!message || typeof message !== "object" || Array.isArray(message)) {
    return false;
  }
  const raw = message as Record<string, unknown>;
  const metadata = readDisplayMetadata(message);
  return (
    raw.role === "assistant" && metadata?.hidden === true && metadata.reason === INTERNAL_SYSTEM_TURN_DISPLAY_REASON
  );
}

/** Remove Player One-only display policy before an agent message reaches a provider. */
export function stripMessageDisplayMetadata(message: AgentMessage): AgentMessage {
  if (!message || typeof message !== "object" || !("playerOneDisplay" in message)) {
    return message;
  }
  const next = { ...(message as unknown as Record<string, unknown>) };
  delete next.playerOneDisplay;
  return next as unknown as AgentMessage;
}
