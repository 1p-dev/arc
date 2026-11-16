import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { PlayerOneConfig } from "../../config/config.js";
import { isRedeliveredContextMessage } from "../system-message-context.js";

const THREAD_SUFFIX_REGEX = /^(.*)(?::(?:thread|topic):\d+)$/i;

function stripThreadSuffix(value: string): string {
  const match = value.match(THREAD_SUFFIX_REGEX);
  return match?.[1] ?? value;
}

/**
 * Limits conversation history to the last N user turns (and their associated
 * assistant responses). This reduces token usage for long-running DM sessions.
 *
 * A trailing-context copy is not a turn: it is the runtime's own context, one
 * after the operator's message whenever that context changed, and counting it
 * would shrink the window by a turn each time (#888). A pinned-files copy is
 * not one either. A cut therefore always lands on a real user message, with
 * its copies kept behind it.
 */
export function limitHistoryTurns(messages: AgentMessage[], limit: number | undefined): AgentMessage[] {
  if (!limit || limit <= 0 || messages.length === 0) {
    return messages;
  }

  let userCount = 0;
  let lastUserIndex = messages.length;

  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === "user" && !isRedeliveredContextMessage(messages[i])) {
      userCount++;
      if (userCount > limit) {
        return messages.slice(lastUserIndex);
      }
      lastUserIndex = i;
    }
  }
  return messages;
}

/**
 * Extract provider + user ID from a session key and look up dmHistoryLimit.
 * Supports per-DM overrides and provider defaults.
 * For channel/group sessions, uses historyLimit from provider config.
 */
export function getHistoryLimitFromSessionKey(
  sessionKey: string | undefined,
  config: PlayerOneConfig | undefined,
): number | undefined {
  if (!sessionKey || !config) {
    return undefined;
  }

  const parts = sessionKey.split(":").filter(Boolean);
  const providerParts = parts.length >= 3 && parts[0] === "agent" ? parts.slice(2) : parts;
  const provider = providerParts[0]?.toLowerCase();
  if (!provider) {
    return undefined;
  }

  const directMarkerIndex =
    [1, 2].find((index) => {
      const marker = providerParts[index]?.toLowerCase();
      return marker === "direct" || marker === "dm";
    }) ?? -1;
  const kind =
    directMarkerIndex >= 0 ? providerParts[directMarkerIndex]?.toLowerCase() : providerParts[1]?.toLowerCase();
  const userId = stripThreadSuffix(providerParts.slice(directMarkerIndex >= 0 ? directMarkerIndex + 1 : 2).join(":"));
  if ((kind === "direct" || kind === "dm") && userId.toLowerCase().startsWith("unidentified-")) {
    return undefined;
  }

  const resolveProviderConfig = (
    cfg: PlayerOneConfig | undefined,
    providerId: string,
  ):
    | {
        historyLimit?: number;
        dmHistoryLimit?: number;
        dms?: Record<string, { historyLimit?: number }>;
      }
    | undefined => {
    const channels = cfg?.channels;
    if (!channels || typeof channels !== "object") {
      return undefined;
    }
    const entry = (channels as Record<string, unknown>)[providerId];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      return undefined;
    }
    return entry as {
      historyLimit?: number;
      dmHistoryLimit?: number;
      dms?: Record<string, { historyLimit?: number }>;
    };
  };

  const providerConfig = resolveProviderConfig(config, provider);
  if (!providerConfig) {
    return undefined;
  }

  // For DM sessions: per-DM override -> dmHistoryLimit.
  // Accept both "direct" (new) and "dm" (legacy) for backward compat.
  if (kind === "dm" || kind === "direct") {
    if (userId && providerConfig.dms?.[userId]?.historyLimit !== undefined) {
      return providerConfig.dms[userId].historyLimit;
    }
    return providerConfig.dmHistoryLimit;
  }

  // For channel/group sessions: use historyLimit from provider config
  // This prevents context overflow in long-running channel sessions
  if (kind === "channel" || kind === "group") {
    return providerConfig.historyLimit;
  }

  return undefined;
}

/**
 * @deprecated Use getHistoryLimitFromSessionKey instead.
 * Alias for backward compatibility.
 */
export const getDmHistoryLimitFromSessionKey = getHistoryLimitFromSessionKey;
