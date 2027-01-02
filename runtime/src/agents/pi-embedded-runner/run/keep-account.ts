/** The write and the live read of `SessionEntry.keptAccounts` (`auth-profiles/kept-account.ts` says what it is for). */

import type { PlayerOneConfig } from "../../../config/config.js";
import { getSessionEntry, resolveStorePath, updateSessionStoreEntry } from "../../../config/sessions.js";
import { resolveSessionAgentIds } from "../../agent-scope.js";
import { chatAccountAt } from "../../auth-profiles/kept-account.js";
import { providerKeepsOneAccount } from "../../auth-profiles/stays-on-account.js";
import { normalizeProviderIdForAuth } from "../../provider-id.js";
import { log } from "../logger.js";
import type { RunEmbeddedPiAgentParams } from "./params.js";
import { isRepeatableSessionTurn } from "./session-last-turn.js";

type ChatPlace = { config?: PlayerOneConfig; sessionKey?: string; agentId?: string };

function storePathOf(chat: ChatPlace, sessionKey: string): string {
  const { sessionAgentId } = resolveSessionAgentIds({ sessionKey, config: chat.config, agentId: chat.agentId });
  return resolveStorePath(chat.config?.session?.store, { agentId: sessionAgentId });
}

/** Reads the chat's account at a provider off its row as it is now: a turn's own earlier attempt may have recorded it. */
export function readChatAccountAt(chat: ChatPlace): (provider: string) => string | undefined {
  const sessionKey = chat.sessionKey?.trim();
  return (provider) =>
    sessionKey ? chatAccountAt(getSessionEntry(storePathOf(chat, sessionKey), sessionKey), provider) : undefined;
}

/**
 * Records the account a turn is on, where its provider allows no move between accounts. Nothing for a run that is not a
 * turn of its chat, or one that names its own model (`keepSessionAccount`). Never throws: the turn goes on without it.
 *
 * Written as a partial update: a full-value write of a field the live row owns (`config/sessions/merge-load-state.ts`)
 * is taken for an older copy's, and dropped.
 */
export async function recordKeptAccount(
  run: RunEmbeddedPiAgentParams,
  account: { provider: string; profileId: string | undefined },
): Promise<void> {
  const sessionKey = run.sessionKey?.trim();
  const { sessionId } = run;
  const { profileId } = account;
  if (!sessionKey || !profileId || run.keepSessionAccount || !isRepeatableSessionTurn(run)) {
    return;
  }
  if (!providerKeepsOneAccount(account.provider)) {
    return;
  }
  const provider = normalizeProviderIdForAuth(account.provider);
  try {
    await updateSessionStoreEntry({
      storePath: storePathOf(run, sessionKey),
      sessionKey,
      update: async (existing) => {
        // Reset meanwhile: never write onto another transcript's row.
        if (existing.sessionId !== sessionId) {
          return null;
        }
        const kept = existing.keptAccounts?.sessionId === sessionId ? existing.keptAccounts.byProvider : {};
        return kept[provider] === profileId
          ? null
          : { keptAccounts: { sessionId, byProvider: { ...kept, [provider]: profileId } } };
      },
    });
  } catch (error) {
    log.warn(`evt=kept_account_not_stored error=${error instanceof Error ? error.name : typeof error}`);
  }
}
