import {
  deriveLastCallOutputTokens,
  deriveSessionTotalTokens,
  type NormalizedUsage,
} from "../../agents/usage.js";
import type { SessionEntry } from "../../config/sessions.js";
import { incrementCompactionCount } from "./session-updates.js";
import { persistSessionUsageUpdate } from "./session-usage.js";

type PersistRunSessionUsageParams = Parameters<typeof persistSessionUsageUpdate>[0];

type IncrementRunCompactionCountParams = Omit<
  Parameters<typeof incrementCompactionCount>[0],
  "tokensAfter"
> & {
  amount?: number;
  lastCallUsage?: NormalizedUsage;
  contextTokensUsed?: number;
  newSessionId?: string;
};

export async function persistRunSessionUsage(
  params: PersistRunSessionUsageParams,
): Promise<SessionEntry | undefined> {
  return await persistSessionUsageUpdate(params);
}

/** Refresh every same-lifecycle view after the point write returns its live row. */
export function applyPersistedSessionUsage(params: {
  persistedEntry?: SessionEntry;
  capturedEntry?: SessionEntry;
  sessionStore?: Record<string, SessionEntry>;
  sessionKey?: string;
}): SessionEntry | undefined {
  const persistedEntry = params.persistedEntry;
  if (!persistedEntry) {
    return undefined;
  }
  if (params.capturedEntry) {
    Object.assign(params.capturedEntry, persistedEntry);
  }
  if (params.sessionStore && params.sessionKey) {
    params.sessionStore[params.sessionKey] = persistedEntry;
  }
  return persistedEntry;
}

export async function incrementRunCompactionCount(
  params: IncrementRunCompactionCountParams,
): Promise<{ count: number; entry: SessionEntry } | undefined> {
  const tokensAfterCompaction = params.lastCallUsage
    ? deriveSessionTotalTokens({
        usage: params.lastCallUsage,
        contextTokens: params.contextTokensUsed,
      })
    : undefined;
  return incrementCompactionCount({
    sessionEntry: params.sessionEntry,
    sessionStore: params.sessionStore,
    sessionKey: params.sessionKey,
    storePath: params.storePath,
    amount: params.amount,
    tokensAfter: tokensAfterCompaction,
    outputTokensAfterSnapshot: deriveLastCallOutputTokens(params.lastCallUsage),
    newSessionId: params.newSessionId,
  });
}
